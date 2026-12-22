// =============================================================================
// GHL APP STORAGE (Supabase REST)
// ghl_app_installations: one row per location, tokens encrypted.
// sync_queue: Sync Now requests.
// History reads for the client page come from client_sync_results.
// See migrations/VA-3380 - ghl_app.sql.
// =============================================================================

const axios = require("axios");
const { encryptSecrets, decryptSecrets } = require("../security/clientSecrets");

function rest() {
  const url = process.env.SUPABASE_URL || "";
  const key = process.env.SUPABASE_KEY || "";
  if (!url || !key) {
    const error = new Error("Supabase is not configured.");
    error.code = "SUPABASE_NOT_INITIALIZED";
    throw error;
  }
  return axios.create({
    baseURL: url,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation"
    },
    timeout: 10000,
    validateStatus: (s) => s < 500
  });
}

function check(response, what) {
  if (response.status >= 300) {
    const error = new Error(`${what} failed with HTTP ${response.status}. Apply migrations/VA-3380 - ghl_app.sql.`);
    error.code = "GHL_APP_STORAGE_FAILED";
    error.status = response.status;
    throw error;
  }
  return Array.isArray(response.data) ? response.data : (response.data ? [response.data] : []);
}

const eq = (value) => `eq.${encodeURIComponent(String(value))}`;

// ── Installations ──

function rowToInstallation(row) {
  if (!row) return null;
  let tokens = {};
  if (row.encrypted_tokens) {
    try { tokens = decryptSecrets(row.encrypted_tokens); } catch (_) { tokens = {}; }
  }
  return {
    locationId: row.location_id,
    companyId: row.company_id || null,
    installType: row.install_type,
    status: row.status,
    accessToken: tokens.accessToken || null,
    refreshToken: tokens.refreshToken || null,
    tokenExpiresAt: row.token_expires_at || null,
    scopes: row.scopes || null,
    installedAt: row.installed_at,
    uninstalledAt: row.uninstalled_at || null
  };
}

async function getInstallation(locationId) {
  const rows = check(
    await rest().get(`/rest/v1/ghl_app_installations?select=*&location_id=${eq(locationId)}&limit=1`),
    "Installation read"
  );
  return rowToInstallation(rows[0]);
}

/**
 * Insert or update an installation. Pass accessToken/refreshToken to replace
 * the stored tokens; pass tokens: null to delete them (uninstall).
 */
async function saveInstallation(input) {
  const row = { location_id: String(input.locationId) };
  if (input.companyId !== undefined) row.company_id = input.companyId;
  if (input.installType !== undefined) row.install_type = input.installType;
  if (input.status !== undefined) row.status = input.status;
  if (input.scopes !== undefined) row.scopes = input.scopes;
  if (input.status === "installed") {
    row.uninstalled_at = null;
  }
  if (input.status === "uninstalled") {
    row.uninstalled_at = new Date().toISOString();
  }
  if (input.tokens === null) {
    row.encrypted_tokens = null;
    row.token_expires_at = null;
  } else if (input.accessToken) {
    row.encrypted_tokens = encryptSecrets({
      accessToken: input.accessToken,
      refreshToken: input.refreshToken || null
    });
    row.token_expires_at = input.tokenExpiresAt || null;
  }
  const rows = check(
    await rest().post("/rest/v1/ghl_app_installations?on_conflict=location_id", row, {
      headers: { Prefer: "resolution=merge-duplicates,return=representation" }
    }),
    "Installation save"
  );
  return rowToInstallation(rows[0]);
}

// Company (agency bulk install) tokens live under a reserved key in the same
// table so they are encrypted the same way.
const companyKey = (companyId) => `company:${companyId}`;

async function getCompanyInstallation(companyId) {
  return getInstallation(companyKey(companyId));
}

async function saveCompanyInstallation(companyId, tokens) {
  return saveInstallation({
    locationId: companyKey(companyId),
    companyId,
    installType: "Company",
    status: "installed",
    ...tokens
  });
}

// ── Sync queue ──

function rowToQueueItem(row) {
  if (!row) return null;
  return {
    id: row.id,
    clientId: row.client_id,
    locationId: row.location_id || null,
    source: row.source,
    status: row.status,
    error: row.error || null,
    requestedAt: row.requested_at,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null
  };
}

async function insertQueueItem({ clientId, locationId, source }) {
  const rows = check(
    await rest().post("/rest/v1/sync_queue", {
      client_id: clientId,
      location_id: locationId || null,
      source: source === "admin" ? "admin" : "client"
    }),
    "Queue insert"
  );
  return rowToQueueItem(rows[0]);
}

async function updateQueueItem(id, patch) {
  const updates = {};
  if (patch.status !== undefined) updates.status = patch.status;
  if (patch.error !== undefined) updates.error = patch.error;
  if (patch.startedAt !== undefined) updates.started_at = patch.startedAt;
  if (patch.finishedAt !== undefined) updates.finished_at = patch.finishedAt;
  const rows = check(
    await rest().patch(`/rest/v1/sync_queue?id=${eq(id)}`, updates),
    "Queue update"
  );
  return rowToQueueItem(rows[0]);
}

async function listQueueItems({ statuses = ["queued", "running"] } = {}) {
  const rows = check(
    await rest().get(
      `/rest/v1/sync_queue?select=*&status=in.(${statuses.join(",")})&order=requested_at.asc&limit=500`
    ),
    "Queue read"
  );
  return rows.map(rowToQueueItem);
}

async function latestQueueItemForClient(clientId) {
  const rows = check(
    await rest().get(
      `/rest/v1/sync_queue?select=*&client_id=${eq(clientId)}&status=neq.cancelled&order=requested_at.desc&limit=1`
    ),
    "Queue read"
  );
  return rowToQueueItem(rows[0]);
}

async function requeueInterrupted() {
  // A row still "running" at startup means the server restarted mid-sync.
  check(
    await rest().patch("/rest/v1/sync_queue?status=eq.running", { status: "queued", started_at: null }),
    "Queue reset"
  );
}

// ── History for the client page ──

async function clientSyncHistory(consultantNum, limit = 30) {
  const results = check(
    await rest().get(
      `/rest/v1/client_sync_results?select=*&consultant_num=${eq(consultantNum)}&order=id.desc&limit=${limit}`
    ),
    "History read"
  );
  const executionIds = [...new Set(results.map(r => r.execution_id).filter(Boolean))];
  let executions = [];
  if (executionIds.length > 0) {
    executions = check(
      await rest().get(
        `/rest/v1/sync_executions?select=id,triggered_by,started_at,ended_at&id=in.(${executionIds.map(encodeURIComponent).join(",")})`
      ),
      "History read"
    );
  }
  const byId = new Map(executions.map(e => [String(e.id), e]));
  return results.map(r => ({ ...r, execution: byId.get(String(r.execution_id)) || null }));
}

module.exports = {
  getInstallation,
  saveInstallation,
  getCompanyInstallation,
  saveCompanyInstallation,
  insertQueueItem,
  updateQueueItem,
  listQueueItems,
  latestQueueItemForClient,
  requeueInterrupted,
  clientSyncHistory
};

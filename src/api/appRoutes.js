// =============================================================================
// GHL APP ROUTES
// /ghl-app/*  : install callback and webhooks (called by GHL)
// /api/app/*  : the Mary Kay Sync page (called from inside GHL, app session)
// =============================================================================

const express = require("express");
const { getClients, getServerConfig } = require("../core/config");
const { isRunning } = require("../scheduler/orchestrator");
const supabase = require("../core/supabase");
const logger = require("../utils/logger");
const { decryptUserData } = require("../ghlApp/sso");
const { issueAppSession, verifyAppSession, viewForLocation, bearerToken } = require("../ghlApp/appSession");
const oauth = require("../ghlApp/oauth");
const webhooks = require("../ghlApp/webhooks");
const store = require("../ghlApp/store");
const syncQueue = require("../scheduler/syncQueue");
const { getProgressStream } = require("../scheduler/progress");
const { syncProblem, contactProblem, LOGIN_CODES } = require("../ghlApp/friendly");
const { refreshManagedClientCache, checkClientConnection } = require("../services/managedClients");

const router = express.Router();

// ── Install (called by GHL) ──

function installPage(title, text) {
  const safe = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(title)}</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:480px;margin:64px auto;padding:0 16px;color:#222">` +
    `<h1 style="font-size:20px">${safe(title)}</h1><p>${safe(text)}</p></body></html>`;
}

router.get("/ghl-app/oauth/callback", async (req, res) => {
  try {
    const result = await oauth.handleAuthorizationCode(String(req.query.code || ""));
    res.type("html").send(installPage(
      "Mary Kay Sync is installed",
      result.installType === "Company"
        ? "The app is connected to your agency. You can close this window."
        : "Open Mary Kay Sync from the sidebar to connect your Mary Kay InTouch account. You can close this window."
    ));
  } catch (error) {
    logger.error(`[GHL App] Install failed: ${error.message}`, { category: "admin", operation: "ghl_app_install", status: "failed", errorCode: error.code });
    res.status(400).type("html").send(installPage(
      "Mary Kay Sync could not be installed",
      "Please try installing again. If it keeps failing, contact GBG support."
    ));
  }
});

router.post("/ghl-app/webhooks", async (req, res) => {
  const valid = await webhooks.verifySignature(
    req.rawBody,
    req.headers["x-ghl-signature"],
    req.headers["x-ghl-signature-kid"]
  );
  if (!valid) {
    return res.status(401).json({ error: "Invalid webhook signature." });
  }
  try {
    const result = await webhooks.handleEvent(req.body, { refreshClients: refreshManagedClientCache });
    res.json({ ok: true, ...result });
  } catch (error) {
    logger.error(`[GHL App] Webhook failed: ${error.message}`, { category: "admin", operation: "ghl_app_webhook", status: "failed" });
    // 500 makes GHL retry the event later.
    res.status(500).json({ error: "Webhook could not be processed." });
  }
});

// ── App session ──

router.post("/api/app/session", (req, res) => {
  try {
    const data = decryptUserData(req.body?.encryptedData);
    const locationId = data.activeLocation || data.locationId;
    if (!locationId) {
      return res.status(400).json({
        error: "Open Mary Kay Sync from inside a sub-account.",
        code: "NO_ACTIVE_LOCATION"
      });
    }
    const session = issueAppSession({
      locationId,
      userId: data.userId,
      role: data.role,
      view: viewForLocation(locationId)
    });
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      view: session.view,
      locationId: session.loc,
      userName: data.userName || null
    });
  } catch (error) {
    const status = error.code === "SSO_NOT_CONFIGURED" ? 503 : 401;
    res.status(status).json({ error: "Could not confirm your GHL account. Reload the page.", code: error.code || "SSO_INVALID" });
  }
});

function requireAppSession(req, res, next) {
  const session = verifyAppSession(bearerToken(req));
  if (!session) {
    return res.status(401).json({ error: "Your session expired. Reload the page.", code: "APP_SESSION_INVALID" });
  }
  req.appSession = session;
  next();
}

function clientForLocation(locationId) {
  const matches = getClients().filter(c => String(c.locationId || "").trim() === String(locationId).trim());
  return matches.find(c => c.status === "active") || matches[0] || null;
}

function connectionState(client) {
  if (!client) return "not_connected";
  const lastCode = client.lastSyncStats?.errorCode;
  if (LOGIN_CODES.has(client.validationErrorCode) ||
      (client.status === "invalid" && LOGIN_CODES.has(lastCode))) return "login_failed";
  if (client.status === "paused") return "paused";
  if (client.status === "disconnected") return "disconnected";
  if (client.status === "active") {
    const failedLogin = ["blocked", "failed"].includes(client.lastSyncStatus) && LOGIN_CODES.has(lastCode);
    const fixedSince = client.lastValidationAt && client.lastSyncAt &&
      new Date(client.lastValidationAt) > new Date(client.lastSyncAt);
    return failedLogin && !fixedSince ? "login_failed" : "connected";
  }
  return "needs_attention";
}

function lastSyncSummary(client) {
  if (!client?.lastSyncAt) return null;
  const stats = client.lastSyncStats || {};
  const ok = ["completed", "partial_success", "no_contacts"].includes(client.lastSyncStatus);
  return {
    at: client.lastSyncAt,
    status: client.lastSyncStatus,
    ok,
    contactsSynced: Number(stats.contacts ?? stats.ghlSynced ?? 0) || 0,
    contactErrors: Number(stats.errors ?? stats.ghlErrors ?? 0) || 0,
    problem: ok ? null : syncProblem(stats.errorCode, stats.message)
  };
}

const FINISHED_PHASES = new Set(["completed", "partial_success", "failed"]);

/**
 * Live progress of this client's sync while a run is going, or null.
 * stage: waiting (a run is going, this client's turn has not come yet),
 * fetching (reading Mary Kay InTouch), preparing (contacts read), sending
 * (contacts going into the CRM: done / remaining / added / skipped / failed).
 */
function liveProgress(client, state = getProgressStream()) {
  if (!client || !state || state.status !== "running") return null;
  const clients = Array.isArray(state.clients) ? state.clients : [];
  const accountsTotal = Number(state.totalClients) || 0;
  const accountsDone = clients.filter(c => FINISHED_PHASES.has(c.phase)).length;
  const entry = clients.find(c => c.name === client.clientName);
  if (!entry) {
    return { stage: "waiting", accountsDone, accountsTotal, startedAt: state.startTime || null };
  }
  if (FINISHED_PHASES.has(entry.phase)) return null;
  const p = entry.progress || {};
  const base = { startedAt: state.startTime || null, accountsDone, accountsTotal };
  if (entry.phase === "fetching_data") return { ...base, stage: "fetching" };
  const total = Number(p.total ?? p.totalContacts) || 0;
  const found = {
    consultants: Number(p.consultants) || 0,
    customers: Number(p.customers) || 0
  };
  if (entry.phase === "data_fetched" || p.cursor === undefined) {
    return { ...base, stage: "preparing", total, done: 0, remaining: total, synced: 0, skipped: 0, failed: 0, percentage: 0, found };
  }
  const done = Math.min(Number(p.cursor) || 0, total || Number(p.cursor) || 0);
  const synced = Number(p.synced) || 0;
  const skipped = Number(p.skipped) || 0;
  return {
    ...base,
    stage: "sending",
    total,
    done,
    remaining: Math.max(0, total - done),
    synced,
    skipped,
    failed: Math.max(0, done - synced - skipped),
    percentage: total > 0 ? Math.round((done / total) * 100) : 0,
    found
  };
}

function maskConsultantNum(num) {
  const text = String(num || "");
  return text.length > 3 ? `${"•".repeat(text.length - 3)}${text.slice(-3)}` : text;
}

router.get("/api/app/status", requireAppSession, async (req, res) => {
  const { loc, view } = req.appSession;
  const client = clientForLocation(loc);
  let installation = null;
  try {
    installation = await store.getInstallation(loc);
  } catch (error) {
    logger.warn(`[GHL App] Installation lookup failed: ${error.message}`);
  }
  let queue = { item: null, position: 0, availableAt: null };
  if (client?.id) {
    try { queue = await syncQueue.statusForClient(client.id); } catch (error) {
      logger.warn(`[GHL App] Queue lookup failed: ${error.message}`);
    }
  }
  const schedule = getServerConfig().schedule || {};
  res.json({
    view,
    locationId: loc,
    appInstalled: Boolean(installation && installation.status === "installed" && installation.accessToken),
    connection: connectionState(client),
    account: client ? {
      clientName: client.clientName,
      consultantNum: maskConsultantNum(client.consultantNum),
      status: client.status,
      lastValidationAt: client.lastValidationAt || null
    } : null,
    lastSync: lastSyncSummary(client),
    live: liveProgress(client),
    schedule: {
      enabled: Boolean(schedule.enabled),
      cron: schedule.cron || "30 0 * * *",
      timezone: schedule.timezone || "America/Chicago"
    },
    syncNow: {
      state: queue.item && ["queued", "running"].includes(queue.item.status) ? queue.item.status : "idle",
      position: queue.position,
      availableAt: queue.availableAt,
      lastRequestedAt: queue.item?.requestedAt || null,
      lastResult: queue.item && ["completed", "failed"].includes(queue.item.status) ? queue.item.status : null,
      cooldownMinutes: parseInt(process.env.SYNC_NOW_COOLDOWN_MINUTES, 10) || 60
    }
  });
});

router.get("/api/app/history", requireAppSession, async (req, res) => {
  const client = clientForLocation(req.appSession.loc);
  if (!client) return res.json({ history: [] });
  try {
    const rows = await store.clientSyncHistory(client.consultantNum, 30);
    res.json({
      history: rows.map(r => ({
        id: r.id,
        at: r.ended_at || r.started_at || r.created_at || r.execution?.started_at || null,
        trigger: r.execution?.triggered_by === "cron" ? "nightly" : "manual",
        status: r.status,
        ok: ["completed", "partial_success", "no_contacts"].includes(r.status),
        contactsSynced: r.ghl_synced || 0,
        contactErrors: r.ghl_errors || 0,
        problem: r.status === "failed" || r.status === "blocked" ? syncProblem(null, r.error_message).title : null
      }))
    });
  } catch (error) {
    res.status(503).json({ error: "Sync history is not available right now.", code: error.code || "HISTORY_UNAVAILABLE" });
  }
});

router.get("/api/app/errors", requireAppSession, async (req, res) => {
  const client = clientForLocation(req.appSession.loc);
  if (!client) return res.json({ syncProblem: null, contacts: [] });
  const summary = lastSyncSummary(client);
  let contacts = [];
  try {
    const rows = await store.clientSyncHistory(client.consultantNum, 1);
    const detail = Array.isArray(rows[0]?.error_detail) ? rows[0].error_detail : [];
    contacts = detail.slice(0, 200).map(contactProblem);
  } catch (error) {
    logger.warn(`[GHL App] Contact errors lookup failed: ${error.message}`);
  }
  res.json({ syncProblem: summary?.problem || null, lastSyncAt: summary?.at || null, contacts });
});

// Login attempts per location: 5 per 15 minutes, so the form cannot be used
// to guess passwords or to hammer Mary Kay.
const attempts = new Map();
function allowAttempt(locationId, now = Date.now()) {
  const windowMs = 15 * 60 * 1000;
  const list = (attempts.get(locationId) || []).filter(t => now - t < windowMs);
  if (list.length >= 5) {
    attempts.set(locationId, list);
    return false;
  }
  list.push(now);
  attempts.set(locationId, list);
  return true;
}

router.post("/api/app/credentials", requireAppSession, async (req, res) => {
  const { loc } = req.appSession;
  const consultantNum = String(req.body?.consultantNum || "").trim().toUpperCase();
  const password = String(req.body?.password || "");
  if (!consultantNum || !password || consultantNum.length > 32 || password.length > 200) {
    return res.status(400).json({ error: "Enter your consultant number and InTouch password.", code: "INVALID_CREDENTIAL_INPUT" });
  }
  if (!allowAttempt(loc)) {
    return res.status(429).json({ error: "Too many attempts. Please wait 15 minutes and try again.", code: "TOO_MANY_ATTEMPTS" });
  }
  if (isRunning()) {
    return res.status(409).json({ error: "A sync is running right now. Please try again in a few minutes.", code: "SYNC_IN_PROGRESS" });
  }

  let installation;
  try {
    installation = await oauth.getFreshInstallation(loc, "Location");
  } catch (error) {
    installation = null;
  }
  if (!installation?.accessToken) {
    return res.status(409).json({ error: "Mary Kay Sync is not fully installed in this account. Contact GBG support.", code: "APP_NOT_INSTALLED" });
  }

  const existing = clientForLocation(loc);
  try {
    const { fieldsMap } = await checkClientConnection({
      consultantNum,
      password,
      ghlApiToken: installation.accessToken,
      locationId: loc,
      existingFields: existing?.ghlCustomFields || {}
    });
    const now = new Date().toISOString();
    let saved;
    if (existing) {
      saved = await supabase.updateManagedClient(existing.id, {
        consultantNum,
        password,
        status: "active",
        validationStatus: "valid",
        validationErrorCode: null,
        lastValidationAt: now,
        ghlCustomFields: fieldsMap
      });
    } else {
      saved = await supabase.createManagedClient({
        clientName: String(req.body?.clientName || "").trim().slice(0, 120) || `Consultant ${consultantNum}`,
        consultantNum,
        password,
        ghlApiToken: "",
        ghlLocationId: loc,
        ghlCustomFields: fieldsMap,
        status: "active",
        validationStatus: "valid"
      });
      // createManagedClient does not store a validation time.
      if (saved?.id) saved = await supabase.updateManagedClient(saved.id, { lastValidationAt: now });
    }
    await refreshManagedClientCache();
    logger.info(`[GHL App] Mary Kay login connected for location ${loc}.`, {
      category: "auth", operation: "app_credentials", status: "succeeded", clientId: saved?.id
    });

    // Start the first sync right away (through the queue).
    let queue = null;
    try {
      const client = getClients().find(c => c.id === saved?.id);
      if (client) queue = await syncQueue.enqueue(client, { source: "admin" });
    } catch (error) {
      logger.warn(`[GHL App] First sync not queued: ${error.message}`);
    }
    res.json({ connected: true, firstSyncQueued: Boolean(queue?.item) });
  } catch (error) {
    const code = error.code || "VALIDATION_FAILED";
    if (code === "DUPLICATE_CLIENT_IDENTITY") {
      return res.status(409).json({ error: "This consultant number is already connected to another account. Contact GBG support.", code });
    }
    if (code === "MK_LOGIN_REJECTED") {
      return res.status(422).json({ error: "Mary Kay did not accept this consultant number and password. Check them and try again.", code });
    }
    if (code === "GHL_PROTECTED_FIELDS_MISSING") {
      return res.status(422).json({ error: "Your account is missing some Mary Kay fields. Contact GBG support so we can fix it.", code });
    }
    logger.warn(`[GHL App] Credential check failed for ${loc}: ${error.message}`, { category: "auth", operation: "app_credentials", status: "failed", errorCode: code });
    res.status(503).json({ error: "We could not reach Mary Kay right now. Please try again in a few minutes.", code, retryable: true });
  }
});

router.post("/api/app/sync", requireAppSession, async (req, res) => {
  const client = clientForLocation(req.appSession.loc);
  if (!client) {
    return res.status(409).json({ error: "Connect your Mary Kay account first.", code: "CLIENT_NOT_CONNECTED" });
  }
  try {
    const status = await syncQueue.enqueue(client, { source: req.appSession.view === "admin" ? "admin" : "client" });
    res.json({
      state: status.item?.status || "queued",
      position: status.position,
      requestedAt: status.item?.requestedAt || null
    });
  } catch (error) {
    if (error.code === "SYNC_NOW_COOLDOWN") {
      return res.status(429).json({ error: "Sync Now was used recently.", code: error.code, availableAt: error.availableAt });
    }
    if (error.code === "CLIENT_NOT_ACTIVE" || error.code === "CLIENT_NOT_CONNECTED") {
      return res.status(409).json({ error: "This account cannot sync until its Mary Kay login is fixed.", code: error.code });
    }
    res.status(503).json({ error: "Sync Now is not available right now. Please try again shortly.", code: error.code || "QUEUE_UNAVAILABLE" });
  }
});

module.exports = router;
module.exports._connectionState = connectionState;
module.exports._allowAttempt = allowAttempt;
module.exports._liveProgress = liveProgress;

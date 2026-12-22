// =============================================================================
// GHL APP OAUTH
// Code exchange after install, token refresh, and company → location tokens
// for agency (bulk) installs. Endpoints follow the GHL Marketplace OAuth docs.
// =============================================================================

const axios = require("axios");
const store = require("./store");
const logger = require("../utils/logger");

const GHL_API = "https://services.leadconnectorhq.com";
const API_VERSION = "2021-07-28";
// Refresh a little before GHL's expiry so a sync never starts with a token
// that dies halfway through the upload.
const REFRESH_MARGIN_MS = 10 * 60 * 1000;

function appCredentials() {
  const clientId = process.env.GHL_APP_CLIENT_ID;
  const clientSecret = process.env.GHL_APP_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    const error = new Error("GHL_APP_CLIENT_ID and GHL_APP_CLIENT_SECRET are required.");
    error.code = "GHL_APP_NOT_CONFIGURED";
    throw error;
  }
  return { clientId, clientSecret };
}

function expiresAt(expiresInSeconds, now = Date.now()) {
  const seconds = Number(expiresInSeconds) || 0;
  return seconds > 0 ? new Date(now + seconds * 1000).toISOString() : null;
}

async function tokenRequest(fields) {
  const { clientId, clientSecret } = appCredentials();
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...fields });
  const response = await axios.post(`${GHL_API}/oauth/token`, body.toString(), {
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    timeout: 15000,
    validateStatus: () => true
  });
  if (response.status >= 300 || !response.data?.access_token) {
    const error = new Error(`GHL token request failed with HTTP ${response.status}.`);
    error.code = "GHL_OAUTH_FAILED";
    error.status = response.status;
    throw error;
  }
  return response.data;
}

/**
 * Exchange the install code and store the tokens. Returns
 * { installType, locationId, companyId }.
 */
async function handleAuthorizationCode(code) {
  if (!code) {
    const error = new Error("The install link has no code.");
    error.code = "GHL_OAUTH_NO_CODE";
    throw error;
  }
  const fields = { grant_type: "authorization_code", code };
  if (process.env.GHL_APP_REDIRECT_URI) fields.redirect_uri = process.env.GHL_APP_REDIRECT_URI;
  const data = await tokenRequest(fields);
  const tokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    tokenExpiresAt: expiresAt(data.expires_in),
    scopes: data.scope || null
  };

  if (data.userType === "Company" || (!data.locationId && data.companyId)) {
    await store.saveCompanyInstallation(data.companyId, tokens);
    logger.info(`[GHL App] Agency install stored for company ${data.companyId}.`, {
      category: "admin", operation: "ghl_app_install", status: "succeeded"
    });
    return { installType: "Company", companyId: data.companyId, locationId: null };
  }

  await store.saveInstallation({
    locationId: data.locationId,
    companyId: data.companyId || null,
    installType: "Location",
    status: "installed",
    ...tokens
  });
  logger.info(`[GHL App] Installed in location ${data.locationId}.`, {
    category: "admin", operation: "ghl_app_install", status: "succeeded"
  });
  return { installType: "Location", companyId: data.companyId || null, locationId: data.locationId };
}

/**
 * Mint a location token from a stored agency token (bulk install) and save it.
 */
async function mintLocationToken(companyId, locationId) {
  const company = await getFreshInstallation(`company:${companyId}`, "Company");
  if (!company?.accessToken) {
    const error = new Error(`No agency token stored for company ${companyId}.`);
    error.code = "GHL_APP_NO_COMPANY_TOKEN";
    throw error;
  }
  const response = await axios.post(
    `${GHL_API}/oauth/locationToken`,
    new URLSearchParams({ companyId, locationId }).toString(),
    {
      headers: {
        Authorization: `Bearer ${company.accessToken}`,
        Version: API_VERSION,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      timeout: 15000,
      validateStatus: () => true
    }
  );
  if (response.status >= 300 || !response.data?.access_token) {
    const error = new Error(`GHL location token request failed with HTTP ${response.status}.`);
    error.code = "GHL_OAUTH_FAILED";
    throw error;
  }
  return store.saveInstallation({
    locationId,
    companyId,
    installType: "Location",
    status: "installed",
    accessToken: response.data.access_token,
    refreshToken: response.data.refresh_token || null,
    tokenExpiresAt: expiresAt(response.data.expires_in),
    scopes: response.data.scope || null
  });
}

const refreshLocks = new Map();

function needsRefresh(installation, now = Date.now()) {
  if (!installation?.tokenExpiresAt) return false;
  return new Date(installation.tokenExpiresAt).getTime() - now < REFRESH_MARGIN_MS;
}

async function refreshInstallation(installation, userType) {
  if (!installation.refreshToken) {
    // Location tokens minted from an agency token may come without a refresh
    // token: mint a new one instead.
    if (userType === "Location" && installation.companyId) {
      return mintLocationToken(installation.companyId, installation.locationId);
    }
    const error = new Error(`Token for ${installation.locationId} expired and cannot be refreshed.`);
    error.code = "GHL_OAUTH_EXPIRED";
    throw error;
  }
  const data = await tokenRequest({
    grant_type: "refresh_token",
    refresh_token: installation.refreshToken,
    user_type: userType
  });
  return store.saveInstallation({
    locationId: installation.locationId,
    accessToken: data.access_token,
    // GHL rotates refresh tokens: always keep the newest one.
    refreshToken: data.refresh_token || installation.refreshToken,
    tokenExpiresAt: expiresAt(data.expires_in),
    scopes: data.scope || installation.scopes
  });
}

/**
 * Installation with a token valid for at least REFRESH_MARGIN_MS, or null when
 * the app is not installed there. Concurrent callers share one refresh.
 */
async function getFreshInstallation(key, userType = "Location") {
  const installation = await store.getInstallation(key);
  if (!installation || installation.status !== "installed" || !installation.accessToken) return null;
  if (!needsRefresh(installation)) return installation;

  if (!refreshLocks.has(key)) {
    refreshLocks.set(key, refreshInstallation(installation, userType).finally(() => refreshLocks.delete(key)));
  }
  return refreshLocks.get(key);
}

/**
 * Before a client syncs: use the app's access token for its location when the
 * app is installed there. Otherwise the client keeps its private integration
 * token, so clients without the app are unaffected.
 */
async function withGhlAccessToken(client) {
  if (!client?.locationId || !process.env.GHL_APP_CLIENT_ID) return client;
  try {
    const installation = await getFreshInstallation(client.locationId, "Location");
    if (!installation?.accessToken) return client;
    return { ...client, ghlApiToken: installation.accessToken, ghlAuthMode: "oauth" };
  } catch (error) {
    logger.warn(
      `[GHL App] Could not get an app token for ${client.clientName}: ${error.message}. ` +
      (client.ghlApiToken ? "Using the private integration token." : "No private token to fall back on."),
      { category: "auth", operation: "ghl_app_token", status: "failed", clientId: client.id || client.consultantNum }
    );
    return client;
  }
}

module.exports = {
  handleAuthorizationCode,
  mintLocationToken,
  getFreshInstallation,
  withGhlAccessToken,
  _needsRefresh: needsRefresh
};

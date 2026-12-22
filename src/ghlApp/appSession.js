// =============================================================================
// APP SESSION TOKENS
// After GHL user data is decrypted, the page gets a short-lived token bound to
// that location. Format: base64url(JSON payload) + "." + base64url(HMAC-SHA256).
// =============================================================================

const crypto = require("crypto");

const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

function sessionSecret() {
  const explicit = String(process.env.APP_SESSION_SECRET || "").trim();
  if (explicit) return explicit;
  const base = String(process.env.CLIENT_SECRET_ENCRYPTION_KEY || "").trim();
  if (!base) throw new Error("APP_SESSION_SECRET or CLIENT_SECRET_ENCRYPTION_KEY is required for app sessions.");
  // Derive a separate key so the session secret is never the encryption key.
  return crypto.createHmac("sha256", base).update("mk-ghl-app-session-v1").digest("base64url");
}

function sign(body) {
  return crypto.createHmac("sha256", sessionSecret()).update(body).digest("base64url");
}

/**
 * Decide which view a GHL user gets.
 * admin: the GBG Design Company location (ADMIN_LOCATION_ID).
 * client: any other location.
 */
function viewForLocation(locationId, adminLocationId = process.env.ADMIN_LOCATION_ID) {
  return adminLocationId && String(locationId) === String(adminLocationId).trim() ? "admin" : "client";
}

function issueAppSession({ locationId, userId, role, view }, now = Date.now()) {
  if (!locationId) throw new Error("An app session needs a location ID.");
  const payload = {
    loc: String(locationId),
    uid: userId ? String(userId) : null,
    role: role ? String(role) : null,
    view: view === "admin" ? "admin" : "client",
    exp: now + SESSION_TTL_MS
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return {
    token: `${body}.${sign(body)}`,
    expiresAt: new Date(payload.exp).toISOString(),
    ...payload
  };
}

/**
 * Returns the payload of a valid, unexpired token, or null.
 */
function verifyAppSession(token, now = Date.now()) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  let expected;
  try {
    expected = Buffer.from(sign(parts[0]));
  } catch (_) {
    return null; // no session secret configured: no app sessions are valid
  }
  const given = Buffer.from(parts[1]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch (_) {
    return null;
  }
  if (!payload || !payload.loc || typeof payload.exp !== "number" || payload.exp <= now) return null;
  return payload;
}

function bearerToken(req) {
  const header = String(req.headers.authorization || "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

module.exports = { issueAppSession, verifyAppSession, viewForLocation, bearerToken, SESSION_TTL_MS };

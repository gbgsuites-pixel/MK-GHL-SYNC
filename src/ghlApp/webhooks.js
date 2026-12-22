// =============================================================================
// GHL APP WEBHOOKS: INSTALL / UNINSTALL
// GHL signs each webhook: X-GHL-Signature is a base64 Ed25519 signature of the
// raw body, and X-GHL-Signature-Kid names the key. The key is looked up by ID
// from GHL's verification-key API and cached (keys never change once issued),
// so key rotations need no change here. GHL's published key is built in as a
// fallback; GHL_WEBHOOK_PUBLIC_KEY (PEM) can add another.
// Docs: marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide
// =============================================================================

const crypto = require("crypto");
const axios = require("axios");
const store = require("./store");
const oauth = require("./oauth");
const supabase = require("../core/supabase");
const logger = require("../utils/logger");

const VERIFICATION_KEY_API = "https://services.leadconnectorhq.com/marketplace/webhook/verification-key";
const KID_PATTERN = /^[A-Za-z0-9_-]{16}$/;

// GHL's published Ed25519 signing key (in use since 2026-12-21 07:30 UTC).
const GHL_PUBLISHED_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAzhX2Zu2n99HuGVhwjXS13e9gkypdaI/p6YN8XLpFLOY=
-----END PUBLIC KEY-----`;

const keysByKid = new Map();

function configuredKeys() {
  // Render env vars often store PEM newlines as "\n".
  const extra = String(process.env.GHL_WEBHOOK_PUBLIC_KEY || "").replace(/\\n/g, "\n").trim();
  return extra ? [extra, GHL_PUBLISHED_KEY] : [GHL_PUBLISHED_KEY];
}

async function fetchKeyById(kid) {
  if (keysByKid.has(kid)) return keysByKid.get(kid);
  const response = await axios.get(`${VERIFICATION_KEY_API}/${kid}`, {
    timeout: 10000,
    validateStatus: (status) => status === 200 || status === 404
  });
  if (response.status === 404) return null;
  const { algorithm, publicKey } = response.data || {};
  if (algorithm !== "Ed25519" || !publicKey) return null;
  keysByKid.set(kid, publicKey);
  return publicKey;
}

function verifyWith(key, body, signature) {
  try {
    return crypto.verify(null, body, key, Buffer.from(String(signature), "base64"));
  } catch (_) {
    return false;
  }
}

/**
 * Resolves true when X-GHL-Signature matches the raw body.
 * options.keys / options.fetchKey replace the built-in keys and API lookup (tests).
 */
async function verifySignature(rawBody, signature, kid, options = {}) {
  if (!rawBody || !signature || signature === "N/A") return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), "utf8");
  const fetchKey = options.fetchKey || fetchKeyById;
  if (kid && KID_PATTERN.test(String(kid))) {
    try {
      const key = await fetchKey(String(kid));
      if (key && verifyWith(key, body, signature)) return true;
    } catch (error) {
      logger.warn(`[GHL App] Webhook key lookup failed, trying known keys: ${error.message}`);
    }
  }
  return (options.keys || configuredKeys()).some((key) => verifyWith(key, body, signature));
}

async function disconnectClientsAt(locationId) {
  let clients = [];
  try {
    clients = await supabase.listManagedClients({ includeSecrets: true });
  } catch (error) {
    logger.warn(`[GHL App] Could not load clients after uninstall: ${error.message}`);
    return 0;
  }
  let changed = 0;
  for (const client of clients) {
    if (String(client.locationId || "").trim() !== String(locationId).trim()) continue;
    // A client that still has its own private integration token keeps syncing.
    if (client.ghlApiToken) continue;
    if (client.status === "disconnected") continue;
    await supabase.updateManagedClient(client.id, { status: "disconnected" });
    changed++;
  }
  return changed;
}

/**
 * Apply one webhook event. Returns a short result for logging and tests.
 */
async function handleEvent(event, hooks = {}) {
  const type = String(event?.type || "").toUpperCase();
  const appId = process.env.GHL_APP_ID;
  if (appId && event?.appId && String(event.appId) !== String(appId)) {
    return { handled: false, reason: "other_app" };
  }

  if (type === "INSTALL") {
    if (!event.locationId) {
      // Agency-level install event: the location events follow, and the
      // agency token arrives through the OAuth callback.
      return { handled: true, action: "company_install_noted" };
    }
    const existing = await store.getInstallation(event.locationId);
    if (existing?.accessToken && existing.status === "installed") {
      return { handled: true, action: "already_installed" };
    }
    if (event.companyId) {
      try {
        await oauth.mintLocationToken(event.companyId, event.locationId);
        return { handled: true, action: "location_token_minted" };
      } catch (error) {
        logger.warn(`[GHL App] No location token yet for ${event.locationId}: ${error.message}`);
      }
    }
    // Record the install; the OAuth callback stores the token.
    await store.saveInstallation({
      locationId: event.locationId,
      companyId: event.companyId || null,
      installType: "Location",
      status: "installed"
    });
    return { handled: true, action: "install_recorded" };
  }

  if (type === "UNINSTALL") {
    if (!event.locationId) {
      if (event.companyId) {
        await store.saveInstallation({ locationId: `company:${event.companyId}`, status: "uninstalled", tokens: null });
      }
      return { handled: true, action: "company_uninstalled" };
    }
    await store.saveInstallation({ locationId: event.locationId, status: "uninstalled", tokens: null });
    const disconnected = await disconnectClientsAt(event.locationId);
    if (disconnected > 0 && hooks.refreshClients) await hooks.refreshClients();
    logger.info(`[GHL App] Uninstalled from ${event.locationId}; ${disconnected} client(s) paused.`, {
      category: "admin", operation: "ghl_app_uninstall", status: "succeeded"
    });
    return { handled: true, action: "uninstalled", disconnected };
  }

  return { handled: false, reason: "ignored_type" };
}

module.exports = { verifySignature, handleEvent };

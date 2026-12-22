// =============================================================================
// GHL APP WEBHOOKS: INSTALL / UNINSTALL
// GHL signs each webhook. x-wh-signature is an RSA-SHA256 signature of the raw
// body with GHL's published key (GHL_WEBHOOK_PUBLIC_KEY, PEM).
// =============================================================================

const crypto = require("crypto");
const store = require("./store");
const oauth = require("./oauth");
const supabase = require("../core/supabase");
const logger = require("../utils/logger");

function isProduction() {
  return process.env.NODE_ENV === "production";
}

function publicKey() {
  // Render env vars often store PEM newlines as "\n".
  return String(process.env.GHL_WEBHOOK_PUBLIC_KEY || "").replace(/\\n/g, "\n").trim();
}

/**
 * true when the signature matches. Without a configured key, webhooks are
 * accepted only outside production (local testing).
 */
function verifySignature(rawBody, signature, key = publicKey()) {
  if (!key) return !isProduction();
  if (!rawBody || !signature) return false;
  try {
    const verifier = crypto.createVerify("SHA256");
    verifier.update(rawBody);
    verifier.end();
    return verifier.verify(key, String(signature), "base64");
  } catch (_) {
    return false;
  }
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

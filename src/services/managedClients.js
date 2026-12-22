// =============================================================================
// MANAGED CLIENT HELPERS shared by the admin API and the GHL app API.
// =============================================================================

const supabase = require("../core/supabase");
const { setManagedClients } = require("../core/config");
const { getSession, invalidateSession } = require("../sessions/sessionManager");
const { fetchLocationCustomFields, customFieldMap } = require("../core/ghlAdmin");
const {
  hasCompleteProtectedFieldMapping,
  missingProtectedFieldNames
} = require("../core/protectedFields");
const logger = require("../utils/logger");

async function refreshManagedClientCache() {
  const clients = await supabase.loadManagedClients();
  setManagedClients(clients);
  return clients;
}

async function completeMappingFromSameLocation(locationId, currentMap) {
  const missing = missingProtectedFieldNames(currentMap);
  if (missing.length === 0) return currentMap;

  try {
    const clients = await supabase.listManagedClients({ includeSecrets: false });
    const trusted = clients.find((client) =>
      String(client.locationId || "").trim() === String(locationId || "").trim() &&
      hasCompleteProtectedFieldMapping(client.ghlCustomFields)
    );
    if (!trusted) return currentMap;

    // Keep IDs returned by the live API, and fill only the names omitted by
    // that response. IDs are location-scoped, so a mapping from another
    // location is never used.
    return { ...trusted.ghlCustomFields, ...currentMap };
  } catch (error) {
    logger.warn(`[API] Same-location custom-field mapping fallback unavailable: ${error.message}`);
    return currentMap;
  }
}

/**
 * Check a Mary Kay login and the GHL custom fields for one location.
 * Opens a fresh Mary Kay session (closed again afterwards) and reads the live
 * GHL fields. Returns { fieldsMap, fieldCount } or throws with a code.
 */
async function checkClientConnection({ consultantNum, password, ghlApiToken, locationId, existingFields = {} }) {
  try {
    await getSession(consultantNum, password, true);
    const fields = await fetchLocationCustomFields(ghlApiToken, locationId);
    const fieldsMap = await completeMappingFromSameLocation(
      locationId,
      { ...existingFields, ...customFieldMap(fields) }
    );
    const missingProtectedFields = missingProtectedFieldNames(fieldsMap);
    if (missingProtectedFields.length > 0) {
      const error = new Error(
        `GoHighLevel returned an incomplete contact-field mapping. Missing: ${missingProtectedFields.join(", ")}.`
      );
      error.code = "GHL_PROTECTED_FIELDS_MISSING";
      error.fields = missingProtectedFields;
      throw error;
    }
    return { fieldsMap, fieldCount: fields.length };
  } finally {
    try { await invalidateSession(consultantNum); } catch (_) {}
  }
}

module.exports = {
  refreshManagedClientCache,
  completeMappingFromSameLocation,
  checkClientConnection
};

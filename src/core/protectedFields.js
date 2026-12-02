const PROTECTED_CUSTOM_FIELDS = [
  "Activity Status",
  "Current Wholesale",
  "Career Level",
  "Client Last Order",
  "Needed for Sapphire",
  "Needed for Ruby",
  "Needed for Diamond",
  "Needed for Emerald",
  "Needed for Pearl"
];

function normalizeFieldMap(value) {
  return value && typeof value === "object" ? value : {};
}

const EMOJI_PATTERN = /[\u{1F300}-\u{1FAFF}☀-➿️]/gu;

/**
 * Canonical key for comparing GHL field names. Strips emoji (GHL names such
 * as "Needed for Emerald 🔒"), collapses whitespace and ignores case, matching
 * how live field names are normalized in ghlAdmin.
 */
function normalizeFieldName(value) {
  return String(value || "")
    .replace(EMOJI_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function hasDecoration(name) {
  return String(name || "") !== String(name || "").replace(EMOJI_PATTERN, "").replace(/\s+/g, " ").trim();
}

/**
 * Map canonical field name -> ID. When a stored map holds both a plain and a
 * decorated variant of the same name, the plain name wins, because that is the
 * key the upload uses.
 */
function fieldIdMap(value) {
  const map = {};
  const fromPlainName = {};
  for (const [name, id] of Object.entries(normalizeFieldMap(value))) {
    const normalizedName = normalizeFieldName(name);
    if (!normalizedName || !id) continue;
    const plain = !hasDecoration(name);
    if (map[normalizedName] && fromPlainName[normalizedName] && !plain) continue;
    map[normalizedName] = id;
    fromPlainName[normalizedName] = plain;
  }
  return map;
}

/**
 * Look up a field ID by name, tolerating emoji/case/spacing differences
 * between the code's field names and the stored GHL names.
 */
function resolveFieldId(fieldMap, fieldName) {
  const map = normalizeFieldMap(fieldMap);
  if (map[fieldName]) return map[fieldName];
  return fieldIdMap(map)[normalizeFieldName(fieldName)] || null;
}

function hasCompleteProtectedFieldMapping(value) {
  const ids = fieldIdMap(value);
  return PROTECTED_CUSTOM_FIELDS.every((fieldName) => Boolean(ids[normalizeFieldName(fieldName)]));
}

function missingProtectedFieldNames(value) {
  const ids = fieldIdMap(value);
  return PROTECTED_CUSTOM_FIELDS.filter((fieldName) => !ids[normalizeFieldName(fieldName)]);
}

function compareProtectedFieldMapping(storedMap, liveMap) {
  const stored = normalizeFieldMap(storedMap);
  const live = normalizeFieldMap(liveMap);
  const storedIds = fieldIdMap(stored);
  const liveIds = fieldIdMap(live);
  const missingFromStored = [];
  const missingFromLive = [];
  const changedIds = [];

  for (const fieldName of PROTECTED_CUSTOM_FIELDS) {
    const normalizedName = normalizeFieldName(fieldName);
    const storedId = storedIds[normalizedName];
    const liveId = liveIds[normalizedName];
    if (!storedId) missingFromStored.push(fieldName);
    if (!liveId) missingFromLive.push(fieldName);
    if (storedId && liveId && storedId !== liveId) {
      changedIds.push({ fieldName, storedId, liveId });
    }
  }

  const alerts = [];
  if (missingFromStored.length > 0) {
    alerts.push(`Protected fields are missing from the stored mapping: ${missingFromStored.join(", ")}.`);
  }
  if (missingFromLive.length > 0) {
    alerts.push(`Protected fields are missing from the live GHL location: ${missingFromLive.join(", ")}.`);
  }
  if (changedIds.length > 0) {
    alerts.push(`Protected field IDs changed in GHL: ${changedIds.map(item => item.fieldName).join(", ")}.`);
  }

  return {
    ok: alerts.length === 0,
    missingFromStored,
    missingFromLive,
    changedIds,
    alerts
  };
}

// Fields built from Mary Kay month-to-date production (Sales Volume and Star
// Consultant orders). They are legitimately empty for every contact at the
// start of a month, before anyone in the unit has ordered.
const MONTHLY_SALES_FIELDS = [
  "Current Wholesale",
  "Needed for Sapphire",
  "Needed for Ruby",
  "Needed for Diamond",
  "Needed for Emerald",
  "Needed for Pearl"
];

// Mary Kay's business month follows Central time (Dallas headquarters).
const MARY_KAY_TIMEZONE = "America/Chicago";
const configuredGraceDays = parseInt(process.env.MONTH_START_GRACE_DAYS, 10);
const MONTH_START_GRACE_DAYS = Number.isInteger(configuredGraceDays) && configuredGraceDays >= 0
  ? configuredGraceDays
  : 5;

function dayOfMonthIn(date, timeZone) {
  const day = new Intl.DateTimeFormat("en-US", { timeZone, day: "numeric" }).format(date);
  return parseInt(day, 10);
}

function isMonthStart(date = new Date(), graceDays = MONTH_START_GRACE_DAYS) {
  return dayOfMonthIn(date, MARY_KAY_TIMEZONE) <= graceDays;
}

/**
 * Compare this run's protected-field values with the previous sync.
 * A field that had values last time and is empty for every contact now is
 * treated as an interrupted source and blocks the upload, except for the
 * monthly sales fields during the first days of a month: those reset to empty
 * when the month rolls over, so they produce a warning instead and the client
 * still syncs. Empty values are never sent to GHL (see buildCustomFieldsPayload),
 * so GHL keeps the previous month's numbers until new orders arrive.
 *
 * Explicit Sales Volume / Star Consultant fetch failures are blocked earlier in
 * processClient (SOURCE_FETCH_FAILED), so this exemption only covers a
 * successful response that contained no month-to-date orders.
 */
function inspectProtectedFieldSource(contacts, previousSyncStats = {}, options = {}) {
  const rows = Array.isArray(contacts) ? contacts : [];
  const previous = previousSyncStats?.protectedFields || {};
  const protectedFields = {};
  const alerts = [];
  const warnings = [];
  const monthStart = isMonthStart(options.now || new Date(), options.graceDays ?? MONTH_START_GRACE_DAYS);

  for (const fieldName of PROTECTED_CUSTOM_FIELDS) {
    let providedCount = 0;
    let blankCount = 0;

    for (const contact of rows) {
      const value = contact?.customFields?.[fieldName];
      if (value === undefined || value === null || String(value).trim() === "") blankCount++;
      else providedCount++;
    }

    const previousProvidedCount = Number(previous[fieldName]?.providedCount) || 0;
    const emptied = rows.length > 0 && providedCount === 0 && previousProvidedCount > 0;
    const monthStartReset = emptied && monthStart && MONTHLY_SALES_FIELDS.includes(fieldName);
    const interrupted = emptied && !monthStartReset;
    protectedFields[fieldName] = {
      contactCount: rows.length,
      providedCount,
      blankCount,
      previousProvidedCount,
      interrupted,
      monthStartReset
    };

    if (interrupted) {
      alerts.push(
        `${fieldName} returned no values for ${rows.length} contacts; the previous sync had ${previousProvidedCount} populated value(s).`
      );
    } else if (monthStartReset) {
      warnings.push(fieldName);
    }
  }

  return {
    ok: alerts.length === 0,
    protectedFields,
    alerts,
    warnings: warnings.length > 0
      ? [
          `New month: ${warnings.join(", ")} had no values yet for ${rows.length} contacts. ` +
          "Synced without them; GHL keeps the previous values until new orders are placed."
        ]
      : []
  };
}

module.exports = {
  PROTECTED_CUSTOM_FIELDS,
  MONTHLY_SALES_FIELDS,
  isMonthStart,
  normalizeFieldName,
  fieldIdMap,
  resolveFieldId,
  compareProtectedFieldMapping,
  hasCompleteProtectedFieldMapping,
  missingProtectedFieldNames,
  inspectProtectedFieldSource
};

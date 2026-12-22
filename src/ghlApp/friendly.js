// =============================================================================
// PLAIN-WORDS MESSAGES for the client page. Clients are not technical: every
// problem says what happened and what to do, without error codes.
// =============================================================================

const LOGIN_CODES = new Set(["MK_LOGIN_REJECTED", "MK_LOGIN_FAILED"]);

function syncProblem(code, message = "") {
  const text = String(message || "");
  if (LOGIN_CODES.has(code) || /login failed|still on login page|check credentials/i.test(text)) {
    return {
      kind: "login",
      title: "Mary Kay did not accept your saved password",
      action: "Update your InTouch password below. Syncing starts again as soon as it is saved."
    };
  }
  if (code === "MK_SITE_UNAVAILABLE") {
    return {
      kind: "site",
      title: "Mary Kay InTouch was down during the last sync",
      action: "Nothing to do. We try again at the next sync."
    };
  }
  if (code === "SOURCE_FETCH_FAILED" || code === "PROTECTED_FIELD_INTERRUPTION") {
    return {
      kind: "source",
      title: "Mary Kay sent incomplete data, so we paused the update to protect your contacts",
      action: "Nothing to do. We try again at the next sync."
    };
  }
  if (code === "PROTECTED_FIELD_MAPPING_FAILED" || code === "GHL_PROTECTED_FIELDS_MISSING") {
    return {
      kind: "setup",
      title: "Some Mary Kay fields are missing in your account",
      action: "Our team has been notified and will fix it."
    };
  }
  return {
    kind: "other",
    title: "The last sync did not finish",
    action: "We try again at the next sync. If this keeps happening, contact GBG support."
  };
}

function contactProblem(error = {}) {
  const text = String(error.error || error.error_message || "").toLowerCase();
  let reason = "GHL did not accept this contact.";
  let fix = "Check the contact's details in InTouch.";
  if (/email/.test(text)) {
    reason = "The email address is not valid.";
    fix = "Correct the email in InTouch and it will sync next time.";
  } else if (/phone/.test(text)) {
    reason = "The phone number is not valid.";
    fix = "Correct the phone number in InTouch and it will sync next time.";
  } else if (/country/.test(text)) {
    reason = "The country is not valid.";
    fix = "Correct the address country in InTouch.";
  } else if (/duplicate/.test(text)) {
    reason = "Another contact already uses this email or phone.";
    fix = "Check for a duplicate contact in your CRM.";
  }
  return {
    name: error.name || [error.firstName, error.lastName].filter(Boolean).join(" ") || "Unnamed contact",
    email: error.email || "",
    phone: error.phone || "",
    reason,
    fix
  };
}

module.exports = { syncProblem, contactProblem, LOGIN_CODES };

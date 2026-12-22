// =============================================================================
// GHL SSO: decrypt the user data a custom page receives from GHL.
//
// A custom menu page asks its parent window for the user data
// (postMessage "REQUEST_USER_DATA"). GHL answers with a string encrypted with
// the app's Shared Secret, in the CryptoJS / OpenSSL "Salted__" passphrase
// format: base64("Salted__" + 8-byte salt + AES-256-CBC ciphertext), with the
// key and IV derived by EVP_BytesToKey (MD5, one iteration).
//
// Only the backend holds the shared secret, so the location ID it yields can
// be trusted. A location ID read from the browser address cannot.
// =============================================================================

const crypto = require("crypto");

const SALT_HEADER = Buffer.from("Salted__", "utf8");

function evpBytesToKey(passphrase, salt, keyLength = 32, ivLength = 16) {
  const password = Buffer.from(passphrase, "utf8");
  const blocks = [];
  let previous = Buffer.alloc(0);
  let total = 0;
  while (total < keyLength + ivLength) {
    previous = crypto.createHash("md5").update(Buffer.concat([previous, password, salt])).digest();
    blocks.push(previous);
    total += previous.length;
  }
  const bytes = Buffer.concat(blocks);
  return {
    key: bytes.subarray(0, keyLength),
    iv: bytes.subarray(keyLength, keyLength + ivLength)
  };
}

function ssoError(message, code = "SSO_INVALID") {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Decrypt GHL user data. Returns the parsed object, for example
 * { userId, companyId, role, type, activeLocation, userName, email }.
 * Throws SSO_INVALID when the payload was not made with this secret.
 */
function decryptUserData(encryptedData, sharedSecret = process.env.GHL_APP_SHARED_SECRET) {
  if (!sharedSecret) throw ssoError("GHL_APP_SHARED_SECRET is not configured.", "SSO_NOT_CONFIGURED");
  if (typeof encryptedData !== "string" || encryptedData.length < 24 || encryptedData.length > 20000) {
    throw ssoError("GHL user data is missing or malformed.");
  }

  let raw;
  try {
    raw = Buffer.from(encryptedData, "base64");
  } catch (_) {
    throw ssoError("GHL user data is not base64.");
  }
  if (raw.length < 32 || !raw.subarray(0, 8).equals(SALT_HEADER)) {
    throw ssoError("GHL user data has an unexpected format.");
  }

  const salt = raw.subarray(8, 16);
  const ciphertext = raw.subarray(16);
  const { key, iv } = evpBytesToKey(sharedSecret, salt);

  let plaintext;
  try {
    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (_) {
    throw ssoError("GHL user data could not be decrypted with the app secret.");
  }

  let data;
  try {
    data = JSON.parse(plaintext);
  } catch (_) {
    throw ssoError("GHL user data is not valid JSON.");
  }
  if (!data || typeof data !== "object") throw ssoError("GHL user data is empty.");
  return data;
}

/**
 * Encrypt in the same format. Used by tests and local development only.
 */
function encryptUserData(data, sharedSecret) {
  const salt = crypto.randomBytes(8);
  const { key, iv } = evpBytesToKey(sharedSecret, salt);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  return Buffer.concat([SALT_HEADER, salt, ciphertext]).toString("base64");
}

module.exports = { decryptUserData, encryptUserData };

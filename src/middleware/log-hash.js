const { createHmac } = require("node:crypto");

const { normalizeUserId } = require("../commons/utilities/user-id-utils");
const { createComponentLogger } = require("./logger");

const logger = createComponentLogger("log-hash.js");

/**
 * The hash that names a person in a log line, as `user_hash` or `actor_hash`
 * (ECCdigital/tickets#1419): HMAC-SHA-256 over the mail address, trimmed and
 * in lower case like a user id, with the instance's key `LOG_HASH_SECRET`,
 * as 64 lower-case hex characters, never cut.
 *
 * Without the key, or without an address, there is no hash: the field stays
 * out of the line (the logger drops `undefined`), never plain text and never
 * a hash without a key.
 *
 * ```js
 * logger.info(
 *   { logEvent: "auth.signin", result: "ok", userHash: personHash(email) },
 *   "Signed in",
 * );
 * ```
 *
 * @param {string} address The mail address of the person; without an
 *   account, the address that was entered
 * @return {string|undefined}
 */
function personHash(address) {
  const secret = logHashSecret();
  const normalized = normalizeUserId(address);
  if (!secret || !normalized) return undefined;
  return createHmac("sha256", secret).update(normalized).digest("hex");
}

/** The instance's key, or `undefined` where it is missing or blank. */
function logHashSecret() {
  const secret = process.env.LOG_HASH_SECRET;
  return secret && secret.trim() ? secret : undefined;
}

/**
 * Writes one error line with `err_code` `log_hash_secret_missing` when
 * `LOG_HASH_SECRET` is not set: the API runs on, but its lines name no
 * person. Called once at boot.
 *
 * @return {boolean} Whether the key is missing
 */
function reportIfHashSecretMissing() {
  if (logHashSecret()) return false;
  logger.error(
    { errCode: "log_hash_secret_missing" },
    "LOG_HASH_SECRET is not set: log lines carry neither user_hash nor actor_hash",
  );
  return true;
}

module.exports = { personHash, reportIfHashSecretMissing };

const createComponentLogger = require("../../middleware/logger");
const { personHash } = require("../../middleware/log-hash");

const logger = createComponentLogger("signin-log");

/** The results of a sign-in. */
const SIGNIN_RESULT = Object.freeze({ OK: "ok", REJECTED: "rejected" });

/**
 * Writes the line `auth.signin` of one sign-in (ECCdigital/tickets#1425): its
 * `method` (`password`, `sso`, `card`), its `result` (`ok`, `rejected`) and,
 * refused, the `reason` told apart (`unknown_user`, `wrong_password`,
 * `sso_account`, `not_verified`, `suspended`, `rate_limited`, …), while the
 * client gets one answer for several of them. The person is named by
 * `user_hash` alone, without an account by the address entered; never an IP.
 *
 * @param {Object} signin
 * @param {"password"|"sso"|"card"} signin.method
 * @param {"ok"|"rejected"} signin.result
 * @param {string} [signin.reason] Why it was refused
 * @param {"account"|"ip"} [signin.limit] The limit a `rate_limited` one passed;
 *   a card is an account here
 * @param {string} [signin.address] The account id, or the address entered
 */
function logSignin({ method, result, reason, limit, address }) {
  logger.info(
    {
      logEvent: "auth.signin",
      method,
      result,
      reason,
      limit,
      userHash: personHash(address),
    },
    result === SIGNIN_RESULT.OK ? "Signed in" : "Sign-in refused",
  );
}

module.exports = { SIGNIN_RESULT, logSignin };

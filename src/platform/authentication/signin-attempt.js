const RateLimiter = require("../../commons/services/rate-limit/rate-limiter");
const { TooManyRequestsError } = require("../../errors/BaseError");
const createComponentLogger = require("../../middleware/logger");
const { SIGNIN_RESULT, logSignin } = require("./signin-log");

const logger = createComponentLogger("signin-attempt");

/**
 * Gives an attempt back. A failure is only logged: the attempt stays counted,
 * but the sign-in keeps its own answer.
 */
async function giveBack(attempt) {
  try {
    await attempt.release();
  } catch (err) {
    logger.error({ err }, "Sign-in attempt could not be given back");
  }
}

/**
 * Runs `check`, the check of the credentials of one sign-in, as one attempt
 * against the limits. The attempt is counted before the check, so parallel
 * guesses cannot pass a limit; past one, `check` does not run at all
 * (ECCdigital/tickets#1510).
 *
 * Only wrong credentials count: `check` says so by calling the `countIt` it
 * gets. However it ends otherwise, also with an error, the attempt is given
 * back once, before the answer.
 *
 * @template T
 * @param {Object} attempt
 * @param {"password"|"card"} attempt.method For the line `auth.signin` of a
 *   refused attempt
 * @param {string} [attempt.address] The address entered, for the same line
 * @param {Object[]} attempt.perAccount The limits of the account or the card
 * @param {Object} attempt.perIp The limit of the client IP
 * @param {(countIt: () => void) => Promise<T>} check
 * @returns {Promise<T>} What `check` answers
 * @throws {TooManyRequestsError} Past a limit, with `retryAfterSeconds`
 */
async function countSigninAttempt(
  { method, address, perAccount, perIp },
  check,
) {
  const attempt = await RateLimiter.consumeAll([...perAccount, perIp]);
  if (!attempt.allowed) {
    logSignin({
      method,
      result: SIGNIN_RESULT.REJECTED,
      reason: "rate_limited",
      limit: attempt.deniedBy === perIp.name ? "ip" : "account",
      address,
    });
    throw new TooManyRequestsError("too_many_requests", {
      retryAfterSeconds: attempt.retryAfterSeconds,
    });
  }

  let counts = false;
  try {
    return await check(() => {
      counts = true;
    });
  } finally {
    if (!counts) await giveBack(attempt);
  }
}

module.exports = { countSigninAttempt };

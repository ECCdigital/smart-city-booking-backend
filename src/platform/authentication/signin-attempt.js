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
 * Runs `check`, a check of credentials, as one attempt against the limits.
 * The attempt is counted before the check, so parallel guesses cannot pass a
 * limit; past one, `check` does not run at all (ECCdigital/tickets#1510).
 *
 * Only wrong credentials stay counted: `check` says so by calling the
 * `keepCounted` it gets. However it ends otherwise, also with an error, the
 * attempt is given back once, before the answer.
 *
 * @template T
 * @param {Object} attempt
 * @param {Object[]} attempt.perAccount The limits of the account or the card
 * @param {Object} attempt.perIp The limit of the client IP
 * @param {(limit: "account"|"ip") => void} [attempt.onLimited] Called past a
 *   limit, with the one passed
 * @param {(keepCounted: () => void) => Promise<T>} check
 * @returns {Promise<T>} What `check` answers
 * @throws {TooManyRequestsError} Past a limit, with `retryAfterSeconds`
 */
async function countCredentialsAttempt(
  { perAccount, perIp, onLimited = () => {} },
  check,
) {
  const attempt = await RateLimiter.consumeAll([...perAccount, perIp]);
  if (!attempt.allowed) {
    onLimited(attempt.deniedBy === perIp.name ? "ip" : "account");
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

/**
 * `countCredentialsAttempt` for a sign-in: one past a limit writes its line
 * `auth.signin`.
 *
 * @template T
 * @param {Object} attempt As of `countCredentialsAttempt`, and for the line:
 * @param {"password"|"card"} attempt.method
 * @param {string} [attempt.address] The address entered
 * @param {(keepCounted: () => void) => Promise<T>} check
 * @returns {Promise<T>} What `check` answers
 * @throws {TooManyRequestsError} Past a limit, with `retryAfterSeconds`
 */
function countSigninAttempt({ method, address, ...attempt }, check) {
  const onLimited = (limit) =>
    logSignin({
      method,
      result: SIGNIN_RESULT.REJECTED,
      reason: "rate_limited",
      limit,
      address,
    });
  return countCredentialsAttempt({ ...attempt, onLimited }, check);
}

module.exports = { countCredentialsAttempt, countSigninAttempt };

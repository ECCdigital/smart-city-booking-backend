/**
 * What the account-neutral entry points share around a mail anyone may ask
 * for - verification, password reset, cancellation link: it goes out within
 * its limits or not at all, and only the log says which.
 */

const RateLimiter = require("../rate-limit/rate-limiter");

/**
 * Sends a mail within its limits. Only a mail that went out counts: one that
 * was skipped or failed gives the reservation back.
 *
 * @param {Object[]} limits The limits it counts against
 * @param {() => Promise<string|null|undefined>} send Sends it; answers why
 *   no mail went out, nothing where it did
 * @returns {Promise<string|null>} Why no mail went out, `rate_limited` past
 *   a limit; `null` when it went out
 * @throws {Error} What `send` throws
 */
async function sendWithinLimits(limits, send) {
  const gate = await RateLimiter.consumeAll(limits);
  if (!gate.allowed) return "rate_limited";

  let sent = false;
  try {
    const skipped = (await send()) ?? null;
    sent = skipped === null;
    return skipped;
  } finally {
    if (!sent) await gate.release();
  }
}

/**
 * Writes the outcome of a mail asked for: `ok` when it went out, else
 * `rejected` with why not.
 *
 * @param {Object} logger The logger of the service that sent it
 * @param {Object} event The line without its result
 * @param {string|null} skipped Why no mail went out, `null` when it did
 */
function logMailOutcome(logger, event, skipped) {
  if (skipped) {
    logger.info(
      { ...event, result: "rejected", reason: skipped },
      "No mail sent",
    );
  } else {
    logger.info({ ...event, result: "ok" }, "Mail sent");
  }
}

module.exports = { sendWithinLimits, logMailOutcome };

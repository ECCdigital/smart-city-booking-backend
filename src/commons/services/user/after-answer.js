const createComponentLogger = require("../../../middleware/logger");

const logger = createComponentLogger("after-answer.js");

/** The work under way; `whenIdle` lets a test wait for it. */
const inFlight = new Set();

/**
 * Runs work after the answer of an account-neutral entry point (signup,
 * verification resend, forgot password; ECCdigital/tickets#259): looking up
 * the address, creating the account and sending its mail never delay the
 * answer, so neither its time nor its status tells whether the address has
 * an account. What fails is logged as the event of the work with `result:
 * failed`, never answered.
 *
 * @param {() => Promise<*>} work
 * @param {Object} event The fields of the work's line: `logEvent`, the
 *   person as `userHash` and, where it has one, its `step`; never the address
 */
function afterAnswer(work, event) {
  const running = new Promise((resolve) => setImmediate(resolve))
    .then(work)
    .catch((error) =>
      logger.error(
        { ...event, result: "failed", err: error },
        "Work after the answer failed",
      ),
    )
    .finally(() => inFlight.delete(running));
  inFlight.add(running);
}

/** Resolves once every work under way has settled. */
async function whenIdle() {
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

module.exports = { afterAnswer, whenIdle };

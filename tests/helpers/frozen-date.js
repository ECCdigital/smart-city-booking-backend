/**
 * The date alone held still, timers run on: for tests over the harness,
 * whose bookings have a fixed date and would be over one day.
 */

const sinon = require("sinon");

/** Weeks before the bookings of the harness (`TIME_BEGIN`). */
const BEFORE_THE_BOOKINGS = Date.UTC(2027, 4, 3, 8);

/**
 * Sets the date, again as often as a test likes; `sinon.restore` ends it.
 *
 * @param {number} [now]
 * @returns {Object} The clock, to `tick` the date on
 */
function setDate(now = BEFORE_THE_BOOKINGS) {
  if (Date.clock) {
    Date.clock.setSystemTime(now);
  } else {
    sinon.useFakeTimers({ now, toFake: ["Date"] });
  }
  return Date.clock;
}

module.exports = { setDate };

/**
 * „Neuen Link anfordern“ (ECCdigital/tickets#1711): mails the cancellation
 * link of a booking again, for whoever has an old mail without a token or a
 * broken link. The caller names a booking number and learns nothing: all
 * that depends on it - the booking, its limits, the mail - runs after the
 * answer, so neither the answer nor its time tells whether there is such a
 * booking. The link goes to the address of the booking alone.
 */

const BookingManager = require("../../data-managers/booking-manager");
const { notify } = require("../../mail-service");
const createComponentLogger = require("../../../middleware/logger");
const { DOMAIN } = require("../authorization/reach");
const limits = require("../rate-limit/limits");
const RateLimiter = require("../rate-limit/rate-limiter");
const { afterAnswer } = require("../user/after-answer");
const { logMailOutcome, sendWithinLimits } = require("../user/mail-on-request");
const { eventsOf } = require("./booking-end");
const { blockedReasonOf } = require("./cancellation-request-service");

const logger = createComponentLogger("cancellation-link-request");

/** The line of a link asked for, without its result. */
const linkRequest = (tenantId) => ({
  logEvent: "booking.cancellation_link",
  tenantId,
});

/**
 * Takes the request for a new cancellation link. The limit per IP is the one
 * thing that answers visibly: it counts every request alike, whatever number
 * it names.
 *
 * @param {{ tenantId: string, bookingId: string, ip: string }} params
 * @throws {TooManyRequestsError} Past the limit per IP
 */
async function requestCancellationLink({ tenantId, bookingId, ip }) {
  await RateLimiter.enforce(limits.cancellationLinkPerIp(ip));

  afterAnswer(async () => {
    const booking = await BookingManager.getBooking(
      bookingId,
      tenantId,
      DOMAIN,
    );
    const skipped = booking
      ? await sendCancellationLink(booking)
      : "unknown_booking";
    // The number of an unknown booking is whatever the caller typed: it
    // stays out of the line.
    const event = { ...linkRequest(tenantId), bookingId: booking?.id };
    logMailOutcome(logger, event, skipped);
  }, linkRequest(tenantId));
}

/**
 * Mails the link where the booker can cancel the booking and its limits
 * allow it; otherwise does nothing. A failed send rethrows.
 *
 * @param {Object} booking
 * @returns {Promise<string|null>} Why no mail went out, for the log; `null`
 *   when it went out
 */
async function sendCancellationLink(booking) {
  const blockedReason = blockedReasonOf(booking, await eventsOf(booking));
  if (blockedReason) return blockedReason;

  const { tenantId, id: bookingId } = booking;
  return await sendWithinLimits(
    limits.cancellationLinkPerBooking({ tenantId, bookingId }),
    async () => {
      const outcomes = await notify("CANCELLATION_LINK", {
        tenantId,
        bookingIds: [bookingId],
      });
      return outcomes.some(({ status }) => status === "sent")
        ? null
        : outcomes[0]?.reason ?? "no_recipient";
    },
  );
}

module.exports = { requestCancellationLink };

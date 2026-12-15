/**
 * The cancellation request (glossary "Stornoanfrage"): the customer's wish
 * to cancel, kept as a hook `REJECT` at the booking with the reason and the
 * encrypted bank details until the customer confirms it. At most one is
 * open per booking.
 */

const { BOOKING_HOOK_TYPES } = require("../../entities/booking/bookingHook");

/** The hooks of a booking without any cancellation request. */
function withoutCancellationRequest(hooks = []) {
  return hooks.filter((hook) => hook?.type !== BOOKING_HOOK_TYPES.REJECT);
}

/**
 * The condition the confirmation of a request writes under (`store.save`
 * with `expectHook`): the booking still carries the very request confirmed,
 * its hook by id. So one that was replaced or went between the read and the
 * write cancels nothing.
 *
 * @param {string} requestId The hook id of the request confirmed
 * @returns {{ type: string, id: string, conflict: string }}
 */
function confirmedCancellationRequestCondition(requestId) {
  return {
    type: BOOKING_HOOK_TYPES.REJECT,
    id: requestId,
    conflict: "cancellation_request_changed",
  };
}

module.exports = {
  withoutCancellationRequest,
  confirmedCancellationRequestCondition,
};

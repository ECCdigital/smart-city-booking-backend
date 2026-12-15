/**
 * What the routes of the confirmation read (glossary "Stornoanfrage"): the
 * request the link of the second mail names by its id, what confirming it
 * would cancel and refund now, and whether it still may. The controller
 * answers; the lifecycle cancels.
 *
 * Both answers name bookings as a list, one entry for a single booking.
 */

const BookingManager = require("../../data-managers/booking-manager");
const TenantManager = require("../../data-managers/tenant-manager");
const { BOOKING_HOOK_TYPES } = require("../../entities/booking/bookingHook");
const { decryptBankDetails } = require("../../utilities/bank-details");
const { DOMAIN } = require("../authorization/reach");
const { isPaidBooking } = require("../booking-lifecycle/booking-lifecycle");
const BookingService = require("../checkout/booking-service");
const { eventsOf } = require("./booking-end");
const {
  assertNotBlocked,
  blockedReasonOf,
  bookingViewOf,
} = require("./cancellation-request-service");
const { NotFoundError } = require("../../../errors/BaseError");

/** The fields of a refund preview where nothing can be cancelled. */
const NO_REFUND = Object.freeze({
  originalAmountEur: null,
  refundAmountEur: null,
  cancellationFeeEur: null,
  suggestedRefundPercentage: null,
  appliedRefundPercentage: null,
  hoursBeforeStart: null,
  appliedTierHours: null,
  timeBeforeStart: null,
});

/**
 * The open request of the link with its booking and the events of that, or
 * `NotFoundError booking_hook_not_found`: the same for a request replaced,
 * confirmed or gone and for a booking that is not there, so no booking
 * number can be probed.
 *
 * @param {{ tenantId: string, bookingId: string, hookId: string }} link
 * @returns {Promise<{ request: Object, booking: Object, events: Object[] }>}
 */
async function requestOfLink({ tenantId, bookingId, hookId }) {
  const booking = await BookingManager.getBooking(bookingId, tenantId, DOMAIN);
  const request = booking?.hooks?.find(
    ({ id, type }) => id === hookId && type === BOOKING_HOOK_TYPES.REJECT,
  );
  if (!request) {
    throw new NotFoundError("booking_hook_not_found", { bookingId, hookId });
  }
  return { request, booking, events: await eventsOf(booking) };
}

/** A booking of the request: its state and what cancelling it now refunds. */
function confirmationEntryOf(tenant, booking, events) {
  const blockedReason = blockedReasonOf(booking, events);
  const cancellable = blockedReason === null;
  return {
    ...bookingViewOf(booking, events),
    status: booking.status,
    paid: isPaidBooking(booking),
    cancellable,
    blockedReason,
    refundPreview: cancellable
      ? BookingService.userCancellationRefundPreviewOf(tenant, booking)
      : null,
  };
}

/**
 * The preview of the confirmation. It names no more of the booker than the
 * page needs, nor the reason and the bank details of the request.
 *
 * @param {{ tenantId: string, bookingId: string, hookId: string }} link
 * @returns {Promise<Object>} The refund of now - its fields `null` where
 *   nothing can be cancelled - with `tenantName`, `paid`, `cancellable` and
 *   the `bookings`
 * @throws {NotFoundError} `booking_hook_not_found`
 */
async function cancellationConfirmationOf(link) {
  const { booking, events } = await requestOfLink(link);
  const tenant = await TenantManager.getTenant(link.tenantId, DOMAIN);
  const entry = confirmationEntryOf(tenant, booking, events);
  return {
    bookingId: booking.id,
    ...(entry.refundPreview ?? NO_REFUND),
    tenantName: tenant?.name ?? "",
    paid: entry.paid,
    cancellable: entry.cancellable,
    bookings: [entry],
  };
}

/**
 * The request the link confirms, where its booking can still be cancelled:
 * its reason and bank details for the lifecycle, and its booking as the
 * answer names it. A booking no longer live is the lifecycle's to refuse
 * (409 `invalid_transition`).
 *
 * @param {{ tenantId: string, bookingId: string, hookId: string }} link
 * @returns {Promise<{ reason?: string, bankDetails: Object|null, booking: Object }>}
 * @throws {NotFoundError} `booking_hook_not_found`
 * @throws {ConflictError} `booking_ended`
 * @throws {ForbiddenError} `booking_user_cancellation_disabled`
 */
async function confirmableCancellationRequestOf(link) {
  const { request, booking, events } = await requestOfLink(link);
  assertNotBlocked(booking, events);
  const { reason, bankDetails } = request.payload || {};
  return {
    reason,
    bankDetails: decryptBankDetails(bankDetails),
    booking: bookingViewOf(booking, events),
  };
}

module.exports = {
  cancellationConfirmationOf,
  confirmableCancellationRequestOf,
};

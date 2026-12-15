/**
 * What the routes of the cancellation request read (glossary
 * "Stornoanfrage"): the booking the signed link names, why its booker can
 * no longer cancel it, and the view of the cancellation page. The controller
 * answers; the lifecycle writes the request.
 */

const BookingManager = require("../../data-managers/booking-manager");
const TenantManager = require("../../data-managers/tenant-manager");
const { BOOKING_HOOK_TYPES } = require("../../entities/booking/bookingHook");
const { checkedBic, checkedIban } = require("../../utilities/iban-bic");
const { DOMAIN } = require("../authorization/reach");
const { isPaidBooking } = require("../booking-lifecycle/booking-lifecycle");
const { STATUS } = require("../booking-lifecycle/booking-state");
const BookingService = require("../checkout/booking-service");
const {
  CANCELLATION_ORIGINS,
} = require("../payment/cancellation-refund-service");
const { eventBeginOf, eventEndOf, eventsOf, isOver } = require("./booking-end");
const { isCancellationTokenOf } = require("./cancellation-link");
const { requiredReasonOf } = require("./withdrawal-request");
const { bookingSummaryOf } = require("./withdrawal-request-service");
const {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} = require("../../../errors/BaseError");

/** Why the booker cannot cancel a booking, as the view names it. */
const BLOCKED_REASON = Object.freeze({
  CANCELLED: "cancelled",
  REJECTED: "rejected",
  WITHDRAWN: "withdrawn",
  /** The booking, or the event of its ticket, is over. */
  ENDED: "ended",
  /** The cancellation policy of the booking. */
  POLICY: "policy",
});

/**
 * Why the booker cannot cancel the booking, `null` where they can: what
 * became of it first, then its end, then its policy.
 *
 * @param {Object} booking
 * @param {Object[]} events Its events
 * @returns {string|null} One of `BLOCKED_REASON`
 */
function blockedReasonOf(booking, events) {
  switch (booking.status) {
    case STATUS.CANCELLED:
      return BLOCKED_REASON.CANCELLED;
    case STATUS.WITHDRAWN:
      return BLOCKED_REASON.WITHDRAWN;
    case STATUS.REJECTED:
      // A request its booker cancelled ends `rejected` too; the audit says
      // who it was.
      return booking.cancellationRefund?.origin === CANCELLATION_ORIGINS.USER
        ? BLOCKED_REASON.CANCELLED
        : BLOCKED_REASON.REJECTED;
  }
  if (isOver(booking, events)) return BLOCKED_REASON.ENDED;
  return booking.cancellationPolicy?.userCancellable === true
    ? null
    : BLOCKED_REASON.POLICY;
}

/**
 * Refuses what the booker cannot cancel because it is over or its policy
 * forbids it. A booking no longer live is the lifecycle's to refuse (409
 * `invalid_transition`).
 *
 * @param {Object} booking
 * @param {Object[]} events Its events
 * @throws {ConflictError} `booking_ended`
 * @throws {ForbiddenError} `booking_user_cancellation_disabled`
 */
function assertNotBlocked(booking, events) {
  const params = { bookingId: booking.id };
  switch (blockedReasonOf(booking, events)) {
    case BLOCKED_REASON.ENDED:
      throw new ConflictError("booking_ended", params);
    case BLOCKED_REASON.POLICY:
      throw new ForbiddenError("booking_user_cancellation_disabled", params);
  }
}

/**
 * The booking of the link with its events, or `NotFoundError
 * booking_not_found`: the same for a token missing, wrong or signed for
 * something else and for a booking that is not there, so no booking number
 * can be probed.
 *
 * @param {{ tenantId: string, bookingId: string, token: * }} caller
 * @returns {Promise<{ booking: Object, events: Object[] }>}
 */
async function bookingOfLink({ tenantId, bookingId, token }) {
  const booking = isCancellationTokenOf(token, { tenantId, bookingId })
    ? await BookingManager.getBooking(bookingId, tenantId, DOMAIN)
    : null;
  if (!booking) {
    throw new NotFoundError("booking_not_found", { bookingId });
  }
  return { booking, events: await eventsOf(booking) };
}

/**
 * A booking as the pages of the cancellation show it: a ticket without
 * times of its own shows those of its event.
 *
 * @param {Object} booking
 * @param {Object[]} events Its events
 * @returns {Object}
 */
function bookingViewOf(booking, [event]) {
  return {
    ...bookingSummaryOf(booking),
    timeBegin: booking.timeBegin ?? eventBeginOf(event),
    timeEnd: booking.timeEnd ?? eventEndOf(event),
  };
}

/**
 * The view of the cancellation page. It names no more of the booker than
 * the page needs, and of an open request only that there is one: its id
 * confirms it, and only the booker's mail may carry that.
 *
 * @param {{ tenantId: string, bookingId: string, token: * }} caller
 * @returns {Promise<Object>}
 */
async function cancellationFormOf(caller) {
  const { booking, events } = await bookingOfLink(caller);
  const tenant = await TenantManager.getTenant(caller.tenantId, DOMAIN);
  const blockedReason = blockedReasonOf(booking, events);
  const cancellable = blockedReason === null;
  return {
    booking: bookingViewOf(booking, events),
    tenantName: tenant?.name ?? "",
    paid: isPaidBooking(booking),
    cancellable,
    blockedReason,
    contactHint:
      (blockedReason === BLOCKED_REASON.POLICY &&
        booking.cancellationPolicy?.contactHint?.trim()) ||
      null,
    refundPreview: cancellable
      ? BookingService.userCancellationRefundPreviewOf(tenant, booking)
      : null,
    openRequest:
      cancellable &&
      booking.getHooksByType(BOOKING_HOOK_TYPES.REJECT).length > 0,
  };
}

/**
 * The fields of a cancellation request, checked: the reason is mandatory,
 * the bank details are optional ("by e-mail"), an IBAN or BIC given has to
 * be valid. An unpaid booking has nothing to refund, its bank details are
 * dropped unseen.
 *
 * @param {{ reason?: string, bankDetails?: Object }} input
 * @param {{ paid: boolean }} options
 * @returns {{ reason: string, bankDetails: Object|null }}
 * @throws {BadRequestError} `reason_required`, `iban_invalid`,
 *   `bic_invalid`
 */
function checkCancellationRequest({ reason, bankDetails }, { paid }) {
  const fields = { reason: requiredReasonOf(reason), bankDetails: null };
  if (paid && bankDetails) {
    checkedIban(bankDetails.iban);
    checkedBic(bankDetails.bic);
    fields.bankDetails = bankDetails;
  }
  return fields;
}

/**
 * The fields of a cancellation request sent with the link, checked against
 * its booking. A booking no longer live is the lifecycle's to refuse (409
 * `invalid_transition`).
 *
 * @param {{ tenantId: string, bookingId: string, token: * }} caller
 * @param {{ reason?: string, bankDetails?: Object }} input
 * @returns {Promise<{ reason: string, bankDetails: Object|null }>}
 * @throws {NotFoundError} `booking_not_found`
 * @throws {ConflictError} `booking_ended`
 * @throws {ForbiddenError} `booking_user_cancellation_disabled`
 * @throws {BadRequestError} As `checkCancellationRequest`
 */
async function cancellationRequestOf(caller, input) {
  const { booking, events } = await bookingOfLink(caller);
  assertNotBlocked(booking, events);
  return checkCancellationRequest(input, { paid: isPaidBooking(booking) });
}

module.exports = {
  blockedReasonOf,
  assertNotBlocked,
  bookingViewOf,
  cancellationFormOf,
  cancellationRequestOf,
};

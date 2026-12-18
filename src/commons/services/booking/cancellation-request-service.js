/**
 * What the routes of the cancellation request read (glossary
 * "Stornoanfrage"): the booking the signed link names, why its booker can
 * no longer cancel it, the view of the cancellation page, and the request
 * itself over the lifecycle. The controller answers.
 */

const TenantManager = require("../../data-managers/tenant-manager");
const { BOOKING_HOOK_TYPES } = require("../../entities/booking/bookingHook");
const { checkedBic, checkedIban } = require("../../utilities/iban-bic");
const { DOMAIN } = require("../authorization/reach");
const {
  TRIGGER,
  bookingLifecycle,
  groupBookingLifecycle,
} = require("../booking-lifecycle");
const { isPaidBooking } = require("../booking-lifecycle/booking-lifecycle");
const { STATUS } = require("../booking-lifecycle/booking-state");
const BookingService = require("../checkout/booking-service");
const {
  CancellationRefundService,
  CANCELLATION_ORIGINS,
} = require("../payment/cancellation-refund-service");
const { eventsOf, firstBeginOf, isOver, lastEndOf } = require("./booking-end");
const { isCancellationTokenOf } = require("./cancellation-link");
const { requiredReasonOf } = require("./withdrawal-request");
const {
  bookingSummaryOf,
  loadSubject,
} = require("./withdrawal-request-service");
const {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} = require("../../../errors/BaseError");

/** What a cancellation request is for, as it names it. */
const SCOPE = Object.freeze({
  /** The booking of the link alone; also where none is named. */
  BOOKING: "booking",
  /** Every date of its series the booker can still cancel. */
  SERIES: "series",
});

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
 * The tenant's hint whom to ask instead, where the cancellation policy is
 * why the booker cannot cancel and there is one.
 *
 * @param {Object} booking
 * @param {string|null} blockedReason
 * @returns {string|null}
 */
function contactHintOf(booking, blockedReason) {
  if (blockedReason !== BLOCKED_REASON.POLICY) return null;
  return booking.cancellationPolicy?.contactHint?.trim() || null;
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
 * The dates a request for the whole series takes: those their booker can
 * cancel. None where the series is not offered: fewer than two are left, or
 * they are in different states.
 *
 * @param {{ booking: Object, events: Object[] }[]} dates The series
 * @returns {{ booking: Object, events: Object[] }[]}
 */
function cancellableSeriesOf(dates) {
  const cancellable = dates.filter(
    ({ booking, events }) => blockedReasonOf(booking, events) === null,
  );
  const states = new Set(cancellable.map(({ booking }) => booking.status));
  return cancellable.length > 1 && states.size === 1 ? cancellable : [];
}

/** Bookings with their events, as the rules read them. */
async function datesOf(bookings) {
  return await Promise.all(
    bookings.map(async (booking) => ({
      booking,
      events: await eventsOf(booking),
    })),
  );
}

/**
 * The booking of the link with its events and its series, or `NotFoundError
 * booking_not_found`: the same for a token missing, wrong or signed for
 * something else and for a booking that is not there, so no booking number
 * can be probed.
 *
 * @param {{ tenantId: string, bookingId: string, token: * }} caller
 * @returns {Promise<{ booking: Object, events: Object[], group: Object|null, bookings: Object[] }>}
 */
async function bookingOfLink({ tenantId, bookingId, token }) {
  const subject = isCancellationTokenOf(token, { tenantId, bookingId })
    ? await loadSubject(tenantId, bookingId)
    : null;
  if (!subject) {
    throw new NotFoundError("booking_not_found", { bookingId });
  }
  return { ...subject, events: await eventsOf(subject.booking) };
}

/**
 * A booking as the pages of the cancellation show it: tickets without
 * times of their own show those of their event, of several events from the
 * first begin to the last end.
 *
 * @param {Object} booking
 * @param {Object[]} events Its events
 * @returns {Object}
 */
function bookingViewOf(booking, events) {
  return {
    ...bookingSummaryOf(booking),
    timeBegin: booking.timeBegin ?? firstBeginOf(events),
    timeEnd: booking.timeEnd ?? lastEndOf(events),
  };
}

/** Whether a cancellation request of the booking waits for its confirmation. */
function hasOpenRequest(booking) {
  return booking.getHooksByType(BOOKING_HOOK_TYPES.REJECT).length > 0;
}

/**
 * The series of the link's booking as the page offers it: the dates a
 * request for the whole series takes, by object and period, and what they
 * bring back together. No id of them, of the group or of a request.
 *
 * @param {Object} tenant
 * @param {Object[]} bookings The bookings of the group
 * @returns {Promise<Object>}
 */
async function seriesView(tenant, bookings) {
  const dates = cancellableSeriesOf(await datesOf(bookings));
  const members = dates.map(({ booking }) => booking);
  const offered = dates.length > 0;
  return {
    offered,
    bookings: dates.map(({ booking, events }) => {
      const { title, bookableTitles, timeBegin, timeEnd } = bookingViewOf(
        booking,
        events,
      );
      return { title, bookableTitles, timeBegin, timeEnd };
    }),
    paid: members.some(isPaidBooking),
    refundPreview: offered
      ? CancellationRefundService.sumOf(
          members.map((booking) =>
            BookingService.userCancellationRefundPreviewOf(tenant, booking),
          ),
        )
      : null,
    openRequest: members.some(hasOpenRequest),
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
  const { booking, events, group, bookings } = await bookingOfLink(caller);
  const tenant = await TenantManager.getTenant(caller.tenantId, DOMAIN);
  const blockedReason = blockedReasonOf(booking, events);
  const cancellable = blockedReason === null;
  return {
    booking: bookingViewOf(booking, events),
    tenantName: tenant?.name ?? "",
    paid: isPaidBooking(booking),
    cancellable,
    blockedReason,
    contactHint: contactHintOf(booking, blockedReason),
    refundPreview: cancellable
      ? BookingService.userCancellationRefundPreviewOf(tenant, booking)
      : null,
    openRequest: cancellable && hasOpenRequest(booking),
    series: group ? await seriesView(tenant, bookings) : null,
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
 * A cancellation request sent with the link, checked against what it is
 * for: its booking, or with the scope `series` the dates the series is
 * offered for - the token of one date is enough for them. A booking no
 * longer live is the lifecycle's to refuse (409 `invalid_transition`).
 *
 * @param {{ tenantId: string, bookingId: string, token: * }} caller
 * @param {{ scope?: string, reason?: string, bankDetails?: Object }} input
 * @returns {Promise<{ fields: { reason: string, bankDetails: Object|null }, series: { groupBookingId: string, bookingIds: string[] }|null }>}
 *   The checked fields and, for a series, its dates
 * @throws {NotFoundError} `booking_not_found`
 * @throws {ConflictError} `booking_ended`, for a series
 *   `series_not_cancellable`
 * @throws {ForbiddenError} `booking_user_cancellation_disabled`
 * @throws {BadRequestError} `scope_invalid`, or as
 *   `checkCancellationRequest`
 */
async function cancellationRequestOf(caller, { scope, ...input }) {
  const link = await bookingOfLink(caller);
  switch (scope ?? SCOPE.BOOKING) {
    case SCOPE.BOOKING:
      return { fields: bookingRequestOf(link, input), series: null };
    case SCOPE.SERIES:
      return await seriesRequestOf(link, input);
    default:
      throw new BadRequestError("scope_invalid");
  }
}

/**
 * Sends a cancellation request with the link, as `cancellationRequestOf`
 * checks it: for its booking, or for the dates of its series at once.
 *
 * @param {{ tenantId: string, bookingId: string, token: * }} caller
 * @param {{ scope?: string, reason?: string, bankDetails?: Object }} input
 * @throws What `cancellationRequestOf` throws, and the lifecycle's
 *   `ConflictError invalid_transition`, for a series also where one of its
 *   dates was withdrawn or deleted meanwhile
 */
async function requestCancellation(caller, input) {
  const { tenantId, bookingId } = caller;
  const { fields, series } = await cancellationRequestOf(caller, input);
  const options = { trigger: TRIGGER.CUSTOMER, ...fields };
  if (series) {
    await groupBookingLifecycle.requestCancel(tenantId, series.groupBookingId, {
      ...options,
      bookingIds: series.bookingIds,
    });
  } else {
    await bookingLifecycle.requestCancel(tenantId, bookingId, options);
  }
}

/** The fields of a request for the whole series, and its dates. */
async function seriesRequestOf({ booking, group, bookings }, input) {
  const dates = cancellableSeriesOf(await datesOf(bookings));
  if (dates.length === 0) {
    throw new ConflictError("series_not_cancellable", {
      bookingId: booking.id,
    });
  }
  const members = dates.map((date) => date.booking);
  return {
    fields: checkCancellationRequest(input, {
      paid: members.some(isPaidBooking),
    }),
    series: {
      groupBookingId: group.id,
      bookingIds: members.map((member) => member.id),
    },
  };
}

/** The fields of a request for the booking of the link alone. */
function bookingRequestOf({ booking, events }, input) {
  assertNotBlocked(booking, events);
  return checkCancellationRequest(input, { paid: isPaidBooking(booking) });
}

module.exports = {
  BLOCKED_REASON,
  blockedReasonOf,
  contactHintOf,
  assertNotBlocked,
  bookingViewOf,
  datesOf,
  cancellationFormOf,
  requestCancellation,
};

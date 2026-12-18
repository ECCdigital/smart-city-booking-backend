/**
 * The confirmation of a cancellation request (glossary "Stornoanfrage"):
 * the request the link of the second mail names by its id, what confirming
 * it would cancel and refund now, and the confirmation itself over the
 * lifecycle. The controller answers.
 *
 * Both answers name the dates the request was for as a list, one entry for
 * a single booking. Of a series' request confirming cancels the dates that
 * still carry it and can still be cancelled, state by state where they are
 * in several, and leaves out the others.
 */

const createComponentLogger = require("../../../middleware/logger");
const BookingManager = require("../../data-managers/booking-manager");
const TenantManager = require("../../data-managers/tenant-manager");
const { BOOKING_HOOK_TYPES } = require("../../entities/booking/bookingHook");
const { decryptBankDetails } = require("../../utilities/bank-details");
const { DOMAIN } = require("../authorization/reach");
const {
  TRIGGER,
  bookingLifecycle,
  groupBookingLifecycle,
} = require("../booking-lifecycle");
const { isPaidBooking } = require("../booking-lifecycle/booking-lifecycle");
const BookingService = require("../checkout/booking-service");
const {
  CancellationRefundService,
} = require("../payment/cancellation-refund-service");
const {
  BLOCKED_REASON,
  assertNotBlocked,
  blockedReasonOf,
  bookingViewOf,
  contactHintOf,
  datesOf,
} = require("./cancellation-request-service");
const { ConflictError, NotFoundError } = require("../../../errors/BaseError");

const logger = createComponentLogger("cancellation-confirmation-service");

/** What the confirmation did with a booking of the request. */
const OUTCOME = Object.freeze({
  CANCELLED: "cancelled",
  /**
   * Not cancelled: the same link may confirm it again. Or another
   * cancellation of the series is not through with it yet.
   */
  FAILED: "failed",
  /** Not cancelled: there was nothing to confirm, `blockedReason` says why. */
  LEFT_OUT: "left_out",
});

/** Why a date still live is none of its series' request any more. */
const REQUEST_GONE = Object.freeze({
  /** A newer request for this date alone waits for its own confirmation. */
  REPLACED: "replaced",
  /** The request went with a cancellation that was taken back. */
  DROPPED: "dropped",
});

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

/** The open cancellation request of a booking with the id, if it has it. */
function requestAt(booking, hookId) {
  return booking?.hooks?.find(
    ({ id, type }) => id === hookId && type === BOOKING_HOOK_TYPES.REJECT,
  );
}

/**
 * The open request of the link with the bookings it was for and their
 * events, or `NotFoundError booking_hook_not_found`: the same for a request
 * replaced, confirmed or gone and for a booking that is not there, so no
 * booking number can be probed. The booking the link names may have lost
 * the request of a series, or be deleted, while other dates carry it.
 *
 * @param {{ tenantId: string, bookingId: string, hookId: string }} link
 * @returns {Promise<{ request: Object, series: { groupBookingId: string, bookingIds: string[] }|null, dates: { booking: Object, events: Object[] }[] }>}
 *   `series` of the request of a series alone; its dates in the order of
 *   the series, a deleted one left out
 */
async function requestOfLink({ tenantId, bookingId, hookId }) {
  const named = await BookingManager.getBooking(bookingId, tenantId, DOMAIN);
  const carrier = requestAt(named, hookId)
    ? named
    : await BookingManager.getBookingByHookId(tenantId, hookId, DOMAIN);
  const request = requestAt(carrier, hookId);
  const series = request?.payload?.series ?? null;
  const bookingIds = series?.bookingIds ?? [carrier?.id];
  if (!request || !bookingIds.includes(bookingId)) {
    throw new NotFoundError("booking_hook_not_found", { bookingId, hookId });
  }
  if (!series) {
    return { request, series, dates: await datesOf([carrier]) };
  }
  const found = await BookingManager.getBookings(tenantId, bookingIds, DOMAIN);
  const bookings = bookingIds
    .map((id) => found.find((booking) => booking.id === id))
    .filter(Boolean);
  return { request, series, dates: await datesOf(bookings) };
}

/**
 * How long a cancellation marked as being written is taken for one. Its
 * writes take moments: one older than this broke off without a word, and
 * stands.
 */
const TAKE_BACK_WINDOW_MS = 10 * 60 * 1000;

/**
 * Whether the booking is cancelled together with others that are not all
 * written yet: where one fails, its cancellation is taken back.
 */
function beingCancelled({ booking }) {
  const { pendingRun, cancelledAt } = booking.cancellationRefund ?? {};
  return Boolean(pendingRun) && Date.now() - cancelledAt < TAKE_BACK_WINDOW_MS;
}

/**
 * Why confirming the request does not cancel the booking, `null` where it
 * does: what became of the booking first, then of the request at it.
 */
function leftOutReasonOf(hookId, booking, events) {
  const blockedReason = blockedReasonOf(booking, events);
  if (blockedReason || requestAt(booking, hookId)) return blockedReason;
  return booking.getHooksByType(BOOKING_HOOK_TYPES.REJECT).length > 0
    ? REQUEST_GONE.REPLACED
    : REQUEST_GONE.DROPPED;
}

/** A booking of the request: its state and what cancelling it now refunds. */
function confirmationEntryOf(tenant, hookId, { booking, events }) {
  const blockedReason = leftOutReasonOf(hookId, booking, events);
  const cancellable = blockedReason === null;
  return {
    ...bookingViewOf(booking, events),
    status: booking.status,
    paid: isPaidBooking(booking),
    cancellable,
    blockedReason,
    contactHint: contactHintOf(booking, blockedReason),
    refundPreview: cancellable
      ? BookingService.userCancellationRefundPreviewOf(tenant, booking)
      : null,
  };
}

/**
 * The refund of now over the dates confirming cancels. Their sum, for one
 * date its whole preview: percentage, tier and time differ per date. What
 * comes back for a paid date and what stays due for an unpaid one do not
 * add up: where there are both, the sums are of the paid ones and
 * `unpaidRefundPreview` has those of the others.
 */
function refundOf(cancellable) {
  const sumOf = (entries) =>
    CancellationRefundService.sumOf(
      entries.map(({ refundPreview }) => refundPreview),
    );
  const paid = cancellable.filter((entry) => entry.paid);
  const unpaid = cancellable.filter(
    (entry) => !entry.paid && entry.refundPreview.originalAmountEur > 0,
  );
  return {
    ...NO_REFUND,
    ...(cancellable.length === 1 && cancellable[0].refundPreview),
    ...(cancellable.length > 1 && sumOf(paid.length > 0 ? paid : cancellable)),
    unpaidRefundPreview:
      paid.length > 0 && unpaid.length > 0 ? sumOf(unpaid) : null,
  };
}

/**
 * The preview of the confirmation. It names no more of the booker than the
 * page needs, nor the reason and the bank details of the request.
 *
 * @param {{ tenantId: string, bookingId: string, hookId: string }} link
 * @returns {Promise<Object>} The refund of now - its fields `null` where
 *   nothing can be cancelled - with `tenantName`, `paid`, `cancellable` and
 *   the `bookings`, those left out too
 * @throws {NotFoundError} `booking_hook_not_found`
 */
async function cancellationConfirmationOf(link) {
  const { dates } = await requestOfLink(link);
  const tenant = await TenantManager.getTenant(link.tenantId, DOMAIN);
  const bookings = dates.map((date) =>
    confirmationEntryOf(tenant, link.hookId, date),
  );
  const cancellable = bookings.filter((entry) => entry.cancellable);
  return {
    ...refundOf(cancellable),
    bookingId: link.bookingId,
    tenantName: tenant?.name ?? "",
    paid: (cancellable.length > 0 ? cancellable : bookings).some(
      ({ paid }) => paid,
    ),
    cancellable: cancellable.length > 0,
    bookings,
  };
}

/**
 * Confirms the request of the link: cancels what it asks for as the
 * customer, at the refund of now.
 *
 * @param {{ tenantId: string, bookingId: string, hookId: string }} link
 * @returns {Promise<Object[]>} The bookings of the request, each with its
 *   `outcome` and, where it was left out, the `blockedReason`
 * @throws {NotFoundError} `booking_hook_not_found`
 * @throws {ConflictError} `booking_ended` for a single booking,
 *   `no_date_cancellable` for a series, and the lifecycle's
 *   `invalid_transition` and `cancellation_request_changed`
 * @throws {ForbiddenError} `booking_user_cancellation_disabled` for a
 *   single booking
 */
async function confirmCancellationRequest(link) {
  const { request, series, dates } = await requestOfLink(link);
  const { reason, bankDetails } = request.payload || {};
  const fields = {
    trigger: TRIGGER.CUSTOMER,
    hookId: link.hookId,
    reason,
    bankDetails: decryptBankDetails(bankDetails),
  };
  return series
    ? await cancelDates(link, series, dates, fields)
    : await cancelSingle(link, dates[0], fields);
}

/** A booking of the request as the answer of the confirmation names it. */
function outcomeEntryOf({ booking, events }, outcome, blockedReason = null) {
  return { ...bookingViewOf(booking, events), outcome, blockedReason };
}

/**
 * Cancels the one booking of a request. One no longer live is the
 * lifecycle's to refuse (409 `invalid_transition`).
 */
async function cancelSingle({ tenantId }, date, fields) {
  assertNotBlocked(date.booking, date.events);
  await bookingLifecycle.cancel(tenantId, date.booking.id, fields);
  return [outcomeEntryOf(date, OUTCOME.CANCELLED)];
}

/**
 * Cancels the dates of a series' request that are left, one cancellation
 * per booking state, each standing for itself: where one fails, its dates
 * keep the request and the others are cancelled all the same; one that lost
 * the request meanwhile is left out. A date alone in its state is cancelled
 * as a single booking. Where every one fails it is the error of the first.
 * What the dates of a state are is read again before each further state: one
 * may be over by then.
 *
 * The answer names every date as it is at the end, whatever it was before:
 * one reinstated since it was cancelled is left out as such, one deleted is
 * in no list. One that another cancellation is still writing has failed, as
 * the same link confirms it again should it be taken back.
 */
async function cancelDates({ tenantId, bookingId }, series, dates, fields) {
  const reasonOf = ({ booking, events }) =>
    leftOutReasonOf(fields.hookId, booking, events);
  const cancellableOf = (current) =>
    current.filter((date) => !beingCancelled(date) && !reasonOf(date));
  const idsOf = (some) => some.map(({ booking }) => booking.id);
  const reread = async (ids) =>
    await datesOf(await BookingManager.getBookings(tenantId, ids, DOMAIN));

  const states = [
    ...Map.groupBy(
      cancellableOf(dates),
      ({ booking }) => booking.status,
    ).values(),
  ].map(idsOf);
  if (states.length === 0) {
    throw new ConflictError("no_date_cancellable", { bookingId });
  }

  // When each date was cancelled here, which tells it from another one's;
  // a number, as the stored time is read as a `Double` object.
  const cancelled = new Map();
  const errors = [];
  for (const [index, ids] of states.entries()) {
    try {
      const current =
        index === 0 ? ids : idsOf(cancellableOf(await reread(ids)));
      for (const booking of await cancelState(
        tenantId,
        series,
        current,
        fields,
      )) {
        const { cancelledAt } = booking.cancellationRefund;
        cancelled.set(booking.id, Number(cancelledAt));
      }
    } catch (err) {
      errors.push(err);
    }
  }
  if (cancelled.size === 0) throw errors[0];
  for (const err of errors) {
    // The answer is a success, so no request line names the error.
    logger[err instanceof ConflictError ? "info" : "error"](
      { err, tenantId, groupId: series.groupBookingId },
      "Some dates of a confirmed cancellation request were not cancelled",
    );
  }

  const now = await reread(idsOf(dates));
  return idsOf(dates)
    .map((id) => now.find(({ booking }) => booking.id === id))
    .filter(Boolean)
    .map((date) => {
      const { id, cancellationRefund } = date.booking;
      const reason = reasonOf(date);
      if (
        reason === BLOCKED_REASON.CANCELLED &&
        cancelled.get(id) === Number(cancellationRefund?.cancelledAt)
      ) {
        return outcomeEntryOf(date, OUTCOME.CANCELLED);
      }
      return !reason || beingCancelled(date)
        ? outcomeEntryOf(date, OUTCOME.FAILED)
        : outcomeEntryOf(date, OUTCOME.LEFT_OUT, reason);
    });
}

/**
 * Cancels dates of a series' request that share a state.
 *
 * @returns {Promise<Object[]>} The bookings cancelled: a date that left the
 *   series since it was read is not among them
 */
async function cancelState(tenantId, { groupBookingId }, bookingIds, fields) {
  if (bookingIds.length === 0) return [];
  if (bookingIds.length === 1) {
    const { booking } = await bookingLifecycle.cancel(
      tenantId,
      bookingIds[0],
      fields,
    );
    return [booking];
  }
  const outcome = await groupBookingLifecycle.cancelRequested(
    tenantId,
    groupBookingId,
    { ...fields, bookingIds },
  );
  return outcome.bookings;
}

module.exports = {
  cancellationConfirmationOf,
  confirmCancellationRequest,
};

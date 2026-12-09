/**
 * The payment events of the log standard (ECCdigital/tickets#1419):
 * `payment.start` for every start of a payment and `payment.notification`
 * for every notification of a payment provider, one line per booking, the
 * same for every provider. A line names the provider, the booking (and its
 * group), the result and, where there is one, the reason and the provider's
 * raw status code. It never names the person (`user_hash`) and never carries
 * a body of the provider.
 */

const createComponentLogger = require("../../../middleware/logger");
const { BaseError } = require("../../../errors/BaseError");
const BookingService = require("../checkout/booking-service");

const logger = createComponentLogger("payment");

/** The results of a payment event. */
const PAYMENT_RESULT = Object.freeze({
  OK: "ok",
  NOT_PAID: "not_paid",
  REJECTED: "rejected",
  SKIPPED: "skipped",
  FAILED: "failed",
});

/** The level of a line: error means someone has to act. */
function levelOf(logEvent, { result, reason, err }) {
  if (result === PAYMENT_RESULT.FAILED) {
    // A refusal of the lifecycle (a second notification for a booking paid
    // already, an aborted `pay`) is the lifecycle's to report.
    return logEvent === "payment.notification" && err instanceof BaseError
      ? "warn"
      : "error";
  }
  if (result === PAYMENT_RESULT.REJECTED) {
    if (reason === "hash_mismatch") return "error";
    if (reason === "missing_parameters") return "warn";
  }
  return "info";
}

const MESSAGES = {
  "payment.start": "Payment start",
  "payment.notification": "Payment notification",
};

/**
 * Writes one line of `logEvent` for every booking named, with `groupId`
 * where the payment is that of a group; one line without a booking where
 * none is known.
 */
function write(
  logEvent,
  { tenantId, paymentProvider, bookingIds, groupId },
  outcome,
) {
  const { result, reason, providerStatus, err } = outcome;
  const level = levelOf(logEvent, outcome);
  const ids = bookingIds?.length ? bookingIds : [undefined];
  for (const bookingId of ids) {
    logger[level](
      {
        logEvent,
        tenantId,
        paymentProvider: paymentProvider ?? undefined,
        bookingId,
        groupId: groupId ?? undefined,
        result,
        reason: reason ?? undefined,
        providerStatus:
          providerStatus === undefined || providerStatus === null
            ? undefined
            : String(providerStatus),
        err,
      },
      `${MESSAGES[logEvent]}: ${result}`,
    );
  }
}

/**
 * `payment.start` for the bookings of one start of a payment.
 *
 * @param {{ tenantId: string, paymentProvider?: string, bookingIds?: string[], groupId?: string|null }} payment
 * @param {{ result: string, reason?: string, err?: Error }} outcome
 */
function logPaymentStart(payment, outcome) {
  write("payment.start", payment, outcome);
}

/**
 * `payment.notification` for the bookings one notification of a provider
 * is about.
 *
 * @param {{ tenantId: string, paymentProvider?: string, bookingIds?: string[], groupId?: string|null }} payment
 * @param {{ result: string, reason?: string, providerStatus?: string|number, err?: Error }} outcome
 */
function logPaymentNotification(payment, outcome) {
  write("payment.notification", payment, outcome);
}

/**
 * The payment a line names: the provider of its first booking, the
 * bookings found - else the ids asked for - and the group where there is
 * one.
 *
 * @param {{ tenantId: string, bookings?: Object[]|null, bookingIds?: string[], groupId?: string|null }} params
 * @returns {{ tenantId: string, paymentProvider?: string, bookingIds: string[], groupId?: string|null }}
 */
function paymentOf({ tenantId, bookings, bookingIds, groupId }) {
  let ids = [];
  if (bookings) ids = bookings.map((booking) => booking.id);
  else if (Array.isArray(bookingIds)) ids = bookingIds;
  return {
    tenantId,
    paymentProvider: bookings?.[0]?.paymentProvider,
    bookingIds: ids,
    groupId,
  };
}

/**
 * The outcome of a notification about no booking: `booking_not_found`
 * where the query names one, `missing_parameters` where it names none.
 *
 * @param {string[]} ids The booking ids the query names
 */
function noBookingOutcome(ids) {
  return {
    result: PAYMENT_RESULT.REJECTED,
    reason: ids.length ? "booking_not_found" : "missing_parameters",
  };
}

/**
 * The outcome of a notification that threw: a notification about no
 * booking, or a failure with the code of the error.
 *
 * @param {Error} error What it threw, as the answer names it
 * @param {Object[]} bookings The bookings found
 * @param {string[]} ids The booking ids the query names
 */
function notificationFailureOf(error, bookings, ids) {
  if (bookings.length === 0) return noBookingOutcome(ids);
  return {
    result: PAYMENT_RESULT.FAILED,
    reason: error instanceof BaseError ? error.code : "internal_error",
    err: error,
  };
}

/**
 * The group of an aggregated payment, for its lines: the group the query
 * names, else the one its bookings form. Logging never fails the
 * notification: where the lookup fails, the lines go without a group.
 *
 * @param {string} tenantId
 * @param {string[]} ids The ids the query names, a group's among them
 * @param {Object[]} bookings The bookings of the notification
 * @returns {Promise<string|null>}
 */
async function groupIdOf(tenantId, ids, bookings) {
  const named = ids.find((id) => id.startsWith("G-"));
  if (named) return named;
  if (bookings.length === 0) return null;
  try {
    return await BookingService.getGroupBookingIdOf(
      tenantId,
      bookings.map((booking) => booking.id),
    );
  } catch {
    return null;
  }
}

module.exports = {
  PAYMENT_RESULT,
  groupIdOf,
  logPaymentNotification,
  logPaymentStart,
  noBookingOutcome,
  notificationFailureOf,
  paymentOf,
};

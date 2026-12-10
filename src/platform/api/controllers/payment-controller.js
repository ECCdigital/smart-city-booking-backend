const BookingManager = require("../../../commons/data-managers/booking-manager");
const { scopeOf } = require("../../../commons/services/authorization");
const BookingService = require("../../../commons/services/checkout/booking-service");
const createComponentLogger = require("../../../middleware/logger");
const { failRequestWith } = require("../../../middleware/logger");
const ApiResponse = require("../../../commons/utilities/api-response");
const PaymentUtils = require("../../../commons/utilities/payment-utils");
const AccessService = require("../../../commons/services/access/access-service");
const { BaseError } = require("../../../errors/BaseError");
const {
  LifecycleError,
  STATUS,
} = require("../../../commons/services/booking-lifecycle");
const {
  PaymentNotificationRejected,
} = require("../../../commons/services/payment/providers/payment-service");
const {
  PAYMENT_RESULT,
  groupIdOf,
  logPaymentNotification,
  logPaymentStart,
  noBookingOutcome,
  notificationFailureOf,
  paymentOf,
} = require("../../../commons/services/payment/payment-log");

const logger = createComponentLogger("payment-controller");

class PaymentController {
  /**
   * The error a payment notification answers: an aborted transition `pay`
   * as `set_booking_payed_failed` or `set_aggregated_booking_payed_failed`
   * (500), any other error as it is.
   */
  static _paymentErrorOf(err, aggregated) {
    return err instanceof LifecycleError
      ? new BaseError(
          aggregated
            ? "set_aggregated_booking_payed_failed"
            : "set_booking_payed_failed",
          500,
          { message: err.message },
        )
      : err;
  }

  /**
   * Answers an error of the lifecycle at a payment notification: the guard
   * and a missing booking with their status, an aborted transition `pay`
   * as `set_booking_payed_failed` or `set_aggregated_booking_payed_failed`
   * (500). Answers false for any other error, which the caller maps.
   */
  static _answerPaymentError(err, response, aggregated) {
    const error = PaymentController._paymentErrorOf(err, aggregated);
    if (!(error instanceof BaseError)) {
      return false;
    }
    ApiResponse.fail(response, error);
    return true;
  }

  static async createPayment(request, response) {
    const {
      params: { tenant: tenantId },
      body: { bookingIds: requestedIds, aggregated },
    } = request;
    let bookingIds = requestedIds;

    logger.debug(
      `Create payment request received for tenant ${tenantId}, bookingIds ${bookingIds}, aggregated ${aggregated}`,
    );

    let bookings = null;
    let groupBookingId = null;
    const logStart = (outcome) =>
      logPaymentStart(
        paymentOf({ tenantId, bookings, bookingIds, groupId: groupBookingId }),
        outcome,
      );

    // Without booking ids the lookup threw before the try and the request
    // never got an answer.
    if (!Array.isArray(bookingIds) || bookingIds.length === 0) {
      logStart({
        result: PAYMENT_RESULT.REJECTED,
        reason: "bookings_not_found",
      });
      response.status(400).send({ message: "Bookings not found", code: 0 });
      return;
    }

    bookings = await BookingManager.getBookings(
      tenantId,
      bookingIds,
      scopeOf(request),
    );

    if (!bookings) {
      logStart({
        result: PAYMENT_RESULT.REJECTED,
        reason: "bookings_not_found",
      });
      response.status(400).send({ message: "Bookings not found", code: 0 });
      return;
    }

    // A withdrawn date of a series is no longer paid for (ticket 1559), but
    // a payment link sent before the withdrawal still names it.
    const payable = bookings.filter(
      (booking) => booking.status !== STATUS.WITHDRAWN,
    );
    if (payable.length === 0) {
      logStart({ result: PAYMENT_RESULT.REJECTED, reason: "withdrawn" });
      response.status(400).send({ message: "Bookings not found", code: 0 });
      return;
    }
    bookings = payable;
    bookingIds = bookings.map((booking) => booking.id);

    if (!bookings.every((booking) => booking.isCommitted)) {
      logStart({ result: PAYMENT_RESULT.REJECTED, reason: "not_committed" });
      response
        .status(400)
        .send({ message: "All bookings must be committed", code: 1 });
      return;
    }

    if (bookings.some((booking) => booking.isPayed)) {
      logStart({ result: PAYMENT_RESULT.REJECTED, reason: "already_paid" });
      response
        .status(400)
        .send({ message: "All bookings must not be payed", code: 2 });
      return;
    }

    try {
      await AccessService.refreshHolds(tenantId, bookingIds);
    } catch (err) {
      logStart({
        result: PAYMENT_RESULT.FAILED,
        reason: "locker_unavailable",
        err,
      });
      failRequestWith(response, err);
      response.status(409).send({
        message: "Locker not available anymore.",
        code: 3,
      });
      return;
    }

    if (bookings.length > 1 && aggregated) {
      groupBookingId = await BookingService.getGroupBookingIdOf(
        tenantId,
        bookingIds,
      );
    }

    //TODO: Check if all bookings are in the same tenant and have the same payment provider

    // Check invoice payment permission
    if (bookings[0].paymentProvider?.toLowerCase() === "invoice") {
      const userId = request.user?.id;
      const isPermitted = await PaymentUtils.checkInvoicePermission(
        tenantId,
        userId,
      );
      if (!isPermitted) {
        logStart({
          result: PAYMENT_RESULT.REJECTED,
          reason: "invoice_not_permitted",
        });
        response.status(403).send({
          message: "Sie sind nicht berechtigt, per Rechnung zu bezahlen.",
          code: 4,
        });
        return;
      }
    }

    // Where it failed, for the reason of `payment.start`.
    let reason = "payment_provider_unavailable";
    try {
      logger.debug(
        `Getting payment service for tenant ${tenantId}, bookingIds ${bookingIds}, paymentProvider ${bookings[0].paymentProvider}, aggregated ${aggregated}, groupBookingId ${groupBookingId}`,
      );

      let paymentService = await PaymentUtils.getPaymentService(
        tenantId,
        bookingIds,
        bookings[0].paymentProvider,
        { aggregated, groupBookingId },
      );

      reason = "payment_failed";
      const data = await paymentService?.createPayment();

      logStart(
        paymentService
          ? { result: PAYMENT_RESULT.OK }
          : { result: PAYMENT_RESULT.SKIPPED, reason: "no_payment_service" },
      );
      response.status(200).send({ paymentData: data, bookings });
    } catch (error) {
      logStart({ result: PAYMENT_RESULT.FAILED, reason, err: error });
      failRequestWith(response, error);
      response.sendStatus(400);
    }
  }

  static async paymentNotificationGET(request, response) {
    await PaymentController._paymentNotification(
      request,
      response,
      request.query,
    );
  }

  static async paymentNotificationPOST(request, response) {
    await PaymentController._paymentNotification(
      request,
      response,
      request.body,
    );
  }

  /**
   * A provider's notification (GET: in the query, POST: in the body) about
   * the bookings the query names: one line `payment.notification` per
   * booking with the result the provider answers.
   */
  static async _paymentNotification(request, response, notification) {
    const {
      params: { tenant: tenantId },
      query: { id: bookingId, ids: bookingIds, aggregated },
    } = request;

    const isAggregated = aggregated === "true";

    let aggregatedBookingIds = bookingIds
      ? bookingIds
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
      : [];
    if (bookingId) {
      aggregatedBookingIds.push(bookingId);
    }
    aggregatedBookingIds = aggregatedBookingIds.filter((id) => !!id);

    // The provider's callback is authorized by the payment's reference
    // (`tokenAuthorized`): the domain reads its bookings.
    const bookings = await BookingService.getBookingsOfPayment(
      tenantId,
      aggregatedBookingIds.filter((id) => !!id),
    );

    // The bookings of the notification being processed, for the line of a
    // notification that fails.
    let current = isAggregated ? bookings : [];
    const logOutcome = async (of, outcome) =>
      logPaymentNotification(
        paymentOf({
          tenantId,
          bookings: of,
          groupId: isAggregated
            ? await groupIdOf(tenantId, aggregatedBookingIds, of)
            : null,
        }),
        outcome,
      );

    try {
      if (isAggregated) {
        const options = { aggregated: isAggregated };
        let paymentService = await PaymentUtils.getPaymentService(
          tenantId,
          bookings.map((booking) => booking.id),
          bookings[0].paymentProvider,
          options,
        );
        const outcome = await paymentService.paymentNotification(notification);
        await logOutcome(bookings, outcome);
      } else {
        for (const booking of bookings) {
          current = [booking];
          let paymentService = await PaymentUtils.getPaymentService(
            tenantId,
            booking.id,
            booking.paymentProvider,
          );
          const outcome =
            await paymentService.paymentNotification(notification);
          await logOutcome(current, outcome);
        }
        if (bookings.length === 0) {
          await logOutcome([], noBookingOutcome(aggregatedBookingIds));
        }
      }

      response.sendStatus(200);
    } catch (err) {
      await logOutcome(
        current,
        err instanceof PaymentNotificationRejected
          ? err.outcome
          : notificationFailureOf(
              PaymentController._paymentErrorOf(err, isAggregated),
              bookings,
              aggregatedBookingIds,
            ),
      );
      // The lifecycle's guard, e.g. a second notification for a booking
      // paid already: 409 invalid_transition, nothing changed. An aborted
      // payment answers the error code of before, a 500.
      if (PaymentController._answerPaymentError(err, response, isAggregated)) {
        return;
      }
      failRequestWith(response, err);
      response.sendStatus(400);
    }
  }

  static async paymentResponse(request, response) {
    const {
      query: { id: bookingId, ids: bookingIds, tenant: tenantId, aggregated },
    } = request;

    const isAggregated = aggregated === "true";

    logger.debug(
      `Payment response received for tenant ${tenantId}, bookingId ${bookingId}, bookingIds ${bookingIds}, aggregated ${isAggregated}`,
    );

    let aggregatedBookingIds = bookingIds
      ? bookingIds
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
      : [];
    if (bookingId) {
      aggregatedBookingIds.push(bookingId);
    }

    // The provider's callback is authorized by the payment's reference
    // (`tokenAuthorized`): the domain reads its bookings.
    const bookings = await BookingService.getBookingsOfPayment(
      tenantId,
      aggregatedBookingIds.filter((id) => !!id),
    );
    if (!bookings.length) {
      logger.warn(
        `${tenantId} -- could not get booking for bookingId ${bookingId}.`,
      );
      response.sendStatus(404);
      return;
    }
    try {
      if (isAggregated) {
        const options = { aggregated: true };
        let paymentService = await PaymentUtils.getPaymentService(
          tenantId,
          bookings.map((booking) => booking.id),
          bookings[0].paymentProvider,
          options,
        );
        const url = await paymentService.paymentResponse();
        response.redirect(302, url);
      } else {
        const urls = [];
        for (const booking of bookings) {
          let paymentService = await PaymentUtils.getPaymentService(
            tenantId,
            booking.id,
            booking.paymentProvider,
          );
          urls.push({
            bookingId: booking.id,
            url: await paymentService.paymentResponse(),
          });
        }

        const firstUrl = urls[0].url;
        const url = new URL(firstUrl);
        const params = new URLSearchParams(url.search);
        const bookingIds = urls.map((booking) => booking.bookingId);
        params.set("ids", bookingIds.join(","));
        url.search = params.toString();
        response.redirect(302, url);
      }
    } catch (error) {
      failRequestWith(response, error);
      response.sendStatus(400);
    }
  }

  /**
   * The connection test of a provider: the right is the router's
   * (`tenant.paymentTest`, the tenant of the route - it read the tenant
   * from the body of a GET before).
   */
  static async testConnection(request, response) {
    const { tenant: tenantId, provider } = request.params;

    try {
      const paymentService = await PaymentUtils.getPaymentService(
        tenantId,
        null,
        provider,
        {},
      );

      const result = await paymentService.testConnection();

      const statusCode = result.success ? 200 : 503;
      response.status(statusCode).send(result);
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send({
        success: false,
        message: error.message,
      });
    }
  }
}

module.exports = PaymentController;

const {
  BookableManager,
} = require("../../../commons/data-managers/bookable-manager");
const BookingManager = require("../../../commons/data-managers/booking-manager");
const { Booking } = require("../../../commons/entities/booking/booking");
const createComponentLogger = require("../../../middleware/logger");
const { failRequestWith } = require("../../../middleware/logger");
const ReceiptService = require("../../../commons/services/payment/receipt-service");
const InvoiceService = require("../../../commons/services/payment/invoice-service");
const {
  issueByAdministration,
} = require("../../../commons/services/documents/document-issuance");
const {
  BaseError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} = require("../../../errors/BaseError");
const ApiResponse = require("../../../commons/utilities/api-response");
const {
  assertPaymentMethod,
} = require("../../../commons/utilities/payment-methods");
const BookingService = require("../../../commons/services/checkout/booking-service");
const BookingCheckout = require("../../../commons/services/checkout/booking-checkout");
const {
  bookingLifecycle,
  bookingDeletion,
  assertDeletionConfirmed,
  STATUS,
  TRANSITION,
  TRIGGER,
} = require("../../../commons/services/booking-lifecycle");
const { answerTransitionError } = require("./transition-error-answer");
const {
  withCustomerUploadState,
  customerUploadScopeOf,
} = require("./customer-upload-answer");

const {
  findReinstatementConflicts,
} = require("../../../commons/services/checkout/reinstatement-conflicts");
const {
  CheckoutPolicy,
} = require("../../../commons/services/checkout/checkout-policy");
const WorkflowService = require("../../../commons/services/workflow/workflow-service");
const {
  scopeOf,
  reachesOf,
  PUBLIC,
  REACH,
  decidableStatusOf,
} = require("../../../commons/services/authorization");
const {
  resolveCheckoutId,
} = require("../../../commons/utilities/checkout-utils");
const CancellationReceiptService = require("../../../commons/services/payment/cancellation-service");
const WithdrawalService = require("../../../commons/services/payment/withdrawal-service");
const mailService = require("../../../commons/mail-service");
const {
  withCustomerView,
} = require("../../../commons/services/booking/booking-customer-view");
const TenantManager = require("../../../commons/data-managers/tenant-manager");
const {
  withdrawalRequestBankDetailsOf,
} = require("../../../commons/services/booking/withdrawal-request");
const {
  cancellationConfirmationOf,
  confirmCancellationRequest,
} = require("../../../commons/services/booking/cancellation-confirmation-service");
const {
  cancellationFormOf,
  requestCancellation,
} = require("../../../commons/services/booking/cancellation-request-service");
const {
  requestCancellationLink,
} = require("../../../commons/services/booking/cancellation-link-request");
const {
  CancellationRefundService,
  refundBankDetails,
} = require("../../../commons/services/payment/cancellation-refund-service");

const logger = createComponentLogger("booking-controller");

/**
 * A booking as the request describes it, for the update and the upsert
 * decision - the create does not read one (`createBooking`). On an update
 * the state is not an input: a `status` the client sends back from a GET
 * would otherwise outrank the flags it edited, so it is discarded here.
 */
function bookingFromRequest(body = {}) {
  const fields = { ...body };
  delete fields.status;
  return new Booking(fields);
}

/** The error body the cancellation page reads. */
const codeAndMessage = (error) => ({
  code: error.code,
  message: error.message,
});

/**
 * Web Controller for Bookings.
 */
class BookingController {
  /** Answers the 404 of a booking that is not there for this request. */
  static _notFound(response, bookingId) {
    return ApiResponse.fail(
      response,
      new NotFoundError("booking_not_found", { bookingId }),
    );
  }

  static anonymizeBooking(booking) {
    return {
      id: booking.id,
      tenantId: booking.tenantId,
      bookableIds: booking.bookableIds,
      timeBegin: booking.timeBegin,
      timeEnd: booking.timeEnd,
    };
  }

  /**
   * Get all bookings. With the public flag the anonymized projection of every
   * booking, for anyone; otherwise the bookings within the reach of the
   * request (glossary "Reichweite") - the public has none and is refused.
   * @param request
   * @param response
   * @param next
   * @returns {Promise<void>}
   */
  static async getBookings(request, response, next) {
    try {
      const tenant = request.params.tenant;

      if (request.query.public === "true") {
        // The public's view, whoever asks (ADR 0003: a handler asks
        // narrower than its right, never wider): the manager answers the
        // bookings of the bookables the public's list carries, and a
        // tenant without a public projection has none (the public's 404,
        // staff included). The anonymizing itself is the handler's.
        const bookings = await BookingManager.getTenantBookings(tenant, PUBLIC);
        const anonymizedBookings = bookings.map((b) =>
          BookingController.anonymizeBooking(b),
        );

        return response.status(200).send(anonymizedBookings);
      }

      if (request.reach === "public") {
        logger.warn(
          `${tenant} -- could not get bookings. User is not authenticated`,
        );
        return next(new ForbiddenError());
      }

      // `?refundState=open` narrows the list to the bookings whose refund
      // is still to be paid out (glossary "Erstattungsstand").
      const refundState = request.query.refundState;
      if (refundState !== undefined) {
        CancellationRefundService.validateRefundState(refundState);
      }

      const allowedBookings = await BookingManager.getTenantBookings(
        tenant,
        scopeOf(request),
        {
          populate: request.query.populate === "true",
          ...(refundState !== undefined && { refundState }),
        },
      );

      await withCustomerUploadState(
        allowedBookings,
        allowedBookings,
        customerUploadScopeOf(request),
      );

      response.status(200).send(allowedBookings);
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send("Could not get bookings");
    }
  }

  /**
   * Get all Bookings assigned to the current user.
   * @param request
   * @param response
   * @returns {Promise<void>}
   */
  static async getAssignedBookings(request, response) {
    try {
      const tenant = request.params.tenant;

      // "My bookings" is the domain's read by the user (`self` reaches no
      // record, ticket 22). Not populated: `_populated` names the workflow
      // status, which is the administration's (ECCdigital/tickets#255).
      const bookings = await BookingService.getAssignedBookings(
        request.principal.userId,
        { tenantId: tenant ?? null },
      );

      // The tenant snapshot and the event core data a customer's pages
      // render from (tenant supervision spec §5.2), whatever the level of
      // the tenant - the booking is the customer's contract with it. Each
      // booking only in its customer fields (ECCdigital/tickets#255).
      const view = await withCustomerView(
        bookings,
        (booking) => booking.exportCustomer(),
        { withWithdrawalUrl: true },
      );
      // Each with its group, for proofs handed in for several bookings of
      // a series at once.
      await withCustomerUploadState(view, bookings, null, { withGroup: true });

      response.status(200).send(view);
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("Could not get assigned bookings");
    }
  }

  /**
   * Get all Bookings including those that have a relation to parent or child bookables.
   * With the public flag the anonymized projection of every booking, for
   * anyone; otherwise the bookings within the reach of the request (glossary
   * "Reichweite") - the public has none and is refused.
   * @param request
   * @param response
   * @param next
   * @returns {Promise<void>}
   */
  static async getRelatedBookings(request, response, next) {
    try {
      const tenant = request.params.tenant;
      const bookableId = request.params.id;

      const isPublicView = request.query.public === "true";
      const includeRelatedBookings = request.query.related === "true";
      const includeParentBookings = request.query.parent === "true";

      if (!isPublicView && request.reach === "public") {
        return next(new ForbiddenError());
      }
      const scope = isPublicView ? PUBLIC : scopeOf(request);
      if (isPublicView) {
        // The bookable of the route as the public reaches it (ADR 0003);
        // none there is the public's 404, naming no reason (spec §5.2).
        const bookable = await BookableManager.getBookable(
          bookableId,
          tenant,
          PUBLIC,
        );
        if (!bookable) {
          throw new NotFoundError("offer_not_found", { id: bookableId });
        }
      }

      // The second question of the route: a bookable assigned to the user
      // (glossary "Zugewiesener User") is theirs, its bookings read whole.
      const reaches = reachesOf(request);
      let bookings = await BookingManager.getRelatedBookings(
        tenant,
        bookableId,
        scope,
        reaches,
      );

      if (includeRelatedBookings) {
        // The dependents within the same reach: under `public` what the
        // projection lists of them (spec §5.2: no leak over aggregates).
        const relatedBookables = await BookableManager.getRelatedBookables(
          bookableId,
          tenant,
          scope,
        );

        let relatedBookings = [];
        for (let relatedBookable of relatedBookables) {
          const bookingsForRelated = await BookingManager.getRelatedBookings(
            tenant,
            relatedBookable.id,
            scope,
            reaches,
          );
          relatedBookings = relatedBookings.concat(bookingsForRelated || []);
        }
        bookings = bookings.concat(relatedBookings);
      }

      if (includeParentBookings) {
        const parentBookables = await BookableManager.getAncestorBookables(
          bookableId,
          tenant,
          scope,
        );
        let parentBookings = [];
        for (let parentBookable of parentBookables) {
          const bookingsForParent = await BookingManager.getRelatedBookings(
            tenant,
            parentBookable.id,
            scope,
            reaches,
          );
          parentBookings = parentBookings.concat(bookingsForParent || []);
        }
        bookings = bookings.concat(parentBookings);
      }

      bookings = Array.from(
        new Map(bookings.map((booking) => [booking.id, booking])).values(),
      );

      if (isPublicView) {
        const anonymizedBookings = bookings.map((b) => {
          return {
            id: b.id,
            tenantId: b.tenantId,
            bookableId: b.bookableId,
            timeBegin: b.timeBegin,
            timeEnd: b.timeEnd,
          };
        });

        response.status(200).send(anonymizedBookings);
      } else {
        // The references of customer uploads never leave; the route reads
        // no state of them.
        await withCustomerUploadState(
          bookings,
          bookings,
          customerUploadScopeOf(request),
        );
        response.status(200).send(bookings);
      }
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send("Could not get related bookings");
    }
  }

  /**
   * Get a single booking.
   * @param request
   * @param response
   * @returns {Promise<void>}
   */
  static async getBooking(request, response) {
    try {
      const tenantId = request.params.tenant;
      const id = request.params.id;

      if (id) {
        // The booking within the reach of the request; none there is a 404.
        const booking = await BookingManager.getBooking(
          id,
          tenantId,
          scopeOf(request),
          { populate: true },
        );
        if (!booking) {
          return BookingController._notFound(response, id);
        }
        await withCustomerUploadState(
          [booking],
          [booking],
          customerUploadScopeOf(request),
        );
        response.status(200).send(booking);
      } else {
        response.sendStatus(400);
      }
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("Could not get booking");
    }
  }

  /**
   * Get the status of a booking.
   *
   * @param request
   * @param response
   * @returns {Promise<void>}
   */
  static async getBookingStatus(request, response) {
    try {
      const tenantId = request.params.tenant;
      const ids = request.params.ids;

      if (ids) {
        const splitIds = ids.split(",");

        const bookings = await BookingManager.getBookings(
          tenantId,
          splitIds,
          scopeOf(request),
        );
        // The tenant snapshot and the event core data a customer's page
        // renders from (tenant supervision spec §5.2), whatever the level.
        // A lookup by booking number, so without the participation link.
        const bookingsStatus = await withCustomerView(
          bookings,
          (booking) => booking.exportStatus(),
          { withParticipationLink: false },
        );

        response.status(200).send(bookingsStatus);
      } else {
        logger.warn(
          `${tenantId} -- could not get booking status. No booking ID provided`,
        );
        response.sendStatus(400);
      }
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("Could not get booking status");
    }
  }

  static async createBooking(request, response, next) {
    const user = request.user;
    const tenantId = request.params.tenant;

    // `POST /:tenant/bookings`, the manual booking of the administration.
    // The body as sent is the checkout's: `status` names the state the
    // booking starts in (booking strand ticket 1), so no entity is read
    // off it here.
    const { checkoutId } = await resolveCheckoutId(
      undefined,
      request.body.mail,
      tenantId,
    );

    try {
      const newBooking = await BookingCheckout.createSingleBooking({
        tenantId,
        user,
        simulate: false,
        bookingAttempt: request.body,
        policy: CheckoutPolicy.ADMIN_MANUAL,
        checkoutId,
        // The proofs the staff hands in with it, if sent as multipart.
        customerUploadFiles: request.customerUploadFiles ?? [],
      });
      return response.status(200).send(newBooking);
    } catch (err) {
      next(err);
    }
  }

  static async updateBooking(request, response, next) {
    try {
      const tenant = request.params.tenant;
      const user = request.user;
      const booking = bookingFromRequest(request.body);

      const savedBooking = await BookingCheckout.updateBooking(
        tenant,
        booking,
        {
          requestBody: request.body,
          userId: user.id,
          deletesOwnOnly: request.reaches?.delete === REACH.OWN,
        },
      );

      await WorkflowService.updateTask(
        tenant,
        booking.id,
        request.body._populated?.workflowStatus,
      );

      response.status(201).send(savedBooking);
    } catch (err) {
      next(err);
    }
  }

  static async removeBooking(request, response) {
    try {
      const tenant = request.params.tenant;
      const user = request.user;

      const id = request.params.id;
      if (id) {
        const booking = await BookingManager.getBooking(
          id,
          tenant,
          scopeOf(request),
        );
        if (!booking) {
          return BookingController._notFound(response, id);
        }
        // A confirmed or paid booking goes only with `?confirmed=true`.
        assertDeletionConfirmed([booking], request.query.confirmed === "true");

        // Deleted on its own, the booking also leaves its series.
        await bookingDeletion.removeAlone(tenant, id, { actorId: user?.id });
        await WorkflowService.removeTask(tenant, id);
        response.sendStatus(200);
      } else {
        response.sendStatus(400);
      }
    } catch (err) {
      if (err instanceof ConflictError) {
        return ApiResponse.fail(response, err);
      }
      failRequestWith(response, err);
      response.status(500).send("Could not remove booking");
    }
  }

  static async commitBooking(request, response) {
    try {
      const tenant = request.params.tenant;
      const user = request.user;
      const id = request.params.id;
      if (!id) {
        return response.sendStatus(400);
      }

      const booking = await BookingManager.getBookingToDecide(
        id,
        tenant,
        scopeOf(request),
      );
      if (!booking) {
        const error = new NotFoundError("booking_not_found", { bookingId: id });
        return response.status(error.statusCode).json(error.toJSON());
      }

      // The consistency check in front of the transition keeps its
      // answer; the transition itself throws or succeeds.
      const errors = BookingService.transitionErrors(TRANSITION.CONFIRM, [
        booking,
      ]);
      if (errors.length > 0) {
        return response.status(200).json({
          success: false,
          data: null,
          errors,
        });
      }

      await bookingLifecycle.confirm(tenant, booking.id, {
        trigger: TRIGGER.ADMIN,
        actorId: user?.id,
      });

      return response.status(200).json({
        success: true,
        data: null,
        errors: [],
      });
    } catch (err) {
      answerTransitionError(err, response, {
        code: "booking_commit_failed",
        fallback: "Could not commit booking",
      });
    }
  }

  static async payBooking(request, response) {
    try {
      const { tenant, id } = request.params;
      const { user } = request;
      const { paymentMethod, timePaid } = request.body;
      if (!id) {
        return response.sendStatus(400);
      }
      assertPaymentMethod(paymentMethod);

      const booking = await BookingManager.getBooking(
        id,
        tenant,
        scopeOf(request),
      );
      if (!booking) {
        const error = new NotFoundError("booking_not_found", { bookingId: id });
        return response.status(error.statusCode).json(error.toJSON());
      }

      await bookingLifecycle.pay(tenant, id, {
        trigger: TRIGGER.ADMIN,
        actorId: user?.id,
        paymentMethod,
        timePaid,
      });
      return response.status(200).send({
        success: true,
        data: null,
        errors: [],
      });
    } catch (err) {
      answerTransitionError(err, response, {
        code: "set_booking_payed_failed",
        fallback: "Could not set booking as paid",
        answerValidationError: true,
      });
    }
  }

  /**
   * The reinstatement of a rejected or cancelled booking (glossary
   * "Wiederherstellung"): the lifecycle transition `reinstate` by the
   * administration, on a route of its own since the booking strand's
   * ticket 1. Answer and errors as `pay`. A booking whose period other
   * bookings took in the meantime is not reinstated but answered 409
   * `booking_reinstatement_conflict`, its params naming the positions and
   * the bookings in the way; the body's `ignoreConflicts: true`
   * reinstates it anyway.
   */
  static async reinstateBooking(request, response) {
    try {
      const { tenant, id } = request.params;
      const { user } = request;

      if (request.body?.ignoreConflicts !== true) {
        const booking = await BookingManager.getBooking(
          id,
          tenant,
          scopeOf(request),
        );
        // A booking that is not cancelled or rejected is the lifecycle's
        // `invalid_transition`, one it does not find its 404.
        if (booking?.isRejected) {
          const conflicts = await findReinstatementConflicts(booking);
          if (conflicts.length > 0) {
            const error = new ConflictError("booking_reinstatement_conflict", {
              bookingId: id,
              conflicts,
            });
            failRequestWith(response, error);
            return response.status(error.statusCode).json(error.toJSON());
          }
        }
      }

      // A booking the lifecycle does not find is its `NotFoundError`, the
      // 404 of `answerTransitionError`.
      await bookingLifecycle.reinstate(tenant, id, {
        trigger: TRIGGER.ADMIN,
        actorId: user?.id,
      });
      return response.status(200).send({
        success: true,
        data: null,
        errors: [],
      });
    } catch (err) {
      answerTransitionError(err, response, {
        code: "booking_reinstatement_failed",
        fallback: "Could not reinstate booking",
      });
    }
  }

  /**
   * The acceptance of a private customer's withdrawal:
   * the lifecycle transition `acceptWithdrawal` by the administration, for
   * good. Body: `{ withdrawalRequestId }`, the id of the request the staff
   * saw, `null` for a withdrawal by mail; 400
   * `withdrawal_request_id_required` without it, 409
   * `withdrawal_request_changed` where another request is open now.
   * Answer and errors otherwise as `reinstate`.
   */
  static async acceptWithdrawal(request, response) {
    try {
      const { tenant, id } = request.params;
      const { user } = request;

      await bookingLifecycle.acceptWithdrawal(tenant, id, {
        trigger: TRIGGER.ADMIN,
        actorId: user?.id,
        withdrawalRequestId: request.body?.withdrawalRequestId,
        cancelledByUserId: user?.id || null,
      });
      return response.status(200).send({
        success: true,
        data: null,
        errors: [],
      });
    } catch (err) {
      answerTransitionError(err, response, {
        code: "booking_withdrawal_failed",
        fallback: "Could not accept the withdrawal of the booking",
      });
    }
  }

  /**
   * Sets the refund state of a cancelled booking (glossary
   * "Erstattungsstand"): the body names `refundState`, `completed` once
   * the refund is paid out, `open` to take that back. Answers the booking;
   * 409 `refund_state_not_applicable` for a booking without a refund state.
   */
  static async setRefundState(request, response) {
    return BookingController._setSettlementState("refund", request, response);
  }

  /**
   * Sets the payment state of a cancelled booking: the body names
   * `paymentState`, `completed` once the fee an unpaid booking still owes
   * is received, `open` to take that back. Answers the booking; 409
   * `payment_state_not_applicable` for a booking without a payment state.
   */
  static async setPaymentState(request, response) {
    return BookingController._setSettlementState("payment", request, response);
  }

  /**
   * The one handler of `setRefundState` and `setPaymentState`: the body
   * names `<kind>State`, the service writes it with the caller as the
   * person who marked it.
   *
   * @param {"refund"|"payment"} kind
   */
  static async _setSettlementState(kind, request, response) {
    const field = `${kind}State`;
    try {
      const { tenant, id } = request.params;
      const { user } = request;

      const set =
        kind === "refund"
          ? BookingService.setRefundState
          : BookingService.setPaymentState;
      const booking = await set.call(
        BookingService,
        tenant,
        id,
        { [field]: request.body?.[field], userId: user?.id },
        scopeOf(request),
      );
      return response.status(200).send(booking);
    } catch (err) {
      if (err instanceof BaseError) {
        return ApiResponse.fail(response, err);
      }
      failRequestWith(response, err);
      return response.status(500).send(`Could not set ${kind} state`);
    }
  }

  /**
   * The refund preview of a cancellation. Under `own` it is the customer's
   * preview of cancelling their own booking - the tiers, as `cancelBooking` stores
   * them, in the customer's form - and refused where the customer may not
   * cancel (403 `booking_user_cancellation_disabled`). Under `any` it is the
   * administration's, which reads a request as its rejection.
   */
  static async getCancellationRefundPreview(request, response) {
    try {
      const tenantId = request.params.tenant;
      const bookingId = request.params.id;
      // The booking within the reach of the request; none there is a 404.
      const booking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );

      if (!booking) {
        return response.sendStatus(404);
      }

      const preview =
        request.reach === REACH.OWN
          ? await BookingService.getUserCancellationRefundPreview(
              tenantId,
              bookingId,
            )
          : await BookingService.getCancellationRefundPreview(
              tenantId,
              bookingId,
            );
      return response.status(200).send(preview);
    } catch (err) {
      failRequestWith(response, err);
      return response
        .status(err.statusCode || 500)
        .send(err.message || "Could not calculate cancellation refund");
    }
  }

  /**
   * `GET /api/:tenant/bookings/:id/hooks/:hookId/cancellation-refund-preview`:
   * what the page „Stornierung bestätigen“ shows before the booker confirms
   * the cancellation request of the link. 404 `booking_hook_not_found` for
   * a request that is replaced, confirmed or gone; a booking that can no
   * longer be cancelled is a 200 that says why.
   */
  static async getHookCancellationRefundPreview(request, response) {
    try {
      const { tenant, id, hookId } = request.params;
      const preview = await cancellationConfirmationOf({
        tenantId: tenant,
        bookingId: id,
        hookId,
      });
      return response.status(200).send(preview);
    } catch (err) {
      answerTransitionError(err, response, {
        code: "cancellation_confirmation_read_failed",
        fallback: "Could not read the cancellation request",
      });
    }
  }

  static async rejectBooking(request, response) {
    try {
      const tenantId = request.params.tenant;
      const user = request.user;
      const id = request.params.id;
      const { reason, skipCancellation, bankDetails, refundPercentage } =
        request.body || {};
      if (!id) {
        return response.sendStatus(400);
      }
      if (refundPercentage !== undefined) {
        try {
          CancellationRefundService.validateRefundPercentage(refundPercentage);
        } catch (error) {
          failRequestWith(response, error);
          return response.status(400).send(error.code);
        }
      }

      const booking = await BookingManager.getBookingToDecide(
        id,
        tenantId,
        scopeOf(request),
      );
      if (!booking) {
        const error = new NotFoundError("booking_not_found", { bookingId: id });
        return response.status(error.statusCode).json(error.toJSON());
      }

      await bookingLifecycle.cancel(tenantId, id, {
        trigger: TRIGGER.ADMIN,
        actorId: user.id,
        reason,
        bankDetails: bankDetails || null,
        refundPercentage,
        cancelledByUserId: user.id,
        withDocument: !skipCancellation,
        // The assigned user of a bookable rejects requests and cancels
        // nothing, also where the request is confirmed in this moment.
        onlyFrom: decidableStatusOf(scopeOf(request)),
      });
      return response.sendStatus(200);
    } catch (err) {
      answerTransitionError(err, response, {
        code: "booking_rejection_failed",
        fallback: "Could not reject booking",
      });
    }
  }

  /**
   * `GET /api/:tenant/bookings/:id/request-reject?token=`: what the
   * cancellation page shows of the booking its signed link names. 404
   * `booking_not_found` without a token signed for this booking; a booking
   * the booker cannot cancel is a 200 that says why.
   */
  static async getCancellationRequestForm(request, response) {
    try {
      const { tenant, id } = request.params;
      const form = await cancellationFormOf({
        tenantId: tenant,
        bookingId: id,
        token: request.query.token,
      });
      return response.status(200).send(form);
    } catch (err) {
      answerTransitionError(err, response, {
        code: "cancellation_request_read_failed",
        fallback: "Could not read the cancellation request",
        body: codeAndMessage,
      });
    }
  }

  /**
   * `POST /api/:tenant/bookings/:id/request-reject`: the cancellation
   * request of the booker, with the token of the signed link. Body:
   * `{ token, scope?, reason, bankDetails? }`. Checked in this order: the
   * token and the booking (404 `booking_not_found`), its end (409
   * `booking_ended`) and policy (403 `booking_user_cancellation_disabled`),
   * the fields (400), its state (the lifecycle's 409 `invalid_transition`).
   * With `scope: "series"` the request is for every date of the booking's
   * series its booker can still cancel; where that is not offered it is the
   * 409 `series_not_cancellable` in place of end and policy. Answers 201.
   */
  static async requestRejectBooking(request, response) {
    try {
      const { tenant, id } = request.params;
      const { token, scope, reason, bankDetails } = request.body || {};
      await requestCancellation(
        { tenantId: tenant, bookingId: id, token },
        { scope, reason, bankDetails },
      );
      response.sendStatus(201);
    } catch (err) {
      answerTransitionError(err, response, {
        code: "booking_reject_request_failed",
        fallback: "Could not reject booking",
        body: codeAndMessage,
      });
    }
  }

  /**
   * `POST /api/:tenant/bookings/:id/cancellation-link`: asks for a new
   * cancellation link, sent to the address of the booking. No body. Always
   * 202, whether there is such a booking or not and without waiting for the
   * mail; only the limit per IP answers 429 with `Retry-After`.
   */
  static async requestCancellationLink(request, response, next) {
    try {
      const { tenant, id } = request.params;
      await requestCancellationLink({
        tenantId: tenant,
        bookingId: id,
        ip: request.ip,
      });
      response.sendStatus(202);
    } catch (err) {
      next(err);
    }
  }

  /**
   * The direct cancellation of the signed-in booker's own booking (glossary
   * "Storno", trigger customer): no cancellation request, no mail to
   * confirm - the lifecycle transition `cancel` as the release of a request
   * runs it. Checked in this order: a reason, before any booking is read
   * (400 `reason_required`); the booking, the user's own only, whoever
   * they are (404 `booking_not_found`); its cancellation policy (403
   * `booking_user_cancellation_disabled`); its state (the lifecycle's 409
   * `invalid_transition`). The bank details go to the lifecycle, which
   * keeps them for a paid booking only. Answers 200 without a body.
   */
  static async cancelBooking(request, response) {
    try {
      const { tenant, id } = request.params;
      const { reason, bankDetails } = request.body || {};
      const trimmedReason = typeof reason === "string" ? reason.trim() : "";
      if (!trimmedReason) {
        return ApiResponse.fail(
          response,
          new BadRequestError("reason_required"),
        );
      }

      // Own only, even for the administration: a booking of someone else
      // is cancelled by the administration's rejection, with its own rules.
      const { userId } = scopeOf(request);
      const booking = await BookingManager.getBooking(id, tenant, {
        reach: REACH.OWN,
        userId,
      });
      if (!booking) {
        return BookingController._notFound(response, id);
      }
      if (booking.cancellationPolicy?.userCancellable !== true) {
        return ApiResponse.fail(
          response,
          new ForbiddenError("booking_user_cancellation_disabled", {
            bookingId: id,
          }),
        );
      }

      await bookingLifecycle.cancel(tenant, id, {
        trigger: TRIGGER.CUSTOMER,
        reason: trimmedReason,
        bankDetails: bankDetails || null,
        cancelledByUserId: userId,
      });
      return response.sendStatus(200);
    } catch (err) {
      answerTransitionError(err, response, {
        code: "booking_cancellation_failed",
        fallback: "Could not cancel booking",
      });
    }
  }

  /**
   * `GET /api/:tenant/bookings/:id/hooks/:hookId/release`: the booker
   * confirms the cancellation request of the link, which cancels the
   * booking at the refund of now. Checked in this order: the request (404
   * `booking_hook_not_found`), the end of the booking (409 `booking_ended`)
   * and its policy (403 `booking_user_cancellation_disabled`), its state
   * (the lifecycle's 409 `invalid_transition`), the request again at the
   * write (409 `cancellation_request_changed`). The request of a series
   * cancels its dates that are left, also where the booking of the link is
   * not one of them; none left is the 409 `no_date_cancellable` in place of
   * end and policy. Answers the bookings of the request, each with its
   * `outcome`: of a series some may have failed.
   */
  static async releaseBookingHook(request, response) {
    try {
      const { tenant, id, hookId } = request.params;
      const bookings = await confirmCancellationRequest({
        tenantId: tenant,
        bookingId: id,
        hookId,
      });
      return response.status(200).send({ bookings });
    } catch (err) {
      answerTransitionError(err, response, {
        code: "booking_rejection_failed",
        fallback: "Could not reject booking",
      });
    }
  }

  /**
   * GET /api/:tenant/events/:id/bookings
   *
   * The bookings of an event, for whoever may change it (`event.bookings`),
   * as its attendee list (`GET /csv/:tenant/events/:id/bookings`): the reach
   * applies to the event - under `own` only the events the caller owns, one
   * out of reach is a 404 - and its bookings the domain reads whole (ADR
   * 0002), whoever they are assigned to.
   */
  static async getEventBookings(request, response) {
    const {
      params: { tenant: tenantId, id: eventId },
    } = request;
    try {
      const bookings = await BookingService.getEventBookingsWithPublicTickets(
        tenantId,
        eventId,
        scopeOf(request),
      );

      // The references of customer uploads never leave; the route reads no
      // state of them.
      await withCustomerUploadState(
        bookings,
        bookings,
        customerUploadScopeOf(request),
      );

      response.status(200).send(bookings);
    } catch (err) {
      if (err instanceof BaseError) {
        return ApiResponse.fail(response, err);
      }
      failRequestWith(response, err);
      response.status(500).send("Could not get event bookings");
    }
  }

  /**
   * GET /api/:tenant/events/:id/tickets
   *
   * The tickets of an event, at the levels of its bookings (`event.tickets`,
   * ECCdigital/tickets#1312): the reach applies to the event, its tickets
   * the domain reads whole - a ticket another user owns too. Each in its
   * public form plus its owner, so the admin interface can tell which
   * ticket the caller may change.
   */
  static async getEventTickets(request, response) {
    const {
      params: { tenant: tenantId, id: eventId },
    } = request;
    try {
      const tickets = await BookingService.getEventTickets(
        tenantId,
        eventId,
        scopeOf(request),
      );
      response.status(200).send(tickets);
    } catch (err) {
      if (err instanceof BaseError) {
        return ApiResponse.fail(response, err);
      }
      failRequestWith(response, err);
      response.status(500).send("Could not get event tickets");
    }
  }

  static async getReceipt(request, response) {
    const {
      params: { tenant, id: bookingId, receiptId },
    } = request;

    try {
      if (!tenant || !bookingId || !receiptId) {
        logger.warn(`${tenant} -- Missing required parameters.`);
        return response.status(400).send("Missing required parameters.");
      }

      // The booking within the reach of the request; none there is a 404.
      const booking = await BookingManager.getBooking(
        bookingId,
        tenant,
        scopeOf(request),
      );
      if (!booking) {
        return BookingController._notFound(response, bookingId);
      }

      const receipt = await ReceiptService.getReceipt(
        tenant,
        receiptId,
        bookingId,
      );

      response.setHeader("Content-Type", "application/pdf");
      response.setHeader(
        "Content-Disposition",
        `attachment; filename=${receiptId}`,
      );

      return response.status(200).send(receipt);
    } catch (err) {
      failRequestWith(response, err);
      return response.status(500).send("Could not get receipt");
    }
  }

  /**
   * The booking a reprint is asked for: the one within the reach of the
   * request (glossary "Reichweite"), else 404. Answers the request itself
   * and returns null where not.
   */
  static async _reprintable(request, response) {
    const {
      params: { tenant: tenantId, id: bookingId },
    } = request;

    const booking = await BookingManager.getBooking(
      bookingId,
      tenantId,
      scopeOf(request),
    );
    if (!booking) {
      response.status(404).send({ message: "Booking not found." });
      return null;
    }

    return booking;
  }

  static async createReceipt(request, response) {
    try {
      const {
        params: { tenant: tenantId, id: bookingId },
      } = request;

      if (!tenantId || !bookingId) {
        logger.warn(`${tenantId} -- Missing required parameters.`);
        return response.status(400).send("Missing required parameters.");
      }

      const booking = await BookingController._reprintable(request, response);
      if (!booking) return;

      const errors = BookingService.reprintErrors("receipt", [booking]);
      if (errors.length > 0) {
        return response
          .status(200)
          .json({ success: false, data: null, errors });
      }

      // A reprint is a further revision of the receipt; nothing is mailed.
      await issueByAdministration(
        { tenantId, bookingIds: [booking.id], type: "receipt" },
        { actorId: request.user?.id },
      );

      const updatedBooking = await BookingManager.getBooking(
        booking.id,
        tenantId,
        scopeOf(request),
      );

      response
        .status(200)
        .json({ success: true, data: updatedBooking, errors: [] });
    } catch (err) {
      failRequestWith(response, err);
      return response.status(500).send("Could not create receipt");
    }
  }

  /**
   * Reprints the cancellation document of a cancelled booking as a further
   * revision, from the refund audit the cancellation left behind - for a
   * withdrawn booking its withdrawal receipt (glossary "Widerrufbeleg")
   * instead. Same right as the receipt reprint; a booking without a
   * cancellation answers 409 `not_cancelled`. Nothing is mailed.
   */
  static async createCancellationReceipt(request, response) {
    try {
      const {
        params: { tenant: tenantId, id: bookingId },
      } = request;

      if (!tenantId || !bookingId) {
        logger.warn(`${tenantId} -- Missing required parameters.`);
        return response.status(400).send("Missing required parameters.");
      }

      const booking = await BookingController._reprintable(request, response);
      if (!booking) return;

      if (!booking.cancellationRefund) {
        const error = new ConflictError("not_cancelled", { bookingId });
        return response.status(error.statusCode).json(error.toJSON());
      }

      const withdrawn = booking.status === STATUS.WITHDRAWN;
      await issueByAdministration(
        {
          tenantId,
          bookingIds: [booking.id],
          type: withdrawn ? "withdrawal" : "cancellation",
          options: withdrawn
            ? {
                alreadyPaid:
                  booking.cancellationRefund.cancelledFrom === STATUS.CONFIRMED,
                // The request's bank details, kept at the withdrawn booking,
                // where the refund goes by transfer.
                bankDetails:
                  refundBankDetails(
                    withdrawalRequestBankDetailsOf(booking),
                    booking.cancellationRefund.cancelledFrom,
                  ) || undefined,
                refundCalculation: booking.cancellationRefund,
              }
            : {
                alreadyPaid: booking.isPayed,
                cancellationReason: booking.rejectionReason,
                refundCalculation: booking.cancellationRefund,
              },
        },
        { actorId: request.user?.id },
      );

      const updatedBooking = await BookingManager.getBooking(
        booking.id,
        tenantId,
        scopeOf(request),
      );

      response
        .status(200)
        .json({ success: true, data: updatedBooking, errors: [] });
    } catch (err) {
      failRequestWith(response, err);
      return response.status(500).send("Could not create cancellation receipt");
    }
  }

  static async getInvoice(request, response) {
    const {
      params: { tenant, id: bookingId, invoiceId },
    } = request;

    try {
      if (!tenant || !bookingId || !invoiceId) {
        logger.warn(`${tenant} -- Missing required parameters.`);
        return response.status(400).send("Missing required parameters.");
      }

      // The booking within the reach of the request; none there is a 404.
      const booking = await BookingManager.getBooking(
        bookingId,
        tenant,
        scopeOf(request),
      );
      if (!booking) {
        return BookingController._notFound(response, bookingId);
      }

      const invoice = await InvoiceService.getInvoice(
        tenant,
        invoiceId,
        bookingId,
      );

      response.setHeader("Content-Type", "application/pdf");
      response.setHeader(
        "Content-Disposition",
        `attachment; filename=${invoiceId}`,
      );

      return response.status(200).send(invoice);
    } catch (err) {
      failRequestWith(response, err);
      return response.status(500).send("Could not get invoice");
    }
  }

  /**
   * Admin endpoint to manually create an invoice for a booking.
   * Used when the invoice app has manualCreation enabled.
   */
  static async createInvoice(request, response) {
    try {
      const {
        params: { tenant: tenantId, id: bookingId },
        query: { sendEmail },
      } = request;

      const shouldSendEmail = sendEmail !== "false";

      if (!tenantId || !bookingId) {
        logger.warn(`${tenantId} -- Missing required parameters.`);
        return response.status(400).send("Missing required parameters.");
      }

      const invoiceApp = await TenantManager.getTenantApp(tenantId, "invoice");
      if (!invoiceApp || !invoiceApp.active) {
        return response
          .status(400)
          .send({ message: "Invoice app not found or inactive." });
      }

      const booking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );
      if (!booking) {
        return response.status(404).send({ message: "Booking not found." });
      }

      const {
        attachment: { name, invoiceId, revision },
        file,
      } = await issueByAdministration(
        { tenantId, bookingIds: [booking.id], type: "invoice" },
        { actorId: request.user?.id },
      );

      if (shouldSendEmail) {
        // The invoice is issued whatever becomes of its mail; a mail that
        // fails stands on error in its line mail.send.
        try {
          await mailService.notify("INVOICE", {
            tenantId,
            bookingIds: [booking.id],
            attachments: [file],
          });
        } catch (err) {
          logger.warn({ err, tenantId, bookingId }, "Invoice mail not sent");
        }
      }

      const updatedBooking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );

      response.status(200).json({
        success: true,
        data: updatedBooking,
        invoice: { name, invoiceId, revision },
        emailSent: shouldSendEmail,
      });
    } catch (err) {
      failRequestWith(response, err);
      return response.status(500).send("Could not create invoice");
    }
  }

  /**
   * „Keine neue Rechnung“: the admin keeps the invoice although period or
   * price changed after it; the notice stays away until they change again.
   * Answers the booking.
   */
  static async dismissInvoiceNotice(request, response, next) {
    try {
      const { tenant: tenantId, id: bookingId } = request.params;
      const booking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );
      if (!booking) {
        return BookingController._notFound(response, bookingId);
      }

      await BookingManager.setInvoiceNoticeDismissedAt(
        tenantId,
        [booking.id],
        Date.now(),
      );
      logger.info({ tenantId, bookingId }, "Invoice notice dismissed");

      const updatedBooking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );
      if (!updatedBooking) {
        return BookingController._notFound(response, bookingId);
      }
      // The references of customer uploads never leave.
      await withCustomerUploadState(
        [updatedBooking],
        [updatedBooking],
        customerUploadScopeOf(request),
      );
      return response.status(200).send(updatedBooking);
    } catch (err) {
      next(err);
    }
  }

  /**
   * „Geänderten Link versenden“: the payment link of a booking awaiting
   * payment goes to the booker again, for the amount it has now. Same
   * right as the invoice. Answers the booking with `paymentLinkSentAt`;
   * 409 `not_payment_due`, `no_payment_link` or `payment_link_not_sent`.
   */
  static async sendPaymentLink(request, response) {
    const { tenant: tenantId, id: bookingId } = request.params;
    try {
      const booking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );
      if (!booking) {
        return BookingController._notFound(response, bookingId);
      }

      await bookingLifecycle.sendPaymentLink(tenantId, booking.id);
      logger.info({ tenantId, bookingId }, "Payment link sent again");

      const updatedBooking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );
      if (!updatedBooking) {
        return BookingController._notFound(response, bookingId);
      }
      // The references of customer uploads never leave.
      await withCustomerUploadState(
        [updatedBooking],
        [updatedBooking],
        customerUploadScopeOf(request),
      );
      return response.status(200).send(updatedBooking);
    } catch (err) {
      answerTransitionError(err, response, {
        code: "send_payment_link_failed",
        fallback: "Could not send payment link",
      });
    }
  }

  /**
   * „Nicht versenden“: the admin keeps the payment link the booker has
   * although the price changed after it; the notice stays away until the
   * price changes again. Answers the booking.
   */
  static async dismissPaymentLinkNotice(request, response, next) {
    try {
      const { tenant: tenantId, id: bookingId } = request.params;
      const booking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );
      if (!booking) {
        return BookingController._notFound(response, bookingId);
      }

      await BookingManager.setPaymentLinkNoticeDismissedAt(
        tenantId,
        [booking.id],
        Date.now(),
      );
      logger.info({ tenantId, bookingId }, "Payment link notice dismissed");

      const updatedBooking = await BookingManager.getBooking(
        bookingId,
        tenantId,
        scopeOf(request),
      );
      if (!updatedBooking) {
        return BookingController._notFound(response, bookingId);
      }
      // The references of customer uploads never leave.
      await withCustomerUploadState(
        [updatedBooking],
        [updatedBooking],
        customerUploadScopeOf(request),
      );
      return response.status(200).send(updatedBooking);
    } catch (err) {
      next(err);
    }
  }

  static async getCancellationReceipt(request, response) {
    const {
      params: { tenant, id: bookingId, cancellationReceiptId },
    } = request;

    try {
      if (!tenant || !bookingId || !cancellationReceiptId) {
        logger.warn(`${tenant} -- Missing required parameters.`);
        return response.status(400).send("Missing required parameters.");
      }

      // The booking within the reach of the request; none there is a 404.
      const booking = await BookingManager.getBooking(
        bookingId,
        tenant,
        scopeOf(request),
      );
      if (!booking) {
        return BookingController._notFound(response, bookingId);
      }

      const cancellationReceipt =
        await CancellationReceiptService.getCancellation(
          tenant,
          cancellationReceiptId,
          bookingId,
        );

      response.setHeader("Content-Type", "application/pdf");
      response.setHeader(
        "Content-Disposition",
        `attachment; filename=${cancellationReceiptId}`,
      );

      return response.status(200).send(cancellationReceipt);
    } catch (err) {
      failRequestWith(response, err);
      return response.status(500).send("Could not get cancellation receipt");
    }
  }
  /** The withdrawal receipt (glossary "Widerrufbeleg") of a booking, by file name. */
  static async getWithdrawalReceipt(request, response) {
    const {
      params: { tenant, id: bookingId, withdrawalReceiptId },
    } = request;

    try {
      if (!tenant || !bookingId || !withdrawalReceiptId) {
        logger.warn(`${tenant} -- Missing required parameters.`);
        return response.status(400).send("Missing required parameters.");
      }

      // The booking within the reach of the request; none there is a 404.
      const booking = await BookingManager.getBooking(
        bookingId,
        tenant,
        scopeOf(request),
      );
      if (!booking) {
        return BookingController._notFound(response, bookingId);
      }

      const withdrawalReceipt = await WithdrawalService.getWithdrawal(
        tenant,
        withdrawalReceiptId,
        bookingId,
      );

      response.setHeader("Content-Type", "application/pdf");
      response.setHeader(
        "Content-Disposition",
        `attachment; filename=${withdrawalReceiptId}`,
      );

      return response.status(200).send(withdrawalReceipt);
    } catch (err) {
      failRequestWith(response, err);
      return response.status(500).send("Could not get withdrawal receipt");
    }
  }

  static async getPublicBookingStatus(request, response) {
    const {
      params: { tenant, id },
      query: { lastname },
    } = request;

    if (!tenant || !id || !lastname) {
      logger.warn(`${tenant} -- Missing required parameters.`);
      return response.status(400).send("Missing required parameters.");
    }

    try {
      const status = await BookingService.checkBookingStatus(
        id,
        lastname,
        tenant,
      );

      logger.info(`${tenant} -- sending public booking status to user`);
      return response.status(200).send(status);
    } catch (err) {
      failRequestWith(response, err);
      return response
        .status(err.statusCode || 500)
        .send("Could not get public booking status");
    }
  }
}

module.exports = { BookingController };

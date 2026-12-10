/**
 * The withdrawal request (glossary "Widerrufsanfrage")
 * over HTTP: the storefront's form reads a booking and sends the request,
 * the administration rejects one. The acceptance stays
 * `POST /bookings/:id/accept-withdrawal`, which takes the open request the
 * staff saw along.
 *
 * The form's routes are public: a guest is let in by the token of the
 * booking mail (signed for the booking or its group), a signed-in customer
 * by owning the booking. Anyone else gets 404 `booking_not_found`, the
 * answer for a booking that is not there, so no booking number can be
 * probed. A booking of a group is always withdrawn with its whole group.
 */

const {
  bookingLifecycle,
  groupBookingLifecycle,
  TRIGGER,
} = require("../../../commons/services/booking-lifecycle");
const {
  authorizedSubject,
  withdrawalFormOf,
} = require("../../../commons/services/booking/withdrawal-request-service");
const { answerTransitionError } = require("./transition-error-answer");

/** The error body the storefront reads: `{ code, message }` with the rest. */
function errorBody(error) {
  return { ...error.toJSON(), message: error.message };
}

/** The request's fields as the lifecycles take them, from the customer. */
function requestFieldsOf(body) {
  return {
    trigger: TRIGGER.CUSTOMER,
    refundMethod: body.refundMethod,
    bankDetails: body.bankDetails,
    consent: body.consent,
    message: body.message,
  };
}

const REQUEST_FAILED = {
  code: "withdrawal_request_failed",
  fallback: "Could not request the withdrawal",
  body: errorBody,
};

const ACCEPTANCE_FAILED = {
  code: "withdrawal_acceptance_failed",
  fallback: "Could not accept the withdrawal requests",
  body: errorBody,
};

const REJECTION_FAILED = {
  code: "withdrawal_rejection_failed",
  fallback: "Could not reject the withdrawal request",
  body: errorBody,
};

/** Who calls: the tenant and booking of the route, the token, the user. */
function callerOf(request, token) {
  return {
    tenantId: request.params.tenant,
    bookingId: request.params.id,
    token,
    userId: request.user?.id ?? null,
  };
}

class WithdrawalRequestController {
  /**
   * `GET /api/:tenant/bookings/:id/withdrawal-request?token=`: the form's
   * view of the booking, for the token's holder or the owner.
   */
  static async getWithdrawalRequest(request, response) {
    try {
      const form = await withdrawalFormOf(
        callerOf(request, request.query?.token),
      );
      return response.status(200).send(form);
    } catch (err) {
      answerTransitionError(err, response, {
        code: "withdrawal_request_read_failed",
        fallback: "Could not read the withdrawal request",
        body: errorBody,
      });
    }
  }

  /**
   * `POST /api/:tenant/bookings/:id/withdrawal-request`: sends the request
   * of the booking alone, or with `scope: "series"` of every date of its
   * series still open. Body: `{ token?, scope?, refundMethod?,
   * bankDetails?: { accountHolder, iban, bic? }, consent?, message? }` -
   * `message` the optional note to the tenant. Answers 201.
   */
  static async requestWithdrawal(request, response) {
    try {
      const { tenant } = request.params;
      const body = request.body || {};
      const subject = await authorizedSubject(callerOf(request, body.token));
      const fields = requestFieldsOf(body);
      if (subject.group && body.scope === "series") {
        await groupBookingLifecycle.requestWithdrawal(
          tenant,
          subject.group.id,
          fields,
        );
      } else {
        await bookingLifecycle.requestWithdrawal(
          tenant,
          subject.booking.id,
          fields,
        );
      }
      return response.sendStatus(201);
    } catch (err) {
      answerTransitionError(err, response, REQUEST_FAILED);
    }
  }

  /**
   * `POST /api/:tenant/group-bookings/:id/accept-withdrawal`: the
   * administration accepts every open request of the series at once, with
   * one withdrawal receipt and one mail. Body: `{ withdrawalRequestIds }`,
   * the ids of the requests the staff saw; 400
   * `withdrawal_request_ids_required` without them, 409
   * `withdrawal_request_changed` where other requests are open now.
   */
  static async acceptGroupWithdrawal(request, response) {
    try {
      const { tenant, id } = request.params;
      await groupBookingLifecycle.acceptWithdrawal(tenant, id, {
        trigger: TRIGGER.ADMIN,
        actorId: request.user?.id,
        withdrawalRequestIds: request.body?.withdrawalRequestIds,
        cancelledByUserId: request.user?.id ?? null,
      });
      return response.sendStatus(200);
    } catch (err) {
      answerTransitionError(err, response, ACCEPTANCE_FAILED);
    }
  }

  /**
   * `POST /api/:tenant/bookings/:id/reject-withdrawal`: the
   * administration rejects the open request with a reason (`{ reason }`).
   */
  static async rejectWithdrawal(request, response) {
    try {
      const { tenant, id } = request.params;
      await bookingLifecycle.rejectWithdrawal(tenant, id, {
        trigger: TRIGGER.ADMIN,
        actorId: request.user?.id,
        reason: request.body?.reason,
      });
      return response.sendStatus(200);
    } catch (err) {
      answerTransitionError(err, response, REJECTION_FAILED);
    }
  }

  /** `POST /api/:tenant/group-bookings/:id/reject-withdrawal`. */
  static async rejectGroupWithdrawal(request, response) {
    try {
      const { tenant, id } = request.params;
      await groupBookingLifecycle.rejectWithdrawal(tenant, id, {
        trigger: TRIGGER.ADMIN,
        actorId: request.user?.id,
        reason: request.body?.reason,
      });
      return response.sendStatus(200);
    } catch (err) {
      answerTransitionError(err, response, REJECTION_FAILED);
    }
  }
}

module.exports = { WithdrawalRequestController };

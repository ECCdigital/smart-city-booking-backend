const GroupBookingManager = require("../../../commons/data-managers/group-booking-manager");
const BookingManager = require("../../../commons/data-managers/booking-manager");
const createComponentLogger = require("../../../middleware/logger");
const { failRequestWith } = require("../../../middleware/logger");
const { personHash } = require("../../../middleware/log-hash");
const {
  decidableStatusOf,
  scopeOf,
} = require("../../../commons/services/authorization");
const BookingService = require("../../../commons/services/checkout/booking-service");
const WorkflowService = require("../../../commons/services/workflow/workflow-service");
const TenantManager = require("../../../commons/data-managers/tenant-manager");
const mailService = require("../../../commons/mail-service");
const {
  CancellationRefundService,
  refundBankDetails,
} = require("../../../commons/services/payment/cancellation-refund-service");
const {
  withdrawalRequestBankDetailsOf,
} = require("../../../commons/services/booking/withdrawal-request");
const {
  countingMembersOf,
} = require("../../../commons/services/booking-lifecycle/booking-state");
const {
  issueByAdministration,
} = require("../../../commons/services/documents/document-issuance");
const {
  groupBookingLifecycle,
  bookingDeletion,
  assertDeletionConfirmed,
  STATUS,
  TRANSITION,
  TRIGGER,
} = require("../../../commons/services/booking-lifecycle");
const { answerTransitionError } = require("./transition-error-answer");
const { withMemberCustomerUploadState } = require("./customer-upload-answer");
const {
  BadRequestError,
  ConflictError,
  NotFoundError,
} = require("../../../errors/BaseError");
const ApiResponse = require("../../../commons/utilities/api-response");
const {
  assertPaymentMethod,
} = require("../../../commons/utilities/payment-methods");
const {
  findReinstatementConflicts,
} = require("../../../commons/services/checkout/reinstatement-conflicts");

const logger = createComponentLogger("group-booking-controller");

/** The fields `PUT /group-bookings/:id` writes: the comment alone. */
const UPDATABLE_FIELDS = ["internalComments"];

class GroupBookingController {
  static async getGroupBookings(req, res) {
    try {
      const tenantId = req.params.tenant;
      const user = req.user;

      // The groups within the reach of the request (glossary "Reichweite"): a customer's own, the administration's all.
      const groupBookings = await GroupBookingManager.getGroupBookings(
        tenantId,
        scopeOf(req),
      );

      logger.info(
        { tenantId: tenantId, userHash: personHash(user.id) },
        "Group bookings retrieved successfully",
      );

      res.status(200).send(groupBookings);
    } catch (error) {
      failRequestWith(res, error);
      res.status(500).send({ message: error.message });
    }
  }

  static async getGroupBooking(req, res) {
    try {
      const tenantId = req.params.tenant;
      const user = req.user;
      const groupBookingId = req.params.id;

      const populate = req.query.populate === "true";

      // The group within the reach of the request; none there is a 404.
      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        populate,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }
      await withMemberCustomerUploadState(groupBooking, req);

      logger.info(
        { tenantId: tenantId, userHash: personHash(user.id) },
        "Group booking retrieved successfully",
      );
      res.status(200).send(groupBooking);
    } catch (error) {
      failRequestWith(res, error);
      res.status(500).send({ message: error.message });
    }
  }

  static async getGroupBookingByBookingId(req, res) {
    try {
      const tenantId = req.params.tenant;
      const user = req.user;
      const bookingId = req.params.bookingId;
      const populate = req.query.populate === "true";

      // The group within the reach of the request. A booking without one is
      // the common case, not a failure: it answers 200 with `null`, as does
      // a group outside the reach, so the two cannot be told apart.
      const groupBooking = await GroupBookingManager.getGroupBookingByBookingId(
        tenantId,
        bookingId,
        populate,
        scopeOf(req),
      );
      if (!groupBooking) {
        return res.status(200).json(null);
      }
      await withMemberCustomerUploadState(groupBooking, req);

      logger.info(
        { tenantId: tenantId, userHash: personHash(user.id) },
        "Group booking retrieved successfully",
      );
      res.status(200).send(groupBooking);
    } catch (error) {
      failRequestWith(res, error);
      res.status(500).send({ message: error.message });
    }
  }

  /**
   * Saves the internal comment of a group: `updateData` carries
   * `internalComments` as a string and nothing else, any other field is a
   * 400 and nothing is written (ECCdigital/tickets#303).
   */
  static async updateGroupBooking(req, res) {
    const tenantId = req.params.tenant;

    try {
      const groupBookingId = req.params.id;
      const { updateData } = req.body || {};
      if (!GroupBookingController._isCommentUpdate(updateData)) {
        return ApiResponse.fail(
          res,
          new BadRequestError("invalid_group_booking_update", {
            allowed: UPDATABLE_FIELDS,
          }),
        );
      }

      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        false,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }

      const updatedGroupBooking = await GroupBookingManager.updateGroupBooking(
        tenantId,
        groupBookingId,
        { internalComments: updateData.internalComments },
        scopeOf(req),
      );

      return res.status(200).send(updatedGroupBooking);
    } catch (error) {
      failRequestWith(res, error);
      res.status(500).send({ message: error.message });
    }
  }

  /** Whether `updateData` is `{ internalComments: <string> }` and no more. */
  static _isCommentUpdate(updateData) {
    if (
      !updateData ||
      typeof updateData !== "object" ||
      Array.isArray(updateData)
    ) {
      return false;
    }
    const fields = Object.keys(updateData);
    return (
      fields.length === UPDATABLE_FIELDS.length &&
      fields.every((field) => UPDATABLE_FIELDS.includes(field)) &&
      typeof updateData.internalComments === "string"
    );
  }

  /** Answers the 404 of a group that is not there for this request. */
  static _notFound(res, groupBookingId) {
    ApiResponse.fail(
      res,
      new NotFoundError("group_booking_not_found", { groupBookingId }),
    );
    return null;
  }

  /**
   * The group and its members, populated, within the reach of the request,
   * or the 404 answered.
   */
  static async _loadGroup(req, res) {
    const groupBooking = await GroupBookingManager.getGroupBooking(
      req.params.tenant,
      req.params.id,
      true,
      scopeOf(req),
    );
    if (!groupBooking) {
      return GroupBookingController._notFound(res, req.params.id);
    }
    return groupBooking;
  }

  /**
   * The group a decision is asked for (commit, reject), populated, within
   * the reach of the request, or the 404 answered: the assigned user of
   * its bookables reaches it as the administration does, its booker does
   * not (`GroupBookingManager.getGroupBookingToDecide`).
   */
  static async _loadGroupToDecide(req, res) {
    const groupBooking = await GroupBookingManager.getGroupBookingToDecide(
      req.params.tenant,
      req.params.id,
      scopeOf(req),
    );
    if (!groupBooking) {
      return GroupBookingController._notFound(res, req.params.id);
    }
    return groupBooking;
  }

  /**
   * The confirmation of a group: the consistency checks of before with
   * their `{ success: false, errors }` answer, then the transition
   * `confirm` of the group lifecycle as the administration.
   */
  static async commitGroupBooking(req, res) {
    const tenantId = req.params.tenant;

    try {
      const groupBookingId = req.params.id;
      const groupBooking = await GroupBookingController._loadGroupToDecide(
        req,
        res,
      );
      if (!groupBooking) {
        return;
      }

      const errors = BookingService.transitionErrors(
        TRANSITION.CONFIRM,
        groupBooking.bookings,
      );
      if (errors.length > 0) {
        return res.status(200).json({
          success: false,
          data: null,
          errors,
        });
      }

      await groupBookingLifecycle.confirm(tenantId, groupBookingId, {
        trigger: TRIGGER.ADMIN,
        actorId: req.user?.id,
      });

      const updatedGroupBooking =
        await GroupBookingManager.getGroupBookingToDecide(
          tenantId,
          groupBookingId,
          scopeOf(req),
          { decided: true },
        );
      await withMemberCustomerUploadState(updatedGroupBooking, req);

      return res.status(200).json({
        success: true,
        data: updatedGroupBooking,
        errors: [],
      });
    } catch (error) {
      answerTransitionError(error, res, {
        code: "booking_commit_failed",
        fallback: (mapped) => ({ message: mapped.message }),
      });
    }
  }

  /**
   * The payment of a group: the transition `pay` of the group lifecycle as
   * the administration.
   */
  static async payGroupBooking(req, res) {
    const tenantId = req.params.tenant;
    try {
      const groupBookingId = req.params.id;
      const { paymentMethod, timePaid } = req.body;
      assertPaymentMethod(paymentMethod);

      const groupBooking = await GroupBookingController._loadGroup(req, res);
      if (!groupBooking) {
        return;
      }

      await groupBookingLifecycle.pay(tenantId, groupBookingId, {
        trigger: TRIGGER.ADMIN,
        actorId: req.user?.id,
        paymentMethod,
        timePaid,
      });

      const updatedGroupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );

      return res.status(200).json({
        success: true,
        data: updatedGroupBooking,
        errors: [],
      });
    } catch (error) {
      answerTransitionError(error, res, {
        code: "set_aggregated_booking_payed_failed",
        fallback: (mapped) => ({ message: mapped.message }),
        answerValidationError: true,
      });
    }
  }

  static async getCancellationRefundPreview(req, res) {
    try {
      const tenantId = req.params.tenant;
      const groupBookingId = req.params.id;
      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        false,
        scopeOf(req),
      );

      if (!groupBooking) {
        return res.sendStatus(404);
      }

      const preview = await BookingService.getGroupCancellationRefundPreview(
        tenantId,
        groupBookingId,
      );
      return res.status(200).send(preview);
    } catch (error) {
      failRequestWith(res, error);
      return res
        .status(error.statusCode || 500)
        .send(error.message || "Could not calculate cancellation refund");
    }
  }

  /**
   * The cancellation of a group: the consistency checks of before with
   * their `{ success: false, errors }` answer, then the transition `cancel`
   * of the group lifecycle as the administration, with the refund
   * percentage and the bank details of the form; `skipCancellation` is
   * the form's word for a cancellation without its document.
   */
  static async rejectGroupBooking(req, res) {
    const tenantId = req.params.tenant;
    try {
      const user = req.user;
      const groupBookingId = req.params.id;
      const { reason, skipCancellation, bankDetails, refundPercentage } =
        req.body || {};
      if (refundPercentage !== undefined) {
        try {
          CancellationRefundService.validateRefundPercentage(refundPercentage);
        } catch (error) {
          failRequestWith(res, error);
          return res.status(400).send(error.code);
        }
      }

      const groupBooking = await GroupBookingController._loadGroupToDecide(
        req,
        res,
      );
      if (!groupBooking) {
        return;
      }

      const errors = BookingService.transitionErrors(
        TRANSITION.CANCEL,
        groupBooking.bookings,
      );
      if (errors.length > 0) {
        return res.status(200).json({
          success: false,
          data: null,
          errors,
        });
      }

      await groupBookingLifecycle.cancel(tenantId, groupBookingId, {
        trigger: TRIGGER.ADMIN,
        actorId: user.id,
        reason,
        bankDetails: bankDetails || null,
        refundPercentage,
        cancelledByUserId: user.id,
        withDocument: !skipCancellation,
        // The assigned user of a bookable rejects requests and cancels
        // nothing, also where the request is confirmed in this moment.
        onlyFrom: decidableStatusOf(scopeOf(req)),
      });

      const updatedGroupBooking =
        await GroupBookingManager.getGroupBookingToDecide(
          tenantId,
          groupBookingId,
          scopeOf(req),
          { decided: true },
        );
      await withMemberCustomerUploadState(updatedGroupBooking, req);

      return res.status(200).json({
        success: true,
        data: updatedGroupBooking,
        errors: [],
      });
    } catch (error) {
      answerTransitionError(error, res, {
        code: "booking_rejection_failed",
        fallback: (mapped) => ({ message: mapped.message }),
      });
    }
  }

  /**
   * The reinstatement of a group (glossary "Wiederherstellung"): the
   * transition `reinstate` of the group lifecycle as the administration,
   * over the members that are rejected or cancelled; the others stay as
   * they are. A member whose period other bookings took in the meantime
   * keeps the group from being reinstated: 409
   * `group_booking_reinstatement_conflict`, its params naming per member
   * the positions and the bookings in the way. The body's
   * `ignoreConflicts: true` reinstates every member anyway,
   * `skipConflicts: true` only those without a conflict. Answers the
   * group.
   */
  static async reinstateGroupBooking(req, res) {
    const tenantId = req.params.tenant;
    try {
      const groupBookingId = req.params.id;
      const { ignoreConflicts, skipConflicts } = req.body || {};

      const groupBooking = await GroupBookingController._loadGroup(req, res);
      if (!groupBooking) {
        return;
      }

      // Members not rejected or cancelled are the lifecycle's business: it
      // leaves them as they are, and refuses a group with none.
      const candidates = groupBooking.bookings.filter(
        (booking) => booking.isRejected,
      );
      let bookingIds;
      if (ignoreConflicts !== true && candidates.length > 0) {
        const conflicts = [];
        for (const booking of candidates) {
          const found = await findReinstatementConflicts(booking);
          if (found.length > 0) {
            conflicts.push({ bookingId: booking.id, conflicts: found });
          }
        }
        const free = candidates.filter(
          (booking) => !conflicts.some((c) => c.bookingId === booking.id),
        );
        if (conflicts.length > 0 && (skipConflicts !== true || !free.length)) {
          const error = new ConflictError(
            "group_booking_reinstatement_conflict",
            { groupBookingId, conflicts },
          );
          failRequestWith(res, error);
          return res.status(error.statusCode).json(error.toJSON());
        }
        bookingIds = free.map((booking) => booking.id);
      }

      await groupBookingLifecycle.reinstate(tenantId, groupBookingId, {
        trigger: TRIGGER.ADMIN,
        actorId: req.user?.id,
        bookingIds,
      });

      const updatedGroupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );

      return res.status(200).json({
        success: true,
        data: updatedGroupBooking,
        errors: [],
      });
    } catch (error) {
      answerTransitionError(error, res, {
        code: "booking_reinstatement_failed",
        fallback: (mapped) => ({ message: mapped.message }),
      });
    }
  }

  static async createGroupBookingReceipt(req, res) {
    try {
      const tenantId = req.params.tenant;
      const groupBookingId = req.params.id;

      // The group within the reach of the request; none there is a 404.
      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }

      // A withdrawn date no longer counts for its series (ticket 1559).
      const members = countingMembersOf(groupBooking.bookings);
      const errors = BookingService.reprintErrors("receipt", members);
      if (errors.length > 0) {
        return res.status(200).json({ success: false, data: null, errors });
      }

      // A reprint is a further revision of the one aggregated receipt,
      // attached to every member; nothing is mailed.
      await issueByAdministration(
        {
          tenantId,
          bookingIds: members.map((booking) => booking.id),
          type: "receipt",
          groupBookingId,
        },
        { actorId: req.user?.id },
      );

      const updatedGroupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );

      return res.status(200).json({
        success: true,
        data: updatedGroupBooking,
        errors: [],
      });
    } catch (error) {
      failRequestWith(res, error);
      res.status(500).send({ message: error.message });
    }
  }

  static async createGroupBookingInvoice(req, res) {
    try {
      const tenantId = req.params.tenant;
      const groupBookingId = req.params.id;
      const shouldSendEmail = req.query.sendEmail !== "false";

      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }

      const invoiceApp = await TenantManager.getTenantApp(tenantId, "invoice");
      if (!invoiceApp || !invoiceApp.active) {
        return res.status(400).send({
          message: "Invoice app not found or inactive.",
        });
      }

      // A withdrawn date no longer counts for its series (ticket 1559).
      const members = countingMembersOf(groupBooking.bookings);
      const bookingIds = members.map((booking) => booking.id);
      const errors = BookingService.reprintErrors("invoice", members);
      if (errors.length > 0) {
        return res.status(200).json({ success: false, data: null, errors });
      }

      const { file } = await issueByAdministration(
        {
          tenantId,
          bookingIds,
          type: "invoice",
          groupBookingId,
        },
        { actorId: req.user?.id },
      );

      if (shouldSendEmail) {
        // The invoice is issued whatever becomes of its mail; a mail that
        // fails stands on error in its line mail.send.
        try {
          await mailService.notify("INVOICE", {
            tenantId,
            bookingIds,
            groupBookingId,
            attachments: [file],
          });
        } catch (err) {
          logger.warn(
            { err, tenantId, groupId: groupBookingId },
            "Invoice mail not sent",
          );
        }
      }

      const updatedGroupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );

      return res.status(200).json({
        success: true,
        data: updatedGroupBooking,
        errors: [],
      });
    } catch (error) {
      failRequestWith(res, error);
      res.status(500).send({ message: error.message });
    }
  }

  /**
   * „Keine neue Rechnung“ for the aggregated invoice: the notice of every
   * member stays away until its period or price changes again. Answers
   * the group with its members.
   */
  static async dismissGroupBookingInvoiceNotice(req, res, next) {
    try {
      const tenantId = req.params.tenant;
      const groupBookingId = req.params.id;

      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        false,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }

      await BookingManager.setInvoiceNoticeDismissedAt(
        tenantId,
        groupBooking.bookingIds,
        Date.now(),
      );
      logger.info({ tenantId, groupBookingId }, "Invoice notice dismissed");

      const updatedGroupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );
      await withMemberCustomerUploadState(updatedGroupBooking, req);
      return res.status(200).send(updatedGroupBooking);
    } catch (error) {
      next(error);
    }
  }

  /**
   * „Geänderten Link versenden“ for a series: the aggregated payment link
   * goes to the booker again, for the total the members have now. Same
   * right as the aggregated invoice. Answers the group with its members;
   * 409 `not_payment_due`, `no_payment_link` or `payment_link_not_sent`.
   */
  static async sendGroupBookingPaymentLink(req, res) {
    const tenantId = req.params.tenant;
    const groupBookingId = req.params.id;
    try {
      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        false,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }

      await groupBookingLifecycle.sendPaymentLink(tenantId, groupBooking.id);
      logger.info({ tenantId, groupBookingId }, "Payment link sent again");

      const updatedGroupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );
      await withMemberCustomerUploadState(updatedGroupBooking, req);
      return res.status(200).send(updatedGroupBooking);
    } catch (error) {
      answerTransitionError(error, res, {
        code: "send_group_payment_link_failed",
        fallback: { message: "Could not send payment link" },
      });
    }
  }

  /**
   * „Nicht versenden“ for a series: the notice that the payment link
   * changed stays away on every member until its price changes again.
   * Answers the group with its members.
   */
  static async dismissGroupBookingPaymentLinkNotice(req, res, next) {
    try {
      const tenantId = req.params.tenant;
      const groupBookingId = req.params.id;

      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        false,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }

      await BookingManager.setPaymentLinkNoticeDismissedAt(
        tenantId,
        groupBooking.bookingIds,
        Date.now(),
      );
      logger.info(
        { tenantId, groupBookingId },
        "Payment link notice dismissed",
      );

      const updatedGroupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );
      await withMemberCustomerUploadState(updatedGroupBooking, req);
      return res.status(200).send(updatedGroupBooking);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Reprints the aggregated cancellation document of a cancelled group as a
   * further revision, from the refund audits the cancellation left at the
   * members; a withdrawn date does not count, as for the cancellation
   * itself. Of a series withdrawn in full it reprints the aggregated
   * withdrawal receipt instead, with the bank details the requests keep as
   * history (ticket 1559). Same right as the receipt reprint; a group with a
   * member that has no cancellation answers 409 `not_cancelled`, dates
   * withdrawn on their own with receipts of their own 409
   * `document_numbers_differ`. Nothing is mailed.
   */
  static async createGroupBookingCancellationReceipt(req, res) {
    try {
      const tenantId = req.params.tenant;
      const groupBookingId = req.params.id;

      // The group within the reach of the request; none there is a 404.
      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }

      const bookings = countingMembersOf(groupBooking.bookings);
      const notCancelled = bookings.find(
        (booking) => !booking.cancellationRefund,
      );
      if (notCancelled) {
        const error = new ConflictError("not_cancelled", {
          groupBookingId,
          bookingId: notCancelled.id,
        });
        return res.status(error.statusCode).json(error.toJSON());
      }
      const bookingIds = bookings.map((booking) => booking.id);
      const refundCalculations = bookings.map((booking) => ({
        bookingId: booking.id,
        ...booking.cancellationRefund,
      }));

      const withdrawn = bookings[0].status === STATUS.WITHDRAWN;
      const { cancelledFrom } = bookings[0].cancellationRefund;
      await issueByAdministration(
        withdrawn
          ? {
              tenantId,
              bookingIds,
              type: "withdrawal",
              groupBookingId,
              options: {
                alreadyPaid: cancelledFrom === STATUS.CONFIRMED,
                // The account of the requests accepted, kept at the dates.
                bankDetails:
                  refundBankDetails(
                    bookings
                      .map((booking) => withdrawalRequestBankDetailsOf(booking))
                      .find(Boolean),
                    cancelledFrom,
                  ) || undefined,
                refundCalculations,
              },
            }
          : {
              tenantId,
              bookingIds,
              type: "cancellation",
              groupBookingId,
              options: {
                alreadyPaid: bookings.some((booking) => booking.isPayed),
                // A member is paid as of the state it was cancelled from; a
                // series paid in part settles what was paid, not all of it.
                paidBookingIds: bookings
                  .filter((booking) => booking.isPayed)
                  .map((booking) => booking.id),
                cancellationReason: bookings[0].rejectionReason,
                refundCalculations,
              },
            },
        { actorId: req.user?.id },
      );

      const updatedGroupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        true,
        scopeOf(req),
      );

      return res.status(200).json({
        success: true,
        data: updatedGroupBooking,
        errors: [],
      });
    } catch (error) {
      if (error instanceof ConflictError) {
        return ApiResponse.fail(res, error);
      }
      failRequestWith(res, error);
      res.status(500).send({ message: error.message });
    }
  }

  static async removeGroupBooking(req, res) {
    try {
      const tenantId = req.params.tenant;
      const groupBookingId = req.params.id;

      const groupBooking = await GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        false,
        scopeOf(req),
      );
      if (!groupBooking) {
        return GroupBookingController._notFound(res, groupBookingId);
      }
      // Every member is checked here, before anything is deleted: a
      // confirmed or paid one makes the series go only with
      // `?confirmed=true`, whatever the client has loaded.
      const members = await BookingManager.getBookings(
        tenantId,
        groupBooking.bookingIds,
        scopeOf(req),
      );
      assertDeletionConfirmed(members, req.query.confirmed === "true");
      for (const bookingId of groupBooking.bookingIds) {
        try {
          await bookingDeletion.remove(tenantId, bookingId, {
            actorId: req.user?.id,
            groupBookingId,
          });
        } catch (error) {
          // A member deleted on its own before is gone already; the
          // series still goes.
          if (!(error instanceof NotFoundError)) throw error;
        }
        await WorkflowService.removeTask(tenantId, bookingId);
      }
      await GroupBookingManager.deleteGroupBooking(tenantId, groupBookingId);
      res.status(200).send(groupBooking);
    } catch (error) {
      if (error instanceof ConflictError) {
        return ApiResponse.fail(res, error);
      }
      res.status(500).send({ message: error.message });
    }
  }
}

module.exports = { GroupBookingController };

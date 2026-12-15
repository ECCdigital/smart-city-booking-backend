/**
 * The registry of the notice types (glossary "Mitteilungsart"; mail-stack
 * spec, section 2.2): for each type, who gets it, which snippet it
 * carries, how its subject reads and what is attached. The registry only
 * describes - composing is `compose`, sending is `send`.
 *
 * Fields:
 * - `family`: the context the loader builds - `booking` (a tenant, its
 *   bookings, their bookables and events), `tenant` (the tenant, whose
 *   shell template the notice goes out in) or `instance` (the instance,
 *   and the user `ctx.userId` names).
 * - `templateName`: the snippet, and the key of the tenant's overrides.
 * - `audience`: the recipients (glossary "Empfängerkreis") - `booker`,
 *   `tenant`, `supervisors`, `organizers`, `instanceAdmin` (the instance's
 *   address), `instanceOwners` (the users of `instance.ownerUserIds`),
 *   `tenantOwners` (the users owning the tenant `ctx.tenantId` by
 *   membership), `customerUploadReviewers` (the active members of the
 *   roles the tenant named for the notices of customer uploads) or `named`
 *   (`ctx.to`).
 * - `subject(ctx)`: the default subject; a subject override of the
 *   tenant takes precedence.
 * - `includeQRCode(ctx)`, `sendBCC(ctx)`, `addRejectionLink`: as before.
 * - `attachICal`: the calendar file of the bookings goes with it.
 * - `showsParticipationLink`: the booking details name the participation
 *   link of an online or hybrid event, for a confirmed booking
 *   (ECCdigital/tickets#180) - the confirmations alone.
 * - `showsWithdrawalHint`: the withdrawal hint with `withdrawalUrl` stands
 *   under the booking details, where that link is filled - the
 *   confirmations, the receipt of a request and the invoices.
 * - `mergeMailAttach`: the `mailAttach` documents of the bookings go
 *   with it.
 * - `showsMissingProofs`: the required customer uploads still missing
 *   stand above the booking details, each with its deadline, with the
 *   button to the storefront's page „Nachweise einreichen“
 * - the notices confirming a booking or its
 *   receipt. Nothing where none is missing.
 * - `showsSubmittedProofs`: the upload fields the customer handed proofs in
 *   for with the checkout stand above the booking details, without a file
 *   name - the tenant's notice of a new booking,
 *   which so takes the place of a notice „Nachweis eingereicht“.
 * - `gate({ tenant })`: the audience only gets it where this holds.
 * - `templateData(ctx, loaded)`: the type's own template variables from
 *   the caller's context and what the loader read.
 *
 * Of a booking notice, `ctx` of `subject`, `includeQRCode` and `sendBCC`
 * is `{ tenant, hasAttachments, bookings }`, and `templateData` gets the
 * type-specific part of the caller's context and the loaded bookings, with
 * the `groupBookingId` of an aggregated notice.
 * `includeQRCode`, `sendBCC`, `addRejectionLink`, `attachICal` and
 * `mergeMailAttach` are of the booking family only; `gate` is of every
 * family with a tenant.
 *
 * Of a tenant or instance notice (verification, password, user created,
 * card link, invitation, invitation accepted, workflow), `templateData`
 * gets the whole context and `{ tenant, instance, user }`, and `subject`
 * gets `{ tenant }` joined by the template data. The links these notices
 * carry are built here: the storefront's route where the caller names
 * one, the backend's own otherwise.
 */

const {
  CancellationRefundService,
  REFUND_STATE,
} = require("../services/payment/cancellation-refund-service");

const { SupervisionMailType } = require("./supervision-mail-types");
const {
  adminBookingUrl,
  adminGroupBookingUrl,
  adminTenantMembersUrl,
  cancellationConfirmationUrl,
  customerUploadUrlOf,
  customerUploadSeriesUrl,
  hasStoreFront,
  usesSignedLink,
} = require("./mail-links");
const {
  normalizeCustomerUploadSettings,
} = require("../services/customer-upload/customer-upload-rules");
const Formatters = require("../utilities/formatters");
const { STATUS } = require("../services/booking-lifecycle/booking-state");
const { REFUND_METHOD } = require("../services/booking/withdrawal-request");

/** Whether the bookings still wait for the tenant's decision. */
function isRequest(bookings) {
  return bookings.some((booking) => booking.status === STATUS.REQUESTED);
}

/** A sum of euro amounts, added up in cents. */
function sumEur(values) {
  return (
    values.reduce(
      (total, value) => total + Math.round((Number(value) || 0) * 100),
      0,
    ) / 100
  );
}

/** The one value all items share, `null` where they differ. */
function sharedValueOf(items, read) {
  const values = [...new Set(items.map(read))];
  return values.length === 1 ? values[0] : null;
}

/**
 * The money of a cancellation for its mail, over every booking cancelled:
 * one booking's audit as it is, the members of a series added up so the
 * amounts match the total of the booking details. Percentage, tier and
 * time before the start stand only where all members share them, the
 * paid state only where all were cancelled from the same state: a series
 * paid in part has no settlement block (`alreadyPaid` `null`).
 *
 * @param {Object[]} bookings The bookings cancelled
 * @returns {{ refund: Object, alreadyPaid: boolean|null }}
 */
function cancellationRefundOf(bookings) {
  const audits = bookings.map((booking) => booking.cancellationRefund || {});
  const datas = audits.map((audit) =>
    CancellationRefundService.toMailTemplateData(audit),
  );
  const paidStates = audits.map(
    (audit) => audit.cancelledFrom === STATUS.CONFIRMED,
  );
  const alreadyPaid = sharedValueOf(paidStates, (paid) => paid);
  if (datas.length === 1) {
    return {
      refund: { ...datas[0], showsRefundPercentage: true },
      alreadyPaid,
    };
  }

  const originalAmountEur = sumEur(datas.map((d) => d.originalAmountEur));
  const cancellationFeeEur = sumEur(datas.map((d) => d.cancellationFeeEur));
  const refundPercentage = sharedValueOf(datas, (d) => d.refundPercentage);
  return {
    refund: {
      ...datas[0],
      hasRefundPreview: originalAmountEur > 0,
      originalAmountEur,
      refundAmountEur: sumEur(datas.map((d) => d.refundAmountEur)),
      cancellationFeeEur,
      hasCancellationFee: cancellationFeeEur > 0,
      refundPercentage,
      showsRefundPercentage: refundPercentage !== null,
      hoursBeforeStart: sharedValueOf(datas, (d) => d.hoursBeforeStart),
      daysBeforeStart: sharedValueOf(datas, (d) => d.daysBeforeStart),
      timeBeforeStartLabel: sharedValueOf(datas, (d) => d.timeBeforeStartLabel),
      appliedTierLabel: sharedValueOf(datas, (d) => d.appliedTierLabel),
    },
    alreadyPaid,
  };
}

/**
 * The refund a withdrawal request names, for the mails of the request
 *: the way it was paid, or the transfer to the
 * IBAN given, of which only the masked form travels.
 */
function withdrawalRefundData({
  refundMethod = null,
  ibanMasked = "",
  message = "",
} = {}) {
  return {
    refundOriginal: refundMethod === REFUND_METHOD.ORIGINAL,
    refundTransfer: refundMethod === REFUND_METHOD.BANK,
    ibanMasked,
    // The customer's optional message to the tenant.
    withdrawalMessage: message,
  };
}

/** A storefront route with the hook's token and the address it is for. */
function hookLink(base, hookId, address) {
  return `${base}?token=${hookId}&id=${encodeURIComponent(address)}`;
}

const MailType = Object.freeze({
  BOOKING_CONFIRMATION: {
    family: "booking",
    templateName: "booking-confirmation",
    audience: "booker",
    subject: (ctx) => `Vielen Dank für Ihre Buchung im ${ctx.tenant.name}`,
    includeQRCode: (ctx) => ctx.tenant.enablePublicStatusView,
    sendBCC: (ctx) => ctx.hasAttachments && ctx.tenant.receiptEnableBCC,
    addRejectionLink: true,
    showsWithdrawalHint: true,
    showsMissingProofs: true,
    attachICal: true,
    showsParticipationLink: true,
    mergeMailAttach: true,
  },

  FREE_BOOKING_CONFIRMATION: {
    family: "booking",
    templateName: "free-booking-confirmation",
    audience: "booker",
    subject: (ctx) => `Vielen Dank für Ihre Buchung im ${ctx.tenant.name}`,
    includeQRCode: (ctx) => ctx.tenant.enablePublicStatusView,
    sendBCC: false,
    addRejectionLink: true,
    showsWithdrawalHint: true,
    showsMissingProofs: true,
    attachICal: true,
    showsParticipationLink: true,
    mergeMailAttach: true,
  },

  BOOKING_REJECTION: {
    family: "booking",
    templateName: "booking-rejection",
    audience: "booker",
    subject: (ctx) =>
      `Abgelehnt: Ihre Buchungsanfrage im ${ctx.tenant.name} wurde abgelehnt`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    templateData: ({ reason }) => ({ rejectionReason: reason }),
  },

  BOOKING_CANCEL: {
    family: "booking",
    templateName: "booking-cancel",
    audience: "booker",
    subject: (ctx) =>
      `Stornierung: Ihre Buchung im ${ctx.tenant.name} wurde storniert`,
    includeQRCode: false,
    sendBCC: true,
    addRejectionLink: false,
    // The refund recorded at the bookings, a series' members added up;
    // paid where they were cancelled from `confirmed`, as the cancellation
    // document reads it. `cancellationSettlement` is the wrapper's fixed
    // block of the money, below the booking details, whatever text the
    // tenant stored.
    templateData: ({ reason }, { bookings }) => {
      const { refund, alreadyPaid } = cancellationRefundOf(bookings);
      return {
        cancelReason: reason,
        ...refund,
        alreadyPaid: alreadyPaid === true,
        cancellationSettlement:
          refund.hasRefundPreview && alreadyPaid !== null
            ? { ...refund, alreadyPaid }
            : null,
      };
    },
  },

  // The confirmation of a withdrawal the staff accepted; not a
  // tenant-editable text.
  BOOKING_WITHDRAWAL: {
    family: "booking",
    templateName: "booking-withdrawal",
    audience: "booker",
    subject: (ctx) =>
      `Widerruf: Ihr Widerruf der Buchung im ${ctx.tenant.name} ist bestätigt`,
    includeQRCode: false,
    sendBCC: true,
    addRejectionLink: false,
    // `refundDue`: a date was paid, its amount goes back in full. Dates of
    // a series accepted together add up their amounts; whether something
    // goes back or lapses reads every date, whatever their order.
    templateData: (ctx, { bookings }) => {
      const audits = bookings.map((booking) => booking.cancellationRefund);
      const sum = (field) => sumEur(audits.map((audit) => audit?.[field]));
      const data = CancellationRefundService.toMailTemplateData(audits[0]);
      const originalAmountEur = sum("originalAmountEur");
      return {
        ...data,
        ...(bookings.length > 1
          ? {
              originalAmountEur,
              refundAmountEur: sum("refundAmountEur"),
              hasRefundPreview: originalAmountEur > 0,
            }
          : {}),
        refundDue: audits.some(
          (audit) => audit?.refundState === REFUND_STATE.OPEN,
        ),
      };
    },
  },

  // The three notices of a withdrawal request,
  // fixed texts the tenant cannot override: the customer's confirmation of
  // receipt, the tenant's notice with the link to the booking or group in
  // the Admin UI, and the rejection with its reason. The acceptance sends
  // BOOKING_WITHDRAWAL as before.
  WITHDRAWAL_REQUEST_RECEIVED: {
    family: "booking",
    templateName: "withdrawal-request-received",
    audience: "booker",
    subject: (ctx) =>
      `Eingangsbestätigung: Ihr Widerruf der Buchung im ${ctx.tenant.name}`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    templateData: (specific) => withdrawalRefundData(specific),
  },

  WITHDRAWAL_REQUEST_NOTICE: {
    family: "booking",
    templateName: "withdrawal-request-notice",
    audience: "tenant",
    subject: () => "Ein Widerruf einer Buchung ist eingegangen",
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    // No gate: the withdrawal has a deadline, the tenant must decide.
    // `groupId` names the group of a group's request; the context's own
    // `groupBookingId` does not reach here.
    templateData: (specific, loaded) => ({
      ...withdrawalRefundData(specific),
      adminUrl: specific.groupId
        ? adminGroupBookingUrl(loaded.bookings[0].tenantId, specific.groupId)
        : adminBookingUrl(loaded.bookings[0].tenantId, loaded.bookings[0].id),
    }),
  },

  WITHDRAWAL_REQUEST_REJECTED: {
    family: "booking",
    templateName: "withdrawal-request-rejected",
    audience: "booker",
    subject: (ctx) =>
      `Ihr Widerruf der Buchung im ${ctx.tenant.name} wurde abgelehnt`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    templateData: ({ reason = "" }) => ({ withdrawalRejectionReason: reason }),
  },

  BOOKING_REQUEST_CONFIRMATION: {
    family: "booking",
    templateName: "booking-request-confirmation",
    audience: "booker",
    subject: (ctx) =>
      `Vielen Dank für Ihre Buchungsanfrage im ${ctx.tenant.name}`,
    includeQRCode: (ctx) => ctx.tenant.enablePublicStatusView,
    sendBCC: false,
    addRejectionLink: true,
    showsWithdrawalHint: true,
    showsMissingProofs: true,
    mergeMailAttach: true,
  },

  INVOICE: {
    family: "booking",
    templateName: "invoice",
    audience: "booker",
    subject: (ctx) => `Rechnung zu Ihrer Buchung bei ${ctx.tenant.name}`,
    includeQRCode: (ctx) => ctx.tenant.enablePublicStatusView,
    sendBCC: false,
    addRejectionLink: true,
    showsWithdrawalHint: true,
  },

  BOOKING_CONFIRMED_INVOICE_PENDING: {
    family: "booking",
    templateName: "booking-confirmed-invoice-pending",
    audience: "booker",
    subject: (ctx) => `Buchungsbestätigung - ${ctx.tenant.name}`,
    includeQRCode: (ctx) => ctx.tenant.enablePublicStatusView,
    sendBCC: false,
    addRejectionLink: true,
    showsWithdrawalHint: true,
    showsMissingProofs: true,
    attachICal: true,
  },

  PAYMENT_LINK_AFTER_APPROVAL: {
    family: "booking",
    templateName: "payment-link-after-approval",
    audience: "booker",
    subject: (ctx) =>
      `Bitte schließen Sie Ihre Buchung im ${ctx.tenant.name} ab`,
    includeQRCode: (ctx) => ctx.tenant.enablePublicStatusView,
    sendBCC: false,
    addRejectionLink: true,
    showsWithdrawalHint: true,
    showsMissingProofs: true,
    templateData: ({ paymentUrl }) => ({ paymentUrl }),
  },

  INVOICE_AFTER_APPROVAL: {
    family: "booking",
    templateName: "invoice-after-approval",
    audience: "booker",
    subject: (ctx) =>
      `Bitte schließen Sie Ihre Buchung im ${ctx.tenant.name} ab`,
    includeQRCode: (ctx) => ctx.tenant.enablePublicStatusView,
    sendBCC: false,
    addRejectionLink: false,
    showsWithdrawalHint: true,
    showsMissingProofs: true,
  },

  INCOMING_BOOKING: {
    family: "booking",
    templateName: "incoming-booking",
    audience: "tenant",
    // A request asks the tenant to decide, any other state only informs.
    subject: (ctx) =>
      isRequest(ctx.bookings)
        ? "Eine neue Buchungsanfrage liegt vor"
        : "Eine neue Buchung liegt vor",
    templateData: (specific, { bookings }) => ({
      isRequest: isRequest(bookings),
    }),
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    showsSubmittedProofs: true,
    gate: (ctx) => Boolean(ctx.tenant.notifyOnNewBooking),
  },

  NEW_BOOKING: {
    family: "booking",
    templateName: "new-booking",
    audience: "organizers",
    subject: () => "Eine neue Buchung liegt vor",
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
  },

  SUPERVISOR_BOOKING_NOTIFICATION: {
    family: "booking",
    templateName: "supervisor-booking-notification",
    audience: "supervisors",
    subject: (ctx) => `Neue Buchung im ${ctx.tenant.name}`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
  },

  VERIFY_BOOKING_REJECTION: {
    family: "booking",
    templateName: "verify-rejection",
    audience: "booker",
    subject: (ctx) =>
      `Stornierungsanfrage für Ihre Buchung im ${ctx.tenant.name}`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    // `alreadyPaid` is as of the moment of `refundPreview`: a payment in
    // between would make the amounts say something else. A caller without it
    // gets it read off the booking. The dates of a series requested together
    // share their state, the hook and one link; their `refundPreview` is the
    // sum of their amounts alone.
    templateData: (
      { reason, hookId, refundPreview = null, alreadyPaid = null },
      loaded,
    ) => ({
      cancelReason: reason,
      verifyRejectionUrl: cancellationConfirmationUrl(
        loaded.bookings[0],
        loaded.tenantId,
        hookId,
      ),
      ...CancellationRefundService.toMailTemplateData(refundPreview),
      alreadyPaid:
        alreadyPaid ?? loaded.bookings[0].status === STATUS.CONFIRMED,
    }),
  },

  // The cancellation link once more, asked for on the cancellation page with
  // the booking number (ECCdigital/tickets#1711); a fixed text the tenant
  // cannot override. Only for a booking its booker can cancel: the caller
  // checks it.
  CANCELLATION_LINK: {
    family: "booking",
    templateName: "cancellation-link",
    audience: "booker",
    subject: (ctx) =>
      `Ihr neuer Link zum Stornieren Ihrer Buchung im ${ctx.tenant.name}`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: true,
  },

  // A customer upload rejected, or „Erneut anfordern“ of a checked upload
  // field: the reason and the way to hand in
  // anew, never the file nor its name. Accepting sends nothing.
  CUSTOMER_UPLOAD_REOPENED: {
    family: "booking",
    templateName: "customer-upload-reopened",
    audience: "booker",
    subject: (ctx) => `Nachweis erneut einreichen: ${ctx.tenant.name}`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    // The button opens the page at the field of the (first) booking. A
    // signed link of a booking holds for that one: in a group of a guest, or
    // without a storefront, the button leads to the page of the series.
    templateData: (
      { reason, fieldLabels = [], kind, fieldId, fileDeleted = false },
      { bookings, groupBookingId = null },
    ) => {
      const seriesUrl =
        bookings.length > 1
          ? customerUploadSeriesUrl(
              bookings[0].tenantId,
              groupBookingId,
              bookings,
            )
          : "";
      const guestGroup =
        !seriesUrl && bookings.length > 1 && usesSignedLink(bookings[0]);
      return {
        customerUploadReason: reason,
        customerUploadFields: fieldLabels.join(", "),
        customerUploadRequestedAgain: kind === "requestedAgain",
        // Only a sensitive upload loses its file with the check.
        customerUploadFileDeleted: Boolean(fileDeleted),
        proofsUrl:
          seriesUrl ||
          (guestGroup ? "" : customerUploadUrlOf(bookings[0], fieldId)),
        proofLinks: guestGroup
          ? bookings
              .map((booking) => ({
                bookingId: booking.id,
                url: customerUploadUrlOf(booking, fieldId),
              }))
              .filter((link) => link.url)
          : [],
      };
    },
  },

  // „Nachweise anfordern“ by the staff, from the release of a booking:
  // the required proofs still missing with their deadlines and the button
  // to hand them in, in the block of the missing proofs.
  // „Nachreichen anfordern“ of one field names that proof; the block of
  // the missing proofs lists it with the button, unless it is an optional
  // one where a storefront runs - the block leaves those out, so the button
  // to that field stands above it.
  CUSTOMER_UPLOAD_REQUESTED: {
    family: "booking",
    templateName: "customer-upload-requested",
    audience: "booker",
    subject: (ctx) => `Nachweise für Ihre Buchung bei ${ctx.tenant.name}`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    showsMissingProofs: true,
    templateData: (
      { fieldLabels = [], fieldId = null, fieldRequired = false },
      { bookings },
    ) => ({
      customerUploadFields: fieldId ? fieldLabels.join(", ") : "",
      proofsUrl:
        fieldId && !fieldRequired && hasStoreFront()
          ? customerUploadUrlOf(bookings[0], fieldId)
          : "",
    }),
  },

  // The reminder before the deadline of a required upload field still
  // missing: one per booking, from the job of
  // customer uploads. The missing proofs with their deadlines and the
  // button to hand them in stand in the block of the missing proofs - a
  // guest's signed link where the booking has no account.
  CUSTOMER_UPLOAD_REMINDER: {
    family: "booking",
    templateName: "customer-upload-reminder",
    audience: "booker",
    subject: (ctx) =>
      `Erinnerung: Nachweise für Ihre Buchung bei ${ctx.tenant.name}`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    showsMissingProofs: true,
  },

  // The deadline of a required upload field has passed and the field is
  // not fulfilled: one notice per booking to the
  // staff, from the job of customer uploads, with the link into the Admin
  // UI. Biletado itself blocks and cancels nothing - the staff decides.
  // Behind the tenant's own switch, never with a file.
  CUSTOMER_UPLOAD_OVERDUE: {
    family: "tenant",
    templateName: "customer-upload-overdue",
    // The roles the tenant named, never its address.
    audience: "customerUploadReviewers",
    subject: (ctx) => `Nachweis überfällig zur Buchung ${ctx.bookingId}`,
    gate: (ctx) => {
      const settings = normalizeCustomerUploadSettings(
        ctx.tenant.customerUploads,
      );
      return settings.enabled && settings.notifyOnOverdue !== false;
    },
    // The overdue upload fields stand one point each.
    templateData: ({ tenantId, bookingId, fieldLabels = [] }) => ({
      bookingId,
      customerUploadFields: fieldLabels,
      adminUrl: adminBookingUrl(tenantId, bookingId),
    }),
  },

  // Customer uploads handed in later, or replaced:
  // one notice per request and booking - the page „Nachweise einreichen“
  // hands in every proof of a booking in one request - and one per request
  // and group for an upload handed in for several bookings of a group,
  // telling the staff there is something to
  // check: the upload fields and the link into the Admin UI, never a file
  // nor its name. A tenant notice, so it never carries an attachment. To
  // the members of the roles the tenant named, never its address; behind
  // the tenant's own switch, apart from the notice of new bookings. The
  // checkout's proofs stand in that one instead.
  CUSTOMER_UPLOAD_SUBMITTED: {
    family: "tenant",
    templateName: "customer-upload-submitted",
    audience: "customerUploadReviewers",
    subject: (ctx) =>
      ctx.groupBookingId
        ? `Nachweis eingereicht zur Gruppe ${ctx.groupBookingId}`
        : `Nachweis eingereicht zur Buchung ${ctx.bookingId}`,
    gate: (ctx) => {
      const settings = normalizeCustomerUploadSettings(
        ctx.tenant.customerUploads,
      );
      return settings.enabled && settings.notifyOnSubmitted !== false;
    },
    templateData: ({
      tenantId,
      bookingId,
      groupBookingId = null,
      bookingIds = [],
      fieldLabels = [],
    }) => ({
      bookingId,
      groupBookingId,
      groupBookingIds: groupBookingId ? bookingIds.join(", ") : "",
      customerUploadFieldList: fieldLabels,
      adminUrl: groupBookingId
        ? adminGroupBookingUrl(tenantId, groupBookingId)
        : adminBookingUrl(tenantId, bookingId),
    }),
  },

  ACCESS_PROVISIONED: {
    family: "booking",
    templateName: "access-provisioned",
    audience: "booker",
    subject: (ctx) => `Zugangsdaten zu Ihrer Buchung im ${ctx.tenant.name}`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    templateData: ({ accessPoints }) => ({ accessPoints }),
  },

  ACCESS_PROVISION_FAILED: {
    family: "booking",
    templateName: "access-provision-failed",
    audience: "tenant",
    subject: (ctx) =>
      `Zugang konnte nicht eingerichtet werden (${ctx.tenant.name})`,
    includeQRCode: false,
    sendBCC: false,
    addRejectionLink: false,
    // No gate: this is a fault report, not a notice of new bookings, and
    // the tenant is the only one who can go and open the door by hand.
    templateData: ({ reason, transition }) => ({
      failureReason: reason,
      transition,
    }),
  },

  WORKFLOW_NOTIFICATION: {
    family: "tenant",
    templateName: "workflow-notification",
    audience: "named",
    subject: (ctx) =>
      `Änderung bei der Buchung Nr. ${ctx.bookingId} - Neuer Status`,
    templateData: ({ bookingIds, oldStatus, newStatus }, { tenant }) => ({
      bookingId: bookingIds[0],
      tenantName: tenant.name,
      oldStatus,
      newStatus,
    }),
  },

  INVITATION: {
    family: "tenant",
    templateName: "invitation",
    audience: "named",
    subject: (ctx) => `Biletado - Einladung zum ${ctx.tenant.name} Mandanten`,
    templateData: ({ tenantId, token }, { tenant }) => ({
      tenantName: tenant.name,
      invitationUrl: `${process.env.FRONTEND_URL}/auth/invitation/${tenantId}?token=${token}`,
      supportEmail: tenant.mail,
    }),
  },

  // To the owners when somebody became an active member by an invitation
  // (ECCdigital/tickets#36); `userId` is the new member, `roleNames` the
  // names of their roles. On unless the tenant switched it off.
  INVITATION_ACCEPTED: {
    family: "tenant",
    templateName: "invitation-accepted",
    audience: "tenantOwners",
    subject: (ctx) => `Neues Mitglied im Mandanten ${ctx.tenant.name}`,
    gate: (ctx) => ctx.tenant.notifyOwnersOnInvitationAccepted !== false,
    templateData: ({ tenantId, userId, roleNames = [] }, { tenant, user }) => ({
      tenantName: tenant.name,
      memberName: Formatters.formatUserName(user),
      memberEmail: user?.id ?? userId,
      roleNames: roleNames.join(", "),
      membersUrl: adminTenantMembersUrl(tenantId),
    }),
  },

  VERIFICATION_REQUEST: {
    family: "instance",
    templateName: "verification-request",
    audience: "named",
    subject: () => "Bestätigen Sie Ihre E-Mail-Adresse",
    // The storefront's link carries the signup's return target (`nextUrl`,
    // already normalized by the signup) so the verify page opened from the
    // mail knows where to send the user on; the backend's own route reads it
    // from the hook.
    templateData: ({ to, hookId, verifyUrl, nextUrl }) => ({
      verifyUrl: verifyUrl
        ? hookLink(verifyUrl, hookId, to) +
          (nextUrl ? `&next=${encodeURIComponent(nextUrl)}` : "")
        : `${process.env.BACKEND_URL}/auth/verify/${hookId}`,
    }),
  },

  PASSWORD_RESET: {
    family: "instance",
    templateName: "password-reset",
    audience: "named",
    subject: () => "Bestätigen Sie die Änderung Ihres Kennworts",
    templateData: ({ hookId }) => ({
      resetUrl: `${process.env.BACKEND_URL}/auth/reset/${hookId}`,
    }),
  },

  FORGOT_PASSWORD_REQUEST: {
    family: "instance",
    templateName: "forgot-password-request",
    audience: "named",
    subject: () => "Kennwort zurücksetzen",
    templateData: ({ to, hookId, resetUrl }) => ({
      resetUrl: hookLink(
        resetUrl || `${process.env.FRONTEND_URL}/password/reset`,
        hookId,
        to,
      ),
    }),
  },

  // The hint of a signup with an address that already has a verified
  // account: it links the client's „Passwort vergessen“ page, the Admin
  // UI's by default.
  ACCOUNT_EXISTS: {
    family: "instance",
    templateName: "account-exists",
    audience: "named",
    subject: () => "Mit Ihrer E-Mail-Adresse besteht bereits ein Konto",
    templateData: ({ firstName, forgotPasswordUrl }) => ({
      firstName,
      forgotPasswordUrl:
        forgotPasswordUrl || `${process.env.FRONTEND_URL}/password/reset`,
    }),
  },

  USER_CREATED: {
    family: "instance",
    templateName: "user-created",
    audience: "instanceAdmin",
    subject: () => "Ein neuer Benutzer wurde erstellt",
    templateData: (ctx, { user }) => ({
      firstName: user.firstName,
      lastName: user.lastName,
      company: user.company,
      email: user.id,
      createDate: user.created,
    }),
  },

  CARD_LINK_REQUEST: {
    family: "instance",
    templateName: "card-link-request",
    audience: "named",
    subject: () => "Karte mit Ihrem Account verknüpfen",
    templateData: ({ to, firstName, hookId, cardLabel, linkUrlBase }) => ({
      email: to,
      firstName,
      cardLabel,
      linkUrl: hookLink(
        linkUrlBase || `${process.env.BACKEND_URL}/auth/card/link`,
        hookId,
        to,
      ),
    }),
  },

  // The supervision notices (glossary "Aufsichtsmitteilung").
  ...SupervisionMailType,
});

module.exports = { MailType };

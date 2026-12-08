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
 *   membership) or `named` (`ctx.to`).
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
 * - `gate({ tenant })`: the audience only gets it where this holds.
 * - `templateData(ctx, loaded)`: the type's own template variables from
 *   the caller's context and what the loader read.
 *
 * Of a booking notice, `ctx` of `subject`, `includeQRCode` and `sendBCC`
 * is `{ tenant, hasAttachments, bookings }`, and `templateData` gets the
 * type-specific part of the caller's context and the loaded bookings.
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
} = require("./mail-links");
const Formatters = require("../utilities/formatters");
const { STATUS } = require("../services/booking-lifecycle/booking-state");
const { REFUND_METHOD } = require("../services/booking/withdrawal-request");

/** Whether the bookings still wait for the tenant's decision. */
function isRequest(bookings) {
  return bookings.some((booking) => booking.status === STATUS.REQUESTED);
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
    // The refund is the one recorded at the first booking; paid where it
    // was cancelled from `confirmed`, as the cancellation document reads it.
    // `cancellationSettlement` is the wrapper's fixed block of the money,
    // below the booking details, whatever text the tenant stored.
    templateData: ({ reason }, { bookings }) => {
      const refund = CancellationRefundService.toMailTemplateData(
        bookings[0].cancellationRefund,
      );
      const alreadyPaid =
        bookings[0].cancellationRefund?.cancelledFrom === STATUS.CONFIRMED;
      return {
        cancelReason: reason,
        ...refund,
        alreadyPaid,
        cancellationSettlement: refund.hasRefundPreview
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
    // `refundDue`: the booking was paid, the amount goes back in full.
    // Dates of a series accepted together add up their amounts.
    templateData: (ctx, { bookings }) => {
      const sum = (field) =>
        bookings.reduce(
          (total, booking) =>
            total +
            Math.round(
              (Number(booking.cancellationRefund?.[field]) || 0) * 100,
            ),
          0,
        ) / 100;
      const data = CancellationRefundService.toMailTemplateData(
        bookings[0].cancellationRefund,
      );
      return {
        ...data,
        ...(bookings.length > 1
          ? {
              originalAmountEur: sum("originalAmountEur"),
              refundAmountEur: sum("refundAmountEur"),
            }
          : {}),
        refundDue:
          bookings[0].cancellationRefund?.refundState === REFUND_STATE.OPEN,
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
        ? adminGroupBookingUrl(specific.groupId)
        : adminBookingUrl(loaded.bookings[0].id),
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
    // Paid where the booking is `confirmed`, read off the booking as the
    // cancellation document does: no caller can leave it out.
    templateData: ({ reason, hookId, refundPreview = null }, loaded) => ({
      cancelReason: reason,
      verifyRejectionUrl: `${process.env.FRONTEND_URL}/booking/verify-reject/${loaded.tenantId}?id=${loaded.bookings[0].id}&hookId=${hookId}`,
      ...CancellationRefundService.toMailTemplateData(refundPreview),
      alreadyPaid: loaded.bookings[0].status === STATUS.CONFIRMED,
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

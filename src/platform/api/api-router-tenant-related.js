/**
 * The tenant router, `/api/:tenant`. Every route carries one marker of the
 * authorization (glossary "Berechtigung"): `authorize(resource,
 * action)` decides over the rights table and hands the reach (glossary
 * "Reichweite") to the handler as `req.reach`, `public(resource, action)`
 * decides for the anonymous too and never refuses, `public()` is a plainly
 * public route, `tokenAuthorized()` marks a route that authorizes over a
 * secret in URL or body. No handler of this router branches over rights.
 */

const express = require("express");
const BookableController = require("./controllers/bookable-controller");
const EventController = require("./controllers/event-controller");
const PaymentController = require("./controllers/payment-controller");
const CalendarController = require("./controllers/calendar-controller");
const CouponController = require("./controllers/coupon-controller");
const { BookingController } = require("./controllers/booking-controller");
const CheckoutController = require("./controllers/checkout-controller");
const FileController = require("./controllers/file-controller");
const WorkflowController = require("./controllers/workflow-controller");
const InvitationController = require("./controllers/invitation-controller");
const RoleController = require("./controllers/role-controller");
const { TenantController } = require("./controllers/tenant-controller");
const {
  WithdrawalRequestController,
} = require("./controllers/withdrawal-request-controller");
const BlacklistController = require("./controllers/blacklist-controller");
const {
  GroupBookingController,
} = require("./controllers/group-booking-controller");
const {
  authorize,
  publicRoute,
  tokenAuthorized,
} = require("../../commons/services/authorization");
const SupervisionController = require("./controllers/supervision-controller");
const { acceptCheckoutFiles } = require("../../middleware/file-upload");
const {
  OFFER_TYPES,
} = require("../../commons/services/supervision/supervision-constants");

const router = express.Router({ mergeParams: true });

// BOOKABLES
// =========

// Public. What the public sees of the tenant's offers is the managers'
// projection under the reach `public` (ADR 0003): a route reads with
// `scopeOf(req)` and needs no gate of its own - a tenant without a public
// projection is `404 tenant_not_found`, an offer the public cannot reach is
// not there. Staff get their management view from the entry's `any`.
router.get(
  "/bookables/public",
  publicRoute("bookable", "readPublic"),
  BookableController.getPublicBookables,
);
router.get(
  "/bookables/public/:id",
  publicRoute("bookable", "readPublic"),
  BookableController.getPublicBookable,
);
router.get(
  "/bookables/:id/bookings",
  publicRoute("bookable", "relatedBookings", { also: ["assignedBookings"] }),
  BookingController.getRelatedBookings,
);
router.get(
  "/bookables/:id/openingHours",
  publicRoute("bookable", "readPublic"),
  BookableController.getOpeningHours,
);
router.get(
  "/bookables/:id/availability/v1",
  publicRoute(),
  CalendarController.getBookableAvailabilityV1,
);
router.get(
  "/bookables/:id/availability/v2",
  publicRoute(),
  CalendarController.getBookableAvailabilityV2,
);
router.get(
  "/bookables/:id/availability",
  publicRoute(),
  CalendarController.getBookableAvailability,
);
router.get(
  "/bookables/:id/block-periods",
  publicRoute(),
  CalendarController.getBookableBlockPeriods,
);
router.get(
  "/bookables/:id/occupancy",
  publicRoute("bookable", "readPublic"),
  BookableController.getBookableOccupancy,
);
// Many bookables in one period, with the price of the period: the
// storefront's search.
router.post(
  "/bookables/occupancy",
  publicRoute("bookable", "readPublic"),
  BookableController.getPeriodOccupancies,
);
router.get(
  "/bookables/:id/prices",
  publicRoute("bookable", "prices"),
  BookableController.getBookablePriceCategories,
);

// Protected
router.get(
  "/bookables",
  authorize("bookable", "read"),
  BookableController.getBookables,
);
router.get(
  "/bookables/_template",
  authorize("bookable", "template"),
  BookableController.getBookableTemplate,
);
router.get(
  "/bookables/:id",
  authorize("bookable", "read"),
  BookableController.getBookable,
);
router.post(
  "/bookables",
  authorize("bookable", "create", { also: ["media.read"] }),
  BookableController.createBookable,
);
router.put(
  "/bookables",
  authorize("bookable", "update", { also: ["media.read"] }),
  BookableController.updateBookable,
);
router.delete(
  "/bookables/:id",
  authorize("bookable", "delete"),
  BookableController.removeBookable,
);
// The review of a bookable (tenant supervision spec §6.2).
router.post(
  "/bookables/:id/review/submissions",
  authorize("bookable", "reviewSubmit"),
  SupervisionController.submitReview(OFFER_TYPES.BOOKABLE),
);
router.post(
  "/bookables/:id/review/decisions",
  authorize("bookable", "reviewDecide"),
  SupervisionController.decideReview(OFFER_TYPES.BOOKABLE),
);
// The tags, flags and counters: public aggregates over the public's list, the
// tenant's whole for the staff (`any`, ADR 0003).
router.get(
  "/bookables/_meta/tags",
  publicRoute("bookable", "meta"),
  BookableController.getTags,
);
router.get(
  "/bookables/_meta/flags",
  publicRoute("bookable", "meta"),
  BookableController.getFlags,
);
router.get(
  "/bookables/count/check",
  publicRoute("bookable", "meta"),
  BookableController.countCheck,
);

// EVENTS
// ======

// Public
router.get("/events", publicRoute("event", "read"), EventController.getEvents);
router.get(
  "/events/:id",
  publicRoute("event", "read"),
  EventController.getEvent,
);
// Protected
router.post(
  "/events",
  authorize("event", "create", { also: ["media.read"] }),
  EventController.createEvent,
);
router.put(
  "/events",
  authorize("event", "update", { also: ["media.read"] }),
  EventController.updateEvent,
);
router.delete(
  "/events/:id",
  authorize("event", "delete"),
  EventController.removeEvent,
);
// The review of an event (tenant supervision spec §6.2).
router.post(
  "/events/:id/review/submissions",
  authorize("event", "reviewSubmit"),
  SupervisionController.submitReview(OFFER_TYPES.EVENT),
);
router.post(
  "/events/:id/review/decisions",
  authorize("event", "reviewDecide"),
  SupervisionController.decideReview(OFFER_TYPES.EVENT),
);
router.get(
  "/events/_meta/tags",
  publicRoute("event", "meta"),
  EventController.getTags,
);
router.get(
  "/events/_meta/flags",
  publicRoute("event", "meta"),
  EventController.getFlags,
);
router.get(
  "/events/count/check",
  publicRoute("event", "meta"),
  EventController.countCheck,
);
router.get(
  "/events/:id/count",
  authorize("event", "seatCount"),
  EventController.getBookedSeatsCount,
);
router.get(
  "/events/:id/bookings",
  authorize("event", "bookings"),
  BookingController.getEventBookings,
);
router.get(
  "/events/:id/tickets",
  authorize("event", "tickets"),
  BookingController.getEventTickets,
);

// BOOKINGS
// ========

router.get(
  "/bookings",
  publicRoute("booking", "list", { also: ["readCustomerUploads"] }),
  BookingController.getBookings,
);
// The manual booking; as multipart it carries files the staff hands in
// for its upload fields, accepted with the booking.
router.post(
  "/bookings",
  authorize("booking", "create"),
  acceptCheckoutFiles(),
  BookingController.createBooking,
);
router.put(
  "/bookings",
  authorize("booking", "update", { also: ["delete"] }),
  BookingController.updateBooking,
);
// The warning before the manual booking or a changed mail of a booking
// goes to an address on the blacklist.
router.post(
  "/bookings/blacklist-match",
  authorize("booking", "create"),
  BlacklistController.match,
);
router.post(
  "/bookings/blacklist-match/mail",
  authorize("booking", "update"),
  BlacklistController.match,
);
router.get(
  "/bookings/assigned",
  authorize("booking", "readMine"),
  BookingController.getAssignedBookings,
);
router.get(
  "/bookings/:id",
  authorize("booking", "read", { also: ["readCustomerUploads"] }),
  BookingController.getBooking,
);
router.delete(
  "/bookings/:id",
  authorize("booking", "delete"),
  BookingController.removeBooking,
);
router.get(
  "/bookings/:ids/status",
  publicRoute("booking", "lookup"),
  BookingController.getBookingStatus,
);
router.get(
  "/bookings/:id/status/public",
  publicRoute("booking", "lookup"),
  BookingController.getPublicBookingStatus,
);
router.get(
  "/bookings/:id/commit",
  authorize("booking", "commit"),
  BookingController.commitBooking,
);
router.post(
  "/bookings/:id/pay",
  authorize("booking", "pay"),
  BookingController.payBooking,
);
router.post(
  "/bookings/:id/reinstate",
  authorize("booking", "update"),
  BookingController.reinstateBooking,
);
router.post(
  "/bookings/:id/accept-withdrawal",
  authorize("booking", "acceptWithdrawal"),
  BookingController.acceptWithdrawal,
);
// The withdrawal request of the storefront's form:
// public, let in by the token of the booking mail or for the booking's owner
// (the controller decides, 404 otherwise). The rejection is the
// administration's, with the right of the acceptance.
router.get(
  "/bookings/:id/withdrawal-request",
  publicRoute(),
  WithdrawalRequestController.getWithdrawalRequest,
);
router.post(
  "/bookings/:id/withdrawal-request",
  publicRoute(),
  WithdrawalRequestController.requestWithdrawal,
);
router.post(
  "/bookings/:id/reject-withdrawal",
  authorize("booking", "acceptWithdrawal"),
  WithdrawalRequestController.rejectWithdrawal,
);
router.put(
  "/bookings/:id/refund-state",
  authorize("booking", "update"),
  BookingController.setRefundState,
);
router.put(
  "/bookings/:id/payment-state",
  authorize("booking", "update"),
  BookingController.setPaymentState,
);
router.get(
  "/bookings/:id/cancellation-refund-preview",
  authorize("booking", "cancel"),
  BookingController.getCancellationRefundPreview,
);
router.post(
  "/bookings/:id/reject",
  authorize("booking", "reject"),
  BookingController.rejectBooking,
);
router.post(
  "/bookings/:id/cancel",
  authorize("booking", "cancel"),
  BookingController.cancelBooking,
);
// The cancellation page behind the signed link of the booking mails: the
// handlers check its token.
router.get(
  "/bookings/:id/request-reject",
  tokenAuthorized(),
  BookingController.getCancellationRequestForm,
);
router.post(
  "/bookings/:id/request-reject",
  tokenAuthorized(),
  BookingController.requestRejectBooking,
);
// A new link for whoever has none that holds. Public, and the same answer for
// every booking number.
router.post(
  "/bookings/:id/cancellation-link",
  publicRoute(),
  BookingController.requestCancellationLink,
);
router.get(
  "/bookings/:id/hooks/:hookId/cancellation-refund-preview",
  tokenAuthorized(),
  BookingController.getHookCancellationRefundPreview,
);
router.get(
  "/bookings/:id/hooks/:hookId/release",
  tokenAuthorized(),
  BookingController.releaseBookingHook,
);
router.post(
  "/bookings/:id/receipt",
  authorize("booking", "reprint"),
  BookingController.createReceipt,
);
router.get(
  "/bookings/:id/receipt/:receiptId",
  authorize("booking", "document"),
  BookingController.getReceipt,
);
router.get(
  "/bookings/:id/invoice/:invoiceId",
  authorize("booking", "document"),
  BookingController.getInvoice,
);
router.post(
  "/bookings/:id/invoice",
  authorize("booking", "invoice"),
  BookingController.createInvoice,
);
router.post(
  "/bookings/:id/invoice-notice/dismiss",
  authorize("booking", "invoice"),
  BookingController.dismissInvoiceNotice,
);
router.post(
  "/bookings/:id/payment-link/send",
  authorize("booking", "invoice"),
  BookingController.sendPaymentLink,
);
router.post(
  "/bookings/:id/payment-link-notice/dismiss",
  authorize("booking", "invoice"),
  BookingController.dismissPaymentLinkNotice,
);
router.post(
  "/bookings/:id/cancellation-receipt",
  authorize("booking", "reprint"),
  BookingController.createCancellationReceipt,
);
router.get(
  "/bookings/:id/cancellation-receipt/:cancellationReceiptId",
  authorize("booking", "document"),
  BookingController.getCancellationReceipt,
);
router.get(
  "/bookings/:id/withdrawal-receipt/:withdrawalReceiptId",
  authorize("booking", "document"),
  BookingController.getWithdrawalReceipt,
);

// USERS
// =====
router.get(
  "/users",
  authorize("tenantUser", "read"),
  TenantController.getUsers,
);

// GROUP BOOKINGS
// ==============
router.get(
  "/group-bookings",
  authorize("groupBooking", "read"),
  GroupBookingController.getGroupBookings,
);
router.get(
  "/group-bookings/:id",
  authorize("groupBooking", "read", {
    also: ["booking.readCustomerUploads"],
  }),
  GroupBookingController.getGroupBooking,
);
router.put(
  "/group-bookings/:id",
  authorize("groupBooking", "update"),
  GroupBookingController.updateGroupBooking,
);
router.post(
  "/group-bookings/:id/commit",
  authorize("groupBooking", "commit", {
    also: ["booking.readCustomerUploads"],
  }),
  GroupBookingController.commitGroupBooking,
);
router.post(
  "/group-bookings/:id/pay",
  authorize("groupBooking", "pay"),
  GroupBookingController.payGroupBooking,
);
// The preview belongs to the administration's cancellation of the group.
router.get(
  "/group-bookings/:id/cancellation-refund-preview",
  authorize("groupBooking", "refundPreview"),
  GroupBookingController.getCancellationRefundPreview,
);
router.post(
  "/group-bookings/:id/reject",
  authorize("groupBooking", "reject", {
    also: ["booking.readCustomerUploads"],
  }),
  GroupBookingController.rejectGroupBooking,
);
// Accepting and rejecting the withdrawal of a series take the level of
// its cancellation, in an entry of their own as at a single booking: the
// assigned user of a bookable decides requests and no withdrawal.
router.post(
  "/group-bookings/:id/accept-withdrawal",
  authorize("groupBooking", "acceptWithdrawal"),
  WithdrawalRequestController.acceptGroupWithdrawal,
);
router.post(
  "/group-bookings/:id/reject-withdrawal",
  authorize("groupBooking", "acceptWithdrawal"),
  WithdrawalRequestController.rejectGroupWithdrawal,
);
// The reinstatement takes the level of the cancellation it undoes, in an
// entry of its own: the assigned user of a bookable decides requests and
// reinstates nothing.
router.post(
  "/group-bookings/:id/reinstate",
  authorize("groupBooking", "reinstate"),
  GroupBookingController.reinstateGroupBooking,
);
router.get(
  "/group-bookings/booking/:bookingId",
  authorize("groupBooking", "read", {
    also: ["booking.readCustomerUploads"],
  }),
  GroupBookingController.getGroupBookingByBookingId,
);
router.delete(
  "/group-bookings/:id",
  authorize("groupBooking", "delete"),
  GroupBookingController.removeGroupBooking,
);
router.post(
  "/group-bookings/:id/receipt",
  authorize("groupBooking", "document"),
  GroupBookingController.createGroupBookingReceipt,
);
router.post(
  "/group-bookings/:id/invoice",
  authorize("groupBooking", "invoice"),
  GroupBookingController.createGroupBookingInvoice,
);
router.post(
  "/group-bookings/:id/invoice-notice/dismiss",
  authorize("groupBooking", "invoice"),
  GroupBookingController.dismissGroupBookingInvoiceNotice,
);
router.post(
  "/group-bookings/:id/payment-link/send",
  authorize("groupBooking", "invoice"),
  GroupBookingController.sendGroupBookingPaymentLink,
);
router.post(
  "/group-bookings/:id/payment-link-notice/dismiss",
  authorize("groupBooking", "invoice"),
  GroupBookingController.dismissGroupBookingPaymentLinkNotice,
);
router.post(
  "/group-bookings/:id/cancellation-receipt",
  authorize("groupBooking", "document"),
  GroupBookingController.createGroupBookingCancellationReceipt,
);

// CHECKOUT
// ========
// JSON, or multipart with the customer uploads of the checkout.
router.post(
  "/checkout",
  publicRoute(),
  acceptCheckoutFiles(),
  CheckoutController.checkout,
);
// JSON, or multipart with the customer uploads of the group.
router.post(
  "/checkout/group",
  publicRoute(),
  acceptCheckoutFiles({ group: true }),
  CheckoutController.groupCheckout,
);
router.post(
  "/checkout/validateItem",
  publicRoute(),
  CheckoutController.validateItem,
);
router.get(
  "/checkout/permissions/:id",
  publicRoute(),
  CheckoutController.checkoutPermissions,
);

// PAYMENTS
// ========

// Public
router.post("/payments", publicRoute(), PaymentController.createPayment);
// The provider's webhooks and return pages authorize over the payment's
// own reference; the handler checks it as today.
router.get(
  "/payments/notify",
  tokenAuthorized(),
  PaymentController.paymentNotificationGET,
);
router.post(
  "/payments/notify",
  tokenAuthorized(),
  PaymentController.paymentNotificationPOST,
);
router.post(
  "/payments/response",
  tokenAuthorized(),
  PaymentController.paymentResponse,
);
router.get(
  "/payments/response",
  tokenAuthorized(),
  PaymentController.paymentResponse,
);
router.get(
  "/payments/providers/:provider/test",
  authorize("tenant", "paymentTest"),
  PaymentController.testConnection,
);

// CALENDAR
// ========
router.get(
  "/calendar/occupancy",
  publicRoute("calendar", "all"),
  CalendarController.getOccupancies,
);

// COUPONS
// =======
router.get(
  "/coupons",
  authorize("coupon", "read"),
  CouponController.getCoupons,
);
router.get(
  "/coupons/:id",
  publicRoute("coupon", "lookup"),
  CouponController.getCoupon,
);
router.post(
  "/coupons",
  authorize("coupon", "create"),
  CouponController.createCoupon,
);
router.put(
  "/coupons",
  authorize("coupon", "update"),
  CouponController.updateCoupon,
);
router.delete(
  "/coupons/:id",
  authorize("coupon", "delete"),
  CouponController.deleteCoupon,
);

// LEGACY FILES
// ============
// The tenant listing and upload are gone with the media library — the admin UI
// picks and uploads media (§4.10). `GET /files/get` stays for good as the
// resolver of stored legacy addresses; the medium's visibility is the media
// rights' to decide, from the questions the marker names.
router.get(
  "/files/get",
  publicRoute("media", "file", {
    also: ["bookingDocument", "customerUpload", "intern"],
  }),
  FileController.getTenantFile,
);

// WORKFLOW
// ========
// Protected
router.get(
  "/workflow/",
  authorize("workflow", "read"),
  WorkflowController.getWorkflow,
);
router.post(
  "/workflow/",
  authorize("workflow", "manage"),
  WorkflowController.createWorkflow,
);
router.put(
  "/workflow/",
  authorize("workflow", "manage"),
  WorkflowController.updateWorkflow,
);
router.get(
  "/workflow/states",
  authorize("workflow", "read"),
  WorkflowController.getWorkflowStates,
);
router.put(
  "/workflow/task",
  authorize("workflow", "task"),
  WorkflowController.updateTask,
);
router.put(
  "/workflow/archive",
  authorize("workflow", "task"),
  WorkflowController.archiveTask,
);
router.get(
  "/workflow/backlog",
  authorize("workflow", "read"),
  WorkflowController.getBacklog,
);

// ROLES
// =====

// Protected
router.get("/roles", authorize("role", "list"), RoleController.getRoles);
router.get(
  "/roles/tenant",
  authorize("role", "readMine"),
  RoleController.getUserRolesByTenant,
);
router.post("/roles", authorize("role", "create"), RoleController.createRole);
router.put("/roles", authorize("role", "update"), RoleController.updateRole);
router.get("/roles/:id", authorize("role", "read"), RoleController.getRole);
router.delete(
  "/roles/:id",
  authorize("role", "delete"),
  RoleController.removeRole,
);

// INVITATIONS
router.get(
  "/invitations",
  authorize("invitation", "manage"),
  InvitationController.getInvitationsByTenantID,
);
router.post(
  "/invitations",
  authorize("invitation", "manage"),
  InvitationController.createInvitation,
);
router.delete(
  "/invitations/:token",
  authorize("invitation", "manage"),
  InvitationController.deleteInvitation,
);
router.get(
  "/invitations/:token/verify",
  authorize("invitation", "respond"),
  InvitationController.verifyInvitationToken,
);
router.post(
  "/invitations/:token/accept",
  authorize("invitation", "respond"),
  InvitationController.acceptInvitationToken,
);
router.post(
  "/invitations/:token/reject",
  authorize("invitation", "respond"),
  InvitationController.rejectInvitationToken,
);
router.post(
  "/invitations/resend",
  authorize("invitation", "manage"),
  InvitationController.resendInvitation,
);

// CHALLENGES
router.get(
  "/challenges",
  authorize("tenant", "challenge"),
  TenantController.getChallenges,
);
router.post(
  "/challenges",
  authorize("tenant", "challenge"),
  TenantController.createChallenge,
);
router.put(
  "/challenges",
  authorize("tenant", "challenge"),
  TenantController.updateChallenge,
);
router.delete(
  "/challenges/:id",
  authorize("tenant", "challenge"),
  TenantController.deleteChallenge,
);

router.post(
  "/invitations/approve",
  authorize("invitation", "manage"),
  InvitationController.approveManualChallenge,
);
router.post(
  "/invitations/reject",
  authorize("invitation", "manage"),
  InvitationController.rejectManualChallenge,
);
router.delete(
  "/invitations/user/:userId",
  authorize("invitation", "manage"),
  InvitationController.deleteUserInvitation,
);

router.use("/catalog", require("./routes/catalog.routes"));
router.use("/access", require("./routes/access.routes"));
router.use("/access-apps", require("./routes/access-app.routes"));
router.use("/accesspoints", require("./routes/access-point.routes"));
router.use("/ical", require("./routes/ical.routes"));

module.exports = router;

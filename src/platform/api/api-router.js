const express = require("express");
const { TenantController } = require("./controllers/tenant-controller");
const UserController = require("./controllers/user-controller");
const RoleController = require("./controllers/role-controller");
const HolidayController = require("./controllers/holiday-controller");
const InvitationController = require("./controllers/invitation-controller");
const MembershipController = require("./controllers/membership-controller");
const RuleController = require("./controllers/rule-controller");
const FileController = require("./controllers/file-controller");
const MailTemplateController = require("./controllers/mail-template-controller");
const BookableController = require("./controllers/bookable-controller");
const { BookingController } = require("./controllers/booking-controller");
const AccessController = require("./controllers/access-controller");
const InstanceController = require("./controllers/instance-controller");
const BlacklistController = require("./controllers/blacklist-controller");
const SupervisionController = require("./controllers/supervision-controller");
const ReportController = require("./controllers/report-controller");
const {
  authorize,
  publicRoute,
} = require("../../commons/services/authorization");

const router = express.Router({ mergeParams: true });

// The instance level (glossary "Berechtigung"): every route carries its marker.
// A route about one tenant names it `:tenant`, as the tenant router does,
// so the principal is loaded in that tenant; `PUT /tenants` names it in the
// body.

// ACCESS WEBHOOKS
// ===============

router.use("/webhooks/access", require("./routes/access-webhook.routes"));

// INSTANCES
// =========

router.get(
  "/instances/public",
  publicRoute("instance", "readPublic"),
  InstanceController.getPublicInstance,
);
router.get(
  "/instances",
  authorize("instance", "read"),
  InstanceController.getInstance,
);
router.put(
  "/instances",
  authorize("instance", "update", { also: ["instanceMedia.read"] }),
  InstanceController.storeInstance,
);
router.get(
  "/instances/supervision/history",
  authorize("instance", "supervisionHistory"),
  SupervisionController.getInstanceHistory,
);
router.get(
  "/instances/review-queue",
  authorize("instance", "reviewQueue"),
  SupervisionController.getReviewQueue,
);
router.get(
  "/instances/tenant-approval-queue",
  authorize("instance", "tenantApprovalQueue"),
  SupervisionController.getTenantApprovalQueue,
);
// The supervision notification outbox (glossary "Aufsichtsmitteilung"):
// what did not go out, and sending it again without deciding again.
router.get(
  "/instances/supervision/notifications",
  authorize("instance", "supervisionNotifications"),
  SupervisionController.listNotifications,
);
router.post(
  "/instances/supervision/notifications/:id/retry",
  authorize("instance", "supervisionNotificationRetry"),
  SupervisionController.retryNotification,
);
// The blacklist of the instance (glossary „Blacklist“).
router.get(
  "/instances/blacklist",
  authorize("blacklist", "read"),
  BlacklistController.getEntries,
);
router.get(
  "/instances/blacklist/preview",
  authorize("blacklist", "read"),
  BlacklistController.getPreview,
);
router.post(
  "/instances/blacklist",
  authorize("blacklist", "write"),
  BlacklistController.createEntry,
);
router.put(
  "/instances/blacklist/:id",
  authorize("blacklist", "write"),
  BlacklistController.updateEntry,
);
router.delete(
  "/instances/blacklist/:id",
  authorize("blacklist", "write"),
  BlacklistController.removeEntry,
);
// The reports to the instance (glossary „Meldung“):
// read, and settle every open one about a user.
router.get(
  "/instances/reports",
  authorize("report", "read"),
  ReportController.getReports,
);
router.post(
  "/instances/reports/resolve",
  authorize("report", "resolve"),
  ReportController.resolveReports,
);

// RULES
// =====

router.get(
  "/rules/meta",
  authorize("rule", "read"),
  RuleController.getMetadata,
);
router.get(
  "/rules/executions",
  authorize("rule", "read"),
  RuleController.getExecutionLogs,
);
router.get("/rules", authorize("rule", "read"), RuleController.getRules);
router.post("/rules", authorize("rule", "write"), RuleController.createRule);
router.get("/rules/:id", authorize("rule", "read"), RuleController.getRule);
router.put("/rules/:id", authorize("rule", "write"), RuleController.updateRule);
router.put(
  "/rules/:id/enabled",
  authorize("rule", "write"),
  RuleController.setRuleEnabled,
);
router.delete(
  "/rules/:id",
  authorize("rule", "write"),
  RuleController.deleteRule,
);
router.post("/rules/:id/run", authorize("rule", "run"), RuleController.runRule);
router.post(
  "/rules/:id/dry-run",
  authorize("rule", "run"),
  RuleController.dryRunRule,
);
router.get(
  "/rules/:id/executions",
  authorize("rule", "read"),
  RuleController.getRuleExecutionLogs,
);

// TENANTS
// =======

router.get(
  "/tenants/public",
  publicRoute("tenant", "listPublic"),
  TenantController.getPublicTenants,
);
router.get(
  "/tenants/count/check",
  authorize("tenant", "countCheck"),
  TenantController.countCheck,
);
router.get(
  "/tenants",
  authorize("tenant", "list"),
  TenantController.getTenants,
);
router.post(
  "/tenants",
  authorize("tenant", "create", { also: ["media.read"] }),
  TenantController.createTenant,
);
// The obsolete store: the tenant is the body's; an unknown id creates,
// which the marker names as its second question (ADR 0001).
router.put(
  "/tenants",
  authorize("tenant", "update", {
    tenantOf: (req) => req.body?.id,
    also: ["create", "media.read"],
  }),
  TenantController.storeTenant,
);
router.get(
  "/tenants/:tenant",
  authorize("tenant", "read"),
  TenantController.getTenant,
);
router.delete(
  "/tenants/:tenant",
  authorize("tenant", "delete"),
  TenantController.removeTenant,
);
// The supervision (glossary "Mandanten-Aufsicht"): the level is the
// instance owner's, the history the tenant owner's too.
router.put(
  "/tenants/:tenant/supervision",
  authorize("tenant", "supervise"),
  SupervisionController.changeTenantLevel,
);
router.get(
  "/tenants/:tenant/supervision/history",
  authorize("tenant", "supervisionHistory"),
  SupervisionController.getTenantHistory,
);
router.get(
  "/tenants/:tenant/readiness",
  authorize("tenant", "readiness"),
  TenantController.getReadiness,
);
router.get(
  "/tenants/:tenant/payment-apps",
  publicRoute("tenant", "paymentApps"),
  TenantController.getActivePaymentApps,
);
router.get(
  "/tenants/:tenant/domain-event-types",
  authorize("tenant", "domainEventTypes"),
  TenantController.getDomainEventTypes,
);
router.get(
  "/tenants/:tenant/mail/templates/default",
  authorize("tenant", "mailTemplates"),
  MailTemplateController.getDefaultTemplates,
);
router.post(
  "/tenants/:tenant/pdf-preview",
  authorize("tenant", "pdfPreview"),
  TenantController.previewPdfTemplate,
);

router.get(
  "/tenants/:tenant/users",
  authorize("tenantUser", "read"),
  TenantController.getUsers,
);
// The warning before adding or inviting an address on the blacklist.
router.post(
  "/tenants/:tenant/users/blacklist-match",
  authorize("tenantUser", "manage"),
  BlacklistController.match,
);
// Reporting a member or a booker to the instance (glossary „Meldung“);
// a tenant owner only by a tenant owner, which
// the marker decides too.
router.post(
  "/tenants/:tenant/reports",
  authorize("tenantUser", "report", { also: ["owner"] }),
  ReportController.createReport,
);
// The tenant's own reports, to read, add to and withdraw.
router.get(
  "/tenants/:tenant/reports",
  authorize("tenantUser", "report"),
  ReportController.getTenantReports,
);
router.post(
  "/tenants/:tenant/reports/:id/additions",
  authorize("tenantUser", "report", { also: ["owner"] }),
  ReportController.addReason,
);
router.post(
  "/tenants/:tenant/reports/:id/withdraw",
  authorize("tenantUser", "report", { also: ["owner"] }),
  ReportController.withdrawReport,
);
router.post(
  "/tenants/:tenant/add-user",
  authorize("tenantUser", "manage"),
  TenantController.addUser,
);
// Removing an owner is the owners' alone: the marker decides that too.
router.post(
  "/tenants/:tenant/remove-user",
  authorize("tenantUser", "manage", { also: ["owner"] }),
  TenantController.removeUser,
);
router.post(
  "/tenants/:tenant/edit-user-roles",
  authorize("tenantUser", "manage"),
  TenantController.editUserRole,
);
router.post(
  "/tenants/:tenant/remove-user-role",
  authorize("tenantUser", "manage"),
  TenantController.removeUserRole,
);
router.post(
  "/tenants/:tenant/update-user-status",
  authorize("tenantUser", "manage"),
  TenantController.updateUserStatus,
);
router.post(
  "/tenants/:tenant/update-user-booking-notification-recipients",
  authorize("tenantUser", "manage"),
  TenantController.updateUserBookingNotificationRecipients,
);
router.post(
  "/tenants/:tenant/add-owner",
  authorize("tenantUser", "owner"),
  TenantController.addOwner,
);
router.post(
  "/tenants/:tenant/remove-owner",
  authorize("tenantUser", "owner"),
  TenantController.removeOwner,
);

// USERS
// =====

router.get("/users", authorize("user", "read"), UserController.getUsers);
router.get("/users/ids", authorize("user", "read"), UserController.getUserIds);
router.get("/users/:id", authorize("user", "read"), UserController.getUser);
// The warning before creating a user or changing a user id to an address
// on the blacklist; both ways are the instance
// owner's, as `user.create` is.
router.post(
  "/users/blacklist-match",
  authorize("user", "create"),
  BlacklistController.match,
);
router.post(
  "/users/:id/change-id",
  authorize("user", "changeId"),
  UserController.changeUserId,
);
// The obsolete store: an unknown id creates, which the marker decides too.
router.put(
  "/users",
  authorize("user", "update", { also: ["create"] }),
  UserController.storeUser,
);
router.get(
  "/users/:id/suspension-preview",
  authorize("user", "suspend"),
  UserController.getSuspensionPreview,
);
router.post(
  "/users/:id/suspension",
  authorize("user", "suspend"),
  UserController.suspendUser,
);
router.delete(
  "/users/:id/suspension",
  authorize("user", "suspend"),
  UserController.unsuspendUser,
);
router.put("/user", authorize("user", "updateSelf"), UserController.updateMe);
router.delete(
  "/users/:id",
  authorize("user", "delete"),
  UserController.removeUser,
);

// ROLES, HOLIDAYS
// ===============

router.get("/roles", authorize("role", "list"), RoleController.getRoles);

router.get(
  "/holidays",
  publicRoute("holidays", "all"),
  HolidayController.getHolidays,
);

// INVITATIONS
// ===========

router.get(
  "/invitations/my",
  authorize("invitation", "readMine"),
  InvitationController.getMyInvitations,
);

// MEMBERSHIPS
// ===========

router.get(
  "/memberships",
  authorize("membership", "read"),
  MembershipController.getMemberships,
);
router.get(
  "/memberships/my/pending",
  authorize("membership", "readMine"),
  MembershipController.getMyPendingMemberships,
);
router.get(
  "/memberships/my",
  authorize("membership", "readMine"),
  MembershipController.getMyMemberships,
);

// CATALOG
// =======

// On the async router (`routes/instance-catalog.routes.js`), mounted at the
// root so the paths stay `/catalog...` and every error reaches the central
// error handler. The order in the instance router is unchanged.
router.use(require("./routes/instance-catalog.routes"));

// FILES
// =====

// The tenant-less listing and upload are gone with the instance media library
// (§4.9) — `/api/v2/instance/media` replaces them. `GET /files/get` stays as
// the resolver of legacy paths (§4.10): a public medium for anyone, an intern
// one for a signed-in user - the medium's visibility decides in the media
// rights, from the questions the marker names.
router.get(
  "/files/get",
  publicRoute("instanceMedia", "file", { also: ["intern"] }),
  FileController.getFile,
);

// BOOKABLES
// =========

// A direct link that names no tenant: which of the tenants it asks for
// deliver the bookable. The tenants stand in the query, so the handler asks
// the tenant route's question per tenant (`anyReachIn`).
router.get(
  "/bookables/public/:id/tenants",
  publicRoute("bookable", "readPublic"),
  BookableController.getTenantsOfPublicBookable,
);

// BOOKINGS
// ========

router.get(
  "/bookings/assigned",
  authorize("booking", "readMine"),
  BookingController.getAssignedBookings,
);

// ACCESS (tenant-independent: a user may have bookings across tenants)
// ===================================================================

router.get(
  "/access/bookings",
  authorize("accessBookings", "read"),
  AccessController.getAccessBookings,
);
router.get(
  "/access/access-points/:accessPointId/bookings",
  authorize("accessBookings", "read"),
  AccessController.getAccessPointBookings,
);

router.use("/instances", require("./routes/instance.routes"));

module.exports = router;

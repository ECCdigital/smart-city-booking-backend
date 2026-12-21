/**
 * The harness of the booking lifecycle characterization tests: the real
 * routers of the API on a bare express app, driven with `supertest`, with
 * the world below the services stubbed at the data managers and every
 * effect at the seam recorded as one row.
 *
 * What runs for real: the routers (with the JWT middleware, its token
 * verification stubbed), the controllers, `BookingService`, the checkout
 * (`BundleCheckoutService`, `ItemCheckoutService`), the entities, the
 * refund calculation and the base `PaymentService` webhook path.
 *
 * What is a fake: the booking and group booking stores (in memory, with
 * the `$set` semantics of `updateOne`, so a restore leaves behind what the
 * old document did not carry, and the `$push` of an attachment), and the
 * effect seams - access, the document renderers and number draw, the mail
 * transport, workflow, payment provider - which record a row and, when
 * told to, fail. The issuance itself (`document-issuance.js`: number,
 * revision, storage, push) runs for real; the numbers are the harness'
 * (`RE-1`, `RG-2`, `ST-1`, ...), not the tenant's. The mail module runs
 * for real too - `compose` loads, resolves the recipients and renders over
 * the stubbed managers - and the transport (`MailerService.send`) records
 * the finished mail: its type, its recipient and the names of its
 * attachments.
 *
 * The rows are the effect table of a transition (spec part 1, 4.3):
 *
 *   store.save B1 payment_due [receipt]     a store write, state and documents
 *   store.attach B1 receipt                 a document pushed to a booking
 *   access.provision B1                     an access seam call
 *   documents.receipt B1                    a document rendered
 *   mail.BOOKING_CONFIRMATION erika@example.test [RE-1.pdf,buchung-B1.ics]
 *                                           a mail sent, with its attachments
 *   workflow.onPay B1                       a workflow event
 *   payment.paymentRequest B1               the payment provider asked; it
 *                                           answers a link, which the next
 *                                           row mails to the customer
 *
 * Booking ids are random; the table names bookings B1, B2, ... in the
 * order their first write happened.
 */

const express = require("express");
const fs = require("fs");
const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const { Double } = require("mongodb");
const sinon = require("sinon");
const request = require("supertest");

process.env.CRYPTO_SECRET =
  process.env.CRYPTO_SECRET || "0123456789abcdef0123456789abcdef";
process.env.JWT_SECRET = process.env.JWT_SECRET || "characterization-secret";

/** The key the harness signs its tokens with and verifies them by. */
const TOKEN_KEY = "harness-key";

const { errorHandler } = require("../../src/middleware/error-handler");
const JwtHelper = require("../../src/commons/utilities/jwt-helper");
const BookingManager = require("../../src/commons/data-managers/booking-manager");
const GroupBookingManager = require("../../src/commons/data-managers/group-booking-manager");
const {
  BookableManager,
} = require("../../src/commons/data-managers/bookable-manager");
const TenantManager = require("../../src/commons/data-managers/tenant-manager");
const UserManager = require("../../src/commons/data-managers/user-manager");
const EventManager = require("../../src/commons/data-managers/event-manager");
const MembershipManager = require("../../src/commons/data-managers/membership-manager");
const AccessPointManager = require("../../src/commons/data-managers/access-point-manager");
const MediaManager = require("../../src/commons/data-managers/media-manager");
const WorkflowManager = require("../../src/commons/data-managers/workflow-manager");
const OpeningHoursManager = require("../../src/commons/utilities/opening-hours-manager");
const PaymentUtils = require("../../src/commons/utilities/payment-utils");
const InstanceManager = require("../../src/commons/data-managers/instance-manager");
const {
  normalizeInstanceCustomerUploads,
} = require("../../src/commons/services/customer-upload/customer-upload-rules");
const InstanceModel = require("../../src/commons/data-managers/models/instanceModel");
const { RoleManager } = require("../../src/commons/data-managers/role-manager");
const CouponService = require("../../src/commons/services/coupon-service");
const WorkflowService = require("../../src/commons/services/workflow/workflow-service");
const MailerService = require("../../src/commons/mail-service/mail-service");
const AccessService = require("../../src/commons/services/access/access-service");
const AccessLogService = require("../../src/commons/services/access/access-log-service");
const ReceiptService = require("../../src/commons/services/payment/receipt-service");
const CancellationService = require("../../src/commons/services/payment/cancellation-service");
const WithdrawalService = require("../../src/commons/services/payment/withdrawal-service");
const InvoiceService = require("../../src/commons/services/payment/invoice-service");
const MediaService = require("../../src/commons/services/media/media-service");
const IdGenerator = require("../../src/commons/utilities/id-generator");
const PaymentService = require("../../src/commons/services/payment/providers/payment-service");
const { Bookable } = require("../../src/commons/entities/bookable/bookable");
const BookableModel = require("../../src/commons/data-managers/models/bookableModel");
const { Role } = require("../../src/commons/entities/role/role");
const Instance = require("../../src/commons/entities/instance/instance");
const ApplicationFactory = require("../../src/commons/entities/application/applicationFactory");
const Tenant = require("../../src/commons/entities/tenant/tenant");
const {
  ROLE_GROUPS,
  ROLE_LEVELS,
} = require("../../src/commons/services/authorization/table");
const { Booking } = require("../../src/commons/entities/booking/booking");
const {
  ownCondition,
} = require("../../src/commons/services/authorization/reach");
const {
  GroupBooking,
} = require("../../src/commons/entities/groupBooking/groupBooking");
const {
  signCancellationToken,
} = require("../../src/commons/services/booking/cancellation-link");

const {
  reached,
} = require("../../src/commons/services/supervision/public-projection");
const {
  carriesHook,
  hooksAfter,
  endRequest,
  settleCancellation,
  cancellationTakenBack,
  snapshotOf,
  restored,
} = require("./hook-write");
const { installBlacklistCollection } = require("./blacklist-collection");
const { installReportCollection } = require("./report-collection");
const {
  isTenantPubliclyVisible,
} = require("../../src/commons/services/supervision/offer-gate");

/**
 * The offers as a manager answers them under a reach (ADR 0003): under
 * `public` through the real projection - the stubs of the catalogue know
 * no rule of their own - and whole otherwise.
 */
async function projected(offers, tenantId, scope, project) {
  return scope?.reach === "public" ? project(tenantId, offers) : offers;
}

const TENANT = "tenant-1";
const TENANT_MAIL = "stadt@example.test";
/**
 * The principals (glossary "Prinzipal") of the tenant, one per level:
 * the instance owner, who also holds the all-role in the tenant; the
 * tenant owner without a role; the holder of every level of every role
 * group; the holder of the `own` levels alone (`readOwn`, `updateOwn`,
 * `deleteOwn` of every group), who reaches nothing but the own records;
 * and the customer, signed in without any role.
 */
const ADMIN = "admin@example.test";
const OWNER = "owner@example.test";
const ROLE_HOLDER = "rolle@example.test";
const READ_OWN_HOLDER = "leser@example.test";
const CUSTOMER = "erika@example.test";
/** The one role of the tenant: every level of every group. */
const ROLE_ALL = "role-all";
/** The role of the `own` levels alone. */
const ROLE_READ_OWN = "role-read-own";
/**
 * The second tenant, for the questions across tenant borders: its owner
 * is a member there and nowhere else, and nobody of the first tenant is a
 * member here.
 */
const TENANT_B = "tenant-2";
const TENANT_B_MAIL = "verein@example.test";
const OWNER_B = "inhaber@example.test";
const ORGANIZER = "orga@example.test";
/** The one supervisor named at the customer's membership. */
const SUPERVISOR = "chef@example.test";
const CUSTOMER_DB_ID = "64f1";

/** The tenant's shell template: the platform's default. */
const GENERIC_MAIL_TEMPLATE = fs.readFileSync(
  path.join(
    __dirname,
    "../../src/commons/mail-service/templates/default-generic-mail-template.temp.html",
  ),
  "utf8",
);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// A weekday slot well in the future: what a customer books today.
const TIME_BEGIN = Date.UTC(2027, 5, 21, 10, 0, 0);
const TIME_END = Date.UTC(2027, 5, 21, 12, 0, 0);

const ROUTER = require.resolve(
  "../../src/platform/api/api-router-tenant-related",
);
const ROUTER_V2 = require.resolve("../../src/platform/api/v2/routes");
const ROUTER_AUTH = require.resolve(
  "../../src/platform/authentication/authentication-router",
);
const ROUTER_API = require.resolve("../../src/platform/api/api-router");
const ROUTER_HTML = require.resolve(
  "../../src/platform/html-engine/html-router-tenant-related",
);
const ROUTER_JSON = require.resolve(
  "../../src/platform/json-engine/json-router-tenant-related",
);
const ROUTER_CSV =
  "../../src/platform/exporters/exporters-router-tenant-related";

/** Every router of the platform with its mount, in the order of `server.js`. */
const MOUNTS = Object.freeze([
  ["/auth", ROUTER_AUTH],
  ["/api", ROUTER_API],
  ["/api/v2", ROUTER_V2],
  ["/api/:tenant", ROUTER],
  ["/html/:tenant", ROUTER_HTML],
  ["/json/:tenant", ROUTER_JSON],
  ["/csv/:tenant", ROUTER_CSV],
]);

/**
 * The state a booking is in, read off its three flags the way the spec's
 * table (part 1, 3.2) reads them. `paid_unconfirmed` is the combination
 * the spec abolishes; since ticket 2 the entity reads it as confirmed, so
 * it can no longer show in the table. A free booking carries `isPayed`
 * whatever its state, so the flag only counts where there is a price.
 */
function stateOf(booking) {
  if (booking.isRejected) {
    return booking.isCommitted ? "cancelled" : "rejected";
  }
  if (!booking.isCommitted) {
    return booking.isPayed && booking.priceEur > 0
      ? "paid_unconfirmed"
      : "requested";
  }
  if (booking.priceEur > 0 && !booking.isPayed) {
    return "payment_due";
  }
  return "confirmed";
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * The entity of a stored row as `getBookings` reads it, the moment of its
 * cancellation in the type of the real read: a `Double` object, which no
 * number is `===` to.
 */
function asRead(doc) {
  const booking = new Booking(clone(doc));
  const audit = booking.cancellationRefund;
  if (audit) audit.cancelledAt = new Double(audit.cancelledAt);
  return booking;
}

/**
 * A booking entity as `updateOne` stores it: the own fields of its hooks,
 * not their API form (`BookingHook#toJSON` masks the bank details).
 */
function toDocument(entity) {
  return clone({
    ...entity,
    hooks: (entity.hooks || []).map((hook) => ({ ...hook })),
  });
}

function bookable(overrides = {}) {
  return new Bookable({
    tenantId: TENANT,
    type: "room",
    isBookable: true,
    isScheduleRelated: true,
    autoCommitBooking: false,
    amount: 10,
    permittedUsers: [],
    permittedRoles: [],
    bookingDiscounts: { users: [], roles: [] },
    checkoutBookableIds: [],
    externalProviders: [],
    attachments: [],
    priceType: "per-item",
    priceValueAddedTax: 0,
    priceCategories: [{ priceEur: 40, interval: { start: null, end: null } }],
    cancellationPolicy: { userCancellable: true, contactHint: "" },
    groupBooking: { enabled: true, permittedRoles: [] },
    ...overrides,
  });
}

/** The bookables of the tenant, keyed by id. */
function defaultBookables() {
  return {
    // A room that has to be confirmed by the administration.
    room: bookable({ id: "room", title: "Raum" }),
    // A room confirmed at once, to be paid.
    "auto-room": bookable({
      id: "auto-room",
      title: "Raum (sofort)",
      autoCommitBooking: true,
    }),
    // A free room, confirmed at once.
    "free-room": bookable({
      id: "free-room",
      title: "Freier Raum",
      autoCommitBooking: true,
      priceCategories: [{ priceEur: 0, interval: { start: null, end: null } }],
    }),
    // A free room that has to be confirmed.
    "free-request-room": bookable({
      id: "free-request-room",
      title: "Freier Raum (Anfrage)",
      priceCategories: [{ priceEur: 0, interval: { start: null, end: null } }],
    }),
    // A ticket of an event with an organizer.
    ticket: bookable({
      id: "ticket",
      title: "Ticket",
      type: "ticket",
      eventId: "E1",
      isScheduleRelated: false,
    }),
    // A room confirmed at once, priced on weekdays and free at the weekend:
    // a group over both starts in two states.
    "weekend-free-room": bookable({
      id: "weekend-free-room",
      title: "Raum (Wochenende frei)",
      autoCommitBooking: true,
      priceCategories: [
        {
          priceEur: 40,
          interval: { start: null, end: null },
          weekdays: [1, 2, 3, 4, 5],
          holidays: [],
        },
        {
          priceEur: 0,
          interval: { start: null, end: null },
          weekdays: [6, 0],
          holidays: [],
        },
      ],
    }),
    // A room with a document the mail path attaches (`mailAttach`).
    "room-with-doc": bookable({
      id: "room-with-doc",
      title: "Raum mit Hausordnung",
      autoCommitBooking: true,
      attachments: [
        {
          id: "att-1",
          title: "Hausordnung",
          type: "file",
          reference: { source: "media", mediaId: "M1" },
          mailAttach: true,
        },
      ],
    }),
  };
}

function tenant(overrides = {}) {
  return {
    id: TENANT,
    name: "Stadt Musterhausen",
    mail: TENANT_MAIL,
    genericMailTemplate: GENERIC_MAIL_TEMPLATE,
    notifyOnNewBooking: true,
    notifySupervisorsOnBooking: true,
    cancellationRefundTiers: [],
    applications: [
      { type: "payment", id: "giroCockpit", active: true },
      { type: "payment", id: "invoice", active: true },
    ],
    ...overrides,
  };
}

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  // The same mounting order as `server.js`.
  for (const [mount, router] of MOUNTS) {
    app.use(mount, require(router));
  }
  app.use(errorHandler);
  return app;
}

/** The role holding every level of every group. */
function roleAll() {
  return new Role({
    id: ROLE_ALL,
    name: "Alles",
    tenantId: TENANT,
    adminInterfaces: [],
    ...Object.fromEntries(
      ROLE_GROUPS.map((group) => [
        group,
        Object.fromEntries(ROLE_LEVELS.map((level) => [level, true])),
      ]),
    ),
  });
}

/** The role holding the `own` levels of every group, and nothing else. */
function roleReadOwn() {
  return new Role({
    id: ROLE_READ_OWN,
    name: "Nur Eigenes",
    tenantId: TENANT,
    adminInterfaces: [],
    ...Object.fromEntries(
      ROLE_GROUPS.map((group) => [
        group,
        Object.fromEntries(
          ROLE_LEVELS.map((level) => [level, level.endsWith("Own")]),
        ),
      ]),
    ),
  });
}

/** The roles a user holds in a tenant. */
function rolesOf(userId, tenantId) {
  if (tenantId !== TENANT) return [];
  if (userId === ADMIN || userId === ROLE_HOLDER) return [ROLE_ALL];
  if (userId === READ_OWN_HOLDER) return [ROLE_READ_OWN];
  return [];
}

/**
 * The active membership of a user in a tenant: the owner is the tenant
 * owner, the admin and the role holder carry the all-role, the read-own
 * holder the own-role, the customer names one supervisor; nobody else's
 * does. In the second tenant its owner is the owner, and nobody holds a
 * role.
 */
function membershipOf(userId, tenantId = TENANT) {
  return {
    userId,
    tenantId,
    status: "active",
    source: "manually",
    owner:
      (tenantId === TENANT && userId === OWNER) ||
      (tenantId === TENANT_B && userId === OWNER_B),
    roles: rolesOf(userId, tenantId),
    bookingNotificationRecipients:
      tenantId === TENANT && userId === CUSTOMER
        ? [{ type: "email", value: SUPERVISOR, label: "" }]
        : [],
    invitations: [],
  };
}

/**
 * The memberships of a user: the owner of the second tenant is a member
 * there alone, everyone else a member of the first tenant alone.
 */
function membershipsOf(userId) {
  return userId === OWNER_B
    ? [membershipOf(userId, TENANT_B)]
    : [membershipOf(userId, TENANT)];
}

/**
 * The stored instance: the admin owns it, nobody else may open a tenant,
 * customer uploads are cleared for the tenants.
 */
function instanceRecord(overrides = {}) {
  return {
    id: "instance",
    ownerUserIds: [ADMIN],
    allowAllUsersToCreateTenant: false,
    customerUploads: { enabled: true },
    allowedUsersToCreateTenant: [],
    mailEnabled: true,
    applications: [],
    ...overrides,
  };
}

/**
 * The instance as `InstanceManager.getInstance` hands it out, a fresh one
 * per read: its applications are entities, as the model's decryption
 * makes them.
 */
function instanceOf(record) {
  return new Instance({
    ...clone(record),
    applications: record.applications.map((app) =>
      ApplicationFactory.create(clone(app)),
    ),
  });
}

/**
 * Installs every stub, starts the app on the IPv4 loopback and returns the
 * handles the tests use. Call from `beforeEach` (or `before`, for a suite
 * that reads only); `sinon.restore()` and `close()` in the matching
 * `afterEach`/`after` take it all down.
 *
 * The server is the harness' own, bound to `127.0.0.1`: supertest's
 * server-per-request listens on `::` and connects to `127.0.0.1`, which on
 * macOS now and then reaches a foreign process holding the same port on
 * the IPv4 loopback.
 *
 * @param {Object} [options]
 * @param {Object} [options.tenant] - Overrides of the tenant.
 * @param {Object} [options.bookables] - Additional or replaced bookables.
 * @param {Object} [options.instance] - Overrides of the stored instance,
 *   e.g. `{ applications: [keycloakApp] }`.
 * @param {boolean} [options.bookablesFromModel] - Reads the bookables by
 *   their ids through the real manager, from the catalogue behind
 *   `BookableModel.find`, so a test counts what the database is asked.
 */
async function installHarness({
  tenant: tenantOverrides,
  bookables,
  instance: instanceOverrides,
  bookablesFromModel = false,
} = {}) {
  const store = new Map();
  const groups = new Map();
  const labels = new Map();
  const effects = [];
  /** Effect names that throw when called, e.g. "access.provision". */
  const failing = new Set();
  const counters = { receipt: 0, cancellation: 0, invoice: 0, withdrawal: 0 };
  const catalogue = { ...defaultBookables(), ...(bookables || {}) };
  const tenantRecord = tenant(tenantOverrides);
  const tenantBRecord = tenant({
    id: TENANT_B,
    name: "Verein Nachbarort",
    mail: TENANT_B_MAIL,
  });
  const tenantRecords = { [TENANT]: tenantRecord, [TENANT_B]: tenantBRecord };
  const storedInstance = instanceRecord(instanceOverrides);
  const paymentSettings = { available: true };

  const label = (id) => {
    if (!labels.has(id)) {
      labels.set(id, `B${labels.size + 1}`);
    }
    return labels.get(id);
  };
  const labelsOf = (ids) =>
    (Array.isArray(ids) ? ids : [ids]).map(label).join(",");

  /** Whether an effect is told to fail: by name, or by name and booking. */
  const shouldFail = (name, detail) =>
    failing.has(name) || failing.has(`${name} ${detail.split(" ")[0]}`);

  function record(name, detail = "") {
    const row = detail ? `${name} ${detail}` : name;
    if (shouldFail(name, detail)) {
      effects.push(`${row} FAILED`);
      throw new Error(`${name} failed`);
    }
    effects.push(row);
  }

  // --- the booking store -------------------------------------------------

  /** Whether a stored document is within the reach of a request (glossary "Reichweite"). */
  const withinReach = (doc, scope) =>
    doc && (scope?.reach !== "own" || doc.assignedUserId === scope.userId);
  /** Whether a stored document is the tenant's: a record of another is not there. */
  const ofTenant = (doc, tenantId) =>
    doc && (tenantId === undefined || doc.tenantId === tenantId);
  // Reads the store twice for one load, as the lifecycle tests count on.
  /**
   * A stored document as the manager hands it to a reach: under `own`
   * without the refund state (glossary "Erstattungsstand").
   */
  const entityFor = (doc, scope) => {
    const booking = new Booking(clone(doc));
    return scope?.reach === "own" ? booking.hideRefundState() : booking;
  };
  sinon
    .stub(BookingManager, "getBooking")
    .callsFake(async (id, tenantId, scope) => {
      const doc = store.get(id);
      return ofTenant(doc, tenantId) && withinReach(doc, scope)
        ? entityFor(store.get(id), scope)
        : null;
    });
  /**
   * Whether a decision may be asked for a stored booking within a reach,
   * as the real manager's condition answers (`decisionCondition`): under
   * `own` a request whose every bookable is assigned to the user - never
   * the booker's own; a read without a reach throws (ADR 0002).
   */
  const decidable = (doc, scope, { decided = false } = {}) => {
    if (scope?.reach !== "own") {
      ownCondition("booking", scope);
      return true;
    }
    const items = doc.bookableItems || [];
    return (
      (decided || doc.status === "requested") &&
      items.length > 0 &&
      items.every(
        (item) =>
          catalogue[item.bookableId]?.tenantId === doc.tenantId &&
          catalogue[item.bookableId].assignedUserId === scope.userId,
      )
    );
  };
  sinon
    .stub(BookingManager, "getBookingToDecide")
    .callsFake(async (id, tenantId, scope) => {
      const doc = store.get(id);
      return ofTenant(doc, tenantId) && decidable(doc, scope)
        ? entityFor(doc, scope)
        : null;
    });
  sinon
    .stub(BookingManager, "getBookings")
    .callsFake(async (tenantId, ids) =>
      [...store.values()]
        .filter((doc) => ids.includes(doc.id))
        .map((doc) => asRead(doc)),
    );
  sinon
    .stub(BookingManager, "getBookingByHookId")
    .callsFake(async (tenantId, hookId, scope) => {
      const doc = [...store.values()].find(
        (stored) =>
          ofTenant(stored, tenantId) &&
          withinReach(stored, scope) &&
          (stored.hooks || []).some(({ id }) => id === hookId),
      );
      return doc ? entityFor(doc, scope) : null;
    });
  sinon
    .stub(BookingManager, "storeBooking")
    .callsFake(async (booking, upsert, options = {}) => {
      const entity =
        booking instanceof Booking ? booking : new Booking(booking);
      entity.validate();
      const unset = Array.isArray(options.unset) ? options.unset : [];
      for (const field of unset) {
        delete entity[field];
      }
      // A write told to fail fails before anything is written.
      if (shouldFail("store.save", label(entity.id))) {
        record("store.save", label(entity.id));
      }
      // `updateOne(filter, document)` is a `$set` of the document's fields:
      // what the document does not carry stays as it was.
      // The hooks are the lifecycle's: only a new booking brings its own.
      const current = store.get(entity.id);
      const merged = {
        ...(current || {}),
        ...toDocument(entity),
        ...(current && { hooks: current.hooks }),
      };
      for (const field of unset) {
        delete merged[field];
      }
      store.set(entity.id, merged);
      const docs = merged.attachments
        .filter((att) =>
          ["receipt", "invoice", "cancellation"].includes(att.type),
        )
        .map((att) => att.type);
      record(
        "store.save",
        `${label(entity.id)} ${stateOf(merged)}${docs.length ? ` [${docs.join(",")}]` : ""}`,
      );
      return entity;
    });
  /**
   * The conditional write of the lifecycle (spec part 2, section 5): writes
   * only where the stored state is the expected one and answers the row as
   * it was; no match answers null, and the store adapter raises the guard.
   */
  sinon
    .stub(BookingManager, "storeBookingIfStatus")
    .callsFake(async (booking, expectStatus, options = {}) => {
      const entity =
        booking instanceof Booking ? booking : new Booking(booking);
      entity.validate();
      const unset = Array.isArray(options.unset) ? options.unset : [];
      for (const field of unset) {
        delete entity[field];
      }
      const previous = store.get(entity.id);
      if (!previous || previous.status !== expectStatus) {
        return null;
      }
      // The hook the stored booking must carry (`expectHook`).
      if (options.expectHook && !carriesHook(previous, options.expectHook)) {
        return null;
      }
      // A hook alone is written without the rest of the booking.
      const hooks = options.hook ? hooksAfter(previous, options.hook) : null;
      if (options.hook && !hooks) {
        return null;
      }
      if (shouldFail("store.save", label(entity.id))) {
        record("store.save", label(entity.id));
      }
      const merged = hooks
        ? clone({ ...previous, hooks })
        : {
            ...previous,
            ...toDocument(entity),
            ...(!options.writeHooks && { hooks: previous.hooks }),
          };
      for (const field of unset) {
        delete merged[field];
      }
      if (options.pendingRun) {
        merged.cancellationRefund.pendingRun = options.pendingRun;
      }
      store.set(entity.id, merged);
      const docs = merged.attachments
        .filter((att) =>
          ["receipt", "invoice", "cancellation"].includes(att.type),
        )
        .map((att) => att.type);
      record(
        "store.save",
        `${label(entity.id)} ${stateOf(merged)}${docs.length ? ` [${docs.join(",")}]` : ""}`,
      );
      return snapshotOf(previous, options);
    });
  // The atomic write of the refund state: only a booking that carries one
  // and is not in the asked state yet matches; `completed` records moment
  // and person, `open` drops both.
  sinon
    .stub(BookingManager, "setRefundState")
    .callsFake(async (tenantId, id, state, scope) => {
      const doc = store.get(id);
      if (
        !ofTenant(doc, tenantId) ||
        !withinReach(doc, scope) ||
        doc.cancellationRefund?.refundState === undefined ||
        doc.cancellationRefund.refundState === state.refundState
      ) {
        return null;
      }
      const refund = { ...doc.cancellationRefund };
      refund.refundState = state.refundState;
      if (state.refundState === "completed") {
        refund.refundCompletedAt = state.completedAt;
        refund.refundCompletedByUserId = state.completedByUserId;
      } else {
        delete refund.refundCompletedAt;
        delete refund.refundCompletedByUserId;
      }
      doc.cancellationRefund = refund;
      return entityFor(doc, scope);
    });
  // The atomic write of the dismissed invoice notice, a `$set` per member.
  sinon
    .stub(BookingManager, "setInvoiceNoticeDismissedAt")
    .callsFake(async (tenantId, ids, dismissedAt) => {
      for (const id of ids) {
        const doc = store.get(id);
        if (ofTenant(doc, tenantId)) {
          doc.invoiceNoticeDismissedAt = dismissedAt;
          record("store.dismissInvoiceNotice", label(id));
        }
      }
    });
  // The stamp of a payment link sent, unrecorded: the mail row says it.
  sinon
    .stub(BookingManager, "setPaymentLinkSentAt")
    .callsFake(async (tenantId, ids, sentAt) => {
      for (const id of ids) {
        const doc = store.get(id);
        if (ofTenant(doc, tenantId)) {
          doc.paymentLinkSentAt = sentAt;
        }
      }
    });
  sinon
    .stub(BookingManager, "setPaymentLinkNoticeDismissedAt")
    .callsFake(async (tenantId, ids, dismissedAt) => {
      for (const id of ids) {
        const doc = store.get(id);
        if (ofTenant(doc, tenantId)) {
          doc.paymentLinkNoticeDismissedAt = dismissedAt;
          record("store.dismissPaymentLinkNotice", label(id));
        }
      }
    });
  sinon.stub(BookingManager, "replaceBooking").callsFake(async (document) => {
    store.set(document.id, restored(store.get(document.id), document));
    record("store.restore", `${label(document.id)} ${stateOf(document)}`);
  });
  sinon
    .stub(BookingManager, "takeBackHook")
    .callsFake(async (previous, hook) => {
      const carried = endRequest(store.get(previous.id), hook, {
        settled: false,
      });
      if (carried) record("store.takeBackHook", label(previous.id));
      return carried;
    });
  // Unrecorded, as the stamp of a payment link: the rows of the writes say it.
  sinon
    .stub(BookingManager, "settleCancellationRequest")
    .callsFake(async (tenantId, ids, hook) => {
      for (const id of ids) endRequest(store.get(id), hook, { settled: true });
    });
  sinon
    .stub(BookingManager, "settleCancellation")
    .callsFake(async (tenantId, ids, run) => {
      for (const id of ids) settleCancellation(store.get(id), run);
    });
  sinon
    .stub(BookingManager, "takeBackCancellation")
    .callsFake(async (previous, written, run) => {
      const { id } = previous;
      const row = cancellationTakenBack(
        store.get(id),
        previous,
        toDocument(written),
        run,
      );
      if (!row) return false;
      store.set(id, row);
      record("store.restore", `${label(id)} ${stateOf(row)}`);
      return true;
    });
  sinon
    .stub(BookingManager, "addAttachment")
    .callsFake(async (tenantId, id, attachment) => {
      const doc = store.get(id);
      if (!doc) throw new Error(`no booking ${id}`);
      doc.attachments = [...(doc.attachments || []), clone(attachment)];
      record("store.attach", `${label(id)} ${attachment.type}`);
      return attachment;
    });
  sinon.stub(BookingManager, "removeBooking").callsFake(async (id) => {
    store.delete(id);
    record("store.remove", label(id));
  });
  // Under `public` the list is the public's, as the real manager answers
  // it: the bookings of the bookables the public's list carries (the route
  // world's `getBookables`, which throws the public's `tenant_not_found`).
  sinon
    .stub(BookingManager, "getTenantBookings")
    .callsFake(async (tenantId, scope, { refundState } = {}) => {
      if (refundState && scope?.reach === "own") {
        return [];
      }
      const bookings = [...store.values()]
        .filter((doc) => doc.tenantId === tenantId && withinReach(doc, scope))
        .filter(
          (doc) =>
            !refundState || doc.cancellationRefund?.refundState === refundState,
        )
        .map((doc) => entityFor(doc, scope));
      return scope?.reach === "public"
        ? BookingManager._ofListedBookables(tenantId, bookings)
        : bookings;
    });
  sinon.stub(BookingManager, "getConcurrentBookings").resolves([]);
  sinon.stub(BookingManager, "getRelatedBookings").resolves([]);
  sinon.stub(BookingManager, "getEventBookings").resolves([]);

  // --- the group booking store -------------------------------------------

  const populated = (doc) =>
    new GroupBooking({
      ...clone(doc),
      bookings: doc.bookingIds
        .filter((id) => store.has(id))
        .map((id) => clone(store.get(id))),
    });
  /**
   * Whether a stored group is within the reach, by the condition the real
   * manager queries with (none under `public`); a read without a reach
   * throws here as it does there (ADR 0002).
   */
  const groupWithinReach = (doc, scope) => {
    const condition =
      scope?.reach === "public" ? {} : ownCondition("groupBooking", scope);
    return (
      Boolean(doc) &&
      Object.entries(condition).every(([field, value]) => doc[field] === value)
    );
  };
  sinon
    .stub(GroupBookingManager, "getGroupBooking")
    .callsFake(async (tenantId, id, populate = false, scope) => {
      const doc = groups.get(id);
      if (!groupWithinReach(doc, scope) || !ofTenant(doc, tenantId)) {
        return null;
      }
      return populate ? populated(doc) : new GroupBooking(clone(doc));
    });
  sinon
    .stub(GroupBookingManager, "getGroupBookingToDecide")
    .callsFake(async (tenantId, id, scope, options) => {
      if (scope?.reach !== "own") {
        return GroupBookingManager.getGroupBooking(tenantId, id, true, scope);
      }
      const doc = groups.get(id);
      const members = (doc?.bookingIds || []).map((member) =>
        store.get(member),
      );
      return ofTenant(doc, tenantId) &&
        members.length > 0 &&
        members.every((member) => member && decidable(member, scope, options))
        ? populated(doc)
        : null;
    });
  sinon
    .stub(GroupBookingManager, "getGroupBookingByBookingId")
    .callsFake(async (tenantId, bookingId, populate = false, scope) => {
      const doc = [...groups.values()].find(
        (group) =>
          ofTenant(group, tenantId) && group.bookingIds.includes(bookingId),
      );
      if (!groupWithinReach(doc, scope)) return null;
      return populate ? populated(doc) : new GroupBooking(clone(doc));
    });
  sinon
    .stub(GroupBookingManager, "getGroupBookingsByBookingIds")
    .callsFake(async (tenantId, bookingIds, populate = false, scope) =>
      [...groups.values()]
        .filter(
          (group) =>
            ofTenant(group, tenantId) &&
            group.bookingIds.some((id) => bookingIds.includes(id)) &&
            groupWithinReach(group, scope),
        )
        .map((doc) =>
          populate ? populated(doc) : new GroupBooking(clone(doc)),
        ),
    );
  sinon
    .stub(GroupBookingManager, "storeGroupBooking")
    .callsFake(async (groupBooking) => {
      const entity =
        groupBooking instanceof GroupBooking
          ? groupBooking
          : new GroupBooking(groupBooking);
      entity.validate();
      const doc = clone(entity);
      delete doc.bookings;
      groups.set(entity.id, doc);
      return entity;
    });
  sinon
    .stub(GroupBookingManager, "deleteGroupBooking")
    .callsFake(async (tenantId, id) => {
      groups.delete(id);
    });
  sinon
    .stub(GroupBookingManager, "deleteGroupBookingIfEmpty")
    .callsFake(async (tenantId, id) => {
      const doc = groups.get(id);
      if (!ofTenant(doc, tenantId) || doc.bookingIds.length > 0) return false;
      return groups.delete(id);
    });

  // --- everything else the checkout reads --------------------------------

  sinon
    .stub(BookableManager, "getBookable")
    .callsFake(async (id, tenantId, scope) => {
      const [bookable = null] = await projected(
        catalogue[id] ? [catalogue[id]] : [],
        tenantId,
        scope,
        reached,
      );
      return bookable;
    });
  if (bookablesFromModel) {
    // Every field of the filter has to match, `id` by `$in`.
    sinon.stub(BookableModel, "find").callsFake(async (filter) =>
      Object.values(catalogue)
        .filter((doc) =>
          Object.entries(filter).every(([field, value]) =>
            field === "id" ? value.$in.includes(doc.id) : doc[field] === value,
          ),
        )
        .map((doc) => ({ toEntity: () => doc })),
    );
  } else {
    // The whole bookables within the reach: the projection decides which.
    sinon
      .stub(BookableManager, "getWholeBookablesByIds")
      .callsFake(async (tenantId, ids, scope) => {
        const whole = ids.map((id) => catalogue[id]).filter(Boolean);
        const reachedIds = new Set(
          (await projected(whole, tenantId, scope, reached)).map(
            ({ id }) => id,
          ),
        );
        return whole.filter(({ id }) => reachedIds.has(id));
      });
    sinon
      .stub(BookableManager, "getBookablesByIds")
      .callsFake(async (tenantId, ids, scope) =>
        projected(
          ids.map((id) => catalogue[id]).filter(Boolean),
          tenantId,
          scope,
          reached,
        ),
      );
  }
  sinon.stub(BookableManager, "getAncestorBookables").resolves([]);
  sinon.stub(BookableManager, "getAllParentBookables").resolves([]);
  sinon.stub(BookableManager, "getRelatedBookables").resolves([]);
  sinon.stub(BookableManager, "getCustomFieldDefinitions").resolves({
    instanceFields: [],
    tenantFields: [],
  });

  // The tenant by id: the second tenant when asked for, else the first -
  // the lifecycle asks for the first under any name. Asked as the public,
  // only a tenant with a public projection (ADR 0003).
  sinon.stub(TenantManager, "getTenant").callsFake(async (id, scope) => {
    const record = tenantRecords[id] ?? tenantRecord;
    return scope?.reach === "public" && !isTenantPubliclyVisible(record)
      ? null
      : record;
  });
  // The tenants by id, as the sign-in and the principal read them: the
  // tenants of the harness as they are at the moment of the request.
  sinon.stub(TenantManager, "getTenantsByIds").callsFake(async (ids) =>
    Object.values(tenantRecords)
      .filter((record) => ids.includes(record.id))
      .map((record) => new Tenant(record)),
  );
  sinon
    .stub(TenantManager, "getTenantApp")
    .callsFake(
      async (tenantId, appId) =>
        tenantRecord.applications.find((app) => app.id === appId) || null,
    );
  sinon.stub(UserManager, "getRawUser").resolves({ _id: CUSTOMER_DB_ID });
  sinon.stub(UserManager, "getUser").callsFake(async (id) => ({ id }));
  // The rights run for real over the instance, the memberships and the
  // one role: `UserManager.getMembershipPicture` reads these, and the
  // principal of the authorization is built from its answer.
  sinon
    .stub(InstanceManager, "getInstance")
    .callsFake(async () => instanceOf(storedInstance));
  // The settings of customer uploads as the manager reads them, past its
  // cache: the stored ones over the defaults.
  sinon
    .stub(InstanceManager, "getCustomerUploads")
    .callsFake(async () =>
      normalizeInstanceCustomerUploads(storedInstance.customerUploads),
    );
  // `InstanceManager.getPortalConfig` reads the stored record itself, lean:
  // as stored, without the schema's defaults (an absent Portal-URL falls
  // back to the legacy `catalogUrl`, an emptied one does not). Every other
  // read of the model goes on as before.
  sinon
    .stub(InstanceModel, "findOne")
    .callThrough()
    .withArgs({}, sinon.match.has("portalUrl"))
    .returns({ lean: async () => clone(storedInstance) });
  sinon
    .stub(MembershipManager, "getMembershipByTenantAndUserID")
    .callsFake(
      async (tenantId, userId) =>
        membershipsOf(userId).find((m) => m.tenantId === tenantId) ?? null,
    );
  sinon
    .stub(MembershipManager, "getMembershipsByUserID")
    .callsFake(async (userId) => membershipsOf(userId));
  const ROLES = { [ROLE_ALL]: roleAll, [ROLE_READ_OWN]: roleReadOwn };
  sinon
    .stub(RoleManager, "getRole")
    .callsFake(async (id) => ROLES[id]?.() ?? null);
  sinon
    .stub(RoleManager, "getRolesByIds")
    .callsFake(async (ids) => ids.map((id) => ROLES[id]?.()).filter(Boolean));
  sinon.stub(MembershipManager, "getMembershipsByTenantAndRoles").resolves([]);
  // The owners of a tenant, the audience of a tenant owner notice.
  sinon
    .stub(MembershipManager, "getOwnerMembershipsByTenantID")
    .callsFake(async (tenantId) =>
      [OWNER, OWNER_B]
        .map((userId) => membershipOf(userId, tenantId))
        .filter((membership) => membership.owner),
    );
  // The event of the ticket, with what the organizer's notice prints -
  // as the manager answers it: projected under `public`.
  const eventOfTicket = () => ({
    id: "E1",
    isPublic: true,
    information: {
      name: "Sommerkonzert",
      startDate: "2027-06-21",
      startTime: "19:00",
      endDate: "2027-06-21",
      endTime: "22:00",
    },
    eventLocation: { name: "Stadthalle" },
    eventOrganizer: { contactPersonEmailAddress: ORGANIZER },
  });
  sinon
    .stub(EventManager, "getEvent")
    .callsFake(async (id, tenantId, scope) => {
      const [event = null] = await projected(
        [eventOfTicket()],
        tenantId,
        scope,
        reached,
      );
      return event;
    });
  sinon.stub(OpeningHoursManager, "hasOpeningHoursConflict").resolves(false);
  sinon.stub(AccessPointManager, "getAccessPointsByIds").resolves([]);
  sinon.stub(MediaManager, "getBookingDocuments").resolves([]);
  // The blacklist of the instance, empty: the
  // checkout asks it for every address.
  const blacklist = installBlacklistCollection();
  // The reports to the instance, none yet.
  const reports = installReportCollection();
  sinon.stub(MediaManager, "getMedia").resolves({
    id: "M1",
    tenantId: TENANT,
    originalFileName: "hausordnung.pdf",
    mimeType: "application/pdf",
    storage: { provider: "local", key: "m1" },
  });
  sinon.stub(MediaService, "getBuffer").resolves(Buffer.from("%PDF-house"));
  sinon.stub(MediaService, "createBookingDocument").resolves({ id: "doc" });
  sinon.stub(WorkflowManager, "getWorkflow").resolves(null);
  sinon.stub(CouponService, "incrementCouponUsage").resolves();
  sinon.stub(CouponService, "decrementCouponUsage").resolves();
  sinon.stub(PaymentUtils, "checkInvoicePermission").resolves(true);
  sinon.stub(AccessLogService, "log").resolves();

  // --- the JWT middleware: a token signed with the harness' key names its
  // user until it expires; an expired or foreign one fails as the real
  // verification does (`TokenExpiredError`, `JsonWebTokenError`) ----------

  sinon.stub(JwtHelper, "verifyToken").callsFake((token) => ({
    sub: jwt.verify(token, TOKEN_KEY).sub,
    v: 2,
    type: "access",
  }));

  // --- the effect seams --------------------------------------------------

  for (const op of [
    "holdForBooking",
    "provisionForBooking",
    "revokeForBooking",
  ]) {
    sinon.stub(AccessService, op).callsFake(async (tenantId, bookingId) => {
      record(`access.${op.replace("ForBooking", "")}`, label(bookingId));
      return [];
    });
  }
  sinon
    .stub(AccessService, "updateForBooking")
    .callsFake(async (tenantId, oldBooking, newBooking) => {
      record("access.update", label(newBooking.id));
      return [];
    });
  sinon
    .stub(AccessService, "refreshHolds")
    .callsFake(async (tenantId, bookingIds) => {
      record("access.refreshHolds", labelsOf(bookingIds));
      return [];
    });

  sinon
    .stub(WorkflowService, "handleWorkflowEvent")
    .callsFake(async (tenantId, bookingId, event, skipBookingStatus) => {
      record(
        `workflow.${event}`,
        `${label(bookingId)}${skipBookingStatus ? "" : " without skipBookingStatus"}`,
      );
      return true;
    });

  /**
   * The transport: records the finished mail as `mail.<type> <to>
   * [<attachments>]`. A booking id inside an attachment name (the
   * calendar file `buchung-<id>.ics`) is written as the booking's label.
   */
  const labelledName = (filename) =>
    [...labels.keys()].reduce(
      (name, id) => name.split(id).join(labels.get(id)),
      filename,
    );
  sinon.stub(MailerService, "send").callsFake(async (mail) => {
    const files = (mail.attachments || []).map((att) =>
      labelledName(att.filename),
    );
    record(
      `mail.${mail.type}`,
      `${mail.to}${files.length ? ` [${files.join(",")}]` : ""}`,
    );
    return { status: "sent", transport: "instance" };
  });

  const pdf = (name) => ({ name, buffer: Buffer.from(`%PDF-${name}`) });
  /** The number draw: `RE-1`, `RG-2`, `ST-1`, ... per type. */
  const PREFIX = {
    receipt: "RE",
    invoice: "RG",
    cancellation: "ST",
    withdrawal: "WB",
  };
  sinon
    .stub(IdGenerator, "next")
    .callsFake(
      async (tenantId, width, type) => `${PREFIX[type]}-${++counters[type]}`,
    );
  /**
   * A renderer of receipts, invoices or cancellations, single or
   * aggregated: names the file after the document id (`RE-1.pdf`, and
   * `RE-1-r2.pdf` for a revision) and records the row.
   */
  const renderer =
    (row) =>
    async ({ bookingIds, documentId, revision, groupBookingId }) => {
      record(
        groupBookingId
          ? `documents.aggregated${row}`
          : `documents.${row.toLowerCase()}`,
        labelsOf(bookingIds),
      );
      const name = `${documentId}${revision > 1 ? `-r${revision}` : ""}.pdf`;
      return pdf(name);
    };
  sinon.stub(ReceiptService, "render").callsFake(renderer("Receipt"));
  sinon.stub(InvoiceService, "render").callsFake(renderer("Invoice"));
  sinon.stub(WithdrawalService, "render").callsFake(async (input) => {
    const rendered = await renderer("Withdrawal")(input);
    const withdrawnAt = input.options?.refundCalculation?.cancelledAt;
    return {
      ...rendered,
      attachmentFields:
        withdrawnAt !== undefined ? { timeCreated: withdrawnAt } : {},
    };
  });
  sinon.stub(CancellationService, "render").callsFake(async (input) => {
    const rendered = await renderer("Cancellation")(input);
    const { options = {} } = input;
    const cancelledAt =
      options.refundCalculation?.cancelledAt ??
      options.refundCalculations?.[0]?.cancelledAt;
    return {
      ...rendered,
      attachmentFields:
        cancelledAt !== undefined ? { timeCreated: cancelledAt } : {},
    };
  });
  /**
   * The payment provider at its seam: records the payment request, which
   * it answers as a link (the lifecycle mails it), and the payment page.
   * A webhook counts as a successful payment and goes the base class' way
   * from there - `handleSuccessfulPayment` is the one thing of
   * `PaymentService` that runs for real.
   */
  class FakePaymentProvider extends PaymentService {
    async paymentRequest() {
      record(
        "payment.paymentRequest",
        `${labelsOf(this.bookingIds)}${this.aggregated ? " aggregated" : ""}`,
      );
      return { form: "link", paymentUrl: "https://pay.example.test" };
    }

    async createPayment() {
      record(
        "payment.createPayment",
        `${labelsOf(this.bookingIds)}${this.aggregated ? " aggregated" : ""}`,
      );
      return { url: "https://pay.example.test" };
    }

    async paymentNotification() {
      await this.handleSuccessfulPayment({
        bookingIds: this.bookingIds,
        tenantId: this.tenantId,
        paymentMethod: "CREDIT_CARD",
      });
      return { result: "ok", providerStatus: "paid" };
    }
  }
  sinon
    .stub(PaymentUtils, "getPaymentService")
    .callsFake(async (tenantId, bookingIds, paymentProvider, options) =>
      paymentSettings.available
        ? new FakePaymentProvider(tenantId, bookingIds, options)
        : null,
    );

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = () => request(server);
  /**
   * The authorization header of a signed-in user; `{ expiresIn: -60 }`
   * gives one whose token expired a minute ago.
   */
  const as = (userId, signOptions = {}) => ({
    Authorization: `Bearer ${jwt.sign({ sub: userId }, TOKEN_KEY, signOptions)}`,
  });

  /** The administration books manually with the flags it chooses. */
  async function manualBooking(bookableId, flags = {}, overrides = {}) {
    const res = await api()
      .post(`/api/${TENANT}/bookings`)
      .set(as(ADMIN))
      .send({
        tenantId: TENANT,
        ...checkoutBody(bookableId, overrides),
        ...flags,
      });
    if (res.status !== 200) {
      throw new Error(`manual booking answered ${res.status}: ${res.text}`);
    }
    return res.body;
  }

  /** A payment provider's webhook, e.g. `id=<bookingId>`. */
  const webhook = (query, body = {}) =>
    api().post(`/api/${TENANT}/payments/notify?${query}`).send(body);

  return {
    /** The express app, every router mounted. */
    app,
    /** A supertest request against the app. */
    api,
    /** Stops the server. */
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    store,
    groups,
    effects,
    failing,
    /** Whether `PaymentUtils.getPaymentService` finds a provider. */
    payment: paymentSettings,
    tenant: tenantRecord,
    /** The second tenant's record, for the questions across tenant borders. */
    tenantB: tenantBRecord,
    /**
     * The stored instance's record; every `InstanceManager.getInstance`
     * and `getPortalConfig({ fresh: true })` reads it afresh, so a test
     * may change it (`h.instance.applications`, `h.instance.portalUrl`).
     */
    instance: storedInstance,
    /** The entries of the blacklist; a test pushes what it needs. */
    blacklist,
    /** The reports to the instance, as stored. */
    reports,
    bookables: catalogue,
    as,
    manualBooking,
    webhook,
    /**
     * The token of a booking's cancellation link, for a test that is not
     * about the link and has no mail to take it from.
     */
    cancellationToken: (bookingId) =>
      signCancellationToken({ tenantId: TENANT, bookingId }),
    /** The stored document of a booking. */
    stored: (id) => store.get(id),
    /** The stored documents of a group's members, in group order. */
    members: (groupId) =>
      groups.get(groupId).bookingIds.map((id) => store.get(id)),
    /** Forgets the rows so far; the store stays. */
    clearEffects: () => {
      effects.length = 0;
    },
    /** Every row so far, then forgets them. */
    takeEffects: () => effects.splice(0, effects.length),
  };
}

/** A customer's checkout body for one bookable. */
function checkoutBody(bookableId, overrides = {}) {
  return {
    timeBegin: TIME_BEGIN,
    timeEnd: TIME_END,
    bookableItems: [{ bookableId, amount: 1 }],
    name: "Erika Muster",
    mail: CUSTOMER,
    paymentProvider: "giroCockpit",
    attachmentStatus: [],
    ...overrides,
  };
}

/** A stored booking as the admin form sends it back, with changes. */
function adminForm(stored, changes = {}) {
  const form = { ...stored };
  for (const field of [
    "_couponUsed",
    "attachments",
    "accessInfo",
    "hooks",
    "cancellationRefund",
    "lockerInfo",
  ]) {
    delete form[field];
  }
  return { ...form, ...changes };
}

module.exports = {
  installHarness,
  createApp,
  bookable,
  checkoutBody,
  adminForm,
  stateOf,
  request,
  TENANT,
  TENANT_MAIL,
  TENANT_B,
  TENANT_B_MAIL,
  MOUNTS,
  ADMIN,
  OWNER,
  OWNER_B,
  ROLE_HOLDER,
  READ_OWN_HOLDER,
  ROLE_ALL,
  ROLE_READ_OWN,
  CUSTOMER,
  ORGANIZER,
  SUPERVISOR,
  TIME_BEGIN,
  TIME_END,
  DAY,
};

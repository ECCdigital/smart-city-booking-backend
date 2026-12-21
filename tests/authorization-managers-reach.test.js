/**
 * The managers translate the reach into their query condition (ADR
 * 0002): each names its resource, the owner key is the table's - `own` is
 * `ownerUserId` at bookables, events and coupons, `assignedUserId` at
 * bookings and group bookings, `uploadedBy` at media, and the tenant set
 * of the scope at tenants. Lists filter in the query, a single read
 * under `own` loads with the condition and answers null where nothing is
 * found. A caller without a reach is refused: the domain says `DOMAIN`.
 * Under `public` the managers of the offers read the tenant's records
 * whole and hand them to the public projection (ADR 0003): a list
 * method to `listed`, a method that names an id to `reached`; the tenant
 * manager filters by the public levels. No manager reads everything
 * under `public` without projecting it.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const BookableModel = require("../src/commons/data-managers/models/bookableModel");
const EventManager = require("../src/commons/data-managers/event-manager");
const EventModel = require("../src/commons/data-managers/models/eventModel");
const CouponManager = require("../src/commons/data-managers/coupon-manager");
const CouponModel = require("../src/commons/data-managers/models/couponModel");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const BookingModel = require("../src/commons/data-managers/models/bookingModel");
const GroupBookingManager = require("../src/commons/data-managers/group-booking-manager");
const GroupBookingModel = require("../src/commons/data-managers/models/groupBookingModel");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const TenantModel = require("../src/commons/data-managers/models/tenantModel");
const MediaManager = require("../src/commons/data-managers/media-manager");
const MediaModel = require("../src/commons/data-managers/models/mediaModel");
const MembershipManager = require("../src/commons/data-managers/membership-manager");
const AccessPointManager = require("../src/commons/data-managers/access-point-manager");
const AccessPointModel = require("../src/commons/data-managers/models/accessPointModel");
const {
  DOMAIN,
  PUBLIC,
} = require("../src/commons/services/authorization/reach");
const projection = require("../src/commons/services/supervision/public-projection");

const OWN = { reach: "own", userId: "u1" };
const ANY = { reach: "any", userId: "u1" };

/** A mongoose query that answers `value` on `exec()` and passes `populate`. */
function query(value) {
  return { populate: () => query(value), exec: async () => value };
}

/** The reads that take a scope, with the arguments in front of it. */
const READS = [
  ["BookableManager.getBookables", () => BookableManager.getBookables("t1")],
  [
    "BookableManager.getBookable",
    () => BookableManager.getBookable("b1", "t1"),
  ],
  ["EventManager.getEvents", () => EventManager.getEvents("t1")],
  ["EventManager.getEvent", () => EventManager.getEvent("e1", "t1")],
  ["CouponManager.getCoupons", () => CouponManager.getCoupons("t1")],
  ["CouponManager.getCoupon", () => CouponManager.getCoupon("c1", "t1")],
  [
    "BookingManager.getTenantBookings",
    () => BookingManager.getTenantBookings("t1"),
  ],
  [
    "BookingManager.getBookings",
    () => BookingManager.getBookings("t1", ["b1"]),
  ],
  [
    "BookingManager.getRelatedBookings",
    () => BookingManager.getRelatedBookings("t1", "b1"),
  ],
  [
    "BookingManager.getRelatedBookingsBatch",
    () => BookingManager.getRelatedBookingsBatch("t1", ["b1"]),
  ],
  ["BookingManager.getBooking", () => BookingManager.getBooking("b1", "t1")],
  // The reads of a decision (commit, reject): the assigned user's reach.
  [
    "BookingManager.getBookingToDecide",
    () => BookingManager.getBookingToDecide("b1", "t1"),
  ],
  [
    "BookingManager.countBookingsToDecide",
    () => BookingManager.countBookingsToDecide("t1", ["b1"]),
  ],
  [
    "GroupBookingManager.getGroupBookingToDecide",
    () => GroupBookingManager.getGroupBookingToDecide("t1", "g1"),
  ],
  [
    "BookingManager.getBookingByHookId",
    () => BookingManager.getBookingByHookId("t1", "h1"),
  ],
  [
    "BookingManager.getEventBookings",
    () => BookingManager.getEventBookings("t1", "e1"),
  ],
  [
    "GroupBookingManager.getGroupBookings",
    () => GroupBookingManager.getGroupBookings("t1"),
  ],
  [
    "GroupBookingManager.getGroupBooking",
    () => GroupBookingManager.getGroupBooking("t1", "g1", false),
  ],
  [
    "GroupBookingManager.getGroupBookingByBookingId",
    () => GroupBookingManager.getGroupBookingByBookingId("t1", "b1", false),
  ],
  ["TenantManager.getTenant", () => TenantManager.getTenant("t1")],
  ["TenantManager.getTenants", () => TenantManager.getTenants()],
  ["TenantManager.countTenants", () => TenantManager.countTenants()],
  ["MediaManager.getMedia", () => MediaManager.getMedia("m1", "t1")],
  // The record reads without a scope until ticket 23 (decided in 22): a
  // manager hands out records only within a reach, whoever asks.
  [
    "BookingManager.getBookingsWithAttachments",
    () => BookingManager.getBookingsWithAttachments("t1"),
  ],
  [
    "BookingManager.getBookingsByAttachmentFileName",
    () => BookingManager.getBookingsByAttachmentFileName("t1", "a.pdf"),
  ],
  [
    "BookingManager.getConcurrentBookings",
    () => BookingManager.getConcurrentBookings("b1", "t1", 1, 2),
  ],
  [
    "BookingManager.getBookingsForBookableFamily",
    () => BookingManager.getBookingsForBookableFamily("t1", ["b1"], 1, 2),
  ],
  [
    "BookingManager.getBookingsCustomFilter",
    () => BookingManager.getBookingsCustomFilter("t1", {}),
  ],
  [
    "BookingManager.getUserBookingsFiltered",
    () => BookingManager.getUserBookingsFiltered("t1", "u1"),
  ],
  [
    "BookableManager.getBookablesWithAccessPoints",
    () => BookableManager.getBookablesWithAccessPoints("t1"),
  ],
  [
    "BookableManager.getBookablesByAccessPointId",
    () => BookableManager.getBookablesByAccessPointId("t1", "ap1"),
  ],
  [
    "BookableManager.getOffersByReviewStatus",
    () => BookableManager.getOffersByReviewStatus("t1", "pending"),
  ],
  [
    "BookableManager.getPendingReviewOffers",
    () => BookableManager.getPendingReviewOffers(["t1"]),
  ],
  [
    "BookableManager.getHoldingTenantIds",
    () => BookableManager.getHoldingTenantIds("b1", ["t1"]),
  ],
  [
    "EventManager.getOffersByReviewStatus",
    () => EventManager.getOffersByReviewStatus("t1", "pending"),
  ],
  [
    "EventManager.getPendingReviewOffers",
    () => EventManager.getPendingReviewOffers(["t1"]),
  ],
  [
    "MediaManager.getMediaList",
    () => MediaManager.getMediaList({ tenantId: "t1" }),
  ],
  ["MediaManager.getAllMedia", () => MediaManager.getAllMedia({})],
  [
    "MediaManager.getBookingDocumentByFileName",
    () => MediaManager.getBookingDocumentByFileName("t1", "a.pdf", "b1"),
  ],
  [
    "MediaManager.getBookingDocuments",
    () => MediaManager.getBookingDocuments("t1", "b1"),
  ],
  // The reads the platform called without a reach until ticket 24: they
  // moved into the domain and take the scope like every other.
  [
    "BookingManager.getAssignedBookings",
    () => BookingManager.getAssignedBookings("u1", "t1"),
  ],
  [
    "BookableManager.getBookablesByIdsWithCustomFields",
    () => BookableManager.getBookablesByIdsWithCustomFields("t1", ["b1"]),
  ],
  [
    "GroupBookingManager.getGroupBookingsByBookingIds",
    () => GroupBookingManager.getGroupBookingsByBookingIds("t1", ["b1"], false),
  ],
  [
    "TenantManager.getTenantsByIds",
    () => TenantManager.getTenantsByIds(["t1"]),
  ],
  [
    "MediaManager.getMediaByLegacyPath",
    () => MediaManager.getMediaByLegacyPath("t1", "old/bild.png"),
  ],
  // The points of the start view of the map (map ECCdigital/tickets#372).
  [
    "BookableManager.getLocationPoints",
    () => BookableManager.getLocationPoints("t1"),
  ],
  [
    "EventManager.getLocationPoints",
    () => EventManager.getLocationPoints("t1"),
  ],
  [
    "AccessPointManager.getLocationPoints",
    () => AccessPointManager.getLocationPoints("t1"),
  ],
];

describe("authorization: the managers' own condition", function () {
  afterEach(function () {
    sinon.restore();
  });

  describe("a read without a reach is refused, at every method", function () {
    beforeEach(function () {
      sinon.stub(BookableManager, "getCustomFieldDefinitions").resolves({});
      for (const [Model, method] of [
        [BookableModel, "find"],
        [BookableModel, "findOne"],
        [EventModel, "find"],
        [EventModel, "findOne"],
        [CouponModel, "find"],
        [CouponModel, "findOne"],
        [BookingModel, "find"],
        [BookingModel, "findOne"],
        [GroupBookingModel, "find"],
        [TenantModel, "find"],
        [TenantModel, "findOne"],
        [TenantModel, "countDocuments"],
        [MediaModel, "findOne"],
        [MediaModel, "find"],
        [MediaModel, "countDocuments"],
        [AccessPointModel, "find"],
      ]) {
        sinon.stub(Model, method).resolves([]);
      }
      sinon.stub(GroupBookingModel, "findOne").returns(query(null));
    });

    for (const [name, read] of READS) {
      it(name, async function () {
        let error = null;
        try {
          await read();
        } catch (err) {
          error = err;
        }
        expect(error?.message, name).to.match(/without a reach/);
      });
    }
  });

  describe("BookableManager (ownerUserId)", function () {
    beforeEach(function () {
      sinon.stub(BookableManager, "getCustomFieldDefinitions").resolves({});
    });

    it("filters the list under own, and not under any or for the domain", async function () {
      const find = sinon.stub(BookableModel, "find").resolves([]);
      await BookableManager.getBookables("t1", OWN);
      await BookableManager.getBookables("t1", ANY);
      await BookableManager.getBookables("t1", DOMAIN);
      expect(find.args.map(([filter]) => filter)).to.deep.equal([
        { tenantId: "t1", ownerUserId: "u1" },
        { tenantId: "t1" },
        { tenantId: "t1" },
      ]);
    });

    it("loads a single bookable with the condition under own", async function () {
      const findOne = sinon.stub(BookableModel, "findOne").resolves(null);
      expect(await BookableManager.getBookable("b1", "t1", OWN)).to.equal(null);
      expect(findOne.firstCall.args[0]).to.deep.equal({
        id: "b1",
        tenantId: "t1",
        ownerUserId: "u1",
      });
      await BookableManager.getBookable("b1", "t1", DOMAIN);
      expect(findOne.secondCall.args[0]).to.deep.equal({
        id: "b1",
        tenantId: "t1",
      });
    });

    it("populates the event and the related bookables as the domain, when asked", async function () {
      sinon.stub(BookableModel, "findOne").resolves({
        toEntity: () => ({ id: "b1", tenantId: "t1", eventId: "e1" }),
      });
      const event = sinon.stub(EventManager, "getEvent").resolves({ id: "e1" });
      const related = sinon
        .stub(BookableManager, "getRelatedBookables")
        .resolves([{ id: "b2" }]);
      sinon
        .stub(BookableManager, "_toEntityWithCustomFields")
        .callsFake((raw) => raw?.toEntity() ?? null);

      const plain = await BookableManager.getBookable("b1", "t1", OWN);
      expect(plain._populated).to.equal(undefined);

      const populated = await BookableManager.getBookable("b1", "t1", OWN, {
        populate: true,
      });
      expect(populated._populated).to.deep.equal({
        event: { id: "e1" },
        relatedBookables: [{ id: "b2" }],
      });
      expect(event.firstCall.args).to.deep.equal(["e1", "t1", DOMAIN]);
      expect(related.firstCall.args).to.deep.equal(["b1", "t1", DOMAIN]);
    });
  });

  describe("the public projection of the offers under public (ADR 0003)", function () {
    let listed;
    let reached;

    beforeEach(function () {
      sinon.stub(BookableManager, "getCustomFieldDefinitions").resolves({});
      sinon
        .stub(BookableManager, "_toEntitiesWithCustomFields")
        .callsFake((docs) => docs.map((doc) => doc.toEntity()));
      sinon
        .stub(BookableManager, "_toEntityWithCustomFields")
        .callsFake((doc) => doc?.toEntity() ?? null);
      // The projection answers what it was given, tagged: the test asks
      // which question the manager put, not what the rules say.
      listed = sinon
        .stub(projection, "listed")
        .callsFake(async (tenantId, offers) => [{ listed: tenantId, offers }]);
      reached = sinon
        .stub(projection, "reached")
        .callsFake(async (tenantId, offers) => [{ reached: tenantId, offers }]);
    });

    const doc = (id) => ({ toEntity: () => ({ id }) });

    /** The list methods: read the tenant's records whole, then `listed`. */
    const LISTS = [
      [
        "BookableManager.getBookables",
        () => BookableManager.getBookables("t1", PUBLIC),
        BookableModel,
        "find",
        { tenantId: "t1" },
      ],
      [
        "BookableManager.getBookablesByType",
        () => BookableManager.getBookablesByType("t1", "room", PUBLIC),
        BookableModel,
        "find",
        { tenantId: "t1", type: "room" },
      ],
      [
        "BookableManager.getEventBookables",
        () => BookableManager.getEventBookables("t1", "e1", PUBLIC),
        BookableModel,
        "find",
        { tenantId: "t1", eventId: "e1" },
      ],
      [
        "BookableManager.getParentBookables",
        () => BookableManager.getParentBookables("b1", "t1", PUBLIC),
        BookableModel,
        "find",
        { tenantId: "t1", relatedBookableIds: { $in: ["b1"] } },
      ],
      [
        "EventManager.getEvents",
        () => EventManager.getEvents("t1", PUBLIC),
        EventModel,
        "find",
        { tenantId: "t1" },
      ],
    ];

    for (const [name, read, Model, method, filter] of LISTS) {
      it(`${name} lists through the projection`, async function () {
        const find = sinon.stub(Model, method).resolves([doc("x")]);
        expect(await read()).to.deep.equal([
          { listed: "t1", offers: [{ id: "x" }] },
        ]);
        expect(find.firstCall.args[0]).to.deep.equal(filter);
        expect(reached.called).to.equal(false);
      });
    }

    for (const [name, read] of [
      [
        "BookableManager.getRelatedBookables",
        () => BookableManager.getRelatedBookables("b1", "t1", PUBLIC),
      ],
      [
        "BookableManager.getAncestorBookables",
        () => BookableManager.getAncestorBookables("b1", "t1", PUBLIC),
      ],
    ]) {
      it(`${name} lists through the projection, the graph unrestricted`, async function () {
        sinon.stub(BookableModel, "aggregate").returns({
          exec: async () => [{ reached: [{ id: "x" }] }],
        });
        sinon.stub(BookableModel, "hydrate").callsFake((obj) => doc(obj.id));
        expect(await read()).to.deep.equal([
          { listed: "t1", offers: [{ id: "x" }] },
        ]);
        const [, { $graphLookup }] = BookableModel.aggregate.firstCall.args[0];
        expect($graphLookup.restrictSearchWithMatch).to.deep.equal({
          tenantId: "t1",
        });
      });
    }

    /** The methods that name an id: read whole, then `reached`. */
    it("BookableManager.getBookable reaches through the projection, null where it does not", async function () {
      const findOne = sinon.stub(BookableModel, "findOne").resolves(doc("b1"));
      expect(
        await BookableManager.getBookable("b1", "t1", PUBLIC),
      ).to.deep.equal({ reached: "t1", offers: [{ id: "b1" }] });
      expect(findOne.firstCall.args[0]).to.deep.equal({
        id: "b1",
        tenantId: "t1",
      });
      reached.resolves([]);
      expect(await BookableManager.getBookable("b1", "t1", PUBLIC)).to.equal(
        null,
      );
      expect(listed.called).to.equal(false);
    });

    it("BookableManager.getBookablesByIds reaches through the projection", async function () {
      const find = sinon.stub(BookableModel, "find").resolves([doc("b1")]);
      expect(
        await BookableManager.getBookablesByIds("t1", ["b1"], PUBLIC),
      ).to.deep.equal([{ reached: "t1", offers: [{ id: "b1" }] }]);
      expect(find.firstCall.args[0]).to.deep.equal({
        tenantId: "t1",
        id: { $in: ["b1"] },
      });
    });

    it("EventManager.getEvent and getEventsByIds reach through the projection", async function () {
      sinon.stub(EventModel, "findOne").resolves(doc("e1"));
      const find = sinon.stub(EventModel, "find").resolves([doc("e1")]);
      expect(await EventManager.getEvent("e1", "t1", PUBLIC)).to.deep.equal({
        reached: "t1",
        offers: [{ id: "e1" }],
      });
      expect(
        await EventManager.getEventsByIds(
          [{ tenantId: "t1", id: "e1" }],
          PUBLIC,
        ),
      ).to.deep.equal([{ reached: "t1", offers: [{ id: "e1" }] }]);
      expect(find.firstCall.args[0]).to.deep.equal({
        tenantId: "t1",
        id: { $in: ["e1"] },
      });
      expect(listed.called).to.equal(false);
    });

    it("EventManager.getEventsByIds leaves out a tenant without a public projection", async function () {
      sinon.stub(EventModel, "find").resolves([doc("e1")]);
      const { NotFoundError } = require("../src/errors/BaseError");
      reached.rejects(
        new NotFoundError("tenant_not_found", { tenantId: "t1" }),
      );
      expect(
        await EventManager.getEventsByIds(
          [{ tenantId: "t1", id: "e1" }],
          PUBLIC,
        ),
      ).to.deep.equal([]);
    });

    it("TenantManager lists and counts the tenants at a public level", async function () {
      const find = sinon.stub(TenantModel, "find").resolves([]);
      const count = sinon.stub(TenantModel, "countDocuments").resolves(0);
      await TenantManager.getTenants(PUBLIC);
      await TenantManager.countTenants(PUBLIC);
      const condition = {
        supervisionLevel: { $in: ["free", "supervised", null] },
      };
      expect(find.firstCall.args[0]).to.deep.equal(condition);
      expect(count.firstCall.args[0]).to.deep.equal(condition);
      expect(listed.called).to.equal(false);
    });

    // The bookings are the exception: `BookingManager.getTenantBookings`
    // under `public` reads the tenant's bookings whole and keeps those of
    // the bookables the public's list carries (ticket 27,
    // `tests/booking-manager-public-list.test.js`).
    it("the managers of coupons, media and group bookings read whole: the handler projects", async function () {
      const reads = [
        [
          CouponModel,
          "findOne",
          () => CouponManager.getCoupon("c1", "t1", PUBLIC),
          { id: "c1", tenantId: "t1" },
        ],
        [
          MediaModel,
          "findOne",
          () => MediaManager.getMedia("m1", "t1", PUBLIC),
          { id: "m1", tenantId: "t1" },
        ],
        [
          GroupBookingModel,
          "find",
          () => GroupBookingManager.getGroupBookings("t1", PUBLIC),
          { tenantId: "t1" },
        ],
      ];
      for (const [Model, method, read, filter] of reads) {
        const stub = sinon
          .stub(Model, method)
          .resolves(method === "find" ? [] : null);
        await read();
        expect(
          stub.firstCall.args[0],
          `${Model.modelName}.${method}`,
        ).to.deep.equal(filter);
      }
      expect(listed.called).to.equal(false);
      expect(reached.called).to.equal(false);
    });
  });

  describe("EventManager (ownerUserId)", function () {
    it("filters the list and the single read under own", async function () {
      const find = sinon.stub(EventModel, "find").resolves([]);
      const findOne = sinon.stub(EventModel, "findOne").resolves(null);
      await EventManager.getEvents("t1", OWN);
      await EventManager.getEvents("t1", DOMAIN);
      await EventManager.getEvent("e1", "t1", OWN);
      expect(find.firstCall.args[0]).to.deep.equal({
        tenantId: "t1",
        ownerUserId: "u1",
      });
      expect(find.secondCall.args[0]).to.deep.equal({ tenantId: "t1" });
      expect(findOne.firstCall.args[0]).to.deep.equal({
        id: "e1",
        tenantId: "t1",
        ownerUserId: "u1",
      });
    });
  });

  describe("CouponManager (ownerUserId)", function () {
    it("filters the list and the single read under own", async function () {
      const find = sinon.stub(CouponModel, "find").resolves([]);
      const findOne = sinon.stub(CouponModel, "findOne").resolves(null);
      await CouponManager.getCoupons("t1", OWN);
      await CouponManager.getCoupon("c1", "t1", OWN);
      await CouponManager.getCoupon("c1", "t1", DOMAIN);
      expect(find.firstCall.args[0]).to.deep.equal({
        tenantId: "t1",
        ownerUserId: "u1",
      });
      expect(findOne.firstCall.args[0]).to.deep.equal({
        id: "c1",
        tenantId: "t1",
        ownerUserId: "u1",
      });
      expect(findOne.secondCall.args[0]).to.deep.equal({
        id: "c1",
        tenantId: "t1",
      });
    });
  });

  describe("BookingManager (assignedUserId)", function () {
    it("filters the tenant list, the related and the event bookings under own", async function () {
      const find = sinon.stub(BookingModel, "find").resolves([]);
      sinon
        .stub(BookableModel, "find")
        .resolves([{ id: "ticket-1" }, { id: "ticket-2" }]);
      await BookingManager.getTenantBookings("t1", OWN);
      await BookingManager.getRelatedBookings("t1", "b1", OWN);
      await BookingManager.getEventBookings("t1", "e1", OWN);
      await BookingManager.getTenantBookings("t1", DOMAIN);
      expect(find.args.map(([filter]) => filter)).to.deep.equal([
        { tenantId: "t1", assignedUserId: "u1" },
        {
          tenantId: "t1",
          "bookableItems.bookableId": "b1",
          assignedUserId: "u1",
        },
        {
          tenantId: "t1",
          "bookableItems.bookableId": { $in: ["ticket-1", "ticket-2"] },
          assignedUserId: "u1",
        },
        { tenantId: "t1" },
      ]);
    });

    it("reads the concurrent bookings of a bookable within the reach it was given", async function () {
      const related = sinon
        .stub(BookingManager, "getRelatedBookings")
        .resolves([]);
      await BookingManager.getConcurrentBookings("b1", "t1", 1, 2, null, OWN);
      await BookingManager.getConcurrentBookings(
        "b1",
        "t1",
        1,
        2,
        null,
        DOMAIN,
      );
      expect(related.args).to.deep.equal([
        ["t1", "b1", OWN],
        ["t1", "b1", DOMAIN],
      ]);
    });

    it("narrows the filtered bookings of a user under own, and not for the domain", async function () {
      const find = sinon.stub(BookingModel, "find").resolves([]);
      await BookingManager.getUserBookingsFiltered("t1", "u1", {}, OWN);
      await BookingManager.getUserBookingsFiltered(null, "u1", {}, DOMAIN);
      expect(find.args.map(([filter]) => filter)).to.deep.equal([
        {
          tenantId: "t1",
          assignedUserId: "u1",
          isCommitted: true,
          isRejected: false,
        },
        { assignedUserId: "u1", isCommitted: true, isRejected: false },
      ]);
    });

    it("loads a single booking with the condition under own", async function () {
      const findOne = sinon.stub(BookingModel, "findOne").resolves(null);
      expect(await BookingManager.getBooking("b1", "t1", OWN)).to.equal(null);
      expect(findOne.firstCall.args[0]).to.deep.equal({
        id: "b1",
        tenantId: "t1",
        assignedUserId: "u1",
      });
      await BookingManager.getBooking("b1", "t1", DOMAIN);
      expect(findOne.secondCall.args[0]).to.deep.equal({
        id: "b1",
        tenantId: "t1",
      });
    });

    it("reads the bookings of a bookable whole under own where the route's second question reaches it: it is assigned to the user", async function () {
      const find = sinon.stub(BookingModel, "find").resolves([]);
      const distinct = sinon.stub(BookableModel, "distinct");
      distinct.onFirstCall().resolves(["b1"]);
      distinct.onSecondCall().resolves([]);
      const assigned = { assignedBookings: "own", userId: "u1" };
      const whole = { tenantId: "t1", "bookableItems.bookableId": "b1" };
      const own = { ...whole, assignedUserId: "u1" };

      await BookingManager.getRelatedBookings("t1", "b1", OWN, assigned);
      expect(distinct.firstCall.args).to.deep.equal([
        "id",
        { tenantId: "t1", assignedUserId: "u1", id: { $in: ["b1"] } },
      ]);
      // A bookable of somebody else: the user's own bookings of it.
      await BookingManager.getRelatedBookings("t1", "b1", OWN, assigned);
      // Without the second answer nobody asks the bookables: no member of
      // the tenant, no route that named the question, another reach.
      await BookingManager.getRelatedBookings("t1", "b1", OWN, {
        assignedBookings: null,
        userId: "u1",
      });
      await BookingManager.getRelatedBookings("t1", "b1", OWN);
      await BookingManager.getRelatedBookings("t1", "b1", ANY, assigned);
      await BookingManager.getRelatedBookings("t1", "b1", DOMAIN, assigned);
      await BookingManager.getRelatedBookings("t1", "b1", PUBLIC, assigned);
      expect(distinct.callCount).to.equal(2);
      expect(find.args.map(([filter]) => filter)).to.deep.equal([
        whole,
        own,
        own,
        own,
        whole,
        whole,
        whole,
      ]);
    });

    /** The requests whose every bookable is one of `assigned`. */
    const requestsFor = (assigned) => ({
      status: "requested",
      "bookableItems.0": { $exists: true },
      bookableItems: {
        $not: { $elemMatch: { bookableId: { $nin: assigned } } },
      },
    });

    it("loads the booking of a decision under own over the bookables assigned to the user, never over the booker", async function () {
      const findOne = sinon.stub(BookingModel, "findOne").resolves(null);
      const distinct = sinon
        .stub(BookableModel, "distinct")
        .resolves(["b1", "b2"]);
      expect(await BookingManager.getBookingToDecide("x1", "t1", OWN)).to.equal(
        null,
      );
      expect(distinct.firstCall.args).to.deep.equal([
        "id",
        { tenantId: "t1", assignedUserId: "u1" },
      ]);
      expect(findOne.firstCall.args[0]).to.deep.equal({
        id: "x1",
        tenantId: "t1",
        ...requestsFor(["b1", "b2"]),
      });
      await BookingManager.getBookingToDecide("x1", "t1", ANY);
      await BookingManager.getBookingToDecide("x1", "t1", DOMAIN);
      expect(findOne.secondCall.args[0]).to.deep.equal({
        id: "x1",
        tenantId: "t1",
      });
      expect(findOne.thirdCall.args[0]).to.deep.equal({
        id: "x1",
        tenantId: "t1",
      });
      expect(distinct.callCount).to.equal(1);
    });

    it("reaches no booking of a decision under own for a user no bookable is assigned to", async function () {
      const findOne = sinon.stub(BookingModel, "findOne").resolves(null);
      sinon.stub(BookableModel, "distinct").resolves([]);
      await BookingManager.getBookingToDecide("x1", "t1", OWN);
      // `$nin: []` holds for every item, so no booking with an item passes.
      expect(findOne.firstCall.args[0]).to.deep.equal({
        id: "x1",
        tenantId: "t1",
        ...requestsFor([]),
      });
    });

    it("refuses the read of a decision under public and self: neither is a condition on records", async function () {
      sinon.stub(BookingModel, "findOne").resolves(null);
      for (const scope of [PUBLIC, { reach: "self", userId: "u1" }]) {
        let error = null;
        try {
          await BookingManager.getBookingToDecide("x1", "t1", scope);
        } catch (err) {
          error = err;
        }
        expect(error?.message).to.match(/no record condition/);
      }
    });

    it("counts the bookings of a decision under own, with or without the state", async function () {
      const count = sinon.stub(BookingModel, "countDocuments").resolves(0);
      sinon.stub(BookableModel, "distinct").resolves(["b1"]);
      await BookingManager.countBookingsToDecide("t1", ["x1", "x2"], OWN);
      await BookingManager.countBookingsToDecide("t1", ["x1", "x2"], OWN, {
        decided: true,
      });
      const { status, ...decided } = requestsFor(["b1"]);
      expect(status).to.equal("requested");
      expect(count.args.map(([filter]) => filter)).to.deep.equal([
        { tenantId: "t1", id: { $in: ["x1", "x2"] }, ...requestsFor(["b1"]) },
        { tenantId: "t1", id: { $in: ["x1", "x2"] }, ...decided },
      ]);
    });

    it("counts the seats of an event whole: the reach is the event's, not the tickets'", async function () {
      const aggregate = sinon
        .stub(BookingModel, "aggregate")
        .resolves([{ totalSeats: 7 }]);
      expect(await BookingManager.getBookedSeatsCount("t1", "e1")).to.equal(7);
      const [match, , secondMatch] = aggregate.firstCall.args[0];
      expect(match.$match).to.deep.equal({
        tenantId: "t1",
        isRejected: false,
        "bookableItems._bookableUsed.eventId": "e1",
      });
      expect(secondMatch.$match).to.deep.equal({
        "bookableItems._bookableUsed.eventId": "e1",
      });
    });
  });

  describe("GroupBookingManager (assignedUserId)", function () {
    it("filters the list and both single reads under own", async function () {
      const find = sinon.stub(GroupBookingModel, "find").resolves([]);
      const findOne = sinon
        .stub(GroupBookingModel, "findOne")
        .returns(query(null));
      await GroupBookingManager.getGroupBookings("t1", OWN);
      await GroupBookingManager.getGroupBooking("t1", "g1", false, DOMAIN);
      expect(
        await GroupBookingManager.getGroupBooking("t1", "g1", true, OWN),
      ).to.equal(null);
      expect(
        await GroupBookingManager.getGroupBookingByBookingId(
          "t1",
          "b1",
          false,
          OWN,
        ),
      ).to.equal(null);
      expect(find.firstCall.args[0]).to.deep.equal({
        tenantId: "t1",
        assignedUserId: "u1",
      });
      expect(findOne.firstCall.args[0]).to.deep.equal({
        tenantId: "t1",
        id: "g1",
      });
      expect(findOne.secondCall.args[0]).to.deep.equal({
        tenantId: "t1",
        id: "g1",
        assignedUserId: "u1",
      });
      expect(findOne.thirdCall.args[0]).to.deep.equal({
        tenantId: "t1",
        bookingIds: "b1",
        assignedUserId: "u1",
      });
    });
  });

  describe("GroupBookingManager: the group of a decision", function () {
    const group = (bookingIds) => ({
      bookingIds,
      toEntity: () => ({ id: "g1", bookingIds, bookings: [] }),
    });

    it("is the user's under own when every member is a request for their bookables", async function () {
      const findOne = sinon
        .stub(GroupBookingModel, "findOne")
        .returns(query(group(["x1", "x2"])));
      const count = sinon.stub(BookingManager, "countBookingsToDecide");
      count.onFirstCall().resolves(2);
      count.onSecondCall().resolves(1);

      const reached = await GroupBookingManager.getGroupBookingToDecide(
        "t1",
        "g1",
        OWN,
      );
      expect(reached).to.include({ id: "g1" });
      // The booker's own group is not asked: no `assignedUserId` here.
      expect(findOne.firstCall.args[0]).to.deep.equal({
        tenantId: "t1",
        id: "g1",
      });
      expect(count.firstCall.args).to.deep.equal([
        "t1",
        ["x1", "x2"],
        OWN,
        { decided: false },
      ]);
      // One member outside, and the whole group is.
      expect(
        await GroupBookingManager.getGroupBookingToDecide("t1", "g1", OWN),
      ).to.equal(null);
    });

    it("is nobody's under own without a member, and not there when unknown", async function () {
      const findOne = sinon.stub(GroupBookingModel, "findOne");
      sinon.stub(BookingManager, "countBookingsToDecide").resolves(0);
      findOne.onFirstCall().returns(query(group([])));
      findOne.onSecondCall().returns(query(null));
      expect(
        await GroupBookingManager.getGroupBookingToDecide("t1", "g1", OWN),
      ).to.equal(null);
      expect(
        await GroupBookingManager.getGroupBookingToDecide("t1", "g1", OWN),
      ).to.equal(null);
    });

    it("reads the group back after its decision without asking the state", async function () {
      sinon.stub(GroupBookingModel, "findOne").returns(query(group(["x1"])));
      const count = sinon
        .stub(BookingManager, "countBookingsToDecide")
        .resolves(1);
      await GroupBookingManager.getGroupBookingToDecide("t1", "g1", OWN, {
        decided: true,
      });
      expect(count.firstCall.args[3]).to.deep.equal({ decided: true });
    });

    it("is the administration's as every group is: under any the plain read", async function () {
      const findOne = sinon
        .stub(GroupBookingModel, "findOne")
        .returns(query(null));
      const count = sinon.stub(BookingManager, "countBookingsToDecide");
      await GroupBookingManager.getGroupBookingToDecide("t1", "g1", ANY);
      expect(findOne.firstCall.args[0]).to.deep.equal({
        tenantId: "t1",
        id: "g1",
      });
      expect(count.called).to.equal(false);
    });
  });

  describe("the location points of the start view of the map", function () {
    /** A `find` that answers no record and records its filter. */
    const findOf = (Model) =>
      sinon.stub(Model, "find").returns({ lean: async () => [] });

    it("reads every point of the tenant under any, the own under own", async function () {
      const bookables = findOf(BookableModel);
      const events = findOf(EventModel);
      await BookableManager.getLocationPoints("t1", ANY);
      await BookableManager.getLocationPoints("t1", OWN);
      await EventManager.getLocationPoints("t1", ANY);
      await EventManager.getLocationPoints("t1", OWN);
      expect(bookables.args.map(([filter]) => filter)).to.deep.equal([
        { tenantId: "t1" },
        { tenantId: "t1", ownerUserId: "u1" },
      ]);
      expect(events.args.map(([filter]) => filter)).to.deep.equal([
        { tenantId: "t1" },
        { tenantId: "t1", ownerUserId: "u1" },
      ]);
    });

    it("reads the points of the access points under any, which have no owner", async function () {
      const find = findOf(AccessPointModel);
      await AccessPointManager.getLocationPoints("t1", ANY);
      expect(find.firstCall.args[0]).to.deep.equal({ tenantId: "t1" });
      let error = null;
      try {
        await AccessPointManager.getLocationPoints("t1", OWN);
      } catch (err) {
        error = err;
      }
      expect(error?.message).to.match(/no owner key/);
    });

    it("reads no point under public", async function () {
      const find = findOf(BookableModel);
      let error = null;
      try {
        await BookableManager.getLocationPoints("t1", PUBLIC);
      } catch (err) {
        error = err;
      }
      expect(error?.message).to.match(/no record condition/);
      expect(find.called).to.equal(false);
    });
  });

  describe("MediaManager (uploadedBy)", function () {
    it("lists the library within the reach: the own uploads under own, everything for the domain", async function () {
      const query = {
        sort: () => query,
        skip: () => query,
        limit: async () => [],
      };
      const find = sinon.stub(MediaModel, "find").returns(query);
      const count = sinon.stub(MediaModel, "countDocuments").resolves(0);
      await MediaManager.getMediaList({ tenantId: "t1" }, OWN);
      await MediaManager.getMediaList({ tenantId: "t1" }, DOMAIN);
      expect(find.args.map(([filter]) => filter)).to.deep.equal([
        { tenantId: "t1", bookingIds: null, uploadedBy: "u1" },
        { tenantId: "t1", bookingIds: null },
      ]);
      expect(count.args.map(([filter]) => filter)).to.deep.equal(
        find.args.map(([filter]) => filter),
      );
    });

    it("loads a single medium with the condition under own", async function () {
      const findOne = sinon.stub(MediaModel, "findOne").resolves(null);
      expect(await MediaManager.getMedia("m1", "t1", OWN)).to.equal(null);
      expect(findOne.firstCall.args[0]).to.deep.equal({
        id: "m1",
        tenantId: "t1",
        uploadedBy: "u1",
      });
      await MediaManager.getMedia("m1", null, DOMAIN);
      expect(findOne.secondCall.args[0]).to.deep.equal({
        id: "m1",
        tenantId: null,
      });
    });
  });

  describe("TenantManager (the tenant set of the scope)", function () {
    it("lists the tenants of the set under own, all under any and for the domain, and never asks for memberships", async function () {
      const find = sinon.stub(TenantModel, "find").resolves([]);
      const memberships = sinon.stub(
        MembershipManager,
        "getMembershipsByUserID",
      );
      await TenantManager.getTenants({ ...OWN, tenantIds: ["t1", "t2"] });
      await TenantManager.getTenants(ANY);
      await TenantManager.getTenants(DOMAIN);
      expect(find.args.map(([filter]) => filter)).to.deep.equal([
        { id: { $in: ["t1", "t2"] } },
        {},
        {},
      ]);
      expect(memberships.called).to.equal(false);
    });

    it("refuses own without the tenant set", async function () {
      sinon.stub(TenantModel, "find").resolves([]);
      let error = null;
      try {
        await TenantManager.getTenants(OWN);
      } catch (err) {
        error = err;
      }
      expect(error?.message).to.match(/without the tenant set/);
    });

    it("counts under the same condition, with the supervision level", async function () {
      const count = sinon.stub(TenantModel, "countDocuments").resolves(0);
      await TenantManager.countTenants(
        { ...OWN, tenantIds: ["t1"] },
        { supervisionLevel: "pending" },
      );
      await TenantManager.countTenants(DOMAIN, { supervisionLevel: "free" });
      expect(count.args.map(([filter]) => filter)).to.deep.equal([
        { id: { $in: ["t1"] }, supervisionLevel: "pending" },
        { supervisionLevel: { $in: ["free", null] } },
      ]);
    });
  });
});

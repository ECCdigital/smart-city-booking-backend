/**
 * The assigned user of a bookable (glossary "Zugewiesener User",
 * `assignedUserId`): decides the requests for exactly the bookables
 * assigned to them - commit and reject, of a booking and of a group -
 * without `manageBookings.updateAny`, and reads the bookings of such a
 * bookable. Nobody else gains anything: not the booker over their own
 * request, not the member who created the bookable (`ownerUserId`), not
 * another member; and a bookable without an assigned user, the default,
 * behaves as before.
 *
 * At the routes, over the lifecycle harness; the conditions the real
 * managers query with are held in `authorization-managers-reach.test.js`.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  checkoutBody,
  TENANT,
  ADMIN,
  OWNER,
  OWNER_B,
  ROLE_HOLDER,
  READ_OWN_HOLDER,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");
const GroupBookingManager = require("../src/commons/data-managers/group-booking-manager");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const BookableModel = require("../src/commons/data-managers/models/bookableModel");
const BookingModel = require("../src/commons/data-managers/models/bookingModel");
const { Booking } = require("../src/commons/entities/booking/booking");

/** The assigned user of the hall: a member of the tenant without a role. */
const ASSIGNEE = "hallenwart@example.test";
/** The assigned user of another bookable. */
const OTHER_ASSIGNEE = "platzwart@example.test";
/** The member who created the hall: its `ownerUserId`, not its assigned user. */
const CREATOR = READ_OWN_HOLDER;

const free = [{ priceEur: 0, interval: { start: null, end: null } }];

/** The bookables of the cases: all free requests, so a commit confirms. */
const bookables = () => ({
  hall: bookable({
    id: "hall",
    title: "Halle",
    priceCategories: free,
    ownerUserId: CREATOR,
    assignedUserId: ASSIGNEE,
  }),
  field: bookable({
    id: "field",
    title: "Platz",
    priceCategories: free,
    assignedUserId: OTHER_ASSIGNEE,
  }),
  // A paid hall of the same assigned user, confirmed at once.
  "paid-hall": bookable({
    id: "paid-hall",
    title: "Halle (sofort)",
    autoCommitBooking: true,
    assignedUserId: ASSIGNEE,
  }),
});

const FORBIDDEN = 403;
const NOT_FOUND = 404;

describe("the assigned user of a bookable decides its requests", function () {
  let h;

  beforeEach(async function () {
    h = await installHarness({ bookables: bookables() });
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();

  /** A customer's request for one bookable. */
  async function request(bookableId, overrides) {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody(bookableId, overrides));
    expect(res.status).to.equal(200);
    h.clearEffects();
    return res.body.data.booking.id;
  }

  /** A stored group over requests that exist already. */
  async function group(bookingIds) {
    await GroupBookingManager.storeGroupBooking({
      id: "G-ASSIGNED",
      tenantId: TENANT,
      bookingIds,
      assignedUserId: CUSTOMER,
      mail: CUSTOMER,
    });
    return "G-ASSIGNED";
  }

  const commit = (id, userId) =>
    api().get(`/api/${TENANT}/bookings/${id}/commit`).set(h.as(userId));
  const reject = (id, userId, body = {}) =>
    api()
      .post(`/api/${TENANT}/bookings/${id}/reject`)
      .set(h.as(userId))
      .send(body);
  const commitGroup = (id, userId) =>
    api().post(`/api/${TENANT}/group-bookings/${id}/commit`).set(h.as(userId));
  const rejectGroup = (id, userId, body = {}) =>
    api()
      .post(`/api/${TENANT}/group-bookings/${id}/reject`)
      .set(h.as(userId))
      .send(body);

  const statusOf = (id) => h.stored(id).status;

  /**
   * Runs `act` while the administration confirms the booking between the
   * lookup of the decision and the cancellation's own read of it.
   */
  async function confirmedMeanwhile(manager, lookup, bookingId, act) {
    const read = manager[lookup];
    let confirmed = false;
    manager[lookup] = async (...args) => {
      const found = await read.apply(manager, args);
      if (!confirmed) {
        confirmed = true;
        manager[lookup] = read;
        expect((await commit(bookingId, ADMIN)).status).to.equal(200);
        expect(statusOf(bookingId)).to.equal("confirmed");
      }
      return found;
    };
    try {
      return await act();
    } finally {
      manager[lookup] = read;
    }
  }

  describe("a booking", function () {
    it("is committed by the assigned user of its bookable, with the effects of the administration's commit", async function () {
      const id = await request("hall");
      const asAssignee = await commit(id, ASSIGNEE);
      expect(asAssignee.status).to.equal(200);
      expect(asAssignee.body).to.deep.equal({
        success: true,
        data: null,
        errors: [],
      });
      expect(statusOf(id)).to.equal("confirmed");
      const effects = h.takeEffects();

      const other = await request("hall", {
        timeBegin: TIME_BEGIN + DAY,
        timeEnd: TIME_END + DAY,
      });
      expect((await commit(other, ADMIN)).status).to.equal(200);
      // The same rows, the second booking's label for the first's.
      expect(effects.map((row) => row.replace(/\bB1\b/g, "B2"))).to.deep.equal(
        h.takeEffects(),
      );
    });

    it("is rejected by the assigned user of its bookable, with the reason", async function () {
      const id = await request("hall");
      const res = await reject(id, ASSIGNEE, { reason: "Halle gesperrt" });
      expect(res.status).to.equal(200);
      expect(statusOf(id)).to.equal("rejected");
      expect(h.stored(id).cancellationRefund.cancelledByUserId).to.equal(
        ASSIGNEE,
      );
    });

    it("is not there for the assigned user of another bookable", async function () {
      const id = await request("hall");
      expect((await commit(id, OTHER_ASSIGNEE)).status).to.equal(NOT_FOUND);
      expect((await reject(id, OTHER_ASSIGNEE)).status).to.equal(NOT_FOUND);
      expect(statusOf(id)).to.equal("requested");
    });

    it("is not there for its booker: nobody decides their own request by having made it", async function () {
      const id = await request("hall");
      expect(h.stored(id).assignedUserId).to.equal(CUSTOMER);
      const res = await commit(id, CUSTOMER);
      expect(res.status).to.equal(NOT_FOUND);
      expect(res.body.code).to.equal("booking_not_found");
      expect((await reject(id, CUSTOMER)).status).to.equal(NOT_FOUND);
      expect(statusOf(id)).to.equal("requested");
    });

    it("is refused to an assigned user who is no member of the tenant, as before", async function () {
      // The owner of the second tenant is a member there alone.
      h.bookables.hall.assignedUserId = OWNER_B;
      const id = await request("hall");
      expect((await commit(id, OWNER_B)).status).to.equal(FORBIDDEN);
      expect((await reject(id, OWNER_B)).status).to.equal(FORBIDDEN);
      expect(statusOf(id)).to.equal("requested");
    });

    it("is decided by its booker where the bookable is assigned to them", async function () {
      h.bookables.hall.assignedUserId = CUSTOMER;
      const id = await request("hall");
      expect((await commit(id, CUSTOMER)).status).to.equal(200);
      expect(statusOf(id)).to.equal("confirmed");
    });

    it("is not there for the member who created the bookable, nor for a member without updateAny", async function () {
      const id = await request("hall");
      // The holder of the `own` levels created the hall (`ownerUserId`).
      expect(h.bookables.hall.ownerUserId).to.equal(CREATOR);
      expect((await commit(id, CREATOR)).status).to.equal(NOT_FOUND);
      expect((await reject(id, CREATOR)).status).to.equal(NOT_FOUND);
      expect(statusOf(id)).to.equal("requested");
    });

    it("stays every booking for the administration: updateAny, the tenant owner, the instance owner", async function () {
      for (const [index, userId] of [ROLE_HOLDER, OWNER, ADMIN].entries()) {
        const slot = {
          timeBegin: TIME_BEGIN + index * DAY,
          timeEnd: TIME_END + index * DAY,
        };
        const hall = await request("hall", slot);
        expect((await commit(hall, userId)).status, userId).to.equal(200);
        expect(statusOf(hall), userId).to.equal("confirmed");
        const field = await request("field", slot);
        expect((await reject(field, userId)).status, userId).to.equal(200);
        expect(statusOf(field), userId).to.equal("rejected");
      }
    });

    it("over two bookables is the assigned user's only when both are theirs", async function () {
      const mixed = await request("hall", {
        bookableItems: [
          { bookableId: "hall", amount: 1 },
          { bookableId: "field", amount: 1 },
        ],
      });
      expect((await commit(mixed, ASSIGNEE)).status).to.equal(NOT_FOUND);
      expect((await commit(mixed, OTHER_ASSIGNEE)).status).to.equal(NOT_FOUND);
      expect(statusOf(mixed)).to.equal("requested");

      h.bookables.field.assignedUserId = ASSIGNEE;
      expect((await commit(mixed, ASSIGNEE)).status).to.equal(200);
      expect(statusOf(mixed)).to.equal("confirmed");
    });

    it("follows the bookable as it stands, not as it was booked", async function () {
      const id = await request("hall");
      expect(JSON.stringify(h.stored(id))).to.not.include(ASSIGNEE);
      h.bookables.hall.assignedUserId = OTHER_ASSIGNEE;
      expect((await commit(id, ASSIGNEE)).status).to.equal(NOT_FOUND);
      expect((await commit(id, OTHER_ASSIGNEE)).status).to.equal(200);
    });

    it("that is decided already has left the assigned user's reach: cancelling it stays the administration's", async function () {
      const confirmed = await request("hall");
      expect((await commit(confirmed, ASSIGNEE)).status).to.equal(200);
      expect((await reject(confirmed, ASSIGNEE)).status).to.equal(NOT_FOUND);
      expect(statusOf(confirmed)).to.equal("confirmed");

      const paymentDue = await request("paid-hall");
      expect(statusOf(paymentDue)).to.equal("payment_due");
      expect(
        (await reject(paymentDue, ASSIGNEE, { refundPercentage: 0 })).status,
      ).to.equal(NOT_FOUND);
      expect(statusOf(paymentDue)).to.equal("payment_due");
      expect((await reject(paymentDue, ADMIN)).status).to.equal(200);
      expect(statusOf(paymentDue)).to.equal("cancelled");
    });

    it("that is confirmed while the assigned user rejects it stays confirmed", async function () {
      const id = await request("hall");
      const rejecting = (userId) =>
        confirmedMeanwhile(BookingManager, "getBookingToDecide", id, () =>
          reject(id, userId),
        );
      const res = await rejecting(ASSIGNEE);
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("invalid_transition");
      expect(statusOf(id)).to.equal("confirmed");

      // The administration may cancel what is confirmed, as before.
      expect((await reject(id, ADMIN)).status).to.equal(200);
      expect(statusOf(id)).to.equal("cancelled");
    });

    it("gives the assigned user no other route of the administration", async function () {
      const id = await request("hall");
      const as = (method, path, body) =>
        api()[method](`/api/${TENANT}${path}`).set(h.as(ASSIGNEE)).send(body);
      for (const [method, path] of [
        ["post", `/bookings/${id}/pay`],
        ["post", `/bookings/${id}/reinstate`],
        ["post", `/bookings/${id}/accept-withdrawal`],
        ["put", `/bookings/${id}/refund-state`],
        ["delete", `/bookings/${id}`],
      ]) {
        const res = await as(method, path, {});
        expect(res.status, `${method} ${path}`).to.equal(FORBIDDEN);
      }
      // The booking itself is the booker's and the administration's.
      expect((await as("get", `/bookings/${id}`)).status).to.equal(NOT_FOUND);
    });
  });

  describe("without an assigned user, the default", function () {
    it("a bookable leaves its requests to the administration alone", async function () {
      expect(bookable({ id: "plain" }).assignedUserId).to.equal("");
      const id = await request("free-request-room");
      for (const userId of [CUSTOMER, ASSIGNEE, CREATOR]) {
        expect((await commit(id, userId)).status, userId).to.equal(NOT_FOUND);
        expect((await reject(id, userId)).status, userId).to.equal(NOT_FOUND);
      }
      expect(statusOf(id)).to.equal("requested");
      expect((await commit(id, ROLE_HOLDER)).status).to.equal(200);
      expect(statusOf(id)).to.equal("confirmed");
    });

    it("an anonymous caller is refused as before", async function () {
      const id = await request("free-request-room");
      expect(
        (await api().get(`/api/${TENANT}/bookings/${id}/commit`)).status,
      ).to.equal(401);
      expect(
        (await api().post(`/api/${TENANT}/bookings/${id}/reject`)).status,
      ).to.equal(401);
    });
  });

  describe("a group booking", function () {
    it("is committed and rejected by the user every member's bookable is assigned to, and answered whole", async function () {
      const first = await request("hall");
      const second = await request("hall", {
        timeBegin: TIME_BEGIN + DAY,
        timeEnd: TIME_END + DAY,
      });
      const id = await group([first, second]);

      const res = await commitGroup(id, ASSIGNEE);
      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(true);
      expect(res.body.data.id).to.equal(id);
      expect(res.body.data.bookings.map((b) => b.status)).to.deep.equal([
        "confirmed",
        "confirmed",
      ]);
      expect(h.members(id).map((b) => b.status)).to.deep.equal([
        "confirmed",
        "confirmed",
      ]);
    });

    it("is rejected by the assigned user, with the reason", async function () {
      const first = await request("hall");
      const id = await group([first]);
      const res = await rejectGroup(id, ASSIGNEE, { reason: "Halle gesperrt" });
      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(true);
      expect(res.body.data.id).to.equal(id);
      expect(h.members(id).map((b) => b.status)).to.deep.equal(["rejected"]);
    });

    it("that is confirmed while the assigned user rejects it stays confirmed", async function () {
      const first = await request("hall");
      const id = await group([first]);
      const res = await confirmedMeanwhile(
        GroupBookingManager,
        "getGroupBookingToDecide",
        first,
        () => rejectGroup(id, ASSIGNEE),
      );
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("invalid_transition");
      expect(statusOf(first)).to.equal("confirmed");

      expect((await rejectGroup(id, ADMIN)).body.success).to.equal(true);
      expect(statusOf(first)).to.equal("cancelled");
    });

    it("is answered without the customer uploads: their state alone, and to whom may read it", async function () {
      for (const decide of [commitGroup, rejectGroup]) {
        for (const userId of [ASSIGNEE, ADMIN]) {
          const first = await request("hall");
          const doc = h.store.get(first);
          doc.customerUploads = [
            {
              fieldId: "proof",
              mediaId: "M-1",
              fileName: "nachweis.pdf",
              reviewedBy: ADMIN,
            },
          ];
          doc.customerUploadRequests = [
            { fieldId: "proof", requestedBy: ADMIN },
          ];
          const res = await decide(await group([first]), userId);
          expect(res.body.success, userId).to.equal(true);

          const [member] = res.body.data.bookings;
          expect(member, userId).to.not.have.property("customerUploads");
          expect(member, userId).to.not.have.property("customerUploadRequests");
          expect(member, userId).to.have.property("customerUploadState");
          if (userId === ASSIGNEE) {
            expect(member.customerUploadState).to.equal(null);
          }
          h.store.delete(first);
        }
      }
    });

    it("over two bookables, one of them assigned to somebody else, is nobody's but the administration's", async function () {
      const hall = await request("hall");
      const field = await request("field");
      const id = await group([hall, field]);

      for (const userId of [ASSIGNEE, OTHER_ASSIGNEE, CUSTOMER, CREATOR]) {
        const committed = await commitGroup(id, userId);
        expect(committed.status, userId).to.equal(NOT_FOUND);
        expect(committed.body.code, userId).to.equal("group_booking_not_found");
        expect((await rejectGroup(id, userId)).status, userId).to.equal(
          NOT_FOUND,
        );
      }
      expect(h.members(id).map((b) => b.status)).to.deep.equal([
        "requested",
        "requested",
      ]);
      expect((await commitGroup(id, ROLE_HOLDER)).status).to.equal(200);
    });

    it("is not there for its booker", async function () {
      const id = await group([await request("hall")]);
      expect(h.groups.get(id).assignedUserId).to.equal(CUSTOMER);
      expect((await commitGroup(id, CUSTOMER)).status).to.equal(NOT_FOUND);
      expect((await rejectGroup(id, CUSTOMER)).status).to.equal(NOT_FOUND);
    });

    it("keeps its refund preview, its reinstatement and its withdrawal the administration's", async function () {
      const id = await group([await request("hall")]);
      for (const userId of [ASSIGNEE, CUSTOMER]) {
        for (const route of ["accept-withdrawal", "reject-withdrawal"]) {
          expect(
            (
              await api()
                .post(`/api/${TENANT}/group-bookings/${id}/${route}`)
                .set(h.as(userId))
                .send({ reason: "[Grund]", withdrawalRequestIds: ["W-1"] })
            ).status,
            `${userId} ${route}`,
          ).to.equal(FORBIDDEN);
        }
        expect(
          (
            await api()
              .get(
                `/api/${TENANT}/group-bookings/${id}/cancellation-refund-preview`,
              )
              .set(h.as(userId))
          ).status,
          userId,
        ).to.equal(FORBIDDEN);
        expect(
          (
            await api()
              .post(`/api/${TENANT}/group-bookings/${id}/reinstate`)
              .set(h.as(userId))
          ).status,
          userId,
        ).to.equal(FORBIDDEN);
      }
      expect(
        (
          await api()
            .get(
              `/api/${TENANT}/group-bookings/${id}/cancellation-refund-preview`,
            )
            .set(h.as(ROLE_HOLDER))
        ).status,
      ).to.equal(200);
    });
  });

  describe("the bookings of a bookable (GET /bookables/:id/bookings)", function () {
    // The real manager reads, over the stored bookings and the catalogue.
    beforeEach(function () {
      BookingManager.getRelatedBookings.restore();
      sinon
        .stub(BookingModel, "find")
        .callsFake(async (filter) =>
          [...h.store.values()]
            .filter(
              (doc) =>
                doc.tenantId === filter.tenantId &&
                doc.bookableItems.some(
                  (item) =>
                    item.bookableId === filter["bookableItems.bookableId"],
                ) &&
                (filter.assignedUserId === undefined ||
                  doc.assignedUserId === filter.assignedUserId),
            )
            .map((doc) => ({ toEntity: () => new Booking(doc) })),
        );
      sinon.stub(BookableModel, "distinct").callsFake(async (field, filter) =>
        Object.values(h.bookables)
          .filter(
            (doc) =>
              doc.tenantId === filter.tenantId &&
              doc.assignedUserId === filter.assignedUserId &&
              (!filter.id || filter.id.$in.includes(doc.id)),
          )
          .map((doc) => doc[field]),
      );
    });

    const bookingsOf = (bookableId, userId) =>
      api()
        .get(`/api/${TENANT}/bookables/${bookableId}/bookings`)
        .set(h.as(userId));

    it("are the assigned user's whole, the booker's own for everybody else", async function () {
      const hall = await request("hall");
      const field = await request("field");

      const asAssignee = await bookingsOf("hall", ASSIGNEE);
      expect(asAssignee.status).to.equal(200);
      expect(asAssignee.body.map((b) => b.id)).to.deep.equal([hall]);
      // Another bookable is not theirs: their own bookings of it, none.
      expect((await bookingsOf("field", ASSIGNEE)).body).to.deep.equal([]);

      // The booker reads their own, as before.
      expect(
        (await bookingsOf("hall", CUSTOMER)).body.map((b) => b.id),
      ).to.deep.equal([hall]);
      // Another member and the member who created the hall: none.
      expect((await bookingsOf("hall", OTHER_ASSIGNEE)).body).to.deep.equal([]);
      expect((await bookingsOf("hall", CREATOR)).body).to.deep.equal([]);
      // The administration: every booking, as before.
      expect(
        (await bookingsOf("field", ROLE_HOLDER)).body.map((b) => b.id),
      ).to.deep.equal([field]);
    });

    it("are not an assigned user's who is no member of the tenant: their own, none", async function () {
      h.bookables.hall.assignedUserId = OWNER_B;
      await request("hall");
      const res = await bookingsOf("hall", OWNER_B);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal([]);
    });

    it("come to the assigned user without the refund state, as to a booker", async function () {
      const id = await request("paid-hall");
      h.store.get(id).cancellationRefund = { refundState: "open" };
      const res = await bookingsOf("paid-hall", ASSIGNEE);
      expect(res.body.map((b) => b.id)).to.deep.equal([id]);
      expect(JSON.stringify(res.body)).to.not.include("refundState");
      expect(
        JSON.stringify((await bookingsOf("paid-hall", ROLE_HOLDER)).body),
      ).to.include("refundState");
    });
  });
});

describe("the assigned user of a bookable is not told to the booker", function () {
  afterEach(function () {
    sinon.restore();
  });

  /** A booking of the hall with its bookable embedded, as a reach reads it. */
  async function populated(scope) {
    const WorkflowService = require("../src/commons/services/workflow/workflow-service");
    sinon.stub(WorkflowService, "getWorkflowStatusMap").resolves({});
    sinon.stub(WorkflowService, "resolveWorkflowStatus").returns(null);
    const hall = bookables().hall;
    sinon
      .stub(BookableManager, "getBookablesByIdsWithCustomFields")
      .resolves([hall]);
    const booking = new Booking({
      id: "x1",
      tenantId: TENANT,
      assignedUserId: CUSTOMER,
      bookableItems: [{ bookableId: "hall", amount: 1 }],
    });
    await BookingManager._populate([booking], scope);
    return { embedded: booking._populated.bookable, hall };
  }

  it("the bookable embedded in their booking comes without it", async function () {
    const { embedded, hall } = await populated({
      reach: "own",
      userId: CUSTOMER,
    });
    expect(embedded.title).to.equal("Halle");
    expect(embedded).to.not.have.property("assignedUserId");
    expect(JSON.stringify(embedded)).to.not.include(ASSIGNEE);
    // A copy: the bookable the manager read keeps its assigned user.
    expect(hall.assignedUserId).to.equal(ASSIGNEE);
  });

  it("the administration reads it with the embedded bookable", async function () {
    const { embedded } = await populated({ reach: "any", userId: ADMIN });
    expect(embedded.assignedUserId).to.equal(ASSIGNEE);
  });
});

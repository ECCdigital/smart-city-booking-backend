/**
 * The group (series) checkout books as a whole or leaves nothing behind
 * (AD-06): the members are stored one by one, so a later
 * attempt the checkout refuses - its slot was taken in the meantime - used
 * to leave the earlier members stored, without a group, their coupon
 * consumed. Now the members stored so far are taken back, in the order stored,
 * and the coupon given back, as after an admission that aborted.
 *
 * The harness answers no concurrent booking by default; here the store
 * itself is asked, so a slot that is stored is taken.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  checkoutBody,
  TENANT,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const GroupBookingManager = require("../src/commons/data-managers/group-booking-manager");
const CouponManager = require("../src/commons/data-managers/coupon-manager");
const CouponService = require("../src/commons/services/coupon-service");
const { Booking } = require("../src/commons/entities/booking/booking");
const {
  CHECKOUT_REASONS,
} = require("../src/commons/services/checkout/checkout-reasons");

const NEIGHBOUR = "nachbar@example.test";
const COUPON = "SOMMER";

describe("group checkout: booked as a whole or not at all", function () {
  this.timeout(20000);

  let h;
  /** Whether an availability read gives way to the requests running beside it. */
  let interleaved;

  beforeEach(async function () {
    interleaved = false;
    h = await installHarness({
      bookables: {
        // A room one booking takes whole, to be confirmed.
        "single-room": bookable({
          id: "single-room",
          title: "Einzelraum",
          amount: 1,
        }),
        // The same, confirmed at once and free: admitted with grant and mail.
        "single-free-room": bookable({
          id: "single-free-room",
          title: "Freier Einzelraum",
          amount: 1,
          autoCommitBooking: true,
          priceCategories: [
            { priceEur: 0, interval: { start: null, end: null } },
          ],
        }),
      },
    });
    // The bookings of a bookable in a window, read off the store.
    BookingManager.getConcurrentBookings.callsFake(
      async (bookableId, tenantId, timeBegin, timeEnd, bookingToIgnore) => {
        if (interleaved) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        return BookingManager.filterConcurrentBookings(
          [...h.store.values()]
            .filter(
              (doc) =>
                doc.tenantId === tenantId &&
                doc.bookableItems.some(
                  (item) => item.bookableId === bookableId,
                ),
            )
            .map((doc) => new Booking(JSON.parse(JSON.stringify(doc)))),
          timeBegin,
          timeEnd,
          bookingToIgnore,
        );
      },
    );
    sinon.stub(CouponManager, "getCoupon").resolves({ id: COUPON });
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const slot = (day) => ({
    timeBegin: TIME_BEGIN + day * DAY,
    timeEnd: TIME_END + day * DAY,
  });

  /** A customer's series over the given days. */
  const series = (bookableId, days, { query = "", ...overrides } = {}) =>
    h
      .api()
      .post(`/api/v2/${TENANT}/checkout/group${query}`)
      .set(h.as(CUSTOMER))
      .send({
        bookableItems: [{ bookableId, amount: 1 }],
        bookingAttempts: days.map(slot),
        name: "Erika Muster",
        mail: CUSTOMER,
        paymentProvider: "giroCockpit",
        ...overrides,
      });

  /** Somebody else holds the slot of a day; the rows of it are forgotten. */
  async function taken(bookableId, day) {
    const booking = await h.manualBooking(
      bookableId,
      {},
      { ...slot(day), name: "Norbert Nachbar", mail: NEIGHBOUR },
    );
    h.clearEffects();
    CouponService.incrementCouponUsage.resetHistory();
    return booking.id;
  }

  const mails = () => h.effects.filter((row) => row.startsWith("mail."));

  /** The v2 checkout answers a refusal with 200 and the reason. */
  function expectRefused(res) {
    expect(res.status).to.equal(200);
    expect(res.body.success).to.equal(false);
    expect(res.body.error.reason).to.equal(
      CHECKOUT_REASONS.BOOKABLE_UNAVAILABLE,
    );
  }

  it("a series whose third slot is taken stores no member and no group, sends no mail and gives the coupon back", async function () {
    const foreign = await taken("single-room", 2);

    const res = await series("single-room", [0, 1, 2], {
      couponCode: COUPON,
    });

    expectRefused(res);
    expect([...h.store.keys()]).to.deep.equal([foreign]);
    expect(h.groups.size).to.equal(0);
    expect(mails()).to.deep.equal([]);
    // Stored first to last, taken back in the same order; no effect of
    // the lifecycle ran in between.
    expect(h.takeEffects()).to.deep.equal([
      "store.save B2 requested",
      "store.save B3 requested",
      "store.remove B2",
      "store.remove B3",
    ]);
    expect(CouponService.incrementCouponUsage.callCount).to.equal(2);
    expect(
      CouponService.decrementCouponUsage.args.map(([code]) => code),
    ).to.deep.equal([COUPON, COUPON]);
  });

  it("a series whose first slot is taken has nothing to take back", async function () {
    const foreign = await taken("single-room", 0);

    const res = await series("single-room", [0, 1, 2]);

    expectRefused(res);
    expect([...h.store.keys()]).to.deep.equal([foreign]);
    expect(h.groups.size).to.equal(0);
    expect(h.takeEffects()).to.deep.equal([]);
    expect(CouponService.decrementCouponUsage.callCount).to.equal(0);
  });

  it("the slots of a refused series are free again", async function () {
    await taken("single-room", 2);
    await series("single-room", [0, 1, 2]);

    const res = await series("single-room", [0, 1]);

    expect(res.body.success).to.equal(true);
    expect(res.body.data.groupBooking.bookingIds).to.have.length(2);
  });

  it("the legacy group checkout takes the earlier members back too", async function () {
    const foreign = await taken("single-room", 2);
    const attempt = (day) => ({
      ...slot(day),
      bookableItems: [
        {
          bookableId: "single-room",
          amount: 1,
          bookable: { id: "single-room" },
        },
      ],
    });

    const res = await h
      .api()
      .post(`/api/${TENANT}/checkout/group`)
      .set(h.as(CUSTOMER))
      .send({
        bookingAttempts: [attempt(0), attempt(1), attempt(2)],
        contactData: { name: "Erika Muster", mail: CUSTOMER },
        paymentProvider: "giroCockpit",
      });

    expect(res.status).to.equal(409);
    expect([...h.store.keys()]).to.deep.equal([foreign]);
    expect(h.groups.size).to.equal(0);
    expect(mails()).to.deep.equal([]);
  });

  it("a series of three free slots stores three members and the group, the workflow event once per member and each mail once", async function () {
    const res = await series("single-free-room", [0, 1, 2]);

    expect(res.status).to.equal(200);
    const { groupBooking } = res.body.data;
    expect(groupBooking.bookingIds).to.have.length(3);
    expect(h.store.size).to.equal(3);
    expect(h.groups.size).to.equal(1);
    expect(h.takeEffects()).to.deep.equal([
      "store.save B1 confirmed",
      "store.save B2 confirmed",
      "store.save B3 confirmed",
      "access.hold B1",
      "access.hold B2",
      "access.hold B3",
      "access.provision B1",
      "access.provision B2",
      "access.provision B3",
      "workflow.onCreate B1",
      "workflow.onCreate B2",
      "workflow.onCreate B3",
      "mail.FREE_BOOKING_CONFIRMATION erika@example.test [buchungen.ics]",
      "mail.INCOMING_BOOKING stadt@example.test",
      "mail.SUPERVISOR_BOOKING_NOTIFICATION chef@example.test",
    ]);
    expect(CouponService.decrementCouponUsage.callCount).to.equal(0);
  });

  it("of two series sent at once that share a slot, one is booked and the other leaves nothing", async function () {
    // Every availability read gives way to the other request, so the two
    // checkouts run interleaved, attempt by attempt.
    interleaved = true;

    const [first, second] = await Promise.all([
      series("single-room", [2, 3, 4]),
      series("single-room", [0, 1, 2]),
    ]);

    expect([first.body.success, second.body.success].sort()).to.deep.equal([
      false,
      true,
    ]);
    const [won, lost] = first.body.success ? [first, second] : [second, first];
    expectRefused(lost);
    expect([...h.store.keys()].sort()).to.deep.equal(
      [...won.body.data.groupBooking.bookingIds].sort(),
    );
    expect(h.groups.size).to.equal(1);
    // The loser had stored two members before the shared slot refused it.
    const rows = h.effects.filter((row) => row.startsWith("store."));
    expect(rows.filter((row) => row.startsWith("store.remove"))).to.have.length(
      2,
    );
    expect(mails()).to.deep.equal([
      "mail.BOOKING_REQUEST_CONFIRMATION erika@example.test",
      "mail.INCOMING_BOOKING stadt@example.test",
      "mail.SUPERVISOR_BOOKING_NOTIFICATION chef@example.test",
    ]);
  });

  it("a group that cannot be stored takes its members back", async function () {
    GroupBookingManager.storeGroupBooking.rejects(new Error("store down"));

    const res = await series("single-room", [0, 1, 2], {
      couponCode: COUPON,
    });

    expect(res.body.success).to.equal(false);
    expect(h.store.size).to.equal(0);
    expect(h.groups.size).to.equal(0);
    expect(h.takeEffects()).to.deep.equal([
      "store.save B1 requested",
      "store.save B2 requested",
      "store.save B3 requested",
      "store.remove B1",
      "store.remove B2",
      "store.remove B3",
    ]);
    expect(CouponService.decrementCouponUsage.callCount).to.equal(3);
  });

  it("a simulated series whose third slot is taken stores nothing and takes nothing back", async function () {
    const foreign = await taken("single-room", 2);

    const res = await series("single-room", [0, 1, 2], {
      query: "?simulate=true",
      couponCode: COUPON,
    });

    expectRefused(res);
    expect([...h.store.keys()]).to.deep.equal([foreign]);
    expect(h.takeEffects()).to.deep.equal([]);
    expect(CouponService.incrementCouponUsage.callCount).to.equal(0);
    expect(CouponService.decrementCouponUsage.callCount).to.equal(0);
  });

  it("the single checkout is unchanged: stored and admitted, and refused for a taken slot without a rollback", async function () {
    const res = await h
      .api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody("single-room", slot(0)));

    expect(res.status).to.equal(200);
    expect(h.takeEffects()).to.deep.equal([
      "store.save B1 requested",
      "access.hold B1",
      "workflow.onCreate B1",
      "mail.BOOKING_REQUEST_CONFIRMATION erika@example.test",
      "mail.INCOMING_BOOKING stadt@example.test",
      "mail.SUPERVISOR_BOOKING_NOTIFICATION chef@example.test",
    ]);

    const again = await h
      .api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody("single-room", slot(0)));

    expectRefused(again);
    expect(h.store.size).to.equal(1);
    expect(h.takeEffects()).to.deep.equal([]);
    expect(CouponService.decrementCouponUsage.callCount).to.equal(0);
  });

  describe("where the database fails in between", function () {
    /** How often the coupon counts as used, by the real coupon service. */
    let used;

    beforeEach(function () {
      used = 0;
      CouponService.incrementCouponUsage.restore();
      CouponService.decrementCouponUsage.restore();
      sinon
        .stub(CouponManager, "exists")
        .callsFake(async (code) => code === COUPON);
      sinon.stub(CouponManager, "incrementCouponUsage").callsFake(async () => {
        used += 1;
        return { id: COUPON };
      });
      sinon.stub(CouponManager, "decrementCouponUsage").callsFake(async () => {
        used -= 1;
        return { id: COUPON };
      });
    });

    /** A slot of somebody else, booked without a coupon. */
    const takenByNeighbour = async (day) => {
      const booking = await h.manualBooking(
        "single-room",
        {},
        { ...slot(day), name: "Norbert Nachbar", mail: NEIGHBOUR },
      );
      h.clearEffects();
      return booking.id;
    };

    it("a member whose coupon cannot be counted is taken back with the earlier ones", async function () {
      CouponManager.incrementCouponUsage
        .onSecondCall()
        .rejects(new Error("db gone"));

      const res = await series("single-room", [0, 1, 2], {
        couponCode: COUPON,
      });

      expect(res.body.success).to.equal(false);
      expect(h.store.size).to.equal(0);
      expect(h.groups.size).to.equal(0);
      expect(mails()).to.deep.equal([]);
      expect(used).to.equal(0);
    });

    it("a single booking whose coupon cannot be counted is taken back", async function () {
      CouponManager.incrementCouponUsage.rejects(new Error("db gone"));

      const res = await h
        .api()
        .post(`/api/v2/${TENANT}/checkout`)
        .set(h.as(CUSTOMER))
        .send(checkoutBody("single-room", { ...slot(0), couponCode: COUPON }));

      expect(res.body.success).to.equal(false);
      expect(h.store.size).to.equal(0);
      expect(mails()).to.deep.equal([]);
      expect(CouponManager.decrementCouponUsage.callCount).to.equal(0);
    });

    it("a coupon use that was not counted is not given back", async function () {
      const foreign = await takenByNeighbour(2);
      // The first member's coupon cannot be looked up: it stays uncounted.
      CouponManager.exists.resetHistory();
      CouponManager.exists.onFirstCall().rejects(new Error("db gone"));

      const res = await series("single-room", [0, 1, 2], {
        couponCode: COUPON,
      });

      expectRefused(res);
      expect([...h.store.keys()]).to.deep.equal([foreign]);
      expect(CouponManager.incrementCouponUsage.callCount).to.equal(1);
      expect(used).to.equal(0);
    });

    it("a member that cannot be removed keeps its coupon use", async function () {
      const foreign = await takenByNeighbour(2);
      BookingManager.removeBooking.onFirstCall().rejects(new Error("db gone"));

      const res = await series("single-room", [0, 1, 2], {
        couponCode: COUPON,
      });

      expectRefused(res);
      const left = [...h.store.keys()].filter((id) => id !== foreign);
      expect(left).to.have.length(1);
      expect(used).to.equal(1);
    });
  });
});

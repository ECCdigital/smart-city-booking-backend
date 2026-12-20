/**
 * A slot is not booked twice by two checkouts at the same moment
 * (AD-12). The capacity checks and the write of a
 * checkout are two steps, so two checkouts that both read a slot as free
 * before either wrote both stored it. Now the checkout counts once more
 * after its write and takes its booking back where it shares the room with
 * one too many.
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
const { captureLogLines } = require("./helpers/log-lines");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const CouponManager = require("../src/commons/data-managers/coupon-manager");
const CouponService = require("../src/commons/services/coupon-service");
const {
  CustomerUploadService,
} = require("../src/commons/services/customer-upload/customer-upload-service");
const { Booking } = require("../src/commons/entities/booking/booking");
const {
  CHECKOUT_REASONS,
} = require("../src/commons/services/checkout/checkout-reasons");

const NEIGHBOUR = "nachbar@example.test";
const COUPON = "SOMMER";

describe("checkout: a slot booked at the same moment", function () {
  this.timeout(20000);

  let h;
  /**
   * How many availability reads are held until all of them have arrived:
   * so many checkouts read the slot before any of them writes.
   */
  let readingTogether;
  let waiting;
  /** How many availability reads still answer as before the neighbour stored. */
  let staleReads;

  beforeEach(async function () {
    readingTogether = 0;
    waiting = [];
    staleReads = 0;
    h = await installHarness({
      bookables: {
        // A room one booking takes whole, to be confirmed.
        "single-room": bookable({
          id: "single-room",
          title: "Einzelraum",
          amount: 1,
        }),
        // A room two bookings share.
        "double-room": bookable({
          id: "double-room",
          title: "Doppelraum",
          amount: 2,
        }),
        // A store of three units, one booking may hold several.
        "three-units": bookable({
          id: "three-units",
          title: "Lager",
          amount: 3,
        }),
      },
    });
    // The bookings of a bookable in a window, read off the store.
    BookingManager.getConcurrentBookings.callsFake(
      async (bookableId, tenantId, timeBegin, timeEnd, bookingToIgnore) => {
        if (staleReads > 0) {
          staleReads -= 1;
          return [];
        }
        if (readingTogether > 0) {
          const arrived = new Promise((resolve) => waiting.push(resolve));
          if (waiting.length === readingTogether) {
            readingTogether = 0;
            waiting.splice(0).forEach((resolve) => resolve());
          }
          await arrived;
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

  /** A customer's checkout of a day. */
  const checkout = (bookableId, day = 0, overrides = {}) =>
    h
      .api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody(bookableId, { ...slot(day), ...overrides }));

  /** A customer's series over the given days. */
  const series = (bookableId, days) =>
    h
      .api()
      .post(`/api/v2/${TENANT}/checkout/group`)
      .set(h.as(CUSTOMER))
      .send({
        bookableItems: [{ bookableId, amount: 1 }],
        bookingAttempts: days.map(slot),
        name: "Erika Muster",
        mail: CUSTOMER,
        paymentProvider: "giroCockpit",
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

  /** The stored bookings of a bookable by the begin of their slot. */
  const perSlot = (bookableId) => {
    const counts = new Map();
    for (const doc of h.store.values()) {
      if (doc.bookableItems.some((item) => item.bookableId === bookableId)) {
        counts.set(doc.timeBegin, (counts.get(doc.timeBegin) || 0) + 1);
      }
    }
    return [...counts.values()];
  };

  /** The v2 checkout answers a refusal with 200 and the reason. */
  function expectRefused(res) {
    expect(res.status).to.equal(200);
    expect(res.body.success).to.equal(false);
    expect(res.body.error.reason).to.equal(
      CHECKOUT_REASONS.BOOKABLE_UNAVAILABLE,
    );
  }

  it("a checkout whose slot was stored between its check and its write is taken back", async function () {
    const foreign = await taken("single-room", 0);
    // The checks before the write still read the slot as free.
    staleReads = 1;

    const res = await checkout("single-room", 0, { couponCode: COUPON });

    expectRefused(res);
    expect(res.body.error.params).to.include({
      bookableId: "single-room",
      bookedAtTheSameTime: true,
    });
    expect([...h.store.keys()]).to.deep.equal([foreign]);
    // Stored and removed, and nothing of the lifecycle in between.
    expect(h.takeEffects()).to.deep.equal([
      "store.save B2 requested",
      "store.remove B2",
    ]);
    expect(mails()).to.deep.equal([]);
    expect(CouponService.incrementCouponUsage.callCount).to.equal(0);
    expect(CouponService.decrementCouponUsage.callCount).to.equal(0);
  });

  it("of two checkouts sent at once for one slot, at most one is booked", async function () {
    readingTogether = 2;

    const answers = await Promise.all([
      checkout("single-room"),
      checkout("single-room"),
    ]);

    // Both read the slot as free and both stored.
    expect(
      h.effects.filter((row) => row.startsWith("store.save")),
    ).to.have.length(2);
    const booked = answers.filter((res) => res.body.success === true);
    expect(booked.length).to.be.at.most(1);
    answers
      .filter((res) => res.body.success !== true)
      .forEach((res) => expectRefused(res));
    expect(h.store.size).to.equal(booked.length);
  });

  it("of three checkouts sent at once for a room of two, at most two are booked", async function () {
    readingTogether = 3;

    const answers = await Promise.all([
      checkout("double-room"),
      checkout("double-room"),
      checkout("double-room"),
    ]);

    const booked = answers.filter((res) => res.body.success === true);
    expect(booked.length).to.be.at.most(2);
    expect(h.store.size).to.equal(booked.length);
  });

  it("of two series sent at once for the same days, no slot is booked twice", async function () {
    // The first appointment of each series is read before either is stored.
    readingTogether = 2;

    await Promise.all([
      series("single-room", [0, 1, 2]),
      series("single-room", [0, 1, 2]),
    ]);

    expect(perSlot("single-room").every((count) => count === 1)).to.equal(true);
  });

  it("a checkout whose second count fails is taken back, and the failure is the one answered", async function () {
    // The checks before the write read the slot, the count after it fails.
    const read = BookingManager.getConcurrentBookings;
    const asked = [];
    read.onCall(read.callCount + 1).callsFake(async () => {
      asked.push("second count");
      throw new Error("the database is gone");
    });

    const res = await checkout("single-room", 0, { couponCode: COUPON });

    expect(asked).to.deep.equal(["second count"]);
    expect(res.body.success).to.equal(false);
    expect(res.body.error.reason).to.equal(CHECKOUT_REASONS.UNKNOWN);
    expect(h.store.size).to.equal(0);
    expect(h.takeEffects()).to.deep.equal([
      "store.save B1 requested",
      "store.remove B1",
    ]);
    expect(CouponService.incrementCouponUsage.callCount).to.equal(0);
    expect(CouponService.decrementCouponUsage.callCount).to.equal(0);

    // The slot is free for the next attempt.
    expect((await checkout("single-room")).body.success).to.equal(true);
  });

  it("a booking that cannot be removed is not logged as taken back", async function () {
    const linesOf = async (day) => {
      const log = captureLogLines();
      try {
        await taken("single-room", day);
        // The check before the write still reads the slot as free.
        staleReads = 1;
        expectRefused(await checkout("single-room", day));
      } finally {
        log.stop();
      }
      return {
        takenBack: log.lines.filter((line) => /taken back/.test(line.msg)),
        failed: log.lines.filter(
          (line) => line.log_event === "booking.rollback",
        ),
      };
    };

    const removed = await linesOf(0);
    expect(removed.takenBack).to.have.length(1);
    expect(removed.failed).to.deep.equal([]);

    BookingManager.removeBooking.rejects(new Error("the database is gone"));
    const kept = await linesOf(1);
    expect(kept.takenBack).to.deep.equal([]);
    expect(kept.failed).to.have.length(1);
    expect(kept.failed[0]).to.include({ rollback_step: "booking" });
  });

  it("the customer uploads go only with the booking: one that cannot be removed keeps them", async function () {
    const release = sinon.stub(CustomerUploadService, "releaseAll").resolves();

    await taken("single-room", 0);
    staleReads = 1;
    expectRefused(await checkout("single-room", 0));
    expect(release.callCount).to.equal(1);

    release.resetHistory();
    BookingManager.removeBooking.rejects(new Error("the database is gone"));
    await taken("single-room", 1);
    staleReads = 1;
    expectRefused(await checkout("single-room", 1));
    expect(release.callCount).to.equal(0);
  });

  it("two positions of one bookable count together: two such checkouts do not share a store of three", async function () {
    const twoPositions = {
      bookableItems: [
        { bookableId: "three-units", amount: 1 },
        { bookableId: "three-units", amount: 1 },
      ],
    };
    // Two units of the three are held by the neighbour's two positions.
    await taken("three-units", 0);
    const [first] = [...h.store.values()];
    first.bookableItems = [
      { ...first.bookableItems[0], amount: 1 },
      { ...first.bookableItems[0], amount: 1 },
    ];

    // Both positions were still read as free before the write.
    staleReads = 2;
    const res = await checkout("three-units", 0, twoPositions);

    expectRefused(res);
    expect(h.store.size).to.equal(1);
  });

  it("a lone booking of two positions that fit stays", async function () {
    const res = await checkout("three-units", 0, {
      bookableItems: [
        { bookableId: "three-units", amount: 1 },
        { bookableId: "three-units", amount: 1 },
      ],
    });

    expect(res.body.success).to.equal(true);
    expect(h.store.size).to.equal(1);
  });

  it("a free slot is booked as before", async function () {
    const res = await checkout("single-room", 0, { couponCode: COUPON });

    expect(res.body.success).to.equal(true);
    expect(h.store.size).to.equal(1);
    expect(
      h.takeEffects().filter((row) => row.startsWith("store.remove")),
    ).to.deep.equal([]);
    expect(CouponService.incrementCouponUsage.callCount).to.equal(1);
  });

  it("the administration's manual booking over a taken slot stays", async function () {
    await taken("single-room", 0);

    const booking = await h.manualBooking(
      "single-room",
      {},
      { ...slot(0), name: "Erika Muster", mail: CUSTOMER },
    );

    expect(h.store.has(booking.id)).to.equal(true);
    expect(h.store.size).to.equal(2);
  });

  it("a simulated checkout stores and counts nothing", async function () {
    const res = await h
      .api()
      .post(`/api/v2/${TENANT}/checkout?simulate=true`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody("single-room", slot(0)));

    expect(res.body.success).to.equal(true);
    expect(h.store.size).to.equal(0);
    expect(BookingManager.getConcurrentBookings.callCount).to.equal(1);
  });
});

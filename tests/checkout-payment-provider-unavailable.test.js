/**
 * A checkout whose payment provider is not available
 * (ECCdigital/tickets#1731): where the booking is to be paid at once, the
 * checkout refuses before anything is stored, so no booking occupies the
 * period and the customer books it with another provider right away.
 *
 * The routes run for real over the lifecycle harness; the rows of
 * `takeEffects` show every store write, one taken back included.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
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
const PaymentUtils = require("../src/commons/utilities/payment-utils");
const {
  CustomerUploadService,
} = require("../src/commons/services/customer-upload/customer-upload-service");

const UNAVAILABLE = "checkout.payment_provider_unavailable";

describe("a checkout with a payment provider that is not available", function () {
  this.timeout(20000);

  let h;
  let log;

  beforeEach(async function () {
    h = await installHarness();
    log = captureLogLines();
  });

  afterEach(async function () {
    log.stop();
    sinon.restore();
    await h.close();
  });

  const linesOf = (logEvent) =>
    log.lines.filter((line) => line.log_event === logEvent);

  /** The tenant switches a payment application off. */
  const switchOff = (id) => {
    h.tenant.applications = h.tenant.applications.map((app) =>
      app.id === id ? { ...app, active: false } : app,
    );
  };

  const post = (path, body) =>
    h.api().post(path).set(h.as(CUSTOMER)).send(body);

  const checkout = (bookableId, overrides) =>
    post(`/api/v2/${TENANT}/checkout`, checkoutBody(bookableId, overrides));

  /** A series of dates, by default three in a row. */
  const groupCheckout = (bookableId, { days = [0, 1, 2], ...overrides } = {}) =>
    post(`/api/v2/${TENANT}/checkout/group`, {
      bookableItems: [{ bookableId, amount: 1 }],
      bookingAttempts: days.map((day) => ({
        timeBegin: TIME_BEGIN + day * DAY,
        timeEnd: TIME_END + day * DAY,
      })),
      name: "Erika Muster",
      mail: CUSTOMER,
      paymentProvider: "giroCockpit",
      ...overrides,
    });

  function expectNothingStored() {
    expect(h.takeEffects()).to.deep.equal([]);
    expect(h.store.size).to.equal(0);
    expect(h.groups.size).to.equal(0);
    expect(CouponService.incrementCouponUsage.called).to.equal(false);
  }

  describe("a single booking", function () {
    it("is refused without a booking number, and nothing is stored", async function () {
      switchOff("giroCockpit");

      const res = await checkout("auto-room", { checkoutId: "01off" });

      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({
        success: false,
        checkoutId: "01off",
        error: {
          reason: UNAVAILABLE,
          checkType: null,
          params: { paymentProvider: "giroCockpit" },
        },
      });
      expectNothingStored();
    });

    it("stands in the log as one refused checkout, without a payment start", async function () {
      switchOff("giroCockpit");

      await checkout("auto-room", { checkoutId: "01off" });

      const lines = linesOf("checkout.complete");
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        level: 30,
        result: "rejected",
        reason: UNAVAILABLE,
        checkout_id: "01off",
      });
      expect(linesOf("payment.start")).to.deep.equal([]);
    });

    it("consumes no coupon", async function () {
      sinon.stub(CouponManager, "getCoupon").callsFake(async () => ({
        id: "SOMMER",
        type: "percentage",
        discount: 50,
      }));
      switchOff("giroCockpit");

      const res = await checkout("auto-room", { couponCode: "SOMMER" });

      expect(res.body.error.reason).to.equal(UNAVAILABLE);
      expectNothingStored();
    });

    it("the same period is booked with another provider right after", async function () {
      h.bookables["auto-room"].amount = 1;
      BookingManager.getConcurrentBookings.callsFake(async () =>
        Promise.all(
          [...h.store.keys()].map((id) =>
            BookingManager.getBooking(id, TENANT, { reach: "domain" }),
          ),
        ),
      );
      switchOff("giroCockpit");

      const refused = await checkout("auto-room");
      const booked = await checkout("auto-room", {
        paymentProvider: "invoice",
      });
      const third = await checkout("auto-room", { paymentProvider: "invoice" });

      expect(refused.body.error.reason).to.equal(UNAVAILABLE);
      expect(booked.body.success, booked.text).to.equal(true);
      expect(booked.body.data.payment.provider).to.equal("invoice");
      expect(h.store.size).to.equal(1);
      // The period holds one booking only.
      expect(third.body.error.reason).to.equal("checkout.bookable_unavailable");
    });

    for (const [what, paymentProvider] of [
      ["an unknown", "payByMagic"],
      ["no", undefined],
      ["an empty", ""],
    ]) {
      it(`${what} provider is refused the same`, async function () {
        const res = await checkout("auto-room", { paymentProvider });

        expect(res.body.error).to.deep.equal({
          reason: UNAVAILABLE,
          checkType: null,
          params: { paymentProvider: paymentProvider || null },
        });
        expectNothingStored();
      });
    }

    it("the invoice switched off is not available, rather than not permitted", async function () {
      PaymentUtils.checkInvoicePermission.restore();
      switchOff("invoice");

      const res = await checkout("auto-room", { paymentProvider: "invoice" });

      expect(res.body.error.reason).to.equal(UNAVAILABLE);
      expectNothingStored();
    });

    it("is refused at the legacy checkout too, with 409 and the reason", async function () {
      switchOff("giroCockpit");

      const res = await post(
        `/api/${TENANT}/checkout`,
        checkoutBody("auto-room"),
      );

      expect(res.status).to.equal(409);
      expect(res.text).to.equal(UNAVAILABLE);
      expectNothingStored();
    });
  });

  describe("goes on as before", function () {
    beforeEach(function () {
      switchOff("giroCockpit");
    });

    it("a free booking is made", async function () {
      const res = await checkout("free-room");

      expect(res.body.success, res.text).to.equal(true);
      expect(res.body.data.payment).to.equal(null);
      expect(h.stored(res.body.data.booking.id).status).to.equal("confirmed");
    });

    it("a request, paid after its approval, is made", async function () {
      const res = await checkout("room");

      expect(res.body.success, res.text).to.equal(true);
      expect(h.stored(res.body.data.booking.id).status).to.equal("requested");
    });

    it("a series of requests is made", async function () {
      const res = await groupCheckout("room");

      expect(res.body.success, res.text).to.equal(true);
      expect(h.store.size).to.equal(3);
    });

    it("a free series is made", async function () {
      const res = await groupCheckout("free-room");

      expect(res.body.success, res.text).to.equal(true);
      expect(h.store.size).to.equal(3);
    });

    it("a manual booking of the administration is made", async function () {
      const booking = await h.manualBooking("auto-room", {
        isCommitted: true,
      });

      expect(h.stored(booking.id).status).to.equal("payment_due");
    });
  });

  describe("a series", function () {
    it("is refused without booking numbers, and neither a date nor the series is stored", async function () {
      switchOff("giroCockpit");

      const res = await groupCheckout("auto-room", { checkoutId: "01series" });

      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({
        success: false,
        checkoutId: "01series",
        error: {
          reason: UNAVAILABLE,
          checkType: null,
          params: { paymentProvider: "giroCockpit" },
        },
      });
      expectNothingStored();
    });

    it("no provider is refused the same", async function () {
      const res = await groupCheckout("auto-room", {
        paymentProvider: undefined,
      });

      expect(res.body.error).to.deep.equal({
        reason: UNAVAILABLE,
        checkType: null,
        params: { paymentProvider: null },
      });
      expectNothingStored();
    });

    it("a date that cannot be booked is named, with its place among the dates, and nothing is stored", async function () {
      switchOff("giroCockpit");
      BookingManager.getConcurrentBookings.callsFake(
        async (bookableId, tenantId, timeBegin) => {
          if (timeBegin !== TIME_BEGIN + DAY) return [];
          throw new Error("the second date");
        },
      );

      const res = await groupCheckout("auto-room");

      expect(res.body.success).to.equal(false);
      expect(linesOf("checkout.complete")).to.have.length(1);
      expect(linesOf("checkout.complete")[0].attempt_index).to.equal(1);
      expectNothingStored();
    });

    it("the refusal stands in the log once, and no payment start", async function () {
      switchOff("giroCockpit");

      await groupCheckout("auto-room", { checkoutId: "01series" });

      const lines = linesOf("checkout.complete");
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        result: "rejected",
        reason: UNAVAILABLE,
        checkout_id: "01series",
      });
      expect(linesOf("payment.start")).to.deep.equal([]);
    });

    it("a series of a free and a priced date, which is never paid at once, is refused for its states as with a provider, and no date stays", async function () {
      const days = [0, 1, 2, 3, 4, 5, 6];
      const sunday = days.find(
        (day) => new Date(TIME_BEGIN + day * DAY).getDay() === 0,
      );
      const mixed = { days: [sunday, sunday + 1] };
      const withProvider = await groupCheckout("weekend-free-room", mixed);
      switchOff("giroCockpit");

      const res = await groupCheckout("weekend-free-room", mixed);

      expect(withProvider.body.success).to.equal(false);
      expect(res.body.error).to.deep.equal(withProvider.body.error);
      expect(h.store.size).to.equal(0);
      expect(h.groups.size).to.equal(0);
    });

    it("whose dates are to be paid at once only after the pre-check is refused, and neither a date nor the series stays (ECCdigital/tickets#1779)", async function () {
      switchOff("giroCockpit");
      // The bookable is switched to automatic confirmation between the
      // pre-check, which finds requests, and the storing of the dates.
      const checkAtGroupCheckout = CustomerUploadService.checkAtGroupCheckout;
      sinon
        .stub(CustomerUploadService, "checkAtGroupCheckout")
        .callsFake(async (...args) => {
          h.bookables.room.autoCommitBooking = true;
          return checkAtGroupCheckout.apply(CustomerUploadService, args);
        });

      const res = await groupCheckout("room", { checkoutId: "01flip" });

      expect(CustomerUploadService.checkAtGroupCheckout.called).to.equal(true);
      expect(res.body).to.deep.equal({
        success: false,
        checkoutId: "01flip",
        error: {
          reason: UNAVAILABLE,
          checkType: null,
          params: { paymentProvider: "giroCockpit" },
        },
      });
      expect(h.store.size).to.equal(0);
      expect(h.groups.size).to.equal(0);
      expect(linesOf("payment.start")).to.deep.equal([]);
    });

    it("the same dates are booked with another provider right after", async function () {
      switchOff("giroCockpit");

      await groupCheckout("auto-room");
      const res = await groupCheckout("auto-room", {
        paymentProvider: "invoice",
      });

      expect(res.body.success, res.text).to.equal(true);
      expect(res.body.data.groupBooking.bookingIds).to.have.length(3);
      expect(res.body.data.payment.provider).to.equal("invoice");
      expect(h.store.size).to.equal(3);
    });
  });
});

/**
 * The answers of a failed v2 checkout (ECCdigital/tickets#1516): a refusal
 * raised as a plain `BaseError` keeps its cause as a code of its own, an
 * unexpected error is `checkout.unknown` and stands in the log with `err`,
 * resolving the checkout fails like the rest of it - never with a 500 -,
 * every failed answer names its `checkoutId`, and a payment that cannot
 * start after the booking was made names the booking, but never the
 * provider's own message. The routes run for real over the lifecycle
 * harness; the lines are caught as objects.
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
const UserManager = require("../src/commons/data-managers/user-manager");
const CheckoutController = require("../src/platform/api/v2/controllers/checkout.controller");
const {
  CHECKOUT_REASONS,
  REASON_BY_ERROR_CODE,
} = require("../src/commons/services/checkout/checkout-reasons");
const { CheckoutError } = require("../src/errors/CheckoutError");
const { BaseError, ConflictError } = require("../src/errors/BaseError");
const { ValidationError } = require("../src/errors/ValidationError");

/** What the harness' payment provider fails with. */
const PROVIDER_MESSAGE = "payment.createPayment failed";

describe("the answers of a failed v2 checkout", function () {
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

  const post = (path, body, userId) => {
    let req = h.api().post(path);
    if (userId) req = req.set(h.as(userId));
    return req.send(body);
  };

  const groupBody = (bookableId, overrides = {}) => ({
    bookableItems: [{ bookableId, amount: 1 }],
    bookingAttempts: [
      { timeBegin: TIME_BEGIN, timeEnd: TIME_END },
      { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_END + DAY },
    ],
    name: "Erika Muster",
    mail: CUSTOMER,
    paymentProvider: "giroCockpit",
    ...overrides,
  });

  describe("_toCheckoutError: a refusal raised as a plain BaseError", function () {
    it("keeps its cause as the checkout's own code for every code it maps", function () {
      for (const [code, reason] of Object.entries(REASON_BY_ERROR_CODE)) {
        const answer = CheckoutController._toCheckoutError(
          new BaseError(code, 400, { bookableId: "room" }),
        );

        expect(answer, code).to.be.instanceOf(CheckoutError);
        expect(answer.reason, code).to.equal(reason);
        expect(answer.reason, code).not.to.equal(CHECKOUT_REASONS.UNKNOWN);
        expect(answer.params, code).to.deep.include({ bookableId: "room" });
      }
    });

    it("a booking whose data its schema refuses is checkout.bad_request, with the fields refused", function () {
      const errors = [{ field: "mail", code: "INVALID_FORMAT", params: {} }];

      const answer = CheckoutController._toCheckoutError(
        new ValidationError(errors),
      );

      expect(answer.reason).to.equal(CHECKOUT_REASONS.BAD_REQUEST);
      expect(answer.params).to.deep.equal({ errors });
    });

    it("a BaseError that names a reason itself keeps it", function () {
      const coupon = Object.assign(new BaseError("coupon_expired", 400), {
        reason: "coupon.expired",
      });

      expect(CheckoutController._toCheckoutError(coupon).reason).to.equal(
        "coupon.expired",
      );
    });

    it("any other BaseError is checkout.unknown, its params kept back", function () {
      const answer = CheckoutController._toCheckoutError(
        new ConflictError("invalid_transition", { from: "x", to: "y" }),
      );

      expect(answer.reason).to.equal(CHECKOUT_REASONS.UNKNOWN);
      expect(answer.params).to.deep.equal({});
    });
  });

  describe("at the checkout", function () {
    it("a malformed address is checkout.bad_request, with the checkout id", async function () {
      const res = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("room", {
          checkoutId: "01lost-cause",
          mail: "not an address",
        }),
      );

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(false);
      expect(res.body.checkoutId).to.equal("01lost-cause");
      expect(res.body.error.reason).to.equal(CHECKOUT_REASONS.BAD_REQUEST);
      expect(res.body.error.params.errors[0]).to.include({ field: "mail" });

      const [line] = linesOf("checkout.complete");
      expect(line).to.include({
        result: "rejected",
        reason: CHECKOUT_REASONS.BAD_REQUEST,
        checkout_id: "01lost-cause",
      });
    });

    it("an unexpected error is checkout.unknown, with no params, and stands in the log with err", async function () {
      BookingManager.storeBooking.rejects(
        new BaseError("something_odd", 500, { secret: "internal" }),
      );

      const res = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("room", { checkoutId: "01odd" }),
      );

      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({
        success: false,
        checkoutId: "01odd",
        error: {
          reason: CHECKOUT_REASONS.UNKNOWN,
          checkType: null,
          params: {},
        },
      });

      const lines = linesOf("checkout.complete");
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        level: 50,
        result: "failed",
        checkout_id: "01odd",
        err_code: "something_odd",
      });
    });
  });

  describe("resolving the checkout fails like the rest of it, never with a 500", function () {
    beforeEach(function () {
      UserManager.getRawUser.rejects(new Error("connection lost"));
    });

    /** A failed answer with a new checkout id, and the line naming it. */
    const expectUnknownWithNewId = (res, logEvent) => {
      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(false);
      expect(res.body.error.reason).to.equal(CHECKOUT_REASONS.UNKNOWN);
      expect(res.body.checkoutId).to.be.a("string").and.match(/^01/);

      const lines = linesOf(logEvent);
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        level: 50,
        result: "failed",
        checkout_id: res.body.checkoutId,
        err_message: "connection lost",
      });
    };

    it("validate", async function () {
      const res = await post(
        `/api/v2/${TENANT}/checkout/validate/room`,
        { start: TIME_BEGIN, end: TIME_END, amount: 1 },
        CUSTOMER,
      );

      expectUnknownWithNewId(res, "checkout.validate");
      expect(res.body.checkoutIdGenerated).to.equal(true);
    });

    it("validate-group", async function () {
      const res = await post(
        `/api/v2/${TENANT}/checkout/validate-group`,
        groupBody("room"),
        CUSTOMER,
      );

      expectUnknownWithNewId(res, "checkout.validate");
      expect(res.body.checkoutIdGenerated).to.equal(true);
    });

    it("complete", async function () {
      const res = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("room"),
        CUSTOMER,
      );

      expectUnknownWithNewId(res, "checkout.complete");
    });

    it("group-complete", async function () {
      const res = await post(
        `/api/v2/${TENANT}/checkout/group`,
        groupBody("room"),
        CUSTOMER,
      );

      expectUnknownWithNewId(res, "checkout.complete");
    });
  });

  describe("a group checkout refused", function () {
    it("names its checkout id", async function () {
      const res = await post(`/api/v2/${TENANT}/checkout/group`, {
        ...groupBody("room"),
        checkoutId: "01group",
        bookingAttempts: [],
      });

      expect(res.status).to.equal(200);
      expect(res.body.checkoutId).to.equal("01group");
      expect(res.body.error.reason).to.equal(
        CHECKOUT_REASONS.BOOKING_ATTEMPTS_MISSING,
      );
    });
  });

  describe("a payment that cannot start after the booking was made", function () {
    const failPayment = () => h.failing.add("payment.createPayment");

    it("payment_failed names the booking and the checkout id, never the provider's message", async function () {
      failPayment();

      const res = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("auto-room", { checkoutId: "01paid-not" }),
        CUSTOMER,
      );

      expect(res.status).to.equal(200);
      const [bookingId] = [...h.store.keys()];
      expect(res.body).to.deep.equal({
        success: false,
        checkoutId: "01paid-not",
        error: {
          reason: CHECKOUT_REASONS.PAYMENT_FAILED,
          checkType: null,
          params: { paymentProvider: "giroCockpit", bookingId },
        },
      });

      // The provider's message stands in the line, not in the answer.
      const [line] = linesOf("payment.start");
      expect(line).to.include({ result: "failed", reason: "payment_failed" });
      expect(line.err_message).to.equal(PROVIDER_MESSAGE);
      expect(JSON.stringify(res.body)).not.to.include(PROVIDER_MESSAGE);
    });

    it("payment_provider_unavailable names no booking where the provider is switched off: none was made", async function () {
      h.tenant.applications = [
        { type: "payment", id: "giroCockpit", active: false },
      ];

      const res = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("auto-room", { checkoutId: "01switched-off" }),
        CUSTOMER,
      );

      expect(res.body.checkoutId).to.equal("01switched-off");
      expect(res.body.error.reason).to.equal(
        CHECKOUT_REASONS.PAYMENT_PROVIDER_UNAVAILABLE,
      );
      expect(res.body.error.params).not.to.have.property("bookingId");
      expect(h.store.size).to.equal(0);
    });

    it("payment_provider_unavailable names the booking where the provider goes only after it was made", async function () {
      // The tenant's application is active when the checkout asks for it.
      h.payment.available = false;

      const res = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("auto-room", { checkoutId: "01no-provider" }),
        CUSTOMER,
      );

      const [bookingId] = [...h.store.keys()];
      expect(res.body.checkoutId).to.equal("01no-provider");
      expect(res.body.error.reason).to.equal(
        CHECKOUT_REASONS.PAYMENT_PROVIDER_UNAVAILABLE,
      );
      expect(res.body.error.params.bookingId).to.equal(bookingId);
    });

    it("locker_unavailable names the booking", async function () {
      h.failing.add("access.refreshHolds");

      const res = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("auto-room", { checkoutId: "01no-locker" }),
        CUSTOMER,
      );

      const [bookingId] = [...h.store.keys()];
      expect(res.body.checkoutId).to.equal("01no-locker");
      expect(res.body.error.reason).to.equal(
        CHECKOUT_REASONS.LOCKER_UNAVAILABLE,
      );
      expect(res.body.error.params.bookingId).to.equal(bookingId);
    });

    it("a group names its bookings and the checkout id, never the provider's message", async function () {
      failPayment();

      const res = await post(
        `/api/v2/${TENANT}/checkout/group`,
        groupBody("auto-room", { checkoutId: "01group-paid-not" }),
        CUSTOMER,
      );

      expect(res.status).to.equal(200);
      expect(res.body.checkoutId).to.equal("01group-paid-not");
      expect(res.body.error.reason).to.equal(CHECKOUT_REASONS.PAYMENT_FAILED);
      expect(res.body.error.params).to.deep.equal({
        paymentProvider: "giroCockpit",
        bookingIds: [...h.store.keys()],
      });
    });
  });
});

/**
 * The checkout events of the log standard (ECCdigital/tickets#1451):
 * `checkout.validate` only where a check refuses, `checkout.complete` once
 * for every real checkout and every simulation, the same lines for v1 and
 * v2. `reason` is the code the API gives the frontend; a technical failure
 * is `failed` on error, never `rejected`. The routes run for real over the
 * lifecycle harness; the lines are caught as objects.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  checkoutBody,
  TENANT,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");

const HOUR = 60 * 60 * 1000;
const { captureLogLines } = require("./helpers/log-lines");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const IfbsApiClient = require("../src/commons/services/access/clients/ifbs-api-client");
const PaymentUtils = require("../src/commons/utilities/payment-utils");
const CouponManager = require("../src/commons/data-managers/coupon-manager");
const { Coupon } = require("../src/commons/entities/coupon/coupon");
const { personHash } = require("../src/middleware/log-hash");

const HASH_KEY = "checkout-log-test-key";

describe("checkout events in the log", function () {
  this.timeout(20000);

  let h;
  let log;
  let secretBefore;

  beforeEach(async function () {
    secretBefore = process.env.LOG_HASH_SECRET;
    process.env.LOG_HASH_SECRET = HASH_KEY;
    h = await installHarness({
      bookables: {
        // At most one hour: the two hours of TIME_BEGIN..TIME_END are too long.
        "short-room": bookable({
          id: "short-room",
          title: "Kurzer Raum",
          maxBookingDuration: 1,
        }),
        // Bookable only with a lead time of about two years, around the clock.
        "lead-room": bookable({
          id: "lead-room",
          title: "Raum mit Vorlauf",
          preparationLeadTimeMinutes: 1000000,
          serviceHours: [
            {
              weekdays: [0, 1, 2, 3, 4, 5, 6],
              startTime: "00:00",
              endTime: "23:59",
            },
          ],
        }),
        // A bike box priced and counted by iFBS.
        "ifbs-box": bookable({
          id: "ifbs-box",
          title: "Fahrradbox",
          externalProviders: [
            {
              provider: "ifbs",
              active: true,
              handles: ["availability"],
              config: { locationId: "L1" },
            },
          ],
        }),
      },
    });
    log = captureLogLines();
  });

  afterEach(async function () {
    log.stop();
    sinon.restore();
    await h.close();
    if (secretBefore === undefined) delete process.env.LOG_HASH_SECRET;
    else process.env.LOG_HASH_SECRET = secretBefore;
  });

  const linesOf = (logEvent) =>
    log.lines.filter((line) => line.log_event === logEvent);

  /** The fields of a line that say what happened, without its time and ids. */
  const gist = (line) =>
    Object.fromEntries(
      [
        "log_event",
        "level",
        "tenant_id",
        "result",
        "reason",
        "bookable_id",
        "checkout_id",
        "user_hash",
        "attempt_index",
        "simulate",
        "coupon_code",
      ]
        .filter((field) => field in line)
        .map((field) => [field, line[field]]),
    );

  const post = (path, body, userId) => {
    let req = h.api().post(path);
    if (userId) req = req.set(h.as(userId));
    return req.send(body);
  };

  describe("checkout.validate", function () {
    it("a booking over the longest duration: one rejected line, the same for v1 and v2", async function () {
      const v2 = await post(
        `/api/v2/${TENANT}/checkout/validate/short-room`,
        {
          checkoutId: "cid-1",
          start: TIME_BEGIN,
          end: TIME_END,
          amount: 1,
        },
        CUSTOMER,
      );
      expect(v2.body.success).to.equal(false);
      const v2Lines = linesOf("checkout.validate");
      expect(v2Lines).to.have.length(1);

      log.lines.length = 0;
      const v1 = await post(
        `/api/${TENANT}/checkout/validateItem`,
        {
          checkoutId: "cid-1",
          bookableId: "short-room",
          timeBegin: TIME_BEGIN,
          timeEnd: TIME_END,
          amount: 1,
        },
        CUSTOMER,
      );
      expect(v1.status).to.equal(409);
      const v1Lines = linesOf("checkout.validate");
      expect(v1Lines).to.have.length(1);

      const expected = {
        log_event: "checkout.validate",
        level: 30,
        tenant_id: TENANT,
        result: "rejected",
        reason: "checkout.duration_too_long",
        bookable_id: "short-room",
        checkout_id: "cid-1",
        user_hash: personHash(CUSTOMER),
      };
      expect(gist(v2Lines[0])).to.deep.equal(expected);
      expect(gist(v1Lines[0])).to.deep.equal(expected);
    });

    it("a check that passes writes no line", async function () {
      const res = await post(`/api/v2/${TENANT}/checkout/validate/room`, {
        checkoutId: "cid-1",
        start: TIME_BEGIN,
        end: TIME_END,
        amount: 1,
      });
      expect(res.body.success).to.equal(true);
      expect(linesOf("checkout.validate")).to.deep.equal([]);
    });
  });

  describe("checkout.complete", function () {
    it("a checkout that goes through: no check line, one ok line with the booking, v1 and v2", async function () {
      const v2 = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("room", { checkoutId: "cid-2" }),
      );
      expect(v2.body.success).to.equal(true);
      const v2Id = v2.body.data.booking.id;

      const v1 = await post(
        `/api/${TENANT}/checkout`,
        checkoutBody("room", {
          checkoutId: "cid-1",
          timeBegin: TIME_BEGIN + DAY,
          timeEnd: TIME_END + DAY,
        }),
      );
      expect(v1.status).to.equal(200);

      expect(linesOf("checkout.validate")).to.deep.equal([]);
      const lines = linesOf("checkout.complete");
      expect(lines.map(gist)).to.deep.equal([
        {
          log_event: "checkout.complete",
          level: 30,
          tenant_id: TENANT,
          result: "ok",
          bookable_id: "room",
          checkout_id: "cid-2",
          user_hash: personHash(CUSTOMER),
          simulate: false,
        },
        {
          log_event: "checkout.complete",
          level: 30,
          tenant_id: TENANT,
          result: "ok",
          bookable_id: "room",
          checkout_id: "cid-1",
          user_hash: personHash(CUSTOMER),
          simulate: false,
        },
      ]);
      expect(lines.map((line) => line.booking_id)).to.deep.equal([
        v2Id,
        v1.body.id,
      ]);
    });

    it("a cart whose second item is refused names that item", async function () {
      await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("room", {
          bookableItems: [
            { bookableId: "room", amount: 1 },
            { bookableId: "short-room", amount: 1 },
          ],
        }),
      );

      const lines = linesOf("checkout.complete");
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        result: "rejected",
        reason: "checkout.duration_too_long",
        bookable_id: "short-room",
      });
    });

    it("a simulation writes one ok line with simulate and no booking", async function () {
      const res = await post(
        `/api/v2/${TENANT}/checkout?simulate=true`,
        checkoutBody("room", { checkoutId: "cid-3" }),
      );
      expect(res.body.success).to.equal(true);

      const lines = linesOf("checkout.complete");
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        result: "ok",
        simulate: true,
        checkout_id: "cid-3",
        bookable_id: "room",
      });
      expect(lines[0]).not.to.have.property("booking_id");
    });

    it("a refused checkout: one rejected line with the reason, the same for v1 and v2", async function () {
      const body = checkoutBody("short-room", { checkoutId: "cid-4" });
      const v2 = await post(`/api/v2/${TENANT}/checkout`, body);
      expect(v2.status).to.equal(200);
      expect(v2.body.error.reason).to.equal("checkout.duration_too_long");
      const v1 = await post(`/api/${TENANT}/checkout`, body);
      expect(v1.status).to.equal(409);

      const lines = linesOf("checkout.complete");
      const expected = {
        log_event: "checkout.complete",
        level: 30,
        tenant_id: TENANT,
        result: "rejected",
        reason: "checkout.duration_too_long",
        bookable_id: "short-room",
        checkout_id: "cid-4",
        user_hash: personHash(CUSTOMER),
        simulate: false,
      };
      expect(lines.map(gist)).to.deep.equal([expected, expected]);
      expect(log.lines.filter((line) => line.level >= 50)).to.deep.equal([]);
    });
  });

  describe("a group", function () {
    // The first window fits, the second is three hours long.
    const attempts = [
      { timeBegin: TIME_BEGIN, timeEnd: TIME_BEGIN + HOUR },
      { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_BEGIN + DAY + 3 * HOUR },
    ];

    it("validate-group: one rejected line for the refused window, with its index", async function () {
      const res = await post(`/api/v2/${TENANT}/checkout/validate-group`, {
        checkoutId: "cid-5",
        bookableItems: [{ bookableId: "short-room", amount: 1 }],
        bookingAttempts: attempts,
      });
      expect(res.body.data.allValid).to.equal(false);

      expect(linesOf("checkout.validate").map(gist)).to.deep.equal([
        {
          log_event: "checkout.validate",
          level: 30,
          tenant_id: TENANT,
          result: "rejected",
          reason: "checkout.duration_too_long",
          bookable_id: "short-room",
          checkout_id: "cid-5",
          attempt_index: 1,
        },
      ]);
    });

    it("a group checkout with a refused window: one rejected line with its index, v1 and v2", async function () {
      const v2 = await post(`/api/v2/${TENANT}/checkout/group`, {
        checkoutId: "cid-6",
        bookableItems: [{ bookableId: "short-room", amount: 1 }],
        bookingAttempts: attempts,
        name: "Erika Muster",
        mail: CUSTOMER,
        paymentProvider: "giroCockpit",
      });
      expect(v2.body.error.reason).to.equal("checkout.duration_too_long");

      const v1 = await post(`/api/${TENANT}/checkout/group`, {
        checkoutId: "cid-6",
        bookingAttempts: attempts.map((attempt) => ({
          ...attempt,
          bookableItems: [
            {
              bookableId: "short-room",
              amount: 1,
              bookable: { id: "short-room" },
            },
          ],
        })),
        contactData: { name: "Erika Muster", mail: CUSTOMER },
        paymentProvider: "giroCockpit",
      });
      expect(v1.status).to.equal(409);

      const expected = {
        log_event: "checkout.complete",
        level: 30,
        tenant_id: TENANT,
        result: "rejected",
        reason: "checkout.duration_too_long",
        bookable_id: "short-room",
        checkout_id: "cid-6",
        user_hash: personHash(CUSTOMER),
        attempt_index: 1,
        simulate: false,
      };
      expect(linesOf("checkout.complete").map(gist)).to.deep.equal([
        expected,
        expected,
      ]);
    });

    it("a group checkout that goes through: one ok line per member with booking and group", async function () {
      const res = await post(`/api/v2/${TENANT}/checkout/group`, {
        checkoutId: "cid-7",
        bookableItems: [{ bookableId: "room", amount: 1 }],
        bookingAttempts: attempts,
        name: "Erika Muster",
        mail: CUSTOMER,
        paymentProvider: "giroCockpit",
      });
      expect(res.body.success).to.equal(true);
      const group = res.body.data.groupBooking;

      const lines = linesOf("checkout.complete");
      expect(lines).to.have.length(2);
      expect(lines.map((line) => line.booking_id)).to.have.members(
        group.bookingIds,
      );
      for (const line of lines) {
        expect(line).to.include({
          result: "ok",
          group_id: group.id,
          checkout_id: "cid-7",
          bookable_id: "room",
          simulate: false,
        });
      }
    });
  });

  describe("a technical failure is failed on error, never rejected", function () {
    const IFBS_APP = {
      type: "access",
      id: "ifbs",
      active: true,
      serverUrl: "https://ifbs.example.test",
      apiKey: "key",
      secretPhrase: "secret-phrase",
    };

    const expectFailed = (lines) => {
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        log_event: "checkout.complete",
        level: 50,
        result: "failed",
        bookable_id: "ifbs-box",
      });
      expect(lines[0]).to.have.property("err_code");
      expect(lines[0]).not.to.have.property("reason");
    };

    it("iFBS not reachable: the checkout is failed, the answer unchanged", async function () {
      sinon.stub(TenantManager, "getTenantAppById").resolves(IFBS_APP);
      // iFBS answers its prices, but not the boxes and bookings of the
      // location the availability asks for.
      sinon
        .stub(IfbsApiClient.prototype, "_get")
        .callsFake(async (endpoint) => {
          if (endpoint === "getPrice.php") return { Preis_1h: "2" };
          throw Object.assign(new Error("connect ECONNREFUSED"), {
            isAxiosError: true,
            code: "ECONNREFUSED",
          });
        });

      const res = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("ifbs-box"),
      );
      expect(res.body.success).to.equal(false);
      expect(res.body.error.reason).to.equal("checkout.bookable_unavailable");

      expectFailed(linesOf("checkout.complete"));
      expect(h.store.size).to.equal(0);
    });

    it("a provider without an active app: the checkout is failed", async function () {
      sinon
        .stub(TenantManager, "getTenantAppById")
        .resolves({ ...IFBS_APP, active: false });

      const res = await post(
        `/api/${TENANT}/checkout`,
        checkoutBody("ifbs-box"),
      );
      expect(res.status).to.not.equal(200);

      expectFailed(linesOf("checkout.complete"));
    });
  });

  it("a store write that fails: the checkout is failed on error", async function () {
    BookingManager.storeBooking.rejects(new Error("connection lost"));

    const res = await post(`/api/v2/${TENANT}/checkout`, checkoutBody("room"));
    expect(res.body.success).to.equal(false);

    const lines = linesOf("checkout.complete");
    expect(lines).to.have.length(1);
    expect(lines[0]).to.include({
      level: 50,
      result: "failed",
      bookable_id: "room",
      err_message: "connection lost",
    });
  });

  describe("every known refusal has its own code, never checkout.unknown", function () {
    /** The v2 checkout of a body: its answer's reason and its one line. */
    const refusalOf = async (body, userId) => {
      const res = await post(`/api/v2/${TENANT}/checkout`, body, userId);
      const lines = linesOf("checkout.complete");
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({ level: 30, result: "rejected" });
      return { answer: res.body.error.reason, logged: lines[0].reason };
    };

    it("a booking within the lead time", async function () {
      const res = await post(`/api/v2/${TENANT}/checkout/validate/lead-room`, {
        start: TIME_BEGIN,
        end: TIME_END,
        amount: 1,
      });
      expect(res.body.error.reason).to.equal("checkout.insufficient_lead_time");
      expect(linesOf("checkout.validate")[0]).to.include({
        result: "rejected",
        reason: "checkout.insufficient_lead_time",
        bookable_id: "lead-room",
      });
    });

    it("paying by invoice without the permission", async function () {
      PaymentUtils.checkInvoicePermission.resolves(false);

      expect(
        await refusalOf(checkoutBody("room", { paymentProvider: "invoice" })),
      ).to.deep.equal({
        answer: "checkout.invoice_payment_not_permitted",
        logged: "checkout.invoice_payment_not_permitted",
      });
    });

    describe("the manual booking of the administration, its answer unchanged", function () {
      const manual = async (changes) => {
        const res = await post(
          `/api/${TENANT}/bookings`,
          checkoutBody("room", changes),
          ADMIN,
        );
        const lines = linesOf("checkout.complete");
        expect(lines).to.have.length(1);
        expect(lines[0]).to.include({
          level: 30,
          result: "rejected",
          user_hash: personHash(CUSTOMER),
          actor_hash: personHash(ADMIN),
        });
        return {
          status: res.status,
          code: res.body.code,
          logged: lines[0].reason,
        };
      };

      it("a state a booking cannot be born in", async function () {
        expect(await manual({ status: "cancelled" })).to.deep.equal({
          status: 400,
          code: "invalid_status",
          logged: "checkout.invalid_status",
        });
      });

      it("confirmed with a price and no payment named", async function () {
        expect(await manual({ status: "confirmed" })).to.deep.equal({
          status: 400,
          code: "missing_payment_details",
          logged: "checkout.missing_payment_details",
        });
      });

      it("a manual price that is no number of 0 or more", async function () {
        expect(
          await manual({
            bookableItems: [
              { bookableId: "room", amount: 1, manualPriceEur: -5 },
            ],
          }),
        ).to.deep.equal({
          status: 400,
          code: "invalid_manual_price",
          logged: "checkout.invalid_manual_price",
        });
      });
    });
  });

  describe("coupon.validate", function () {
    const coupons = {
      SOMMER: new Coupon({
        id: "SOMMER",
        tenantId: TENANT,
        type: "percentage",
        discount: 10,
        validTo: new Date(Date.UTC(2020, 0, 1)),
      }),
      WINTER: new Coupon({
        id: "WINTER",
        tenantId: TENANT,
        type: "percentage",
        discount: 10,
      }),
    };

    beforeEach(function () {
      sinon
        .stub(CouponManager, "getCoupon")
        .callsFake(async (id) => coupons[id] ?? null);
    });

    const validate = (code) =>
      h.api().get(`/api/v2/${TENANT}/coupon/validate/${code}`).send();

    it("an expired coupon: one rejected line with its code and reason", async function () {
      const res = await validate("SOMMER");
      expect(res.body.success).to.equal(false);

      expect(linesOf("coupon.validate").map(gist)).to.deep.equal([
        {
          log_event: "coupon.validate",
          level: 30,
          tenant_id: TENANT,
          result: "rejected",
          reason: "coupon.expired",
          coupon_code: "SOMMER",
        },
      ]);
    });

    it("an unknown coupon is rejected as not found", async function () {
      await validate("HERBST");

      expect(linesOf("coupon.validate").map(gist)).to.deep.equal([
        {
          log_event: "coupon.validate",
          level: 30,
          tenant_id: TENANT,
          result: "rejected",
          reason: "coupon.not_found",
          coupon_code: "HERBST",
        },
      ]);
    });

    it("a valid coupon writes no line", async function () {
      const res = await validate("WINTER");
      expect(res.body.success).to.equal(true);
      expect(linesOf("coupon.validate")).to.deep.equal([]);
    });
  });
});

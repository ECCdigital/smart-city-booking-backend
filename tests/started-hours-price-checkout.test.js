const assert = require("assert");
const sinon = require("sinon");
const {
  ItemCheckoutService,
} = require("../src/commons/services/checkout/item-checkout-service");
const {
  CheckoutPolicy,
} = require("../src/commons/services/checkout/checkout-policy");
const { Bookable } = require("../src/commons/entities/bookable/bookable");
const MembershipManager = require("../src/commons/data-managers/membership-manager");

const TENANT_ID = "tenant-1";

function category(priceEur, interval = {}, fixedPrice = false) {
  return {
    priceEur,
    interval: { start: null, end: null, ...interval },
    fixedPrice,
    holidays: [],
    weekdays: [],
  };
}

function perHourBookable(overrides = {}) {
  return new Bookable({
    id: "room-a",
    tenantId: TENANT_ID,
    title: "Raum",
    type: "room",
    isBookable: true,
    isScheduleRelated: true,
    amount: 1,
    permittedUsers: [],
    permittedRoles: [],
    bookingDiscounts: { users: [], roles: [] },
    checkoutBookableIds: [],
    externalProviders: [],
    attachments: [],
    priceType: "per-hour",
    priceValueAddedTax: 0,
    enableCoupons: true,
    cancellationPolicy: { userCancellable: true },
    priceCategories: [category(10)],
    ...overrides,
  });
}

// Local times, as the price splits a booking at local midnight.
function at(day, hours, minutes = 0) {
  return new Date(2026, 8, day, hours, minutes).getTime();
}

async function priceOf(bookable, timeBegin, timeEnd) {
  const service = new ItemCheckoutService(
    {
      user: "admin@stadt.de",
      tenantId: TENANT_ID,
      timeBegin,
      timeEnd,
      bookableId: bookable.id,
      amount: 1,
      couponCode: null,
    },
    CheckoutPolicy.ADMIN_MANUAL,
  );
  await service.init(bookable);
  return service.regularPriceEur();
}

describe("hour price counting started hours", function () {
  beforeEach(function () {
    sinon
      .stub(MembershipManager, "getMembershipByTenantAndUserID")
      .resolves({ userId: "admin@stadt.de", roles: [] });
    sinon
      .stub(MembershipManager, "getMembershipsByTenantAndRoles")
      .resolves([]);
  });

  afterEach(function () {
    sinon.restore();
  });

  it("reckons by the minute when the option is off (2 h 10 min at 10 €/h)", async function () {
    const price = await priceOf(perHourBookable(), at(1, 10), at(1, 12, 10));
    assert.strictEqual(price, 21.67);
  });

  it("counts a started hour in full (2 h 10 min at 10 €/h = 3 h)", async function () {
    const price = await priceOf(
      perHourBookable({ priceCountStartedHours: true }),
      at(1, 10),
      at(1, 12, 10),
    );
    assert.strictEqual(price, 30);
  });

  it("leaves whole hours as they are", async function () {
    const price = await priceOf(
      perHourBookable({ priceCountStartedHours: true }),
      at(1, 10),
      at(1, 12),
    );
    assert.strictEqual(price, 20);
  });

  it("counts the started hour once across midnight (23:30 to 00:30)", async function () {
    const price = await priceOf(
      perHourBookable({ priceCountStartedHours: true }),
      at(1, 23, 30),
      at(2, 0, 30),
    );
    assert.strictEqual(price, 10);
  });

  describe("across midnight into another Tarif", function () {
    // Fri 2026-09-04, Sat 2026-09-05.
    const FRIDAY = 4;
    const SATURDAY = 5;
    const weekdays = (priceEur, saturday) =>
      perHourBookable({
        priceCountStartedHours: true,
        priceCategories: [
          { ...category(priceEur), weekdays: [1, 2, 3, 4, 5] },
          { ...saturday, weekdays: [6] },
        ],
      });

    it("bills the started hour that begins on Friday at Friday's Tarif, beside Saturday's Tagespauschale", async function () {
      // 22:30 and 23:30 begin on Friday: 2 × 10 €, Saturday 50 €.
      const price = await priceOf(
        weekdays(10, category(50, {}, true)),
        at(FRIDAY, 22, 30),
        at(SATURDAY, 0, 10),
      );
      assert.strictEqual(price, 70);
    });

    it("bills no Saturday hour when no started hour begins on Saturday", async function () {
      const price = await priceOf(
        weekdays(10, category(20)),
        at(FRIDAY, 22, 30),
        at(SATURDAY, 0, 10),
      );
      assert.strictEqual(price, 20);
    });

    it("bills a started hour that begins on Saturday at Saturday's Tarif", async function () {
      // 23:30 begins on Friday (10 €), 00:30 on Saturday (20 €).
      const price = await priceOf(
        weekdays(10, category(20)),
        at(FRIDAY, 23, 30),
        at(SATURDAY, 1, 10),
      );
      assert.strictEqual(price, 30);
    });
  });

  it("picks the Tarif by the counted hours", async function () {
    const bookable = perHourBookable({
      priceCountStartedHours: true,
      priceCategories: [
        category(10, { start: 0, end: 2 }),
        category(8, { start: 3, end: null }),
      ],
    });
    const price = await priceOf(bookable, at(1, 10), at(1, 12, 10));
    assert.strictEqual(price, 24);
  });

  it("picks a Tagespauschale Tarif by the minutes, not the counted hours", async function () {
    const bookable = perHourBookable({
      priceCountStartedHours: true,
      priceCategories: [
        category(50, { start: 0, end: 2.5 }, true),
        category(80, { start: 3, end: null }, true),
      ],
    });
    const price = await priceOf(bookable, at(1, 10), at(1, 12, 10));
    assert.strictEqual(price, 50);
  });

  it("keeps a Tarif whose bound is no whole hour (0 to 2.5 h, 2 h 10 min)", async function () {
    const price = await priceOf(
      perHourBookable({
        priceCountStartedHours: true,
        priceCategories: [category(10, { start: 0, end: 2.5 })],
      }),
      at(1, 10),
      at(1, 12, 10),
    );
    assert.strictEqual(price, 30);
  });

  it("finds no gap between an hour Tarif and a Tagespauschale Tarif", async function () {
    // Without the option 2 h 10 min is the hour Tarif (21.67 €); counted as
    // 3 h it is past 2.5 h, and the Tagespauschale starts at 2.5 h by the
    // minute, so the exact duration picks the hour Tarif.
    const price = await priceOf(
      perHourBookable({
        priceCountStartedHours: true,
        priceCategories: [
          category(10, { start: 0, end: 2.5 }),
          category(80, { start: 2.5, end: null }, true),
        ],
      }),
      at(1, 10),
      at(1, 12, 10),
    );
    assert.strictEqual(price, 30);
  });

  it("counts an hour started by seconds (60 min 20 s = 2 h)", async function () {
    const price = await priceOf(
      perHourBookable({ priceCountStartedHours: true }),
      at(1, 10),
      at(1, 11) + 20000,
    );
    assert.strictEqual(price, 20);
  });

  it("leaves a Tagespauschale untouched", async function () {
    const price = await priceOf(
      perHourBookable({
        priceCountStartedHours: true,
        priceCategories: [category(50, {}, true)],
      }),
      at(1, 10),
      at(1, 12, 10),
    );
    assert.strictEqual(price, 50);
  });

  it("does not touch a day price", async function () {
    const price = await priceOf(
      perHourBookable({
        priceType: "per-day",
        priceCountStartedHours: true,
        priceCategories: [category(24)],
      }),
      at(1, 10),
      at(1, 12, 30),
    );
    assert.strictEqual(price, 2.5);
  });
});

describe("day price counting started days („Angefangene Tage zählen voll“)", function () {
  const perDay = (priceCategories) =>
    perHourBookable({ priceType: "per-day", priceCategories });

  it("counts started 24 hours, not calendar days (23:00 to 01:00 = 1 day)", async function () {
    const price = await priceOf(
      perDay([category(24, {}, true)]),
      at(4, 23),
      at(5, 1),
    );
    assert.strictEqual(price, 24);
  });

  it("counts Fri 14:00 to Mon 13:00 (71 h) as 3 days", async function () {
    const price = await priceOf(
      perDay([category(24, {}, true)]),
      at(4, 14),
      at(7, 13),
    );
    assert.strictEqual(price, 72);
  });

  it("counts Fri 14:00 to Sun 12:00 (46 h) as 2 days", async function () {
    const price = await priceOf(
      perDay([category(24, {}, true)]),
      at(4, 14),
      at(6, 12),
    );
    assert.strictEqual(price, 48);
  });

  it("bills each started day at the Tarif of the day it begins on", async function () {
    // Day 1 begins Fri 14:00 (24 €), day 2 Sat 14:00 (30 €).
    const price = await priceOf(
      perDay([
        { ...category(24, {}, true), weekdays: [1, 2, 3, 4, 5] },
        { ...category(30, {}, true), weekdays: [6, 0] },
      ]),
      at(4, 14),
      at(6, 12),
    );
    assert.strictEqual(price, 54);
  });

  it("picks a day Tarif by the started days", async function () {
    // 26 h are 2 started days: the Tarif from 2 days on.
    const price = await priceOf(
      perDay([
        category(30, { start: 0, end: 1 }, true),
        category(25, { start: 2, end: null }, true),
      ]),
      at(1, 10),
      at(2, 12),
    );
    assert.strictEqual(price, 50);
  });

  it("reckons by the minute without the fixed price (6 h at 24 €/day)", async function () {
    const price = await priceOf(perDay([category(24)]), at(1, 10), at(1, 16));
    assert.strictEqual(price, 6);
  });
});

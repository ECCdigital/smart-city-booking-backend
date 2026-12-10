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

function category(priceEur, start, end) {
  return {
    priceEur,
    interval: { start, end },
    fixedPrice: false,
    holidays: [],
    weekdays: [],
  };
}

function bookable(priceType, priceCategories, overrides = {}) {
  return new Bookable({
    id: "room-a",
    tenantId: TENANT_ID,
    title: "Raum",
    type: "room",
    isBookable: true,
    isScheduleRelated: priceType !== "per-item",
    amount: 20,
    permittedUsers: [],
    permittedRoles: [],
    bookingDiscounts: { users: [], roles: [] },
    checkoutBookableIds: [],
    externalProviders: [],
    attachments: [],
    priceType,
    priceValueAddedTax: 0,
    enableCoupons: true,
    cancellationPolicy: { userCancellable: true },
    priceCategories,
    ...overrides,
  });
}

function at(hours, minutes = 0) {
  return new Date(2026, 8, 1, hours, minutes).getTime();
}

async function tarifOf(item, { timeBegin, timeEnd, amount = 1 }) {
  const service = new ItemCheckoutService(
    {
      user: "admin@stadt.de",
      tenantId: TENANT_ID,
      timeBegin,
      timeEnd,
      bookableId: item.id,
      amount,
      couponCode: null,
    },
    CheckoutPolicy.ADMIN_MANUAL,
  );
  await service.init(item);
  return service.getPriceCategory().priceEur;
}

describe("Tarif on the bound of two Tarifs", function () {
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

  const shortAndLong = [category(15, 0, 2), category(12, 2, 3)];
  const sixToEight = { timeBegin: at(6), timeEnd: at(8) };

  it("gives exactly 2 hours the Tarif 0 to 2 hours", async function () {
    const tarif = await tarifOf(bookable("per-hour", shortAndLong), sixToEight);
    assert.strictEqual(tarif, 15);
  });

  it("gives exactly 2 hours the Tarif 0 to 2 hours whatever the order of the Tarifs", async function () {
    const tarif = await tarifOf(
      bookable("per-hour", [...shortAndLong].reverse()),
      sixToEight,
    );
    assert.strictEqual(tarif, 15);
  });

  it("gives a booking over 2 hours the Tarif 2 to 3 hours", async function () {
    const tarif = await tarifOf(bookable("per-hour", shortAndLong), {
      timeBegin: at(6),
      timeEnd: at(8, 1),
    });
    assert.strictEqual(tarif, 12);
  });

  it("holds for every further bound (exactly 3 hours)", async function () {
    const tarif = await tarifOf(
      bookable("per-hour", [category(10, 3, null), ...shortAndLong]),
      { timeBegin: at(6), timeEnd: at(9) },
    );
    assert.strictEqual(tarif, 12);
  });

  it("gives exactly 2 started hours the Tarif 0 to 2 hours", async function () {
    const tarif = await tarifOf(
      bookable("per-hour", [...shortAndLong].reverse(), {
        priceCountStartedHours: true,
      }),
      sixToEight,
    );
    assert.strictEqual(tarif, 15);
  });

  it("gives exactly 1 day the Tarif 0 to 1 days", async function () {
    const tarif = await tarifOf(
      bookable("per-day", [category(40, 1, 7), category(50, 0, 1)]),
      { timeBegin: at(6), timeEnd: at(6) + 24 * 3600000 },
    );
    assert.strictEqual(tarif, 50);
  });

  it("keeps the start of a Tarif where no Tarif ends (1 item of 1 to 5 items)", async function () {
    const tarif = await tarifOf(
      bookable("per-item", [category(3, 6, 10), category(5, 1, 5)]),
      { ...sixToEight, amount: 1 },
    );
    assert.strictEqual(tarif, 5);
  });

  it("gives an amount on the bound the Tarif it ends (5 of 1 to 5 and 5 to 10 items)", async function () {
    const tarif = await tarifOf(
      bookable("per-item", [category(3, 5, 10), category(5, 1, 5)]),
      { ...sixToEight, amount: 5 },
    );
    assert.strictEqual(tarif, 5);
  });

  it("keeps the start of a Tarif before a Tarif without bounds (1 item of 1 to 5 items)", async function () {
    const tarif = await tarifOf(
      bookable("per-item", [category(5, 1, 5), category(10, null, null)]),
      { ...sixToEight, amount: 1 },
    );
    assert.strictEqual(tarif, 5);
  });

  it("keeps the start of a Tarif before an open Tarif (exactly 2 hours of 2 to 3 hours)", async function () {
    const tarif = await tarifOf(
      bookable("per-hour", [category(12, 2, 3), category(20, 0, null)]),
      sixToEight,
    );
    assert.strictEqual(tarif, 12);
  });

  it("gives a Tarif for exactly one amount its amount (5 of 5 to 5 and 1 to 5 items)", async function () {
    for (const categories of [
      [category(4, 5, 5), category(5, 1, 5)],
      [category(5, 1, 5), category(4, 5, 5)],
    ]) {
      const tarif = await tarifOf(bookable("per-item", categories), {
        ...sixToEight,
        amount: 5,
      });
      assert.strictEqual(tarif, 4);
    }
  });
});

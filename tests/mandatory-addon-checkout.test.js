const assert = require("assert");
const sinon = require("sinon");
const { Bookable } = require("../src/commons/entities/bookable/bookable");
const MembershipManager = require("../src/commons/data-managers/membership-manager");
const CouponService = require("../src/commons/services/coupon-service");
const PaymentUtils = require("../src/commons/utilities/payment-utils");
const {
  resolveCheckoutItems,
} = require("../src/commons/utilities/checkout-utils");
const {
  BundleCheckoutService,
} = require("../src/commons/services/checkout/bundle-checkout-service");
const {
  installBlacklistCollection,
} = require("./helpers/blacklist-collection");

const TENANT_ID = "tenant-1";
const CUSTOMER_ID = "kunde@example.com";
const PARENT_PRICE = 100;
const ADDON_PRICE = 10;
const TIME_BEGIN = Date.UTC(2027, 5, 20, 10, 0, 0);
const TIME_END = Date.UTC(2027, 5, 20, 11, 0, 0);

function plainBookable(overrides = {}) {
  return new Bookable({
    tenantId: TENANT_ID,
    priceType: "per-item",
    isBookable: true,
    isScheduleRelated: true,
    amount: 5,
    permittedUsers: [],
    permittedRoles: [],
    priceValueAddedTax: 0,
    preparationLeadTimeMinutes: null,
    serviceHours: [],
    bookingDiscounts: { users: [], roles: [] },
    checkoutBookableIds: [],
    ...overrides,
  });
}

describe("BookingCheckout.createBooking — mandatory addons are never priced twice", function () {
  let BookingCheckout;
  let BookingManager;
  let BookableManager;
  let TenantManager;
  let EventManager;
  let OpeningHoursManager;
  let AccessService;
  let WorkflowService;

  before(function () {
    BookingCheckout = require("../src/commons/services/checkout/booking-checkout");
    BookingManager = require("../src/commons/data-managers/booking-manager");
    ({
      BookableManager,
    } = require("../src/commons/data-managers/bookable-manager"));
    TenantManager = require("../src/commons/data-managers/tenant-manager");
    EventManager = require("../src/commons/data-managers/event-manager");
    OpeningHoursManager = require("../src/commons/utilities/opening-hours-manager");
    AccessService = require("../src/commons/services/access/access-service");
    WorkflowService = require("../src/commons/services/workflow/workflow-service");
  });

  afterEach(function () {
    sinon.restore();
  });

  function stubManagers(bookablesById) {
    sinon.stub(BookingManager, "getBooking").resolves(null);
    const storeBooking = sinon
      .stub(BookingManager, "storeBooking")
      .callsFake(async (value) => value);
    sinon.stub(BookingManager, "getConcurrentBookings").resolves([]);
    sinon.stub(BookingManager, "getRelatedBookings").resolves([]);
    sinon.stub(BookingManager, "getEventBookings").resolves([]);
    sinon
      .stub(BookableManager, "getBookable")
      .callsFake(async (id) => bookablesById[id]);
    sinon.stub(BookableManager, "getAncestorBookables").resolves([]);
    sinon.stub(BookableManager, "getRelatedBookables").resolves([]);
    sinon.stub(BookableManager, "getCustomFieldDefinitions").resolves({
      instanceFields: [],
      tenantFields: [],
    });
    sinon
      .stub(MembershipManager, "getMembershipByTenantAndUserID")
      .resolves({ userId: CUSTOMER_ID, roles: [] });
    sinon
      .stub(MembershipManager, "getMembershipsByTenantAndRoles")
      .resolves([]);
    // The checkout asks the tenant for its supervision level (offer gate).
    sinon.stub(TenantManager, "getTenant").resolves({ id: TENANT_ID });
    // The blacklist, empty: the checkout asks it for the address.
    installBlacklistCollection();
    sinon.stub(EventManager, "getEvent").resolves(null);
    sinon.stub(OpeningHoursManager, "hasOpeningHoursConflict").resolves(false);
    sinon.stub(AccessService, "holdForBooking").resolves([]);
    sinon.stub(AccessService, "provisionForBooking").resolves([]);
    sinon.stub(CouponService, "incrementCouponUsage").resolves();
    sinon.stub(WorkflowService, "handleWorkflowEvent").resolves();
    sinon.stub(PaymentUtils, "checkInvoicePermission").resolves(true);
    return storeBooking;
  }

  it("corrects a mismatched addon amount without duplicating the item", async function () {
    const addon = plainBookable({
      id: "addon-a",
      title: "Addon A",
      priceCategories: [
        { priceEur: ADDON_PRICE, interval: { start: null, end: null } },
      ],
    });
    const parent = plainBookable({
      id: "room-a",
      title: "Room A",
      priceCategories: [
        { priceEur: PARENT_PRICE, interval: { start: null, end: null } },
      ],
      checkoutBookableIds: [{ bookableId: addon.id, mandatory: true }],
    });
    const storeBooking = stubManagers({
      [parent.id]: parent,
      [addon.id]: addon,
    });

    // The cart already contains the mandatory addon, but with an amount that
    // does not match the parent's — the case that used to be priced twice.
    const cartItems = [
      { bookableId: parent.id, amount: 2 },
      { bookableId: addon.id, amount: 1 },
    ];

    await BookingCheckout.createBooking({
      tenantId: TENANT_ID,
      user: { id: CUSTOMER_ID },
      simulate: false,
      bookingAttempt: {
        timeBegin: TIME_BEGIN,
        timeEnd: TIME_END,
        bookableItems: cartItems,
        name: "Kunde",
        mail: CUSTOMER_ID,
        isCommitted: false,
        isPayed: false,
        isRejected: false,
        paymentProvider: "invoice",
      },
    });

    const stored = storeBooking.firstCall.args[0];
    const storedAddonItems = stored.bookableItems.filter(
      (item) => item.bookableId === addon.id,
    );

    assert.strictEqual(stored.bookableItems.length, 2);
    assert.strictEqual(storedAddonItems.length, 1);
    assert.strictEqual(storedAddonItems[0].amount, 2);
    assert.strictEqual(stored.priceEur, 2 * PARENT_PRICE + 2 * ADDON_PRICE);
  });

  it("appends a missing mandatory addon with the parent's amount", async function () {
    const addon = plainBookable({
      id: "addon-a",
      title: "Addon A",
      priceCategories: [
        { priceEur: ADDON_PRICE, interval: { start: null, end: null } },
      ],
    });
    const parent = plainBookable({
      id: "room-a",
      title: "Room A",
      priceCategories: [
        { priceEur: PARENT_PRICE, interval: { start: null, end: null } },
      ],
      checkoutBookableIds: [{ bookableId: addon.id, mandatory: true }],
    });
    const storeBooking = stubManagers({
      [parent.id]: parent,
      [addon.id]: addon,
    });

    await BookingCheckout.createBooking({
      tenantId: TENANT_ID,
      user: { id: CUSTOMER_ID },
      simulate: false,
      bookingAttempt: {
        timeBegin: TIME_BEGIN,
        timeEnd: TIME_END,
        bookableItems: [{ bookableId: parent.id, amount: 3 }],
        name: "Kunde",
        mail: CUSTOMER_ID,
        isCommitted: false,
        isPayed: false,
        isRejected: false,
        paymentProvider: "invoice",
      },
    });

    const stored = storeBooking.firstCall.args[0];
    const storedAddonItems = stored.bookableItems.filter(
      (item) => item.bookableId === addon.id,
    );

    assert.strictEqual(storedAddonItems.length, 1);
    assert.strictEqual(storedAddonItems[0].amount, 3);
    assert.strictEqual(stored.priceEur, 3 * PARENT_PRICE + 3 * ADDON_PRICE);
  });

  // ECCdigital/tickets#250: the room is the mandatory addon of its own
  // optional addon.
  describe("a room its optional drinks require", function () {
    const ROOM_PRICE = 100;
    const DRINKS_PRICE = 2;
    const CART = [
      { bookableId: "room", amount: 1 },
      { bookableId: "drinks", amount: 10 },
    ];

    async function book({ capacity, roomEntry }) {
      const priced = (priceEur) => [
        { priceEur, interval: { start: null, end: null } },
      ];
      const storeBooking = stubManagers({
        room: plainBookable({
          id: "room",
          title: "Room",
          amount: capacity,
          priceCategories: priced(ROOM_PRICE),
          checkoutBookableIds: [{ bookableId: "drinks", mandatory: false }],
        }),
        drinks: plainBookable({
          id: "drinks",
          title: "Drinks",
          amount: 100,
          priceCategories: priced(DRINKS_PRICE),
          checkoutBookableIds: [{ bookableId: "room", ...roomEntry }],
        }),
      });
      await BookingCheckout.createBooking({
        tenantId: TENANT_ID,
        user: { id: CUSTOMER_ID },
        simulate: false,
        bookingAttempt: {
          timeBegin: TIME_BEGIN,
          timeEnd: TIME_END,
          bookableItems: CART.map((item) => ({ ...item })),
          name: "Kunde",
          mail: CUSTOMER_ID,
          paymentProvider: "invoice",
        },
      });
      const stored = storeBooking.firstCall.args[0];
      return {
        amounts: stored.bookableItems.map((item) => item.amount),
        priceEur: stored.priceEur,
      };
    }

    it("is booked once where its amount is free", async function () {
      const booked = await book({
        capacity: 1,
        roomEntry: { mandatory: true, freeAmount: true },
      });

      assert.deepStrictEqual(booked, { amounts: [1, 10], priceEur: 120 });
    });

    it("follows the drinks where its amount is synchronous", async function () {
      const booked = await book({
        capacity: 20,
        roomEntry: { mandatory: true },
      });

      assert.deepStrictEqual(booked, { amounts: [10, 10], priceEur: 1020 });
    });
  });

  it("resolves the same items on the checkout path as resolveCheckoutItems on the validate path", async function () {
    const addon = plainBookable({
      id: "addon-a",
      title: "Addon A",
      priceCategories: [
        { priceEur: ADDON_PRICE, interval: { start: null, end: null } },
      ],
    });
    const parent = plainBookable({
      id: "room-a",
      title: "Room A",
      priceCategories: [
        { priceEur: PARENT_PRICE, interval: { start: null, end: null } },
      ],
      checkoutBookableIds: [{ bookableId: addon.id, mandatory: true }],
    });
    const storeBooking = stubManagers({
      [parent.id]: parent,
      [addon.id]: addon,
    });

    const cart = () => [
      { bookableId: parent.id, amount: 2 },
      { bookableId: addon.id, amount: 1 },
    ];

    const validatedItems = await resolveCheckoutItems(cart(), TENANT_ID);

    await BookingCheckout.createBooking({
      tenantId: TENANT_ID,
      user: { id: CUSTOMER_ID },
      simulate: false,
      bookingAttempt: {
        timeBegin: TIME_BEGIN,
        timeEnd: TIME_END,
        bookableItems: cart(),
        name: "Kunde",
        mail: CUSTOMER_ID,
        isCommitted: false,
        isPayed: false,
        isRejected: false,
        paymentProvider: "invoice",
      },
    });

    const stored = storeBooking.firstCall.args[0];
    const byId = (items) =>
      items
        .map((item) => ({ bookableId: item.bookableId, amount: item.amount }))
        .sort((a, b) => a.bookableId.localeCompare(b.bookableId));

    assert.deepStrictEqual(byId(stored.bookableItems), byId(validatedItems));

    // The validate-group path prices the resolved items through
    // validateAndGetPrices; its totals must equal what checkout stored.
    const validateService = new BundleCheckoutService({
      user: CUSTOMER_ID,
      tenant: TENANT_ID,
      timeBegin: TIME_BEGIN,
      timeEnd: TIME_END,
      bookableItems: validatedItems.map((item) => ({ ...item })),
      couponCode: null,
      bookWithoutDiscount: false,
    });
    const prices = await validateService.validateAndGetPrices();

    assert.strictEqual(prices.userGrossPriceEur, stored.priceEur);
    assert.strictEqual(
      prices.userPriceEur,
      stored.priceEur - stored.vatIncludedEur,
    );
  });
});

/** Every order the given cart items can stand in. */
function ordersOf(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    ordersOf([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

describe("resolveCheckoutItems — the amount of a mandatory addon", function () {
  const {
    BookableManager,
  } = require("../src/commons/data-managers/bookable-manager");

  afterEach(function () {
    sinon.restore();
  });

  const SYNCHRONOUS = (bookableId) => ({ bookableId, mandatory: true });
  const FREE = (bookableId) => ({
    bookableId,
    mandatory: true,
    freeAmount: true,
  });

  /** The resolved cart as `{ bookableId: amount }`, one key per position. */
  async function resolve(addonsById, cart) {
    sinon.restore();
    sinon.stub(BookableManager, "getBookable").callsFake(async (id) => ({
      id,
      checkoutBookableIds: addonsById[id] ?? [],
    }));
    const items = await resolveCheckoutItems(
      cart.map(([bookableId, amount]) => ({ bookableId, amount })),
      TENANT_ID,
    );
    const ids = items.map((item) => item.bookableId);
    assert.strictEqual(new Set(ids).size, ids.length, `twice in: ${ids}`);
    return Object.fromEntries(
      items.map((item) => [item.bookableId, item.amount]),
    );
  }

  describe("synchronous", function () {
    it("has the amount of the position that requires it, whatever was sent", async function () {
      const addons = { room: [SYNCHRONOUS("cleaning")] };

      assert.deepStrictEqual(await resolve(addons, [["room", 3]]), {
        room: 3,
        cleaning: 3,
      });
      for (const sent of [1, 5]) {
        assert.deepStrictEqual(
          await resolve(addons, [
            ["room", 3],
            ["cleaning", sent],
          ]),
          { room: 3, cleaning: 3 },
        );
      }
    });

    it("has it as the lead position too", async function () {
      assert.deepStrictEqual(
        await resolve({ drinks: [SYNCHRONOUS("room")] }, [
          ["room", 1],
          ["drinks", 10],
        ]),
        { room: 10, drinks: 10 },
      );
    });

    it("has the largest of several, in every order of the cart", async function () {
      const addons = {
        drinks: [SYNCHRONOUS("room")],
        video: [SYNCHRONOUS("room")],
      };

      for (const cart of ordersOf([
        ["room", 5],
        ["drinks", 10],
        ["video", 1],
      ])) {
        assert.deepStrictEqual(await resolve(addons, cart), {
          room: 10,
          drinks: 10,
          video: 1,
        });
      }
    });

    it("wins over a position that leaves the amount free", async function () {
      const addons = {
        drinks: [SYNCHRONOUS("room")],
        video: [FREE("room")],
      };

      for (const cart of ordersOf([
        ["room", 1],
        ["drinks", 10],
        ["video", 1],
      ])) {
        assert.strictEqual((await resolve(addons, cart)).room, 10);
      }
    });

    it("follows an amount that itself follows another, in every order", async function () {
      const addons = {
        drinks: [SYNCHRONOUS("room")],
        room: [SYNCHRONOUS("cleaning")],
      };

      for (const cart of ordersOf([
        ["room", 1],
        ["drinks", 10],
        ["cleaning", 1],
      ])) {
        assert.deepStrictEqual(await resolve(addons, cart), {
          room: 10,
          drinks: 10,
          cleaning: 10,
        });
      }
    });

    it("brings the addons of an added addon along, so a resolved cart stays as it is", async function () {
      const addons = {
        drinks: [SYNCHRONOUS("room")],
        room: [SYNCHRONOUS("cleaning"), FREE("key")],
      };
      const once = await resolve(addons, [["drinks", 4]]);

      assert.deepStrictEqual(once, { drinks: 4, room: 4, cleaning: 4, key: 1 });
      assert.deepStrictEqual(await resolve(addons, Object.entries(once)), once);
    });

    it("is the larger amount of two that require each other", async function () {
      const addons = {
        room: [SYNCHRONOUS("drinks")],
        drinks: [SYNCHRONOUS("room")],
      };

      for (const cart of ordersOf([
        ["room", 2],
        ["drinks", 7],
      ])) {
        assert.deepStrictEqual(await resolve(addons, cart), {
          room: 7,
          drinks: 7,
        });
      }
    });

    it("stays the larger one of the two where another position requires one", async function () {
      const addons = {
        room: [SYNCHRONOUS("drinks")],
        drinks: [SYNCHRONOUS("room")],
        video: [SYNCHRONOUS("room")],
      };

      for (const cart of ordersOf([
        ["room", 1],
        ["drinks", 10],
        ["video", 1],
      ])) {
        assert.deepStrictEqual(await resolve(addons, cart), {
          room: 10,
          drinks: 10,
          video: 1,
        });
      }
      assert.deepStrictEqual(
        await resolve(addons, [
          ["room", 1],
          ["drinks", 2],
          ["video", 5],
        ]),
        { room: 5, drinks: 5, video: 5 },
      );
    });

    it("is the chosen one of an offer that requires itself", async function () {
      assert.deepStrictEqual(
        await resolve({ room: [SYNCHRONOUS("room")] }, [["room", 3]]),
        { room: 3 },
      );
    });

    it("is one position where the cart sent several", async function () {
      assert.deepStrictEqual(
        await resolve({ room: [SYNCHRONOUS("cleaning")] }, [
          ["room", 3],
          ["cleaning", 3],
          ["cleaning", 2],
        ]),
        { room: 3, cleaning: 3 },
      );
    });
  });

  describe("set freely", function () {
    it("keeps the chosen amount in every order of the cart", async function () {
      const addons = { drinks: [FREE("room")], video: [FREE("room")] };

      for (const cart of ordersOf([
        ["room", 1],
        ["drinks", 10],
        ["video", 1],
      ])) {
        assert.deepStrictEqual(await resolve(addons, cart), {
          room: 1,
          drinks: 10,
          video: 1,
        });
      }
    });

    it("adds a missing one once", async function () {
      assert.deepStrictEqual(
        await resolve({ drinks: [FREE("room")] }, [["drinks", 10]]),
        { drinks: 10, room: 1 },
      );
    });

    it("takes one sent without a unit as missing", async function () {
      for (const amount of [0, -2, null, undefined]) {
        assert.deepStrictEqual(
          await resolve({ drinks: [FREE("room")] }, [
            ["drinks", 10],
            ["room", amount],
          ]),
          { drinks: 10, room: 1 },
        );
      }
    });

    it("passes its 1 on to what follows it, below 1 elsewhere too", async function () {
      assert.deepStrictEqual(
        await resolve(
          {
            room: [FREE("drinks"), SYNCHRONOUS("cleaning")],
            drinks: [SYNCHRONOUS("cleaning")],
          },
          [["room", 0.5]],
        ),
        { room: 0.5, drinks: 1, cleaning: 1 },
      );
    });

    it("passes it on from two that require each other too", async function () {
      const addons = {
        room: [FREE("drinks"), SYNCHRONOUS("cleaning")],
        drinks: [SYNCHRONOUS("glasses"), SYNCHRONOUS("cleaning")],
        glasses: [SYNCHRONOUS("drinks")],
      };

      assert.deepStrictEqual(await resolve(addons, [["room", 0.5]]), {
        room: 0.5,
        drinks: 1,
        glasses: 1,
        cleaning: 1,
      });
      assert.deepStrictEqual(
        await resolve(addons, [
          ["room", 0.25],
          ["glasses", 0.5],
        ]),
        { room: 0.25, drinks: 0.5, glasses: 0.5, cleaning: 0.5 },
      );
    });

    it("drops a position without a unit beside a chosen one", async function () {
      for (const amount of [0, -2, null]) {
        assert.deepStrictEqual(
          await resolve({ drinks: [FREE("room")] }, [
            ["drinks", 10],
            ["room", amount],
            ["room", 2],
          ]),
          { drinks: 10, room: 2 },
        );
      }
    });
  });
});

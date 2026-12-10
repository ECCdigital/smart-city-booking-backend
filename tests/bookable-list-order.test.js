/**
 * The order of the bookables in the HTML and JSON embed engines
 * (ECCdigital/tickets#1520, glossary „Sortierpriorität“, ADR 0005): one table
 * of cases runs against `getBookables` of both controllers. Without `ids`
 * they order by sort priority, higher first, the newest first on a tie;
 * `ids` give their own order; `sort=` asks for an order explicitly.
 */

const assert = require("assert");
const sinon = require("sinon");

const HtmlController = require("../src/platform/html-engine/controllers/html-controller");
const HtmlEngine = require("../src/platform/html-engine/html-engine");
const JSONController = require("../src/platform/json-engine/controllers/json-controller");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const ExternalPriceService = require("../src/commons/services/external-price-service");
const InstanceManager = require("../src/commons/data-managers/instance-manager");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const { Bookable } = require("../src/commons/entities/bookable/bookable");
const { REACH } = require("../src/commons/services/authorization/policy");

const TENANT = "tenant-1";

function createMockResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    setHeader() {
      return this;
    },
  };
}

/**
 * A bookable of the tenant. `sortPriority: undefined` or
 * `timeCreated: undefined` leaves the field off, as on a bookable stored
 * before it existed.
 */
function bookable(id, fields = {}) {
  const entity = new Bookable({
    id,
    tenantId: TENANT,
    title: id,
    type: "resource",
    isPublic: true,
    isBookable: false,
    relatedBookableIds: [],
    ...fields,
  });
  for (const key of ["sortPriority", "timeCreated"]) {
    if (key in fields && fields[key] === undefined) {
      delete entity[key];
    }
  }
  return entity;
}

/** The ids in the order a controller answers them, and its status. */
const engines = {
  async html(query) {
    sinon
      .stub(HtmlEngine, "bookablesToList")
      .callsFake(async (list) => list.map((b) => b.id).join(","));
    const res = createMockResponse();
    await HtmlController.getBookables(
      { reach: REACH.PUBLIC, params: { tenant: TENANT }, query },
      res,
    );
    return {
      status: res.statusCode,
      ids: res.statusCode === 200 ? res.body.split(",") : [],
    };
  },
  async json(query) {
    const res = createMockResponse();
    await JSONController.getBookables(
      { reach: REACH.PUBLIC, user: null, params: { tenant: TENANT }, query },
      res,
    );
    return {
      status: res.statusCode,
      ids: res.statusCode === 200 ? res.body.map((b) => b.id) : [],
    };
  },
};

// Bookables with 70, 50 and 50; the second with 50 (`newer50`) is newer.
// The stored order is none of the expected ones, so neither the order of
// the database nor its reverse passes.
const priorityAndTie = () => [
  bookable("older50", { sortPriority: 50, timeCreated: 1000 }),
  bookable("top70", { sortPriority: 70, timeCreated: 2000 }),
  bookable("newer50", { sortPriority: 50, timeCreated: 3000 }),
];

// Four bookables, three of them asked for by `ids=c,a,b`. Each rule orders
// the three differently, and none of them as the ids do.
const threeOfFour = () => [
  bookable("a", { title: "Beta", sortPriority: 40, timeCreated: 3000 }),
  bookable("b", { title: "Alpha", sortPriority: 90, timeCreated: 1000 }),
  bookable("c", { title: "Gamma", sortPriority: 60, timeCreated: 2000 }),
  bookable("d", { title: "Delta", sortPriority: 100, timeCreated: 4000 }),
];

const cases = [
  {
    name: "orders by sort priority without sort= and ids, the newest first on a tie",
    bookables: priorityAndTie,
    query: {},
    expected: ["top70", "newer50", "older50"],
  },
  {
    name: "orders the newest first where all bookables have 50, as before",
    bookables: () => [
      bookable("oldest", { timeCreated: 1000 }),
      bookable("newest", { timeCreated: 3000 }),
      bookable("middle", { timeCreated: 2000 }),
    ],
    query: {},
    expected: ["newest", "middle", "oldest"],
  },
  {
    name: "keeps the order of ids without sort=",
    bookables: threeOfFour,
    query: { ids: "c,a,b" },
    expected: ["c", "a", "b"],
  },
  {
    name: "selects by ids and orders by sort=priority",
    bookables: threeOfFour,
    query: { ids: "c,a,b", sort: "priority" },
    expected: ["b", "c", "a"],
  },
  {
    name: "selects by ids and orders by sort=title",
    bookables: threeOfFour,
    query: { ids: "c,a,b", sort: "title" },
    expected: ["b", "a", "c"],
  },
  {
    name: "selects by ids and orders by sort=newest",
    bookables: threeOfFour,
    query: { ids: "c,a,b", sort: "newest" },
    expected: ["a", "c", "b"],
  },
  {
    name: "orders by sort=newest regardless of the sort priority",
    bookables: priorityAndTie,
    query: { sort: "newest" },
    expected: ["newer50", "top70", "older50"],
  },
  {
    name: "orders by the ids for sort=ids",
    bookables: threeOfFour,
    query: { ids: "c,a,b", sort: "ids" },
    expected: ["c", "a", "b"],
  },
  {
    name: "ignores sort=ids without ids",
    bookables: priorityAndTie,
    query: { sort: "ids" },
    expected: ["top70", "newer50", "older50"],
  },
  {
    name: "ignores an unknown sort= value, without ids",
    bookables: priorityAndTie,
    query: { sort: "foo" },
    expected: ["top70", "newer50", "older50"],
  },
  {
    name: "ignores an unknown sort= value, with ids",
    bookables: threeOfFour,
    query: { ids: "c,a,b", sort: "foo" },
    expected: ["c", "a", "b"],
  },
  {
    name: "orders only the rooms by sort priority for type=room",
    bookables: () => [
      bookable("room-low", { type: "room", sortPriority: 20 }),
      bookable("resource-top", { sortPriority: 100 }),
      bookable("room-high", { type: "room", sortPriority: 80 }),
      bookable("room-mid", { type: "room", sortPriority: 50 }),
    ],
    query: { type: "room" },
    expected: ["room-high", "room-mid", "room-low"],
  },
  {
    name: "orders sort=title in German without a difference of case, the newest first on the same title",
    bookables: () => [
      bookable("zebra", { title: "Zebra", timeCreated: 4000 }),
      bookable("umlaut", { title: "äpfel", timeCreated: 3000 }),
      bookable("lower", { title: "apfel", timeCreated: 1000 }),
      bookable("upper", { title: "Apfel", timeCreated: 2000 }),
    ],
    query: { sort: "title" },
    expected: ["upper", "lower", "umlaut", "zebra"],
  },
  {
    name: "counts a bookable without sortPriority as 50",
    bookables: () => [
      bookable("fifty", { sortPriority: 50, timeCreated: 1000 }),
      bookable("none", { sortPriority: undefined, timeCreated: 2000 }),
      bookable("fifty-one", { sortPriority: 51, timeCreated: 500 }),
    ],
    query: {},
    expected: ["fifty-one", "none", "fifty"],
  },
  {
    name: "counts a bookable without timeCreated as the oldest on a tie",
    bookables: () => [
      bookable("dated", { timeCreated: 1000 }),
      bookable("undated", { timeCreated: undefined }),
    ],
    query: {},
    expected: ["dated", "undated"],
  },
  {
    name: "cleans ids alike: split at commas, blanks removed, empty entries dropped",
    bookables: threeOfFour,
    query: { ids: " a, ,b" },
    expected: ["a", "b"],
  },
];

describe("order of the bookables in the HTML and JSON embed engines", function () {
  beforeEach(function () {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: TENANT,
      catalogParticipation: { restricted: false },
    });
    sinon.stub(InstanceManager, "getInstance").resolves(null);
    sinon.stub(ExternalPriceService, "resolve").resolves(null);
  });

  afterEach(function () {
    sinon.restore();
  });

  for (const [engine, getBookables] of Object.entries(engines)) {
    describe(engine, function () {
      for (const { name, bookables, query, expected } of cases) {
        it(name, async function () {
          sinon.stub(BookableManager, "getBookables").resolves(bookables());

          const answer = await getBookables(query);

          assert.strictEqual(answer.status, 200);
          assert.deepStrictEqual(answer.ids, expected);
        });
      }
    });
  }

  it("answers 404 in HTML where nothing is left to order", async function () {
    sinon.stub(BookableManager, "getBookables").resolves(threeOfFour());
    const res = createMockResponse();

    await HtmlController.getBookables(
      {
        reach: REACH.PUBLIC,
        params: { tenant: TENANT },
        query: { ids: "unknown", sort: "priority" },
      },
      res,
    );

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(res.body, "No bookables found");
  });
});

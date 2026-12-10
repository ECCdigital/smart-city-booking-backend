/**
 * The listing switches on the write paths of the API: a switch that is no
 * boolean is refused before the limit of public offers reads it, and a
 * body without `isListedInCatalog` keeps the stored catalog switch on an
 * edit and follows `isPublic` on a create (ECCdigital/tickets#1418). The
 * related bookables a public bookable embeds list in the query's channel.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const BookableController = require("../src/platform/api/controllers/bookable-controller");
const EventController = require("../src/platform/api/controllers/event-controller");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const EventManager = require("../src/commons/data-managers/event-manager");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const { Bookable } = require("../src/commons/entities/bookable/bookable");
const EventService = require("../src/commons/services/event-service");
const ReviewService = require("../src/commons/services/supervision/review-service");
const MediaReferenceGuard = require("../src/commons/services/media/media-reference-guard");
const {
  settledCatalogSwitch,
} = require("../src/commons/services/supervision/offer-gate");
const { ValidationError } = require("../src/errors/ValidationError");

function response() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    sendStatus(code) {
      this.statusCode = code;
      return this;
    },
    setHeader() {},
  };
}

const owner = { userId: "owner", isTenantOwner: true, grants: {} };

function request(body) {
  return {
    params: { tenant: "t1" },
    query: {},
    body,
    reach: "any",
    reaches: {},
    principal: owner,
    user: { id: "owner" },
  };
}

describe("listing switches: the catalog switch a body leaves", function () {
  it("takes the switch the body names", function () {
    const stored = { isListedInCatalog: true };
    expect(settledCatalogSwitch({ isListedInCatalog: false }, stored)).to.be
      .false;
    expect(settledCatalogSwitch({ isPublic: false, isListedInCatalog: true }))
      .to.be.true;
  });

  it("keeps the stored switch on an edit without it", function () {
    expect(
      settledCatalogSwitch({ isPublic: false }, { isListedInCatalog: true }),
    ).to.be.true;
    expect(
      settledCatalogSwitch({ isPublic: true }, { isListedInCatalog: false }),
    ).to.be.false;
  });

  it("follows isPublic on a create without it", function () {
    expect(settledCatalogSwitch({ isPublic: true })).to.be.true;
    expect(settledCatalogSwitch({ isPublic: false })).to.be.false;
    expect(settledCatalogSwitch({})).to.be.false;
    expect(settledCatalogSwitch({ isListedInCatalog: null })).to.be.false;
  });

  for (const value of ["true", 1, "false", 0, {}]) {
    it(`refuses ${JSON.stringify(value)} as a switch`, function () {
      for (const field of ["isPublic", "isListedInCatalog"]) {
        expect(() => settledCatalogSwitch({ [field]: value }))
          .to.throw(ValidationError)
          .with.property("errors")
          .that.deep.equals([{ field, code: "invalid_type_boolean" }]);
      }
    });
  }
});

describe("listing switches on the write paths of bookables", function () {
  afterEach(function () {
    sinon.restore();
  });

  function stubStore() {
    sinon.stub(ReviewService, "submitOnPublicationWish").resolves(null);
    sinon.stub(MediaReferenceGuard, "assertBookableStorable").resolves();
    return sinon.stub(BookableManager, "storeBookable").resolves();
  }

  it("lists a new public bookable in the catalog when the body names only isPublic", async function () {
    sinon.stub(BookableManager, "checkPublicBookableCount").resolves(true);
    const store = stubStore();
    const res = response();
    await BookableController.createBookable(
      request({ title: "Raum", isPublic: true }),
      res,
      sinon.stub(),
    );
    expect(res.statusCode).to.equal(201);
    expect(store.firstCall.args[0].isListedInCatalog).to.equal(true);
  });

  it("refuses a catalog switch that is no boolean at the limit", async function () {
    sinon.stub(BookableManager, "checkPublicBookableCount").resolves(false);
    const store = stubStore();
    const next = sinon.stub();
    await BookableController.createBookable(
      request({ title: "Raum", isListedInCatalog: "true" }),
      response(),
      next,
    );
    expect(next.firstCall.args[0]).to.be.instanceOf(ValidationError);
    expect(store.called).to.equal(false);
  });

  it("keeps the stored catalog switch when an edit leaves it out", async function () {
    sinon.stub(BookableManager, "getBookable").resolves({
      id: "r1",
      tenantId: "t1",
      ownerUserId: "owner",
      isPublic: true,
      isListedInCatalog: true,
    });
    const store = stubStore();
    const res = response();
    await BookableController.updateBookable(
      request({ id: "r1", title: "Raum", isPublic: true }),
      res,
      sinon.stub(),
    );
    expect(res.statusCode).to.equal(201);
    expect(store.firstCall.args[0].isListedInCatalog).to.equal(true);
  });

  it("refuses an isPublic that is no boolean on an edit", async function () {
    sinon.stub(BookableManager, "getBookable").resolves({
      id: "r1",
      tenantId: "t1",
      isPublic: false,
      isListedInCatalog: false,
    });
    const count = sinon
      .stub(BookableManager, "checkPublicBookableCount")
      .resolves(false);
    const store = stubStore();
    const next = sinon.stub();
    await BookableController.updateBookable(
      request({ id: "r1", title: "Raum", isPublic: 1 }),
      response(),
      next,
    );
    expect(next.firstCall.args[0]).to.be.instanceOf(ValidationError);
    expect(count.called).to.equal(false);
    expect(store.called).to.equal(false);
  });
});

describe("listing switches on the write paths of events", function () {
  afterEach(function () {
    sinon.restore();
  });

  it("lists a new public event in the catalog when the body names only isPublic", async function () {
    sinon.stub(EventManager, "checkPublicEventCount").resolves(true);
    sinon.stub(MediaReferenceGuard, "assertEventStorable").resolves();
    const create = sinon
      .stub(EventService, "createEvent")
      .resolves({ id: "e1" });
    const res = response();
    await EventController.createEvent(
      request({ information: { name: "Fest" }, isPublic: true }),
      res,
    );
    expect(res.statusCode).to.equal(201);
    expect(create.firstCall.args[1].isListedInCatalog).to.equal(true);
  });

  it("refuses a catalog switch that is no boolean at the limit", async function () {
    sinon.stub(EventManager, "checkPublicEventCount").resolves(false);
    const create = sinon.stub(EventService, "createEvent").resolves();
    const res = response();
    await EventController.createEvent(
      request({ information: { name: "Fest" }, isListedInCatalog: "true" }),
      res,
    );
    expect(res.statusCode).to.equal(400);
    expect(create.called).to.equal(false);
  });

  it("keeps the stored catalog switch when an edit leaves it out", async function () {
    sinon.stub(EventManager, "getEvent").resolves({
      id: "e1",
      tenantId: "t1",
      ownerUserId: "owner",
      isPublic: false,
      isListedInCatalog: true,
    });
    sinon.stub(MediaReferenceGuard, "assertEventStorable").resolves();
    const update = sinon.stub(EventService, "updateEvent").resolves();
    const res = response();
    await EventController.updateEvent(
      request({ id: "e1", information: { name: "Fest" }, isPublic: false }),
      res,
    );
    expect(res.statusCode).to.equal(201);
    expect(update.firstCall.args[1].isListedInCatalog).to.equal(true);
  });
});

describe("the related bookables of a public bookable by channel", function () {
  afterEach(function () {
    sinon.restore();
  });

  async function populatedWith(query) {
    sinon.stub(BookableManager, "getBookable").resolves(
      new Bookable({
        id: "b1",
        tenantId: "t1",
        title: "Raum",
        relatedBookableIds: ["b2"],
      }),
    );
    const related = sinon
      .stub(BookableManager, "getRelatedBookables")
      .resolves([]);
    sinon.stub(TenantManager, "getTenant").resolves({ id: "t1" });
    await BookableController.getPublicBookable(
      {
        params: { tenant: "t1", id: "b1" },
        query: { populate: "true", ...query },
        reach: "public",
      },
      response(),
      sinon.stub(),
    );
    return related.firstCall.args[2].channel;
  }

  it("lists them on websites without a channel", async function () {
    expect(await populatedWith({})).to.equal("websites");
  });

  it("lists them in the catalog with channel=catalog", async function () {
    expect(await populatedWith({ channel: "catalog" })).to.equal("catalog");
  });
});

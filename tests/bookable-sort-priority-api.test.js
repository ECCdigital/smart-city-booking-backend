/**
 * The sort priority over the API (glossary "Sortierpriorität",
 * ECCdigital/tickets#1519): no right of its own. Whoever may change the
 * bookable (`manageBookables`, `updateAny` or `updateOwn`) may change its
 * sort priority; whoever may not fails as with every other field.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  TENANT,
  OWNER,
  CUSTOMER,
  READ_OWN_HOLDER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld } = require("./helpers/route-world");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");

/** The member's own bookable, with a sort priority of 70. */
const OWN_ID = "eigenes-angebot";
const ownBookable = () =>
  bookable({
    id: OWN_ID,
    title: "Eigenes",
    ownerUserId: READ_OWN_HOLDER,
    sortPriority: 70,
  });

describe("PUT /:tenant/bookables and the sort priority", function () {
  this.timeout(30000);

  let h;
  /** Every bookable write, as the manager got it. */
  let writtenBookables;

  before(async function () {
    h = await installHarness({ bookables: { [OWN_ID]: ownBookable() } });
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: OWNER,
      bookables: h.bookables,
    });
    BookableManager.storeBookable.restore();
    sinon.stub(BookableManager, "storeBookable").callsFake(async (entity) => {
      writtenBookables.push({ ...entity });
      h.bookables[entity.id] = bookable({ ...entity });
      return entity;
    });
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  beforeEach(function () {
    writtenBookables = [];
    h.bookables[OWN_ID] = ownBookable();
  });

  const put = (userId, changes) =>
    h
      .api()
      .put(`/api/${TENANT}/bookables`)
      .timeout({ response: 5000 })
      .set(h.as(userId))
      .send({ ...JSON.parse(JSON.stringify(h.bookables[OWN_ID])), ...changes });

  it("lets a member with updateOwn change the sort priority of their own bookable", async function () {
    const res = await put(READ_OWN_HOLDER, { sortPriority: 30 });

    expect(res.status).to.equal(201);
    expect(res.body.sortPriority).to.equal(30);
    expect(writtenBookables).to.have.length(1);
    expect(writtenBookables[0]).to.include({ id: OWN_ID, sortPriority: 30 });
  });

  it("rounds and holds the value the body sends", async function () {
    const res = await put(OWNER, { sortPriority: 100.6 });

    expect(res.status).to.equal(201);
    expect(writtenBookables[0].sortPriority).to.equal(100);
  });

  it("refuses a person without the right to change, as for any other field", async function () {
    const forTitle = await put(CUSTOMER, { title: "Geändert" });
    const forSortPriority = await put(CUSTOMER, { sortPriority: 30 });

    expect(forTitle.status).to.be.within(400, 499);
    expect(forSortPriority.status).to.equal(forTitle.status);
    expect(writtenBookables).to.have.length(0);
    expect(h.bookables[OWN_ID].sortPriority).to.equal(70);
  });
});

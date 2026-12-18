/**
 * A checkout without bookables (ECCdigital/tickets#1767): a body that names
 * no bookable is refused as `checkout.invalid_bookable_items` - v1 with
 * `400` and the code as its text, v2 in its own shape, the administration's
 * manual booking with `400` -, never with an internal message, and stores
 * nothing. A checkout with a bookable books as before.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  checkoutBody,
  TENANT,
  ADMIN,
} = require("./helpers/booking-lifecycle-harness");
const {
  CHECKOUT_REASONS,
} = require("../src/commons/services/checkout/checkout-reasons");

describe("checkout: a body without bookables", function () {
  this.timeout(20000);

  let h;

  before(async function () {
    h = await installHarness();
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  const post = (path, body) => h.api().post(path).send(body);

  it("the v1 checkout refuses an empty body with 400 and the code", async function () {
    const before = h.store.size;

    const res = await post(`/api/${TENANT}/checkout`, {});

    expect(res.status).to.equal(400);
    expect(res.text).to.equal(CHECKOUT_REASONS.INVALID_BOOKABLE_ITEMS);
    expect(h.store.size).to.equal(before);
  });

  it("the v1 checkout refuses bookableItems that are no list with 400 and the code", async function () {
    const before = h.store.size;

    const res = await post(
      `/api/${TENANT}/checkout`,
      checkoutBody("room", { bookableItems: "x" }),
    );

    expect(res.status).to.equal(400);
    expect(res.text).to.equal(CHECKOUT_REASONS.INVALID_BOOKABLE_ITEMS);
    expect(h.store.size).to.equal(before);
  });

  it("the v2 checkout refuses an empty body with checkout.invalid_bookable_items", async function () {
    const before = h.store.size;

    const res = await post(`/api/v2/${TENANT}/checkout`, {});

    expect(res.status).to.equal(200);
    expect(res.body.success).to.equal(false);
    expect(res.body.checkoutId).to.be.a("string");
    expect(res.body.error).to.deep.equal({
      reason: CHECKOUT_REASONS.INVALID_BOOKABLE_ITEMS,
      checkType: null,
      params: {},
    });
    expect(h.store.size).to.equal(before);
  });

  it("the administration's manual booking refuses it with 400 and the code", async function () {
    const before = h.store.size;

    const res = await h
      .api()
      .post(`/api/${TENANT}/bookings`)
      .set(h.as(ADMIN))
      .send({ tenantId: TENANT });

    expect(res.status).to.equal(400);
    expect(res.body.error.reason).to.equal(
      CHECKOUT_REASONS.INVALID_BOOKABLE_ITEMS,
    );
    expect(h.store.size).to.equal(before);
  });

  it("a checkout with a bookable books as before, v1 and v2", async function () {
    const before = h.store.size;

    const v1 = await post(`/api/${TENANT}/checkout`, checkoutBody("room"));
    const v2 = await post(`/api/v2/${TENANT}/checkout`, checkoutBody("room"));

    expect(v1.status).to.equal(200);
    expect(v1.body.bookableItems[0].bookableId).to.equal("room");
    expect(v2.body.success).to.equal(true);
    expect(v2.body.data.booking.bookableItems[0].bookableId).to.equal("room");
    expect(h.store.size).to.equal(before + 2);
  });
});

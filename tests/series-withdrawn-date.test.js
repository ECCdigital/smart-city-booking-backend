/**
 * A series with a date withdrawn on its own (ticket 1559): the withdrawn
 * date no longer counts for the series. The other dates stay payable and
 * cancellable, and the aggregated payment - also over a payment link sent
 * before the withdrawal, which still names the withdrawn date - covers
 * them alone. Seen through the HTTP form over the lifecycle harness.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  TENANT,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");

describe("a series with a withdrawn date", function () {
  let h;

  beforeEach(async function () {
    h = await installHarness();
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();

  /** A series of two dates awaiting payment, A and B, effects forgotten. */
  async function seriesAwaitingPayment(paymentProvider = "giroCockpit") {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout/group`)
      .set(h.as(CUSTOMER))
      .send({
        bookableItems: [{ bookableId: "auto-room", amount: 1 }],
        bookingAttempts: [
          { timeBegin: TIME_BEGIN, timeEnd: TIME_END },
          { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_END + DAY },
        ],
        name: "Erika Muster",
        mail: CUSTOMER,
        paymentProvider,
      });
    expect(res.status).to.equal(200);
    const groupId = res.body.data.groupBooking.id;
    const [a, b] = h.groups.get(groupId).bookingIds;
    h.clearEffects();
    return { groupId, a, b };
  }

  /** The staff accept the withdrawal of one date, sent by mail. */
  async function withdraw(bookingId) {
    const res = await api()
      .post(`/api/${TENANT}/bookings/${bookingId}/accept-withdrawal`)
      .set(h.as(ADMIN))
      .send({ withdrawalRequestId: null });
    expect(res.status).to.equal(200);
    h.clearEffects();
  }

  it("pays the other dates over the payment link of before the withdrawal: B confirmed", async function () {
    const { groupId, a, b } = await seriesAwaitingPayment();
    await withdraw(a);

    // The storefront's page of the old link names both dates.
    const started = await api()
      .post(`/api/${TENANT}/payments`)
      .send({ bookingIds: [a, b], aggregated: true });

    expect(started.status).to.equal(200);
    expect(started.body.bookings.map((booking) => booking.id)).to.deep.equal([
      b,
    ]);
    expect(h.takeEffects()).to.deep.equal([
      "access.refreshHolds B2",
      "payment.createPayment B2 aggregated",
    ]);

    const paid = await h.webhook(`ids=${b}&aggregated=true`);

    expect(paid.status).to.equal(200);
    expect(h.members(groupId).map((member) => member.status)).to.deep.equal([
      "withdrawn",
      "confirmed",
    ]);
  });

  it("a payment of before the withdrawal still confirms the other dates", async function () {
    const { groupId, a, b } = await seriesAwaitingPayment();
    await withdraw(a);

    const paid = await h.webhook(`ids=${a},${b}&aggregated=true`);

    expect(paid.status).to.equal(200);
    expect(h.members(groupId).map((member) => member.status)).to.deep.equal([
      "withdrawn",
      "confirmed",
    ]);
  });

  it("refuses to start the payment of a series withdrawn in full", async function () {
    const { a, b } = await seriesAwaitingPayment();
    await withdraw(a);
    await withdraw(b);

    const started = await api()
      .post(`/api/${TENANT}/payments`)
      .send({ bookingIds: [a, b], aggregated: true });

    expect(started.status).to.equal(400);
    expect(h.takeEffects()).to.deep.equal([]);
  });

  it("cancels the other dates through the administration", async function () {
    const { groupId, a } = await seriesAwaitingPayment();
    await withdraw(a);

    const res = await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/reject`)
      .set(h.as(ADMIN))
      .send({ reason: "Halle gesperrt" });

    expect(res.status).to.equal(200);
    expect(res.body.success).to.equal(true);
    expect(h.members(groupId).map((member) => member.status)).to.deep.equal([
      "withdrawn",
      "cancelled",
    ]);
  });

  it("reprints the cancellation of the other dates without the withdrawn A", async function () {
    const { groupId, a } = await seriesAwaitingPayment();
    await withdraw(a);
    await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/reject`)
      .set(h.as(ADMIN))
      .send({ reason: "Halle gesperrt" });
    h.clearEffects();

    const res = await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/cancellation-receipt`)
      .set(h.as(ADMIN));

    expect(res.status).to.equal(200);
    expect(h.takeEffects()).to.include("documents.aggregatedCancellation B2");
  });

  it("reprints the receipt of the other dates without the withdrawn A", async function () {
    const { groupId, a } = await seriesAwaitingPayment();
    await withdraw(a);
    await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/pay`)
      .set(h.as(ADMIN));
    h.clearEffects();

    const res = await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/receipt`)
      .set(h.as(ADMIN));

    expect(res.status).to.equal(200);
    expect(res.body.success).to.equal(true);
    expect(h.takeEffects()).to.deep.equal([
      "documents.aggregatedReceipt B2",
      "store.attach B2 receipt",
    ]);
  });

  it("issues the invoice of the other dates without the withdrawn A", async function () {
    const { groupId, a } = await seriesAwaitingPayment("invoice");
    await withdraw(a);

    const res = await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/invoice?sendEmail=false`)
      .set(h.as(ADMIN));

    expect(res.status).to.equal(200);
    expect(res.body.success).to.equal(true);
    expect(h.takeEffects()).to.deep.equal([
      "documents.aggregatedInvoice B2",
      "store.attach B2 invoice",
    ]);
  });
});

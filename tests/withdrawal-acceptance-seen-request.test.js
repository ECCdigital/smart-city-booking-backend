/**
 * The acceptance takes over only the withdrawal request the staff saw
 * (ticket 1559): the routes take its hook id - for a series the ids of
 * every date's request - and answer 409 `withdrawal_request_changed`
 * where another request is open now, 400 without the id. Nothing is
 * written then. Seen through the HTTP form over the lifecycle harness.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  checkoutBody,
  TENANT,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");

const BANK_REQUEST = Object.freeze({
  refundMethod: "BANK_TRANSFER",
  bankDetails: {
    accountHolder: "Erika Muster",
    iban: "DE89370400440532013000",
  },
  consent: true,
});

describe("the acceptance of the withdrawal request seen", function () {
  let h;
  let secret;

  beforeEach(async function () {
    secret = process.env.CRYPTO_SECRET;
    process.env.CRYPTO_SECRET = "0123456789abcdef0123456789abcdef";
    h = await installHarness();
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
    if (secret === undefined) {
      delete process.env.CRYPTO_SECRET;
    } else {
      process.env.CRYPTO_SECRET = secret;
    }
  });

  const api = () => h.api();

  const requestIdOf = (id) =>
    h.stored(id).hooks.find((hook) => hook.type === "WITHDRAWAL_REQUEST")?.id;

  async function sendRequest(id, body = BANK_REQUEST) {
    const res = await api()
      .post(`/api/${TENANT}/bookings/${id}/withdrawal-request`)
      .set(h.as(CUSTOMER))
      .send(body);
    expect(res.status).to.equal(201);
  }

  async function rejectRequest(id) {
    const res = await api()
      .post(`/api/${TENANT}/bookings/${id}/reject-withdrawal`)
      .set(h.as(ADMIN))
      .send({ reason: "Nicht zulässig" });
    expect(res.status).to.equal(200);
  }

  /** A paid private booking with an open withdrawal request. */
  async function requestedBooking() {
    const checkout = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody("auto-room", { company: "" }));
    const id = checkout.body.data.booking.id;
    await api().post(`/api/${TENANT}/bookings/${id}/pay`).set(h.as(ADMIN));
    await sendRequest(id);
    return id;
  }

  /** A paid private series of two dates, each with an open request. */
  async function requestedSeries() {
    const checkout = await api()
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
        company: "",
        paymentProvider: "giroCockpit",
      });
    const groupId = checkout.body.data.groupBooking.id;
    await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/pay`)
      .set(h.as(ADMIN));
    const [a, b] = h.groups.get(groupId).bookingIds;
    await sendRequest(a);
    await sendRequest(b);
    return { groupId, a, b };
  }

  const accept = (id, body) =>
    api()
      .post(`/api/${TENANT}/bookings/${id}/accept-withdrawal`)
      .set(h.as(ADMIN))
      .send(body);

  const acceptSeries = (groupId, body) =>
    api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/accept-withdrawal`)
      .set(h.as(ADMIN))
      .send(body);

  it("accepts the request seen", async function () {
    const id = await requestedBooking();

    const res = await accept(id, { withdrawalRequestId: requestIdOf(id) });

    expect(res.status).to.equal(200);
    expect(h.stored(id).status).to.equal("withdrawn");
  });

  it("answers 409 where the request seen was rejected and another one sent: nothing written", async function () {
    const id = await requestedBooking();
    const seen = requestIdOf(id);
    await rejectRequest(id);
    await sendRequest(id, {
      ...BANK_REQUEST,
      bankDetails: {
        accountHolder: "Max Muster",
        iban: "GB33BUKB20201555555555",
      },
    });

    const res = await accept(id, { withdrawalRequestId: seen });

    expect(res.status).to.equal(409);
    expect(res.body.code).to.equal("withdrawal_request_changed");
    expect(h.stored(id).status).to.equal("confirmed");
    expect(requestIdOf(id)).to.not.equal(seen);
  });

  it("answers 400 without the id of the request seen", async function () {
    const id = await requestedBooking();

    const res = await accept(id, {});

    expect(res.status).to.equal(400);
    expect(res.body.code).to.equal("withdrawal_request_id_required");
    expect(h.stored(id).status).to.equal("confirmed");
  });

  it("accepts the requests of a series seen", async function () {
    const { groupId, a, b } = await requestedSeries();

    const res = await acceptSeries(groupId, {
      withdrawalRequestIds: [requestIdOf(a), requestIdOf(b)],
    });

    expect(res.status).to.equal(200);
    expect([a, b].map((id) => h.stored(id).status)).to.deep.equal([
      "withdrawn",
      "withdrawn",
    ]);
  });

  it("answers 409 for a series where one date's request changed: nothing written", async function () {
    const { groupId, a, b } = await requestedSeries();
    const seen = [requestIdOf(a), requestIdOf(b)];
    await rejectRequest(b);
    await sendRequest(b);

    const res = await acceptSeries(groupId, { withdrawalRequestIds: seen });

    expect(res.status).to.equal(409);
    expect(res.body.code).to.equal("withdrawal_request_changed");
    expect([a, b].map((id) => h.stored(id).status)).to.deep.equal([
      "confirmed",
      "confirmed",
    ]);
  });

  it("answers 400 for a series without the ids of the requests seen", async function () {
    const { groupId } = await requestedSeries();

    const res = await acceptSeries(groupId, {});

    expect(res.status).to.equal(400);
    expect(res.body.code).to.equal("withdrawal_request_ids_required");
  });
});

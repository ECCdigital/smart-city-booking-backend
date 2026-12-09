/**
 * The bank details of a withdrawal request outlive its acceptance: the
 * request stays at the withdrawn booking as history, so the withdrawal
 * receipt issued again - the first one may have failed - still names the
 * account the refund goes to.
 */

const { expect } = require("chai");
const sinon = require("sinon");
const WithdrawalService = require("../src/commons/services/payment/withdrawal-service");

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

describe("the withdrawal receipt issued again", function () {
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

  it("names the bank details of the accepted request", async function () {
    const checkout = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody("auto-room", { company: "" }));
    const id = checkout.body.data.booking.id;
    await api().post(`/api/${TENANT}/bookings/${id}/pay`).set(h.as(ADMIN));
    const request = await api()
      .post(`/api/${TENANT}/bookings/${id}/withdrawal-request`)
      .set(h.as(CUSTOMER))
      .send({
        refundMethod: "BANK_TRANSFER",
        bankDetails: {
          accountHolder: "Erika Muster",
          iban: "DE89370400440532013000",
        },
        consent: true,
      });
    expect(request.status).to.equal(201);
    const seen = h
      .stored(id)
      .hooks.find((hook) => hook.type === "WITHDRAWAL_REQUEST");
    const accepted = await api()
      .post(`/api/${TENANT}/bookings/${id}/accept-withdrawal`)
      .set(h.as(ADMIN))
      .send({ withdrawalRequestId: seen.id });
    expect(accepted.status).to.equal(200);

    const reprint = await api()
      .post(`/api/${TENANT}/bookings/${id}/cancellation-receipt`)
      .set(h.as(ADMIN));

    expect(reprint.status).to.equal(200);
    const renders = WithdrawalService.render.getCalls();
    expect(renders).to.have.length(2);
    for (const call of renders) {
      expect(call.args[0].options.bankDetails).to.include({
        accountHolder: "Erika Muster",
        iban: "DE89370400440532013000",
      });
    }
  });

  it("of a series accepted together whose receipt failed: the reprint issues the aggregated withdrawal receipt with the requests' account", async function () {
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
    const request = await api()
      .post(`/api/${TENANT}/bookings/${a}/withdrawal-request`)
      .set(h.as(CUSTOMER))
      .send({
        scope: "series",
        refundMethod: "BANK_TRANSFER",
        bankDetails: {
          accountHolder: "Erika Muster",
          iban: "DE89370400440532013000",
        },
        consent: true,
      });
    expect(request.status).to.equal(201);
    const seen = [a, b].map(
      (id) =>
        h.stored(id).hooks.find((hook) => hook.type === "WITHDRAWAL_REQUEST")
          .id,
    );
    h.failing.add("documents.aggregatedWithdrawal");
    const accepted = await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/accept-withdrawal`)
      .set(h.as(ADMIN))
      .send({ withdrawalRequestIds: seen });
    expect(accepted.status).to.equal(200);
    h.failing.clear();
    h.clearEffects();
    WithdrawalService.render.resetHistory();

    const reprint = await api()
      .post(`/api/${TENANT}/group-bookings/${groupId}/cancellation-receipt`)
      .set(h.as(ADMIN));

    expect(reprint.status).to.equal(200);
    const effects = h.takeEffects();
    expect(effects).to.include("documents.aggregatedWithdrawal B1,B2");
    expect(
      effects.filter((row) => row.startsWith("documents.aggregatedCancel")),
    ).to.deep.equal([]);
    const [render] = WithdrawalService.render.getCalls();
    expect(render.args[0].groupBookingId).to.equal(groupId);
    expect(render.args[0].options).to.include({ alreadyPaid: true });
    expect(render.args[0].options.bankDetails).to.include({
      accountHolder: "Erika Muster",
      iban: "DE89370400440532013000",
    });
    expect(
      render.args[0].options.refundCalculations.map((c) => c.bookingId),
    ).to.deep.equal([a, b]);
    expect(
      [a, b].map((id) => h.stored(id).attachments.map((att) => att.type)),
    ).to.deep.equal([
      ["receipt", "withdrawal"],
      ["receipt", "withdrawal"],
    ]);
  });
});

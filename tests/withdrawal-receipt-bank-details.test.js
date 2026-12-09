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
});

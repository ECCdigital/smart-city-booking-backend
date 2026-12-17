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
  printWithdrawalReceipts,
} = require("./helpers/printed-withdrawal-receipts");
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

/**
 * What the withdrawal receipt of an unpaid series says about its aggregated
 * invoice (ECCdigital/tickets#1730): the invoice is annulled in full only
 * where it covers no other date.
 */
describe("the withdrawal receipt of a series with an aggregated invoice", function () {
  let h;
  let printed;

  beforeEach(async function () {
    h = await installHarness();
    printed = printWithdrawalReceipts();
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();

  async function post(path, body = {}, user = ADMIN) {
    const res = await api()
      .post(`/api/${TENANT}/${path}`)
      .set(h.as(user))
      .send(body);
    expect(res.status, JSON.stringify(res.body)).to.be.oneOf([200, 201]);
    return res;
  }

  /** An unpaid series of three dates at 40,00 € each, without an invoice. */
  async function seriesOfThree() {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout/group`)
      .set(h.as(CUSTOMER))
      .send({
        bookableItems: [{ bookableId: "auto-room", amount: 1 }],
        bookingAttempts: [0, DAY, 2 * DAY].map((offset) => ({
          timeBegin: TIME_BEGIN + offset,
          timeEnd: TIME_END + offset,
        })),
        name: "Erika Muster",
        mail: CUSTOMER,
        company: "",
        paymentProvider: "invoice",
      });
    expect(res.status).to.equal(200);
    const groupId = res.body.data.groupBooking.id;
    return { groupId, ids: h.groups.get(groupId).bookingIds };
  }

  const withdraw = (id) =>
    post(`bookings/${id}/accept-withdrawal`, { withdrawalRequestId: null });

  /** The booker asks to withdraw the dates, the staff accept them at once. */
  async function withdrawTogether(groupId, ids) {
    for (const id of ids) {
      await post(
        `bookings/${id}/withdrawal-request`,
        { refundMethod: "ORIGINAL_PAYMENT_METHOD", consent: true },
        CUSTOMER,
      );
    }
    await post(`group-bookings/${groupId}/accept-withdrawal`, {
      withdrawalRequestIds: ids.map(
        (id) =>
          h.stored(id).hooks.find((hook) => hook.type === "WITHDRAWAL_REQUEST")
            .id,
      ),
    });
  }

  it("names the reduction by the one date withdrawn, the others stay to be paid", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);

    await withdraw(ids[0]);

    expect(printed).to.have.length(1);
    expect(printed[0]).to.match(
      /Die Rechnung mit der Nummer RG-1-1 vom [\d.]+ verringert sich damit um 40,00 €\. Für die übrigen Termine bleibt sie bestehen\./,
    );
    expect(printed[0]).not.to.include("vollständig aufgehoben");
  });

  it("of the last date, the others withdrawn before: the reduction alone, no date stays", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);
    await withdraw(ids[0]);
    await withdraw(ids[1]);

    await withdraw(ids[2]);

    expect(printed[2]).to.include("verringert sich damit um 40,00 €.");
    expect(printed[2]).not.to.include("übrigen Termine");
    expect(printed[2]).not.to.include("vollständig aufgehoben");
  });

  it("of the last date, the others cancelled before: the reduction alone, no date stays", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);
    for (const id of ids.slice(0, 2)) {
      await post(`bookings/${id}/reject`, { reason: "Halle gesperrt" });
      expect(h.stored(id).status).to.equal("cancelled");
    }

    await withdraw(ids[2]);

    expect(printed).to.have.length(1);
    expect(printed[0]).to.include("verringert sich damit um 40,00 €.");
    expect(printed[0]).not.to.include("übrigen Termine");
  });

  it("of two dates withdrawn together: the reduction by the sum of both", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);

    await withdrawTogether(groupId, ids.slice(0, 2));

    expect(printed).to.have.length(1);
    expect(printed[0]).to.include(
      "verringert sich damit um 80,00 €. Für die übrigen Termine bleibt sie bestehen.",
    );
    expect(printed[0]).not.to.include("vollständig aufgehoben");
  });

  it("of all dates withdrawn together: annulled in full", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);

    await withdrawTogether(groupId, ids);

    expect(printed).to.have.length(1);
    expect(printed[0]).to.include(
      "wird damit vollständig aufgehoben; der Rechnungsbetrag in Höhe von 120,00 € entfällt.",
    );
    expect(printed[0]).not.to.include("verringert sich");
  });

  it("of the other dates, invoiced anew without the date withdrawn before: the new invoice annulled in full", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);
    await withdraw(ids[0]);
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);

    await withdrawTogether(groupId, ids.slice(1));

    expect(printed[1]).to.match(
      /Rechnung mit der Nummer RG-1-2 vom [\d.]+ wird damit vollständig aufgehoben; der Rechnungsbetrag in Höhe von 80,00 € entfällt\./,
    );
  });

  it("of a date with an invoice of its own: annulled in full", async function () {
    const { ids } = await seriesOfThree();
    for (const id of ids) {
      await post(`bookings/${id}/invoice?sendEmail=false`);
    }

    await withdraw(ids[0]);

    expect(printed[0]).to.include(
      "wird damit vollständig aufgehoben; der Rechnungsbetrag in Höhe von 40,00 € entfällt.",
    );
  });

  it("of a date invoiced on its own after the aggregated invoice, as another date: annulled in full", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);
    // Both are issued as RG-1-2: the revision counts per booking.
    await post(`bookings/${ids[0]}/invoice?sendEmail=false`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await post(`bookings/${ids[1]}/invoice?sendEmail=false`);

    await withdraw(ids[0]);

    expect(printed[0]).to.match(
      /Rechnung mit der Nummer RG-1-2 vom [\d.]+ wird damit vollständig aufgehoben; der Rechnungsbetrag in Höhe von 40,00 € entfällt\./,
    );
    expect(printed[0]).not.to.include("übrigen Termine");
  });

  it("of dates with different invoices: says of each invoice what becomes of it, and by how much", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);
    await post(`bookings/${ids[0]}/invoice?sendEmail=false`);

    await withdrawTogether(groupId, ids.slice(0, 2));

    expect(printed).to.have.length(1);
    expect(printed[0]).to.match(
      /Rechnung mit der Nummer RG-1-2 vom [\d.]+ wird damit vollständig aufgehoben; der Rechnungsbetrag in Höhe von 40,00 € entfällt\./,
    );
    expect(printed[0]).to.match(
      /Rechnung mit der Nummer RG-1-1 vom [\d.]+ verringert sich damit um 40,00 €\. Für die übrigen Termine bleibt sie bestehen\./,
    );
    expect(printed[0]).not.to.include("ohne Rechnung");
  });

  it("of all dates, one of them invoiced anew: both invoices annulled in full, each by the dates it was the latest for", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);
    await post(`bookings/${ids[0]}/invoice?sendEmail=false`);

    await withdrawTogether(groupId, ids);

    expect(printed[0]).to.match(
      /RG-1-2 vom [\d.]+ wird damit vollständig aufgehoben; der Rechnungsbetrag in Höhe von 40,00 € entfällt\./,
    );
    expect(printed[0]).to.match(
      /RG-1-1 vom [\d.]+ wird damit vollständig aufgehoben; der Rechnungsbetrag in Höhe von 80,00 € entfällt\./,
    );
    expect(printed[0]).not.to.include("verringert sich");
  });

  it("of a date with an invoice and one without: names the lapsed amount of the one without on its own", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`bookings/${ids[0]}/invoice?sendEmail=false`);

    await withdrawTogether(groupId, ids.slice(0, 2));

    expect(printed[0]).to.match(
      /Rechnung mit der Nummer RG-1-1 vom [\d.]+ wird damit vollständig aufgehoben; der Rechnungsbetrag in Höhe von 40,00 € entfällt\./,
    );
    expect(printed[0]).to.include(
      "Für die Termine ohne Rechnung entfällt der Betrag in Höhe von 40,00 €.",
    );
  });

  it("of a paid date: refunded in full, no word on the invoice", async function () {
    const { groupId, ids } = await seriesOfThree();
    await post(`group-bookings/${groupId}/invoice?sendEmail=false`);
    await post(`group-bookings/${groupId}/pay`);

    await withdraw(ids[0]);

    expect(printed[0]).to.include(
      "Der bereits gezahlte Betrag in Höhe von 40,00 € wird Ihnen vollständig erstattet.",
    );
    expect(printed[0]).not.to.include("Die Rechnung mit der Nummer");
  });
});

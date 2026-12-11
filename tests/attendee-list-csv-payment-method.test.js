/**
 * The CSV of an event's attendee list names the payment method like the
 * receipt: a booking paid by invoice that the administration marked as paid
 * without a payment method is "Rechnung", not "Unbekannt".
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  TENANT,
  ROLE_HOLDER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld, FIXTURE_ID } = require("./helpers/route-world");
const BookingManager = require("../src/commons/data-managers/booking-manager");

describe("the payment method in the attendee list CSV", function () {
  this.timeout(20000);

  let h;

  before(async function () {
    h = await installHarness();
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: ROLE_HOLDER,
      bookables: h.bookables,
    });
  });

  afterEach(function () {
    // The route world answers an event without bookings; put that back.
    BookingManager.getEventBookings.callsFake(async () => []);
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  const booking = (id, fields) => ({
    id,
    tenantId: TENANT,
    bookableItems: [],
    mail: `${id}@example.org`,
    assignedUserId: `${id}@example.org`,
    isPayed: true,
    ...fields,
  });

  const paymentMethods = async () => {
    const res = await h
      .api()
      .get(`/csv/${TENANT}/events/${FIXTURE_ID}/bookings`)
      .set(h.as(ROLE_HOLDER))
      .send();
    expect(res.status).to.equal(200);
    const [header, ...lines] = res.text.replace(/^﻿/, "").split("\r\n");
    const column = header.split(";").indexOf("Zahlungsart");
    return Object.fromEntries(
      lines.map((line) => {
        const cells = line.split(";");
        return [cells[0], cells[column]];
      }),
    );
  };

  it("names Rechnung, the given payment method or Unbekannt", async function () {
    BookingManager.getEventBookings.resolves([
      booking("b-invoice", { paymentMethod: "", paymentProvider: "invoice" }),
      booking("b-transfer", {
        paymentMethod: "TRANSFER",
        paymentProvider: "invoice",
      }),
      booking("b-online", { paymentMethod: "", paymentProvider: "pmPayment" }),
    ]);

    expect(await paymentMethods()).to.deep.equal({
      "b-invoice": "Rechnung",
      "b-transfer": "Überweisung",
      "b-online": "Unbekannt",
    });
  });
});

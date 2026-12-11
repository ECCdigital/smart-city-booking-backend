/**
 * The public routes that look a booking up by its number and the customer's
 * name (ECCdigital/tickets#1606): the refund preview of the public request
 * to cancel and the ownership check. A number the tenant does not know is
 * `404 booking_not_found`, not a server error. Seen through the HTTP form,
 * over the lifecycle harness.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  checkoutBody,
  TENANT,
  CUSTOMER,
} = require("./helpers/booking-lifecycle-harness");
const BookingService = require("../src/commons/services/checkout/booking-service");
const { NotFoundError } = require("../src/errors/BaseError");

const HOUR = 60 * 60 * 1000;
const UNKNOWN = "ZZZZ-ZZZZ";

describe("the public lookup of a booking by number and name", function () {
  let h;

  beforeEach(async function () {
    h = await installHarness({
      bookables: {
        "request-room": bookable({
          id: "request-room",
          title: "Raum (Anfrage)",
          priceCategories: [
            { priceEur: 100, interval: { start: null, end: null } },
          ],
        }),
      },
    });
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();

  /** A request of the customer „Erika Muster“ for 100 €, in two days. */
  async function customersRequest() {
    const timeBegin = Date.now() + 48 * HOUR;
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(
        checkoutBody("request-room", {
          timeBegin,
          timeEnd: timeBegin + 2 * HOUR,
        }),
      );
    expect(res.status).to.equal(200);
    return res.body.data.booking.id;
  }

  const publicPreview = (id, name) =>
    api()
      .get(`/api/${TENANT}/bookings/${id}/cancellation-refund-preview/public`)
      .query({ name });

  it("answers the refund preview of an unknown number with 404 booking_not_found", async function () {
    const res = await publicPreview(UNKNOWN, "x");

    expect(res.status).to.equal(404);
    expect(res.text).to.equal("booking_not_found");
  });

  it("answers the ownership check of an unknown number with 404", async function () {
    const res = await api()
      .get(`/api/${TENANT}/bookings/${UNKNOWN}/verify-ownership`)
      .query({ name: "x" });

    expect(res.status).to.equal(404);
  });

  it("refuses the refund preview of a known booking under a wrong name: 401 booking_name_mismatch", async function () {
    const id = await customersRequest();

    const res = await publicPreview(id, "Max Mustermann");

    expect(res.status).to.equal(401);
    expect(res.text).to.equal("booking_name_mismatch");
  });

  it("answers the refund preview of a known booking under the customer's name", async function () {
    const id = await customersRequest();

    const res = await publicPreview(id, "erika muster");

    expect(res.status).to.equal(200);
    expect(res.body).to.include({
      bookingId: id,
      originalAmountEur: 100,
    });
  });

  it("is booking_not_found, not a TypeError, in the service for an unknown number", async function () {
    let error;
    try {
      await BookingService.verifyBookingOwnership(TENANT, UNKNOWN, "x");
    } catch (err) {
      error = err;
    }

    expect(error).to.be.instanceOf(NotFoundError);
    expect(error.code).to.equal("booking_not_found");
  });
});

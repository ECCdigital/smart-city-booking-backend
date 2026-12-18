/**
 * A series refused for its payment provider, whose dates cannot all be
 * taken back (ECCdigital/tickets#1779): the refusal names the dates that
 * stayed stored, and an error line names each of them, so neither the
 * customer nor the operator is left without the booking that still
 * occupies its period.
 *
 * The routes run for real over the lifecycle harness.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  TENANT,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");
const { captureLogLines } = require("./helpers/log-lines");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const {
  CustomerUploadService,
} = require("../src/commons/services/customer-upload/customer-upload-service");

const UNAVAILABLE = "checkout.payment_provider_unavailable";

describe("a refused series whose dates cannot all be taken back (ECCdigital/tickets#1779)", function () {
  this.timeout(20000);

  let h;
  let log;

  beforeEach(async function () {
    h = await installHarness();
    log = captureLogLines();

    // The provider is switched off; the bookable switches to automatic
    // confirmation between the pre-check and the storing of the dates, so
    // the dates as stored are to be paid at once.
    h.tenant.applications = h.tenant.applications.map((app) =>
      app.id === "giroCockpit" ? { ...app, active: false } : app,
    );
    const checkAtGroupCheckout = CustomerUploadService.checkAtGroupCheckout;
    sinon
      .stub(CustomerUploadService, "checkAtGroupCheckout")
      .callsFake(async (...args) => {
        h.bookables.room.autoCommitBooking = true;
        return checkAtGroupCheckout.apply(CustomerUploadService, args);
      });
  });

  afterEach(async function () {
    try {
      log.stop();
    } finally {
      sinon.restore();
      await h.close();
    }
  });

  const groupCheckout = () =>
    h
      .api()
      .post(`/api/v2/${TENANT}/checkout/group`)
      .set(h.as(CUSTOMER))
      .send({
        checkoutId: "01stays",
        bookableItems: [{ bookableId: "room", amount: 1 }],
        bookingAttempts: [0, 1, 2].map((day) => ({
          timeBegin: TIME_BEGIN + day * DAY,
          timeEnd: TIME_END + day * DAY,
        })),
        name: "Erika Muster",
        mail: CUSTOMER,
        paymentProvider: "giroCockpit",
      });

  it("names the date that stayed in the refusal and in an error line", async function () {
    // The second date cannot be removed; the others go as the harness
    // removes them.
    BookingManager.removeBooking.onSecondCall().rejects(new Error("db gone"));

    const res = await groupCheckout();

    expect(h.store.size).to.equal(1);
    const [survivor] = [...h.store.keys()];
    expect(res.body).to.deep.equal({
      success: false,
      checkoutId: "01stays",
      error: {
        reason: UNAVAILABLE,
        checkType: null,
        params: { paymentProvider: "giroCockpit", bookingIds: [survivor] },
      },
    });
    expect(h.groups.size).to.equal(0);

    const errors = log.lines.filter(
      (line) => line.log_event === "booking.rollback",
    );
    expect(
      errors.map(({ level, booking_id, tenant_id, rollback_step }) => ({
        level,
        booking_id,
        tenant_id,
        rollback_step,
      })),
    ).to.deep.equal([
      {
        level: 50,
        booking_id: survivor,
        tenant_id: TENANT,
        rollback_step: "booking",
      },
    ]);
  });

  it("keeps the plain refusal where every date is taken back", async function () {
    const res = await groupCheckout();

    expect(res.body.error.params).to.deep.equal({
      paymentProvider: "giroCockpit",
    });
    expect(h.store.size).to.equal(0);
    expect(
      log.lines.filter((line) => line.log_event === "booking.rollback"),
    ).to.deep.equal([]);
  });
});

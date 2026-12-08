/**
 * The notice that the payment link of a booking changed,
 * seen through the HTTP form: the admin PUT stamps when it changes the
 * total price (`priceChangedAt`), the payment link mail stamps when it
 * goes out (`paymentLinkSentAt`), „Geänderten Link versenden“ sends it
 * again and „Nicht versenden“ records the dismissal
 * (`paymentLinkNoticeDismissedAt`); no form sets any of them. The Admin
 * UI shows the notice on a booking awaiting payment by a link provider.
 *
 * Runs on the booking lifecycle harness
 * (`helpers/booking-lifecycle-harness.js`).
 */

const { expect } = require("chai");
const sinon = require("sinon");
const BookingManager = require("../src/commons/data-managers/booking-manager");

const {
  installHarness,
  adminForm,
  checkoutBody,
  stateOf,
  TENANT,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");

describe("payment link notice: the price stamp, the link sent and its dismissal", function () {
  let h;

  beforeEach(async function () {
    h = await installHarness();
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();

  async function checkout(bookableId, overrides) {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody(bookableId, overrides));
    expect(res.status).to.equal(200);
    return res.body.data.booking.id;
  }

  /** A request confirmed by the administration: awaiting payment by link. */
  async function approvedBooking() {
    const id = await checkout("room");
    const res = await api()
      .get(`/api/${TENANT}/bookings/${id}/commit`)
      .set(h.as(ADMIN));
    expect(res.status).to.equal(200);
    expect(stateOf(h.stored(id))).to.equal("payment_due");
    h.clearEffects();
    return id;
  }

  /** A customer's series of two slots of a bookable, a day apart. */
  async function groupCheckout(bookableId = "room", overrides = {}) {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout/group`)
      .set(h.as(CUSTOMER))
      .send({
        bookableItems: [{ bookableId, amount: 1 }],
        bookingAttempts: [
          { timeBegin: TIME_BEGIN, timeEnd: TIME_END },
          { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_END + DAY },
        ],
        name: "Erika Muster",
        mail: CUSTOMER,
        paymentProvider: "giroCockpit",
        ...overrides,
      });
    expect(res.status).to.equal(200);
    return res.body.data.groupBooking.id;
  }

  /** A series approved by the administration: awaiting payment by link. */
  async function approvedGroup() {
    const id = await groupCheckout();
    const res = await api()
      .post(`/api/${TENANT}/group-bookings/${id}/commit`)
      .set(h.as(ADMIN));
    expect(res.status).to.equal(200);
    expect(h.members(id).map(stateOf)).to.deep.equal([
      "payment_due",
      "payment_due",
    ]);
    h.clearEffects();
    return id;
  }

  const update = (id, changes) =>
    api()
      .put(`/api/${TENANT}/bookings`)
      .set(h.as(ADMIN))
      .send(adminForm(h.stored(id), changes));
  const repriced = (id) => {
    const { bookableItems, priceEur } = h.stored(id);
    return update(id, {
      bookableItems: bookableItems.map((item) => ({
        ...item,
        manualPriceEur: priceEur + 10,
      })),
    });
  };
  const send = (id, principal = ADMIN) =>
    api()
      .post(`/api/${TENANT}/bookings/${id}/payment-link/send`)
      .set(h.as(principal));
  const dismiss = (id, principal = ADMIN) =>
    api()
      .post(`/api/${TENANT}/bookings/${id}/payment-link-notice/dismiss`)
      .set(h.as(principal));

  /** Runs `act` and answers the moments it ran between. */
  async function timed(act) {
    const before = Date.now();
    const result = await act();
    return { result, before, after: Date.now() };
  }

  describe("the stamps of the lifecycle", function () {
    it("the approval's payment link mail stamps `paymentLinkSentAt`", async function () {
      const id = await checkout("room");

      const { before, after } = await timed(() =>
        api().get(`/api/${TENANT}/bookings/${id}/commit`).set(h.as(ADMIN)),
      );

      expect(h.takeEffects()).to.include(
        "mail.PAYMENT_LINK_AFTER_APPROVAL erika@example.test",
      );
      expect(h.stored(id).paymentLinkSentAt).to.be.within(before, after);
    });

    it("the approval of a group stamps every member it sent the link for", async function () {
      const id = await groupCheckout();

      const { before, after } = await timed(() =>
        api()
          .post(`/api/${TENANT}/group-bookings/${id}/commit`)
          .set(h.as(ADMIN)),
      );

      for (const member of h.members(id)) {
        expect(stateOf(member)).to.equal("payment_due");
        expect(member.paymentLinkSentAt).to.be.within(before, after);
      }
    });

    it("a change of the total price stamps `priceChangedAt`", async function () {
      const id = await approvedBooking();

      const { result: res, before, after } = await timed(() => repriced(id));

      expect(res.status).to.equal(201);
      expect(h.stored(id).priceChangedAt).to.be.within(before, after);
      expect(res.body.priceChangedAt).to.equal(h.stored(id).priceChangedAt);
    });

    it("a change of the period alone does not stamp it", async function () {
      const id = await approvedBooking();

      const res = await update(id, {
        timeBegin: TIME_BEGIN + DAY,
        timeEnd: TIME_END + DAY,
      });

      expect(res.status).to.equal(201);
      expect(h.stored(id)).to.not.have.property("priceChangedAt");
      expect(h.stored(id).invoiceRelevantChangedAt).to.be.a("number");
    });

    it("the form sets none of the three: values it sends are dropped, stored ones kept", async function () {
      const id = await approvedBooking();
      await dismiss(id);
      const { paymentLinkSentAt, paymentLinkNoticeDismissedAt } = h.stored(id);

      const res = await update(id, {
        comment: "Bitte Beamer",
        priceChangedAt: 1,
        paymentLinkSentAt: 2,
        paymentLinkNoticeDismissedAt: 3,
      });

      expect(res.status).to.equal(201);
      expect(h.stored(id)).to.not.have.property("priceChangedAt");
      expect(h.stored(id)).to.include({
        paymentLinkSentAt,
        paymentLinkNoticeDismissedAt,
      });
    });
  });

  describe("POST /bookings/:id/payment-link/send", function () {
    it("sends the link for this booking alone, stamps it and answers the booking", async function () {
      const id = await approvedBooking();
      await repriced(id);
      h.clearEffects();

      const { result: res, before, after } = await timed(() => send(id));

      expect(res.status).to.equal(200);
      expect(res.body.id).to.equal(id);
      expect(res.body.paymentLinkSentAt).to.be.within(before, after);
      expect(res.body.paymentLinkSentAt).to.be.at.least(
        res.body.priceChangedAt,
      );
      expect(res.body).to.not.have.property("customerUploads");
      expect(res.body).to.have.property("customerUploadState");
      expect(stateOf(h.stored(id))).to.equal("payment_due");
      expect(h.takeEffects()).to.deep.equal([
        "payment.paymentRequest B1",
        "mail.PAYMENT_LINK_AFTER_APPROVAL erika@example.test",
      ]);
    });

    it("a stamp that fails after the mail is no failure: 200, the link went out once", async function () {
      const id = await approvedBooking();
      await repriced(id);
      const sentBefore = h.stored(id).paymentLinkSentAt;
      h.clearEffects();
      BookingManager.setPaymentLinkSentAt.rejects(new Error("stamp failed"));

      const res = await send(id);

      expect(res.status).to.equal(200);
      expect(h.stored(id).paymentLinkSentAt).to.equal(sentBefore);
      expect(h.takeEffects()).to.deep.equal([
        "payment.paymentRequest B1",
        "mail.PAYMENT_LINK_AFTER_APPROVAL erika@example.test",
      ]);
    });

    it("refuses a booking not awaiting payment: 409 not_payment_due, nothing sent", async function () {
      const id = await checkout("room");
      h.clearEffects();

      const res = await send(id);

      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: "not_payment_due" });
      expect(h.takeEffects()).to.deep.equal([]);
      expect(h.stored(id)).to.not.have.property("paymentLinkSentAt");
    });

    it("refuses a booking paying by invoice: 409 no_payment_link, nothing sent", async function () {
      const id = await checkout("auto-room", { paymentProvider: "invoice" });
      expect(stateOf(h.stored(id))).to.equal("payment_due");
      h.clearEffects();

      const res = await send(id);

      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: "no_payment_link" });
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("refuses where the tenant's provider answers no link: 409 no_payment_link, nothing sent", async function () {
      const id = await approvedBooking();
      const { paymentLinkSentAt } = h.stored(id);
      h.payment.available = false;

      const res = await send(id);

      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: "no_payment_link" });
      expect(h.takeEffects()).to.deep.equal([]);
      expect(h.stored(id).paymentLinkSentAt).to.equal(paymentLinkSentAt);
    });

    it("answers 404 for a booking it does not know", async function () {
      const res = await send("no-such-booking");

      expect(res.status).to.equal(404);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("is the right of the invoice: the customer is refused with 403", async function () {
      const id = await approvedBooking();

      const res = await send(id, CUSTOMER);

      expect(res.status).to.equal(403);
      expect(h.takeEffects()).to.deep.equal([]);
    });
  });

  describe("POST /bookings/:id/payment-link-notice/dismiss", function () {
    it("records the dismissal and answers the booking with all three moments", async function () {
      const id = await approvedBooking();
      await repriced(id);
      h.clearEffects();

      const { result: res, before, after } = await timed(() => dismiss(id));

      expect(res.status).to.equal(200);
      expect(res.body.paymentLinkNoticeDismissedAt).to.be.within(before, after);
      expect(res.body).to.include({
        priceChangedAt: h.stored(id).priceChangedAt,
        paymentLinkSentAt: h.stored(id).paymentLinkSentAt,
      });
      expect(res.body).to.not.have.property("customerUploads");
      expect(res.body).to.have.property("customerUploadState");
      expect(h.takeEffects()).to.deep.equal([
        "store.dismissPaymentLinkNotice B1",
      ]);
    });

    it("the admin GET of the booking carries all three moments", async function () {
      const id = await approvedBooking();
      await repriced(id);
      await dismiss(id);

      const res = await api()
        .get(`/api/${TENANT}/bookings/${id}`)
        .set(h.as(ADMIN));

      const stored = h.stored(id);
      expect(res.body).to.include({
        priceChangedAt: stored.priceChangedAt,
        paymentLinkSentAt: stored.paymentLinkSentAt,
        paymentLinkNoticeDismissedAt: stored.paymentLinkNoticeDismissedAt,
      });
    });

    it("answers 404 for a booking it does not know, without effect", async function () {
      const res = await dismiss("no-such-booking");

      expect(res.status).to.equal(404);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("is the right of the invoice: the customer is refused with 403", async function () {
      const id = await approvedBooking();

      const res = await dismiss(id, CUSTOMER);

      expect(res.status).to.equal(403);
      expect(h.stored(id)).to.not.have.property("paymentLinkNoticeDismissedAt");
    });
  });

  describe("POST /group-bookings/:id/payment-link/send", function () {
    const sendGroup = (id, principal = ADMIN) =>
      api()
        .post(`/api/${TENANT}/group-bookings/${id}/payment-link/send`)
        .set(h.as(principal));

    it("sends the aggregated link of the series, stamps every member and answers the group", async function () {
      const id = await approvedGroup();
      const [first] = h.members(id);
      await repriced(first.id);
      h.clearEffects();

      const { result: res, before, after } = await timed(() => sendGroup(id));

      expect(res.status).to.equal(200);
      expect(res.body.id).to.equal(id);
      expect(res.body.bookings).to.have.length(2);
      for (const member of res.body.bookings) {
        expect(member.status).to.equal("payment_due");
        expect(member.paymentLinkSentAt).to.be.within(before, after);
        expect(member).to.not.have.property("customerUploads");
      }
      expect(h.takeEffects()).to.deep.equal([
        "payment.paymentRequest B1,B2 aggregated",
        "mail.PAYMENT_LINK_AFTER_APPROVAL erika@example.test",
      ]);
    });

    it("a stamp that fails after the mail is no failure: 200, the link went out once", async function () {
      const id = await approvedGroup();
      const [first] = h.members(id);
      await repriced(first.id);
      h.clearEffects();
      BookingManager.setPaymentLinkSentAt.rejects(new Error("stamp failed"));

      const res = await sendGroup(id);

      expect(res.status).to.equal(200);
      expect(h.takeEffects()).to.deep.equal([
        "payment.paymentRequest B1,B2 aggregated",
        "mail.PAYMENT_LINK_AFTER_APPROVAL erika@example.test",
      ]);
    });

    it("refuses a series not awaiting payment as a whole: 409 not_payment_due, nothing sent", async function () {
      const id = await groupCheckout();
      h.clearEffects();

      const res = await sendGroup(id);

      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: "not_payment_due" });
      expect(res.body.params).to.include({ groupBookingId: id });
      expect(h.takeEffects()).to.deep.equal([]);
      for (const member of h.members(id)) {
        expect(member).to.not.have.property("paymentLinkSentAt");
      }
    });

    it("refuses a series paying by invoice: 409 no_payment_link, nothing sent", async function () {
      const id = await groupCheckout("auto-room", {
        paymentProvider: "invoice",
      });
      h.clearEffects();

      const res = await sendGroup(id);

      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: "no_payment_link" });
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("refuses where the tenant's provider answers no link: 409 no_payment_link, nothing sent", async function () {
      const id = await approvedGroup();
      h.payment.available = false;

      const res = await sendGroup(id);

      expect(res.status).to.equal(409);
      expect(res.body).to.include({ code: "no_payment_link" });
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("answers 404 for a series it does not know", async function () {
      const res = await sendGroup("no-such-group");

      expect(res.status).to.equal(404);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("is the right of the aggregated invoice: the customer is refused with 403", async function () {
      const id = await approvedGroup();

      const res = await sendGroup(id, CUSTOMER);

      expect(res.status).to.equal(403);
      expect(h.takeEffects()).to.deep.equal([]);
    });
  });

  describe("POST /group-bookings/:id/payment-link-notice/dismiss", function () {
    const dismissGroup = (id, principal = ADMIN) =>
      api()
        .post(`/api/${TENANT}/group-bookings/${id}/payment-link-notice/dismiss`)
        .set(h.as(principal));

    it("records the dismissal on every member and answers the group with its members", async function () {
      const id = await approvedGroup();
      const [first] = h.members(id);
      await repriced(first.id);
      h.clearEffects();

      const {
        result: res,
        before,
        after,
      } = await timed(() => dismissGroup(id));

      expect(res.status).to.equal(200);
      expect(res.body.id).to.equal(id);
      for (const member of res.body.bookings) {
        expect(member.paymentLinkNoticeDismissedAt).to.be.within(before, after);
        expect(member.paymentLinkSentAt).to.be.a("number");
        expect(member).to.not.have.property("customerUploads");
      }
      expect(res.body.bookings[0].priceChangedAt).to.equal(
        h.stored(first.id).priceChangedAt,
      );
      expect(h.takeEffects()).to.deep.equal([
        "store.dismissPaymentLinkNotice B1",
        "store.dismissPaymentLinkNotice B2",
      ]);
    });

    it("answers 404 for a series it does not know, without effect", async function () {
      const res = await dismissGroup("no-such-group");

      expect(res.status).to.equal(404);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("is the right of the aggregated invoice: the customer is refused with 403", async function () {
      const id = await approvedGroup();

      const res = await dismissGroup(id, CUSTOMER);

      expect(res.status).to.equal(403);
      for (const member of h.members(id)) {
        expect(member).to.not.have.property("paymentLinkNoticeDismissedAt");
      }
    });
  });
});

/**
 * The notice that an invoice no longer fits its booking,
 * seen through the HTTP form: the admin PUT stamps when it changes the
 * period or the total price (`invoiceRelevantChangedAt`), „Keine neue
 * Rechnung“ records the dismissal (`invoiceNoticeDismissedAt`) for a
 * booking and for every member of a group, and no form sets either.
 * The Admin UI compares both with the newest invoice attachment.
 *
 * Runs on the booking lifecycle harness
 * (`helpers/booking-lifecycle-harness.js`), like the characterization of
 * the lifecycle.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  adminForm,
  checkoutBody,
  TENANT,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");

describe("invoice notice: the change stamp and its dismissal", function () {
  let h;

  beforeEach(async function () {
    h = await installHarness();
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();

  /** A booking awaiting payment by invoice, with its invoice issued. */
  async function invoicedBooking() {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody("auto-room", { paymentProvider: "invoice" }));
    expect(res.status).to.equal(200);
    const id = res.body.data.booking.id;
    const invoice = await api()
      .post(`/api/${TENANT}/bookings/${id}/invoice?sendEmail=false`)
      .set(h.as(ADMIN));
    expect(invoice.status).to.equal(200);
    h.clearEffects();
    return id;
  }

  const update = (id, changes) =>
    api()
      .put(`/api/${TENANT}/bookings`)
      .set(h.as(ADMIN))
      .send(adminForm(h.stored(id), changes));
  const dismiss = (id, principal = ADMIN) =>
    api()
      .post(`/api/${TENANT}/bookings/${id}/invoice-notice/dismiss`)
      .set(h.as(principal));
  const invoices = (id) =>
    h.stored(id).attachments.filter((att) => att.type === "invoice");

  /** Runs `act` and answers the moments it ran between. */
  async function timed(act) {
    const before = Date.now();
    const result = await act();
    return { result, before, after: Date.now() };
  }

  describe("the admin PUT stamps a change of period or price", function () {
    it("moving the period stamps the booking and leaves the invoice as it is", async function () {
      const id = await invoicedBooking();

      const {
        result: res,
        before,
        after,
      } = await timed(() =>
        update(id, { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_END + DAY }),
      );

      expect(res.status).to.equal(201);
      const stamp = h.stored(id).invoiceRelevantChangedAt;
      expect(stamp).to.be.within(before, after);
      expect(res.body.invoiceRelevantChangedAt).to.equal(stamp);
      expect(invoices(id).map((att) => att.invoiceId)).to.deep.equal(["RG-1"]);
      expect(h.takeEffects()).to.not.include("documents.invoice B1");
    });

    it("changing the total price stamps the booking", async function () {
      const id = await invoicedBooking();
      const { bookableItems, priceEur } = h.stored(id);

      const {
        result: res,
        before,
        after,
      } = await timed(() =>
        update(id, {
          bookableItems: bookableItems.map((item) => ({
            ...item,
            manualPriceEur: priceEur + 10,
          })),
        }),
      );

      expect(res.status).to.equal(201);
      expect(h.stored(id).priceEur).to.not.equal(priceEur);
      expect(h.stored(id).invoiceRelevantChangedAt).to.be.within(before, after);
    });

    it("a change of neither leaves the booking unstamped", async function () {
      const id = await invoicedBooking();

      const res = await update(id, { comment: "Bitte Beamer" });

      expect(res.status).to.equal(201);
      expect(h.stored(id).comment).to.equal("Bitte Beamer");
      expect(h.stored(id)).to.not.have.property("invoiceRelevantChangedAt");
    });

    it("a change of neither keeps the stamp and the dismissal of before", async function () {
      const id = await invoicedBooking();
      await update(id, {
        timeBegin: TIME_BEGIN + DAY,
        timeEnd: TIME_END + DAY,
      });
      await dismiss(id);
      const { invoiceRelevantChangedAt, invoiceNoticeDismissedAt } =
        h.stored(id);

      await update(id, { comment: "Bitte Beamer" });

      expect(h.stored(id)).to.include({
        invoiceRelevantChangedAt,
        invoiceNoticeDismissedAt,
      });
    });

    it("the form sets neither moment: values it sends are dropped", async function () {
      const id = await invoicedBooking();

      const res = await update(id, {
        comment: "Bitte Beamer",
        invoiceRelevantChangedAt: 1,
        invoiceNoticeDismissedAt: 2,
      });

      expect(res.status).to.equal(201);
      expect(h.stored(id)).to.not.have.property("invoiceRelevantChangedAt");
      expect(h.stored(id)).to.not.have.property("invoiceNoticeDismissedAt");
    });

    it("the form cannot move a stored moment either", async function () {
      const id = await invoicedBooking();
      await update(id, {
        timeBegin: TIME_BEGIN + DAY,
        timeEnd: TIME_END + DAY,
      });
      await dismiss(id);
      const { invoiceRelevantChangedAt, invoiceNoticeDismissedAt } =
        h.stored(id);

      await update(id, {
        invoiceRelevantChangedAt: 1,
        invoiceNoticeDismissedAt: invoiceRelevantChangedAt + 1,
      });

      expect(h.stored(id)).to.include({
        invoiceRelevantChangedAt,
        invoiceNoticeDismissedAt,
      });
    });
  });

  describe("POST /bookings/:id/invoice-notice/dismiss", function () {
    it("records the dismissal and answers the booking with both moments", async function () {
      const id = await invoicedBooking();
      await update(id, {
        timeBegin: TIME_BEGIN + DAY,
        timeEnd: TIME_END + DAY,
      });
      h.clearEffects();

      const { result: res, before, after } = await timed(() => dismiss(id));

      expect(res.status).to.equal(200);
      expect(res.body.id).to.equal(id);
      expect(res.body.invoiceNoticeDismissedAt).to.be.within(before, after);
      expect(res.body.invoiceRelevantChangedAt).to.equal(
        h.stored(id).invoiceRelevantChangedAt,
      );
      expect(res.body).to.not.have.property("customerUploads");
      expect(res.body).to.have.property("customerUploadState");
      expect(h.takeEffects()).to.deep.equal(["store.dismissInvoiceNotice B1"]);
    });

    it("the admin GET of the booking carries both moments", async function () {
      const id = await invoicedBooking();
      await update(id, {
        timeBegin: TIME_BEGIN + DAY,
        timeEnd: TIME_END + DAY,
      });
      await dismiss(id);

      const res = await api()
        .get(`/api/${TENANT}/bookings/${id}`)
        .set(h.as(ADMIN));

      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        invoiceRelevantChangedAt: h.stored(id).invoiceRelevantChangedAt,
        invoiceNoticeDismissedAt: h.stored(id).invoiceNoticeDismissedAt,
      });
    });

    it("a later change of period or price stamps past the dismissal", async function () {
      const id = await invoicedBooking();
      await dismiss(id);
      const { invoiceNoticeDismissedAt } = h.stored(id);

      await update(id, {
        timeBegin: TIME_BEGIN + DAY,
        timeEnd: TIME_END + DAY,
      });

      expect(h.stored(id).invoiceRelevantChangedAt).to.be.at.least(
        invoiceNoticeDismissedAt,
      );
      expect(h.stored(id).invoiceNoticeDismissedAt).to.equal(
        invoiceNoticeDismissedAt,
      );
    });

    it("answers 404 for a booking it does not know, without effect", async function () {
      const res = await dismiss("no-such-booking");

      expect(res.status).to.equal(404);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("is the right of the invoice: the customer is refused with 403", async function () {
      const id = await invoicedBooking();

      const res = await dismiss(id, CUSTOMER);

      expect(res.status).to.equal(403);
      expect(h.stored(id)).to.not.have.property("invoiceNoticeDismissedAt");
    });
  });

  describe("POST /group-bookings/:id/invoice-notice/dismiss", function () {
    /** A group of two paying by invoice, its aggregated invoice issued. */
    async function invoicedGroup() {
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
          paymentProvider: "invoice",
        });
      expect(res.status).to.equal(200);
      const id = res.body.data.groupBooking.id;
      const invoice = await api()
        .post(`/api/${TENANT}/group-bookings/${id}/invoice?sendEmail=false`)
        .set(h.as(ADMIN));
      expect(invoice.body.success).to.equal(true);
      h.clearEffects();
      return id;
    }

    const dismissGroup = (id, principal = ADMIN) =>
      api()
        .post(`/api/${TENANT}/group-bookings/${id}/invoice-notice/dismiss`)
        .set(h.as(principal));

    it("records the dismissal on every member and answers the group with its members", async function () {
      const id = await invoicedGroup();
      const [first] = h.members(id);
      await update(first.id, {
        timeBegin: TIME_BEGIN + 2 * DAY,
        timeEnd: TIME_END + 2 * DAY,
      });
      h.clearEffects();

      const {
        result: res,
        before,
        after,
      } = await timed(() => dismissGroup(id));

      expect(res.status).to.equal(200);
      expect(res.body.id).to.equal(id);
      for (const member of res.body.bookings) {
        expect(member.invoiceNoticeDismissedAt).to.be.within(before, after);
        expect(member).to.not.have.property("customerUploads");
      }
      expect(res.body.bookings[0].invoiceRelevantChangedAt).to.equal(
        h.stored(first.id).invoiceRelevantChangedAt,
      );
      expect(h.takeEffects()).to.deep.equal([
        "store.dismissInvoiceNotice B1",
        "store.dismissInvoiceNotice B2",
      ]);
    });

    it("the group GET carries both moments on its members", async function () {
      const id = await invoicedGroup();
      const [first] = h.members(id);
      await update(first.id, {
        timeBegin: TIME_BEGIN + 2 * DAY,
        timeEnd: TIME_END + 2 * DAY,
      });
      await dismissGroup(id);

      const res = await api()
        .get(`/api/${TENANT}/group-bookings/${id}?populate=true`)
        .set(h.as(ADMIN));

      expect(res.status).to.equal(200);
      expect(res.body.bookings[0]).to.include({
        invoiceRelevantChangedAt: h.stored(first.id).invoiceRelevantChangedAt,
        invoiceNoticeDismissedAt: h.stored(first.id).invoiceNoticeDismissedAt,
      });
    });

    it("answers 404 for a group it does not know, without effect", async function () {
      const res = await dismissGroup("no-such-group");

      expect(res.status).to.equal(404);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("is the right of the aggregated invoice: the customer is refused with 403", async function () {
      const id = await invoicedGroup();

      const res = await dismissGroup(id, CUSTOMER);

      expect(res.status).to.equal(403);
      for (const member of h.members(id)) {
        expect(member).to.not.have.property("invoiceNoticeDismissedAt");
      }
    });

    it("the group update sets neither moment: it takes the comment alone", async function () {
      const id = await invoicedGroup();

      const res = await api()
        .put(`/api/${TENANT}/group-bookings/${id}`)
        .set(h.as(ADMIN))
        .send({
          updateData: {
            internalComments: "ok",
            invoiceNoticeDismissedAt: 2,
          },
        });

      expect(res.status).to.equal(400);
      for (const member of h.members(id)) {
        expect(member).to.not.have.property("invoiceNoticeDismissedAt");
        expect(member).to.not.have.property("invoiceRelevantChangedAt");
      }
    });
  });
});

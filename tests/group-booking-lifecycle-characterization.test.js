/**
 * Characterization of the group booking lifecycle, seen through the HTTP
 * form: admission by the group checkout, confirmation, payment
 * (administration and aggregated webhook), cancellation and the reprint
 * endpoints of a group. Companion of
 * `booking-lifecycle-characterization.test.js`. Since ticket 8 of the
 * chain the group runs its transitions through the group lifecycle:
 * written and provisioned member by member, then one document and one
 * mail for the group; a write that fails at member k restores the members
 * before it. Each case lists the effects at the seam in the order they
 * happen; the member labels B1, B2 follow the order of the first write.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  stateOf,
  TENANT,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");
const { setDate } = require("./helpers/frozen-date");
const GroupBookingManager = require("../src/commons/data-managers/group-booking-manager");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const MailerService = require("../src/commons/mail-service/mail-service");
const CancellationService = require("../src/commons/services/payment/cancellation-service");
const { decryptBankDetails } = require("../src/commons/utilities/bank-details");

describe("group booking lifecycle today: what each state change does at the seam", function () {
  let h;

  beforeEach(async function () {
    setDate();
    h = await installHarness();
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  // --- the requests ------------------------------------------------------

  const api = () => h.api();

  /** A customer's group checkout of two slots, a day apart. */
  async function groupCheckout(bookableId, overrides = {}) {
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
    return res.body;
  }

  /** A stored group over bookings that exist already. */
  async function seedGroup(bookingIds) {
    await GroupBookingManager.storeGroupBooking({
      id: "G-SEED-TEST",
      tenantId: TENANT,
      bookingIds,
      assignedUserId: CUSTOMER,
      mail: CUSTOMER,
    });
    h.clearEffects();
    return "G-SEED-TEST";
  }

  const commit = (id) =>
    api().post(`/api/${TENANT}/group-bookings/${id}/commit`).set(h.as(ADMIN));
  const pay = (id, body = {}) =>
    api()
      .post(`/api/${TENANT}/group-bookings/${id}/pay`)
      .set(h.as(ADMIN))
      .send(body);
  const reject = (id, body = {}) =>
    api()
      .post(`/api/${TENANT}/group-bookings/${id}/reject`)
      .set(h.as(ADMIN))
      .send(body);
  const states = (groupId) => h.members(groupId).map(stateOf);

  /** A group in a given state, with the rows of getting there forgotten. */
  async function groupIn(state) {
    let id;
    switch (state) {
      case "requested":
        id = (await groupCheckout("room")).data.groupBooking.id;
        break;
      case "payment_due":
        id = (await groupCheckout("auto-room")).data.groupBooking.id;
        break;
      case "confirmed":
        id = (await groupCheckout("auto-room")).data.groupBooking.id;
        await pay(id);
        break;
      default:
        throw new Error(`unknown state ${state}`);
    }
    expect(states(id)).to.deep.equal([state, state]);
    h.clearEffects();
    return id;
  }

  // -----------------------------------------------------------------------

  describe("admission: the group checkout stores the members one by one, then the group is admitted and mails once", function () {
    it("a group of a room to be confirmed arrives requested, one request confirmation for the group", async function () {
      const body = await groupCheckout("room");

      const { groupBooking, payment } = body.data;
      expect(groupBooking.id).to.match(/^G-/);
      expect(groupBooking.bookingIds).to.have.length(2);
      expect(payment).to.equal(null);
      expect(states(groupBooking.id)).to.deep.equal(["requested", "requested"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 requested",
        "store.save B2 requested",
        "access.hold B1",
        "access.hold B2",
        "workflow.onCreate B1",
        "workflow.onCreate B2",
        "mail.BOOKING_REQUEST_CONFIRMATION erika@example.test",
        "mail.INCOMING_BOOKING stadt@example.test",
        "mail.SUPERVISOR_BOOKING_NOTIFICATION chef@example.test",
      ]);
    });

    it("a group confirmed at once arrives payment due and goes on to the aggregated payment link", async function () {
      const body = await groupCheckout("auto-room");

      const { groupBooking, payment } = body.data;
      expect(payment).to.deep.equal({
        provider: "giroCockpit",
        data: { url: "https://pay.example.test" },
      });
      expect(states(groupBooking.id)).to.deep.equal([
        "payment_due",
        "payment_due",
      ]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 payment_due",
        "store.save B2 payment_due",
        "access.hold B1",
        "access.hold B2",
        "workflow.onCreate B1",
        "workflow.onCreate B2",
        // The customer is handed the payment page; no request by mail.
        "mail.INCOMING_BOOKING stadt@example.test",
        "mail.SUPERVISOR_BOOKING_NOTIFICATION chef@example.test",
        "access.refreshHolds B1,B2",
        "payment.createPayment B1,B2 aggregated",
      ]);
    });

    it("a free group confirmed at once arrives confirmed and granted", async function () {
      const body = await groupCheckout("free-room");

      const { groupBooking, payment } = body.data;
      expect(payment).to.equal(null);
      expect(states(groupBooking.id)).to.deep.equal(["confirmed", "confirmed"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 confirmed",
        "store.save B2 confirmed",
        "access.hold B1",
        "access.hold B2",
        "access.provision B1",
        "access.provision B2",
        "workflow.onCreate B1",
        "workflow.onCreate B2",
        "mail.FREE_BOOKING_CONFIRMATION erika@example.test [buchungen.ics]",
        "mail.INCOMING_BOOKING stadt@example.test",
        "mail.SUPERVISOR_BOOKING_NOTIFICATION chef@example.test",
      ]);
    });

    it("the legacy group checkout answers the group booking itself and runs the same effects", async function () {
      const slot = (timeBegin, timeEnd) => ({
        timeBegin,
        timeEnd,
        bookableItems: [
          { bookableId: "room", amount: 1, bookable: { id: "room" } },
        ],
      });

      const res = await api()
        .post(`/api/${TENANT}/checkout/group`)
        .set(h.as(CUSTOMER))
        .send({
          bookingAttempts: [
            slot(TIME_BEGIN, TIME_END),
            slot(TIME_BEGIN + DAY, TIME_END + DAY),
          ],
          contactData: { name: "Erika Muster", mail: CUSTOMER },
          paymentProvider: "giroCockpit",
        });

      expect(res.status).to.equal(200);
      expect(res.body.id).to.match(/^G-/);
      expect(res.body.bookings).to.have.length(2);
      expect(states(res.body.id)).to.deep.equal(["requested", "requested"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 requested",
        "store.save B2 requested",
        "access.hold B1",
        "access.hold B2",
        "workflow.onCreate B1",
        "workflow.onCreate B2",
        "mail.BOOKING_REQUEST_CONFIRMATION erika@example.test",
        "mail.INCOMING_BOOKING stadt@example.test",
        "mail.SUPERVISOR_BOOKING_NOTIFICATION chef@example.test",
      ]);
    });

    it("a group whose members would start in different states is refused by the guard, 409, and never exists: every member and the group are rolled back", async function () {
      const body = await groupCheckout("weekend-free-room", {
        bookingAttempts: [
          { timeBegin: TIME_BEGIN, timeEnd: TIME_END },
          { timeBegin: TIME_BEGIN + 5 * DAY, timeEnd: TIME_END + 5 * DAY },
        ],
      });

      // The guard's ConflictError reaches the v2 controller, which answers
      // every BaseError without a reason of its own as `checkout.unknown`
      // (as it did the hold's error before); the legacy checkout answers 409.
      expect(body.success).to.equal(false);
      expect(h.store.size).to.equal(0);
      expect(h.groups.size).to.equal(0);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 payment_due",
        "store.save B2 confirmed",
        "store.remove B1",
        "store.remove B2",
      ]);
    });

    it("a hold that fails at the second member rolls every member and the group back: the group never existed", async function () {
      h.failing.add("access.hold B2");

      const body = await groupCheckout("room");

      expect(body.success).to.equal(false);
      expect(h.store.size).to.equal(0);
      expect(h.groups.size).to.equal(0);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 requested",
        "store.save B2 requested",
        "access.hold B1",
        "access.hold B2 FAILED",
        "store.remove B1",
        "store.remove B2",
      ]);
    });

    it("a simulated group checkout stores neither the members nor the group and answers the members it would book; the real one stores the group", async function () {
      const res = await api()
        .post(`/api/v2/${TENANT}/checkout/group?simulate=true`)
        .set(h.as(CUSTOMER))
        .send({
          bookableItems: [{ bookableId: "room", amount: 1 }],
          bookingAttempts: [
            { timeBegin: TIME_BEGIN, timeEnd: TIME_END },
            { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_END + DAY },
          ],
          name: "Erika Muster",
          mail: CUSTOMER,
          paymentProvider: "giroCockpit",
        });

      expect(res.status).to.equal(200);
      expect(res.body.data.groupBooking.bookings).to.have.length(2);
      expect(h.store.size).to.equal(0);
      expect(h.groups.size).to.equal(0);
      expect(h.takeEffects()).to.deep.equal([]);

      const { groupBooking } = (await groupCheckout("room")).data;
      expect(h.groups.has(groupBooking.id)).to.equal(true);
      expect(states(groupBooking.id)).to.deep.equal(["requested", "requested"]);
    });
  });

  // -----------------------------------------------------------------------

  describe("confirmation: POST /group-bookings/:id/commit", function () {
    it("confirms member by member, the workflow events after the writes, then one aggregated payment request", async function () {
      const id = await groupIn("requested");

      const res = await commit(id);

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(true);
      expect(res.body.data.bookings.map((b) => b.isCommitted)).to.deep.equal([
        true,
        true,
      ]);
      expect(states(id)).to.deep.equal(["payment_due", "payment_due"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 payment_due",
        "store.save B2 payment_due",
        "workflow.onCommit B1",
        "workflow.onCommit B2",
        "payment.paymentRequest B1,B2 aggregated",
        "mail.PAYMENT_LINK_AFTER_APPROVAL erika@example.test",
      ]);
    });

    it("confirms a free group, grants each member and sends one free booking confirmation", async function () {
      const { groupBooking } = (await groupCheckout("free-request-room")).data;
      expect(states(groupBooking.id)).to.deep.equal(["requested", "requested"]);
      h.clearEffects();

      const res = await commit(groupBooking.id);

      expect(res.status).to.equal(200);
      expect(states(groupBooking.id)).to.deep.equal(["confirmed", "confirmed"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 confirmed",
        "store.save B2 confirmed",
        "access.provision B1",
        "access.provision B2",
        "workflow.onCommit B1",
        "workflow.onCommit B2",
        "mail.FREE_BOOKING_CONFIRMATION erika@example.test [buchungen.ics]",
      ]);
    });

    it("answers success without a payment service, the payment request left out", async function () {
      const id = await groupIn("requested");
      h.payment.available = false;

      const res = await commit(id);

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(true);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 payment_due",
        "store.save B2 payment_due",
        "workflow.onCommit B1",
        "workflow.onCommit B2",
      ]);
    });

    it("mails the organizer of a ticket group on confirmation, once for the group (the block was dead before), and refuses a confirmed group with 409", async function () {
      const first = await h.manualBooking("ticket");
      const second = await h.manualBooking("ticket");
      const requested = await seedGroup([first.id, second.id]);

      const res = await commit(requested);

      expect(res.status).to.equal(200);
      expect(states(requested)).to.deep.equal(["payment_due", "payment_due"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 payment_due",
        "store.save B2 payment_due",
        "workflow.onCommit B1",
        "workflow.onCommit B2",
        "payment.paymentRequest B1,B2 aggregated",
        "mail.PAYMENT_LINK_AFTER_APPROVAL erika@example.test",
        "mail.NEW_BOOKING orga@example.test",
        "mail.NEW_BOOKING orga@example.test",
      ]);

      // Paid already, the group is not a request: the guard refuses it
      // (before, it was confirmed a second time as a free group).
      const third = await h.manualBooking("ticket", {
        isCommitted: true,
        isPayed: true,
      });
      const fourth = await h.manualBooking("ticket", {
        isCommitted: true,
        isPayed: true,
      });
      await GroupBookingManager.storeGroupBooking({
        id: "G-SEED-PAID",
        tenantId: TENANT,
        bookingIds: [third.id, fourth.id],
        assignedUserId: CUSTOMER,
        mail: CUSTOMER,
      });
      h.clearEffects();

      const paid = await commit("G-SEED-PAID");

      expect(paid.status).to.equal(409);
      expect(paid.body.code).to.equal("invalid_transition");
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("a write that fails at the second member restores the first: nothing else runs, the group is still requested, 500 (the first member stayed confirmed before)", async function () {
      const id = await groupIn("requested");
      h.failing.add("store.save B2");

      const res = await commit(id);

      expect(res.status).to.equal(500);
      expect(res.body).to.deep.equal({ message: "booking_commit_failed" });
      expect(states(id)).to.deep.equal(["requested", "requested"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 payment_due",
        "store.save B2 FAILED",
        "store.restore B1 requested",
      ]);
    });

    it("refuses a group that is not a request: 409 invalid_transition, no second payment request (was a 200 with one)", async function () {
      const id = await groupIn("payment_due");

      const res = await commit(id);

      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("invalid_transition");
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("answers 404 for a group it does not know", async function () {
      const res = await commit("G-UNKNOWN");

      expect(res.status).to.equal(404);
      expect(res.body.code).to.equal("group_booking_not_found");
    });

    it("refuses a group whose members differ in state, 200 with the consistency error, without effect", async function () {
      const first = await h.manualBooking("room");
      const second = await h.manualBooking("room", { isCommitted: true });
      const id = await seedGroup([first.id, second.id]);

      const res = await commit(id);

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(false);
      expect(res.body.errors.map((error) => error.code)).to.deep.equal([
        "STATUS_MISMATCH",
      ]);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("names every member that deviates from the first in meta.bookingIds", async function () {
      const first = await h.manualBooking("room");
      const second = await h.manualBooking("room", { isCommitted: true });
      const third = await h.manualBooking("room");
      const fourth = await h.manualBooking("room", { isCommitted: true });
      const id = await seedGroup([first.id, second.id, third.id, fourth.id]);

      const res = await commit(id);

      expect(res.body.errors).to.have.length(1);
      expect(res.body.errors[0].code).to.equal("STATUS_MISMATCH");
      expect(res.body.errors[0].meta.bookingIds).to.deep.equal([
        second.id,
        fourth.id,
      ]);
    });

    it("names the one deviating member when it is the first: the state of the majority is the reference", async function () {
      const first = await h.manualBooking("room", { isCommitted: true });
      const second = await h.manualBooking("room");
      const third = await h.manualBooking("room");
      const id = await seedGroup([first.id, second.id, third.id]);

      const res = await commit(id);

      expect(res.body.errors).to.have.length(1);
      expect(res.body.errors[0].code).to.equal("STATUS_MISMATCH");
      expect(res.body.errors[0].meta).to.include({ status: "requested" });
      expect(res.body.errors[0].meta.bookingIds).to.deep.equal([first.id]);
    });

    it("confirms a request of a free and a priced member: the same state, though the flags differ", async function () {
      const free = await h.manualBooking("free-request-room");
      const priced = await h.manualBooking("room");
      expect([stateOf(free), stateOf(priced)]).to.deep.equal([
        "requested",
        "requested",
      ]);
      expect(free.isPayed).to.not.equal(priced.isPayed);
      const id = await seedGroup([free.id, priced.id]);

      const res = await commit(id);

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(true);
      expect(states(id)).to.deep.equal(["confirmed", "payment_due"]);
    });
  });

  // -----------------------------------------------------------------------

  describe("payment: POST /group-bookings/:id/pay and the aggregated webhook", function () {
    it("pays member by member, grants each, then one aggregated receipt attached to each, the workflow event per member (it never fired before), one confirmation", async function () {
      const id = await groupIn("payment_due");

      const res = await pay(id, { paymentMethod: "CASH" });

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(true);
      expect(res.body.data.bookings.map((b) => b.isPayed)).to.deep.equal([
        true,
        true,
      ]);
      expect(states(id)).to.deep.equal(["confirmed", "confirmed"]);
      for (const member of h.members(id)) {
        expect(member.paymentMethod).to.equal("CASH");
        expect(member.attachments.map((att) => att.receiptId)).to.deep.equal([
          "RE-1",
        ]);
      }
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 confirmed",
        "store.save B2 confirmed",
        "access.provision B1",
        "access.provision B2",
        "documents.aggregatedReceipt B1,B2",
        "store.attach B1 receipt",
        "store.attach B2 receipt",
        "workflow.onPay B1",
        "workflow.onPay B2",
        "mail.BOOKING_CONFIRMATION erika@example.test [RE-1.pdf,buchungen.ics]",
      ]);
    });

    it("the aggregated webhook runs the same transition, whether it names the members or the group", async function () {
      const id = await groupIn("payment_due");
      const [first, second] = h.groups.get(id).bookingIds;

      const byMembers = await h.webhook(
        `ids=${first},${second}&aggregated=true`,
      );

      expect(byMembers.status).to.equal(200);
      expect(states(id)).to.deep.equal(["confirmed", "confirmed"]);
      expect(h.members(id).map((m) => m.paymentMethod)).to.deep.equal([
        "CREDIT_CARD",
        "CREDIT_CARD",
      ]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 confirmed",
        "store.save B2 confirmed",
        "access.provision B1",
        "access.provision B2",
        "documents.aggregatedReceipt B1,B2",
        "store.attach B1 receipt",
        "store.attach B2 receipt",
        "workflow.onPay B1",
        "workflow.onPay B2",
        "mail.BOOKING_CONFIRMATION erika@example.test [RE-1.pdf,buchungen.ics]",
      ]);

      const other = await groupIn("payment_due");
      const byGroup = await h.webhook(`id=${other}&aggregated=true`);

      expect(byGroup.status).to.equal(200);
      expect(states(other)).to.deep.equal(["confirmed", "confirmed"]);
      expect(h.takeEffects()).to.include(
        "mail.BOOKING_CONFIRMATION erika@example.test [RE-2.pdf,buchungen.ics]",
      );
    });

    it("a receipt that fails is recorded: the group is paid without it, the confirmation goes out without it, 200 (was a 500)", async function () {
      const id = await groupIn("payment_due");
      h.failing.add("documents.aggregatedReceipt");

      const res = await pay(id);

      expect(res.status).to.equal(200);
      expect(states(id)).to.deep.equal(["confirmed", "confirmed"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 confirmed",
        "store.save B2 confirmed",
        "access.provision B1",
        "access.provision B2",
        "documents.aggregatedReceipt B1,B2 FAILED",
        "workflow.onPay B1",
        "workflow.onPay B2",
        "mail.BOOKING_CONFIRMATION erika@example.test [buchungen.ics]",
      ]);
    });

    it("a write that fails at the second member restores the first: the group still awaits payment, 500", async function () {
      const id = await groupIn("payment_due");
      h.failing.add("store.save B2");

      const res = await pay(id);

      expect(res.status).to.equal(500);
      expect(res.body).to.deep.equal({
        message: "set_aggregated_booking_payed_failed",
      });
      expect(states(id)).to.deep.equal(["payment_due", "payment_due"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 confirmed",
        "store.save B2 FAILED",
        "store.restore B1 payment_due",
      ]);
    });

    it("refuses to pay a group that is not awaiting payment: 409 invalid_transition, no second receipt (was a 200 with one)", async function () {
      const id = await groupIn("confirmed");

      const res = await pay(id);

      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("invalid_transition");
      expect(h.takeEffects()).to.deep.equal([]);

      const [first, second] = h.groups.get(id).bookingIds;
      const webhook = await h.webhook(`ids=${first},${second}&aggregated=true`);

      expect(webhook.status).to.equal(409);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("a grant that fails at one member is logged; the group is paid and mailed", async function () {
      const id = await groupIn("payment_due");
      h.failing.add("access.provision B1");

      const res = await pay(id);

      expect(res.status).to.equal(200);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 confirmed",
        "store.save B2 confirmed",
        "access.provision B1 FAILED",
        "access.provision B2",
        "documents.aggregatedReceipt B1,B2",
        "store.attach B1 receipt",
        "store.attach B2 receipt",
        "workflow.onPay B1",
        "workflow.onPay B2",
        "mail.BOOKING_CONFIRMATION erika@example.test [RE-1.pdf,buchungen.ics]",
        "mail.ACCESS_PROVISION_FAILED stadt@example.test",
      ]);
    });

    it("the confirmation of the payment carries the aggregated receipt and the `mailAttach` documents of the members (the receipt replaced them before)", async function () {
      // Awaiting payment, the customer gets no mail at the checkout: the
      // payment page is the answer.
      const { groupBooking } = (await groupCheckout("room-with-doc")).data;
      expect(
        h.takeEffects().filter((row) => row.startsWith("mail.BOOKING_")),
      ).to.deep.equal([]);

      await pay(groupBooking.id);

      expect(h.takeEffects()).to.include(
        "mail.BOOKING_CONFIRMATION erika@example.test [RE-1.pdf,Hausordnung.pdf,buchungen.ics]",
      );
    });
  });

  // -----------------------------------------------------------------------

  describe("cancellation: POST /group-bookings/:id/reject", function () {
    it("cancels member by member with the refund audit, revokes each, issues one cancellation document after the writes, the workflow event per member, then one cancel mail", async function () {
      const id = await groupIn("confirmed");

      const res = await reject(id, { reason: "Halle gesperrt" });

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(true);
      expect(states(id)).to.deep.equal(["cancelled", "cancelled"]);
      for (const member of h.members(id)) {
        expect(member.rejectionReason).to.equal("Halle gesperrt");
        expect(member.cancellationRefund).to.include({
          origin: "admin",
          cancelledByUserId: ADMIN,
        });
        expect(member.attachments.map((att) => att.type)).to.deep.equal([
          "receipt",
          "cancellation",
        ]);
        expect(member.cancellationRefund.cancelledFrom).to.equal("confirmed");
      }
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 cancelled [receipt]",
        "store.save B2 cancelled [receipt]",
        "access.revoke B1",
        "access.revoke B2",
        "documents.aggregatedCancellation B1,B2",
        "store.attach B1 cancellation",
        "store.attach B2 cancellation",
        "workflow.onReject B1",
        "workflow.onReject B2",
        "mail.BOOKING_CANCEL erika@example.test [ST-1.pdf]",
      ]);
    });

    it("`skipCancellation` leaves the document out", async function () {
      const id = await groupIn("confirmed");

      const res = await reject(id, { reason: "", skipCancellation: true });

      expect(res.status).to.equal(200);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 cancelled [receipt]",
        "store.save B2 cancelled [receipt]",
        "access.revoke B1",
        "access.revoke B2",
        "workflow.onReject B1",
        "workflow.onReject B2",
        "mail.BOOKING_CANCEL erika@example.test",
      ]);
    });

    it("rejects a requested group free of charge: no document, the rejection mail", async function () {
      const id = await groupIn("requested");

      const res = await reject(id, { reason: "Kein Platz" });

      expect(res.status).to.equal(200);
      expect(states(id)).to.deep.equal(["rejected", "rejected"]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 rejected",
        "store.save B2 rejected",
        "access.revoke B1",
        "access.revoke B2",
        "workflow.onReject B1",
        "workflow.onReject B2",
        "mail.BOOKING_REJECTION erika@example.test",
      ]);
    });

    it("refuses a group whose members differ in state, without effect", async function () {
      const first = await h.manualBooking("room");
      const second = await h.manualBooking("room", { isCommitted: true });
      const id = await seedGroup([first.id, second.id]);

      const res = await reject(id, { reason: "" });

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(false);
      expect(res.body.errors.map((error) => error.code)).to.deep.equal([
        "STATUS_MISMATCH",
      ]);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("a cancel mail that fails is recorded: the group is cancelled, 200 (was a 500)", async function () {
      const id = await groupIn("confirmed");
      h.failing.add("mail.BOOKING_CANCEL");

      const res = await reject(id, { reason: "" });

      expect(res.status).to.equal(200);
      expect(states(id)).to.deep.equal(["cancelled", "cancelled"]);
      expect(h.takeEffects().at(-1)).to.equal(
        "mail.BOOKING_CANCEL erika@example.test [ST-1.pdf] FAILED",
      );
    });

    it("a cancellation document that fails is recorded: the group is cancelled without it, the mail goes out without attachment", async function () {
      const id = await groupIn("confirmed");
      h.failing.add("documents.aggregatedCancellation");

      const res = await reject(id, { reason: "" });

      expect(res.status).to.equal(200);
      expect(states(id)).to.deep.equal(["cancelled", "cancelled"]);
      expect(h.takeEffects().slice(-3)).to.deep.equal([
        "workflow.onReject B1",
        "workflow.onReject B2",
        "mail.BOOKING_CANCEL erika@example.test",
      ]);
    });

    it("a write that fails at the second member restores the first: the group stands, no document, no mail, 500", async function () {
      const id = await groupIn("confirmed");
      h.failing.add("store.save B2");

      const res = await reject(id, { reason: "" });

      expect(res.status).to.equal(500);
      expect(res.body).to.deep.equal({ message: "booking_rejection_failed" });
      expect(states(id)).to.deep.equal(["confirmed", "confirmed"]);
      expect(h.members(id).map((m) => m.cancellationRefund)).to.deep.equal([
        undefined,
        undefined,
      ]);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 cancelled [receipt]",
        "store.save B2 FAILED",
        "store.restore B1 confirmed",
      ]);
    });

    it("refuses to cancel a group that is cancelled: 409 invalid_transition, no second document (was a 200 with one)", async function () {
      const id = await groupIn("confirmed");
      await reject(id, { reason: "" });
      h.clearEffects();

      const res = await reject(id, { reason: "again" });

      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("invalid_transition");
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("a revoke that fails at one member is logged; the group is cancelled and mailed", async function () {
      const id = await groupIn("confirmed");
      h.failing.add("access.revoke B2");

      const res = await reject(id, { reason: "" });

      expect(res.status).to.equal(200);
      expect(h.takeEffects()).to.deep.equal([
        "store.save B1 cancelled [receipt]",
        "store.save B2 cancelled [receipt]",
        "access.revoke B1",
        "access.revoke B2 FAILED",
        "documents.aggregatedCancellation B1,B2",
        "store.attach B1 cancellation",
        "store.attach B2 cancellation",
        "workflow.onReject B1",
        "workflow.onReject B2",
        "mail.BOOKING_CANCEL erika@example.test [ST-1.pdf]",
      ]);
    });
  });

  // -----------------------------------------------------------------------

  describe("reprint: POST /group-bookings/:id/receipt and /invoice", function () {
    it("reprints one aggregated receipt as a revision under the same number, attached to every member, and answers the group", async function () {
      const id = await groupIn("confirmed");

      const res = await api()
        .post(`/api/${TENANT}/group-bookings/${id}/receipt`)
        .set(h.as(ADMIN));

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(true);
      for (const member of res.body.data.bookings) {
        expect(
          member.attachments.map((att) => [att.receiptId, att.revision]),
        ).to.deep.equal([
          ["RE-1", 1],
          ["RE-1", 2],
        ]);
      }
      expect(h.takeEffects()).to.deep.equal([
        "documents.aggregatedReceipt B1,B2",
        "store.attach B1 receipt",
        "store.attach B2 receipt",
      ]);
    });

    it("refuses the receipt of an unpaid group as a consistency error", async function () {
      const id = await groupIn("payment_due");

      const res = await api()
        .post(`/api/${TENANT}/group-bookings/${id}/receipt`)
        .set(h.as(ADMIN));

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(false);
      expect(res.body.errors.map((error) => error.code)).to.deep.equal([
        "PAYED_STATUS",
      ]);
      expect(h.takeEffects()).to.deep.equal([]);
    });

    it("issues one aggregated invoice for a group paying by invoice and mails it unless told not to", async function () {
      const { groupBooking } = (
        await groupCheckout("auto-room", { paymentProvider: "invoice" })
      ).data;
      const id = groupBooking.id;
      h.clearEffects();

      const silent = await api()
        .post(`/api/${TENANT}/group-bookings/${id}/invoice?sendEmail=false`)
        .set(h.as(ADMIN));

      expect(silent.status).to.equal(200);
      expect(silent.body.success).to.equal(true);
      for (const member of silent.body.data.bookings) {
        expect(member.attachments.map((att) => att.invoiceId)).to.deep.equal([
          "RG-1",
        ]);
      }
      expect(h.takeEffects()).to.deep.equal([
        "documents.aggregatedInvoice B1,B2",
        "store.attach B1 invoice",
        "store.attach B2 invoice",
      ]);

      const mailed = await api()
        .post(`/api/${TENANT}/group-bookings/${id}/invoice`)
        .set(h.as(ADMIN));

      expect(mailed.status).to.equal(200);
      expect(h.takeEffects()).to.deep.equal([
        "documents.aggregatedInvoice B1,B2",
        "store.attach B1 invoice",
        "store.attach B2 invoice",
        "mail.INVOICE erika@example.test [RG-1-r2.pdf]",
      ]);
    });

    it("refuses the invoice of a group not paying by invoice as a consistency error", async function () {
      const id = await groupIn("payment_due");

      const res = await api()
        .post(`/api/${TENANT}/group-bookings/${id}/invoice`)
        .set(h.as(ADMIN));

      expect(res.status).to.equal(200);
      expect(res.body.success).to.equal(false);
      expect(res.body.errors.map((error) => error.code)).to.deep.equal([
        "INVOICE_PAYMENT_REQUIRED",
      ]);
      expect(h.takeEffects()).to.deep.equal([]);
    });
  });

  describe("the cancellation request of a series with the link of one of its dates", function () {
    const BANK_DETAILS = {
      accountHolder: "Erika Muster",
      bankName: "Sparkasse",
      iban: "DE89370400440532013000",
      bic: "COBADEFFXXX",
    };
    const NOT_OFFERED = {
      offered: false,
      bookings: [],
      paid: false,
      refundPreview: null,
      openRequest: false,
    };

    /** A series of `count` dates, a day apart, as `status` leaves it. */
    async function series(count, status = "confirmed") {
      const { data } = await groupCheckout(
        status === "requested" ? "room" : "auto-room",
        {
          bookingAttempts: Array.from({ length: count }, (_, day) => ({
            timeBegin: TIME_BEGIN + day * DAY,
            timeEnd: TIME_END + day * DAY,
          })),
        },
      );
      const { id, bookingIds } = data.groupBooking;
      if (status === "confirmed") await pay(id);
      expect(states(id)).to.deep.equal(Array(count).fill(status));
      h.clearEffects();
      return bookingIds;
    }

    const readForm = (id) =>
      api()
        .get(`/api/${TENANT}/bookings/${id}/request-reject`)
        .query({ token: h.cancellationToken(id) });

    /** The dates the view names, by the day of the series they are on. */
    const daysOf = ({ bookings }) =>
      bookings.map(({ timeBegin }) => (timeBegin - TIME_BEGIN) / DAY);

    /** Of five dates one is over, one cancelled, one not for the booker. */
    async function seriesWithTwoLeft() {
      const ids = await series(5);
      Object.assign(h.stored(ids[0]), { timeBegin: 1, timeEnd: 2 });
      await api()
        .post(`/api/${TENANT}/bookings/${ids[1]}/reject`)
        .set(h.as(ADMIN))
        .send({ reason: "Defekt" });
      h.stored(ids[2]).cancellationPolicy = { userCancellable: false };
      h.clearEffects();
      return ids;
    }

    const requestCancellation = (id, body = {}) =>
      api()
        .post(`/api/${TENANT}/bookings/${id}/request-reject`)
        .send({
          token: h.cancellationToken(id),
          scope: "series",
          reason: "Krank",
          ...body,
        });

    const requestsOf = (id) =>
      h.stored(id).hooks.filter((hook) => hook.type === "REJECT");

    /** The ids of the request at each date, `undefined` for none. */
    const requestIdsOf = (ids) =>
      ids.map((id) => {
        const requests = requestsOf(id);
        expect(requests.length).to.be.at.most(1);
        return requests[0]?.id;
      });

    const lastMail = () => MailerService.send.lastCall.args[0];

    /** The links of a mail as a client reads them, its entities decoded. */
    const linksOf = (html) =>
      [...html.matchAll(/href="([^"]*)"/g)].map(
        ([, href]) =>
          new URL(
            href.replace(/&#x3D;/g, "=").replace(/&amp;/g, "&"),
            "https://pages.example.test",
          ),
      );

    const storedOf = (ids) => JSON.stringify(ids.map((id) => h.stored(id)));

    /**
     * Holds every write of a date that comes in until the test lets it go:
     * `arrived(n)` resolves once the n-th such write waits, `go(n)` lets it
     * through, or fail as the database would with `{ failing: true }`.
     */
    function holdWritesOf(id) {
      const write = BookingManager.storeBookingIfStatus;
      const slots = [];
      const slot = (n) => {
        slots[n] ??= {
          arrived: Promise.withResolvers(),
          gate: Promise.withResolvers(),
        };
        return slots[n];
      };
      let writes = 0;
      BookingManager.storeBookingIfStatus = async (...args) => {
        if (args[0].id !== id) return write(...args);
        const { arrived, gate } = slot((writes += 1));
        arrived.resolve();
        const { failing = false } = await gate.promise;
        if (failing) throw new Error("store.save failed");
        return write(...args);
      };
      return {
        arrived: (n) => slot(n).arrived.promise,
        go: (n, how = {}) => slot(n).gate.resolve(how),
      };
    }

    const reinstate = async (id) => {
      const res = await api()
        .post(`/api/${TENANT}/bookings/${id}/reinstate`)
        .set(h.as(ADMIN))
        .send({});
      expect(res.status).to.equal(200);
    };

    describe("the view of the cancellation page", function () {
      it("names the dates the whole series takes and the sum of their refund, and no id", async function () {
        h.tenant.cancellationRefundTiers = [
          { hoursBeforeStart: 0, refundPercentage: 25 },
        ];
        const ids = await seriesWithTwoLeft();

        const res = await readForm(ids[3]);

        expect(res.status).to.equal(200);
        expect(res.body.series).to.deep.equal({
          offered: true,
          bookings: [3, 4].map((day) => ({
            title: "Raum (sofort)",
            bookableTitles: ["Raum (sofort)"],
            timeBegin: TIME_BEGIN + day * DAY,
            timeEnd: TIME_END + day * DAY,
          })),
          paid: true,
          refundPreview: {
            originalAmountEur: 80,
            refundAmountEur: 20,
            cancellationFeeEur: 60,
          },
          openRequest: false,
        });
        const [groupId] = h.groups.keys();
        for (const id of [groupId, ids[4]]) {
          expect(res.text).not.to.include(id);
        }
      });

      it("offers the rest of the series at a date that is over or cancelled itself", async function () {
        const [over, cancelled] = await seriesWithTwoLeft();

        for (const [id, blockedReason] of [
          [over, "ended"],
          [cancelled, "cancelled"],
        ]) {
          const { body } = await readForm(id);
          expect(body).to.include({ cancellable: false, blockedReason });
          expect(daysOf(body.series)).to.deep.equal([3, 4]);
        }
      });

      it("does not offer the series where its dates are in different states", async function () {
        const ids = await series(3, "requested");
        await api()
          .get(`/api/${TENANT}/bookings/${ids[2]}/commit`)
          .set(h.as(ADMIN));
        expect(h.stored(ids[2]).status).to.equal("payment_due");

        const { body } = await readForm(ids[0]);

        expect(body.cancellable).to.equal(true);
        expect(body.series).to.deep.equal(NOT_OFFERED);
      });

      it("does not offer the series where one date is left", async function () {
        const ids = await series(2);
        h.stored(ids[0]).cancellationPolicy = { userCancellable: false };

        const { body } = await readForm(ids[1]);

        expect(body.cancellable).to.equal(true);
        expect(body.series).to.deep.equal(NOT_OFFERED);
      });

      it("reads an unpaid series as not paid", async function () {
        const ids = await series(2, "requested");

        const { body } = await readForm(ids[0]);

        expect(body.series).to.include({ offered: true, paid: false });
      });
    });

    describe("POST /bookings/:id/request-reject with scope: series", function () {
      it("leaves one request at each date that can still be cancelled, the others untouched, and one mail", async function () {
        const ids = await seriesWithTwoLeft();
        const others = storedOf(ids.slice(0, 3));

        const res = await requestCancellation(ids[3], {
          bankDetails: BANK_DETAILS,
        });

        expect(res.status).to.equal(201);
        expect(storedOf(ids.slice(0, 3))).to.equal(others);
        const [[first], [second]] = ids.slice(3).map(requestsOf);
        expect(second).to.deep.equal(first);
        expect(first.payload.reason).to.equal("Krank");
        expect(decryptBankDetails(first.payload.bankDetails)).to.deep.equal(
          BANK_DETAILS,
        );
        expect(ids.slice(3).map((id) => h.stored(id).status)).to.deep.equal([
          "confirmed",
          "confirmed",
        ]);
        expect(h.takeEffects()).to.deep.equal([
          "store.save B4 confirmed [receipt]",
          "store.save B5 confirmed [receipt]",
          "mail.VERIFY_BOOKING_REJECTION erika@example.test",
        ]);
      });

      it("takes the whole series with the link of one date from its mail, and the mail to confirm names every date, the sum and one link", async function () {
        h.tenant.cancellationRefundTiers = [
          { hoursBeforeStart: 0, refundPercentage: 25 },
        ];
        const ids = await series(3);
        const confirmation = lastMail();
        expect(confirmation.type).to.equal("BOOKING_CONFIRMATION");
        const tokens = linksOf(confirmation.html)
          .filter((url) =>
            /\/(cancellation|request-reject)\//.test(url.pathname),
          )
          .map((url) => url.searchParams.get("token"));
        expect(tokens).to.have.length(3);

        const res = await requestCancellation(ids[1], { token: tokens[1] });

        expect(res.status).to.equal(201);
        const [requestId, ...others] = requestIdsOf(ids);
        expect(others).to.deep.equal([requestId, requestId]);
        const mail = lastMail();
        expect(mail.type).to.equal("VERIFY_BOOKING_REJECTION");
        for (const id of ids) expect(mail.html).to.include(id);
        const text = mail.html.replace(/\s+/g, " ");
        expect(text).to.match(/bezahlten Betrags: 30,00 € von 120,00 €/);
        expect(text).to.include("Einbehaltener Betrag: 90,00 €");
        const links = linksOf(mail.html).filter(
          (url) => url.protocol !== "mailto:",
        );
        expect(links).to.have.length(1);
        expect(links[0].searchParams.get("hookId")).to.equal(requestId);
      });

      it("leads the mail to confirm to the storefront where there is one, at the first of the dates", async function () {
        const before = process.env.STORE_FRONT_URL;
        process.env.STORE_FRONT_URL = "https://store.example.test";
        try {
          const ids = await seriesWithTwoLeft();

          const res = await requestCancellation(ids[4]);

          expect(res.status).to.equal(201);
          const [requestId] = requestIdsOf([ids[3]]);
          expect(linksOf(lastMail().html).map(({ href }) => href)).to.include(
            `https://store.example.test/cancellation/${TENANT}/${ids[3]}/confirm?hookId=${requestId}`,
          );
        } finally {
          if (before === undefined) delete process.env.STORE_FRONT_URL;
          else process.env.STORE_FRONT_URL = before;
        }
      });

      it("leaves out a date deleted before that its series still names", async function () {
        const ids = await series(3);
        h.store.delete(ids[2]);
        expect(daysOf((await readForm(ids[0])).body.series)).to.deep.equal([
          0, 1,
        ]);

        const res = await requestCancellation(ids[0]);

        expect(res.status).to.equal(201);
        const [first, second] = requestIdsOf(ids.slice(0, 2));
        expect(first).to.be.a("string").and.equal(second);
      });

      it("takes the one date of the link without a scope or with the scope booking", async function () {
        const ids = await series(2);

        for (const scope of [undefined, null, "booking"]) {
          h.stored(ids[0]).hooks = [];
          const res = await requestCancellation(ids[0], { scope });
          expect(res.status).to.equal(201);
          expect(requestIdsOf(ids)[0]).to.be.a("string");
          expect(requestIdsOf(ids)[1]).to.equal(undefined);
        }
      });

      it("drops the bank details of an unpaid series at every date, unchecked", async function () {
        const ids = await series(2, "requested");

        const res = await requestCancellation(ids[0], {
          bankDetails: { ...BANK_DETAILS, iban: "DE00" },
        });

        expect(res.status).to.equal(201);
        for (const id of ids) {
          const { payload } = requestsOf(id)[0];
          expect(payload.reason).to.equal("Krank");
          expect(payload).not.to.have.property("bankDetails");
        }
      });

      it("takes the place of an older request for one date, also in the view", async function () {
        const ids = await series(2);
        await requestCancellation(ids[0], { scope: "booking" });
        const [single] = requestIdsOf(ids);
        expect((await readForm(ids[1])).body).to.deep.include({
          openRequest: false,
        });
        expect((await readForm(ids[1])).body.series.openRequest).to.equal(true);

        await requestCancellation(ids[1]);

        const [first, second] = requestIdsOf(ids);
        expect(first).to.be.a("string").and.not.equal(single);
        expect(second).to.equal(first);
      });

      it("gives way to a later request for one date there alone", async function () {
        const ids = await series(3);
        await requestCancellation(ids[0]);
        const [shared] = requestIdsOf(ids);

        await requestCancellation(ids[1], {
          scope: "booking",
          reason: "Anders",
        });

        const [first, single, third] = requestIdsOf(ids);
        expect([first, third]).to.deep.equal([shared, shared]);
        expect(single).not.to.equal(shared);
        expect(requestsOf(ids[1])[0].payload.reason).to.equal("Anders");
      });

      it("mails the amounts as of the request, also where a date is paid before the mail goes out", async function () {
        const ids = await series(2, "payment_due");
        const write = BookingManager.storeBookingIfStatus;
        BookingManager.storeBookingIfStatus = async (...args) => {
          const previous = await write(...args);
          if (args[0].id === ids[1]) h.stored(ids[0]).status = "confirmed";
          return previous;
        };

        expect((await requestCancellation(ids[0])).status).to.equal(201);

        // As for dates not paid: the sum is of both, one of them due then.
        expect(lastMail().html).to.not.include("Erstattungsbetrag");
      });

      it("a write that fails at the last date leaves every date as it was, an older request too, and no mail", async function () {
        const ids = await series(3);
        await requestCancellation(ids[0], { scope: "booking" });
        const before = storedOf(ids);
        h.clearEffects();
        h.failing.add("store.save B3");

        const res = await requestCancellation(ids[1]);

        expect(res.status).to.equal(500);
        expect(storedOf(ids)).to.equal(before);
        expect(
          h.takeEffects().filter((row) => /^mail/.test(row)),
        ).to.deep.equal([]);
      });

      it("a date that leaves its state while the request is written leaves every date as it was: 409 invalid_transition", async function () {
        const ids = await series(2);
        const write = BookingManager.storeBookingIfStatus;
        BookingManager.storeBookingIfStatus = async (...args) => {
          BookingManager.storeBookingIfStatus = write;
          h.stored(ids[1]).status = "cancelled";
          return write(...args);
        };

        const res = await requestCancellation(ids[0]);

        expect(res.status).to.equal(409);
        expect(res.body.code).to.equal("invalid_transition");
        expect(requestIdsOf(ids)).to.deep.equal([undefined, undefined]);
        expect(
          h.takeEffects().filter((row) => /^mail/.test(row)),
        ).to.deep.equal([]);
      });

      describe("where a write fails takes back its own request alone", function () {
        /** Runs `change` after the first date is written, before the second. */
        function beforeTheSecondWrite(change) {
          const write = BookingManager.storeBookingIfStatus;
          let writes = 0;
          BookingManager.storeBookingIfStatus = async (...args) => {
            writes += 1;
            if (writes === 2) {
              BookingManager.storeBookingIfStatus = write;
              await change();
            }
            return write(...args);
          };
        }

        it("a payment that came in meanwhile stays, the request replaced is back", async function () {
          const ids = await series(2, "payment_due");
          await requestCancellation(ids[0], { scope: "booking" });
          const [older] = requestIdsOf(ids);
          beforeTheSecondWrite(() => {
            Object.assign(h.stored(ids[0]), {
              status: "confirmed",
              timePaid: 1,
            });
            h.stored(ids[1]).status = "cancelled";
          });

          const res = await requestCancellation(ids[0]);

          expect(res.status).to.equal(409);
          expect(h.stored(ids[0])).to.include({
            status: "confirmed",
            timePaid: 1,
          });
          expect(requestIdsOf(ids)).to.deep.equal([older, undefined]);
        });

        it("a newer request that came in meanwhile stays", async function () {
          const ids = await series(2);
          await requestCancellation(ids[0], { scope: "booking" });
          beforeTheSecondWrite(async () => {
            await requestCancellation(ids[0], {
              scope: "booking",
              reason: "Neuer",
            });
            h.stored(ids[1]).status = "cancelled";
          });

          const res = await requestCancellation(ids[0]);

          expect(res.status).to.equal(409);
          expect(
            requestsOf(ids[0]).map(({ payload }) => payload.reason),
          ).to.deep.equal(["Neuer"]);
        });

        it("a cancellation that came in meanwhile leaves no request behind", async function () {
          const ids = await series(2);
          await requestCancellation(ids[0], { scope: "booking" });
          beforeTheSecondWrite(async () => {
            await api()
              .post(`/api/${TENANT}/bookings/${ids[0]}/reject`)
              .set(h.as(ADMIN))
              .send({ reason: "Defekt" });
            h.stored(ids[1]).status = "cancelled";
          });

          expect((await requestCancellation(ids[0])).status).to.equal(409);

          expect(h.stored(ids[0]).status).to.equal("cancelled");
          expect(requestIdsOf(ids)).to.deep.equal([undefined, undefined]);
        });
      });

      describe("where two requests overlap", function () {
        /**
         * A series of two with a request open at the first date, and two
         * requests for the series, both written there and waiting before
         * the second date: `finish` lets one go on and answers for it.
         */
        async function twoRequestsWaiting() {
          const ids = await series(2);
          await requestCancellation(ids[0], {
            scope: "booking",
            reason: "Alter",
          });
          const [older] = requestIdsOf(ids);
          const writes = holdWritesOf(ids[1]);
          const answers = [];
          for (const [index, reason] of ["X", "Y"].entries()) {
            answers.push(
              requestCancellation(ids[0], {
                reason,
                bankDetails: BANK_DETAILS,
              }).then((res) => res),
            );
            await writes.arrived(index + 1);
          }
          const finish = async (which, how) => {
            writes.go(which, how);
            return await answers[which - 1];
          };
          return { ids, older, finish };
        }

        const reasonsAt = (id) =>
          requestsOf(id).map(({ payload }) => payload.reason);

        for (const [what, order] of [
          ["the first fails first", [1, 2]],
          ["the second fails first", [2, 1]],
        ]) {
          it(`and both fail, the date has back the one before both, its link cancels it: ${what}`, async function () {
            const { ids, older, finish } = await twoRequestsWaiting();

            for (const which of order) {
              const res = await finish(which, { failing: true });
              expect(res.status).to.equal(500);
            }

            expect(requestIdsOf(ids)).to.deep.equal([older, undefined]);
            expect(storedOf(ids)).not.to.include("bankDetails");
            const res = await api().get(
              `/api/${TENANT}/bookings/${ids[0]}/hooks/${older}/release`,
            );
            expect(res.status).to.equal(200);
            expect(h.stored(ids[0]).status).to.equal("cancelled");
          });
        }

        it("and the first alone fails, the second stands at every date", async function () {
          const { ids, finish } = await twoRequestsWaiting();

          expect((await finish(1, { failing: true })).status).to.equal(500);
          expect((await finish(2)).status).to.equal(201);

          expect(ids.map(reasonsAt)).to.deep.equal([["Y"], ["Y"]]);
        });

        for (const [what, order] of [
          ["the first is through first", [1, 2]],
          ["the second fails first", [2, 1]],
        ]) {
          it(`and the second alone fails, the first stands at every date: ${what}`, async function () {
            const { ids, finish } = await twoRequestsWaiting();

            for (const which of order) {
              await finish(which, { failing: which === 2 });
            }

            expect(ids.map(reasonsAt)).to.deep.equal([["X"], ["X"]]);
          });
        }

        it("each holds while it is written what it holds afterwards", async function () {
          const { ids, finish } = await twoRequestsWaiting();
          const written = JSON.parse(JSON.stringify(h.stored(ids[0]).hooks));

          await finish(1);
          await finish(2);

          expect(written.length).to.equal(3);
          expect(written[2].payload).to.have.all.keys(
            "reason",
            "bankDetails",
            "series",
          );
          expect(requestsOf(ids[0])).to.deep.equal([written[2]]);
        });

        it("and both come through, the later one alone stands", async function () {
          const { ids, finish } = await twoRequestsWaiting();

          await finish(1);
          await finish(2);

          expect(ids.map(reasonsAt)).to.deep.equal([["Y"], ["Y"]]);
        });
      });

      describe("where it overlaps with a cancellation that is taken back", function () {
        /**
         * A series of two with the request „Alter“ at both dates, then the
         * request „Neuer“ and the cancellation `cancel` starts, both written
         * at the first date and waiting before the second.
         */
        async function requestAndCancellationWaiting(cancel) {
          const ids = await series(2);
          await requestCancellation(ids[0], { reason: "Alter" });
          const [older] = requestIdsOf(ids);
          const writes = holdWritesOf(ids[1]);
          const request = requestCancellation(ids[0], {
            reason: "Neuer",
            bankDetails: BANK_DETAILS,
          }).then((res) => res);
          await writes.arrived(1);
          const cancellation = cancel(ids, older).then((res) => res);
          await writes.arrived(2);
          expect(h.stored(ids[0]).status).to.equal("cancelled");
          // Whatever comes after the two is not held.
          writes.go(3);
          return {
            ids,
            finishRequest: (how) => (writes.go(1, how), request),
            finishCancellation: (how) => (writes.go(2, how), cancellation),
          };
        }

        const reasonsAt = (id) =>
          requestsOf(id).map(({ payload }) => payload.reason);

        const byStaff = () =>
          reject([...h.groups.keys()][0], { reason: "Defekt" });
        const byTheOlderLink = (ids, older) =>
          api().get(`/api/${TENANT}/bookings/${ids[0]}/hooks/${older}/release`);

        for (const [who, cancel] of [
          ["the administration's", byStaff],
          ["the confirmation of the older one", byTheOlderLink],
        ]) {
          it(`the request that came through meanwhile stands at every date, its link cancels them: ${who}`, async function () {
            const { ids, finishRequest, finishCancellation } =
              await requestAndCancellationWaiting(cancel);

            expect((await finishRequest()).status).to.equal(201);
            const res = await finishCancellation({
              failing: cancel === byStaff,
            });
            expect(res.status).to.equal(cancel === byStaff ? 500 : 409);

            expect(ids.map((id) => h.stored(id).status)).to.deep.equal([
              "confirmed",
              "confirmed",
            ]);
            expect(ids.map(reasonsAt)).to.deep.equal([["Neuer"], ["Neuer"]]);
            const [{ id }] = requestsOf(ids[0]);
            const release = await api().get(
              `/api/${TENANT}/bookings/${ids[0]}/hooks/${id}/release`,
            );
            expect(release.status).to.equal(200);
            expect(
              release.body.bookings.map(({ outcome }) => outcome),
            ).to.deep.equal(["cancelled", "cancelled"]);
          });

          it(`the request that failed meanwhile does not come back: ${who}`, async function () {
            const { ids, finishRequest, finishCancellation } =
              await requestAndCancellationWaiting(cancel);

            expect((await finishRequest({ failing: true })).status).to.equal(
              500,
            );
            await finishCancellation({ failing: true });

            expect(ids.map(reasonsAt)).to.deep.equal([["Alter"], ["Alter"]]);
          });

          for (const [end, failing, reasons] of [
            ["fails", true, ["Alter"]],
            ["comes through", false, ["Neuer"]],
          ]) {
            it(`the request that ${end} only afterwards ends as it would have: ${who}`, async function () {
              const { ids, finishRequest, finishCancellation } =
                await requestAndCancellationWaiting(cancel);

              await finishCancellation({ failing: true });
              await finishRequest({ failing });

              expect(ids.map(reasonsAt)).to.deep.equal([reasons, reasons]);
            });
          }
        }
      });

      describe("is refused, nothing stored and no mail", function () {
        async function expectRefused(ids, body, status, code, id = ids[0]) {
          h.clearEffects();
          const before = JSON.stringify([...h.store]);
          const res = await requestCancellation(id, body);
          expect(res.status).to.equal(status);
          expect(res.body).to.deep.equal({ code, message: code });
          expect(JSON.stringify([...h.store])).to.equal(before);
          expect(h.takeEffects()).to.deep.equal([]);
        }

        it("where a date left the state of the others since the view", async function () {
          const ids = await series(3, "requested");
          expect((await readForm(ids[0])).body.series.offered).to.equal(true);
          await api()
            .get(`/api/${TENANT}/bookings/${ids[2]}/commit`)
            .set(h.as(ADMIN));

          await expectRefused(ids, {}, 409, "series_not_cancellable");
        });

        it("where one date is left", async function () {
          const ids = await series(2);
          Object.assign(h.stored(ids[0]), { timeBegin: 1, timeEnd: 2 });

          await expectRefused(ids, {}, 409, "series_not_cancellable", ids[1]);
        });

        it("for a booking without a series", async function () {
          const { id } = await h.manualBooking("auto-room");

          await expectRefused([id], {}, 409, "series_not_cancellable");
        });

        it("with the token of another series or another date", async function () {
          const others = await series(2);
          const ids = await series(2);

          for (const id of [others[0], ids[1]]) {
            await expectRefused(
              ids,
              { token: h.cancellationToken(id) },
              404,
              "booking_not_found",
            );
          }
        });

        it("with a scope it does not know, a missing reason or a wrong IBAN", async function () {
          const ids = await series(2);

          for (const [body, code] of [
            [{ scope: "group" }, "scope_invalid"],
            [{ reason: " " }, "reason_required"],
            [{ bankDetails: { iban: "DE00" } }, "iban_invalid"],
          ]) {
            await expectRefused(ids, body, 400, code);
          }
        });
      });
    });

    describe("the confirmation: GET /bookings/:id/hooks/:hookId/release with the one link of the series", function () {
      /** Requests the cancellation of the series; answers its one link. */
      async function requestSeries(ids, body) {
        const res = await requestCancellation(ids[0], body);
        expect(res.status).to.equal(201);
        const link = linkToConfirm();
        h.clearEffects();
        return link;
      }

      /** What the link of the last mail to confirm names. */
      function linkToConfirm() {
        const mail = lastMail();
        expect(mail.type).to.equal("VERIFY_BOOKING_REJECTION");
        const url = linksOf(mail.html).find(({ searchParams }) =>
          searchParams.has("hookId"),
        );
        return {
          // In the query of the Admin UI's link, the path of the storefront's.
          id:
            url.searchParams.get("id") ??
            url.pathname.match(/([^/]+)\/confirm$/)[1],
          hookId: url.searchParams.get("hookId"),
        };
      }

      const hookRoute =
        (name) =>
        ({ id, hookId }) =>
          api().get(`/api/${TENANT}/bookings/${id}/hooks/${hookId}/${name}`);
      const preview = hookRoute("cancellation-refund-preview");
      const release = hookRoute("release");

      const statesOf = (ids) => ids.map((id) => h.stored(id).status);

      /** The outcome the answer names per date, by its place in `ids`. */
      const outcomesOf = ({ body }, ids) =>
        ids.map((id) => body.bookings.find((date) => date.id === id)?.outcome);

      it("cancels every date with one document, which alone carries the bank details, and one mail", async function () {
        const ids = await series(3);
        const link = await requestSeries(ids, { bankDetails: BANK_DETAILS });

        const res = await release(link);

        expect(res.status).to.equal(200);
        expect(res.body.bookings[1]).to.deep.equal({
          id: ids[1],
          tenantId: TENANT,
          title: "Raum (sofort)",
          bookableTitles: ["Raum (sofort)"],
          timeBegin: TIME_BEGIN + DAY,
          timeEnd: TIME_END + DAY,
          outcome: "cancelled",
          blockedReason: null,
        });
        expect(outcomesOf(res, ids)).to.deep.equal(Array(3).fill("cancelled"));
        expect(statesOf(ids)).to.deep.equal(Array(3).fill("cancelled"));
        for (const id of ids) {
          expect(h.stored(id).hooks).to.deep.equal([]);
          expect(h.stored(id).rejectionReason).to.equal("Krank");
          expect(h.stored(id).cancellationRefund).to.include({
            origin: "user",
            cancelledFrom: "confirmed",
          });
        }
        const { options } = CancellationService.render.lastCall.args[0];
        expect(options).to.deep.include({
          alreadyPaid: true,
          cancellationReason: "Krank",
          bankDetails: BANK_DETAILS,
        });
        expect(storedOf(ids)).not.to.include("bankDetails");
        expect(h.takeEffects()).to.deep.equal([
          "store.save B1 cancelled [receipt]",
          "store.save B2 cancelled [receipt]",
          "store.save B3 cancelled [receipt]",
          "access.revoke B1",
          "access.revoke B2",
          "access.revoke B3",
          "documents.aggregatedCancellation B1,B2,B3",
          "store.attach B1 cancellation",
          "store.attach B2 cancellation",
          "store.attach B3 cancellation",
          "workflow.onReject B1",
          "workflow.onReject B2",
          "workflow.onReject B3",
          "mail.BOOKING_CANCEL erika@example.test [ST-1.pdf]",
        ]);
      });

      const cancelByStaff = (id) =>
        api()
          .post(`/api/${TENANT}/bookings/${id}/reject`)
          .set(h.as(ADMIN))
          .send({ reason: "Defekt" });

      const over = (id) =>
        Object.assign(h.stored(id), { timeBegin: 1, timeEnd: 2 });

      /** The mails and documents since, the other effects left aside. */
      const papers = () =>
        h.takeEffects().filter((row) => /^(mail|documents)\./.test(row));

      it("cancels the dates still carrying the request alone: one is cancelled by staff, one requested anew, one over, one never requested", async function () {
        const ids = await series(6);
        h.stored(ids[5]).cancellationPolicy = { userCancellable: false };
        const link = await requestSeries(ids);
        await cancelByStaff(ids[2]);
        await requestCancellation(ids[3], { scope: "booking" });
        const own = linkToConfirm();
        over(ids[4]);
        const untouched = storedOf(ids.slice(2));
        h.clearEffects();

        const res = await release(link);

        expect(res.status).to.equal(200);
        expect(
          ids.map((id) => {
            const date = res.body.bookings.find((entry) => entry.id === id);
            return date && [date.outcome, date.blockedReason];
          }),
        ).to.deep.equal([
          ["cancelled", null],
          ["cancelled", null],
          ["left_out", "cancelled"],
          ["left_out", "replaced"],
          ["left_out", "ended"],
          undefined,
        ]);
        expect(statesOf(ids.slice(0, 2))).to.deep.equal([
          "cancelled",
          "cancelled",
        ]);
        expect(storedOf(ids.slice(2))).to.equal(untouched);
        const mail = lastMail();
        expect(ids.map((id) => mail.html.includes(id))).to.deep.equal([
          true,
          true,
          false,
          false,
          false,
          false,
        ]);
        expect(papers()).to.deep.equal([
          "documents.aggregatedCancellation B1,B2",
          "mail.BOOKING_CANCEL erika@example.test [ST-2.pdf]",
        ]);

        expect((await release(own)).status).to.equal(200);
        expect(h.stored(ids[3]).status).to.equal("cancelled");
      });

      describe("counts also where the date it names is out", function () {
        const OUT = {
          "requested anew on its own": (id) =>
            requestCancellation(id, { scope: "booking" }),
          "cancelled on its own": (id) => cancelByStaff(id),
          deleted: (id) => {
            h.store.delete(id);
            const [group] = h.groups.values();
            group.bookingIds = group.bookingIds.filter((other) => other !== id);
          },
        };
        for (const [what, leave] of Object.entries(OUT)) {
          it(what, async function () {
            const ids = await series(3);
            const link = await requestSeries(ids);
            expect(link.id).to.equal(ids[0]);
            await leave(ids[0]);
            h.clearEffects();

            expect((await preview(link)).body.cancellable).to.equal(true);
            const res = await release(link);

            expect(res.status).to.equal(200);
            expect(outcomesOf(res, ids.slice(1))).to.deep.equal([
              "cancelled",
              "cancelled",
            ]);
            expect(statesOf(ids.slice(1))).to.deep.equal([
              "cancelled",
              "cancelled",
            ]);
            expect(papers()[0]).to.equal(
              "documents.aggregatedCancellation B2,B3",
            );
          });
        }
      });

      it("is a 404 with the number of a booking the request was not for", async function () {
        const ids = await series(3);
        h.stored(ids[2]).cancellationPolicy = { userCancellable: false };
        const { hookId } = await requestSeries(ids);
        const before = storedOf(ids);

        for (const id of [ids[2], "ZZZZ-ZZZZ"]) {
          for (const res of [
            await preview({ id, hookId }),
            await release({ id, hookId }),
          ]) {
            expect(res.status).to.equal(404);
            expect(res.body.code).to.equal("booking_hook_not_found");
          }
        }
        expect(storedOf(ids)).to.equal(before);
      });

      const payAlone = async (id) => {
        const res = await api()
          .post(`/api/${TENANT}/bookings/${id}/pay`)
          .set(h.as(ADMIN));
        expect(res.status).to.equal(200);
      };

      /** A series requested awaiting payment, two of its dates paid since. */
      async function requestedThenPaid() {
        const ids = await series(3, "payment_due");
        const link = await requestSeries(ids);
        await payAlone(ids[0]);
        await payAlone(ids[1]);
        expect(statesOf(ids)).to.deep.equal([
          "confirmed",
          "confirmed",
          "payment_due",
        ]);
        h.clearEffects();
        return { ids, link };
      }

      describe("where its dates are in different states by now", function () {
        it("cancels state by state, each with its own document and mail, one date alone as a single booking", async function () {
          const { ids, link } = await requestedThenPaid();

          const res = await release(link);

          expect(res.status).to.equal(200);
          expect(outcomesOf(res, ids)).to.deep.equal(
            Array(3).fill("cancelled"),
          );
          expect(statesOf(ids)).to.deep.equal(Array(3).fill("cancelled"));
          expect(
            ids.map((id) => h.stored(id).cancellationRefund.cancelledFrom),
          ).to.deep.equal(["confirmed", "confirmed", "payment_due"]);
          expect(papers()).to.deep.equal([
            "documents.aggregatedCancellation B1,B2",
            "mail.BOOKING_CANCEL erika@example.test [ST-1.pdf]",
            "documents.cancellation B3",
            "mail.BOOKING_CANCEL erika@example.test [ST-2.pdf]",
          ]);
          expect(
            CancellationService.render
              .getCalls()
              .map(({ args: [{ options }] }) => options.alreadyPaid),
          ).to.deep.equal([true, false]);
        });

        it("keeps the cancellation of one state where the other fails; the same link confirms that again", async function () {
          const { ids, link } = await requestedThenPaid();
          const before = storedOf(ids.slice(0, 2));
          h.failing.add("store.save B2");

          const res = await release(link);

          expect(res.status).to.equal(200);
          expect(outcomesOf(res, ids)).to.deep.equal([
            "failed",
            "failed",
            "cancelled",
          ]);
          expect(storedOf(ids.slice(0, 2))).to.equal(before);
          expect(h.stored(ids[2]).status).to.equal("cancelled");
          expect(papers()).to.deep.equal([
            "documents.cancellation B3",
            "mail.BOOKING_CANCEL erika@example.test [ST-1.pdf]",
          ]);

          h.failing.clear();
          const again = await release(link);

          expect(again.status).to.equal(200);
          expect(outcomesOf(again, ids)).to.deep.equal([
            "cancelled",
            "cancelled",
            "left_out",
          ]);
          expect(papers()).to.deep.equal([
            "documents.aggregatedCancellation B1,B2",
            "mail.BOOKING_CANCEL erika@example.test [ST-2.pdf]",
          ]);
        });

        it("says of a date a second click cancelled meanwhile that it is cancelled, not that it failed", async function () {
          const { ids, link } = await requestedThenPaid();
          const write = BookingManager.storeBookingIfStatus;
          let second;
          BookingManager.storeBookingIfStatus = async (...args) => {
            if (args[0].id === ids[2]) {
              BookingManager.storeBookingIfStatus = write;
              second = await release(link);
            }
            return write(...args);
          };

          const res = await release(link);

          expect(outcomesOf(second, ids)).to.deep.equal([
            "left_out",
            "left_out",
            "cancelled",
          ]);
          expect(res.status).to.equal(200);
          expect(outcomesOf(res, ids)).to.deep.equal([
            "cancelled",
            "cancelled",
            "left_out",
          ]);
          expect(res.body.bookings[2].blockedReason).to.equal("cancelled");
        });

        /** Runs `change` while the first state is written. */
        function whileTheFirstIsWritten(change) {
          const write = BookingManager.storeBookingIfStatus;
          BookingManager.storeBookingIfStatus = async (...args) => {
            BookingManager.storeBookingIfStatus = write;
            await change();
            return write(...args);
          };
        }

        it("leaves out a date that is over by the time its state comes up", async function () {
          const { ids, link } = await requestedThenPaid();
          whileTheFirstIsWritten(() =>
            Object.assign(h.stored(ids[2]), { timeBegin: 1, timeEnd: 2 }),
          );

          const res = await release(link);

          expect(res.status).to.equal(200);
          expect(outcomesOf(res, ids)).to.deep.equal([
            "cancelled",
            "cancelled",
            "left_out",
          ]);
          expect(res.body.bookings[2].blockedReason).to.equal("ended");
          expect(h.stored(ids[2]).status).to.equal("payment_due");
        });

        it("does not name a date deleted by the time its state comes up", async function () {
          const { ids, link } = await requestedThenPaid();
          whileTheFirstIsWritten(() => h.store.delete(ids[2]));

          const res = await release(link);

          expect(res.status).to.equal(200);
          expect(
            res.body.bookings.map(({ id, outcome }) => [id, outcome]),
          ).to.deep.equal([
            [ids[0], "cancelled"],
            [ids[1], "cancelled"],
          ]);
        });

        it("is an error where no state could be cancelled, and the same link confirms again", async function () {
          const { ids, link } = await requestedThenPaid();
          const before = storedOf(ids);
          h.failing.add("store.save");

          const res = await release(link);

          expect(res.status).to.equal(500);
          expect(storedOf(ids)).to.equal(before);
          expect(papers()).to.deep.equal([]);

          h.failing.clear();
          expect((await release(link)).status).to.equal(200);
          expect(statesOf(ids)).to.deep.equal(Array(3).fill("cancelled"));
        });
      });

      it("does not name a date deleted between the choice of the dates and their cancellation", async function () {
        const ids = await series(3);
        const link = await requestSeries(ids);
        const read = GroupBookingManager.getGroupBooking;
        GroupBookingManager.getGroupBooking = async (...args) => {
          GroupBookingManager.getGroupBooking = read;
          const group = await read(...args);
          h.store.delete(ids[2]);
          group.bookingIds = ids.slice(0, 2);
          return group;
        };

        const res = await release(link);

        expect(res.status).to.equal(200);
        expect(
          res.body.bookings.map(({ id, outcome }) => [id, outcome]),
        ).to.deep.equal([
          [ids[0], "cancelled"],
          [ids[1], "cancelled"],
        ]);
      });

      it("cancels a series still requested without a document, with the mail of a cancellation", async function () {
        const ids = await series(2, "requested");
        const link = await requestSeries(ids);

        const res = await release(link);

        expect(res.status).to.equal(200);
        expect(statesOf(ids)).to.deep.equal(["rejected", "rejected"]);
        expect(h.stored(ids[0]).cancellationRefund).to.include({
          origin: "user",
          rejection: false,
        });
        expect(papers()).to.deep.equal([
          "mail.BOOKING_CANCEL erika@example.test",
        ]);
      });

      it("where no date is left cancels nothing and says so: 409 no_date_cancellable", async function () {
        const ids = await series(2);
        const link = await requestSeries(ids);
        over(ids[0]);
        h.stored(ids[1]).cancellationPolicy = { userCancellable: false };
        const before = storedOf(ids);

        const res = await release(link);

        expect(res.status).to.equal(409);
        expect(res.body.code).to.equal("no_date_cancellable");
        expect(storedOf(ids)).to.equal(before);
        expect(h.takeEffects()).to.deep.equal([]);
      });

      it("cancels each date once where it is confirmed twice at the same moment", async function () {
        const ids = await series(3);
        const link = await requestSeries(ids);

        const answers = await Promise.all([release(link), release(link)]);

        expect(answers.map(({ status }) => status)).to.include(200);
        expect(answers.map(({ status }) => status)).not.to.include(500);
        expect(answers.filter(({ status }) => status === 200)).to.have.length(
          1,
        );
        expect(statesOf(ids)).to.deep.equal(Array(3).fill("cancelled"));
        expect(papers()).to.deep.equal([
          "documents.aggregatedCancellation B1,B2,B3",
          "mail.BOOKING_CANCEL erika@example.test [ST-1.pdf]",
        ]);
      });

      it("a date requested anew while the request is confirmed stays, and the others with it until the next confirmation", async function () {
        const ids = await series(3);
        const link = await requestSeries(ids);
        const write = BookingManager.storeBookingIfStatus;
        BookingManager.storeBookingIfStatus = async (...args) => {
          BookingManager.storeBookingIfStatus = write;
          await requestCancellation(ids[2], { scope: "booking" });
          return write(...args);
        };

        const res = await release(link);

        expect(res.status).to.equal(409);
        expect(res.body.code).to.equal("cancellation_request_changed");
        expect(statesOf(ids)).to.deep.equal(Array(3).fill("confirmed"));

        expect(outcomesOf(await release(link), ids)).to.deep.equal([
          "cancelled",
          "cancelled",
          "left_out",
        ]);
        expect(h.stored(ids[2]).status).to.equal("confirmed");
      });

      describe("where a write fails takes back its own cancellation alone", function () {
        /** Confirms the link; `change` runs between the two writes. */
        async function failingAtTheSecond(ids, link, change = () => {}) {
          const writes = holdWritesOf(ids[1]);
          const answer = release(link).then((res) => res);
          await writes.arrived(1);
          expect(statesOf(ids)).to.deep.equal(["cancelled", "confirmed"]);
          await change();
          writes.go(1, { failing: true });
          const res = await answer;
          expect(res.status).to.equal(500);
        }

        it("without another change the date is as it was, its request too", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids, { bankDetails: BANK_DETAILS });
          const before = storedOf(ids);

          await failingAtTheSecond(ids, link);

          expect(storedOf(ids)).to.equal(before);
        });

        it("a date reinstated and requested anew meanwhile keeps the new request, whose link cancels it", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);
          let newer;

          await failingAtTheSecond(ids, link, async () => {
            await reinstate(ids[0]);
            await requestCancellation(ids[0], {
              scope: "booking",
              reason: "Neuer",
            });
            newer = linkToConfirm();
          });

          expect(statesOf(ids)).to.deep.equal(["confirmed", "confirmed"]);
          expect(requestIdsOf(ids)).to.deep.equal([newer.hookId, link.hookId]);
          expect(requestsOf(ids[0])[0].payload.reason).to.equal("Neuer");
          expect((await release(newer)).status).to.equal(200);
          expect(h.stored(ids[0]).status).to.equal("cancelled");
        });

        it("a date reinstated and cancelled again meanwhile stays cancelled", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);

          await failingAtTheSecond(ids, link, async () => {
            await reinstate(ids[0]);
            await cancelByStaff(ids[0]);
          });

          expect(statesOf(ids)).to.deep.equal(["cancelled", "confirmed"]);
          expect(h.stored(ids[0]).rejectionReason).to.equal("Defekt");
        });

        it("a date whose refund was settled meanwhile stays cancelled", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);

          await failingAtTheSecond(ids, link, () =>
            BookingManager.setRefundState(
              TENANT,
              ids[0],
              { refundState: "completed", completedAt: 1 },
              undefined,
            ),
          );

          expect(statesOf(ids)).to.deep.equal(["cancelled", "confirmed"]);
          expect(h.stored(ids[0]).cancellationRefund).to.include({
            refundState: "completed",
            refundCompletedAt: 1,
          });
        });

        it("what else was changed at the date meanwhile stays, the cancellation is taken back", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);

          await failingAtTheSecond(ids, link, () => {
            h.stored(ids[0]).internalComments = "Schlüssel fehlt";
          });

          expect(h.stored(ids[0])).to.deep.include({
            status: "confirmed",
            rejectionReason: "",
            internalComments: "Schlüssel fehlt",
          });
          expect(h.stored(ids[0]).cancellationRefund).to.equal(undefined);
          expect(requestIdsOf(ids)).to.deep.equal([link.hookId, link.hookId]);
        });
      });

      describe("names a date as cancelled only where it stays cancelled", function () {
        /** How the answer reads for a date: its outcome, or why it is out. */
        const readOf = ({ body }, id) => {
          const { outcome, blockedReason } = body.bookings.find(
            (date) => date.id === id,
          );
          return blockedReason ?? outcome;
        };

        it("of two confirmations overlapping, the second does not name the date the first takes back", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);
          const writes = holdWritesOf(ids[1]);
          const first = release(link).then((res) => res);
          await writes.arrived(1);

          writes.go(2);
          const second = await release(link);
          writes.go(1);

          expect((await first).status).to.equal(409);
          expect(statesOf(ids)).to.deep.equal(["confirmed", "cancelled"]);
          expect(second.status).to.equal(200);
          expect(ids.map((id) => readOf(second, id))).to.deep.equal([
            "failed",
            "cancelled",
          ]);

          expect((await release(link)).status).to.equal(200);
          expect(statesOf(ids)).to.deep.equal(["cancelled", "cancelled"]);
        });

        it("nor a date the administration's cancellation of the series takes back", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);
          const writes = holdWritesOf(ids[1]);
          const first = reject([...h.groups.keys()][0], {
            reason: "Defekt",
          }).then((res) => res);
          await writes.arrived(1);

          writes.go(2);
          const second = await release(link);
          writes.go(1);

          expect((await first).status).to.equal(409);
          expect(statesOf(ids)).to.deep.equal(["confirmed", "cancelled"]);
          expect(readOf(second, ids[0])).to.equal("failed");
        });

        it("names a date as cancelled once the other confirmation is through with it", async function () {
          const ids = await series(4, "payment_due");
          const link = await requestSeries(ids);
          await payAlone(ids[0]);
          await payAlone(ids[1]);
          const firstState = holdWritesOf(ids[1]);
          const first = release(link).then((res) => res);
          await firstState.arrived(1);
          // The second finds the first date being cancelled, the others left.
          const lastDate = holdWritesOf(ids[3]);
          const second = release(link).then((res) => res);
          await firstState.arrived(2);
          firstState.go(1);
          await lastDate.arrived(1);
          firstState.go(2);
          await lastDate.arrived(2);
          lastDate.go(1);
          lastDate.go(2);

          const answers = await Promise.all([first, second]);

          expect(statesOf(ids)).to.deep.equal(Array(4).fill("cancelled"));
          for (const res of answers) {
            if (res.status !== 200) continue;
            expect(ids.map((id) => readOf(res, id))).to.deep.equal(
              Array(4).fill("cancelled"),
            );
          }
          expect(answers.map(({ status }) => status)).to.include(200);
        });

        it("names a date as cancelled whose cancellation broke off long ago, before the others were written", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);
          await cancelByStaff(ids[0]);
          const audit = h.stored(ids[0]).cancellationRefund;
          audit.pendingRun = "broken-off";
          const atOnce = h.store.get(ids[1]);
          const before = JSON.parse(JSON.stringify(atOnce));

          const soon = await release(link);
          expect(readOf(soon, ids[0])).to.equal("failed");

          h.store.set(ids[1], before);
          audit.cancelledAt -= 60 * 60 * 1000;
          const later = await release(link);
          expect(readOf(later, ids[0])).to.equal("cancelled");
        });

        for (const [what, reason, change] of [
          ["reinstated", "dropped", () => {}],
          [
            "reinstated and requested anew",
            "replaced",
            (id) => requestCancellation(id, { scope: "booking" }),
          ],
        ]) {
          it(`nor a date ${what} before the others were written, though they come through`, async function () {
            const ids = await series(2);
            const link = await requestSeries(ids);
            const writes = holdWritesOf(ids[1]);
            const answer = release(link).then((res) => res);
            await writes.arrived(1);
            await reinstate(ids[0]);
            await change(ids[0]);
            writes.go(1);

            const res = await answer;

            expect(res.status).to.equal(200);
            expect(statesOf(ids)).to.deep.equal(["confirmed", "cancelled"]);
            expect(ids.map((id) => readOf(res, id))).to.deep.equal([
              reason,
              "cancelled",
            ]);
          });
        }

        it("nor a date cancelled before the confirmation and reinstated while it runs", async function () {
          const ids = await series(3);
          const link = await requestSeries(ids);
          await cancelByStaff(ids[0]);
          const writes = holdWritesOf(ids[2]);
          const answer = release(link).then((res) => res);
          await writes.arrived(1);
          await reinstate(ids[0]);
          writes.go(1);

          const res = await answer;

          expect(res.status).to.equal(200);
          expect(statesOf(ids)).to.deep.equal([
            "confirmed",
            "cancelled",
            "cancelled",
          ]);
          expect(ids.map((id) => readOf(res, id))).to.deep.equal([
            "dropped",
            "cancelled",
            "cancelled",
          ]);
        });

        it("names the dates it cancelled as cancelled where only the last word on it fails", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);
          BookingManager.settleCancellation = async () => {
            throw new Error("store.settleCancellation failed");
          };

          const res = await release(link);

          expect(res.status).to.equal(200);
          expect(statesOf(ids)).to.deep.equal(["cancelled", "cancelled"]);
          expect(res.body.bookings.map(({ outcome }) => outcome)).to.deep.equal(
            ["cancelled", "cancelled"],
          );
        });

        it("names a date cancelled without a refund audit, as old ones are, as left out", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);
          await cancelByStaff(ids[0]);
          delete h.stored(ids[0]).cancellationRefund;

          const res = await release(link);

          expect(res.status).to.equal(200);
          expect(res.body.bookings.map(({ outcome }) => outcome)).to.deep.equal(
            ["left_out", "cancelled"],
          );
        });

        it("leaves no trace of the cancellation being written at its dates", async function () {
          const ids = await series(3);
          const link = await requestSeries(ids);

          await release(link);

          for (const id of ids) {
            expect(h.stored(id).cancellationRefund).not.to.have.property(
              "pendingRun",
            );
          }
        });
      });

      describe("the preview", function () {
        /** Each date of a preview by its state and why it is left out. */
        const standOf = ({ bookings }) =>
          bookings.map(({ status, cancellable, blockedReason }) => [
            status,
            cancellable,
            blockedReason,
          ]);

        beforeEach(function () {
          h.tenant.cancellationRefundTiers = [
            { hoursBeforeStart: 0, refundPercentage: 25 },
          ];
        });

        it("names every date of the request with its state, and the refund of now over those left", async function () {
          const ids = await series(5);
          const link = await requestSeries(ids);
          await cancelByStaff(ids[2]);
          await requestCancellation(ids[3], { scope: "booking" });
          over(ids[4]);

          const { status, body } = await preview(link);

          expect(status).to.equal(200);
          expect(body.bookings.map(({ id }) => id)).to.deep.equal(ids);
          expect(standOf(body)).to.deep.equal([
            ["confirmed", true, null],
            ["confirmed", true, null],
            ["cancelled", false, "cancelled"],
            ["confirmed", false, "replaced"],
            ["confirmed", false, "ended"],
          ]);
          expect(body.bookings[1].refundPreview).to.include({
            bookingId: ids[1],
            refundAmountEur: 10,
          });
          expect(body.bookings[3].refundPreview).to.equal(null);
          expect({ ...body, bookings: null }).to.deep.equal({
            bookings: null,
            bookingId: ids[0],
            originalAmountEur: 80,
            refundAmountEur: 20,
            cancellationFeeEur: 60,
            suggestedRefundPercentage: null,
            appliedRefundPercentage: null,
            hoursBeforeStart: null,
            appliedTierHours: null,
            timeBeforeStart: null,
            unpaidRefundPreview: null,
            tenantName: "Stadt Musterhausen",
            paid: true,
            cancellable: true,
          });
        });

        it("keeps apart what comes back for the paid dates and what stays due for the others", async function () {
          const { link } = await requestedThenPaid();

          const { body } = await preview(link);

          expect(body).to.deep.include({
            paid: true,
            originalAmountEur: 80,
            refundAmountEur: 20,
            cancellationFeeEur: 60,
            unpaidRefundPreview: {
              originalAmountEur: 40,
              refundAmountEur: 10,
              cancellationFeeEur: 30,
            },
          });
        });

        it("speaks of the one date left as of a single booking", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);
          await cancelByStaff(ids[0]);

          const { body } = await preview(link);

          expect(body).to.include({
            bookingId: ids[0],
            paid: true,
            refundAmountEur: 10,
            appliedRefundPercentage: 25,
          });
        });

        it("says that nothing is left", async function () {
          const ids = await series(2);
          const link = await requestSeries(ids);
          ids.forEach(over);

          const { status, body } = await preview(link);

          expect(status).to.equal(200);
          expect(body).to.include({
            cancellable: false,
            paid: true,
            refundAmountEur: null,
            unpaidRefundPreview: null,
          });
          expect(standOf(body)).to.deep.equal(
            Array(2).fill(["confirmed", false, "ended"]),
          );
        });

        it("says of a date cancelled and taken back that the request does not count for it any more", async function () {
          const ids = await series(3);
          const link = await requestSeries(ids);
          await cancelByStaff(ids[1]);
          const res = await api()
            .post(`/api/${TENANT}/bookings/${ids[1]}/reinstate`)
            .set(h.as(ADMIN));
          expect(h.stored(ids[1]).status, res.text).to.equal("confirmed");

          const { body } = await preview(link);

          expect(standOf(body)[1]).to.deep.equal([
            "confirmed",
            false,
            "dropped",
          ]);
        });
      });
    });
  });
});

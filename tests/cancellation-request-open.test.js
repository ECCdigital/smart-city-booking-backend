/**
 * At most one cancellation request (glossary "Stornoanfrage") is open per
 * booking (ECCdigital/tickets#1706): a new one takes the place of every
 * older one with its bank details, whatever ends the booking takes it
 * along, and only the request confirmed cancels. Seen through the HTTP form
 * over the lifecycle harness; the write itself is tested in
 * `booking-hook-write.test.js`.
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
const { setDate } = require("./helpers/frozen-date");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const CancellationService = require("../src/commons/services/payment/cancellation-service");

const bankDetails = (iban) => ({ accountHolder: "Erika Muster", iban });
const FIRST_IBAN = "DE89370400440532013000";
const SECOND_IBAN = "GB33BUKB20201555555555";

describe("the open cancellation request", function () {
  let h;

  beforeEach(async function () {
    setDate();
    h = await installHarness();
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();
  const hooksOf = (id, type) =>
    h.stored(id).hooks.filter((hook) => hook.type === type);

  const send = (user, path, body = {}) =>
    api().post(`/api/${TENANT}/${path}`).set(h.as(user)).send(body);

  /** A private booking as the checkout leaves it. */
  async function booking(room) {
    const checkout = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody(room, { company: "" }));
    expect(checkout.status).to.equal(200);
    return checkout.body.data.booking.id;
  }

  async function paidBooking() {
    const id = await booking("auto-room");
    await send(ADMIN, `bookings/${id}/pay`);
    h.clearEffects();
    return id;
  }

  /** A private series of two dates as the checkout leaves it. */
  async function series(room) {
    const checkout = await api()
      .post(`/api/v2/${TENANT}/checkout/group`)
      .set(h.as(CUSTOMER))
      .send({
        bookableItems: [{ bookableId: room, amount: 1 }],
        bookingAttempts: [
          { timeBegin: TIME_BEGIN, timeEnd: TIME_END },
          { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_END + DAY },
        ],
        name: "Erika Muster",
        mail: CUSTOMER,
        company: "",
        paymentProvider: "giroCockpit",
      });
    expect(checkout.status).to.equal(200);
    const { id: groupId, bookingIds: ids } = checkout.body.data.groupBooking;
    return { groupId, ids };
  }

  /** Sends a cancellation request and answers the id its mail link carries. */
  async function requestCancel(id, iban = FIRST_IBAN) {
    const res = await api()
      .post(`/api/${TENANT}/bookings/${id}/request-reject`)
      .send({
        token: h.cancellationToken(id),
        reason: "Krank",
        bankDetails: bankDetails(iban),
      });
    expect(res.status).to.equal(201);
    return hooksOf(id, "REJECT").at(-1).id;
  }

  const release = (id, requestId) =>
    api().get(`/api/${TENANT}/bookings/${id}/hooks/${requestId}/release`);

  /** Runs `change` between what a transition read and what it writes. */
  function beforeTheWrite(change) {
    const write = BookingManager.storeBookingIfStatus;
    BookingManager.storeBookingIfStatus = async (...args) => {
      BookingManager.storeBookingIfStatus = write;
      await change();
      return write(...args);
    };
  }

  it("is the latest alone: the link of the one before is a 404, the latest cancels with its IBAN on the receipt", async function () {
    const id = await paidBooking();
    const first = await requestCancel(id, FIRST_IBAN);
    const second = await requestCancel(id, SECOND_IBAN);

    expect(hooksOf(id, "REJECT").map((hook) => hook.id)).to.deep.equal([
      second,
    ]);
    expect((await release(id, first)).status).to.equal(404);
    expect(h.stored(id).status).to.equal("confirmed");

    expect((await release(id, second)).status).to.equal(200);
    expect(h.stored(id).status).to.equal("cancelled");
    const { options } = CancellationService.render.lastCall.args[0];
    expect(options.bankDetails.iban).to.equal(SECOND_IBAN);
  });

  it("takes the place of several requests from before, the withdrawal request stays", async function () {
    const id = await paidBooking();
    const request = (hookId, type) => ({ id: hookId, type, payload: {} });
    h.stored(id).hooks = [
      request("old-1", "REJECT"),
      request("withdrawal", "WITHDRAWAL_REQUEST"),
      request("old-2", "REJECT"),
    ];

    const latest = await requestCancel(id);

    expect(h.stored(id).hooks.map((hook) => hook.id)).to.deep.equal([
      "withdrawal",
      latest,
    ]);
  });

  it("leaves what else changed at the booking meanwhile: a comment, a withdrawal request", async function () {
    const id = await paidBooking();
    const withdrawal = { id: "w", type: "WITHDRAWAL_REQUEST", payload: {} };
    beforeTheWrite(() => {
      h.stored(id).comment = "geändert";
      h.stored(id).hooks = [withdrawal];
    });

    await requestCancel(id);

    expect(h.stored(id).comment).to.equal("geändert");
    expect(hooksOf(id, "WITHDRAWAL_REQUEST")).to.have.length(1);
  });

  it("is not confirmed where another one took its place meanwhile: 409, the booking stands, no receipt, no mail", async function () {
    const id = await paidBooking();
    const first = await requestCancel(id, FIRST_IBAN);
    let second;
    beforeTheWrite(async () => {
      second = await requestCancel(id, SECOND_IBAN);
      h.clearEffects();
    });

    const res = await release(id, first);

    expect(res.status).to.equal(409);
    expect(res.body.code).to.equal("cancellation_request_changed");
    expect(h.stored(id).status).to.equal("confirmed");
    expect(hooksOf(id, "REJECT").map((hook) => hook.id)).to.deep.equal([
      second,
    ]);
    expect(h.takeEffects()).to.deep.equal([]);
  });

  describe("that replaced another one while the booking was written stays:", function () {
    const unpaidBooking = async () => {
      const id = await booking("auto-room");
      h.clearEffects();
      return id;
    };
    const writes = [
      [
        "the payment",
        unpaidBooking,
        (id) => send(ADMIN, `bookings/${id}/pay`),
        "confirmed",
      ],
      [
        "the confirmation of a requested booking",
        () => booking("room"),
        (id) =>
          api().get(`/api/${TENANT}/bookings/${id}/commit`).set(h.as(ADMIN)),
        "payment_due",
      ],
      [
        "a change by the administration",
        paidBooking,
        (id) =>
          api()
            .put(`/api/${TENANT}/bookings`)
            .set(h.as(ADMIN))
            .send(adminForm(h.stored(id), { comment: "geändert" })),
        "confirmed",
      ],
    ];

    for (const [name, make, write, status] of writes) {
      it(name, async function () {
        const id = await make();
        const first = await requestCancel(id);
        let second;
        beforeTheWrite(async () => {
          second = await requestCancel(id, SECOND_IBAN);
        });

        expect((await write(id)).status).to.be.within(200, 201);

        expect(h.stored(id).status).to.equal(status);
        expect(hooksOf(id, "REJECT").map((hook) => hook.id)).to.deep.equal([
          second,
        ]);
        expect((await release(id, first)).status).to.equal(404);
      });
    }

    it("the payment of a series", async function () {
      const { groupId, ids } = await series("auto-room");
      await requestCancel(ids[0]);
      let second;
      beforeTheWrite(async () => {
        second = await requestCancel(ids[0], SECOND_IBAN);
      });

      const res = await send(ADMIN, `group-bookings/${groupId}/pay`);

      expect(res.status).to.equal(200);
      expect(h.stored(ids[0]).status).to.equal("confirmed");
      expect(hooksOf(ids[0], "REJECT").map((hook) => hook.id)).to.deep.equal([
        second,
      ]);
    });
  });

  describe("goes with its bank details whatever ends the booking:", function () {
    /** What ends a booking: the room booked, the state after, the call. */
    const ENDS = [
      [
        "the direct cancellation in the account",
        ["auto-room", "cancelled"],
        (id) => send(CUSTOMER, `bookings/${id}/cancel`, { reason: "Krank" }),
      ],
      [
        "the cancellation by the administration",
        ["auto-room", "cancelled"],
        (id) => send(ADMIN, `bookings/${id}/reject`, { reason: "Defekt" }),
      ],
      [
        "the rejection of a request",
        ["room", "rejected"],
        (id) => send(ADMIN, `bookings/${id}/reject`, { reason: "Belegt" }),
      ],
      [
        "the acceptance of a withdrawal",
        ["auto-room", "withdrawn"],
        (id) =>
          send(ADMIN, `bookings/${id}/accept-withdrawal`, {
            withdrawalRequestId: null,
          }),
      ],
    ];

    for (const [name, [room, status], end] of ENDS) {
      it(name, async function () {
        const id = room === "room" ? await booking(room) : await paidBooking();
        const requestId = await requestCancel(id);

        expect((await end(id)).status).to.equal(200);

        expect(h.stored(id).status).to.equal(status);
        expect(h.stored(id).hooks).to.deep.equal([]);
        expect((await release(id, requestId)).status).to.equal(404);
      });
    }

    it("the cancellation of a series by the administration", async function () {
      const { groupId, ids } = await series("auto-room");
      await send(ADMIN, `group-bookings/${groupId}/pay`);
      await requestCancel(ids[1]);

      const res = await send(ADMIN, `group-bookings/${groupId}/reject`);

      expect(res.status).to.equal(200);
      for (const id of ids) {
        expect(h.stored(id).status).to.equal("cancelled");
        expect(h.stored(id).hooks).to.deep.equal([]);
      }
    });

    it("the rejection of a requested series", async function () {
      const { groupId, ids } = await series("room");
      await requestCancel(ids[1]);

      const res = await send(ADMIN, `group-bookings/${groupId}/reject`);

      expect(res.status).to.equal(200);
      for (const id of ids) {
        expect(h.stored(id).status).to.equal("rejected");
        expect(h.stored(id).hooks).to.deep.equal([]);
      }
    });

    it("the acceptance of the withdrawal of a series; the withdrawal requests stay as its history", async function () {
      const { groupId, ids } = await series("auto-room");
      await send(ADMIN, `group-bookings/${groupId}/pay`);
      for (const id of ids) {
        const sent = await send(CUSTOMER, `bookings/${id}/withdrawal-request`, {
          refundMethod: "ORIGINAL_PAYMENT",
        });
        expect(sent.status).to.equal(201);
      }
      await requestCancel(ids[1]);

      const res = await send(
        ADMIN,
        `group-bookings/${groupId}/accept-withdrawal`,
        {
          withdrawalRequestIds: ids.map(
            (id) => hooksOf(id, "WITHDRAWAL_REQUEST")[0].id,
          ),
        },
      );

      expect(res.status).to.equal(200);
      for (const id of ids) {
        expect(h.stored(id).status).to.equal("withdrawn");
        expect(hooksOf(id, "REJECT")).to.deep.equal([]);
        expect(hooksOf(id, "WITHDRAWAL_REQUEST")).to.have.length(1);
      }
    });
  });
});

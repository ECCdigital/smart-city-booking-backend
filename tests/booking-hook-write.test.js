/**
 * A step that changes one hook writes that hook alone: the withdrawal
 * request adds its hook where none is open, the rejection removes it where
 * one is. The rest of the stored booking - an amendment meanwhile - stays,
 * and of two requests racing only one gets in.
 */

const assert = require("assert");
const sinon = require("sinon");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const BookingModel = require("../src/commons/data-managers/models/bookingModel");
const store = require("../src/commons/services/booking-lifecycle/adapters/store");
const { ConflictError } = require("../src/errors/BaseError");

const booking = {
  id: "B-1",
  tenantId: "t1",
  status: "confirmed",
  priceEur: 40,
};
const hook = {
  id: "h-1",
  type: "WITHDRAWAL_REQUEST",
  timeCreated: 1,
  payload: { refundMethod: "ORIGINAL_PAYMENT" },
};
const lean = (value) => ({ lean: async () => value });

describe("the write of one hook", function () {
  afterEach(function () {
    sinon.restore();
  });

  it("adds the hook alone where the booking is in its state and has none of its type", async function () {
    const update = sinon
      .stub(BookingModel, "findOneAndUpdate")
      .returns(lean({ ...booking, hooks: [] }));

    await BookingManager.storeBookingIfStatus(
      { ...booking, priceEur: 10 },
      "confirmed",
      { hook: { push: hook } },
    );

    const [filter, change] = update.firstCall.args;
    assert.deepStrictEqual(filter, {
      id: "B-1",
      tenantId: "t1",
      status: "confirmed",
      "hooks.type": { $ne: "WITHDRAWAL_REQUEST" },
    });
    // Only the hook: the stale price of the entity is not written back.
    assert.deepStrictEqual(change, { $push: { hooks: hook } });
  });

  it("removes the hooks of a type alone where the booking carries one", async function () {
    const update = sinon
      .stub(BookingModel, "findOneAndUpdate")
      .returns(lean({ ...booking, hooks: [hook] }));

    await BookingManager.storeBookingIfStatus(booking, "confirmed", {
      hook: { pull: "WITHDRAWAL_REQUEST" },
    });

    const [filter, change] = update.firstCall.args;
    assert.strictEqual(filter["hooks.type"], "WITHDRAWAL_REQUEST");
    assert.deepStrictEqual(change, {
      $pull: { hooks: { type: "WITHDRAWAL_REQUEST" } },
    });
  });

  it("answers the hook's conflict where the booking is in its state but the hook does not fit", async function () {
    sinon.stub(BookingManager, "storeBookingIfStatus").resolves(null);
    sinon.stub(BookingManager, "getBooking").resolves({ ...booking });

    await assert.rejects(
      store.save(booking, {
        expectStatus: "confirmed",
        transition: "requestWithdrawal",
        hook: { push: hook, conflict: "withdrawal_request_open" },
      }),
      (err) =>
        err instanceof ConflictError && err.code === "withdrawal_request_open",
    );
  });

  it("answers the guard's conflict where the booking left its state", async function () {
    sinon.stub(BookingManager, "storeBookingIfStatus").resolves(null);
    sinon
      .stub(BookingManager, "getBooking")
      .resolves({ ...booking, status: "cancelled" });

    await assert.rejects(
      store.save(booking, {
        expectStatus: "confirmed",
        transition: "requestWithdrawal",
        hook: { push: hook, conflict: "withdrawal_request_open" },
      }),
      (err) =>
        err instanceof ConflictError && err.code === "invalid_transition",
    );
  });
});

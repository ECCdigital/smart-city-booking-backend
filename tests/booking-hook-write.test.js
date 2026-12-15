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
const { DOMAIN } = require("../src/commons/services/authorization/reach");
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

  it("removes the hook it names alone, not one that replaced it", async function () {
    const update = sinon
      .stub(BookingModel, "findOneAndUpdate")
      .returns(lean({ ...booking, hooks: [hook] }));

    await BookingManager.storeBookingIfStatus(booking, "confirmed", {
      hook: { pull: hook },
    });

    const [filter, change] = update.firstCall.args;
    assert.strictEqual(filter["hooks.id"], "h-1");
    assert.deepStrictEqual(change, { $pull: { hooks: { id: "h-1" } } });
  });

  it("replaces every hook of the type with the new one in one write under the state, the other hooks and fields untouched", async function () {
    const update = sinon
      .stub(BookingModel, "findOneAndUpdate")
      .returns(lean({ ...booking, hooks: [hook] }));
    // A reason that reads like an expression stays a text: the literal.
    const request = {
      id: "r-2",
      type: "REJECT",
      timeCreated: 2,
      payload: { reason: "$priceEur" },
    };

    await BookingManager.storeBookingIfStatus(
      { ...booking, priceEur: 10 },
      "confirmed",
      { hook: { replace: request } },
    );

    assert.strictEqual(update.callCount, 1);
    const [filter, change] = update.firstCall.args;
    assert.deepStrictEqual(filter, {
      id: "B-1",
      tenantId: "t1",
      status: "confirmed",
    });
    assert.deepStrictEqual(change, [
      {
        $set: {
          hooks: {
            $concatArrays: [
              {
                $filter: {
                  input: { $ifNull: ["$hooks", []] },
                  as: "hook",
                  cond: { $ne: ["$$hook.type", "REJECT"] },
                },
              },
              [{ $literal: request }],
            ],
          },
        },
      },
    ]);
  });

  it("takes back the hook alone, and only while the booking carries it: those it replaced are back", async function () {
    const update = sinon
      .stub(BookingModel, "updateOne")
      .resolves({ matchedCount: 1 });
    const older = { id: "r-1", type: "REJECT", payload: { reason: "$mail" } };
    const request = { id: "r-2", type: "REJECT", payload: {} };

    const taken = await BookingManager.takeBackHook(
      { ...booking, hooks: [hook, older] },
      request,
    );

    assert.strictEqual(taken, true);
    const [filter, change] = update.firstCall.args;
    // Whatever state it is in by now: a payment meanwhile stays.
    assert.deepStrictEqual(filter, {
      id: "B-1",
      tenantId: "t1",
      "hooks.id": "r-2",
    });
    assert.deepStrictEqual(change, [
      {
        $set: {
          hooks: {
            $concatArrays: [
              {
                $filter: {
                  input: { $ifNull: ["$hooks", []] },
                  as: "hook",
                  cond: { $ne: ["$$hook.type", "REJECT"] },
                },
              },
              [{ $literal: older }],
            ],
          },
        },
      },
    ]);
  });

  it("takes nothing back where another one took the place of the hook", async function () {
    sinon.stub(BookingModel, "updateOne").resolves({ matchedCount: 0 });

    assert.strictEqual(
      await BookingManager.takeBackHook({ ...booking, hooks: [] }, hook),
      false,
    );
  });

  it("answers the guard's conflict where a replacing write finds the booking in another state", async function () {
    sinon.stub(BookingManager, "storeBookingIfStatus").resolves(null);
    sinon
      .stub(BookingManager, "getBooking")
      .resolves({ ...booking, status: "cancelled" });

    await assert.rejects(
      store.save(booking, {
        expectStatus: "confirmed",
        transition: "requestCancel",
        hook: { replace: hook },
      }),
      (err) =>
        err instanceof ConflictError && err.code === "invalid_transition",
    );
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

  describe("the acceptance under the request seen", function () {
    // A booking as the lifecycle writes it whole: one that validates.
    const whole = {
      ...booking,
      mail: "erika@example.test",
      paymentProvider: "giroCockpit",
      bookableItems: [{ bookableId: "room", amount: 1 }],
    };

    it("writes the booking only while it carries the request by its id", async function () {
      const update = sinon
        .stub(BookingModel, "findOneAndUpdate")
        .returns(lean({ ...booking, hooks: [hook] }));

      await BookingManager.storeBookingIfStatus(
        { ...whole, status: "withdrawn", hooks: [hook] },
        "confirmed",
        { expectHook: { type: "WITHDRAWAL_REQUEST", id: "h-1" } },
      );

      const [filter, change] = update.firstCall.args;
      assert.deepStrictEqual(filter, {
        id: "B-1",
        tenantId: "t1",
        status: "confirmed",
        hooks: { $elemMatch: { type: "WITHDRAWAL_REQUEST", id: "h-1" } },
      });
      assert.strictEqual(change.$set.status, "withdrawn");
    });

    it("writes the booking only while it carries no request where none was seen", async function () {
      const update = sinon
        .stub(BookingModel, "findOneAndUpdate")
        .returns(lean({ ...booking, hooks: [] }));

      await BookingManager.storeBookingIfStatus(
        { ...whole, status: "withdrawn" },
        "confirmed",
        { expectHook: { type: "WITHDRAWAL_REQUEST", id: null } },
      );

      const [filter] = update.firstCall.args;
      assert.deepStrictEqual(filter["hooks.type"], {
        $ne: "WITHDRAWAL_REQUEST",
      });
    });

    it("answers the conflict of the request where the booking is in its state but carries another one", async function () {
      sinon.stub(BookingManager, "storeBookingIfStatus").resolves(null);
      sinon.stub(BookingManager, "getBooking").resolves({ ...booking });

      await assert.rejects(
        store.save(
          { ...booking, status: "withdrawn" },
          {
            expectStatus: "confirmed",
            transition: "acceptWithdrawal",
            expectHook: {
              type: "WITHDRAWAL_REQUEST",
              id: "h-1",
              conflict: "withdrawal_request_changed",
            },
          },
        ),
        (err) =>
          err instanceof ConflictError &&
          err.code === "withdrawal_request_changed",
      );
    });
  });
});

describe("a booking by one of its hooks", function () {
  afterEach(function () {
    sinon.restore();
  });

  it("is looked for in the tenant alone, by an index", async function () {
    const find = sinon.stub(BookingModel, "findOne").resolves(null);

    assert.strictEqual(
      await BookingManager.getBookingByHookId("t1", "h-1", DOMAIN),
      null,
    );

    assert.deepStrictEqual(find.firstCall.args, [
      { tenantId: "t1", "hooks.id": "h-1" },
    ]);
    const indexes = BookingModel.schema.indexes().map(([keys]) => keys);
    assert.ok(indexes.some((keys) => Object.keys(keys)[0] === "hooks.id"));
  });
});

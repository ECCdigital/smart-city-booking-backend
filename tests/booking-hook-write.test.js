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

  it("adds a hook beside those of its type under the state alone, until it is settled", async function () {
    const update = sinon
      .stub(BookingModel, "findOneAndUpdate")
      .returns(lean({ ...booking, hooks: [hook] }));

    await BookingManager.storeBookingIfStatus(booking, "confirmed", {
      hook: { add: hook },
    });

    const [filter, change] = update.firstCall.args;
    assert.deepStrictEqual(filter, {
      id: "B-1",
      tenantId: "t1",
      status: "confirmed",
    });
    assert.deepStrictEqual(change, { $push: { hooks: hook } });
  });

  it("takes back the hook alone, and only while the booking carries it: those beside it were never gone", async function () {
    const update = sinon
      .stub(BookingModel, "updateMany")
      .resolves({ matchedCount: 1 });
    const older = { id: "r-1", type: "REJECT", payload: { reason: "$mail" } };
    const request = { id: "r-2", type: "REJECT", payload: {} };

    const taken = await BookingManager.takeBackHook(
      { ...booking, hooks: [hook, older] },
      request,
    );

    assert.strictEqual(taken, true);
    // Whatever state it is in by now: a payment meanwhile stays. And not the
    // hooks as they were: one of them may have failed since.
    assert.deepStrictEqual(
      update.getCalls().map(({ args }) => args),
      [
        [
          { tenantId: "t1", id: { $in: ["B-1"] }, "hooks.id": "r-2" },
          { $pull: { hooks: { id: "r-2" } } },
        ],
      ],
    );
  });

  it("notes the end of a request at a cancellation that took it along and may be taken back, and looks for it once more", async function () {
    const update = sinon
      .stub(BookingModel, "updateMany")
      .resolves({ matchedCount: 0 });
    update.onCall(2).resolves({ matchedCount: 1 });

    const taken = await BookingManager.takeBackHook(booking, { id: "r-2" });

    assert.strictEqual(taken, true);
    const [first, note, again] = update.getCalls().map(({ args }) => args);
    assert.deepStrictEqual(note, [
      {
        tenantId: "t1",
        id: { $in: ["B-1"] },
        "cancellationRefund.pendingRun": { $exists: true },
      },
      {
        $push: {
          "cancellationRefund.endedRequests": { id: "r-2", settled: false },
        },
      },
    ]);
    assert.deepStrictEqual(again, first);
  });

  it("settles a request at the bookings that still carry it, in place of the older ones alone", async function () {
    const update = sinon
      .stub(BookingModel, "updateMany")
      .resolves({ matchedCount: 2 });
    const request = {
      id: "r-2",
      type: "REJECT",
      payload: { reason: "$priceEur" },
    };

    await BookingManager.settleCancellationRequest(
      "t1",
      ["B-1", "B-2"],
      request,
    );

    const [filter, change] = update.firstCall.args;
    assert.deepStrictEqual(filter, {
      tenantId: "t1",
      id: { $in: ["B-1", "B-2"] },
      "hooks.id": "r-2",
    });
    const { input, in: each } = change[0].$set.hooks.$map;
    const at = { $indexOfArray: ["$hooks.id", "r-2"] };
    // Those from its place on - a newer request too - and those of another type.
    assert.deepStrictEqual(input.$filter.cond, {
      $or: [
        { $gte: ["$$index", at] },
        {
          $ne: [{ $arrayElemAt: ["$hooks.type", "$$index"] }, "REJECT"],
        },
      ],
    });
    assert.deepStrictEqual(each.$cond, [
      { $eq: ["$$index", at] },
      { $literal: request },
      { $arrayElemAt: ["$hooks", "$$index"] },
    ]);
  });

  it("takes nothing back where another one took the place of the hook", async function () {
    sinon.stub(BookingModel, "updateMany").resolves({ matchedCount: 0 });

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

describe("the cancellation of a booking together with others", function () {
  afterEach(function () {
    sinon.restore();
  });

  const request = { id: "r-1", type: "REJECT", payload: { reason: "$mail" } };
  const previous = {
    _id: "x",
    ...booking,
    rejectionReason: "",
    name: "Erika",
    hooks: [hook, request],
  };
  const cancelled = {
    ...booking,
    mail: "erika@example.test",
    paymentProvider: "giroCockpit",
    bookableItems: [{ bookableId: "room", amount: 1 }],
    status: "cancelled",
    rejectionReason: "Krank",
    name: "Erika",
    hooks: [],
    cancellationRefund: { cancelledFrom: "confirmed", refundState: "open" },
  };
  const own = [
    "status",
    "isCommitted",
    "isPayed",
    "isRejected",
    "rejectionReason",
    "cancellationRefund",
    "hooks",
  ];

  /** Takes the cancellation back; answers the result, the filter and the fields set. */
  async function takeBack(before, found = { cancellationRefund: {} }) {
    const update = sinon
      .stub(BookingModel.collection, "findOneAndUpdate")
      .resolves(found);
    const taken = await BookingManager.takeBackCancellation(
      before,
      cancelled,
      "run-1",
    );
    const [filter, [{ $set: set }]] = update.firstCall.args;
    return { taken, filter, set };
  }

  it("names its run in the refund audit until it is through, the entity left alone", async function () {
    const update = sinon
      .stub(BookingModel, "findOneAndUpdate")
      .returns(lean(previous));

    await BookingManager.storeBookingIfStatus(cancelled, "confirmed", {
      writeHooks: true,
      pendingRun: "run-1",
    });

    const [, change] = update.firstCall.args;
    assert.deepStrictEqual(change.$set.cancellationRefund, {
      ...cancelled.cancellationRefund,
      pendingRun: "run-1",
    });
    assert.ok(!("pendingRun" in cancelled.cancellationRefund));
  });

  it("is settled where the booking still carries that run", async function () {
    const update = sinon.stub(BookingModel, "updateMany").resolves({});

    await store.settleCancellation("t1", ["B-1", "B-2"], "run-1");

    assert.deepStrictEqual(update.firstCall.args, [
      {
        tenantId: "t1",
        id: { $in: ["B-1", "B-2"] },
        "cancellationRefund.pendingRun": "run-1",
      },
      {
        $unset: {
          "cancellationRefund.pendingRun": "",
          "cancellationRefund.endedRequests": "",
        },
      },
    ]);
  });

  it("is taken back only while the booking carries it as it was written, and its own fields alone", async function () {
    const { taken, filter, set } = await takeBack(previous);

    assert.strictEqual(taken, true);
    assert.deepStrictEqual(filter, {
      id: "B-1",
      tenantId: "t1",
      status: "cancelled",
      "cancellationRefund.pendingRun": "run-1",
      "cancellationRefund.refundState": "open",
      "cancellationRefund.paymentState": null,
    });
    assert.deepStrictEqual(set.status, { $literal: "confirmed" });
    assert.deepStrictEqual(set.rejectionReason, { $literal: "" });
    assert.deepStrictEqual(set.hooks, { $literal: [hook, request] });
    // What the booking did not carry before is gone again.
    assert.strictEqual(set.cancellationRefund, "$$REMOVE");
    assert.ok(!("name" in set), "writes back a field it did not change");
  });

  it("gives back a change its write had undone, unless the field was changed again since", async function () {
    const { set } = await takeBack({ ...previous, name: "Erika Neu" });

    assert.deepStrictEqual(set.name, {
      $cond: [
        { $eq: ["$name", { $literal: "Erika" }] },
        { $literal: "Erika Neu" },
        "$name",
      ],
    });
    for (const field of own) assert.ok(field in set, `${field} stays`);
  });

  it("ends the requests it brings back that ended meanwhile: one settled stands, one failed goes", async function () {
    const settled = { ...request, id: "r-2", payload: { pending: true } };
    const failed = { ...request, id: "r-3", payload: { pending: true } };
    const settle = sinon
      .stub(BookingManager, "settleCancellationRequest")
      .resolves();
    const takeBackHook = sinon.stub(BookingManager, "takeBackHook").resolves();
    const before = { ...previous, hooks: [request, settled, failed] };

    const { set } = await takeBack(before, {
      cancellationRefund: {
        endedRequests: [
          { id: "r-3", settled: false },
          { id: "r-2", settled: true },
          { id: "r-9", settled: true },
        ],
      },
    });

    // One that has not ended yet comes back as it was, for its own run.
    assert.deepStrictEqual(set.hooks, { $literal: before.hooks });
    assert.deepStrictEqual(
      settle.getCalls().map(({ args }) => args),
      [["t1", ["B-1"], { ...settled, payload: {} }]],
    );
    assert.deepStrictEqual(
      takeBackHook.getCalls().map(({ args }) => args),
      [[before, failed]],
    );
  });

  it("stands for good where it was changed since", async function () {
    const settle = sinon.stub(BookingModel, "updateMany").resolves({});

    const { taken } = await takeBack(previous, null);

    assert.strictEqual(taken, false);
    assert.deepStrictEqual(settle.firstCall.args[0], {
      tenantId: "t1",
      id: { $in: ["B-1"] },
      "cancellationRefund.pendingRun": "run-1",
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

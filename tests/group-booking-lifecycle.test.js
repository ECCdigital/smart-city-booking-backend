/**
 * The group booking lifecycle (spec part 1, section 7; part 2, section 9),
 * run over the in-memory adapters against its effect tables as data: every
 * transition writes and provisions member by member, issues one document
 * and sends one mail for the group. A persist write that fails at member k
 * restores the members written before it; a grant that fails at one member
 * is a recorded row of that member; members in different states are the
 * guard's `ConflictError` with the deviating ids, before any effect.
 */

const { expect } = require("chai");

const {
  createGroupBookingLifecycle,
} = require("../src/commons/services/booking-lifecycle/group-booking-lifecycle");
const {
  LifecycleError,
} = require("../src/commons/services/booking-lifecycle/pipeline");
const {
  TRIGGER,
} = require("../src/commons/services/booking-lifecycle/booking-state");
const { ConflictError, NotFoundError } = require("../src/errors/BaseError");
const {
  inMemoryAdapters,
  effectTable,
} = require("./helpers/in-memory-lifecycle-adapters");

const TENANT = "tenant-1";
const GROUP = "G-1";
const NOW = 1_756_800_000_000;
const DAY = 24 * 60 * 60 * 1000;

function member(id, overrides = {}) {
  return {
    id,
    tenantId: TENANT,
    groupBookingId: GROUP,
    status: "requested",
    priceEur: 40,
    timeBegin: NOW + 10 * DAY,
    timeEnd: NOW + 10 * DAY + 2 * 60 * 60 * 1000,
    paymentProvider: "giroCockpit",
    mail: "erika@example.test",
    name: "Erika Muster",
    attachments: [],
    hooks: [],
    accessInfo: [],
    bookableItems: [
      { bookableId: "room", amount: 1, _bookableUsed: { type: "room" } },
    ],
    ...overrides,
  };
}

function group(bookingIds, overrides = {}) {
  return {
    id: GROUP,
    tenantId: TENANT,
    bookingIds,
    mail: "erika@example.test",
    assignedUserId: "user-1",
    hooks: [],
    ...overrides,
  };
}

/** A lifecycle over a group of two members in the given state. */
function groupOf(status, { failOn, skipOn, members: overrides = {} } = {}) {
  const bookings = [
    member("B-1", { status, ...overrides }),
    member("B-2", { status, ...overrides }),
  ];
  const adapters = inMemoryAdapters({
    bookings,
    groups: [group(["B-1", "B-2"])],
    failOn,
    skipOn,
  });
  return { adapters, lifecycle: createGroupBookingLifecycle(adapters) };
}

async function failing(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

const states = (adapters) =>
  ["B-1", "B-2"].map((id) => adapters.store.rows.get(id).status);

describe("group booking lifecycle: confirm", function () {
  it("confirms a priced group: the write and the workflow event per member, then one payment request for the group", async function () {
    const { adapters, lifecycle } = groupOf("requested");

    const outcome = await lifecycle.confirm(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 ok",
      "provision access.provision B-1 skipped",
      "provision access.provision B-2 skipped",
      "notify workflow.emit B-1 ok",
      "notify workflow.emit B-2 ok",
      "notify mail.FREE_BOOKING_CONFIRMATION skipped",
      "notify payment.requestPayment ok",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
      "notify mail.NEW_BOOKING B-1 skipped",
      "notify mail.NEW_BOOKING B-2 skipped",
      "notify mail.ACCESS_PROVISION_FAILED skipped",
    ]);
    expect(outcome).to.include({
      transition: "confirm",
      status: "payment_due",
      failure: null,
    });
    expect(outcome.bookingIds).to.deep.equal(["B-1", "B-2"]);
    expect(outcome.bookings.map((b) => b.id)).to.deep.equal(["B-1", "B-2"]);
    expect(states(adapters)).to.deep.equal(["payment_due", "payment_due"]);
    expect(adapters.store.calls).to.deep.equal([
      { op: "save", args: ["B-1", "requested"] },
      { op: "save", args: ["B-2", "requested"] },
    ]);
    expect(adapters.workflow.calls).to.deep.equal([
      { op: "emit", args: [TENANT, "B-1", "onCommit"] },
      { op: "emit", args: [TENANT, "B-2", "onCommit"] },
    ]);
    expect(adapters.payment.calls).to.deep.equal([
      {
        op: "requestPayment",
        args: [
          {
            tenantId: TENANT,
            bookingIds: ["B-1", "B-2"],
            paymentProvider: "giroCockpit",
            groupBookingId: GROUP,
          },
        ],
      },
    ]);
    expect(adapters.access.calls).to.deep.equal([]);
    expect(adapters.mail.calls).to.deep.equal([]);
  });
});

describe("group booking lifecycle: confirm, the other cases", function () {
  it("confirms a free group: every member confirmed and granted, one free booking confirmation, no payment request", async function () {
    const { adapters, lifecycle } = groupOf("requested", {
      members: { priceEur: 0 },
    });

    const outcome = await lifecycle.confirm(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 ok",
      "provision access.provision B-1 ok",
      "provision access.provision B-2 ok",
      "notify workflow.emit B-1 ok",
      "notify workflow.emit B-2 ok",
      "notify mail.FREE_BOOKING_CONFIRMATION ok",
      "notify payment.requestPayment skipped",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
      "notify mail.NEW_BOOKING B-1 skipped",
      "notify mail.NEW_BOOKING B-2 skipped",
      "notify mail.ACCESS_PROVISION_FAILED skipped",
    ]);
    expect(outcome.status).to.equal("confirmed");
    expect(states(adapters)).to.deep.equal(["confirmed", "confirmed"]);
    expect(adapters.access.calls).to.deep.equal([
      { op: "provision", args: [TENANT, "B-1"] },
      { op: "provision", args: [TENANT, "B-2"] },
    ]);
    const [free] = adapters.mail.calls;
    expect(free.args[0]).to.equal("FREE_BOOKING_CONFIRMATION");
    expect(free.args[1].bookingIds).to.deep.equal(["B-1", "B-2"]);
    expect(free.args[1]).to.include({ groupBookingId: "G-1" });
  });

  it("a group of a priced and a free member: the free one confirmed and granted, the payment request for the group, no shared state afterwards", async function () {
    const { adapters, lifecycle } = groupOf("requested");
    adapters.store.rows.get("B-2").priceEur = 0;

    const outcome = await lifecycle.confirm(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 ok",
      "provision access.provision B-1 skipped",
      "provision access.provision B-2 ok",
      "notify workflow.emit B-1 ok",
      "notify workflow.emit B-2 ok",
      "notify mail.FREE_BOOKING_CONFIRMATION skipped",
      "notify payment.requestPayment ok",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
      "notify mail.NEW_BOOKING B-1 skipped",
      "notify mail.NEW_BOOKING B-2 skipped",
      "notify mail.ACCESS_PROVISION_FAILED skipped",
    ]);
    expect(outcome.status).to.equal(null);
    expect(states(adapters)).to.deep.equal(["payment_due", "confirmed"]);
  });

  it("leaves the workflow events out when a workflow action confirmed the group", async function () {
    const { adapters, lifecycle } = groupOf("requested");

    const outcome = await lifecycle.confirm(TENANT, GROUP, {
      trigger: TRIGGER.WORKFLOW,
    });

    expect(effectTable(outcome).slice(4, 6)).to.deep.equal([
      "notify workflow.emit B-1 skipped",
      "notify workflow.emit B-2 skipped",
    ]);
    expect(adapters.workflow.calls).to.deep.equal([]);
  });

  it("mails the organizers of the member with a ticket position, that member's notice", async function () {
    const { adapters, lifecycle } = groupOf("requested");
    adapters.store.rows.get("B-2").bookableItems = [
      {
        bookableId: "ticket",
        amount: 1,
        _bookableUsed: { type: "ticket", eventId: "E-1" },
      },
    ];

    const outcome = await lifecycle.confirm(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome).slice(-3)).to.deep.equal([
      "notify mail.NEW_BOOKING B-1 skipped",
      "notify mail.NEW_BOOKING B-2 ok",
      "notify mail.ACCESS_PROVISION_FAILED skipped",
    ]);
    const organizer = adapters.mail.calls.find(
      (call) => call.args[0] === "NEW_BOOKING",
    );
    expect(organizer.args[1]).to.deep.equal({
      tenantId: TENANT,
      bookingIds: ["B-2"],
      groupBookingId: null,
    });
  });

  it("a tenant without a payment service leaves the payment request skipped; the group awaits payment", async function () {
    const { adapters, lifecycle } = groupOf("requested", {
      skipOn: { payment: ["requestPayment"] },
    });

    const outcome = await lifecycle.confirm(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.include(
      "notify payment.requestPayment skipped",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
    );
    expect(states(adapters)).to.deep.equal(["payment_due", "payment_due"]);
  });

  it("a grant that fails at one member of a free group is a recorded row of that member; the group is confirmed and mailed", async function () {
    const { adapters, lifecycle } = groupOf("requested", {
      members: { priceEur: 0 },
    });
    adapters.access.provision = async (tenantId, bookingId) => {
      adapters.access.calls.push({
        op: "provision",
        args: [tenantId, bookingId],
      });
      if (bookingId === "B-2") {
        throw new Error("access.provision failed (simulated)");
      }
      return [];
    };

    const outcome = await lifecycle.confirm(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 ok",
      "provision access.provision B-1 ok",
      "provision access.provision B-2 recorded",
      "notify workflow.emit B-1 ok",
      "notify workflow.emit B-2 ok",
      "notify mail.FREE_BOOKING_CONFIRMATION ok",
      "notify payment.requestPayment skipped",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
      "notify mail.NEW_BOOKING B-1 skipped",
      "notify mail.NEW_BOOKING B-2 skipped",
      "notify mail.ACCESS_PROVISION_FAILED ok",
    ]);
    const recorded = outcome.effects.find((e) => e.status === "recorded");
    expect(recorded.bookingId).to.equal("B-2");
    expect(recorded.error.message).to.equal(
      "access.provision failed (simulated)",
    );
    expect(outcome.failure).to.equal(null);
    expect(states(adapters)).to.deep.equal(["confirmed", "confirmed"]);
  });

  it("a write that fails at member 2 restores member 1 and aborts: nothing else runs, the group is still requested", async function () {
    const { adapters, lifecycle } = groupOf("requested", {
      failOn: { store: ["save B-2"] },
    });

    const error = await failing(
      lifecycle.confirm(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(LifecycleError);
    expect(error.transition).to.equal("confirm");
    expect(error.effect).to.include({
      adapter: "store",
      op: "save",
      bookingId: "B-2",
    });
    expect(effectTable(error.outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 failed",
    ]);
    expect(error.outcome.bookingIds).to.deep.equal(["B-1", "B-2"]);
    expect(error.outcome.failure.compensated).to.deep.equal(["B-1"]);
    expect(error.outcome.status).to.equal("requested");
    expect(states(adapters)).to.deep.equal(["requested", "requested"]);
    expect(adapters.store.writes).to.deep.equal([
      { id: "B-1", status: "payment_due" },
      { id: "B-1", status: "requested", restored: true },
    ]);
    expect(adapters.workflow.calls).to.deep.equal([]);
    expect(adapters.payment.calls).to.deep.equal([]);
    expect(adapters.mail.calls).to.deep.equal([]);
  });
});

describe("group booking lifecycle: the compensation of a larger group", function () {
  it("a write that fails at member 2 of 3 restores member 1, leaves member 3 untouched and aborts", async function () {
    const adapters = inMemoryAdapters({
      bookings: ["B-1", "B-2", "B-3"].map((id) => member(id)),
      groups: [group(["B-1", "B-2", "B-3"])],
      failOn: { store: ["save B-2"] },
    });
    const lifecycle = createGroupBookingLifecycle(adapters);

    const error = await failing(
      lifecycle.confirm(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(LifecycleError);
    expect(effectTable(error.outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 failed",
    ]);
    expect(error.outcome.failure.compensated).to.deep.equal(["B-1"]);
    expect(error.outcome.bookingIds).to.deep.equal(["B-1", "B-2", "B-3"]);
    expect(
      ["B-1", "B-2", "B-3"].map((id) => adapters.store.rows.get(id).status),
    ).to.deep.equal(["requested", "requested", "requested"]);
    expect(adapters.store.calls).to.deep.equal([
      { op: "save", args: ["B-1", "requested"] },
      { op: "save", args: ["B-2", "requested"] },
      { op: "restore", args: ["B-1"] },
    ]);
    expect(adapters.workflow.calls).to.deep.equal([]);
  });

  it("a write that fails at member 3 of 3 restores members 2 and 1 in reverse order", async function () {
    const adapters = inMemoryAdapters({
      bookings: ["B-1", "B-2", "B-3"].map((id) =>
        member(id, { status: "payment_due" }),
      ),
      groups: [group(["B-1", "B-2", "B-3"])],
      failOn: { store: ["save B-3"] },
    });
    const lifecycle = createGroupBookingLifecycle(adapters);

    const error = await failing(
      lifecycle.pay(TENANT, GROUP, { trigger: TRIGGER.PAYMENT }),
    );

    expect(error).to.be.instanceOf(LifecycleError);
    expect(error.outcome.failure.compensated).to.deep.equal(["B-2", "B-1"]);
    expect(
      ["B-1", "B-2", "B-3"].map((id) => adapters.store.rows.get(id).status),
    ).to.deep.equal(["payment_due", "payment_due", "payment_due"]);
    expect(adapters.documents.calls).to.deep.equal([]);
  });
});

describe("group booking lifecycle: the guards", function () {
  it("refuses a group whose members differ in state: 409 invalid_transition naming the members that deviate from the first, before any effect", async function () {
    const { adapters, lifecycle } = groupOf("requested");
    adapters.store.rows.get("B-2").status = "payment_due";

    const error = await failing(
      lifecycle.confirm(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(ConflictError);
    expect(error.code).to.equal("invalid_transition");
    expect(error.params).to.deep.equal({
      groupBookingId: GROUP,
      status: "requested",
      transition: "confirm",
      bookingIds: ["B-2"],
    });
    expect(adapters.store.calls).to.deep.equal([]);
    expect(adapters.workflow.calls).to.deep.equal([]);
  });

  for (const [transition, status] of [
    ["confirm", "payment_due"],
    ["pay", "requested"],
    ["cancel", "cancelled"],
    ["admit", "rejected"],
  ]) {
    it(`refuses to ${transition} a group that is ${status}: 409 invalid_transition before any effect`, async function () {
      const { adapters, lifecycle } = groupOf(status);
      if (status === "cancelled") {
        for (const id of ["B-1", "B-2"]) {
          adapters.store.rows.get(id).cancellationRefund = {
            cancelledFrom: "confirmed",
          };
        }
      }

      const error = await failing(
        lifecycle[transition](TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
      );

      expect(error).to.be.instanceOf(ConflictError);
      expect(error.code).to.equal("invalid_transition");
      expect(error.params).to.deep.equal({
        groupBookingId: GROUP,
        status,
        transition,
        bookingIds: ["B-1", "B-2"],
      });
      expect(adapters.store.calls).to.deep.equal([]);
      expect(adapters.documents.calls).to.deep.equal([]);
      expect(adapters.mail.calls).to.deep.equal([]);
    });
  }

  it("answers group_booking_not_found for a group it does not know", async function () {
    const { lifecycle } = groupOf("requested");

    const error = await failing(
      lifecycle.confirm(TENANT, "G-9", { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(NotFoundError);
    expect(error.code).to.equal("group_booking_not_found");
  });

  it("answers booking_not_found naming the members the store does not hold", async function () {
    const { adapters, lifecycle } = groupOf("requested");
    adapters.store.rows.delete("B-2");

    const error = await failing(
      lifecycle.pay(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(NotFoundError);
    expect(error.code).to.equal("booking_not_found");
    expect(error.params.bookingIds).to.deep.equal(["B-2"]);
  });

  it("refuses a group of another tenant as not found", async function () {
    const { lifecycle } = groupOf("requested");

    const error = await failing(
      lifecycle.confirm("tenant-2", GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(NotFoundError);
  });

  it("demands a trigger", async function () {
    const { adapters, lifecycle } = groupOf("requested");

    const error = await failing(lifecycle.confirm(TENANT, GROUP, {}));

    expect(error.message).to.match(/needs a trigger/);
    expect(adapters.store.calls).to.deep.equal([]);
  });

  it("lets exactly one of two parallel payments through: one receipt, the other a 409 with the first member written back", async function () {
    const { adapters, lifecycle } = groupOf("payment_due");

    const [first, second] = await Promise.allSettled([
      lifecycle.pay(TENANT, GROUP, { trigger: TRIGGER.PAYMENT }),
      lifecycle.pay(TENANT, GROUP, { trigger: TRIGGER.PAYMENT }),
    ]);

    const outcomes = [first, second].filter((r) => r.status === "fulfilled");
    const errors = [first, second].filter((r) => r.status === "rejected");
    expect(outcomes).to.have.length(1);
    expect(errors).to.have.length(1);
    expect(errors[0].reason).to.be.instanceOf(ConflictError);
    expect(states(adapters)).to.deep.equal(["confirmed", "confirmed"]);
    expect(
      adapters.documents.calls.filter((call) => call.op === "issue"),
    ).to.have.length(1);
    for (const id of ["B-1", "B-2"]) {
      expect(
        adapters.store.rows.get(id).attachments.map((att) => att.receiptId),
      ).to.deep.equal(["receipt-1"]);
    }
  });
});

describe("group booking lifecycle: pay", function () {
  it("pays a group: write and grant per member, one aggregated receipt at every member, the workflow event per member, one confirmation with the receipt", async function () {
    const { adapters, lifecycle } = groupOf("payment_due");

    const outcome = await lifecycle.pay(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
      paymentMethod: "CASH",
    });

    expect(effectTable(outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 ok",
      "provision access.provision B-1 ok",
      "provision access.provision B-2 ok",
      "document documents.issue ok",
      "notify workflow.emit B-1 ok",
      "notify workflow.emit B-2 ok",
      "notify mail.BOOKING_CONFIRMATION ok",
      "notify mail.NEW_BOOKING B-1 skipped",
      "notify mail.NEW_BOOKING B-2 skipped",
      "notify mail.ACCESS_PROVISION_FAILED skipped",
    ]);
    expect(outcome).to.include({
      transition: "pay",
      status: "confirmed",
      failure: null,
    });
    expect(states(adapters)).to.deep.equal(["confirmed", "confirmed"]);
    for (const id of ["B-1", "B-2"]) {
      const stored = adapters.store.rows.get(id);
      expect(stored).to.include({
        status: "confirmed",
        isPayed: true,
        paymentMethod: "CASH",
        timePaid: NOW,
      });
      expect(stored.attachments.map((att) => att.receiptId)).to.deep.equal([
        "receipt-1",
      ]);
    }
    expect(outcome.bookings.map((b) => b.attachments.length)).to.deep.equal([
      1, 1,
    ]);
    expect(adapters.store.calls).to.deep.equal([
      { op: "save", args: ["B-1", "payment_due"] },
      { op: "save", args: ["B-2", "payment_due"] },
    ]);
    const [issue] = adapters.documents.calls;
    expect(issue.args[0]).to.include({
      tenantId: TENANT,
      type: "receipt",
      groupBookingId: GROUP,
    });
    expect(issue.args[0].bookingIds).to.deep.equal(["B-1", "B-2"]);
    expect(adapters.workflow.calls).to.deep.equal([
      { op: "emit", args: [TENANT, "B-1", "onPay"] },
      { op: "emit", args: [TENANT, "B-2", "onPay"] },
    ]);
    const [confirmation] = adapters.mail.calls;
    expect(confirmation.args[0]).to.equal("BOOKING_CONFIRMATION");
    expect(confirmation.args[1].bookingIds).to.deep.equal(["B-1", "B-2"]);
    expect(confirmation.args[1].attachments.map((f) => f.name)).to.deep.equal([
      "receipt-1.pdf",
    ]);
    expect(confirmation.args[1].groupBookingId).to.equal("G-1");
  });

  it("keeps the time of the payment the caller names, the same for every member", async function () {
    const { adapters, lifecycle } = groupOf("payment_due");

    await lifecycle.pay(TENANT, GROUP, {
      trigger: TRIGGER.PAYMENT,
      timePaid: 1_700_000_000_000,
    });

    expect(
      ["B-1", "B-2"].map((id) => adapters.store.rows.get(id).timePaid),
    ).to.deep.equal([1_700_000_000_000, 1_700_000_000_000]);
  });

  it("a receipt that fails is recorded: the group is paid without it, the confirmation goes out without attachment", async function () {
    const { adapters, lifecycle } = groupOf("payment_due", {
      failOn: { documents: ["issue"] },
    });

    const outcome = await lifecycle.pay(TENANT, GROUP, {
      trigger: TRIGGER.PAYMENT,
    });

    expect(effectTable(outcome)).to.include(
      "document documents.issue recorded",
    );
    expect(states(adapters)).to.deep.equal(["confirmed", "confirmed"]);
    const [confirmation] = adapters.mail.calls;
    expect(confirmation.args[1].attachments).to.deep.equal([]);
  });

  it("a write that fails at member 2 restores member 1: no grant, no receipt, no mail, the group still awaits payment", async function () {
    const { adapters, lifecycle } = groupOf("payment_due", {
      failOn: { store: ["save B-2"] },
    });

    const error = await failing(
      lifecycle.pay(TENANT, GROUP, { trigger: TRIGGER.PAYMENT }),
    );

    expect(error).to.be.instanceOf(LifecycleError);
    expect(error.outcome.failure.compensated).to.deep.equal(["B-1"]);
    expect(states(adapters)).to.deep.equal(["payment_due", "payment_due"]);
    expect(adapters.store.rows.get("B-1").timePaid).to.equal(undefined);
    expect(adapters.access.calls).to.deep.equal([]);
    expect(adapters.documents.calls).to.deep.equal([]);
    expect(adapters.mail.calls).to.deep.equal([]);
  });
});

describe("group booking lifecycle: cancel", function () {
  const REFUND = {
    originalAmountEur: 40,
    appliedRefundPercentage: 100,
    refundAmountEur: 40,
  };

  it("cancels a paid group: write with the refund audit and revoke per member, one aggregated cancellation document, the workflow event per member, one cancel mail with the document", async function () {
    const { adapters, lifecycle } = groupOf("confirmed");

    const outcome = await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
      reason: "Halle gesperrt",
      cancelledByUserId: "admin-1",
    });

    expect(effectTable(outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 ok",
      "provision access.revoke B-1 ok",
      "provision access.revoke B-2 ok",
      "document documents.issue ok",
      "notify workflow.emit B-1 ok",
      "notify workflow.emit B-2 ok",
      "notify mail.BOOKING_REJECTION skipped",
      "notify mail.BOOKING_CANCEL ok",
    ]);
    expect(outcome.status).to.equal("cancelled");
    for (const id of ["B-1", "B-2"]) {
      const stored = adapters.store.rows.get(id);
      expect(stored).to.include({
        status: "cancelled",
        rejectionReason: "Halle gesperrt",
        isRejected: true,
        isPayed: true,
      });
      expect(stored.cancellationRefund).to.include({
        ...REFUND,
        origin: "admin",
        cancelledByUserId: "admin-1",
        cancelledAt: NOW,
        cancelledFrom: "confirmed",
      });
      expect(stored.attachments.map((att) => att.cancellationId)).to.deep.equal(
        ["cancellation-1"],
      );
    }
    expect(adapters.store.calls).to.deep.equal([
      { op: "save", args: ["B-1", "confirmed"] },
      { op: "save", args: ["B-2", "confirmed"] },
    ]);
    const [issue] = adapters.documents.calls;
    expect(issue.args[0]).to.include({
      type: "cancellation",
      groupBookingId: GROUP,
    });
    expect(issue.args[0].options).to.include({
      alreadyPaid: true,
      cancellationReason: "Halle gesperrt",
      bankDetails: undefined,
    });
    expect(
      issue.args[0].options.refundCalculations.map((r) => r.bookingId),
    ).to.deep.equal(["B-1", "B-2"]);
    expect(issue.args[0].options.refundCalculations[0]).to.include(REFUND);
    expect(adapters.workflow.calls).to.deep.equal([
      { op: "emit", args: [TENANT, "B-1", "onReject"] },
      { op: "emit", args: [TENANT, "B-2", "onReject"] },
    ]);
    const [cancelMail] = adapters.mail.calls;
    expect(cancelMail.args[0]).to.equal("BOOKING_CANCEL");
    expect(cancelMail.args[1].attachments.map((f) => f.name)).to.deep.equal([
      "cancellation-1.pdf",
    ]);
    expect(cancelMail.args[1]).to.include({
      groupBookingId: GROUP,
      reason: "Halle gesperrt",
    });
  });

  it("cancels a group awaiting payment: cancelled from payment_due, the document without alreadyPaid", async function () {
    const { adapters, lifecycle } = groupOf("payment_due");

    const outcome = await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(outcome.status).to.equal("cancelled");
    for (const id of ["B-1", "B-2"]) {
      const stored = adapters.store.rows.get(id);
      expect(stored).to.include({ status: "cancelled", isPayed: false });
      expect(stored.cancellationRefund.cancelledFrom).to.equal("payment_due");
    }
    expect(adapters.documents.calls[0].args[0].options.alreadyPaid).to.equal(
      false,
    );
  });

  it('opens the refund state per member (glossary "Erstattungsstand"): on a paid group with an amount to refund, not on one awaiting payment, not at 0 %', async function () {
    const refundStates = async (status, options = {}) => {
      const { adapters, lifecycle } = groupOf(status);
      await lifecycle.cancel(TENANT, GROUP, {
        trigger: TRIGGER.ADMIN,
        ...options,
      });
      return ["B-1", "B-2"].map(
        (id) => adapters.store.rows.get(id).cancellationRefund.refundState,
      );
    };

    expect(await refundStates("confirmed")).to.deep.equal(["open", "open"]);
    expect(await refundStates("payment_due")).to.deep.equal([
      undefined,
      undefined,
    ]);
    expect(
      await refundStates("confirmed", { refundPercentage: 0 }),
    ).to.deep.equal([undefined, undefined]);
  });

  it("rejects a group of requests: rejected, no document, the rejection mail without attachment", async function () {
    const { adapters, lifecycle } = groupOf("requested");

    const outcome = await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
      reason: "Kein Platz",
    });

    expect(effectTable(outcome).slice(-2)).to.deep.equal([
      "notify mail.BOOKING_REJECTION ok",
      "notify mail.BOOKING_CANCEL skipped",
    ]);
    expect(states(adapters)).to.deep.equal(["rejected", "rejected"]);
    expect(
      adapters.store.rows.get("B-1").cancellationRefund.cancelledFrom,
    ).to.equal(undefined);
    expect(adapters.documents.calls).to.deep.equal([]);
    const [rejection] = adapters.mail.calls;
    expect(rejection.args[0]).to.equal("BOOKING_REJECTION");
    expect(rejection.args[1].attachments).to.deep.equal([]);
  });

  it("rejects a group of requests free of charge, whatever the tiers or an admin override say", async function () {
    const adapters = inMemoryAdapters({
      bookings: [member("B-1"), member("B-2")],
      groups: [group(["B-1", "B-2"])],
      tenant: {
        id: TENANT,
        cancellationRefundTiers: [{ daysBeforeStart: 0, refundPercentage: 50 }],
      },
    });
    const lifecycle = createGroupBookingLifecycle(adapters);

    await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
      reason: "Kein Platz",
      refundPercentage: 25,
    });

    for (const id of ["B-1", "B-2"]) {
      expect(adapters.store.rows.get(id).cancellationRefund, id).to.include({
        rejection: true,
        appliedRefundPercentage: 100,
        refundAmountEur: 40,
        cancellationFeeEur: 0,
      });
    }
  });

  it("cancels a free group without a document", async function () {
    const { adapters, lifecycle } = groupOf("confirmed", {
      members: { priceEur: 0 },
    });

    const outcome = await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.include("document documents.issue skipped");
    expect(adapters.documents.calls).to.deep.equal([]);
    expect(adapters.mail.calls[0].args[1].attachments).to.deep.equal([]);
  });

  it("leaves the document out where the caller says so", async function () {
    const { adapters, lifecycle } = groupOf("confirmed");

    const outcome = await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
      withDocument: false,
    });

    expect(effectTable(outcome)).to.include("document documents.issue skipped");
    expect(adapters.documents.calls).to.deep.equal([]);
  });

  it("an admin refund percentage overrides the tiers for every member and the bank details reach the document", async function () {
    const { adapters, lifecycle } = groupOf("confirmed");

    await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
      refundPercentage: 25,
      bankDetails: {
        iban: "de89 3704 0044 0532 0130 00",
        bic: " cobadeffxxx ",
      },
    });

    expect(
      ["B-1", "B-2"].map(
        (id) => adapters.store.rows.get(id).cancellationRefund,
      ),
    ).to.satisfy((audits) =>
      audits.every(
        (audit) =>
          audit.appliedRefundPercentage === 25 && audit.refundAmountEur === 10,
      ),
    );
    expect(adapters.documents.calls[0].args[0].options.bankDetails).to.include({
      iban: "DE89370400440532013000",
      bic: "COBADEFFXXX",
    });
  });

  it("takes the moment of the cancellation from the caller and leaves the workflow events out for a workflow action", async function () {
    const { adapters, lifecycle } = groupOf("confirmed");

    const outcome = await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.WORKFLOW,
      cancelledAt: NOW - DAY,
    });

    expect(effectTable(outcome).slice(5, 7)).to.deep.equal([
      "notify workflow.emit B-1 skipped",
      "notify workflow.emit B-2 skipped",
    ]);
    expect(adapters.store.rows.get("B-2").cancellationRefund).to.include({
      cancelledAt: NOW - DAY,
      origin: "system",
    });
  });

  it("a revoke that fails at one member is recorded; document and mail follow", async function () {
    const { adapters, lifecycle } = groupOf("confirmed");
    adapters.access.revoke = async (tenantId, bookingId) => {
      adapters.access.calls.push({ op: "revoke", args: [tenantId, bookingId] });
      if (bookingId === "B-1") {
        throw new Error("access.revoke failed (simulated)");
      }
      return [];
    };

    const outcome = await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome).slice(2, 5)).to.deep.equal([
      "provision access.revoke B-1 recorded",
      "provision access.revoke B-2 ok",
      "document documents.issue ok",
    ]);
    expect(adapters.mail.calls).to.have.length(1);
  });

  it("a cancel mail that fails is recorded; the group is cancelled", async function () {
    const { adapters, lifecycle } = groupOf("confirmed", {
      failOn: { mail: ["BOOKING_CANCEL"] },
    });

    const outcome = await lifecycle.cancel(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome).at(-1)).to.equal(
      "notify mail.BOOKING_CANCEL recorded",
    );
    expect(outcome.failure).to.equal(null);
    expect(states(adapters)).to.deep.equal(["cancelled", "cancelled"]);
  });

  it("a write that fails at member 2 restores member 1: no revoke, no document, no mail, the group stands", async function () {
    const { adapters, lifecycle } = groupOf("confirmed", {
      failOn: { store: ["save B-2"] },
    });

    const error = await failing(
      lifecycle.cancel(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(LifecycleError);
    expect(error.outcome.failure.compensated).to.deep.equal(["B-1"]);
    expect(states(adapters)).to.deep.equal(["confirmed", "confirmed"]);
    expect(adapters.store.rows.get("B-1").cancellationRefund).to.equal(
      undefined,
    );
    expect(adapters.access.calls).to.deep.equal([]);
    expect(adapters.documents.calls).to.deep.equal([]);
    expect(adapters.mail.calls).to.deep.equal([]);
  });

  it("answers tenant_not_found where the tenant is gone", async function () {
    const bookings = [member("B-1"), member("B-2")];
    const adapters = inMemoryAdapters({
      bookings,
      groups: [group(["B-1", "B-2"])],
      tenant: null,
    });
    const lifecycle = createGroupBookingLifecycle(adapters);

    const error = await failing(
      lifecycle.cancel(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(NotFoundError);
    expect(error.code).to.equal("tenant_not_found");
  });
});

describe("group booking lifecycle: admit", function () {
  it("admits a group of requests: the hold and the workflow event per member, one request confirmation, the tenant's and the supervisors' notice", async function () {
    const { adapters, lifecycle } = groupOf("requested");

    const outcome = await lifecycle.admit(TENANT, GROUP, {
      trigger: TRIGGER.CUSTOMER,
    });

    expect(effectTable(outcome)).to.deep.equal([
      "provision access.hold B-1 ok",
      "provision access.hold B-2 ok",
      "provision access.provision B-1 skipped",
      "provision access.provision B-2 skipped",
      "document documents.issue skipped",
      "notify workflow.emit B-1 ok",
      "notify workflow.emit B-2 ok",
      "notify mail.BOOKING_REQUEST_CONFIRMATION ok",
      "notify payment.requestPayment skipped",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
      "notify mail.BOOKING_CONFIRMATION skipped",
      "notify mail.FREE_BOOKING_CONFIRMATION skipped",
      "notify mail.INCOMING_BOOKING ok",
      "notify mail.SUPERVISOR_BOOKING_NOTIFICATION ok",
      "notify mail.NEW_BOOKING B-1 skipped",
      "notify mail.NEW_BOOKING B-2 skipped",
      "notify mail.ACCESS_PROVISION_FAILED skipped",
    ]);
    expect(outcome).to.include({
      transition: "admit",
      status: "requested",
      failure: null,
    });
    expect(adapters.store.calls).to.deep.equal([]);
    expect(adapters.access.calls).to.deep.equal([
      { op: "hold", args: [TENANT, "B-1"] },
      { op: "hold", args: [TENANT, "B-2"] },
    ]);
    expect(adapters.workflow.calls).to.deep.equal([
      { op: "emit", args: [TENANT, "B-1", "onCreate"] },
      { op: "emit", args: [TENANT, "B-2", "onCreate"] },
    ]);
    expect(adapters.mail.calls.map((call) => call.args[0])).to.deep.equal([
      "BOOKING_REQUEST_CONFIRMATION",
      "INCOMING_BOOKING",
      "SUPERVISOR_BOOKING_NOTIFICATION",
    ]);
    for (const call of adapters.mail.calls) {
      expect(call.args[1].bookingIds).to.deep.equal(["B-1", "B-2"]);
      expect(call.args[1].groupBookingId).to.equal("G-1");
    }
  });

  it("admits a manual group awaiting payment: the holds, then one payment request for the group, no mail", async function () {
    const { adapters, lifecycle } = groupOf("payment_due");

    const outcome = await lifecycle.admit(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.include.members([
      "provision access.hold B-1 ok",
      "provision access.hold B-2 ok",
      "document documents.issue skipped",
      "notify mail.BOOKING_REQUEST_CONFIRMATION skipped",
      "notify payment.requestPayment ok",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
      "notify mail.BOOKING_CONFIRMATION skipped",
    ]);
    expect(adapters.payment.calls).to.deep.equal([
      {
        op: "requestPayment",
        args: [
          {
            tenantId: TENANT,
            bookingIds: ["B-1", "B-2"],
            paymentProvider: "giroCockpit",
            groupBookingId: GROUP,
          },
        ],
      },
    ]);
    expect(adapters.mail.calls.map((call) => call.args[0])).to.deep.equal([
      "INCOMING_BOOKING",
      "SUPERVISOR_BOOKING_NOTIFICATION",
    ]);
  });

  it("leaves the payment request out for a customer's group awaiting payment: the checkout asks for the payment itself", async function () {
    const { adapters, lifecycle } = groupOf("payment_due");

    const outcome = await lifecycle.admit(TENANT, GROUP, {
      trigger: TRIGGER.CUSTOMER,
    });

    expect(effectTable(outcome)).to.include(
      "notify payment.requestPayment skipped",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
    );
    expect(adapters.payment.calls).to.deep.equal([]);
  });

  it("admits a group confirmed and paid at once: the hold and the grant per member, one aggregated receipt at every member, the confirmation with it", async function () {
    const { adapters, lifecycle } = groupOf("confirmed");

    const outcome = await lifecycle.admit(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.deep.equal([
      "provision access.hold B-1 ok",
      "provision access.hold B-2 ok",
      "provision access.provision B-1 ok",
      "provision access.provision B-2 ok",
      "document documents.issue ok",
      "notify workflow.emit B-1 ok",
      "notify workflow.emit B-2 ok",
      "notify mail.BOOKING_REQUEST_CONFIRMATION skipped",
      "notify payment.requestPayment skipped",
      "notify mail.PAYMENT_LINK_AFTER_APPROVAL skipped",
      "notify mail.INVOICE_AFTER_APPROVAL skipped",
      "notify mail.BOOKING_CONFIRMED_INVOICE_PENDING skipped",
      "notify mail.BOOKING_CONFIRMATION ok",
      "notify mail.FREE_BOOKING_CONFIRMATION skipped",
      "notify mail.INCOMING_BOOKING ok",
      "notify mail.SUPERVISOR_BOOKING_NOTIFICATION ok",
      "notify mail.NEW_BOOKING B-1 skipped",
      "notify mail.NEW_BOOKING B-2 skipped",
      "notify mail.ACCESS_PROVISION_FAILED skipped",
    ]);
    for (const id of ["B-1", "B-2"]) {
      expect(
        adapters.store.rows.get(id).attachments.map((att) => att.receiptId),
      ).to.deep.equal(["receipt-1"]);
    }
    expect(
      adapters.mail.calls[0].args[1].attachments.map((f) => f.name),
    ).to.deep.equal(["receipt-1.pdf"]);
  });

  it("admits a free group confirmed at once: granted, one free booking confirmation, no receipt", async function () {
    const { adapters, lifecycle } = groupOf("confirmed", {
      members: { priceEur: 0 },
    });

    const outcome = await lifecycle.admit(TENANT, GROUP, {
      trigger: TRIGGER.CUSTOMER,
    });

    expect(effectTable(outcome)).to.include.members([
      "provision access.provision B-1 ok",
      "provision access.provision B-2 ok",
      "document documents.issue skipped",
      "notify mail.BOOKING_CONFIRMATION skipped",
      "notify mail.FREE_BOOKING_CONFIRMATION ok",
    ]);
    expect(adapters.documents.calls).to.deep.equal([]);
  });

  it("tells the organizer per member with a ticket position and leaves the workflow events out for a workflow action", async function () {
    const { adapters, lifecycle } = groupOf("requested", {
      members: {
        bookableItems: [
          {
            bookableId: "ticket",
            amount: 1,
            _bookableUsed: { type: "ticket", eventId: "E1" },
          },
        ],
      },
    });

    const outcome = await lifecycle.admit(TENANT, GROUP, {
      trigger: TRIGGER.WORKFLOW,
    });

    expect(effectTable(outcome)).to.include.members([
      "notify workflow.emit B-1 skipped",
      "notify workflow.emit B-2 skipped",
      "notify mail.NEW_BOOKING B-1 ok",
      "notify mail.NEW_BOOKING B-2 ok",
    ]);
    expect(adapters.workflow.calls).to.deep.equal([]);
    expect(
      adapters.mail.calls
        .filter((call) => call.args[0] === "NEW_BOOKING")
        .map((call) => call.args[1].bookingIds),
    ).to.deep.equal([["B-1"], ["B-2"]]);
  });

  it("a hold that fails at member 2 aborts before any other effect: nothing was written, nothing is restored, the first member's hold stands", async function () {
    const { adapters, lifecycle } = groupOf("requested");
    adapters.access.hold = async (tenantId, bookingId) => {
      adapters.access.calls.push({ op: "hold", args: [tenantId, bookingId] });
      if (bookingId === "B-2") {
        throw new Error("no compartment left");
      }
      return [];
    };

    const error = await failing(
      lifecycle.admit(TENANT, GROUP, { trigger: TRIGGER.CUSTOMER }),
    );

    expect(error).to.be.instanceOf(LifecycleError);
    expect(error.transition).to.equal("admit");
    expect(effectTable(error.outcome)).to.deep.equal([
      "provision access.hold B-1 ok",
      "provision access.hold B-2 failed",
    ]);
    expect(error.outcome.failure.compensated).to.deep.equal([]);
    expect(adapters.store.calls).to.deep.equal([]);
    expect(adapters.workflow.calls).to.deep.equal([]);
    expect(adapters.mail.calls).to.deep.equal([]);
    expect(states(adapters)).to.deep.equal(["requested", "requested"]);
  });

  it("a grant that fails at one member of a paid group is a recorded row of that member; receipt and mails follow", async function () {
    const { adapters, lifecycle } = groupOf("confirmed");
    adapters.access.provision = async (tenantId, bookingId) => {
      adapters.access.calls.push({
        op: "provision",
        args: [tenantId, bookingId],
      });
      if (bookingId === "B-1") {
        throw new Error("refused");
      }
      return [];
    };

    const outcome = await lifecycle.admit(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.include.members([
      "provision access.provision B-1 recorded",
      "provision access.provision B-2 ok",
      "document documents.issue ok",
      "notify mail.BOOKING_CONFIRMATION ok",
    ]);
    expect(outcome.failure).to.equal(null);
  });

  it("a tenant that wants no notice leaves that mail skipped; a mail that fails is recorded, the rest goes out", async function () {
    const { adapters, lifecycle } = groupOf("requested", {
      failOn: { mail: ["BOOKING_REQUEST_CONFIRMATION"] },
    });
    adapters.mail.skipOn.add("INCOMING_BOOKING");

    const outcome = await lifecycle.admit(TENANT, GROUP, {
      trigger: TRIGGER.CUSTOMER,
    });

    expect(effectTable(outcome)).to.include.members([
      "notify mail.BOOKING_REQUEST_CONFIRMATION recorded",
      "notify mail.INCOMING_BOOKING skipped",
      "notify mail.SUPERVISOR_BOOKING_NOTIFICATION ok",
    ]);
    expect(outcome.failure).to.equal(null);
  });
});

describe("group booking lifecycle: reinstate", function () {
  const cancelledFrom = (from) => ({
    status: "cancelled",
    rejectionReason: "Halle gesperrt",
    cancellationRefund: { cancelledFrom: from },
  });

  it("reinstates a cancelled paid group: write without the reason and the refund audit, then the grant per member; no document, no event, no mail", async function () {
    const { adapters, lifecycle } = groupOf("cancelled", {
      members: cancelledFrom("confirmed"),
    });

    const outcome = await lifecycle.reinstate(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(effectTable(outcome)).to.deep.equal([
      "persist store.save B-1 ok",
      "persist store.save B-2 ok",
      "provision access.hold B-1 skipped",
      "provision access.hold B-2 skipped",
      "provision access.provision B-1 ok",
      "provision access.provision B-2 ok",
      "notify mail.ACCESS_PROVISION_FAILED skipped",
    ]);
    expect(outcome.status).to.equal("confirmed");
    expect(states(adapters)).to.deep.equal(["confirmed", "confirmed"]);
    for (const id of ["B-1", "B-2"]) {
      const row = adapters.store.rows.get(id);
      expect(row.rejectionReason).to.equal("");
      expect(row.cancellationRefund).to.equal(undefined);
    }
    expect(adapters.documents.calls).to.deep.equal([]);
    expect(adapters.workflow.calls).to.deep.equal([]);
    expect(adapters.mail.calls).to.deep.equal([]);
  });

  it("brings each member back to its own state: a rejected request requested and held, a member cancelled from payment_due awaiting payment again", async function () {
    const adapters = inMemoryAdapters({
      bookings: [
        member("B-1", { status: "rejected", rejectionReason: "Kein Platz" }),
        member("B-2", cancelledFrom("payment_due")),
      ],
      groups: [group(["B-1", "B-2"])],
    });
    const lifecycle = createGroupBookingLifecycle(adapters);

    const outcome = await lifecycle.reinstate(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(states(adapters)).to.deep.equal(["requested", "payment_due"]);
    expect(outcome.status).to.equal(null);
    expect(adapters.access.calls.map((call) => call.op)).to.deep.equal([
      "hold",
      "hold",
    ]);
  });

  it("leaves the members that are not cancelled or rejected as they are", async function () {
    const adapters = inMemoryAdapters({
      bookings: [
        member("B-1", cancelledFrom("confirmed")),
        member("B-2", { status: "confirmed" }),
      ],
      groups: [group(["B-1", "B-2"])],
    });
    const lifecycle = createGroupBookingLifecycle(adapters);

    const outcome = await lifecycle.reinstate(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
    });

    expect(outcome.bookingIds).to.deep.equal(["B-1"]);
    expect(states(adapters)).to.deep.equal(["confirmed", "confirmed"]);
    expect(adapters.store.writes).to.deep.equal([
      { id: "B-1", status: "confirmed" },
    ]);
  });

  it("drops an open cancellation request of a member from before its cancellation", async function () {
    const { adapters, lifecycle } = groupOf("cancelled", {
      members: cancelledFrom("confirmed"),
    });
    adapters.store.rows.get("B-2").hooks = [
      { id: "H-1", type: "REJECT", payload: { reason: "Krank" } },
    ];

    await lifecycle.reinstate(TENANT, GROUP, { trigger: TRIGGER.ADMIN });

    expect(adapters.store.rows.get("B-2").hooks).to.deep.equal([]);
  });

  it("reinstates only the members the caller names", async function () {
    const { adapters, lifecycle } = groupOf("cancelled", {
      members: cancelledFrom("confirmed"),
    });

    const outcome = await lifecycle.reinstate(TENANT, GROUP, {
      trigger: TRIGGER.ADMIN,
      bookingIds: ["B-2"],
    });

    expect(outcome.bookingIds).to.deep.equal(["B-2"]);
    expect(states(adapters)).to.deep.equal(["cancelled", "confirmed"]);
  });

  it("refuses a group without a cancelled or rejected member: 409 invalid_transition before any effect", async function () {
    const { adapters, lifecycle } = groupOf("confirmed");

    const error = await failing(
      lifecycle.reinstate(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(ConflictError);
    expect(error.code).to.equal("invalid_transition");
    expect(adapters.store.writes).to.deep.equal([]);
  });

  it("a write that fails at member 2 restores member 1: the group stays cancelled", async function () {
    const { adapters, lifecycle } = groupOf("cancelled", {
      members: cancelledFrom("confirmed"),
      failOn: { store: ["save B-2"] },
    });

    const error = await failing(
      lifecycle.reinstate(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(LifecycleError);
    expect(error.outcome.failure.compensated).to.deep.equal(["B-1"]);
    expect(states(adapters)).to.deep.equal(["cancelled", "cancelled"]);
    expect(adapters.access.calls).to.deep.equal([]);
  });

  it("a hold that fails aborts: every member written before is restored", async function () {
    const { adapters, lifecycle } = groupOf("rejected", {
      failOn: { access: ["hold"] },
    });

    const error = await failing(
      lifecycle.reinstate(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
    );

    expect(error).to.be.instanceOf(LifecycleError);
    expect(error.outcome.failure.compensated).to.deep.equal(["B-2", "B-1"]);
    expect(states(adapters)).to.deep.equal(["rejected", "rejected"]);
  });

  it("demands a trigger", async function () {
    const { lifecycle } = groupOf("cancelled", {
      members: cancelledFrom("confirmed"),
    });

    const error = await failing(lifecycle.reinstate(TENANT, GROUP, {}));

    expect(error).to.be.an("error");
  });
});

describe("group booking lifecycle: a series with a withdrawn date", function () {
  /** A series of A withdrawn and B in `status`. */
  function withdrawnAnd(status) {
    const adapters = inMemoryAdapters({
      paymentRequest: { form: "link", paymentUrl: "https://pay.test/G-1" },
      bookings: [
        member("B-1", {
          status: "withdrawn",
          cancellationRefund: { cancelledFrom: "payment_due" },
        }),
        member("B-2", {
          status,
          cancellationPolicy: { userCancellable: true },
        }),
      ],
      groups: [group(["B-1", "B-2"])],
    });
    return { adapters, lifecycle: createGroupBookingLifecycle(adapters) };
  }

  it("pays the other dates: B confirmed with the receipt, the withdrawn A untouched", async function () {
    const { adapters, lifecycle } = withdrawnAnd("payment_due");

    const outcome = await lifecycle.pay(TENANT, GROUP, {
      trigger: TRIGGER.PAYMENT,
    });

    expect(outcome.bookingIds).to.deep.equal(["B-2"]);
    expect(states(adapters)).to.deep.equal(["withdrawn", "confirmed"]);
    expect(adapters.store.calls).to.deep.equal([
      { op: "save", args: ["B-2", "payment_due"] },
    ]);
    const [issue] = adapters.documents.calls;
    expect(issue.args[0].bookingIds).to.deep.equal(["B-2"]);
    const [confirmation] = adapters.mail.calls;
    expect(confirmation.args[1].bookingIds).to.deep.equal(["B-2"]);
  });

  it("cancels the other dates, the withdrawn A untouched", async function () {
    const { adapters, lifecycle } = withdrawnAnd("payment_due");

    await lifecycle.cancel(TENANT, GROUP, { trigger: TRIGGER.ADMIN });

    expect(states(adapters)).to.deep.equal(["withdrawn", "cancelled"]);
    const [issue] = adapters.documents.calls;
    expect(issue.args[0].bookingIds).to.deep.equal(["B-2"]);
  });

  it("takes no cancellation request for dates one of which was withdrawn or left the series since they were chosen", async function () {
    for (const bookingIds of [
      ["B-1", "B-2"],
      ["B-2", "B-9"],
    ]) {
      const { adapters, lifecycle } = withdrawnAnd("confirmed");

      const error = await failing(
        lifecycle.requestCancel(TENANT, GROUP, {
          trigger: TRIGGER.CUSTOMER,
          bookingIds,
          reason: "Krank",
          bankDetails: { iban: "DE89370400440532013000" },
        }),
      );

      expect(error).to.be.instanceOf(ConflictError);
      expect(error.code).to.equal("invalid_transition");
      for (const { hooks } of adapters.store.rows.values()) {
        expect(hooks).to.deep.equal([]);
      }
      expect(adapters.mail.calls).to.deep.equal([]);
    }
  });

  it("sends the payment link again for the other dates only", async function () {
    const { adapters, lifecycle } = withdrawnAnd("payment_due");

    await lifecycle.sendPaymentLink(TENANT, GROUP);

    const [request] = adapters.payment.calls;
    expect(request.args[0].bookingIds).to.deep.equal(["B-2"]);
  });

  it("refuses a series withdrawn in full: 409 invalid_transition", async function () {
    const adapters = inMemoryAdapters({
      bookings: ["B-1", "B-2"].map((id) =>
        member(id, {
          status: "withdrawn",
          cancellationRefund: { cancelledFrom: "payment_due" },
        }),
      ),
      groups: [group(["B-1", "B-2"])],
    });
    const lifecycle = createGroupBookingLifecycle(adapters);

    const error = await failing(
      lifecycle.pay(TENANT, GROUP, { trigger: TRIGGER.PAYMENT }),
    );

    expect(error).to.be.instanceOf(ConflictError);
    expect(error.code).to.equal("invalid_transition");
    expect(adapters.store.calls).to.deep.equal([]);
  });
});

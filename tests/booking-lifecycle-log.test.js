/**
 * The life of a booking in the log (ECCdigital/tickets#1449): the pipeline
 * of the lifecycle writes one line `booking.transition` per transition and
 * one line `booking.effect` per effect, every skip with its reason, every
 * group member on a line of its own. Driven over the in-memory adapters;
 * the lines caught as objects and held against the field schema.
 */

const { expect } = require("chai");

const {
  createBookingLifecycle,
} = require("../src/commons/services/booking-lifecycle/booking-lifecycle");
const {
  createGroupBookingLifecycle,
} = require("../src/commons/services/booking-lifecycle/group-booking-lifecycle");
const {
  TRIGGER,
} = require("../src/commons/services/booking-lifecycle/booking-state");
const { inMemoryAdapters } = require("./helpers/in-memory-lifecycle-adapters");
const { captureLogLines } = require("./helpers/log-lines");

const TENANT = "tenant-1";
const GROUP = "G-1";
const HASH_KEY = "log-hash-test-key";
const INFO = 30;
const ERROR = 50;

function booking(overrides = {}) {
  return {
    id: "B-1",
    tenantId: TENANT,
    status: "requested",
    priceEur: 40,
    paymentProvider: "giroCockpit",
    mail: "erika@example.test",
    name: "Erika Muster",
    attachments: [],
    hooks: [],
    bookableItems: [
      { bookableId: "room", amount: 1, _bookableUsed: { type: "room" } },
    ],
    ...overrides,
  };
}

function group(bookingIds) {
  return { id: GROUP, tenantId: TENANT, bookingIds, hooks: [] };
}

/** The lines of the given events, in the order written. */
function linesOf(log, ...events) {
  return log.lines.filter((line) => events.includes(line.log_event));
}

/** The effect line of `effect` (of `bookingId`, where given). */
function effectLine(log, effect, bookingId) {
  return linesOf(log, "booking.effect").find(
    (line) =>
      line.effect === effect && (!bookingId || line.booking_id === bookingId),
  );
}

async function refusal(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the transition to throw");
}

describe("booking lifecycle: the life of a booking in the log", function () {
  let log;
  let keyBefore;

  beforeEach(function () {
    keyBefore = process.env.LOG_HASH_SECRET;
    process.env.LOG_HASH_SECRET = HASH_KEY;
    log = captureLogLines();
  });

  afterEach(function () {
    if (keyBefore === undefined) delete process.env.LOG_HASH_SECRET;
    else process.env.LOG_HASH_SECRET = keyBefore;
    log.stop();
  });

  function lifecycleOver(options) {
    const adapters = inMemoryAdapters(options);
    return { adapters, lifecycle: createBookingLifecycle(adapters) };
  }

  it("confirm of a request writes the transition from requested to payment due, ok, and one line per effect", async function () {
    const { lifecycle } = lifecycleOver({ bookings: [booking()] });

    await lifecycle.confirm(TENANT, "B-1", { trigger: TRIGGER.ADMIN });

    const [transition, ...rest] = linesOf(log, "booking.transition");
    expect(rest).to.deep.equal([]);
    expect(transition).to.include({
      level: INFO,
      log_event: "booking.transition",
      tenant_id: TENANT,
      booking_id: "B-1",
      transition: "confirm",
      trigger: "admin",
      state_from: "requested",
      state_to: "payment_due",
      result: "ok",
    });
    expect(transition).to.not.have.property("reason");

    const effects = linesOf(log, "booking.effect").map((line) => [
      line.effect,
      line.result,
    ]);
    expect(effects).to.deep.equal([
      ["store.save", "ok"],
      ["access.provision", "skipped"],
      ["workflow.emit", "ok"],
      ["mail.FREE_BOOKING_CONFIRMATION", "skipped"],
      ["payment.requestPayment", "ok"],
      ["mail.PAYMENT_LINK_AFTER_APPROVAL", "skipped"],
      ["mail.INVOICE_AFTER_APPROVAL", "skipped"],
      ["mail.BOOKING_CONFIRMED_INVOICE_PENDING", "skipped"],
      ["mail.NEW_BOOKING", "skipped"],
      ["mail.ACCESS_PROVISION_FAILED", "skipped"],
    ]);
    for (const line of linesOf(log, "booking.effect")) {
      expect(line).to.include({
        level: INFO,
        tenant_id: TENANT,
        booking_id: "B-1",
        transition: "confirm",
        trigger: "admin",
      });
    }
  });

  it("a self-booking awaiting payment leaves the payment request and its notices skipped as self_booking", async function () {
    const { lifecycle } = lifecycleOver({
      bookings: [booking({ status: "payment_due" })],
    });

    await lifecycle.admit(TENANT, "B-1", { trigger: TRIGGER.CUSTOMER });

    for (const effect of [
      "payment.requestPayment",
      "mail.PAYMENT_LINK_AFTER_APPROVAL",
      "mail.INVOICE_AFTER_APPROVAL",
      "mail.BOOKING_CONFIRMED_INVOICE_PENDING",
    ]) {
      expect(effectLine(log, effect), effect).to.include({
        level: INFO,
        result: "skipped",
        reason: "self_booking",
      });
    }
  });

  it("every skipped effect names its reason", async function () {
    const { lifecycle } = lifecycleOver({ bookings: [booking()] });

    await lifecycle.confirm(TENANT, "B-1", { trigger: TRIGGER.WORKFLOW });

    const skipped = linesOf(log, "booking.effect").filter(
      (line) => line.result === "skipped",
    );
    expect(skipped).to.not.be.empty;
    for (const line of skipped) {
      expect(line.reason, line.effect).to.be.a("string").and.not.be.empty;
    }
    expect(effectLine(log, "workflow.emit")).to.include({
      reason: "trigger_workflow",
    });
    expect(effectLine(log, "access.provision")).to.include({
      reason: "state_payment_due",
    });
    expect(effectLine(log, "mail.PAYMENT_LINK_AFTER_APPROVAL")).to.include({
      reason: "no_payment_form",
    });
  });

  it("a notice without recipient is skipped as no_recipient, one the instance does not send as mail_disabled", async function () {
    const nobody = lifecycleOver({
      bookings: [booking({ priceEur: 0 })],
      skipOn: { mail: ["FREE_BOOKING_CONFIRMATION"] },
    });
    await nobody.lifecycle.confirm(TENANT, "B-1", { trigger: TRIGGER.ADMIN });
    expect(effectLine(log, "mail.FREE_BOOKING_CONFIRMATION")).to.include({
      result: "skipped",
      reason: "no_recipient",
    });

    log.lines.length = 0;
    const disabled = lifecycleOver({
      bookings: [booking({ priceEur: 0 })],
      mailDisabled: true,
    });
    await disabled.lifecycle.confirm(TENANT, "B-1", {
      trigger: TRIGGER.ADMIN,
    });
    expect(effectLine(log, "mail.FREE_BOOKING_CONFIRMATION")).to.include({
      result: "skipped",
      reason: "mail_disabled",
    });
  });

  it("an issued document names its number on the effect line", async function () {
    const { lifecycle } = lifecycleOver({
      bookings: [booking({ status: "payment_due" })],
    });

    await lifecycle.pay(TENANT, "B-1", { trigger: TRIGGER.PAYMENT });

    expect(effectLine(log, "documents.issue")).to.include({
      result: "ok",
      document_number: "receipt-1-1",
    });
  });

  it("a transition the table refuses writes failed with invalid_transition on info, and no effect", async function () {
    const { lifecycle } = lifecycleOver({
      bookings: [booking({ status: "cancelled" })],
    });

    await refusal(lifecycle.pay(TENANT, "B-1", { trigger: TRIGGER.ADMIN }));

    expect(linesOf(log, "booking.transition")).to.have.length(1);
    expect(linesOf(log, "booking.transition")[0]).to.include({
      level: INFO,
      booking_id: "B-1",
      transition: "pay",
      state_from: "cancelled",
      result: "failed",
      reason: "invalid_transition",
    });
    expect(linesOf(log, "booking.effect")).to.deep.equal([]);
  });

  it("a conditional write that finds the booking moved on writes failed with invalid_transition, not a failed effect", async function () {
    const { adapters, lifecycle } = lifecycleOver({ bookings: [booking()] });
    // Another transition got there first: the stored booking moved on.
    const read = adapters.store.get;
    adapters.store.get = async (...args) => {
      const loaded = await read(...args);
      adapters.store.rows.get("B-1").status = "cancelled";
      adapters.store.get = read;
      return loaded;
    };

    await refusal(lifecycle.confirm(TENANT, "B-1", { trigger: TRIGGER.ADMIN }));

    expect(linesOf(log, "booking.transition")).to.have.length(1);
    expect(linesOf(log, "booking.transition")[0]).to.include({
      level: INFO,
      state_from: "requested",
      result: "failed",
      reason: "invalid_transition",
    });
    expect(effectLine(log, "store.save")).to.equal(undefined);
  });

  it("an effect with record policy that fails writes recorded on error with err_code, the transition stays ok", async function () {
    const { lifecycle } = lifecycleOver({
      bookings: [booking({ priceEur: 0 })],
      failOn: { access: ["provision"] },
    });

    await lifecycle.confirm(TENANT, "B-1", { trigger: TRIGGER.ADMIN });

    expect(effectLine(log, "access.provision")).to.include({
      level: ERROR,
      result: "recorded",
      err_code: "internal_error",
      err_message: "access.provision failed (simulated)",
    });
    expect(linesOf(log, "booking.transition")[0]).to.include({
      result: "ok",
      state_to: "confirmed",
    });
  });

  it("an effect with abort policy that fails writes failed on error, the transition failed with effect_aborted and the effect", async function () {
    const { lifecycle } = lifecycleOver({
      bookings: [booking()],
      failOn: { store: ["save"] },
    });

    await refusal(lifecycle.confirm(TENANT, "B-1", { trigger: TRIGGER.ADMIN }));

    expect(effectLine(log, "store.save")).to.include({
      level: ERROR,
      result: "failed",
      err_message: "store.save failed (simulated)",
    });
    expect(linesOf(log, "booking.transition")).to.have.length(1);
    expect(linesOf(log, "booking.transition")[0]).to.include({
      level: INFO,
      result: "failed",
      reason: "effect_aborted",
      effect: "store.save",
      state_from: "requested",
      state_to: "requested",
    });
  });

  it("the transitions of the pipeline write no line beside booking.transition and booking.effect", async function () {
    const { lifecycle } = lifecycleOver({
      bookings: [booking()],
      failOn: { store: ["save"] },
    });

    await refusal(lifecycle.confirm(TENANT, "B-1", { trigger: TRIGGER.ADMIN }));

    expect(
      log.lines.filter(
        (line) =>
          !["booking.transition", "booking.effect"].includes(line.log_event),
      ),
    ).to.deep.equal([]);
  });

  describe("a group", function () {
    function groupOver(bookings, options = {}) {
      const adapters = inMemoryAdapters({
        bookings,
        groups: [group(bookings.map((b) => b.id))],
        ...options,
      });
      return { adapters, lifecycle: createGroupBookingLifecycle(adapters) };
    }

    const member = (id, overrides) =>
      booking({ id, groupBookingId: GROUP, ...overrides });

    it("writes the transition and every effect per member, with booking_id and group_id", async function () {
      const { lifecycle } = groupOver([member("B-1"), member("B-2")]);

      await lifecycle.confirm(TENANT, GROUP, { trigger: TRIGGER.ADMIN });

      expect(
        linesOf(log, "booking.transition").map((line) => [
          line.booking_id,
          line.group_id,
          line.state_from,
          line.state_to,
          line.result,
        ]),
      ).to.deep.equal([
        ["B-1", GROUP, "requested", "payment_due", "ok"],
        ["B-2", GROUP, "requested", "payment_due", "ok"],
      ]);
      // One payment request for the group: a line per member.
      expect(
        linesOf(log, "booking.effect")
          .filter((line) => line.effect === "payment.requestPayment")
          .map((line) => [line.booking_id, line.group_id, line.result]),
      ).to.deep.equal([
        ["B-1", GROUP, "ok"],
        ["B-2", GROUP, "ok"],
      ]);
      // A write per member: a line for that member alone.
      expect(
        linesOf(log, "booking.effect")
          .filter((line) => line.effect === "store.save")
          .map((line) => line.booking_id),
      ).to.deep.equal(["B-1", "B-2"]);
    });

    it("members in different states write failed with group_state_mismatch on error, each with its own state", async function () {
      const { lifecycle } = groupOver([
        member("B-1"),
        member("B-2", { status: "payment_due" }),
        member("B-3"),
      ]);

      await refusal(
        lifecycle.confirm(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
      );

      expect(
        linesOf(log, "booking.transition").map((line) => [
          line.level,
          line.booking_id,
          line.group_id,
          line.state_from,
          line.result,
          line.reason,
        ]),
      ).to.deep.equal([
        [ERROR, "B-1", GROUP, "requested", "failed", "group_state_mismatch"],
        [ERROR, "B-2", GROUP, "payment_due", "failed", "group_state_mismatch"],
        [ERROR, "B-3", GROUP, "requested", "failed", "group_state_mismatch"],
      ]);
      expect(linesOf(log, "booking.effect")).to.deep.equal([]);
    });

    it("a shared state the table refuses writes failed with invalid_transition per member on info", async function () {
      const { lifecycle } = groupOver([
        member("B-1", { status: "cancelled" }),
        member("B-2", { status: "cancelled" }),
      ]);

      await refusal(lifecycle.pay(TENANT, GROUP, { trigger: TRIGGER.ADMIN }));

      expect(
        linesOf(log, "booking.transition").map((line) => [
          line.level,
          line.booking_id,
          line.state_from,
          line.reason,
        ]),
      ).to.deep.equal([
        [INFO, "B-1", "cancelled", "invalid_transition"],
        [INFO, "B-2", "cancelled", "invalid_transition"],
      ]);
    });
  });

  describe("the administration", function () {
    const ADMIN = "sachbearbeitung@example.test";

    it("cancels with a reason text: the transition names trigger admin and actor_hash, the text stands in no line", async function () {
      const REASON = "Der Saal wird renoviert, bitte entschuldigen Sie";
      const { lifecycle } = lifecycleOver({
        bookings: [booking({ status: "confirmed", isPayed: true })],
      });

      await lifecycle.cancel(TENANT, "B-1", {
        trigger: TRIGGER.ADMIN,
        actorId: ADMIN,
        reason: REASON,
        cancelledByUserId: ADMIN,
      });

      const [transition] = linesOf(log, "booking.transition");
      expect(transition).to.include({
        trigger: "admin",
        state_from: "confirmed",
        state_to: "cancelled",
        result: "ok",
      });
      expect(transition.actor_hash).to.match(/^[0-9a-f]{64}$/);
      for (const line of linesOf(log, "booking.effect")) {
        expect(line.actor_hash).to.equal(transition.actor_hash);
      }
      expect(JSON.stringify(log.lines)).to.not.include("renoviert");
      for (const line of linesOf(log, "booking.transition", "booking.effect")) {
        expect(line).to.not.have.property("user_hash");
      }
    });

    it("names no actor where the customer sets the transition off", async function () {
      const { lifecycle } = lifecycleOver({ bookings: [booking()] });

      await lifecycle.confirm(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        actorId: "erika@example.test",
      });

      for (const line of linesOf(log, "booking.transition", "booking.effect")) {
        expect(line).to.not.have.property("actor_hash");
      }
    });
  });
});

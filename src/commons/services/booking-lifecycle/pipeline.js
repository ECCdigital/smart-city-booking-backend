/**
 * The effect pipeline of the booking lifecycle (spec part 2, sections 3
 * and 4): the one place that owns the order of a transition's effects and
 * what a failing effect does to the transition.
 *
 * A transition declares its steps as data - phase, adapter, operation, a
 * closure that runs it, a condition - and `runPipeline` runs them. Four
 * phases in a fixed order: `persist` (the store writes), `provision` (the
 * access seam), `document` (the issuance of booking documents), `notify`
 * (domain event, workflow event, mails, payment request). Steps declared out of that
 * order are refused before any effect runs.
 *
 * The failure policy belongs to the adapter operation (glossary
 * "Fehlerpolitik"): `POLICY_TABLE` says for every operation whether its
 * failure aborts the transition or is recorded; a transition never chooses.
 * Only the store write and the hold abort. An abort restores every persist
 * write of the run from the snapshot the conditional write answered, in
 * reverse order, and throws a `LifecycleError` with the partial outcome;
 * a write that names its own `undo` is taken back by that instead.
 * There is no undo register: provision, document and notify run after the
 * persist phase and only ever record, so there is nothing else to take
 * back. A guard that fires inside the conditional write (`ConflictError
 * invalid_transition`) is thrown as itself after the restore: it is the
 * transition table's answer, not a failed effect.
 */

const createComponentLogger = require("../../../middleware/logger");
const { ConflictError } = require("../../../errors/BaseError");
const {
  TRANSITION_RESULT,
  FAILURE_REASON,
  logTransition,
  logEffect,
} = require("./booking-log");

const logger = createComponentLogger("booking-lifecycle-pipeline");

/** The phases, in the only order they run. */
const PHASE = Object.freeze({
  PERSIST: "persist",
  PROVISION: "provision",
  DOCUMENT: "document",
  NOTIFY: "notify",
});

const PHASES = Object.freeze(Object.values(PHASE));

/** What a failing effect does to its transition. */
const POLICY = Object.freeze({
  ABORT: "abort",
  RECORD: "record",
});

/** The status of an effect row. */
const EFFECT_STATUS = Object.freeze({
  OK: "ok",
  SKIPPED: "skipped",
  RECORDED: "recorded",
  FAILED: "failed",
});

/**
 * The failure policy per adapter operation (spec part 2, 4.1). Keyed
 * `adapter.op`; `mail.*` covers every notice type the mail adapter sends.
 */
const POLICY_TABLE = Object.freeze({
  "store.save": POLICY.ABORT,
  "access.hold": POLICY.ABORT,
  "access.provision": POLICY.RECORD,
  "access.update": POLICY.RECORD,
  "access.revoke": POLICY.RECORD,
  "access.refreshHolds": POLICY.RECORD,
  "documents.issue": POLICY.RECORD,
  "payment.requestPayment": POLICY.RECORD,
  "mail.*": POLICY.RECORD,
  "workflow.emit": POLICY.RECORD,
  "domainEvents.publish": POLICY.RECORD,
});

/** The mark of what a step's `run` answers to say the effect did not apply. */
const SKIPPED = Symbol("skipped");

/**
 * What a step's `run` - an adapter - answers to say the effect did not
 * apply, with the code why (`no_payment_service`, `mail_disabled`): every
 * skip carries a reason.
 *
 * @param {string} reason
 * @returns {{ [SKIPPED]: string }}
 */
function skip(reason) {
  if (typeof reason !== "string" || !reason) {
    throw new Error("booking-lifecycle: a skip needs a reason");
  }
  return Object.freeze({ [SKIPPED]: reason });
}

/** Whether an answer is a skip. */
function isSkipped(value) {
  return Boolean(value) && typeof value === "object" && SKIPPED in value;
}

/** The reason of a skip, undefined for anything else. */
function skipReasonOf(value) {
  return isSkipped(value) ? value[SKIPPED] : undefined;
}

/**
 * The condition of every one of `conditions`, in order: the step runs where
 * each answers `true`, else it is skipped with the code the first other
 * one answers.
 *
 * @param {...function(Object, Object): (true|string)} conditions
 * @returns {function(Object, Object): (true|string)}
 */
function all(...conditions) {
  return (ctx, outcome) => {
    for (const condition of conditions) {
      const answer = condition(ctx, outcome);
      if (answer !== true) return answer;
    }
    return true;
  };
}

/**
 * The rows of an operation this run recorded as failed, in execution
 * order. A later step reads them to answer for an earlier failure - the
 * notice the tenant gets when a grant did not come through - which is why
 * a step's condition and its `run` are handed the outcome so far.
 *
 * @param {Object} outcome The outcome as it stands
 * @param {string} adapter
 * @param {string} op
 * @returns {Object[]} The effect rows, empty where the operation held
 */
function recordedFailures(outcome, adapter, op) {
  return outcome.effects.filter(
    (effect) =>
      effect.adapter === adapter &&
      effect.op === op &&
      effect.status === EFFECT_STATUS.RECORDED,
  );
}

/**
 * The failure policy of an adapter operation.
 *
 * @param {string} adapter
 * @param {string} op
 * @returns {string} One of POLICY
 * @throws {Error} For an operation the table does not know
 */
function policyOf(adapter, op) {
  const policy =
    POLICY_TABLE[`${adapter}.${op}`] ?? POLICY_TABLE[`${adapter}.*`];
  if (!policy) {
    throw new Error(
      `booking-lifecycle: no failure policy for ${adapter}.${op}`,
    );
  }
  return policy;
}

/**
 * The notify step of a notice (glossary "Mitteilung") of the given type
 * over the mail adapter: `mail.send(type, ctx)`, the effect row
 * `mail.<type>`, skipped where the notice has no recipient.
 *
 * @param {Object} mail The mail adapter
 * @param {string} type A key of the mail registry
 * @param {Object|function(): Object} ctx The context of `compose`; a
 *   function is read when the step runs, for a context an earlier step of
 *   the run fills in (the answer of the payment request)
 * @param {{ when?: function(Object, Object): (true|string), bookingId?: string }} [options]
 * @returns {Object} The step
 */
function noticeStep(mail, type, ctx, options) {
  return step(
    PHASE.NOTIFY,
    "mail",
    type,
    (_ctx, outcome) =>
      mail.send(type, typeof ctx === "function" ? ctx(outcome) : ctx),
    options,
  );
}

/**
 * The notices of one booking or one group: `notice(type, specific,
 * options)` declares the notify step of a type over `base` - the tenant,
 * the bookings, the group - joined by the type-specific part, which may
 * be a function read when the step runs.
 *
 * @param {Object} mail The mail adapter
 * @param {{ tenantId: string, bookingIds: string[], groupBookingId: string|null }} base
 * @returns {function(string, Object|function, Object=): Object}
 */
function noticesOf(mail, base) {
  return (type, specific = {}, options) =>
    noticeStep(
      mail,
      type,
      (outcome) => ({
        ...base,
        ...(typeof specific === "function" ? specific(outcome) : specific),
      }),
      options,
    );
}

class LifecycleError extends Error {
  /**
   * @param {string} transition
   * @param {Object} effect The effect row the transition aborted at
   * @param {Object} outcome The partial outcome, persist writes restored
   * @param {Error} cause
   */
  constructor(transition, effect, outcome, cause) {
    super(
      `${transition} aborted at ${effect.adapter}.${effect.op}: ${cause.message}`,
    );
    this.name = "LifecycleError";
    this.transition = transition;
    this.effect = effect;
    this.outcome = outcome;
    this.cause = cause;
  }
}

/**
 * One declared effect of a transition.
 *
 * @param {string} phase One of PHASES
 * @param {string} adapter The adapter that runs it, for the effect row
 * @param {string} op The adapter operation, for the effect row and the policy
 * @param {function(Object): Promise<*>} run Runs the effect; answers
 *   `skip(reason)` to say it did not apply (no payment service configured)
 * @param {{ when?: function(Object, Object): (true|string), bookingId?: string, undo?: function(Object): Promise<boolean> }} [options]
 *   The condition under which the step runs: `true` where it does, else
 *   the code why it is `skipped` (`trigger_workflow`); for a step of one
 *   member of a group, the member's id, which the effect row carries; and,
 *   for a store write an abort must not restore as a whole, what takes it
 *   back: given the snapshot, it answers whether there was something to
 * @returns {Object} The step
 * @throws {Error} For an unknown phase or an operation without a policy
 */
function step(phase, adapter, op, run, { when, bookingId, undo } = {}) {
  if (!PHASES.includes(phase)) {
    throw new Error(`booking-lifecycle: unknown phase ${phase}`);
  }
  return {
    phase,
    adapter,
    op,
    policy: policyOf(adapter, op),
    run,
    when: when || (() => true),
    ...(bookingId ? { bookingId } : {}),
    ...(undo ? { undo } : {}),
  };
}

function assertPhaseOrder(transition, steps) {
  let last = -1;
  for (const s of steps) {
    const index = PHASES.indexOf(s.phase);
    if (index < last) {
      throw new Error(
        `booking-lifecycle: ${transition} declares ${s.adapter}.${s.op} in phase ${s.phase} after ${PHASES[last]}`,
      );
    }
    last = index;
  }
}

function isSnapshotStep(s) {
  return s.phase === PHASE.PERSIST && s.adapter === "store" && s.op === "save";
}

/**
 * @typedef {Object} Effect One row of the outcome.
 * @property {string} phase
 * @property {string} adapter
 * @property {string} op
 * @property {string} policy
 * @property {string} [bookingId] The member of a group the effect is of
 * @property {string} status One of EFFECT_STATUS
 * @property {string} [reason] The code why the effect was `skipped`
 * @property {string} [documentNumber] The number of an issued document
 * @property {Error} [error] Set where the status is `recorded` or `failed`
 */

/**
 * @typedef {Object} Outcome What a transition answers (spec part 1, 4.3).
 * @property {string} transition
 * @property {string} [bookingId]
 * @property {string[]} [bookingIds] For a group transition
 * @property {string|null} status The booking's state afterwards; for a
 *   group the state its members share, null where they differ
 * @property {Object|null} booking The booking as the store holds it afterwards
 * @property {Object[]} [bookings] For a group transition, the members
 * @property {Effect[]} effects In execution order
 * @property {null|{ effect: Effect, compensated: string[] }} failure The
 *   effect the transition aborted at and the ids of the bookings restored
 */

/**
 * Runs the steps of a transition in order and answers the outcome. Every
 * effect row is written as a line `booking.effect` as it happens, the
 * transition as a line `booking.transition` once the run is over: `ok`,
 * or `failed` with `effect_aborted` and the effect, or with
 * `invalid_transition` where the conditional write found the booking in
 * another state - the guard's answer, not a failed effect, so that write
 * has no effect line.
 *
 * @param {Object} ctx
 * @param {string} ctx.transition
 * @param {string} ctx.tenantId
 * @param {string} ctx.trigger Who set the transition off (glossary "Auslöser")
 * @param {string|Map<string, string>} ctx.stateFrom The state the booking
 *   was in before; for a group whose members come from different states,
 *   the state per member
 * @param {string|null} [ctx.actorId] The staff member of a transition the
 *   administration set off
 * @param {string} [ctx.bookingId]
 * @param {string[]} [ctx.bookingIds]
 * @param {string|null} [ctx.groupBookingId] The group of a group transition
 * @param {Object} [ctx.booking] The booking the transition works on; the
 *   outcome carries it and its state afterwards
 * @param {Object[]} [ctx.bookings] The members a group transition works on
 * @param {{ get: Function, getMany: Function, restore: Function }} ctx.store
 *   The store adapter, for the restore of an abort
 * @param {Object[]} steps The declared steps
 * @returns {Promise<Outcome>}
 * @throws {LifecycleError} When a step with abort policy failed
 * @throws {ConflictError} When the conditional write of a persist step
 *   finds the booking in another state
 */
async function runPipeline(ctx, steps) {
  const { transition, bookingId, bookingIds } = ctx;
  assertPhaseOrder(transition, steps);

  const members = bookingIds ?? [bookingId];
  const outcome = {
    transition,
    ...(bookingIds ? { bookingIds } : { bookingId }),
    status: null,
    booking: null,
    effects: [],
    failure: null,
  };
  const snapshots = [];
  const record = (row) => {
    outcome.effects.push(row);
    logEffect(ctx, members, row);
  };

  for (const s of steps) {
    const effect = {
      phase: s.phase,
      adapter: s.adapter,
      op: s.op,
      policy: s.policy,
      ...(s.bookingId ? { bookingId: s.bookingId } : {}),
    };

    const condition = s.when(ctx, outcome);
    if (condition !== true) {
      record({
        ...effect,
        status: EFFECT_STATUS.SKIPPED,
        reason: skipReasonOfCondition(s, condition),
      });
      continue;
    }

    try {
      const result = await s.run(ctx, outcome);
      if (isSkipped(result)) {
        record({
          ...effect,
          status: EFFECT_STATUS.SKIPPED,
          reason: skipReasonOf(result),
        });
        continue;
      }
      record({
        ...effect,
        status: EFFECT_STATUS.OK,
        ...documentNumberOf(result),
      });
      if (isSnapshotStep(s) && result) {
        snapshots.push({ previous: result, undo: s.undo });
      }
    } catch (err) {
      if (s.policy === POLICY.RECORD) {
        record({ ...effect, status: EFFECT_STATUS.RECORDED, error: err });
        continue;
      }

      const failed = { ...effect, status: EFFECT_STATUS.FAILED, error: err };
      const refused = err instanceof ConflictError;
      if (refused) {
        outcome.effects.push(failed);
      } else {
        record(failed);
      }
      outcome.failure = {
        effect: failed,
        compensated: await restoreSnapshots(ctx, snapshots),
      };
      outcome.booking = await currentBooking(ctx);
      if (bookingIds) {
        outcome.bookings = await currentBookings(ctx);
        outcome.status = sharedStatus(outcome.bookings);
      } else {
        outcome.status = outcome.booking?.status ?? null;
      }

      logTransition(
        ctx,
        membersOf(ctx, outcome.bookings ?? [outcome.booking]),
        refused
          ? {
              result: TRANSITION_RESULT.FAILED,
              reason: FAILURE_REASON.INVALID_TRANSITION,
            }
          : {
              result: TRANSITION_RESULT.FAILED,
              reason: FAILURE_REASON.EFFECT_ABORTED,
              effect: `${s.adapter}.${s.op}`,
            },
      );
      if (refused) {
        throw err;
      }
      throw new LifecycleError(transition, failed, outcome, err);
    }
  }

  outcome.booking = ctx.booking ?? null;
  if (bookingIds) {
    outcome.bookings = ctx.bookings ?? [];
    outcome.status = sharedStatus(outcome.bookings);
  } else {
    outcome.status = ctx.booking?.status ?? null;
  }
  logTransition(ctx, membersOf(ctx, outcome.bookings ?? [outcome.booking]), {
    result: TRANSITION_RESULT.OK,
  });
  return outcome;
}

/**
 * The code a step's condition answered for a skip. A condition that
 * answers anything but `true` or a code is a declaration without a reason.
 */
function skipReasonOfCondition(s, answer) {
  if (typeof answer !== "string" || !answer) {
    throw new Error(
      `booking-lifecycle: the condition of ${s.adapter}.${s.op} names no reason for its skip`,
    );
  }
  return answer;
}

/** The number of an issued document, for its effect row. */
function documentNumberOf(result) {
  return result && typeof result === "object" && result.number
    ? { documentNumber: result.number }
    : {};
}

/**
 * Each member of the run with the state it came from and the state it is
 * in now, as `bookings` holds it; a member the store no longer answers
 * keeps its id and the state it came from.
 */
function membersOf(ctx, bookings) {
  const ids = ctx.bookingIds ?? [ctx.bookingId];
  return ids.map((id) => ({
    bookingId: id,
    stateFrom: stateFromOf(ctx, id),
    stateTo: bookings.find((booking) => booking?.id === id)?.status ?? null,
  }));
}

/** The state a member came from. */
function stateFromOf({ stateFrom }, bookingId) {
  return stateFrom instanceof Map ? stateFrom.get(bookingId) : stateFrom;
}

/** The state every member is in, or null where they differ. */
function sharedStatus(bookings) {
  const statuses = new Set(bookings.map((booking) => booking.status));
  return statuses.size === 1 ? [...statuses][0] : null;
}

async function restoreSnapshots({ store, tenantId, transition }, snapshots) {
  const compensated = [];
  for (const { previous, undo } of [...snapshots].reverse()) {
    try {
      if (undo) {
        if (!(await undo(previous))) continue;
      } else {
        await store.restore(previous);
      }
      compensated.push(previous.id);
    } catch (err) {
      logger.error(
        { err, tenantId, bookingId: previous.id, transition },
        "Booking could not be restored after the abort",
      );
    }
  }
  return compensated;
}

async function currentBooking({ store, tenantId, bookingId }) {
  if (!bookingId) {
    return null;
  }
  try {
    return await store.get(tenantId, bookingId);
  } catch {
    return null;
  }
}

async function currentBookings({ store, tenantId, bookingIds }) {
  try {
    return await store.getMany(tenantId, bookingIds);
  } catch {
    return [];
  }
}

module.exports = {
  PHASE,
  PHASES,
  POLICY,
  POLICY_TABLE,
  EFFECT_STATUS,
  SKIPPED,
  skip,
  isSkipped,
  skipReasonOf,
  all,
  noticeStep,
  noticesOf,
  recordedFailures,
  policyOf,
  step,
  runPipeline,
  LifecycleError,
};

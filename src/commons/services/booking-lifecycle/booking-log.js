/**
 * The life of a booking in the log (ECCdigital/tickets#1419, decision
 * #1424): the lines `booking.transition` and `booking.effect` the pipeline
 * writes from the outcome it builds, and the guard's refusals before it.
 *
 * Every line names one booking: an event of a group writes one line per
 * member, with `bookingId` and `groupId`, never a list. A line never names
 * the person the booking is for (`userHash`); a transition the
 * administration sets off names the staff member as `actorHash`. Free text
 * - the reason of a cancellation - never reaches a line.
 *
 * Beside the lifecycle, the interventions of the administration stand in
 * the life of a booking: `booking.delete`, `booking.refund_state` and
 * `document.issue` (`logIntervention`).
 */

const createComponentLogger = require("../../../middleware/logger");
const { personHash } = require("../../../middleware/log-hash");
const { TRIGGER } = require("./booking-state");

const logger = createComponentLogger("booking-lifecycle");

/** The result of a transition. */
const TRANSITION_RESULT = Object.freeze({
  OK: "ok",
  FAILED: "failed",
});

/** Why a transition failed. */
const FAILURE_REASON = Object.freeze({
  INVALID_TRANSITION: "invalid_transition",
  EFFECT_ABORTED: "effect_aborted",
  GROUP_STATE_MISMATCH: "group_state_mismatch",
});

/**
 * The staff member who set a transition off: only where the administration
 * did. `undefined` keeps the field out of the line.
 *
 * @param {{ trigger?: string, actorId?: string|null }} ctx
 * @returns {string|undefined}
 */
function actorHashOf({ trigger, actorId }) {
  return trigger === TRIGGER.ADMIN && actorId ? personHash(actorId) : undefined;
}

/** The fields every line of a run carries. */
function runFields(ctx) {
  return {
    tenantId: ctx.tenantId,
    groupId: ctx.groupBookingId ?? undefined,
    transition: ctx.transition,
    trigger: ctx.trigger,
    actorHash: actorHashOf(ctx),
  };
}

/**
 * One line `booking.transition` per member: on error only where the
 * members of a group stand in different states, someone has to look at the
 * group; a refusal of the transition table or an abort is on info, the
 * aborted effect has its own line on error.
 *
 * @param {Object} ctx The run: `tenantId`, `transition`, `trigger`,
 *   `actorId`, `groupBookingId`
 * @param {{ bookingId: string, stateFrom?: string|null, stateTo?: string|null }[]} members
 * @param {{ result: string, reason?: string, effect?: string }} result
 */
function logTransition(ctx, members, { result, reason, effect }) {
  const level =
    reason === FAILURE_REASON.GROUP_STATE_MISMATCH ? "error" : "info";
  for (const { bookingId, stateFrom, stateTo } of members) {
    logger[level](
      {
        logEvent: "booking.transition",
        ...runFields(ctx),
        bookingId,
        stateFrom: stateFrom ?? undefined,
        stateTo: stateTo ?? undefined,
        result,
        reason,
        effect,
      },
      `Booking transition ${ctx.transition}: ${result}`,
    );
  }
}

/**
 * One line `booking.effect` per member the effect is of: the member its row
 * names, else every member of the run. A failed or recorded effect is on
 * error - an effect did not happen and nobody retries it - with its `err`.
 *
 * @param {Object} ctx The run
 * @param {string[]} bookingIds The members of the run
 * @param {Object} row The effect row of the outcome
 */
function logEffect(ctx, bookingIds, row) {
  const failed = row.status === "failed" || row.status === "recorded";
  const effect = `${row.adapter}.${row.op}`;
  for (const bookingId of row.bookingId ? [row.bookingId] : bookingIds) {
    logger[failed ? "error" : "info"](
      {
        logEvent: "booking.effect",
        ...runFields(ctx),
        bookingId,
        effect,
        result: row.status,
        reason: row.reason,
        documentNumber: row.documentNumber,
        err: failed ? row.error : undefined,
      },
      `Booking effect ${effect}: ${row.status}`,
    );
  }
}

/**
 * One line of an intervention of the administration per booking, with the
 * staff member as `actorHash`: on info, `failed` on error with its `err`.
 *
 * @param {string} logEvent `booking.delete`, `booking.refund_state`,
 *   `booking.payment_state`, `document.issue`
 * @param {Object} fields
 * @param {string} fields.tenantId
 * @param {string[]} fields.bookingIds
 * @param {string|null} [fields.groupBookingId]
 * @param {string|null} [fields.actorId] The staff member
 * @param {string} fields.result `ok` or `failed`
 * @param {Error} [fields.err] Of a failed one
 * @param {Object} [fields.rest] The event's own fields (`refundState`,
 *   `paymentState`, `documentNumber`)
 */
function logIntervention(
  logEvent,
  { tenantId, bookingIds, groupBookingId, actorId, result, err, ...rest },
) {
  const failed = result === TRANSITION_RESULT.FAILED;
  for (const bookingId of bookingIds) {
    logger[failed ? "error" : "info"](
      {
        logEvent,
        tenantId,
        bookingId,
        groupId: groupBookingId ?? undefined,
        actorHash: actorId ? personHash(actorId) : undefined,
        ...rest,
        result,
        err,
      },
      `${logEvent}: ${result}`,
    );
  }
}

module.exports = {
  TRANSITION_RESULT,
  FAILURE_REASON,
  actorHashOf,
  logTransition,
  logEffect,
  logIntervention,
};

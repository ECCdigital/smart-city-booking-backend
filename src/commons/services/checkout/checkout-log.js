/**
 * The checkout events of the log standard (ECCdigital/tickets#1419, #1451),
 * written here for v1 and v2 alike:
 *
 * - `checkout.validate` only where a check refuses (`rejected`, info) or
 *   cannot be made (`failed`, error), never for a check that passes.
 * - `checkout.complete` once for every real checkout and every simulation:
 *   `ok` with `booking_id` for every booking it made (a group one line per
 *   member), `rejected` with `reason`, or `failed` with `err` on error.
 *
 * `reason` is the code the API gives the frontend (`checkout.*`). A refusal
 * is a reason the checkout knows; everything else - `checkout.unknown`, a
 * provider that cannot be asked, a store write that fails - is `failed`.
 * A line names the person only as `user_hash`, the staff member who books
 * for them as `actor_hash`.
 */

const createComponentLogger = require("../../../middleware/logger");
const { personHash } = require("../../../middleware/log-hash");
const { primaryEmailFromMail } = require("../../utilities/checkout-utils");
const checkoutPolicy = require("./checkout-policy");
const { CHECKOUT_REASONS } = require("./checkout-reasons");
const { CheckoutError } = require("../../../errors/CheckoutError");
const { checkoutReasonOf } = require("./normalize-check-error");

const logger = createComponentLogger("checkout");

const CHECKOUT_RESULT = Object.freeze({
  OK: "ok",
  REJECTED: "rejected",
  FAILED: "failed",
});

/** What a refusal of a check names besides its reason, kept off its params. */
const REFUSED_BOOKABLE = Symbol("refusedBookable");
const FAILURE = Symbol("failure");

/** The errors a line was written for already: one checkout, one line. */
const written = new WeakSet();

/**
 * Notes on a refusal which bookable it refused, where the refusal does not
 * name it itself (a check refuses one item of a cart). Off the enumerable
 * fields, so it never reaches the params of the answer.
 *
 * @template T
 * @param {T} err
 * @param {string} bookableId
 * @returns {T}
 */
function noteRefusedBookable(err, bookableId) {
  if (
    err &&
    typeof err === "object" &&
    Object.isExtensible(err) &&
    !(REFUSED_BOOKABLE in err)
  ) {
    Object.defineProperty(err, REFUSED_BOOKABLE, { value: bookableId });
  }
  return err;
}

/**
 * Marks the answer of a check that could not be made - the provider it
 * asks is not reachable - as a technical failure, with what made it fail.
 * The answer to the client stays the check's; the log says `failed`.
 *
 * @template T
 * @param {T} checkError
 * @param {Error} cause
 * @returns {T}
 */
function asTechnicalFailure(checkError, cause) {
  Object.defineProperty(checkError, FAILURE, { value: cause });
  return checkError;
}

/**
 * What a checkout that threw or refused comes to: `rejected` with the
 * reason the API answers, or `failed` with the error.
 *
 * @param {*} err What the checkout threw, or a reason code the API answers
 * @returns {{ result: string, reason?: string, err?: * }}
 */
function checkoutOutcomeOf(err) {
  if (typeof err === "string") {
    return { result: CHECKOUT_RESULT.REJECTED, reason: err };
  }
  if (err && typeof err === "object" && FAILURE in err) {
    return { result: CHECKOUT_RESULT.FAILED, err: err[FAILURE] };
  }
  const reason = checkoutReasonOf(err);
  return reason === CHECKOUT_REASONS.UNKNOWN
    ? { result: CHECKOUT_RESULT.FAILED, err }
    : { result: CHECKOUT_RESULT.REJECTED, reason };
}

/**
 * The error the request line of a refused or failed checkout names: a
 * refusal as a `CheckoutError` with its reason, so `err_code` is the code
 * the API answers, a failure as the error it failed with.
 *
 * @param {*} err What the checkout threw, or a reason code the API answers
 * @returns {*}
 */
function checkoutErrorOf(err) {
  const outcome = checkoutOutcomeOf(err);
  if (outcome.result !== CHECKOUT_RESULT.REJECTED) return outcome.err;
  return err instanceof CheckoutError
    ? err
    : new CheckoutError({ reason: outcome.reason });
}

/** The bookable a refusal names: its own, else the one noted on it. */
function refusedBookableOf(err) {
  return err?.[REFUSED_BOOKABLE] ?? err?.params?.bookableId;
}

/**
 * The person of a checkout as the log names them: the customer as
 * `userHash` - the account, else the address entered -, and under the
 * administration's manual booking the staff member as `actorHash`, the
 * customer being the address of the form.
 *
 * @param {{ user?: { id?: string }, mail?: string, policy?: string }} params
 * @returns {{ userHash?: string, actorHash?: string }}
 */
function checkoutPersonOf({ user, mail, policy }) {
  if (policy && checkoutPolicy.acceptsAdminOverrides(policy)) {
    return {
      userHash: personHash(primaryEmailFromMail(mail)),
      actorHash: personHash(user?.id),
    };
  }
  return { userHash: personHash(user?.id || primaryEmailFromMail(mail)) };
}

/**
 * The context of the lines of one checkout: what it names of the checkout
 * (`tenantId`, `checkoutId`, `bookableId`, `simulate` where it completes)
 * and the person as `checkoutPersonOf` names them.
 *
 * @param {{ tenantId: string, checkoutId?: string, bookableId?: string, simulate?: boolean, user?: { id?: string }, mail?: string, policy?: string }} params
 * @returns {{ tenantId: string, checkoutId?: string, bookableId?: string, simulate?: boolean, userHash?: string, actorHash?: string }}
 */
function checkoutContext({ user, mail, policy, ...checkout }) {
  return { ...checkout, ...checkoutPersonOf({ user, mail, policy }) };
}

function write(logEvent, fields, { result, reason, err }) {
  const level = result === CHECKOUT_RESULT.FAILED ? "error" : "info";
  logger[level](
    {
      logEvent,
      tenantId: fields.tenantId,
      checkoutId: fields.checkoutId,
      bookableId: fields.bookableId,
      bookingId: fields.bookingId,
      groupId: fields.groupId,
      attemptIndex: fields.attemptIndex,
      simulate: fields.simulate,
      userHash: fields.userHash,
      actorHash: fields.actorHash,
      result,
      reason,
      err: result === CHECKOUT_RESULT.FAILED ? err : undefined,
    },
    `${logEvent === "checkout.validate" ? "Checkout check" : "Checkout"}: ${result}`,
  );
}

/**
 * `checkout.validate` for a check of the checkout that did not pass, from
 * what it threw; a check that passes writes nothing.
 *
 * @param {{ tenantId: string, checkoutId?: string, bookableId?: string, attemptIndex?: number, userHash?: string }} context
 * @param {*} err What the check threw, or a reason code the API answers
 */
function logCheckoutValidate(context, err) {
  write(
    "checkout.validate",
    { ...context, bookableId: refusedBookableOf(err) ?? context.bookableId },
    checkoutOutcomeOf(err),
  );
}

/**
 * `checkout.complete` for a checkout that threw: `rejected` or `failed`.
 * Written once per error: a caller further up that hands in the same error
 * again writes nothing.
 *
 * @param {{ tenantId: string, checkoutId?: string, bookableId?: string, attemptIndex?: number, simulate: boolean, userHash?: string, actorHash?: string }} context
 * @param {*} err What the checkout threw, or a reason code the API answers
 */
function logCheckoutRefused(context, err) {
  if (err && typeof err === "object") {
    if (written.has(err)) return;
    written.add(err);
  }
  write(
    "checkout.complete",
    {
      ...context,
      bookableId: refusedBookableOf(err) ?? context.bookableId,
      attemptIndex: err?.attemptIndex ?? context.attemptIndex,
    },
    checkoutOutcomeOf(err),
  );
}

/**
 * `checkout.complete` `ok` for a checkout that went through: one line for
 * every booking it made, with the group where it made one. A simulation
 * makes no booking: its one line names none.
 *
 * @param {{ tenantId: string, checkoutId?: string, simulate: boolean, userHash?: string, actorHash?: string }} context
 * @param {Object[]} bookings The bookings made, each with `id` and `bookableItems`
 * @param {string} [groupId]
 */
function logCheckoutCompleted(context, bookings, groupId) {
  const leadBookableOf = (booking) => booking?.bookableItems?.[0]?.bookableId;
  if (context.simulate) {
    write(
      "checkout.complete",
      { ...context, bookableId: leadBookableOf(bookings[0]) },
      { result: CHECKOUT_RESULT.OK },
    );
    return;
  }
  for (const booking of bookings) {
    write(
      "checkout.complete",
      {
        ...context,
        bookableId: leadBookableOf(booking),
        bookingId: booking.id,
        groupId,
      },
      { result: CHECKOUT_RESULT.OK },
    );
  }
}

module.exports = {
  CHECKOUT_RESULT,
  asTechnicalFailure,
  checkoutContext,
  checkoutErrorOf,
  checkoutOutcomeOf,
  logCheckoutCompleted,
  logCheckoutRefused,
  logCheckoutValidate,
  noteRefusedBookable,
};

/**
 * The group booking lifecycle (spec part 1, section 7; part 2, section 9):
 * the transitions of a group booking, each declaring its effects as steps
 * of the same pipeline over the same adapters the single lifecycle
 * runs on. A group has no state of its own; its state is the state its
 * members share (glossary "Gruppenzustand"). A transition writes and
 * provisions member by member - every row of a member carries its
 * `bookingId` - and issues one document and sends one mail for the group.
 * It never calls the transitions of the single lifecycle.
 *
 * `createGroupBookingLifecycle(adapters)` builds an instance over any
 * adapters; the default instance below runs over the production adapters.
 *
 * A transition takes `(tenantId, groupBookingId, options)`, `trigger` being
 * mandatory. It answers an `Outcome` with `bookingIds` and `bookings` or
 * throws: `NotFoundError group_booking_not_found | booking_not_found` and
 * the guard's `ConflictError invalid_transition` - with the `bookingIds` of
 * the members that deviate from the state of most, where the members differ in
 * state - before any effect; `LifecycleError` when an effect with abort
 * policy failed, the members written before it restored (spec part 2, 4.2) -
 * by a cancellation and a cancellation request in their own changes alone.
 */

const { v4: uuidv4 } = require("uuid");
const createComponentLogger = require("../../../middleware/logger");
const {
  STATUS,
  TRANSITION,
  nextState,
  countingMembersOf,
  groupStateOf,
} = require("./booking-state");
const {
  PHASE,
  all,
  step,
  noticeStep,
  noticesOf,
  runPipeline,
} = require("./pipeline");
const {
  WORKFLOW_EVENT,
  REFUND_ORIGIN,
  SKIP_REASON,
  assertTrigger,
  guardedNextState,
  notByWorkflow,
  notSelfBooking,
  isPriced,
  hasTicketPosition,
  paymentRequestSteps,
  sendLinkAgain,
  stampLinkSentQuietly,
  provisionFailureNotice,
  WITHDRAWAL_REQUEST_TRANSITION,
  isPaidBooking,
  requestBankDetailsOf,
  withdrawnRefundOf,
  withdrawalRequestPayloadOf,
  cancellationRequestPayloadOf,
} = require("./booking-lifecycle");
const {
  REQUEST_CHANGED,
  openWithdrawalRequestOf,
  requiredReasonOf,
  seenWithdrawalRequestCondition,
  withoutWithdrawalRequest,
} = require("../booking/withdrawal-request");
const {
  confirmedCancellationRequestCondition,
  withoutCancellationRequest,
} = require("../booking/cancellation-request");
const { withdrawableOf } = require("../booking/booking-withdrawal");
const { isPrivateBooking } = require("../checkout/business-booking");
const {
  TRANSITION_RESULT,
  FAILURE_REASON,
  logTransition,
} = require("./booking-log");
const {
  CancellationRefundService,
  CANCELLATION_ORIGINS,
  refundBankDetails,
} = require("../payment/cancellation-refund-service");
const {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} = require("../../../errors/BaseError");
const {
  BookingHook,
  BOOKING_HOOK_TYPES,
} = require("../../entities/booking/bookingHook");
const { decryptBankDetails } = require("../../utilities/bank-details");
const { announceEach } = require("./booking-domain-events");

const logger = createComponentLogger("group-booking-lifecycle");

/**
 * The refund a member's open withdrawal request asks for, in a form two
 * requests compare by: the way and, for a transfer, the account. `null`
 * for an unpaid date, which gets nothing back. A paid date whose request
 * came before the payment asks for no way: that is an instruction of its
 * own, not one to borrow from another date.
 */
function refundInstructionOf(booking) {
  if (!isPaidBooking(booking)) return null;
  const payload = openWithdrawalRequestOf(booking)?.payload ?? {};
  const bank = payload.bankDetails
    ? decryptBankDetails(payload.bankDetails)
    : {};
  const plain = (value) =>
    String(value ?? "")
      .replace(/\s+/g, "")
      .toUpperCase();
  return JSON.stringify([
    payload.refundMethod ?? null,
    plain(bank.iban),
    plain(bank.bic),
    String(bank.accountHolder ?? "")
      .trim()
      .toLowerCase(),
  ]);
}

/**
 * The persist writes of a run, followed by `settle` once the last one is
 * through: from then on nothing takes them back. It is no effect of its
 * own: where it fails that is logged, the writes stand.
 *
 * @param {Object[]} writes The persist steps, one per member
 * @param {function(): Promise<void>} settle
 * @returns {Object[]} The steps
 */
function settledAfter(writes, settle) {
  const last = writes[writes.length - 1];
  return [
    ...writes.slice(0, -1),
    {
      ...last,
      run: async (ctx, outcome) => {
        const previous = await last.run(ctx, outcome);
        try {
          await settle();
        } catch (err) {
          logger.error(
            {
              err,
              tenantId: ctx.tenantId,
              groupId: ctx.groupBookingId,
              transition: ctx.transition,
            },
            "Bookings of a group written, not settled",
          );
        }
        return previous;
      },
    },
  ];
}

/** Whether the group as a whole has a price. */
function isPricedGroup(bookings) {
  return bookings.some((booking) => isPriced(booking));
}

/** The condition that the group as a whole has a price. */
function pricedGroup(bookings) {
  return () => isPricedGroup(bookings) || SKIP_REASON.FREE_BOOKING;
}

/** The condition that the group as a whole is free. */
function freeGroup(bookings) {
  return () => !isPricedGroup(bookings) || SKIP_REASON.PRICED_BOOKING;
}

/** The condition that the members came from `status`. */
function cameFrom(from, status) {
  return () => from === status || `state_${from}`;
}

/** The condition that a member is in `status` when the step runs. */
function memberIn(...statuses) {
  return (booking) =>
    statuses.includes(booking.status) || `state_${booking.status}`;
}

/**
 * The guard of the group (spec part 1, section 7): all members in the same
 * state, else `ConflictError invalid_transition` naming the members that
 * deviate from the state of most members (`groupStateOf`), logged for every
 * member with the state it is in (`group_state_mismatch`). A shared state
 * the transition does not allow is the same error over every member
 * (`nextStateOf`).
 */
function sharedStatusOf(run, bookings) {
  const { status, deviating } = groupStateOf(bookings);
  if (deviating.length > 0) {
    logTransition(
      run,
      bookings.map((booking) => ({
        bookingId: booking.id,
        stateFrom: booking.status,
      })),
      {
        result: TRANSITION_RESULT.FAILED,
        reason: FAILURE_REASON.GROUP_STATE_MISMATCH,
      },
    );
    throw new ConflictError("invalid_transition", {
      groupBookingId: run.groupBookingId,
      status,
      transition: run.transition,
      bookingIds: deviating,
    });
  }
  return status;
}

/**
 * The guard over the dates a caller named: as `sharedStatusOf`, and none of
 * them withdrawn since they were chosen. The group leaves such a date out;
 * a transition of named dates would write it.
 */
function sharedStatusOfNamed(run, bookings) {
  const counting = countingMembersOf(bookings);
  if (counting.length === bookings.length) return sharedStatusOf(run, bookings);
  const withdrawn = bookings.filter((booking) => !counting.includes(booking));
  logInvalidTransition(
    run,
    bookings.map((booking) => ({
      bookingId: booking.id,
      stateFrom: booking.status,
    })),
  );
  throw new ConflictError("invalid_transition", {
    groupBookingId: run.groupBookingId,
    status: withdrawn[0].status,
    transition: run.transition,
    bookingIds: withdrawn.map((booking) => booking.id),
  });
}

/** Logs the refusal of the transition table for every member named. */
function logInvalidTransition(run, members) {
  logTransition(run, members, {
    result: TRANSITION_RESULT.FAILED,
    reason: FAILURE_REASON.INVALID_TRANSITION,
  });
}

/**
 * The state a member lands on, or the guard's error in the group's form:
 * the transition table refuses the shared state for every member alike.
 */
function nextStateOf(run, group, from, booking) {
  try {
    return nextState(from, run.transition, booking);
  } catch (err) {
    if (err instanceof ConflictError) {
      logInvalidTransition(
        run,
        group.bookingIds.map((bookingId) => ({ bookingId, stateFrom: from })),
      );
      throw new ConflictError("invalid_transition", {
        groupBookingId: group.id,
        status: from,
        transition: run.transition,
        bookingIds: group.bookingIds,
      });
    }
    throw err;
  }
}

/**
 * @param {Object} adapters The seam (spec part 2, section 10)
 * @param {Object} adapters.store
 * @param {Object} adapters.access
 * @param {Object} adapters.documents
 * @param {Object} adapters.payment
 * @param {Object} adapters.mail
 * @param {Object} adapters.workflow
 * @param {Object} [adapters.domainEvents] Without it nothing is announced
 * @param {function(): number} [adapters.clock]
 */
function createGroupBookingLifecycle(adapters) {
  const {
    store,
    access,
    documents,
    payment,
    mail,
    workflow,
    domainEvents,
    clock = Date.now,
  } = adapters;

  /**
   * The group and its members in the group's order, the members in one
   * shared state. A withdrawn member does not count (`countingMembersOf`):
   * the group is narrowed to the others, which the transition works on.
   */
  async function load(run) {
    const loaded = await loadMembers(run.tenantId, run.groupBookingId);
    const bookings = countingMembersOf(loaded.bookings);
    const from = sharedStatusOf(run, bookings);
    return { group: narrowed(loaded.group, bookings), bookings, from };
  }

  /**
   * The group and its members in the group's order, in whatever state; with
   * `bookingIds` narrowed to the members they name, the others not read.
   */
  async function loadMembers(tenantId, groupBookingId, bookingIds = null) {
    const loaded = await store.getGroup(tenantId, groupBookingId);
    if (!loaded) {
      throw new NotFoundError("group_booking_not_found", { groupBookingId });
    }
    const group = bookingIds
      ? {
          ...loaded,
          bookingIds: loaded.bookingIds.filter((id) => bookingIds.includes(id)),
        }
      : loaded;
    const found = await store.getMany(tenantId, group.bookingIds);
    const byId = new Map(found.map((booking) => [booking.id, booking]));
    const missing = group.bookingIds.filter((id) => !byId.has(id));
    if (missing.length > 0 || group.bookingIds.length === 0) {
      throw new NotFoundError("booking_not_found", {
        groupBookingId,
        bookingIds: missing,
      });
    }
    const bookings = group.bookingIds.map((id) => byId.get(id));
    return { group, bookings };
  }

  async function loadTenant(tenantId) {
    const tenant = await store.getTenant(tenantId);
    if (!tenant) {
      throw new NotFoundError("tenant_not_found", { tenantId });
    }
    return tenant;
  }

  /**
   * The persist write of every member, from the state it is in; `options`
   * as those of `store.save`, `undoOf(booking)` what takes the write back
   * where an abort must not restore the member as a whole.
   */
  function saveEach(bookings, from, transition, options = {}, undoOf = null) {
    return bookings.map((booking) =>
      step(
        PHASE.PERSIST,
        "store",
        "save",
        () =>
          store.save(booking, {
            expectStatus: from,
            transition,
            ...options,
          }),
        { bookingId: booking.id, ...(undoOf && { undo: undoOf(booking) }) },
      ),
    );
  }

  /**
   * The persist write of every member a cancellation ends. Until the last
   * one is written an abort may still take the others back, which their
   * refund audit says (`pendingRun`), so a confirmation does not name them
   * as cancelled yet; and it takes back this cancellation alone, not what
   * came in at a member since.
   */
  function saveCancelled(tenantId, bookings, from, transition, options) {
    const run = uuidv4();
    const writes = saveEach(
      bookings,
      from,
      transition,
      { ...options, writeHooks: true, pendingRun: run },
      (booking) => (previous) =>
        store.restore(previous, { cancellation: { booking, run } }),
    );
    const ids = bookings.map((booking) => booking.id);
    return settledAfter(writes, () =>
      store.settleCancellation(tenantId, ids, run),
    );
  }

  /**
   * The persist write of a cancellation request at every member, beside an
   * older one until the last one is written; then it takes the older one's
   * place everywhere. So an abort takes out this request alone, and what was
   * there before was never gone - whatever becomes of another request
   * written at the same time.
   */
  function saveRequested(tenantId, bookings, transition, hook) {
    const ids = bookings.map((booking) => booking.id);
    return settledAfter(
      saveHooksEach(bookings, transition, () => ({ add: hook })),
      () => store.settleCancellationRequest(tenantId, ids, hook),
    );
  }

  /**
   * The write of the one hook of every member whose state stays, each
   * expected in its own state: `hookOf(booking)` names the hook added where
   * there is none of its type (`push`) or in any case (`add`) or removed
   * (`pull`) and the conflict where it does not fit
   * (`BookingManager.storeBookingIfStatus`). An abort takes a hook added in
   * any case back alone, not what came in at the member since.
   */
  function saveHooksEach(bookings, transition, hookOf) {
    return bookings.map((booking) => {
      const hook = hookOf(booking);
      return step(
        PHASE.PERSIST,
        "store",
        "save",
        () =>
          store.save(booking, {
            expectStatus: booking.status,
            transition,
            hook,
          }),
        {
          bookingId: booking.id,
          ...(hook.add && {
            undo: (previous) => store.takeBackHook(previous, hook.add),
          }),
        },
      );
    });
  }

  /**
   * One access operation per member, under a condition read per member:
   * `true`, or the code why the member's step is skipped.
   */
  function accessEach(bookings, op, when = () => true) {
    return bookings.map((booking) =>
      step(
        PHASE.PROVISION,
        "access",
        op,
        () => access[op](booking.tenantId, booking.id),
        { bookingId: booking.id, when: () => when(booking) },
      ),
    );
  }

  /** The organizers' notice of every member with a ticket position. */
  function organizerEach(bookings) {
    return bookings.map((booking) =>
      noticeStep(
        mail,
        "NEW_BOOKING",
        {
          tenantId: booking.tenantId,
          bookingIds: [booking.id],
          groupBookingId: null,
        },
        {
          bookingId: booking.id,
          when: () => hasTicketPosition(booking) || SKIP_REASON.NO_TICKET,
        },
      ),
    );
  }

  /** The aggregated notice of the group over the mail adapter. */
  function noticeOf(tenantId, group, members = null) {
    return noticesOf(mail, {
      tenantId,
      // A notice that concerns some of the dates only names those.
      bookingIds: members
        ? members.map((booking) => booking.id)
        : group.bookingIds,
      groupBookingId: group.id,
    });
  }

  /** The workflow event of every member, unless a workflow action set it off. */
  function emitEach(bookings, event, trigger) {
    return bookings.map((booking) =>
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(booking.tenantId, booking.id, event),
        { bookingId: booking.id, when: notByWorkflow(trigger) },
      ),
    );
  }

  /**
   * The context of a run over the members: the transition with its
   * trigger and actor, the group, the members and the state they came from.
   */
  function ctxOf(run, group, bookings, stateFrom) {
    return {
      ...run,
      bookingIds: group.bookingIds,
      bookings,
      store,
      stateFrom,
    };
  }

  /** What every line of a transition of the group names. */
  function runOf(transition, tenantId, groupBookingId, trigger, actorId) {
    return { transition, tenantId, groupBookingId, trigger, actorId };
  }

  /**
   * The group narrowed to the members a run works on: a withdrawal names
   * some dates of the series only.
   */
  function narrowed(group, members) {
    return { ...group, bookingIds: members.map((booking) => booking.id) };
  }

  /** The state each member is in, for a run that keeps it. */
  function statesOf(members) {
    return new Map(members.map((booking) => [booking.id, booking.status]));
  }

  /**
   * The admission of a group (spec part 1, 5.2 and 7; part 2, sections 8
   * and 9; glossary "Aufnahme"): the checkout stored the members in the
   * state it chose, the lifecycle runs the effects of that state - per
   * member the hold (in every state: the hold checks the capacity and
   * aborts) and, at `confirmed`, the grant, one aggregated receipt for a
   * group confirmed and paid at
   * once, the workflow event `onCreate` per member, then one mail for the
   * group - the receipt of a request, the payment request of a group
   * awaiting payment (for every trigger but `customer`, whose checkout
   * asks for the payment itself), the confirmation with the receipt of a
   * paid one, the free booking confirmation of a free one - and the
   * tenant's, the supervisors' and the organizer's notice. Nothing is
   * written; a hold that fails aborts with nothing to restore, the checkout
   * deletes the members and the group.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function admit(
    tenantId,
    groupBookingId,
    { trigger, actorId = null } = {},
  ) {
    const transition = TRANSITION.ADMIT;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const { group, bookings, from } = await load(run);
    for (const booking of bookings) {
      nextStateOf(run, group, from, booking);
    }
    const requested = cameFrom(from, STATUS.REQUESTED);
    const paymentDue = cameFrom(from, STATUS.PAYMENT_DUE);
    const confirmed = cameFrom(from, STATUS.CONFIRMED);
    const priced = pricedGroup(bookings);
    const files = [];

    const notice = noticeOf(tenantId, group);

    return runPipeline(ctxOf(run, group, bookings, from), [
      ...accessEach(bookings, "hold"),
      ...accessEach(bookings, "provision", confirmed),
      step(
        PHASE.DOCUMENT,
        "documents",
        "issue",
        async () => {
          const issued = await documents.issue({
            tenantId,
            bookingIds: group.bookingIds,
            type: "receipt",
            groupBookingId: group.id,
            bookings,
          });
          files.push(issued.file);
          return issued;
        },
        { when: all(confirmed, priced) },
      ),
      ...announceEach(domainEvents, transition, bookings, {
        groupBookingId: group.id,
      }),
      ...emitEach(bookings, WORKFLOW_EVENT.CREATE, trigger),
      notice("BOOKING_REQUEST_CONFIRMATION", {}, { when: requested }),
      ...paymentRequestSteps(
        payment,
        notice,
        {
          tenantId,
          bookingIds: group.bookingIds,
          paymentProvider: bookings[0].paymentProvider,
          groupBookingId: group.id,
        },
        all(paymentDue, notSelfBooking(trigger)),
        () => store.stampPaymentLinkSent(tenantId, group.bookingIds, clock()),
      ),
      notice(
        "BOOKING_CONFIRMATION",
        { attachments: files },
        { when: all(confirmed, priced) },
      ),
      notice(
        "FREE_BOOKING_CONFIRMATION",
        {},
        { when: all(confirmed, freeGroup(bookings)) },
      ),
      notice("INCOMING_BOOKING"),
      notice("SUPERVISOR_BOOKING_NOTIFICATION"),
      ...organizerEach(bookings),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * The confirmation of a group (spec part 2, sections 8 and 9): every
   * member `requested → payment_due | confirmed` by its own price, written
   * one by one; the confirmed ones granted; the workflow told per member;
   * then one free booking confirmation where every member is confirmed,
   * else one payment request for the group, in the form the payment
   * provider answers.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function confirm(
    tenantId,
    groupBookingId,
    { trigger, actorId = null } = {},
  ) {
    const transition = TRANSITION.CONFIRM;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const { group, bookings, from } = await load(run);
    for (const booking of bookings) {
      booking.status = nextStateOf(run, group, from, booking);
    }
    const confirmed = memberIn(STATUS.CONFIRMED);
    // Where one member awaits payment, the group does.
    const allConfirmed = () =>
      bookings.every((booking) => confirmed(booking) === true) ||
      `state_${STATUS.PAYMENT_DUE}`;
    const paymentDue = () =>
      bookings.some((booking) => booking.status === STATUS.PAYMENT_DUE) ||
      `state_${STATUS.CONFIRMED}`;

    const notice = noticeOf(tenantId, group);

    return runPipeline(ctxOf(run, group, bookings, from), [
      ...saveEach(bookings, from, transition),
      ...accessEach(bookings, "provision", confirmed),
      ...announceEach(domainEvents, transition, bookings, {
        groupBookingId: group.id,
      }),
      ...emitEach(bookings, WORKFLOW_EVENT.COMMIT, trigger),
      notice("FREE_BOOKING_CONFIRMATION", {}, { when: allConfirmed }),
      ...paymentRequestSteps(
        payment,
        notice,
        {
          tenantId,
          bookingIds: group.bookingIds,
          paymentProvider: bookings[0].paymentProvider,
          groupBookingId: group.id,
        },
        paymentDue,
        () => store.stampPaymentLinkSent(tenantId, group.bookingIds, clock()),
      ),
      ...organizerEach(bookings),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * The payment of a group (spec part 2, sections 8 and 9): every member
   * `payment_due → confirmed`, written one by one and granted; one
   * aggregated receipt attached to every member; the workflow told per
   * member (`onPay`, which the aggregated payment never fired before);
   * one confirmation with the receipt.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string, paymentMethod?: string, timePaid?: number }} options
   * @returns {Promise<Object>} The outcome
   */
  async function pay(
    tenantId,
    groupBookingId,
    { trigger, actorId = null, paymentMethod, timePaid } = {},
  ) {
    const transition = TRANSITION.PAY;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const { group, bookings, from } = await load(run);
    const paidAt =
      typeof timePaid === "number" && timePaid > 0 ? timePaid : clock();
    for (const booking of bookings) {
      booking.status = nextStateOf(run, group, from, booking);
      booking.timePaid = paidAt;
      if (paymentMethod) {
        booking.paymentMethod = paymentMethod;
      }
    }
    const files = [];

    const notice = noticeOf(tenantId, group);

    return runPipeline(ctxOf(run, group, bookings, from), [
      ...saveEach(bookings, from, transition),
      ...accessEach(bookings, "provision"),
      step(
        PHASE.DOCUMENT,
        "documents",
        "issue",
        async () => {
          const issued = await documents.issue({
            tenantId,
            bookingIds: group.bookingIds,
            type: "receipt",
            groupBookingId: group.id,
            bookings,
          });
          files.push(issued.file);
          return issued;
        },
        { when: pricedGroup(bookings) },
      ),
      ...emitEach(bookings, WORKFLOW_EVENT.PAY, trigger),
      notice("BOOKING_CONFIRMATION", { attachments: files }),
      ...organizerEach(bookings),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * What every cancellation of members in one shared state does: each
   * written with its own refund audit and without its open requests, then
   * revoked, one document for them all, the workflow told per member, one
   * mail. `rejection` says whether it turns down requests; `expectHook` is
   * the request each member has to carry at the write.
   */
  function cancelMembers(
    run,
    { group, bookings, from, tenant },
    {
      reason,
      bankDetails,
      refundPercentage,
      cancelledByUserId = null,
      cancelledAt,
      withDocument = true,
      rejection = false,
      expectHook = null,
    },
  ) {
    const { transition, tenantId, trigger } = run;
    const at = cancelledAt ?? clock();
    const refunds = bookings.map((booking) => {
      booking.status = nextStateOf(run, group, from, booking);
      booking.rejectionReason = reason;
      // A cancellation ends every open request, its bank details too.
      booking.hooks = withoutCancellationRequest(
        withoutWithdrawalRequest(booking.hooks),
      );
      const refund = CancellationRefundService.calculate({
        tenant,
        booking,
        cancelledAt: at,
        origin: REFUND_ORIGIN[trigger],
        refundPercentage,
        cancelledByUserId,
        rejection,
      });
      booking.cancellationRefund = CancellationRefundService.toBookingAudit(
        refund,
        { status: booking.status, cancelledFrom: from },
      );
      return { bookingId: booking.id, ...refund };
    });
    const files = [];

    const notice = noticeOf(tenantId, group);
    const isRejection = () => rejection || SKIP_REASON.CANCELLATION;
    const isCancellation = () => !rejection || SKIP_REASON.REJECTION;
    const wanted = () => withDocument || SKIP_REASON.WITHOUT_DOCUMENT;
    // A series of requests has no receipt to cancel, whoever ends it.
    const pastRequest = () => from !== STATUS.REQUESTED || `state_${from}`;

    return runPipeline(ctxOf(run, group, bookings, from), [
      ...saveCancelled(tenantId, bookings, from, transition, {
        ...(expectHook && { expectHook }),
      }),
      ...accessEach(bookings, "revoke"),
      step(
        PHASE.DOCUMENT,
        "documents",
        "issue",
        async () => {
          const issued = await documents.issue({
            tenantId,
            bookingIds: group.bookingIds,
            type: "cancellation",
            groupBookingId: group.id,
            bookings,
            options: {
              alreadyPaid: from === STATUS.CONFIRMED,
              bankDetails: refundBankDetails(bankDetails, from) || undefined,
              cancellationReason: reason,
              refundCalculations: refunds,
            },
          });
          files.push(issued.file);
          return issued;
        },
        {
          when: all(wanted, isCancellation, pastRequest, pricedGroup(bookings)),
        },
      ),
      ...announceEach(domainEvents, transition, bookings, {
        groupBookingId: group.id,
      }),
      ...emitEach(bookings, WORKFLOW_EVENT.REJECT, trigger),
      notice(
        "BOOKING_REJECTION",
        { attachments: files, reason },
        { when: isRejection },
      ),
      notice(
        "BOOKING_CANCEL",
        { attachments: files, reason },
        { when: isCancellation },
      ),
    ]);
  }

  /**
   * The cancellation of a group (spec part 2, sections 8 and 9): every
   * member `requested → rejected`, `payment_due | confirmed → cancelled`,
   * each with the reason and its own refund audit with the state cancelled
   * from and, where a refund is due, the open refund state (glossary
   * "Erstattungsstand"), written one by one and revoked; one aggregated cancellation
   * document for a priced group unless the caller leaves it out; the
   * workflow told per member; one rejection mail for a group of requests,
   * one cancel mail otherwise, with the document. A group of requests is
   * rejected free of charge: every member refunds in full, and no
   * cancellation document is issued.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string, reason?: string, bankDetails?: Object|null, refundPercentage?: number, cancelledByUserId?: string|null, cancelledAt?: number, withDocument?: boolean }} options
   * @returns {Promise<Object>} The outcome
   */
  async function cancel(
    tenantId,
    groupBookingId,
    {
      trigger,
      actorId = null,
      reason = "",
      bankDetails = null,
      refundPercentage,
      cancelledByUserId = null,
      cancelledAt,
      withDocument = true,
    } = {},
  ) {
    const transition = TRANSITION.CANCEL;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const [{ group, bookings, from }, tenant] = await Promise.all([
      load(run),
      loadTenant(tenantId),
    ]);
    return cancelMembers(
      run,
      { group, bookings, from, tenant },
      {
        reason,
        bankDetails,
        refundPercentage,
        cancelledByUserId,
        cancelledAt,
        withDocument,
        rejection: from === STATUS.REQUESTED,
      },
    );
  }

  /**
   * The cancellation of some dates of a series by their booker, who
   * confirmed the cancellation request `hookId` they share (glossary
   * "Stornoanfrage"): those `bookingIds` names, the other dates untouched -
   * which ones can still be cancelled decides
   * `cancellation-confirmation-service.js`. As `cancel`, with one document
   * and one mail over those dates alone, but a date still requested is
   * cancelled, not rejected: refunded by the tiers and mailed as a
   * cancellation, without a document. They must share one state; dates in
   * several are cancelled state by state, each call standing for itself.
   * Each is written only while it carries that very request
   * (`ConflictError cancellation_request_changed`); where one write fails,
   * every date of the call has back what it had, the request too, unless
   * something else ended this cancellation there meanwhile. A date
   * that left the series since is not in the outcome's `bookingIds`.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string, hookId: string, bookingIds: string[], reason?: string, bankDetails?: Object|null }} options
   * @returns {Promise<Object>} The outcome
   */
  async function cancelRequested(
    tenantId,
    groupBookingId,
    {
      trigger,
      actorId = null,
      hookId,
      bookingIds,
      reason = "",
      bankDetails = null,
    } = {},
  ) {
    const transition = TRANSITION.CANCEL;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const [{ group, bookings }, tenant] = await Promise.all([
      loadMembers(tenantId, groupBookingId, bookingIds),
      loadTenant(tenantId),
    ]);
    const from = sharedStatusOfNamed(run, bookings);
    return cancelMembers(
      run,
      { group, bookings, from, tenant },
      {
        reason,
        bankDetails,
        expectHook: confirmedCancellationRequestCondition(hookId),
      },
    );
  }

  /**
   * The reinstatement of a group (glossary "Wiederherstellung"): the
   * members that are rejected or cancelled - all of them, or those of
   * `bookingIds` - each back to its own state as the single `reinstate`
   * does it: `rejected → requested`, `cancelled → ` the state it was
   * cancelled from, the reason cleared, the refund audit and an open
   * cancellation request dropped. The other members stay as they are; the
   * group needs no shared state. Written one by one, then granted at
   * `confirmed`, held otherwise. A write or a hold that fails aborts, the
   * members written before it restored: the group stands as before. The
   * documents stay, no workflow event, no mail.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string, bookingIds?: string[] }} options
   * @returns {Promise<Object>} The outcome, `bookingIds` and `bookings`
   *   the members reinstated
   * @throws {ConflictError} `invalid_transition` where no member named is
   *   rejected or cancelled
   */
  async function reinstate(
    tenantId,
    groupBookingId,
    { trigger, actorId = null, bookingIds } = {},
  ) {
    const transition = TRANSITION.REINSTATE;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const { group, bookings } = await loadMembers(tenantId, groupBookingId);
    const named = (booking) => !bookingIds || bookingIds.includes(booking.id);
    const members = bookings.filter(
      (booking) =>
        named(booking) &&
        [STATUS.REJECTED, STATUS.CANCELLED].includes(booking.status),
    );
    if (members.length === 0) {
      logInvalidTransition(
        run,
        bookings.filter(named).map((booking) => ({
          bookingId: booking.id,
          stateFrom: booking.status,
        })),
      );
      throw new ConflictError("invalid_transition", {
        groupBookingId,
        transition,
        bookingIds: bookingIds ?? group.bookingIds,
      });
    }

    const from = new Map();
    for (const booking of members) {
      from.set(booking.id, booking.status);
      booking.status = guardedNextState(run, booking);
      booking.rejectionReason = "";
      delete booking.cancellationRefund;
      // An open cancellation request from before the cancellation goes: its
      // old link must not cancel the reinstated booking again.
      booking.hooks = withoutCancellationRequest(booking.hooks);
    }
    const confirmed = memberIn(STATUS.CONFIRMED);
    const unpaid = memberIn(STATUS.REQUESTED, STATUS.PAYMENT_DUE);

    // A reinstatement tells the booker nothing; the failed grant is the
    // one notice it can send.
    const notice = noticeOf(tenantId, group);
    const reinstated = { ...group, bookingIds: members.map((b) => b.id) };

    return runPipeline(ctxOf(run, reinstated, members, from), [
      ...members.map((booking) =>
        step(
          PHASE.PERSIST,
          "store",
          "save",
          () =>
            store.save(booking, {
              expectStatus: from.get(booking.id),
              transition,
              unset: ["cancellationRefund"],
              writeHooks: true,
            }),
          { bookingId: booking.id },
        ),
      ),
      ...accessEach(members, "hold", unpaid),
      ...accessEach(members, "provision", confirmed),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * The cancellation request of several dates of a series at once, those
   * `bookingIds` names: which ones their booker can still cancel decides
   * `cancellation-request-service.js`. Each keeps its state and gets the
   * very same hook `REJECT` in place of every older one - one id, one
   * reason, one set of encrypted bank details -, so one link confirms them
   * all and a later request for one date replaces it there alone. They must
   * share one state, and each is written only while it is in it
   * (`ConflictError invalid_transition`); one withdrawn or deleted since
   * they were chosen refuses them all the same. Where one write fails, the
   * request goes from every date again: each keeps the older one it had, and
   * what else came in meanwhile - a payment, a newer request - stays. The
   * customer gets one mail to confirm, naming those dates and the sum of
   * their refund.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string, bookingIds: string[], reason?: string, bankDetails?: Object|null }} options
   * @returns {Promise<Object>} The outcome
   */
  async function requestCancel(
    tenantId,
    groupBookingId,
    {
      trigger,
      actorId = null,
      bookingIds,
      reason = "",
      bankDetails = null,
    } = {},
  ) {
    const transition = TRANSITION.REQUEST_CANCEL;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const [{ group, bookings }, tenant] = await Promise.all([
      loadMembers(tenantId, groupBookingId, bookingIds),
      loadTenant(tenantId),
    ]);
    const gone = bookingIds.filter((id) => !group.bookingIds.includes(id));
    if (gone.length > 0) {
      throw new ConflictError("invalid_transition", {
        groupBookingId,
        transition,
        bookingIds: gone,
      });
    }
    const from = sharedStatusOfNamed(run, bookings);
    for (const booking of bookings) {
      nextStateOf(run, group, from, booking);
    }

    const hook = BookingHook.create({
      type: BOOKING_HOOK_TYPES.REJECT,
      payload: {
        ...cancellationRequestPayloadOf({ reason, bankDetails }, from),
        // Which dates the request was for, also once one no longer has it.
        series: { groupBookingId, bookingIds: group.bookingIds },
      },
    });
    // As the booker's cancellation would refund each of them now.
    const cancelledAt = clock();
    const refundPreview = CancellationRefundService.sumOf(
      bookings.map((booking) =>
        CancellationRefundService.calculate({
          tenant,
          booking,
          cancelledAt,
          origin: CANCELLATION_ORIGINS.USER,
        }),
      ),
    );

    const notice = noticeOf(tenantId, group);

    return runPipeline(ctxOf(run, group, bookings, from), [
      ...saveRequested(tenantId, bookings, transition, hook),
      notice("VERIFY_BOOKING_REJECTION", {
        hookId: hook.id,
        reason,
        refundPreview,
        alreadyPaid: from === STATUS.CONFIRMED,
      }),
    ]);
  }

  /**
   * The withdrawal request of a series at once: every date the withdrawal
   * is still offered for and that has no request open yet - a single date
   * goes through the booking's own `requestWithdrawal`. Each of them keeps
   * its state and gets the hook `WITHDRAWAL_REQUEST` with the same refund
   * and bank details; the customer gets one confirmation of receipt, the
   * tenant one notice with the link to the group, both naming those dates.
   * None left: `ConflictError withdrawal_request_open` where a request is
   * open, `ForbiddenError withdrawal_not_offered` otherwise. The fields are
   * asked for where one of the dates is paid.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string, refundMethod?: string, bankDetails?: Object, consent?: boolean, message?: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function requestWithdrawal(
    tenantId,
    groupBookingId,
    {
      trigger,
      actorId = null,
      refundMethod,
      bankDetails,
      consent,
      message,
    } = {},
  ) {
    const transition = WITHDRAWAL_REQUEST_TRANSITION.REQUEST;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const [{ group, bookings }, tenant] = await Promise.all([
      loadMembers(tenantId, groupBookingId),
      loadTenant(tenantId),
    ]);
    const members = withdrawableOf(tenant, bookings, clock());
    if (members.length === 0) {
      if (bookings.some((booking) => openWithdrawalRequestOf(booking))) {
        throw new ConflictError("withdrawal_request_open", { groupBookingId });
      }
      throw new ForbiddenError("withdrawal_not_offered", { groupBookingId });
    }
    const { payload, mail: request } = withdrawalRequestPayloadOf(
      { refundMethod, bankDetails, consent, message },
      { paid: members.some((booking) => isPaidBooking(booking)) },
    );
    const hooks = new Map(
      members.map((booking) => [
        booking.id,
        booking.addHook(BOOKING_HOOK_TYPES.WITHDRAWAL_REQUEST, { ...payload }),
      ]),
    );

    const notice = noticeOf(tenantId, group, members);
    const ctx = ctxOf(
      run,
      narrowed(group, members),
      members,
      statesOf(members),
    );

    return runPipeline(ctx, [
      ...saveHooksEach(members, transition, (booking) => ({
        push: hooks.get(booking.id),
        conflict: "withdrawal_request_open",
      })),
      notice("WITHDRAWAL_REQUEST_RECEIVED", request),
      notice("WITHDRAWAL_REQUEST_NOTICE", { ...request, groupId: group.id }),
    ]);
  }

  /**
   * The acceptance of a series' withdrawal requests at once (glossary
   * "Widerruf"): every date with a request open, as the single
   * `acceptWithdrawal` does it - withdrawn with a full refund, access
   * revoked, the request's bank details on the receipt - the other dates
   * untouched. One withdrawal receipt for them all, aggregated over the
   * group where there are several, and one mail. They must share one
   * state, so that the receipt reads one way (`ConflictError
   * invalid_transition`; accept them one by one then), and ask for the
   * same refund - way and account - so that it goes where each asked
   * (`ConflictError withdrawal_requests_differ`; accept them one by one
   * then); none open: `NotFoundError withdrawal_request_not_found`. The
   * staff name the requests they saw (`withdrawalRequestIds`, else
   * `BadRequestError withdrawal_request_ids_required`); where the requests
   * open are other ones, `ConflictError withdrawal_request_changed`, and
   * each date is written only while it still carries its request.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string, withdrawalRequestIds: string[], cancelledByUserId?: string|null }} options
   * @returns {Promise<Object>} The outcome
   */
  async function acceptWithdrawal(
    tenantId,
    groupBookingId,
    {
      trigger,
      actorId = null,
      withdrawalRequestIds,
      cancelledByUserId = null,
    } = {},
  ) {
    const transition = TRANSITION.ACCEPT_WITHDRAWAL;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);

    const [{ group, bookings }, tenant] = await Promise.all([
      loadMembers(tenantId, groupBookingId),
      loadTenant(tenantId),
    ]);
    if (!Array.isArray(withdrawalRequestIds)) {
      throw new BadRequestError("withdrawal_request_ids_required", {
        groupBookingId,
      });
    }
    const members = bookings.filter((booking) =>
      openWithdrawalRequestOf(booking),
    );
    // The requests open now are the ones the staff saw, no more, no less.
    const requests = new Map(
      members.map((booking) => [
        booking.id,
        openWithdrawalRequestOf(booking).id,
      ]),
    );
    const seen = new Set(withdrawalRequestIds);
    if (
      seen.size !== requests.size ||
      [...requests.values()].some((id) => !seen.has(id))
    ) {
      throw new ConflictError(REQUEST_CHANGED, { groupBookingId });
    }
    if (members.length === 0) {
      throw new NotFoundError("withdrawal_request_not_found", {
        groupBookingId,
      });
    }
    const business = members.find((booking) => !isPrivateBooking(booking));
    if (business) {
      throw new ForbiddenError("booking_withdrawal_not_private", {
        bookingId: business.id,
      });
    }
    const instructions = new Set(
      members.map((booking) => refundInstructionOf(booking)).filter(Boolean),
    );
    if (instructions.size > 1) {
      throw new ConflictError("withdrawal_requests_differ", {
        groupBookingId,
        bookingIds: members.map((booking) => booking.id),
      });
    }
    const from = sharedStatusOf(run, members);
    const withdrawn = narrowed(group, members);
    // The first request with bank details hands them on to the receipt.
    const bankDetails = requestBankDetailsOf(members);
    const cancelledAt = clock();
    for (const booking of members) {
      booking.status = nextStateOf(run, withdrawn, from, booking);
    }
    const refunds = members.map((booking) => ({
      bookingId: booking.id,
      ...withdrawnRefundOf(booking, {
        tenant,
        from,
        cancelledAt,
        trigger,
        cancelledByUserId,
      }),
    }));
    const aggregated = members.length > 1;
    const files = [];

    const notice = noticeOf(tenantId, group, members);

    return runPipeline(ctxOf(run, withdrawn, members, from), [
      ...members.map((booking) =>
        step(
          PHASE.PERSIST,
          "store",
          "save",
          () =>
            store.save(booking, {
              expectStatus: from,
              transition,
              writeHooks: true,
              expectHook: seenWithdrawalRequestCondition(
                requests.get(booking.id),
              ),
            }),
          { bookingId: booking.id },
        ),
      ),
      ...accessEach(members, "revoke"),
      step(
        PHASE.DOCUMENT,
        "documents",
        "issue",
        async () => {
          const issued = await documents.issue({
            tenantId,
            bookingIds: members.map((booking) => booking.id),
            type: "withdrawal",
            ...(aggregated ? { groupBookingId: group.id } : {}),
            bookings: members,
            options: {
              alreadyPaid: from === STATUS.CONFIRMED,
              bankDetails: refundBankDetails(bankDetails, from) || undefined,
              ...(aggregated
                ? { refundCalculations: refunds }
                : { refundCalculation: refunds[0] }),
            },
          });
          files.push(issued.file);
          return issued;
        },
        { when: pricedGroup(members) },
      ),
      ...emitEach(members, WORKFLOW_EVENT.REJECT, trigger),
      notice("BOOKING_WITHDRAWAL", { attachments: files }),
    ]);
  }

  /**
   * The rejection of a group's withdrawal request: the hook goes from every
   * member that has it, the states stay, and the customer gets one mail
   * with the reason. A reason is mandatory (`BadRequestError
   * reason_required`), an open request at a member too (`NotFoundError
   * withdrawal_request_not_found`).
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @param {{ trigger: string, reason?: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function rejectWithdrawal(
    tenantId,
    groupBookingId,
    { trigger, actorId = null, reason = "" } = {},
  ) {
    const transition = WITHDRAWAL_REQUEST_TRANSITION.REJECT;
    assertTrigger(transition, trigger);
    const run = runOf(transition, tenantId, groupBookingId, trigger, actorId);
    const trimmed = requiredReasonOf(reason);

    const { group, bookings } = await loadMembers(tenantId, groupBookingId);
    const members = bookings.filter((booking) =>
      openWithdrawalRequestOf(booking),
    );
    if (members.length === 0) {
      throw new NotFoundError("withdrawal_request_not_found", {
        groupBookingId,
      });
    }
    // The requests the staff decided on, not ones that replaced them.
    const requests = new Map(
      members.map((booking) => [booking.id, openWithdrawalRequestOf(booking)]),
    );
    for (const booking of members) {
      booking.hooks = withoutWithdrawalRequest(booking.hooks);
    }

    // The mail names the dates whose request is rejected, not the others.
    const notice = noticeOf(tenantId, group, members);
    const ctx = ctxOf(
      run,
      narrowed(group, members),
      members,
      statesOf(members),
    );

    return runPipeline(ctx, [
      ...saveHooksEach(members, transition, (booking) => ({
        pull: requests.get(booking.id),
        conflict: "withdrawal_request_not_found",
      })),
      notice("WITHDRAWAL_REQUEST_REJECTED", { reason: trimmed }),
    ]);
  }

  /**
   * „Geänderten Link versenden“ for a series: the aggregated payment link
   * of a group whose members all await payment goes to the booker again,
   * for the total the members have now - a withdrawn date left out - as
   * the group's approval sends it.
   * Then `paymentLinkSentAt` is stamped on every member. No state changes.
   * A mail that fails is the error of the call, nothing stamped; a stamp
   * that fails after the mail is logged, the call succeeds.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @returns {Promise<void>}
   * @throws {NotFoundError} `group_booking_not_found`, `booking_not_found`
   * @throws {ConflictError} `not_payment_due`, `no_payment_link`,
   *   `payment_link_not_sent` (see `sendLinkAgain`)
   */
  async function sendPaymentLink(tenantId, groupBookingId) {
    const loaded = await loadMembers(tenantId, groupBookingId);
    // A withdrawn date is no longer paid for.
    const bookings = countingMembersOf(loaded.bookings);
    const group = narrowed(loaded.group, bookings);
    await sendLinkAgain(payment, mail, {
      tenantId,
      bookings,
      groupBookingId: group.id,
      refs: { groupBookingId },
    });
    await stampLinkSentQuietly(() =>
      store.stampPaymentLinkSent(tenantId, group.bookingIds, clock()),
    );
  }

  return {
    admit,
    confirm,
    pay,
    cancel,
    cancelRequested,
    reinstate,
    sendPaymentLink,
    requestCancel,
    requestWithdrawal,
    acceptWithdrawal,
    rejectWithdrawal,
  };
}

/** The group lifecycle over the production adapters. */
const groupBookingLifecycle = createGroupBookingLifecycle(
  require("./adapters"),
);

module.exports = {
  createGroupBookingLifecycle,
  groupBookingLifecycle,
};

/**
 * The booking lifecycle (glossary "Buchungslebenszyklus"; spec part 1,
 * section 8 and part 2, section 8): the transitions of a single booking,
 * each declaring its effects as steps of the pipeline over the adapters
 * of the seam - store, access, documents, payment, mail, workflow and,
 * where given, domainEvents (`booking-domain-events.js`).
 *
 * `createBookingLifecycle(adapters)` builds an instance over any adapters;
 * the default instance below runs over the production adapters in
 * `adapters/`, tests build theirs over the in-memory ones. The callers -
 * the controllers, the checkout (`checkout/booking-checkout.js`), the
 * payment webhook, the workflow action and the rule engine - call the
 * default instance.
 *
 * A transition takes `(tenantId, bookingId, options)` - `amend` the new
 * booking instead of the id - `trigger` being mandatory (glossary
 * "Auslöser"): `workflow` says a workflow action set it off and the
 * workflow event is left out. It answers an `Outcome` or
 * throws: `NotFoundError booking_not_found` and the guard's `ConflictError
 * invalid_transition` before any effect, `LifecycleError` when an effect
 * with abort policy failed (persist writes restored).
 */

const {
  STATUS,
  TRANSITION,
  TRIGGER,
  TRIGGERS,
  LIVE_STATUSES,
  nextState,
} = require("./booking-state");
const {
  PHASE,
  all,
  isSkipped,
  skipReasonOf,
  step,
  noticesOf,
  recordedFailures,
  runPipeline,
} = require("./pipeline");
const {
  CancellationRefundService,
  CANCELLATION_ORIGINS,
  refundBankDetails,
} = require("../payment/cancellation-refund-service");
const { BOOKING_HOOK_TYPES } = require("../../entities/booking/bookingHook");
const { isPrivateBooking } = require("../checkout/business-booking");
const {
  encryptBankDetails,
  decryptBankDetails,
  maskBankDetails,
} = require("../../utilities/bank-details");
const {
  ConflictError,
  NotFoundError,
  ForbiddenError,
} = require("../../../errors/BaseError");
const {
  checkWithdrawalRequest,
  openWithdrawalRequestOf,
  requiredReasonOf,
  seenWithdrawalRequestCondition,
  seenWithdrawalRequestIdOf,
  withdrawalMessageOf,
  withoutWithdrawalRequest,
} = require("../booking/withdrawal-request");
const {
  confirmedCancellationRequestCondition,
  withoutCancellationRequest,
} = require("../booking/cancellation-request");
const { withdrawalOffered } = require("../booking/booking-withdrawal");
const {
  TRANSITION_RESULT,
  FAILURE_REASON,
  logTransition,
} = require("./booking-log");
const { announceEach } = require("./booking-domain-events");
const createComponentLogger = require("../../../middleware/logger");

const logger = createComponentLogger("booking-lifecycle");

/**
 * The two steps of a withdrawal request besides
 * the acceptance. Neither changes the state, so neither is a row of the
 * transition table: their guard is a live booking.
 */
const WITHDRAWAL_REQUEST_TRANSITION = Object.freeze({
  REQUEST: "requestWithdrawal",
  REJECT: "rejectWithdrawal",
});

/** The guard of a step that keeps the state: a live booking. */
function assertLive(booking, transition) {
  if (!LIVE_STATUSES.includes(booking.status)) {
    throw new ConflictError("invalid_transition", {
      bookingId: booking.id,
      status: booking.status,
      transition,
    });
  }
}

/**
 * Whether money has flowed for a booking: only then is there a refund and
 * somewhere for it to go.
 */
function isPaidBooking(booking) {
  return booking.status === STATUS.CONFIRMED && isPriced(booking);
}

/**
 * What the hook of a cancellation request keeps: the reason and, of a paid
 * booking (`refundBankDetails`), the bank details encrypted.
 */
function cancellationRequestPayloadOf({ reason, bankDetails }, status) {
  const sanitized = refundBankDetails(bankDetails, status);
  return {
    reason,
    ...(sanitized && { bankDetails: encryptBankDetails(sanitized) }),
  };
}

/**
 * The checked fields of a withdrawal request as its hook keeps them - the
 * bank details encrypted - and the masked IBAN the mails name.
 */
function withdrawalRequestPayloadOf(input, { paid }) {
  const { refundMethod, bankDetails } = checkWithdrawalRequest(input, {
    paid,
  });
  const message = withdrawalMessageOf(input.message);
  const payload = { refundMethod };
  if (bankDetails) {
    payload.bankDetails = encryptBankDetails(bankDetails);
  }
  if (message) {
    payload.message = message;
  }
  return {
    payload,
    mail: {
      refundMethod,
      ibanMasked: bankDetails ? maskBankDetails(bankDetails).iban : "",
      message,
    },
  };
}

const WORKFLOW_EVENT = Object.freeze({
  CREATE: "onCreate",
  COMMIT: "onCommit",
  PAY: "onPay",
  REJECT: "onReject",
});

/**
 * The origin the refund rule of a cancellation reads, per trigger (spec
 * part 1, 4.2): the customer's cancellation follows the tenant's tiers, the
 * administration's may override them, everything else refunds in full.
 */
const REFUND_ORIGIN = Object.freeze({
  [TRIGGER.CUSTOMER]: CANCELLATION_ORIGINS.USER,
  [TRIGGER.ADMIN]: CANCELLATION_ORIGINS.ADMIN,
  [TRIGGER.PAYMENT]: CANCELLATION_ORIGINS.SYSTEM,
  [TRIGGER.WORKFLOW]: CANCELLATION_ORIGINS.SYSTEM,
  [TRIGGER.SYSTEM]: CANCELLATION_ORIGINS.SYSTEM,
});

/** The fields of a booking whose change makes its invoice outdated. */
const INVOICE_RELEVANT_FIELDS = Object.freeze([
  "timeBegin",
  "timeEnd",
  "priceEur",
]);

/** Whether two stored numbers are the same, none counting as one value. */
const sameValue = (a, b) =>
  a == null || b == null ? a == null && b == null : Number(a) === Number(b);

/** A withdrawal costs nothing: what was paid is refunded in full. */
const FULL_REFUND_PERCENTAGE = 100;

/**
 * The bank details of the first open withdrawal request among the
 * bookings that has some, decrypted for the withdrawal receipt; `null`
 * without.
 */
function requestBankDetailsOf(bookings) {
  const request = bookings
    .map((booking) => openWithdrawalRequestOf(booking))
    .find((hook) => hook?.payload?.bankDetails);
  return request ? decryptBankDetails(request.payload.bankDetails) : null;
}

/**
 * A booking withdrawn (glossary "Widerruf"), already in the state the
 * transition leads to from `from` (`guardedNextState`): the full refund
 * calculated and kept as its audit, an open cancellation request dropped
 * with its bank details. Answers the refund calculation.
 *
 * The withdrawal request stays at the booking as its history: a booking no
 * longer live has no open request (`openWithdrawalRequestOf`), and the
 * request's bank details, encrypted, remain for a withdrawal receipt issued
 * again - the first one may fail after the booking is written.
 */
function withdrawnRefundOf(
  booking,
  { tenant, from, cancelledAt, trigger, cancelledByUserId },
) {
  booking.hooks = withoutCancellationRequest(booking.hooks);
  const refund = CancellationRefundService.calculate({
    tenant,
    booking,
    cancelledAt,
    origin: REFUND_ORIGIN[trigger],
    refundPercentage: FULL_REFUND_PERCENTAGE,
    cancelledByUserId,
  });
  booking.cancellationRefund = CancellationRefundService.toBookingAudit(
    refund,
    { status: booking.status, cancelledFrom: from },
  );
  return refund;
}

function isPriced(booking) {
  return (Number(booking.priceEur) || 0) > 0;
}

/** Whether the booking books a ticket of an event. */
function hasTicketPosition(booking) {
  return (booking.bookableItems || []).some(
    (item) => item?._bookableUsed?.type === "ticket",
  );
}

/**
 * The conditions of the steps (glossary "Effekt"): each answers `true`
 * where the step runs, else the code why it is skipped, for the line
 * `booking.effect`.
 */
const SKIP_REASON = Object.freeze({
  TRIGGER_WORKFLOW: "trigger_workflow",
  SELF_BOOKING: "self_booking",
  FREE_BOOKING: "free_booking",
  PRICED_BOOKING: "priced_booking",
  NO_TICKET: "no_ticket",
  NO_PROVISION_FAILURE: "no_provision_failure",
  REJECTION: "rejection",
  CANCELLATION: "cancellation",
  WITHOUT_DOCUMENT: "without_document",
  PAYMENT_REQUEST_FAILED: "payment_request_failed",
  NO_PAYMENT_FORM: "no_payment_form",
});

/** The condition that a booking - read when the step runs - is in one of `statuses`. */
function inState(booking, ...statuses) {
  return () => statuses.includes(booking.status) || `state_${booking.status}`;
}

/** The condition that a workflow action did not set the transition off. */
function notByWorkflow(trigger) {
  return () => trigger !== TRIGGER.WORKFLOW || SKIP_REASON.TRIGGER_WORKFLOW;
}

/** The condition that the customer did not book it themselves. */
function notSelfBooking(trigger) {
  return () => trigger !== TRIGGER.CUSTOMER || SKIP_REASON.SELF_BOOKING;
}

/** The condition that a booking has a price. */
function priced(booking) {
  return () => isPriced(booking) || SKIP_REASON.FREE_BOOKING;
}

/** The condition that a booking is free. */
function free(booking) {
  return () => !isPriced(booking) || SKIP_REASON.PRICED_BOOKING;
}

/** The condition that a booking books a ticket of an event. */
function withTicket(booking) {
  return () => hasTicketPosition(booking) || SKIP_REASON.NO_TICKET;
}

/**
 * The state `booking` lands on by the transition table (`nextState`). A
 * transition the table refuses is logged - `booking.transition` `failed`
 * with `invalid_transition` - and its `ConflictError` thrown.
 *
 * @param {{ transition: string, tenantId: string, trigger: string, actorId?: string|null }} run
 * @param {Object} booking
 * @param {string} [from] The state it comes from, its own by default
 * @returns {string}
 */
function guardedNextState(run, booking, from = booking.status) {
  try {
    return nextState(from, run.transition, booking);
  } catch (err) {
    if (err instanceof ConflictError) {
      logTransition(run, [{ bookingId: booking.id, stateFrom: from }], {
        result: TRANSITION_RESULT.FAILED,
        reason: FAILURE_REASON.INVALID_TRANSITION,
      });
    }
    throw err;
  }
}

function assertTrigger(transition, trigger) {
  if (!TRIGGERS.includes(trigger)) {
    throw new Error(
      `booking-lifecycle: ${transition} needs a trigger, one of ${TRIGGERS.join(", ")}; got ${trigger}`,
    );
  }
}

/**
 * Stamps that the payment link went out. The stamp is no effect of its
 * own: a stamp that fails is logged, the mail stands - the call that sent
 * it does not fail, so nobody sends it again for the stamp.
 *
 * @param {function(): Promise<void>} stamp
 * @returns {Promise<void>}
 */
async function stampLinkSentQuietly(stamp) {
  try {
    await stamp();
  } catch (err) {
    logger.error({ err }, "Payment link sent, not stamped");
  }
}

/**
 * The notice step of the payment link, followed by `onLinkSent` once the
 * mail went out - not where it was skipped or failed (see
 * `stampLinkSentQuietly`).
 *
 * @param {Object} linkNotice The step of `PAYMENT_LINK_AFTER_APPROVAL`
 * @param {function(): Promise<void>} [onLinkSent]
 * @returns {Object} The step
 */
function stampingLinkSent(linkNotice, onLinkSent) {
  if (!onLinkSent) {
    return linkNotice;
  }
  return {
    ...linkNotice,
    run: async (...args) => {
      const result = await linkNotice.run(...args);
      if (!isSkipped(result)) {
        await stampLinkSentQuietly(onLinkSent);
      }
      return result;
    },
  };
}

/**
 * „Geänderten Link versenden“ for a booking or a group: every booking awaits payment by a link provider,
 * the provider is asked for one link for them - aggregated for a group -
 * and the approval's `PAYMENT_LINK_AFTER_APPROVAL` goes to the booker with
 * it. The caller stamps `paymentLinkSentAt` afterwards.
 *
 * @param {Object} payment The payment adapter
 * @param {Object} mail The mail adapter
 * @param {Object} options
 * @param {string} options.tenantId
 * @param {Object[]} options.bookings The booking, or the members in order
 * @param {string|null} options.groupBookingId The group, for its link
 * @param {Object} options.refs What the errors name (`bookingId` or
 *   `groupBookingId`)
 * @returns {Promise<void>}
 * @throws {ConflictError} `not_payment_due` where a booking does not await
 *   payment; `no_payment_link` where a provider is none or `invoice`, or
 *   the tenant's provider answers no link; `payment_link_not_sent` where
 *   the notice has nobody to go to
 */
async function sendLinkAgain(
  payment,
  mail,
  { tenantId, bookings, groupBookingId, refs },
) {
  const notDue = bookings.find(
    (booking) => booking.status !== STATUS.PAYMENT_DUE,
  );
  if (notDue) {
    throw new ConflictError("not_payment_due", {
      ...refs,
      status: notDue.status,
    });
  }
  const { paymentProvider } = bookings[0];
  const noLink = (provider = paymentProvider) =>
    new ConflictError("no_payment_link", {
      ...refs,
      paymentProvider: provider,
    });
  const withoutLink = bookings.find(
    (booking) =>
      !booking.paymentProvider ||
      booking.paymentProvider.toLowerCase() === "invoice",
  );
  if (withoutLink) {
    throw noLink(withoutLink.paymentProvider);
  }
  const bookingIds = bookings.map((booking) => booking.id);
  const answer = await payment.requestPayment({
    tenantId,
    bookingIds,
    paymentProvider,
    groupBookingId,
  });
  if (answer?.form !== "link" || !answer.paymentUrl) {
    throw noLink();
  }
  const sent = await mail.send("PAYMENT_LINK_AFTER_APPROVAL", {
    tenantId,
    bookingIds,
    groupBookingId,
    paymentUrl: answer.paymentUrl,
  });
  if (isSkipped(sent)) {
    throw new ConflictError("payment_link_not_sent", refs);
  }
}

/**
 * The payment request (glossary "Zahlungsaufforderung") as steps of the
 * notify phase (mail-stack spec, section 4): the tenant's payment provider
 * is asked and answers a value - `{ form: "link" | "invoice" | "pending",
 * paymentUrl?, files? }` - and the notice of that form goes to the booker
 * over the mail adapter: the payment link, the invoice the provider
 * issued, or the announcement of an invoice to follow. A request that is
 * skipped (no provider), fails (recorded) or answers no form leaves all
 * three notices skipped, with the reason the request was skipped for
 * (`self_booking`, `no_payment_service`), `payment_request_failed` or
 * `no_payment_form`; a notice of another form is skipped as
 * `payment_form_<form>`.
 *
 * @param {Object} payment The payment adapter
 * @param {function} notice The `noticeOf` of the transition
 * @param {Object} params What `payment.requestPayment` takes
 * @param {function(Object, Object): (true|string)} when The condition of the request
 * @param {function(): Promise<void>} [onLinkSent] Runs once the payment
 *   link went out (the stamp `paymentLinkSentAt`)
 * @returns {Object[]} The request and the three notices, as steps
 */
function paymentRequestSteps(payment, notice, params, when, onLinkSent) {
  let answer = {};
  let noForm = SKIP_REASON.NO_PAYMENT_FORM;
  const formIs = (form) => () =>
    answer.form === form ||
    (answer.form ? `payment_form_${answer.form}` : noForm);
  return [
    step(
      PHASE.NOTIFY,
      "payment",
      "requestPayment",
      async () => {
        noForm = SKIP_REASON.PAYMENT_REQUEST_FAILED;
        const result = await payment.requestPayment(params);
        noForm = skipReasonOf(result) ?? SKIP_REASON.NO_PAYMENT_FORM;
        answer = result && !isSkipped(result) ? result : {};
        return result;
      },
      {
        when: (ctx, outcome) => {
          const condition = when(ctx, outcome);
          if (condition !== true) noForm = condition;
          return condition;
        },
      },
    ),
    stampingLinkSent(
      notice(
        "PAYMENT_LINK_AFTER_APPROVAL",
        () => ({ paymentUrl: answer.paymentUrl }),
        { when: formIs("link") },
      ),
      onLinkSent,
    ),
    notice(
      "INVOICE_AFTER_APPROVAL",
      () => ({ attachments: answer.files || [] }),
      { when: formIs("invoice") },
    ),
    notice(
      "BOOKING_CONFIRMED_INVOICE_PENDING",
      {},
      { when: formIs("pending") },
    ),
  ];
}

/**
 * The notice of a failed grant (glossary "Mitteilung"): `access.provision`
 * is a recorded operation, so a booking whose grant did not come through
 * stays paid and confirmed while nobody can open the door. This tells the
 * tenant's address that it happened - one notice per run, naming the
 * bookings whose grant was recorded and the reason the first one gave.
 *
 * It is the last notify step of every transition that grants, so the
 * booker's own notices go out first, and it is skipped where the grant
 * held. It reports; it does not retry - a run-behind job for recorded
 * effects is its own question (the card's fog).
 *
 * @param {function} notice The `noticeOf` of the transition
 * @returns {Object} The notice, as a step
 */
function provisionFailureNotice(notice) {
  const failuresOf = (outcome) =>
    recordedFailures(outcome, "access", "provision");

  return notice(
    "ACCESS_PROVISION_FAILED",
    (outcome) => {
      const recorded = failuresOf(outcome);
      const failed = recorded.map((row) => row.bookingId).filter(Boolean);
      return {
        // A group names the members that failed; a single booking is the
        // one the base already names.
        ...(failed.length > 0 ? { bookingIds: failed } : {}),
        transition: outcome.transition,
        reason: recorded[0].error.message,
      };
    },
    {
      when: (_ctx, outcome) =>
        failuresOf(outcome).length > 0 || SKIP_REASON.NO_PROVISION_FAILURE,
    },
  );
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
function createBookingLifecycle(adapters) {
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

  /** The notices of one booking over the mail adapter. */
  function noticeOf(tenantId, bookingId) {
    return noticesOf(mail, {
      tenantId,
      bookingIds: [bookingId],
      groupBookingId: null,
    });
  }

  async function load(tenantId, bookingId) {
    const booking = await store.get(tenantId, bookingId);
    if (!booking) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }
    return booking;
  }

  /**
   * The moments of the notices of an amended booking: the
   * stored ones, whatever the form says, and the change stamps anew - of
   * the invoice when the amendment changes the period or the total price,
   * of the payment link when it changes the total price. Changes the
   * booking in place.
   */
  function keepNoticeMoments(current, booking) {
    const changed = (fields) =>
      fields.some((field) => !sameValue(current[field], booking[field]));
    const now = clock();
    const moments = {
      invoiceRelevantChangedAt: changed(INVOICE_RELEVANT_FIELDS)
        ? now
        : current.invoiceRelevantChangedAt,
      invoiceNoticeDismissedAt: current.invoiceNoticeDismissedAt,
      priceChangedAt: changed(["priceEur"]) ? now : current.priceChangedAt,
      paymentLinkSentAt: current.paymentLinkSentAt,
      paymentLinkNoticeDismissedAt: current.paymentLinkNoticeDismissedAt,
    };
    for (const [field, value] of Object.entries(moments)) {
      if (value == null) {
        delete booking[field];
      } else {
        booking[field] = value;
      }
    }
  }

  /** Stamps `paymentLinkSentAt` on the bookings the link went to. */
  async function stampLinkSent(tenantId, bookingIds) {
    await store.stampPaymentLinkSent(tenantId, bookingIds, clock());
  }

  async function loadTenant(tenantId) {
    const tenant = await store.getTenant(tenantId);
    if (!tenant) {
      throw new NotFoundError("tenant_not_found", { tenantId });
    }
    return tenant;
  }

  /**
   * The admission: the checkout stored the booking in the state it chose,
   * the lifecycle runs the effects of that state. Nothing is written: the
   * compartments are held - in every state, the hold being the one step
   * that checks their capacity and aborts, so a booking that finds none
   * never exists - and the access granted at `confirmed`, consuming the
   * hold; a booking confirmed and paid at once gets its receipt; then the
   * workflow is told (`onCreate`), the customer gets
   * exactly one mail - the receipt of a request, the payment request
   * (glossary "Zahlungsaufforderung") of a booking awaiting payment in the
   * form the payment provider answers, the confirmation with the receipt
   * of a paid one, the free booking confirmation of a free one - and the
   * tenant, the supervisors and the organizer of a ticket their notice. A
   * customer at the storefront is asked to pay by the checkout's own
   * answer, the payment page it hands the customer on to; the payment
   * request would ask twice, so it goes out for every trigger but
   * `customer`. A hold that fails aborts with nothing to restore: the
   * checkout deletes the booking.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function admit(tenantId, bookingId, { trigger, actorId = null } = {}) {
    const transition = TRANSITION.ADMIT;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };

    const booking = await load(tenantId, bookingId);
    const status = guardedNextState(run, booking);
    const requested = inState(booking, STATUS.REQUESTED);
    const paymentDue = inState(booking, STATUS.PAYMENT_DUE);
    const confirmed = inState(booking, STATUS.CONFIRMED);
    const files = [];

    const notice = noticeOf(tenantId, bookingId);

    const ctx = { ...run, bookingId, booking, store, stateFrom: status };
    return runPipeline(ctx, [
      step(PHASE.PROVISION, "access", "hold", () =>
        access.hold(tenantId, bookingId),
      ),
      step(
        PHASE.PROVISION,
        "access",
        "provision",
        () => access.provision(tenantId, bookingId),
        { when: confirmed },
      ),
      step(
        PHASE.DOCUMENT,
        "documents",
        "issue",
        async () => {
          const issued = await documents.issue({
            tenantId,
            bookingIds: [bookingId],
            type: "receipt",
            bookings: [booking],
          });
          files.push(issued.file);
          return issued;
        },
        { when: all(confirmed, priced(booking)) },
      ),
      ...announceEach(domainEvents, transition, [booking]),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.CREATE),
        { when: notByWorkflow(trigger) },
      ),
      notice("BOOKING_REQUEST_CONFIRMATION", {}, { when: requested }),
      ...paymentRequestSteps(
        payment,
        notice,
        {
          tenantId,
          bookingIds: [bookingId],
          paymentProvider: booking.paymentProvider,
          groupBookingId: null,
        },
        all(paymentDue, notSelfBooking(trigger)),
        () => stampLinkSent(tenantId, [bookingId]),
      ),
      notice(
        "BOOKING_CONFIRMATION",
        { attachments: files },
        { when: all(confirmed, priced(booking)) },
      ),
      notice(
        "FREE_BOOKING_CONFIRMATION",
        {},
        { when: all(confirmed, free(booking)) },
      ),
      notice("INCOMING_BOOKING"),
      notice("SUPERVISOR_BOOKING_NOTIFICATION"),
      notice("NEW_BOOKING", {}, { when: withTicket(booking) }),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * The confirmation: `requested →
   * payment_due` for a priced booking, which is then asked to pay
   * (glossary "Zahlungsaufforderung") in the form the payment provider
   * answers, `requested → confirmed` for a free one, which is granted and
   * told so. A tenant without a payment service leaves the payment request
   * skipped: the booking awaits payment all the same.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function confirm(
    tenantId,
    bookingId,
    { trigger, actorId = null } = {},
  ) {
    const transition = TRANSITION.CONFIRM;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };

    const booking = await load(tenantId, bookingId);
    const from = booking.status;
    booking.status = guardedNextState(run, booking, from);
    const confirmed = inState(booking, STATUS.CONFIRMED);
    const paymentDue = inState(booking, STATUS.PAYMENT_DUE);

    const notice = noticeOf(tenantId, bookingId);

    const ctx = { ...run, bookingId, booking, store, stateFrom: from };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, { expectStatus: from, transition }),
      ),
      step(
        PHASE.PROVISION,
        "access",
        "provision",
        () => access.provision(tenantId, bookingId),
        { when: confirmed },
      ),
      ...announceEach(domainEvents, transition, [booking]),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.COMMIT),
        { when: notByWorkflow(trigger) },
      ),
      notice("FREE_BOOKING_CONFIRMATION", {}, { when: confirmed }),
      ...paymentRequestSteps(
        payment,
        notice,
        {
          tenantId,
          bookingIds: [bookingId],
          paymentProvider: booking.paymentProvider,
          groupBookingId: null,
        },
        paymentDue,
        () => stampLinkSent(tenantId, [bookingId]),
      ),
      notice("NEW_BOOKING", {}, { when: withTicket(booking) }),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * The payment: `payment_due → confirmed`.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string, paymentMethod?: string, timePaid?: number }} options
   * @returns {Promise<Object>} The outcome
   */
  async function pay(
    tenantId,
    bookingId,
    { trigger, actorId = null, paymentMethod, timePaid } = {},
  ) {
    const transition = TRANSITION.PAY;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };

    const booking = await load(tenantId, bookingId);
    const from = booking.status;
    booking.status = guardedNextState(run, booking, from);
    booking.timePaid =
      typeof timePaid === "number" && timePaid > 0 ? timePaid : clock();
    if (paymentMethod) {
      booking.paymentMethod = paymentMethod;
    }

    const files = [];

    const notice = noticeOf(tenantId, bookingId);

    const ctx = { ...run, bookingId, booking, store, stateFrom: from };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, { expectStatus: from, transition }),
      ),
      step(PHASE.PROVISION, "access", "provision", () =>
        access.provision(tenantId, bookingId),
      ),
      step(
        PHASE.DOCUMENT,
        "documents",
        "issue",
        async () => {
          const issued = await documents.issue({
            tenantId,
            bookingIds: [bookingId],
            type: "receipt",
            bookings: [booking],
          });
          files.push(issued.file);
          return issued;
        },
        { when: priced(booking) },
      ),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.PAY),
        { when: notByWorkflow(trigger) },
      ),
      notice("BOOKING_CONFIRMATION", { attachments: files }),
      notice("NEW_BOOKING", {}, { when: withTicket(booking) }),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * The cancellation: `requested →
   * rejected`, `payment_due | confirmed → cancelled`. The state write
   * carries the reason, the refund audit with the state cancelled from
   * (glossary "Wiederherstellung" returns to it) and, where a refund is
   * due, the open refund state (glossary "Erstattungsstand"), and drops the
   * hooks of the open requests - the confirmation of a cancellation request
   * (`hookId`) writes only while the booking carries that very one
   * (`ConflictError cancellation_request_changed`); then the access is revoked, the cancellation
   * document issued for a priced booking unless the caller leaves it out or
   * it is a rejection (a rejected request costs nothing, so has no document),
   * with the bank details of a paid one (`refundBankDetails`), the workflow
   * told and the customer mailed - the rejection of a request
   * the administration or the system turned down, free of charge (a full
   * refund, whatever the tiers or an admin override say), the cancellation
   * otherwise (a request the customer withdrew, directly or through a hook,
   * reads as a cancellation).
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string, reason?: string, hookId?: string|null, bankDetails?: Object|null, refundPercentage?: number, cancelledByUserId?: string|null, cancelledAt?: number, withDocument?: boolean }} options
   * @returns {Promise<Object>} The outcome
   */
  async function cancel(
    tenantId,
    bookingId,
    {
      trigger,
      actorId = null,
      reason = "",
      hookId = null,
      bankDetails = null,
      refundPercentage,
      cancelledByUserId = null,
      cancelledAt,
      withDocument = true,
    } = {},
  ) {
    const transition = TRANSITION.CANCEL;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };

    const [booking, tenant] = await Promise.all([
      load(tenantId, bookingId),
      loadTenant(tenantId),
    ]);
    const from = booking.status;
    booking.status = guardedNextState(run, booking, from);
    booking.rejectionReason = reason;
    // A cancellation ends every open request, its bank details too.
    booking.hooks = withoutCancellationRequest(
      withoutWithdrawalRequest(booking.hooks),
    );

    const rejection =
      booking.status === STATUS.REJECTED &&
      trigger !== TRIGGER.CUSTOMER &&
      !hookId;

    const refund = CancellationRefundService.calculate({
      tenant,
      booking,
      cancelledAt: cancelledAt ?? clock(),
      origin: REFUND_ORIGIN[trigger],
      refundPercentage,
      cancelledByUserId,
      rejection,
    });
    booking.cancellationRefund = CancellationRefundService.toBookingAudit(
      refund,
      { status: booking.status, cancelledFrom: from },
    );
    const files = [];

    const notice = noticeOf(tenantId, bookingId);
    const isRejection = () => rejection || SKIP_REASON.CANCELLATION;
    const isCancellation = () => !rejection || SKIP_REASON.REJECTION;
    const wanted = () => withDocument || SKIP_REASON.WITHOUT_DOCUMENT;

    const ctx = { ...run, bookingId, booking, store, stateFrom: from };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, {
          expectStatus: from,
          transition,
          writeHooks: true,
          ...(hookId && {
            expectHook: confirmedCancellationRequestCondition(hookId),
          }),
        }),
      ),
      step(PHASE.PROVISION, "access", "revoke", () =>
        access.revoke(tenantId, bookingId),
      ),
      step(
        PHASE.DOCUMENT,
        "documents",
        "issue",
        async () => {
          const issued = await documents.issue({
            tenantId,
            bookingIds: [bookingId],
            type: "cancellation",
            bookings: [booking],
            options: {
              alreadyPaid: from === STATUS.CONFIRMED,
              bankDetails: refundBankDetails(bankDetails, from) || undefined,
              cancellationReason: reason,
              refundCalculation: refund,
            },
          });
          files.push(issued.file);
          return issued;
        },
        { when: all(wanted, isCancellation, priced(booking)) },
      ),
      ...announceEach(domainEvents, transition, [booking]),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.REJECT),
        { when: notByWorkflow(trigger) },
      ),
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
   * The cancellation request: the state stays, a hook `REJECT` with the
   * reason and the bank details of a paid booking (`refundBankDetails`)
   * is written in place of every older one - at most one request is open -,
   * and the customer is asked to
   * verify, with the refund the customer's cancellation would bring. Only
   * where the booking's cancellation policy allows it: otherwise
   * `ForbiddenError booking_user_cancellation_disabled`, the answer of
   * before, in front of the state guard.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string, reason?: string, bankDetails?: Object|null }} options
   * @returns {Promise<Object>} The outcome
   */
  async function requestCancel(
    tenantId,
    bookingId,
    { trigger, actorId = null, reason = "", bankDetails = null } = {},
  ) {
    const transition = TRANSITION.REQUEST_CANCEL;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };

    const booking = await load(tenantId, bookingId);
    if (booking.cancellationPolicy?.userCancellable !== true) {
      throw new ForbiddenError("booking_user_cancellation_disabled", {
        bookingId,
      });
    }
    const status = booking.status;
    guardedNextState(run, booking, status);

    booking.hooks = withoutCancellationRequest(booking.hooks);
    const hook = booking.addHook(
      BOOKING_HOOK_TYPES.REJECT,
      cancellationRequestPayloadOf({ reason, bankDetails }, status),
    );

    // The preview shows what the customer's cancellation would refund:
    // releasing the hook cancels as the customer, whoever asked.
    const tenant = await loadTenant(tenantId);
    const refundPreview = CancellationRefundService.toCustomerPreview(
      CancellationRefundService.calculate({
        tenant,
        booking,
        cancelledAt: clock(),
        origin: CANCELLATION_ORIGINS.USER,
      }),
      bookingId,
    );

    const notice = noticeOf(tenantId, bookingId);

    // The hook alone is written, in place of every older request: a change
    // of the booking meanwhile stays, and of two requests racing one is left.
    const ctx = { ...run, bookingId, booking, store, stateFrom: status };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, {
          expectStatus: status,
          transition,
          hook: { replace: hook },
        }),
      ),
      notice("VERIFY_BOOKING_REJECTION", {
        hookId: hook.id,
        reason,
        refundPreview,
        alreadyPaid: status === STATUS.CONFIRMED,
      }),
    ]);
  }

  /**
   * The reinstatement: `rejected → requested`, `cancelled → ` the state
   * it was cancelled from. Price, positions and coupon are what the stored
   * booking still carries from before the cancellation; the reason is
   * cleared, the refund audit removed and an open cancellation request
   * (hook `REJECT`) dropped. The access is granted again at
   * `confirmed`, held at `requested | payment_due` - a hold that fails
   * aborts, the booking is cancelled again. No document, no workflow
   * event, no mail.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function reinstate(
    tenantId,
    bookingId,
    { trigger, actorId = null } = {},
  ) {
    const transition = TRANSITION.REINSTATE;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };

    const booking = await load(tenantId, bookingId);
    const from = booking.status;
    booking.status = guardedNextState(run, booking, from);
    booking.rejectionReason = "";
    delete booking.cancellationRefund;
    // An open cancellation request from before the cancellation goes: its
    // old link must not cancel the reinstated booking again.
    booking.hooks = withoutCancellationRequest(booking.hooks);
    const confirmed = inState(booking, STATUS.CONFIRMED);
    const unpaid = inState(booking, STATUS.REQUESTED, STATUS.PAYMENT_DUE);

    // A reinstatement tells the booker nothing; the failed grant is the
    // one notice it can send.
    const notice = noticeOf(tenantId, bookingId);

    const ctx = { ...run, bookingId, booking, store, stateFrom: from };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, {
          expectStatus: from,
          transition,
          unset: ["cancellationRefund"],
          writeHooks: true,
        }),
      ),
      step(
        PHASE.PROVISION,
        "access",
        "hold",
        () => access.hold(tenantId, bookingId),
        { when: unpaid },
      ),
      step(
        PHASE.PROVISION,
        "access",
        "provision",
        () => access.provision(tenantId, bookingId),
        { when: confirmed },
      ),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * „Geänderten Link versenden“: the payment link of a
   * booking awaiting payment goes to the booker again, for the amount the
   * booking has now - the provider is asked for this booking alone, the
   * notice is the approval's `PAYMENT_LINK_AFTER_APPROVAL`. Then
   * `paymentLinkSentAt` is stamped. No state changes, no document, no
   * workflow event. A mail that fails is the error of the call, nothing
   * stamped; a stamp that fails after the mail is logged, the call
   * succeeds.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @returns {Promise<void>}
   * @throws {NotFoundError} `booking_not_found`
   * @throws {ConflictError} `not_payment_due` for a booking not awaiting
   *   payment; `no_payment_link` where its provider is none or `invoice`,
   *   or the tenant's provider answers no link; `payment_link_not_sent`
   *   where the notice has nobody to go to
   */
  async function sendPaymentLink(tenantId, bookingId) {
    const booking = await load(tenantId, bookingId);
    await sendLinkAgain(payment, mail, {
      tenantId,
      bookings: [booking],
      groupBookingId: null,
      refs: { bookingId },
    });
    await stampLinkSentQuietly(() => stampLinkSent(tenantId, [bookingId]));
  }

  /**
   * The amendment (spec part 1, section 6; part 2, section 8, `amend`;
   * glossary "Änderung"): the content of a booking changes, its state
   * does not. The new booking carries the state the caller knows the
   * booking to be in, and is written on the condition that the stored one
   * still is (spec part 2, section 5): a booking that moved in between - a
   * payment webhook, say - is the guard's `ConflictError`, and the plan
   * the caller made no longer applies. The refund audit, the hooks - an
   * open cancellation request (glossary "Stornoanfrage") - and the customer
   * uploads are the stored booking's, whatever the form says; they belong to the lifecycle. Then the
   * access follows the content: moved along at `confirmed`, the
   * compartments held anew at `requested | payment_due` (`holdForBooking`
   * never holds one twice and drops the held ones beyond what is booked
   * now, so the hold comes first and a hold that fails aborts before
   * anything is revoked: the booking is its old self again, its old holds
   * standing), then whatever an unpaid booking still holds granted is
   * taken back. Nothing at `rejected | cancelled`. No document, no
   * workflow event, no mail.
   *
   * @param {string} tenantId
   * @param {Object} booking The booking as it is to be, prepared by the
   *   checkout under `CheckoutPolicy.ADMIN_MANUAL`, with `status` the state
   *   the caller knows it to be in
   * @param {{ trigger: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function amend(tenantId, booking, { trigger, actorId = null } = {}) {
    const transition = TRANSITION.AMEND;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };

    const current = await load(tenantId, booking.id);
    const from = booking.status;
    booking.status = guardedNextState(run, booking, from);
    if (current.cancellationRefund) {
      booking.cancellationRefund = current.cancellationRefund;
    } else {
      delete booking.cancellationRefund;
    }
    booking.hooks = current.hooks || [];
    // The customer uploads are the customer's and their service's, never
    // the form's.
    booking.customerUploads = current.customerUploads || [];
    booking.customerUploadRequests = current.customerUploadRequests || [];
    // What the job of customer uploads remembers is the job's.
    booking.customerUploadNotices = current.customerUploadNotices || [];
    booking.customerUploadEndedAt = current.customerUploadEndedAt ?? null;
    // The moments of the notices are the lifecycle's too: the change
    // stamps move when the edit changes what invoice or payment link
    // state, the rest is the routes'.
    keepNoticeMoments(current, booking);
    const bookingId = booking.id;
    const confirmed = inState(booking, STATUS.CONFIRMED);
    const unpaid = inState(booking, STATUS.REQUESTED, STATUS.PAYMENT_DUE);

    const ctx = { ...run, bookingId, booking, store, stateFrom: from };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, { expectStatus: from, transition }),
      ),
      step(
        PHASE.PROVISION,
        "access",
        "update",
        () => access.update(tenantId, current, booking),
        { when: confirmed },
      ),
      step(
        PHASE.PROVISION,
        "access",
        "hold",
        () => access.hold(tenantId, bookingId),
        { when: unpaid },
      ),
      step(
        PHASE.PROVISION,
        "access",
        "revoke",
        () => access.revoke(tenantId, bookingId),
        { when: unpaid },
      ),
    ]);
  }

  /**
   * The acceptance of a withdrawal: a private
   * customer withdrew the booking by mail, the tenant's staff found it
   * admissible. `requested | payment_due | confirmed → withdrawn`, for
   * good - no transition leaves `withdrawn`. A withdrawal costs nothing:
   * what is still to pay lapses with `payment_due`, what was paid is
   * refunded in full - the refund audit records 100 % and the state left,
   * and the open refund state where the booking was paid (glossary
   * "Erstattungsstand"). Then the access is revoked, the withdrawal
   * receipt (glossary "Widerrufbeleg") issued for a priced booking, the
   * workflow told as of a
   * cancellation and the customer sent the confirmation of the withdrawal.
   * Only a private booking has a withdrawal (glossary "Geschäftliche
   * Buchung"): a business one is `ForbiddenError
   * booking_withdrawal_not_private`, in front of the state guard. Behind
   * it, the staff name the request they saw, `null` for none
   * (`seenWithdrawalRequestIdOf`), and the booking is written only while
   * it still carries that one.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string, withdrawalRequestId: string|null, cancelledByUserId?: string|null }} options
   * @returns {Promise<Object>} The outcome
   */
  async function acceptWithdrawal(
    tenantId,
    bookingId,
    {
      trigger,
      actorId = null,
      withdrawalRequestId,
      cancelledByUserId = null,
    } = {},
  ) {
    const transition = TRANSITION.ACCEPT_WITHDRAWAL;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };

    const [booking, tenant] = await Promise.all([
      load(tenantId, bookingId),
      loadTenant(tenantId),
    ]);
    if (!isPrivateBooking(booking)) {
      throw new ForbiddenError("booking_withdrawal_not_private", {
        bookingId,
      });
    }
    const from = booking.status;
    const to = guardedNextState(run, booking, from);
    const seen = seenWithdrawalRequestIdOf(booking, withdrawalRequestId);
    // An open withdrawal request hands its bank details on to the receipt
    // and goes; without one the acceptance runs as before.
    const bankDetails = requestBankDetailsOf([booking]);
    booking.status = to;
    const refund = withdrawnRefundOf(booking, {
      tenant,
      from,
      cancelledAt: clock(),
      trigger,
      cancelledByUserId,
    });
    const files = [];

    const notice = noticeOf(tenantId, bookingId);

    const ctx = { ...run, bookingId, booking, store, stateFrom: from };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, {
          expectStatus: from,
          transition,
          writeHooks: true,
          expectHook: seenWithdrawalRequestCondition(seen),
        }),
      ),
      step(PHASE.PROVISION, "access", "revoke", () =>
        access.revoke(tenantId, bookingId),
      ),
      step(
        PHASE.DOCUMENT,
        "documents",
        "issue",
        async () => {
          const issued = await documents.issue({
            tenantId,
            bookingIds: [bookingId],
            type: "withdrawal",
            bookings: [booking],
            options: {
              alreadyPaid: from === STATUS.CONFIRMED,
              bankDetails: refundBankDetails(bankDetails, from) || undefined,
              refundCalculation: refund,
            },
          });
          files.push(issued.file);
          return issued;
        },
        { when: priced(booking) },
      ),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.REJECT),
        { when: notByWorkflow(trigger) },
      ),
      notice("BOOKING_WITHDRAWAL", { attachments: files }),
    ]);
  }

  /**
   * The withdrawal request (glossary "Widerrufsanfrage"): the customer's
   * withdrawal through the storefront's form. The state stays and the booking stays booked; a hook
   * `WITHDRAWAL_REQUEST` keeps the refund chosen and, for a transfer, the
   * bank details encrypted. The customer gets the confirmation of receipt,
   * the tenant its notice with the link to the booking. The period counts
   * as kept where the request comes in within it: the acceptance does not
   * check it again.
   *
   * Checked in this order: a live booking (`ConflictError
   * invalid_transition`), the withdrawal offered (`ForbiddenError
   * withdrawal_not_offered`: business, after 14 days, no tenant address),
   * no request open yet (`ConflictError withdrawal_request_open`), the
   * fields of a paid booking (`BadRequestError`, see
   * `checkWithdrawalRequest`).
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string, refundMethod?: string, bankDetails?: Object, consent?: boolean }} options
   * @returns {Promise<Object>} The outcome
   */
  async function requestWithdrawal(
    tenantId,
    bookingId,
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
    const run = { transition, tenantId, trigger, actorId };

    const [booking, tenant] = await Promise.all([
      load(tenantId, bookingId),
      loadTenant(tenantId),
    ]);
    assertLive(booking, transition);
    if (!withdrawalOffered(tenant, booking, clock())) {
      throw new ForbiddenError("withdrawal_not_offered", { bookingId });
    }
    if (openWithdrawalRequestOf(booking)) {
      throw new ConflictError("withdrawal_request_open", { bookingId });
    }
    const { payload, mail: request } = withdrawalRequestPayloadOf(
      { refundMethod, bankDetails, consent, message },
      { paid: isPaidBooking(booking) },
    );
    const status = booking.status;
    const hook = booking.addHook(
      BOOKING_HOOK_TYPES.WITHDRAWAL_REQUEST,
      payload,
    );

    const notice = noticeOf(tenantId, bookingId);

    // The hook alone is written: a change of the booking meanwhile stays,
    // and of two requests racing only one gets in.
    const ctx = { ...run, bookingId, booking, store, stateFrom: status };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, {
          expectStatus: status,
          transition,
          hook: { push: hook, conflict: "withdrawal_request_open" },
        }),
      ),
      notice("WITHDRAWAL_REQUEST_RECEIVED", request),
      notice("WITHDRAWAL_REQUEST_NOTICE", request),
    ]);
  }

  /**
   * The rejection of a withdrawal request (glossary "Ablehnung des
   * Widerrufs"): the staff found it not admissible, such as under § 312g
   * Abs. 2 Nr. 9 BGB. The state stays; the hook goes with its bank details
   * and the customer gets the reason. A reason is mandatory
   * (`BadRequestError reason_required`), an open request too
   * (`NotFoundError withdrawal_request_not_found`).
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string, reason?: string }} options
   * @returns {Promise<Object>} The outcome
   */
  async function rejectWithdrawal(
    tenantId,
    bookingId,
    { trigger, actorId = null, reason = "" } = {},
  ) {
    const transition = WITHDRAWAL_REQUEST_TRANSITION.REJECT;
    assertTrigger(transition, trigger);
    const run = { transition, tenantId, trigger, actorId };
    const trimmed = requiredReasonOf(reason);

    const booking = await load(tenantId, bookingId);
    const request = openWithdrawalRequestOf(booking);
    if (!request) {
      throw new NotFoundError("withdrawal_request_not_found", { bookingId });
    }
    const status = booking.status;
    booking.hooks = withoutWithdrawalRequest(booking.hooks);

    const notice = noticeOf(tenantId, bookingId);

    const ctx = { ...run, bookingId, booking, store, stateFrom: status };
    return runPipeline(ctx, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, {
          expectStatus: status,
          transition,
          // The request the staff decided on, not one that replaced it.
          hook: { pull: request, conflict: "withdrawal_request_not_found" },
        }),
      ),
      notice("WITHDRAWAL_REQUEST_REJECTED", { reason: trimmed }),
    ]);
  }

  return {
    admit,
    confirm,
    pay,
    cancel,
    requestCancel,
    reinstate,
    amend,
    acceptWithdrawal,
    requestWithdrawal,
    rejectWithdrawal,
    sendPaymentLink,
  };
}

/** The lifecycle over the production adapters. */
const bookingLifecycle = createBookingLifecycle(require("./adapters"));

module.exports = {
  createBookingLifecycle,
  bookingLifecycle,
  // The building blocks the group lifecycle shares (spec part 1, section 7).
  WORKFLOW_EVENT,
  REFUND_ORIGIN,
  SKIP_REASON,
  assertTrigger,
  guardedNextState,
  inState,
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
};

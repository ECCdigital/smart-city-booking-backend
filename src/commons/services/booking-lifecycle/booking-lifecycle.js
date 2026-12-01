/**
 * The booking lifecycle (glossary "Buchungslebenszyklus"; spec part 1,
 * section 8 and part 2, section 8): the transitions of a single booking,
 * each declaring its effects as steps of the pipeline over the six adapters
 * of the seam - store, access, documents, payment, mail, workflow.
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
  SKIPPED,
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
  withdrawalMessageOf,
  withoutWithdrawalRequest,
} = require("../booking/withdrawal-request");
const { withdrawalOffered } = require("../booking/booking-withdrawal");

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
 * A booking withdrawn (glossary "Widerruf"): the state the transition
 * leads to from `from`, an open request gone, the full refund calculated
 * and kept as its audit. Answers the refund calculation.
 */
function withdrawnRefundOf(
  booking,
  { tenant, from, cancelledAt, trigger, cancelledByUserId },
) {
  booking.status = nextState(from, TRANSITION.ACCEPT_WITHDRAWAL, booking);
  booking.hooks = withoutWithdrawalRequest(booking.hooks);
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

function assertTrigger(transition, trigger) {
  if (!TRIGGERS.includes(trigger)) {
    throw new Error(
      `booking-lifecycle: ${transition} needs a trigger, one of ${TRIGGERS.join(", ")}; got ${trigger}`,
    );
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
 * three notices skipped.
 *
 * @param {Object} payment The payment adapter
 * @param {function} notice The `noticeOf` of the transition
 * @param {Object} params What `payment.requestPayment` takes
 * @param {function(): boolean} when The condition of the request
 * @returns {Object[]} The request and the three notices, as steps
 */
function paymentRequestSteps(payment, notice, params, when) {
  let answer = {};
  return [
    step(
      PHASE.NOTIFY,
      "payment",
      "requestPayment",
      async () => {
        const result = await payment.requestPayment(params);
        answer = result && result !== SKIPPED ? result : {};
        return result;
      },
      { when },
    ),
    notice(
      "PAYMENT_LINK_AFTER_APPROVAL",
      () => ({ paymentUrl: answer.paymentUrl }),
      { when: () => answer.form === "link" },
    ),
    notice(
      "INVOICE_AFTER_APPROVAL",
      () => ({ attachments: answer.files || [] }),
      { when: () => answer.form === "invoice" },
    ),
    notice(
      "BOOKING_CONFIRMED_INVOICE_PENDING",
      {},
      {
        when: () => answer.form === "pending",
      },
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
    { when: (_ctx, outcome) => failuresOf(outcome).length > 0 },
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
  async function admit(tenantId, bookingId, { trigger } = {}) {
    const transition = TRANSITION.ADMIT;
    assertTrigger(transition, trigger);

    const booking = await load(tenantId, bookingId);
    const status = nextState(booking.status, transition, booking);
    const requested = () => status === STATUS.REQUESTED;
    const paymentDue = () => status === STATUS.PAYMENT_DUE;
    const confirmed = () => status === STATUS.CONFIRMED;
    const files = [];

    const notice = noticeOf(tenantId, bookingId);

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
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
        { when: () => confirmed() && isPriced(booking) },
      ),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.CREATE),
        { when: () => trigger !== TRIGGER.WORKFLOW },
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
        () => paymentDue() && trigger !== TRIGGER.CUSTOMER,
      ),
      notice(
        "BOOKING_CONFIRMATION",
        { attachments: files },
        { when: () => confirmed() && isPriced(booking) },
      ),
      notice(
        "FREE_BOOKING_CONFIRMATION",
        {},
        { when: () => confirmed() && !isPriced(booking) },
      ),
      notice("INCOMING_BOOKING"),
      notice("SUPERVISOR_BOOKING_NOTIFICATION"),
      notice("NEW_BOOKING", {}, { when: () => hasTicketPosition(booking) }),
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
  async function confirm(tenantId, bookingId, { trigger } = {}) {
    const transition = TRANSITION.CONFIRM;
    assertTrigger(transition, trigger);

    const booking = await load(tenantId, bookingId);
    const from = booking.status;
    booking.status = nextState(from, transition, booking);
    const confirmed = () => booking.status === STATUS.CONFIRMED;
    const paymentDue = () => booking.status === STATUS.PAYMENT_DUE;

    const notice = noticeOf(tenantId, bookingId);

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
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
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.COMMIT),
        { when: () => trigger !== TRIGGER.WORKFLOW },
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
      ),
      notice("NEW_BOOKING", {}, { when: () => hasTicketPosition(booking) }),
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
    { trigger, paymentMethod, timePaid } = {},
  ) {
    const transition = TRANSITION.PAY;
    assertTrigger(transition, trigger);

    const booking = await load(tenantId, bookingId);
    const from = booking.status;
    booking.status = nextState(from, transition, booking);
    booking.timePaid =
      typeof timePaid === "number" && timePaid > 0 ? timePaid : clock();
    if (paymentMethod) {
      booking.paymentMethod = paymentMethod;
    }

    const files = [];

    const notice = noticeOf(tenantId, bookingId);

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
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
        { when: () => isPriced(booking) },
      ),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.PAY),
        { when: () => trigger !== TRIGGER.WORKFLOW },
      ),
      notice("BOOKING_CONFIRMATION", { attachments: files }),
      notice("NEW_BOOKING", {}, { when: () => hasTicketPosition(booking) }),
      provisionFailureNotice(notice),
    ]);
  }

  /**
   * The cancellation: `requested →
   * rejected`, `payment_due | confirmed → cancelled`. The state write
   * carries the reason, the refund audit with the state cancelled from
   * (glossary "Wiederherstellung" returns to it) and, where a refund is
   * due, the open refund state (glossary "Erstattungsstand"), and drops the
   * hook of a cancellation request; then the access is revoked, the cancellation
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

    const [booking, tenant] = await Promise.all([
      load(tenantId, bookingId),
      loadTenant(tenantId),
    ]);
    const from = booking.status;
    booking.status = nextState(from, transition, booking);
    booking.rejectionReason = reason;
    if (hookId) {
      booking.removeHook(hookId);
    }
    // A cancellation ends an open withdrawal request, its bank details too.
    booking.hooks = withoutWithdrawalRequest(booking.hooks);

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

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, { expectStatus: from, transition }),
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
        { when: () => withDocument && !rejection && isPriced(booking) },
      ),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.REJECT),
        { when: () => trigger !== TRIGGER.WORKFLOW },
      ),
      notice(
        "BOOKING_REJECTION",
        { attachments: files, reason },
        { when: () => rejection },
      ),
      notice(
        "BOOKING_CANCEL",
        { attachments: files, reason },
        { when: () => !rejection },
      ),
    ]);
  }

  /**
   * The cancellation request: the state stays, a hook `REJECT` with the
   * reason and the bank details of a paid booking (`refundBankDetails`)
   * is written, and the customer is asked to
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
    { trigger, reason = "", bankDetails = null } = {},
  ) {
    const transition = TRANSITION.REQUEST_CANCEL;
    assertTrigger(transition, trigger);

    const booking = await load(tenantId, bookingId);
    if (booking.cancellationPolicy?.userCancellable !== true) {
      throw new ForbiddenError("booking_user_cancellation_disabled", {
        bookingId,
      });
    }
    const status = booking.status;
    nextState(status, transition, booking);

    const payload = { reason };
    const sanitizedBankDetails = refundBankDetails(bankDetails, status);
    if (sanitizedBankDetails) {
      payload.bankDetails = encryptBankDetails(sanitizedBankDetails);
    }
    const hook = booking.addHook(BOOKING_HOOK_TYPES.REJECT, payload);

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

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, { expectStatus: status, transition }),
      ),
      notice("VERIFY_BOOKING_REJECTION", {
        hookId: hook.id,
        reason,
        refundPreview,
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
  async function reinstate(tenantId, bookingId, { trigger } = {}) {
    const transition = TRANSITION.REINSTATE;
    assertTrigger(transition, trigger);

    const booking = await load(tenantId, bookingId);
    const from = booking.status;
    booking.status = nextState(from, transition, booking);
    booking.rejectionReason = "";
    delete booking.cancellationRefund;
    // An open cancellation request from before the cancellation goes: its
    // old link must not cancel the reinstated booking again.
    booking.hooks = booking.hooks.filter(
      (hook) => hook.type !== BOOKING_HOOK_TYPES.REJECT,
    );
    const confirmed = () => booking.status === STATUS.CONFIRMED;

    // A reinstatement tells the booker nothing; the failed grant is the
    // one notice it can send.
    const notice = noticeOf(tenantId, bookingId);

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, {
          expectStatus: from,
          transition,
          unset: ["cancellationRefund"],
        }),
      ),
      step(
        PHASE.PROVISION,
        "access",
        "hold",
        () => access.hold(tenantId, bookingId),
        { when: () => !confirmed() },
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
   * The amendment (spec part 1, section 6; part 2, section 8, `amend`;
   * glossary "Änderung"): the content of a booking changes, its state
   * does not. The new booking carries the state the caller knows the
   * booking to be in, and is written on the condition that the stored one
   * still is (spec part 2, section 5): a booking that moved in between - a
   * payment webhook, say - is the guard's `ConflictError`, and the plan
   * the caller made no longer applies. The refund audit and the hooks - an
   * open cancellation request (glossary "Stornoanfrage") - are the stored
   * booking's, whatever the form says; they belong to the lifecycle. Then the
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
  async function amend(tenantId, booking, { trigger } = {}) {
    const transition = TRANSITION.AMEND;
    assertTrigger(transition, trigger);

    const current = await load(tenantId, booking.id);
    const from = booking.status;
    booking.status = nextState(from, transition, booking);
    if (current.cancellationRefund) {
      booking.cancellationRefund = current.cancellationRefund;
    } else {
      delete booking.cancellationRefund;
    }
    booking.hooks = current.hooks || [];
    const bookingId = booking.id;
    const confirmed = () => booking.status === STATUS.CONFIRMED;
    const unpaid = () =>
      booking.status === STATUS.REQUESTED ||
      booking.status === STATUS.PAYMENT_DUE;

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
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
   * booking_withdrawal_not_private`, in front of the state guard.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ trigger: string, cancelledByUserId?: string|null }} options
   * @returns {Promise<Object>} The outcome
   */
  async function acceptWithdrawal(
    tenantId,
    bookingId,
    { trigger, cancelledByUserId = null } = {},
  ) {
    const transition = TRANSITION.ACCEPT_WITHDRAWAL;
    assertTrigger(transition, trigger);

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
    // An open withdrawal request hands its bank details on to the receipt
    // and goes; without one the acceptance runs as before.
    const bankDetails = requestBankDetailsOf([booking]);
    const refund = withdrawnRefundOf(booking, {
      tenant,
      from,
      cancelledAt: clock(),
      trigger,
      cancelledByUserId,
    });
    const files = [];

    const notice = noticeOf(tenantId, bookingId);

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, { expectStatus: from, transition }),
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
        { when: () => isPriced(booking) },
      ),
      step(
        PHASE.NOTIFY,
        "workflow",
        "emit",
        () => workflow.emit(tenantId, bookingId, WORKFLOW_EVENT.REJECT),
        { when: () => trigger !== TRIGGER.WORKFLOW },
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
    { trigger, refundMethod, bankDetails, consent, message } = {},
  ) {
    const transition = WITHDRAWAL_REQUEST_TRANSITION.REQUEST;
    assertTrigger(transition, trigger);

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
    booking.addHook(BOOKING_HOOK_TYPES.WITHDRAWAL_REQUEST, payload);

    const notice = noticeOf(tenantId, bookingId);

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, { expectStatus: status, transition }),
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
    { trigger, reason = "" } = {},
  ) {
    const transition = WITHDRAWAL_REQUEST_TRANSITION.REJECT;
    assertTrigger(transition, trigger);
    const trimmed = requiredReasonOf(reason);

    const booking = await load(tenantId, bookingId);
    const request = openWithdrawalRequestOf(booking);
    if (!request) {
      throw new NotFoundError("withdrawal_request_not_found", { bookingId });
    }
    const status = booking.status;
    booking.hooks = withoutWithdrawalRequest(booking.hooks);

    const notice = noticeOf(tenantId, bookingId);

    return runPipeline({ transition, tenantId, bookingId, booking, store }, [
      step(PHASE.PERSIST, "store", "save", () =>
        store.save(booking, { expectStatus: status, transition }),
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
  assertTrigger,
  isPriced,
  hasTicketPosition,
  paymentRequestSteps,
  provisionFailureNotice,
  WITHDRAWAL_REQUEST_TRANSITION,
  isPaidBooking,
  requestBankDetailsOf,
  withdrawnRefundOf,
  withdrawalRequestPayloadOf,
};

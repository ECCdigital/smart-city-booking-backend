/**
 * The booking state (BookingLifecycle spec, part 1, sections 3 and 4.1).
 *
 * `booking.status` is the one stored value that says where a booking stands
 * in its life. The three flags `isCommitted`, `isPayed` and `isRejected`
 * stay in the schema, the database and the HTTP answers, but as derivations
 * of the state that only the `Booking` entity writes (`flagsFromStatus`).
 * `statusFromFlags` is the reverse reading the migration and the entity use
 * for documents and request bodies that still speak in flags.
 *
 * `nextState` is the transition table: pure, no effects. A transition out of
 * a state the table does not allow is a guard error, `ConflictError
 * invalid_transition`, raised before any effect would run.
 */

const { ConflictError } = require("../../../errors/BaseError");

const STATUS = Object.freeze({
  REQUESTED: "requested",
  PAYMENT_DUE: "payment_due",
  CONFIRMED: "confirmed",
  REJECTED: "rejected",
  CANCELLED: "cancelled",
  WITHDRAWN: "withdrawn",
});

const STATUSES = Object.freeze(Object.values(STATUS));

const TRANSITION = Object.freeze({
  ADMIT: "admit",
  CONFIRM: "confirm",
  PAY: "pay",
  CANCEL: "cancel",
  REINSTATE: "reinstate",
  AMEND: "amend",
  REQUEST_CANCEL: "requestCancel",
  ACCEPT_WITHDRAWAL: "acceptWithdrawal",
});

const TRANSITIONS = Object.freeze(Object.values(TRANSITION));

/** Who set a transition off (glossary "Auslöser"). */
const TRIGGER = Object.freeze({
  CUSTOMER: "customer",
  ADMIN: "admin",
  PAYMENT: "payment",
  WORKFLOW: "workflow",
  SYSTEM: "system",
});

const TRIGGERS = Object.freeze(Object.values(TRIGGER));

/** The states a booking lives in: not rejected, not cancelled, not withdrawn. */
const LIVE_STATUSES = Object.freeze([
  STATUS.REQUESTED,
  STATUS.PAYMENT_DUE,
  STATUS.CONFIRMED,
]);

/** The states a cancellation can come from, and `reinstate` returns to. */
const CANCELLED_FROM_STATUSES = Object.freeze([
  STATUS.PAYMENT_DUE,
  STATUS.CONFIRMED,
]);

/**
 * The states a withdrawal can be accepted from:
 * every live one, the 14 days of the withdrawal period can end before the
 * request is decided. Kept as `cancellationRefund.cancelledFrom`.
 */
const WITHDRAWN_FROM_STATUSES = LIVE_STATUSES;

function priceOf(priceEur) {
  return Number(priceEur) || 0;
}

function isPriced(priceEur) {
  return priceOf(priceEur) > 0;
}

function invalidTransition(status, transition, booking) {
  return new ConflictError("invalid_transition", {
    bookingId: booking?.id,
    status,
    transition,
  });
}

/**
 * The transition table. Each row lists the states the transition is allowed
 * from and where it lands; `target` may inspect the booking (price, the
 * recorded origin of a cancellation, the cancellation policy) and may refuse
 * by returning `null`.
 */
const TRANSITION_TABLE = Object.freeze({
  // The checkout stores the booking in its initial state and hands it over;
  // admission changes nothing about the state.
  [TRANSITION.ADMIT]: {
    from: LIVE_STATUSES,
    target: (status) => status,
  },
  [TRANSITION.CONFIRM]: {
    from: [STATUS.REQUESTED],
    target: (status, booking) =>
      isPriced(booking.priceEur) ? STATUS.PAYMENT_DUE : STATUS.CONFIRMED,
  },
  [TRANSITION.PAY]: {
    from: [STATUS.PAYMENT_DUE],
    target: () => STATUS.CONFIRMED,
  },
  [TRANSITION.CANCEL]: {
    from: LIVE_STATUSES,
    target: (status) =>
      status === STATUS.REQUESTED ? STATUS.REJECTED : STATUS.CANCELLED,
  },
  [TRANSITION.REINSTATE]: {
    from: [STATUS.REJECTED, STATUS.CANCELLED],
    target: (status, booking) => {
      if (status === STATUS.REJECTED) {
        return STATUS.REQUESTED;
      }
      const cancelledFrom = booking.cancellationRefund?.cancelledFrom;
      return CANCELLED_FROM_STATUSES.includes(cancelledFrom)
        ? cancelledFrom
        : null;
    },
  },
  [TRANSITION.AMEND]: {
    from: STATUSES,
    target: (status) => status,
  },
  [TRANSITION.REQUEST_CANCEL]: {
    from: LIVE_STATUSES,
    target: (status, booking) =>
      booking.cancellationPolicy?.userCancellable === true ? status : null,
  },
  // A withdrawal cannot be taken back: no transition leaves `withdrawn`.
  [TRANSITION.ACCEPT_WITHDRAWAL]: {
    from: WITHDRAWN_FROM_STATUSES,
    target: () => STATUS.WITHDRAWN,
  },
});

/**
 * The state a booking is in after a transition, or a guard error.
 *
 * @param {string} status The state the booking is in
 * @param {string} transition One of TRANSITIONS
 * @param {{ id?: string, priceEur?: number, cancellationRefund?: { cancelledFrom?: string }, cancellationPolicy?: { userCancellable?: boolean } }} [booking]
 *   The booking, read for what the transition depends on
 * @param {{ onlyFrom?: string|null }} [options] `onlyFrom` allows the
 *   transition from this one state, for a caller who may end nothing else
 * @returns {string} The state the transition lands on
 * @throws {ConflictError} `invalid_transition` with `{ bookingId, status, transition }`
 */
function nextState(status, transition, booking = {}, { onlyFrom = null } = {}) {
  const row = TRANSITION_TABLE[transition];
  if (!row) {
    throw new Error(`booking-state: unknown transition ${transition}`);
  }
  if (!row.from.includes(status) || (onlyFrom && status !== onlyFrom)) {
    throw invalidTransition(status, transition, booking);
  }

  const target = row.target(status, booking);
  if (!target) {
    throw invalidTransition(status, transition, booking);
  }
  return target;
}

const FLAGS = Object.freeze(["isCommitted", "isPayed", "isRejected"]);

/**
 * Whether a body speaks in flags at all: at least one of the three is
 * present. A body without them says "state unchanged" (spec part 1,
 * section 6, booking strand ticket 1); one with any of them reads the
 * missing ones as false (`normalizeFlags`).
 *
 * @param {{ isCommitted?: boolean, isPayed?: boolean, isRejected?: boolean }} [body]
 * @returns {boolean}
 */
function carriesFlags(body = {}) {
  return FLAGS.some((flag) => body[flag] !== undefined);
}

/**
 * The three flags as booleans, missing ones read as false.
 *
 * @param {{ isCommitted?: boolean, isPayed?: boolean, isRejected?: boolean }} [flags]
 * @returns {{ isCommitted: boolean, isPayed: boolean, isRejected: boolean }}
 */
function normalizeFlags(flags = {}) {
  return {
    isCommitted: Boolean(flags.isCommitted),
    isPayed: Boolean(flags.isPayed),
    isRejected: Boolean(flags.isRejected),
  };
}

/**
 * The three flags a state derives to (spec part 1, 3.2). `isPayed` reads
 * as "nothing left to pay", the meaning the checkout gives it today: a
 * free booking carries it in every state and a priced one once confirmed,
 * so the readers that grant access or issue documents on it keep treating
 * free bookings as they do. Deviation from the spec's table, which reads
 * `priceEur > 0` at `confirmed` and nothing at all at `requested`;
 * recorded at ticket 2.
 *
 * @param {string} status The booking state
 * @param {number} priceEur The booking's price
 * @param {string} [cancelledFrom] The state a cancelled or withdrawn booking
 *   left
 * @returns {{ isCommitted: boolean, isPayed: boolean, isRejected: boolean }}
 */
function flagsFromStatus(status, priceEur, cancelledFrom) {
  const free = !isPriced(priceEur);

  switch (status) {
    case STATUS.REQUESTED:
      return { isCommitted: false, isPayed: free, isRejected: false };
    case STATUS.PAYMENT_DUE:
      return { isCommitted: true, isPayed: false, isRejected: false };
    case STATUS.CONFIRMED:
      return { isCommitted: true, isPayed: true, isRejected: false };
    case STATUS.REJECTED:
      return { isCommitted: false, isPayed: free, isRejected: true };
    case STATUS.CANCELLED:
      return {
        isCommitted: true,
        isPayed: free || cancelledFrom === STATUS.CONFIRMED,
        isRejected: true,
      };
    // Read back from flags, a withdrawn booking is a rejected or cancelled
    // one: the flags have no word for it.
    case STATUS.WITHDRAWN:
      return {
        isCommitted: cancelledFrom !== STATUS.REQUESTED,
        isPayed: free || cancelledFrom === STATUS.CONFIRMED,
        isRejected: true,
      };
    default:
      throw new Error(`booking-state: unknown booking status ${status}`);
  }
}

/**
 * The state a cancelled booking was cancelled from, read off today's flags
 * (spec part 1, 3.3): confirmed where paid or free, else payment_due.
 *
 * @param {{ isPayed?: boolean }} flags
 * @param {number} priceEur The booking's price
 * @returns {string} `confirmed` or `payment_due`
 */
function cancelledFromFlags(flags, priceEur) {
  return Boolean(flags.isPayed) || !isPriced(priceEur)
    ? STATUS.CONFIRMED
    : STATUS.PAYMENT_DUE;
}

/**
 * Whether the flags say "paid, but never confirmed" of a priced booking: a
 * combination the state model does not have. A free booking carries
 * `isPayed` from the checkout on whatever its state, so there it says
 * nothing.
 *
 * @param {{ isCommitted?: boolean, isPayed?: boolean, isRejected?: boolean }} flags
 * @param {number} priceEur The booking's price
 * @returns {boolean}
 */
function isImpossibleFlagCombination(flags, priceEur) {
  const { isCommitted, isPayed, isRejected } = normalizeFlags(flags);
  return isPayed && !isCommitted && !isRejected && isPriced(priceEur);
}

/**
 * The state today's three flags stand for (spec part 1, 3.3). The impossible
 * combination "paid but never confirmed" reads as confirmed: the payment is
 * the stronger statement.
 *
 * @param {{ isCommitted?: boolean, isPayed?: boolean, isRejected?: boolean }} flags
 * @param {number} priceEur The booking's price
 * @returns {string} One of STATUSES
 */
function statusFromFlags(flags, priceEur) {
  const { isCommitted, isPayed, isRejected } = normalizeFlags(flags);

  if (isRejected) {
    return isCommitted ? STATUS.CANCELLED : STATUS.REJECTED;
  }
  if (isImpossibleFlagCombination(flags, priceEur)) {
    return STATUS.CONFIRMED;
  }
  if (!isCommitted) {
    return STATUS.REQUESTED;
  }
  if (isPriced(priceEur) && !isPayed) {
    return STATUS.PAYMENT_DUE;
  }
  return STATUS.CONFIRMED;
}

/**
 * The members of a group that count for it (ticket 1559): all but the
 * withdrawn ones - a date withdrawn on its own leaves the series, the
 * others stay payable and cancellable without it. Where every member is
 * withdrawn, all of them, so that the guard names the state.
 *
 * @template {{ status: string }} T
 * @param {T[]} bookings The members
 * @returns {T[]}
 */
function countingMembersOf(bookings) {
  const counting = bookings.filter(
    (booking) => booking.status !== STATUS.WITHDRAWN,
  );
  return counting.length > 0 ? counting : bookings;
}

/**
 * The state the members of a group share (glossary "Gruppenzustand"), the
 * state of most members - of a tie the one the first of them is in - and
 * the ids of the members that deviate from it, so a single outlier is
 * named even when it is the first. A withdrawn member does not count
 * (`countingMembersOf`). The guard of the group lifecycle and the
 * consistency check in front of it compare alike.
 *
 * @param {{ id: string, status: string }[]} members The members
 * @returns {{ status: string, deviating: string[] }}
 */
function groupStateOf(members) {
  const bookings = countingMembersOf(members);
  const counts = new Map();
  for (const booking of bookings) {
    counts.set(booking.status, (counts.get(booking.status) ?? 0) + 1);
  }
  // A Map keeps the order of first appearance, and only a larger count
  // replaces the leader: of a tie the state met first stays.
  let status = bookings[0].status;
  for (const [candidate, count] of counts) {
    if (count > counts.get(status)) status = candidate;
  }
  const deviating = bookings
    .filter((booking) => booking.status !== status)
    .map((booking) => booking.id);
  return { status, deviating };
}

module.exports = {
  STATUS,
  STATUSES,
  LIVE_STATUSES,
  CANCELLED_FROM_STATUSES,
  WITHDRAWN_FROM_STATUSES,
  TRANSITION,
  TRANSITIONS,
  TRANSITION_TABLE,
  TRIGGER,
  TRIGGERS,
  nextState,
  carriesFlags,
  normalizeFlags,
  flagsFromStatus,
  cancelledFromFlags,
  statusFromFlags,
  isImpossibleFlagCombination,
  countingMembersOf,
  groupStateOf,
};

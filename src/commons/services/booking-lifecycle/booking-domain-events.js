/**
 * The domain events of the booking lifecycle (glossary "Fachereignis"):
 * which transition announces what, read off the state the booking lands
 * in.
 *
 *   admit             → requested                 booking.requested
 *   admit             → payment_due | confirmed   booking.committed
 *   confirm           → payment_due | confirmed   booking.committed
 *   cancel            → rejected                  booking.rejected
 *   cancel            → cancelled                 booking.cancelled
 *
 * `committed` is the booking becoming binding, paid or not - the flag
 * `isCommitted`. The other transitions announce nothing yet: `pay` (the
 * booking was committed before), `reinstate`, `amend`, `requestCancel`,
 * `acceptWithdrawal` and the deletion each need a type of their own in
 * the catalogue.
 *
 * A group announces per member: the resource of every event is a booking,
 * `related.groupBookingId` names the group.
 */

const { STATUS, TRANSITION } = require("./booking-state");
const { PHASE, step } = require("./pipeline");

const COMMITTED = Object.freeze({
  [STATUS.PAYMENT_DUE]: "booking.committed",
  [STATUS.CONFIRMED]: "booking.committed",
});

/** The type per transition and state landed in. */
const DOMAIN_EVENT = Object.freeze({
  [TRANSITION.ADMIT]: Object.freeze({
    [STATUS.REQUESTED]: "booking.requested",
    ...COMMITTED,
  }),
  [TRANSITION.CONFIRM]: COMMITTED,
  [TRANSITION.CANCEL]: Object.freeze({
    [STATUS.REJECTED]: "booking.rejected",
    [STATUS.CANCELLED]: "booking.cancelled",
  }),
});

/**
 * @param {string} transition
 * @param {string} status The state the booking is in after the transition
 * @returns {string|null} The type to announce, null for none
 */
function domainEventOf(transition, status) {
  return DOMAIN_EVENT[transition]?.[status] ?? null;
}

/** The ids of the bookables a booking books, each once. */
function bookableIdsOf(booking) {
  return [
    ...new Set(
      (booking.bookableItems || [])
        .map((item) => item?.bookableId)
        .filter((id) => typeof id === "string" && id.length > 0),
    ),
  ];
}

/**
 * The announcements of a transition as steps of the notify phase, one per
 * booking, ahead of the workflow event and the mails: a workflow action
 * that sets off a further transition announces after this one. A
 * lifecycle built without the adapter announces nothing; a transition
 * without a type declares the step and skips it.
 *
 * @param {Object|undefined} domainEvents The adapter of the seam
 * @param {string} transition
 * @param {Object[]} bookings The bookings the transition works on
 * @param {{ groupBookingId?: string|null }} [options] The group, for a
 *   transition of a group; its rows carry the member's id
 * @returns {Object[]} The steps
 */
function announceEach(
  domainEvents,
  transition,
  bookings,
  { groupBookingId = null } = {},
) {
  if (!domainEvents || !DOMAIN_EVENT[transition]) {
    return [];
  }
  return bookings.map((booking) =>
    step(
      PHASE.NOTIFY,
      "domainEvents",
      "publish",
      () =>
        domainEvents.publish({
          type: domainEventOf(transition, booking.status),
          tenantId: booking.tenantId,
          resource: { type: "booking", id: booking.id },
          related: {
            groupBookingId,
            bookableIds: bookableIdsOf(booking),
          },
        }),
      {
        ...(groupBookingId ? { bookingId: booking.id } : {}),
        when: () => domainEventOf(transition, booking.status) !== null,
      },
    ),
  );
}

module.exports = { DOMAIN_EVENT, domainEventOf, announceEach };

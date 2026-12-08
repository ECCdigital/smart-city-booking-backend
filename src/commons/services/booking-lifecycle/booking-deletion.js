/**
 * The deletion of a booking (spec part 1, section 8.3; part 1, 10.4): the
 * hard delete of the administration, not a lifecycle transition - a
 * deleted booking has no state to move to. It runs over the same seam as
 * the transitions: the access is taken back, the booking documents are
 * removed (a document that outlived its booking would be unreachable and
 * undeletable, nobody could grant access to it), then the booking is
 * removed from the store. Every step runs; the first that throws stops
 * the deletion, the booking stands for another attempt. A deletion done
 * writes `booking.delete` with the staff member who asked for it.
 *
 * `createBookingDeletion(adapters)` builds an instance over any adapters;
 * the default instance below runs over the production adapters.
 */

const { NotFoundError, ConflictError } = require("../../../errors/BaseError");
const { STATUS } = require("./booking-state");
const { logIntervention } = require("./booking-log");

/**
 * Whether deleting `booking` takes the administration's explicit
 * confirmation: a confirmed booking, and a paid one (`isPayed` with a
 * price above 0 EUR), also once cancelled or withdrawn.
 *
 * @param {Object} booking
 * @returns {boolean}
 */
function requiresConfirmation(booking) {
  return (
    booking?.status === STATUS.CONFIRMED ||
    (Boolean(booking?.isPayed) && Number(booking?.priceEur) > 0)
  );
}

/**
 * Refuses the deletion of `bookings` unless it was confirmed, where one of
 * them requires it - a series is checked as a whole, before anything is
 * deleted.
 *
 * @param {Object[]} bookings The bookings to be deleted
 * @param {boolean} confirmed The confirmation of the request
 * @throws {ConflictError} `confirmation_required`, naming the bookings
 */
function assertDeletionConfirmed(bookings, confirmed) {
  if (confirmed) return;
  const bookingIds = bookings.filter(requiresConfirmation).map((b) => b.id);
  if (bookingIds.length > 0) {
    throw new ConflictError("confirmation_required", { bookingIds });
  }
}

/**
 * @param {Object} adapters The seam (spec part 2, section 10)
 * @param {Object} adapters.store
 * @param {Object} adapters.access
 * @param {Object} adapters.documents
 */
function createBookingDeletion({ store, access, documents }) {
  /**
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ actorId?: string|null, groupBookingId?: string|null }} [by]
   *   The staff member, and the group the booking goes with
   * @returns {Promise<void>}
   * @throws {NotFoundError} `booking_not_found`
   */
  async function remove(
    tenantId,
    bookingId,
    { actorId = null, groupBookingId = null } = {},
  ) {
    const booking = await store.get(tenantId, bookingId);
    if (!booking) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }

    await access.revoke(tenantId, bookingId);
    await documents.remove({ tenantId, booking });
    await store.remove(tenantId, bookingId);
    logIntervention("booking.delete", {
      tenantId,
      bookingIds: [bookingId],
      groupBookingId,
      actorId,
      result: "ok",
    });
  }

  /**
   * Deletes one booking on its own, not with its series: it also leaves
   * the series, which goes once no member is left, so a later delete of
   * the series does not trip over the missing booking.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ actorId?: string|null }} [by] The staff member
   * @returns {Promise<void>}
   * @throws {NotFoundError} `booking_not_found`
   */
  async function removeAlone(tenantId, bookingId, by = {}) {
    await remove(tenantId, bookingId, by);
    await store.leaveGroup(tenantId, bookingId);
  }

  return { remove, removeAlone };
}

/** The deletion over the production adapters. */
const bookingDeletion = createBookingDeletion(require("./adapters"));

module.exports = {
  createBookingDeletion,
  bookingDeletion,
  requiresConfirmation,
  assertDeletionConfirmed,
};

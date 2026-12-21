/**
 * The store adapter of the booking lifecycle seam: `BookingManager` behind
 * the interface the lifecycle speaks (spec part 2, sections 5 and 10).
 *
 * `save` is the conditional write: it writes only where the stored booking
 * is in `expectStatus` and answers the document as it was before, the
 * snapshot an abort restores with `restore`. Where the write finds no
 * match, the state is read and the guard's `ConflictError
 * invalid_transition` raised with it, so two transitions racing for one
 * booking end with exactly one state change.
 */

const BookingManager = require("../../../data-managers/booking-manager");
const GroupBookingManager = require("../../../data-managers/group-booking-manager");
const TenantManager = require("../../../data-managers/tenant-manager");
const {
  ConflictError,
  NotFoundError,
} = require("../../../../errors/BaseError");
const { DOMAIN } = require("../../authorization/reach");

const store = {
  /**
   * @param {string} tenantId
   * @param {string} bookingId
   * @returns {Promise<Object|null>} The booking, or null
   */
  async get(tenantId, bookingId) {
    return await BookingManager.getBooking(bookingId, tenantId, DOMAIN);
  },

  /**
   * @param {string} tenantId
   * @param {string[]} bookingIds
   * @returns {Promise<Object[]>} The bookings found
   */
  async getMany(tenantId, bookingIds) {
    return await BookingManager.getBookings(tenantId, bookingIds, DOMAIN);
  },

  /**
   * The tenant a booking belongs to, for what a transition reads off it
   * (the refund tiers of a cancellation).
   *
   * @param {string} tenantId
   * @returns {Promise<Object|null>} The tenant, or null
   */
  async getTenant(tenantId) {
    return await TenantManager.getTenant(tenantId, DOMAIN);
  },

  /**
   * The group a group transition works on, without its members: the
   * lifecycle reads those with `getMany`.
   *
   * @param {string} tenantId
   * @param {string} groupBookingId
   * @returns {Promise<Object|null>} The group booking, or null
   */
  async getGroup(tenantId, groupBookingId) {
    return await GroupBookingManager.getGroupBooking(
      tenantId,
      groupBookingId,
      false,
      DOMAIN,
    );
  },

  /**
   * @param {Object} booking The booking to store
   * @param {{ expectStatus: string, transition: string, unset?: string[], writeHooks?: boolean, hook?: { push?: Object, pull?: Object, replace?: Object, add?: Object, conflict?: string }, expectHook?: { type: string, id: string|null, conflict: string }, pendingRun?: string }} options
   *   The state the stored booking must be in, the transition for the guard
   *   error, fields the write removes from the document and whether it
   *   writes the hooks, which else stay as stored; or, with
   *   `hook`, the one hook written instead of the booking
   *   (`BookingManager.storeBookingIfStatus`) and the code of the conflict
   *   where the booking is in its state but the hook does not fit - a
   *   `replace` or an `add` always fits and names none; or, with
   *   `expectHook`, the hook the stored booking must carry for the write and
   *   the code of the conflict where it carries another; with `pendingRun`
   *   the run of a cancellation that may still be taken back
   * @returns {Promise<Object>} The document as it was before the write
   * @throws {ConflictError} `invalid_transition` where the booking is in
   *   another state, `hook.conflict` or `expectHook.conflict` where the
   *   hook does not fit
   * @throws {NotFoundError} `booking_not_found` where the booking is gone
   */
  async save(
    booking,
    {
      expectStatus,
      transition,
      unset = [],
      writeHooks = false,
      hook,
      expectHook,
      pendingRun,
    } = {},
  ) {
    if (!expectStatus) {
      throw new Error(
        "booking-lifecycle: store.save needs expectStatus, the state the booking is written from",
      );
    }
    const previous = await BookingManager.storeBookingIfStatus(
      booking,
      expectStatus,
      hook
        ? { hook }
        : {
            unset,
            ...(writeHooks && { writeHooks }),
            ...(expectHook && { expectHook }),
            ...(pendingRun && { pendingRun }),
          },
    );
    if (previous) {
      return previous;
    }

    const current = await BookingManager.getBooking(
      booking.id,
      booking.tenantId,
      DOMAIN,
    );
    if (!current) {
      throw new NotFoundError("booking_not_found", { bookingId: booking.id });
    }
    const fit = hook || expectHook;
    if (fit?.conflict && current.status === expectStatus) {
      throw new ConflictError(fit.conflict, { bookingId: booking.id });
    }
    throw new ConflictError("invalid_transition", {
      bookingId: booking.id,
      status: current.status,
      transition,
    });
  },

  /**
   * Removes a booking for good (`booking-deletion.js`).
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @returns {Promise<void>}
   */
  async remove(tenantId, bookingId) {
    await BookingManager.removeBooking(bookingId, tenantId);
  },

  /**
   * Notes that the payment link went to the booker of the bookings.
   *
   * @param {string} tenantId
   * @param {string[]} bookingIds
   * @param {number} sentAt
   * @returns {Promise<void>}
   */
  async stampPaymentLinkSent(tenantId, bookingIds, sentAt) {
    await BookingManager.setPaymentLinkSentAt(tenantId, bookingIds, sentAt);
  },

  /**
   * Takes a booking out of the series it belongs to, and removes the series
   * once it has no member left (`booking-deletion.js`). Whether it is empty
   * is decided by the write, not by the series read before, so the last
   * members deleted at the same time remove it too.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @returns {Promise<void>}
   */
  async leaveGroup(tenantId, bookingId) {
    const group = await GroupBookingManager.getGroupBookingByBookingId(
      tenantId,
      bookingId,
      false,
      DOMAIN,
    );
    if (!group) return;
    await GroupBookingManager.removeBookingFromGroup(
      tenantId,
      group.id,
      bookingId,
    );
    await GroupBookingManager.deleteGroupBookingIfEmpty(tenantId, group.id);
  },

  /**
   * Puts a previous document back as a whole or, with the `cancellation` a
   * `save` with `pendingRun` wrote, takes back that cancellation alone, where
   * the booking still carries it; what else changed since stays.
   *
   * @param {Object} previous What `save` answered
   * @param {{ cancellation?: { booking: Object, run: string } }} [options]
   *   The booking saved and its `pendingRun`
   * @returns {Promise<boolean>} Whether there was something to take back
   */
  async restore(previous, { cancellation } = {}) {
    if (cancellation) {
      const { booking, run } = cancellation;
      return await BookingManager.takeBackCancellation(previous, booking, run);
    }
    await BookingManager.replaceBooking(previous);
    return true;
  },

  /**
   * Notes that the cancellation `run` is written at all its bookings:
   * nothing takes it back any more.
   *
   * @param {string} tenantId
   * @param {string[]} bookingIds
   * @param {string} run
   * @returns {Promise<void>}
   */
  async settleCancellation(tenantId, bookingIds, run) {
    await BookingManager.settleCancellation(tenantId, bookingIds, run);
  },

  /**
   * Puts the cancellation request that is written at all its bookings in
   * place of every older one there.
   *
   * @param {string} tenantId
   * @param {string[]} bookingIds
   * @param {Object} hook The request
   * @returns {Promise<void>}
   */
  async settleCancellationRequest(tenantId, bookingIds, hook) {
    await BookingManager.settleCancellationRequest(tenantId, bookingIds, hook);
  },

  /**
   * Takes back the one hook a `save` with `hook.add` wrote, where the
   * booking still carries it; what else changed since stays.
   *
   * @param {Object} previous What `save` answered
   * @param {Object} hook The hook it wrote
   * @returns {Promise<boolean>} Whether the booking still carried it
   */
  async takeBackHook(previous, hook) {
    return await BookingManager.takeBackHook(previous, hook);
  },
};

module.exports = store;

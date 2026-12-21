const GroupBookingModel = require("./models/groupBookingModel");
const { GroupBooking } = require("../entities/groupBooking/groupBooking");
const { ownCondition } = require("../services/authorization/reach");
const { REACH } = require("../services/authorization/policy");

/**
 * The condition of a reach on the group bookings (ADR 0002). Under `public` there
 * is none: what the public sees of them is the handler's projection
 * (nothing yet: no public route lists them), so the manager reads the tenant's records whole and the
 * handler shapes them - the offers alone have their projection in the
 * manager (ADR 0003).
 */
const condition = (scope) =>
  scope?.reach === REACH.PUBLIC ? {} : ownCondition("groupBooking", scope);

/**
 * The entity of a document as a reach sees it: under `own` - the booker
 * reading their group - the populated members come without the refund
 * state (glossary "Erstattungsstand"), which is the administration's.
 */
function toEntity(rawGroupBooking, scope) {
  const groupBooking = rawGroupBooking.toEntity();
  if (scope?.reach === REACH.OWN) {
    groupBooking.bookings.forEach((booking) => booking.hideRefundState());
  }
  return groupBooking;
}

class GroupBookingManager {
  /**
   * Get all group bookings for a tenant
   * @param {string} tenantId Tenant ID
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<GroupBooking[]>} Array of group bookings
   */
  static async getGroupBookings(tenantId, scope) {
    const rawGroupBookings = await GroupBookingModel.find({
      tenantId: tenantId,
      ...condition(scope),
    });
    return rawGroupBookings.map((doc) => doc.toEntity());
  }

  /**
   * Get a specific group booking
   * @param {string} tenantId Tenant ID
   * @param {string} groupBookingId Group booking ID
   * @param {boolean} populate Whether to populate bookings
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<GroupBooking|null>} Group booking or null
   */
  static async getGroupBooking(
    tenantId,
    groupBookingId,
    populate = false,
    scope,
  ) {
    let query = GroupBookingModel.findOne({
      tenantId: tenantId,
      id: groupBookingId,
      ...condition(scope),
    });

    if (populate) {
      query = query.populate("bookings");
    }

    const rawGroupBooking = await query.exec();

    return rawGroupBooking ? toEntity(rawGroupBooking, scope) : null;
  }

  /**
   * Get populated group booking (convenience method)
   * @param {string} tenantId Tenant ID
   * @param {string} groupBookingId Group booking ID
   * @param {{reach: string, userId?: string|null}} scope As of `getGroupBooking`
   * @returns {Promise<GroupBooking|null>} Populated group booking or null
   */
  static async getPopulatedGroupBooking(tenantId, groupBookingId, scope) {
    return await this.getGroupBooking(tenantId, groupBookingId, true, scope);
  }

  /**
   * The group a decision is asked for (commit, reject), populated, within
   * the reach of the route. Under `own` the group is the user's when
   * every member is a request for bookables assigned to them
   * (`BookingManager.getBookingToDecide`) - one member outside, and the
   * whole group is; the booker's own group is not asked. Every other
   * reach as of `getGroupBooking`.
   * @param {string} tenantId Tenant ID
   * @param {string} groupBookingId Group booking ID
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002); none is a programming error
   * @param {Object} [options]
   * @param {boolean} [options.decided=false] Reads the group back after
   *   its decision: the members need not be requests any more
   * @returns {Promise<GroupBooking|null>} Populated group booking or null
   */
  static async getGroupBookingToDecide(
    tenantId,
    groupBookingId,
    scope,
    { decided = false } = {},
  ) {
    if (scope?.reach !== REACH.OWN) {
      return this.getGroupBooking(tenantId, groupBookingId, true, scope);
    }
    const rawGroupBooking = await GroupBookingModel.findOne({
      tenantId: tenantId,
      id: groupBookingId,
    })
      .populate("bookings")
      .exec();
    if (!rawGroupBooking) {
      return null;
    }
    const memberIds = [...new Set(rawGroupBooking.bookingIds || [])];
    // The booking manager's requires reach far into the services; this
    // one waits until the module is whole.
    const BookingManager = require("./booking-manager");
    const within = await BookingManager.countBookingsToDecide(
      tenantId,
      memberIds,
      scope,
      { decided },
    );
    return memberIds.length > 0 && within === memberIds.length
      ? toEntity(rawGroupBooking, scope)
      : null;
  }

  /**
   * Get group booking by booking ID
   * @param {string} tenantId Tenant ID
   * @param {string} bookingId Booking ID
   * @param {boolean} populate Whether to populate bookings
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<GroupBooking|null>} Group booking or null
   */
  static async getGroupBookingByBookingId(
    tenantId,
    bookingId,
    populate = false,
    scope,
  ) {
    let query = GroupBookingModel.findOne({
      tenantId: tenantId,
      bookingIds: bookingId,
      ...condition(scope),
    });

    if (populate) {
      query = query.populate("bookings");
    }

    const rawGroupBooking = await query.exec();
    return rawGroupBooking ? toEntity(rawGroupBooking, scope) : null;
  }

  /**
   * Store a group booking (create or update)
   * @param {GroupBooking|Object} groupBooking Group booking to store
   * @returns {Promise<GroupBooking>} The stored group booking
   */
  static async storeGroupBooking(groupBooking) {
    // Ensure we have a GroupBooking entity
    const groupBookingEntity =
      groupBooking instanceof GroupBooking
        ? groupBooking
        : new GroupBooking(groupBooking);

    groupBookingEntity.validate();

    await GroupBookingModel.updateOne(
      { id: groupBookingEntity.id, tenantId: groupBookingEntity.tenantId },
      groupBookingEntity,
      { upsert: true },
    );

    return groupBookingEntity;
  }

  /**
   * Update fields of a group booking and read it back
   * @param {string} tenantID Tenant ID
   * @param {string} gID Group booking ID
   * @param {Object} groupBooking The fields to set
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   group is read back under, as of `getGroupBooking`
   * @returns {Promise<GroupBooking|null>} The updated group booking
   */
  static async updateGroupBooking(tenantID, gID, groupBooking, scope) {
    if (!gID || !tenantID) {
      throw new Error("id and tenantId are required");
    }

    if (Object.keys(groupBooking).length === 0) {
      throw new Error("No fields provided for update");
    }

    const result = await GroupBookingModel.updateOne(
      { id: gID, tenantId: tenantID },
      groupBooking,
    );

    if (result.matchedCount === 0) {
      throw new Error("Group booking not found");
    }

    return await this.getGroupBooking(tenantID, gID, false, scope);
  }

  /**
   * Delete a group booking
   * @param {string} tenantId Tenant ID
   * @param {string} groupBookingId Group booking ID
   * @returns {Promise<void>}
   */
  static async deleteGroupBooking(tenantId, groupBookingId) {
    const result = await GroupBookingModel.deleteOne({
      tenantId: tenantId,
      id: groupBookingId,
    });

    if (result.deletedCount === 0) {
      throw new Error("Group booking not found");
    }
  }

  /**
   * Delete a group booking only where it has no member left. The condition
   * is part of the write, so of requests that each took a member out, the
   * one that sees the series empty deletes it, whatever they read before.
   * @param {string} tenantId Tenant ID
   * @param {string} groupBookingId Group booking ID
   * @returns {Promise<boolean>} Whether the group booking was deleted
   */
  static async deleteGroupBookingIfEmpty(tenantId, groupBookingId) {
    const result = await GroupBookingModel.deleteOne({
      tenantId: tenantId,
      id: groupBookingId,
      bookingIds: { $size: 0 },
    });
    return result.deletedCount > 0;
  }

  /**
   * Add booking ID to group booking
   * @param {string} tenantId Tenant ID
   * @param {string} groupBookingId Group booking ID
   * @param {string} bookingId Booking ID to add
   * @returns {Promise<void>}
   */
  static async addBookingToGroup(tenantId, groupBookingId, bookingId) {
    await GroupBookingModel.updateOne(
      { tenantId: tenantId, id: groupBookingId },
      { $addToSet: { bookingIds: bookingId } },
    );
  }

  /**
   * Remove booking ID from group booking
   * @param {string} tenantId Tenant ID
   * @param {string} groupBookingId Group booking ID
   * @param {string} bookingId Booking ID to remove
   * @returns {Promise<void>}
   */
  static async removeBookingFromGroup(tenantId, groupBookingId, bookingId) {
    await GroupBookingModel.updateOne(
      { tenantId: tenantId, id: groupBookingId },
      { $pull: { bookingIds: bookingId } },
    );
  }

  /**
   * Get group bookings by multiple booking IDs
   * @param {string} tenantId Tenant ID
   * @param {string[]} bookingIds Array of booking IDs
   * @param {boolean} populate Whether to populate bookings
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002); none is a programming error
   * @returns {Promise<GroupBooking[]>} Array of group bookings
   */
  static async getGroupBookingsByBookingIds(
    tenantId,
    bookingIds,
    populate = false,
    scope,
  ) {
    let query = GroupBookingModel.find({
      tenantId: tenantId,
      bookingIds: { $in: bookingIds },
      ...condition(scope),
    });

    if (populate) {
      query = query.populate("bookings");
    }

    const rawGroupBookings = await query.exec();
    return rawGroupBookings.map((doc) => toEntity(doc, scope));
  }

  static async reassignUserReferences(
    previousUserId,
    newUserId,
    session = null,
  ) {
    const options = session ? { session } : {};

    await GroupBookingModel.updateMany(
      { assignedUserId: previousUserId },
      { $set: { assignedUserId: newUserId } },
      options,
    );

    await GroupBookingModel.updateMany(
      { mail: previousUserId },
      { $set: { mail: newUserId } },
      options,
    );
  }
}

module.exports = GroupBookingManager;

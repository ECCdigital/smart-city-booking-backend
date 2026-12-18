/**
 * Deleting the last members of a series one by one at the same time left
 * the series standing with no member (ECCdigital/tickets#1759): each
 * request decided on the series it had read before taking its member out.
 * A series is stored with its members and never empty otherwise, so one
 * without a member is such a leftover and goes. Without one, nothing
 * happens.
 */
module.exports = {
  name: "18-12-2026-remove-empty-group-bookings",

  up: async function (mongoose) {
    const GroupBooking = mongoose.model("GroupBooking");

    await GroupBooking.deleteMany({ bookingIds: { $size: 0 } });
  },

  down: async function () {
    // Not reversible: an empty series holds nothing to restore.
  },
};

const mongoose = require("mongoose");
const { bookingSchemaDefinition } = require("../../schemas/bookingSchema");
const { Schema } = mongoose;

const BookingSchema = new Schema(bookingSchemaDefinition);

BookingSchema.index(
  { tenantId: 1, timeBegin: -1 },
  { name: "tenantId_1_timeBegin_-1" },
);
BookingSchema.index(
  { tenantId: 1, assignedUserId: 1 },
  { name: "tenantId_1_assignedUserId_1" },
);
BookingSchema.index(
  { tenantId: 1, "bookableItems.bookableId": 1 },
  { name: "tenant_bookableItems_bookableId" },
);
BookingSchema.index({ tenantId: 1, id: 1 }, { name: "tenantId_1_id_1" });
BookingSchema.index(
  { tenantId: 1, timeCreated: -1 },
  { name: "tenantId_1_timeCreated_-1" },
);
BookingSchema.index(
  { tenantId: 1, timePaid: -1 },
  {
    name: "tenantId_1_timePaid_-1_paid_not_rejected",
    partialFilterExpression: { isPayed: true, isRejected: false },
  },
);
BookingSchema.index(
  { tenantId: 1, "cancellationRefund.cancelledAt": -1 },
  {
    name: "tenantId_1_cancellationRefund_cancelledAt_-1",
    partialFilterExpression: { isRejected: true },
  },
);
// The open refunds (glossary "Erstattungsstand"): the list filter of a
// tenant and the rule that mails them, which reads across tenants.
BookingSchema.index(
  { "cancellationRefund.refundState": 1, tenantId: 1 },
  {
    name: "cancellationRefund_refundState_1_tenantId_1",
    partialFilterExpression: {
      "cancellationRefund.refundState": { $exists: true },
    },
  },
);
// The link of a series' cancellation request names one date, which may be
// gone or no longer carry it: the others are found by the hook.
BookingSchema.index(
  { "hooks.id": 1 },
  {
    name: "hooks_id_1",
    partialFilterExpression: { "hooks.id": { $exists: true } },
  },
);

BookingSchema.pre(
  "deleteOne",
  { document: false, query: true },
  async function (next) {
    const filter = this.getFilter();
    const booking = await mongoose.models.Booking.findOne(filter);

    if (booking) {
      await mongoose.models.GroupBooking.updateMany(
        { bookingIds: booking.id },
        { $pull: { bookingIds: booking.id } },
      );
    }

    next();
  },
);

BookingSchema.methods.toEntity = function () {
  const { Booking } = require("../../entities/booking/booking");
  return new Booking(this.toObject());
};

module.exports =
  mongoose.models.Booking || mongoose.model("Booking", BookingSchema);

const mongoose = require("mongoose");
const {
  domainEventSchemaDefinition,
} = require("../../schemas/domainEventSchema");

const { Schema } = mongoose;

const DomainEventSchema = new Schema(domainEventSchemaDefinition, {
  versionKey: false,
});

// The delivery asks for the pending rows that are due, oldest first.
DomainEventSchema.index({ "webhook.status": 1, "webhook.nextAttemptAt": 1 });
// The retention: a row goes once its `expiresAt` has passed.
DomainEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports =
  mongoose.models.DomainEvent ||
  mongoose.model("DomainEvent", DomainEventSchema);

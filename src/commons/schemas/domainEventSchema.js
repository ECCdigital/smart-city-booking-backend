/** The delivery state of a domain event at the tenant's webhooks. */
const WEBHOOK_DELIVERY_STATUS = Object.freeze({
  PENDING: "pending",
  DONE: "done",
  ABANDONED: "abandoned",
});

/**
 * One announced domain event (glossary "Fachereignis"): what happened to
 * which resource of which tenant, in ids alone. `publish`
 * (`domain-event-publisher.js`) writes it once; the announcement itself -
 * `id` to `occurredAt` - is never rewritten.
 *
 * `webhook` is the state of the one consumer there is, the delivery to the
 * tenant's webhooks (`webhook-delivery-service.js`): `nextAttemptAt` is
 * when the next attempt is due, `claimedUntil` the lease of the attempt at
 * work, `recipients` the webhooks the event is for, fixed at its first
 * attempt, `deliveries` the webhooks that have answered 2xx, so a retry
 * leaves them out.
 *
 * `expiresAt` is the retention: the TTL index of the model removes the row
 * once it has passed, delivered or not.
 */
const domainEventSchemaDefinition = {
  id: { type: String, required: true, unique: true },
  type: { type: String, required: true },
  tenantId: { type: String, required: true },
  resource: {
    type: { type: String, required: true },
    id: { type: String, required: true },
  },
  related: { type: Object, default: () => ({}) },
  occurredAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  webhook: {
    status: {
      type: String,
      enum: Object.values(WEBHOOK_DELIVERY_STATUS),
      default: WEBHOOK_DELIVERY_STATUS.PENDING,
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, required: true },
    claimedUntil: { type: Date, default: null },
    lastError: { type: String, default: null },
    // Missing until the first attempt; an empty list is an event for nobody.
    recipients: { type: [String], default: undefined },
    deliveries: {
      type: [
        {
          _id: false,
          applicationId: { type: String, required: true },
          deliveredAt: { type: Date, required: true },
        },
      ],
      default: [],
    },
  },
};

module.exports = { domainEventSchemaDefinition, WEBHOOK_DELIVERY_STATUS };

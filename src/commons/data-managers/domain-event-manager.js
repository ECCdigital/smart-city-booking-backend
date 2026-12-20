const DomainEventModel = require("./models/domainEventModel");
const { WEBHOOK_DELIVERY_STATUS } = require("../schemas/domainEventSchema");

/** A row as it is answered: without the store's own field. */
const ROW_FIELDS = { _id: 0 };

/** What ends the claim of an attempt. */
const RELEASED = { "webhook.claimedUntil": null };

/**
 * Data manager of the domain events (glossary "Fachereignis"): records an
 * announcement and keeps what the webhook delivery
 * (`webhook-delivery-service.js`) learns about it. A row is the tenant's:
 * every write after the claim names the tenant with the id. What settles an
 * attempt names its claim too (`claimedUntil`): an attempt that outlived
 * its lease writes nothing over the one that followed.
 */
class DomainEventManager {
  /**
   * Records an announcement, pending and due at once.
   *
   * @param {Object} event
   * @param {string} event.id
   * @param {string} event.type
   * @param {string} event.tenantId
   * @param {{ type: string, id: string }} event.resource
   * @param {Object} event.related
   * @param {Date} event.occurredAt
   * @param {Date} event.expiresAt
   * @returns {Promise<Object>} The stored row as a plain object
   */
  static async record({
    id,
    type,
    tenantId,
    resource,
    related,
    occurredAt,
    expiresAt,
  }) {
    const row = await DomainEventModel.create({
      id,
      type,
      tenantId,
      resource,
      related,
      occurredAt,
      expiresAt,
      webhook: { nextAttemptAt: occurredAt },
    });
    const stored = row.toObject();
    delete stored._id;
    return stored;
  }

  /**
   * Claims a row for one delivery attempt: only a pending row that is due
   * and not under the lease of another attempt is answered, with the lease
   * taken and the attempt counted - in one conditional write, so of two
   * attempts at the same row one gets null.
   *
   * Without an id the oldest due row of any tenant is claimed: the sweep is
   * the one read across tenants, and every row it answers names its own.
   *
   * @param {Object} options
   * @param {string} [options.id] The row to claim; default: the oldest due
   * @param {Date} options.now
   * @param {number} options.leaseMs How long the attempt holds the row
   * @returns {Promise<Object|null>} The claimed row, or null
   */
  static async claimDue({ id, now, leaseMs }) {
    return DomainEventModel.findOneAndUpdate(
      {
        ...(id ? { id } : {}),
        "webhook.status": WEBHOOK_DELIVERY_STATUS.PENDING,
        "webhook.nextAttemptAt": { $lte: now },
        $or: [
          { "webhook.claimedUntil": null },
          { "webhook.claimedUntil": { $lt: now } },
        ],
      },
      {
        $set: { "webhook.claimedUntil": new Date(now.getTime() + leaseMs) },
        $inc: { "webhook.attempts": 1 },
      },
      {
        new: true,
        projection: ROW_FIELDS,
        sort: { "webhook.nextAttemptAt": 1 },
      },
    ).lean();
  }

  /**
   * Keeps which webhooks the event is for.
   *
   * @param {string} tenantId
   * @param {string} id
   * @param {{ recipients: string[], claimedUntil: Date }} fixed The ids of
   *   the webhook applications, and the claim of the attempt
   * @returns {Promise<boolean>} Whether the attempt still holds the row
   */
  static async fixRecipients(tenantId, id, { recipients, claimedUntil }) {
    const { matchedCount } = await DomainEventModel.updateOne(
      { id, tenantId, "webhook.claimedUntil": claimedUntil },
      { $set: { "webhook.recipients": recipients } },
    );
    return matchedCount === 1;
  }

  /**
   * Keeps that one webhook has the event, so a retry leaves it out. True
   * whoever holds the claim by now, so it is kept without naming it.
   *
   * @param {string} tenantId
   * @param {string} id
   * @param {{ applicationId: string, deliveredAt: Date }} delivery
   */
  static async markDelivered(tenantId, id, { applicationId, deliveredAt }) {
    await DomainEventModel.updateOne(
      { id, tenantId },
      { $push: { "webhook.deliveries": { applicationId, deliveredAt } } },
    );
  }

  /**
   * Every webhook the event is for has it: `done`, the claim given back.
   *
   * @param {string} tenantId
   * @param {string} id
   * @param {{ claimedUntil: Date }} attempt The claim of the attempt
   */
  static async markDone(tenantId, id, { claimedUntil }) {
    await DomainEventModel.updateOne(
      { id, tenantId, "webhook.claimedUntil": claimedUntil },
      {
        $set: {
          "webhook.status": WEBHOOK_DELIVERY_STATUS.DONE,
          "webhook.lastError": null,
          ...RELEASED,
        },
      },
    );
  }

  /**
   * The attempt failed and another one follows: due again at
   * `nextAttemptAt`, the claim given back.
   *
   * @param {string} tenantId
   * @param {string} id
   * @param {{ nextAttemptAt: Date, lastError: string, claimedUntil: Date }} outcome
   */
  static async markForRetry(
    tenantId,
    id,
    { nextAttemptAt, lastError, claimedUntil },
  ) {
    await DomainEventModel.updateOne(
      { id, tenantId, "webhook.claimedUntil": claimedUntil },
      {
        $set: {
          "webhook.nextAttemptAt": nextAttemptAt,
          "webhook.lastError": lastError,
          ...RELEASED,
        },
      },
    );
  }

  /**
   * The last attempt failed: `abandoned` with the reason, never due again.
   *
   * @param {string} tenantId
   * @param {string} id
   * @param {{ lastError: string, claimedUntil: Date }} outcome
   */
  static async markAbandoned(tenantId, id, { lastError, claimedUntil }) {
    await DomainEventModel.updateOne(
      { id, tenantId, "webhook.claimedUntil": claimedUntil },
      {
        $set: {
          "webhook.status": WEBHOOK_DELIVERY_STATUS.ABANDONED,
          "webhook.lastError": lastError,
          ...RELEASED,
        },
      },
    );
  }
}

module.exports = DomainEventManager;

/**
 * The domain events in memory: puts an array behind `DomainEventManager`,
 * with the guarantees of the collection the webhook delivery relies on -
 * the claim that only one attempt at a row wins and that only a due,
 * pending row is claimed, the deliveries kept per webhook, every write
 * after the claim bound to the row's tenant, the recipients and the outcome
 * of an attempt to its claim as well. Restored by `sinon.restore()`.
 */

const sinon = require("sinon");
const DomainEventManager = require("../../src/commons/data-managers/domain-event-manager");

const clone = (row) => (row ? structuredClone(row) : null);

/**
 * @returns {Object[]} The rows, in the order recorded
 */
function installDomainEventStore() {
  const rows = [];
  const find = (tenantId, id) =>
    rows.find((row) => row.id === id && row.tenantId === tenantId) ?? null;
  const claimed = (tenantId, id, claimedUntil) => {
    const row = find(tenantId, id);
    return row?.webhook.claimedUntil?.getTime() === claimedUntil?.getTime()
      ? row
      : null;
  };

  sinon.stub(DomainEventManager, "record").callsFake(async (event) => {
    const row = {
      ...structuredClone(event),
      webhook: {
        status: "pending",
        attempts: 0,
        nextAttemptAt: event.occurredAt,
        claimedUntil: null,
        lastError: null,
        deliveries: [],
      },
    };
    rows.push(row);
    return clone(row);
  });
  sinon
    .stub(DomainEventManager, "claimDue")
    .callsFake(async ({ id, now, leaseMs }) => {
      const due = rows
        .filter(
          (row) =>
            (!id || row.id === id) &&
            row.webhook.status === "pending" &&
            row.webhook.nextAttemptAt.getTime() <= now.getTime() &&
            (!row.webhook.claimedUntil ||
              row.webhook.claimedUntil.getTime() < now.getTime()),
        )
        .sort(
          (a, b) =>
            a.webhook.nextAttemptAt.getTime() -
            b.webhook.nextAttemptAt.getTime(),
        )[0];
      if (!due) {
        return null;
      }
      due.webhook.claimedUntil = new Date(now.getTime() + leaseMs);
      due.webhook.attempts += 1;
      return clone(due);
    });
  sinon
    .stub(DomainEventManager, "markDelivered")
    .callsFake(async (tenantId, id, delivery) => {
      find(tenantId, id)?.webhook.deliveries.push({ ...delivery });
    });
  sinon
    .stub(DomainEventManager, "fixRecipients")
    .callsFake(async (tenantId, id, { recipients, claimedUntil }) => {
      const row = claimed(tenantId, id, claimedUntil);
      if (row) {
        row.webhook.recipients = [...recipients];
      }
      return row !== null;
    });
  sinon
    .stub(DomainEventManager, "markDone")
    .callsFake(async (tenantId, id, { claimedUntil }) => {
      const row = claimed(tenantId, id, claimedUntil);
      if (row) {
        Object.assign(row.webhook, {
          status: "done",
          lastError: null,
          claimedUntil: null,
        });
      }
    });
  sinon
    .stub(DomainEventManager, "markForRetry")
    .callsFake(
      async (tenantId, id, { nextAttemptAt, lastError, claimedUntil }) => {
        const row = claimed(tenantId, id, claimedUntil);
        if (row) {
          Object.assign(row.webhook, {
            nextAttemptAt,
            lastError,
            claimedUntil: null,
          });
        }
      },
    );
  sinon
    .stub(DomainEventManager, "markAbandoned")
    .callsFake(async (tenantId, id, { lastError, claimedUntil }) => {
      const row = claimed(tenantId, id, claimedUntil);
      if (row) {
        Object.assign(row.webhook, {
          status: "abandoned",
          lastError,
          claimedUntil: null,
        });
      }
    });

  return rows;
}

module.exports = { installDomainEventStore };

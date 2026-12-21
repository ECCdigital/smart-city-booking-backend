/**
 * The stored form of a domain event (glossary "Fachereignis") and the
 * conditions the data manager writes under: what the delivery relies on
 * without a database in the test run.
 */

const assert = require("assert");
const sinon = require("sinon");

const DomainEventModel = require("../src/commons/data-managers/models/domainEventModel");
const DomainEventManager = require("../src/commons/data-managers/domain-event-manager");

const NOW = new Date(Date.UTC(2027, 3, 1, 9, 12, 0));

const event = (overrides = {}) => ({
  id: "evt_1",
  type: "booking.committed",
  tenantId: "tenant-1",
  resource: { type: "booking", id: "B-1" },
  related: { bookableIds: ["room-1"] },
  occurredAt: NOW,
  expiresAt: new Date(NOW.getTime() + 1000),
  ...overrides,
});

describe("domain event model", function () {
  afterEach(function () {
    sinon.restore();
  });

  it("stores the announcement, pending and without an attempt", function () {
    const doc = new DomainEventModel({
      ...event(),
      webhook: { nextAttemptAt: NOW },
    });

    assert.strictEqual(doc.validateSync(), undefined);
    const stored = doc.toObject();
    assert.deepStrictEqual(stored.resource, { type: "booking", id: "B-1" });
    assert.deepStrictEqual(stored.related, { bookableIds: ["room-1"] });
    assert.deepStrictEqual(stored.webhook, {
      status: "pending",
      attempts: 0,
      nextAttemptAt: NOW,
      claimedUntil: null,
      lastError: null,
      deliveries: [],
    });
  });

  it("needs a tenant, a resource and a retention", function () {
    for (const field of ["tenantId", "type", "occurredAt", "expiresAt"]) {
      const doc = new DomainEventModel({
        ...event({ [field]: undefined }),
        webhook: { nextAttemptAt: NOW },
      });
      assert.ok(doc.validateSync()?.errors[field], field);
    }
    const doc = new DomainEventModel({
      ...event({ resource: { type: "booking" } }),
      webhook: { nextAttemptAt: NOW },
    });
    assert.ok(doc.validateSync()?.errors["resource.id"]);
  });

  it("is indexed for the due rows and expires by its retention", function () {
    const indexes = DomainEventModel.schema.indexes();

    assert.ok(
      indexes.some(
        ([keys]) =>
          JSON.stringify(keys) ===
          JSON.stringify({ "webhook.status": 1, "webhook.nextAttemptAt": 1 }),
      ),
    );
    assert.ok(
      indexes.some(
        ([keys, options]) =>
          JSON.stringify(keys) === JSON.stringify({ expiresAt: 1 }) &&
          options.expireAfterSeconds === 0,
      ),
    );
  });

  describe("the data manager", function () {
    const lean = (value) => ({ lean: async () => value });

    it("claims a pending, due row that nobody holds, in one conditional write", async function () {
      const findOneAndUpdate = sinon
        .stub(DomainEventModel, "findOneAndUpdate")
        .returns(lean(null));

      await DomainEventManager.claimDue({
        id: "evt_1",
        now: NOW,
        leaseMs: 1000,
      });
      await DomainEventManager.claimDue({ now: NOW, leaseMs: 1000 });

      const [filter, update, options] = findOneAndUpdate.firstCall.args;
      assert.deepStrictEqual(filter, {
        id: "evt_1",
        "webhook.status": "pending",
        "webhook.nextAttemptAt": { $lte: NOW },
        $or: [
          { "webhook.claimedUntil": null },
          { "webhook.claimedUntil": { $lt: NOW } },
        ],
      });
      assert.deepStrictEqual(update, {
        $set: { "webhook.claimedUntil": new Date(NOW.getTime() + 1000) },
        $inc: { "webhook.attempts": 1 },
      });
      assert.deepStrictEqual(options.sort, { "webhook.nextAttemptAt": 1 });
      assert.ok(!("id" in findOneAndUpdate.secondCall.args[0]));
    });

    it("writes every outcome under the id and the tenant of the row, what settles it under the claim as well", async function () {
      const updateOne = sinon.stub(DomainEventModel, "updateOne").resolves();
      const claimedUntil = new Date(NOW.getTime() + 1000);

      await DomainEventManager.markDelivered("tenant-1", "evt_1", {
        applicationId: "portal",
        deliveredAt: NOW,
      });
      await DomainEventManager.markDone("tenant-1", "evt_1", { claimedUntil });
      await DomainEventManager.markForRetry("tenant-1", "evt_1", {
        nextAttemptAt: NOW,
        lastError: "portal: http_500",
        claimedUntil,
      });
      await DomainEventManager.markAbandoned("tenant-1", "evt_1", {
        lastError: "portal: http_500",
        claimedUntil,
      });

      assert.strictEqual(updateOne.callCount, 4);
      const [[delivered], ...settled] = updateOne.args;
      // That a webhook has the event is true whoever holds the claim now.
      assert.deepStrictEqual(delivered, { id: "evt_1", tenantId: "tenant-1" });
      for (const [filter] of settled) {
        assert.deepStrictEqual(filter, {
          id: "evt_1",
          tenantId: "tenant-1",
          "webhook.claimedUntil": claimedUntil,
        });
      }
      assert.deepStrictEqual(updateOne.args[1][1].$set, {
        "webhook.status": "done",
        "webhook.lastError": null,
        "webhook.claimedUntil": null,
      });
      assert.strictEqual(
        updateOne.args[3][1].$set["webhook.status"],
        "abandoned",
      );
    });

    it("fixes the recipients under the claim and says whether it still held", async function () {
      const updateOne = sinon.stub(DomainEventModel, "updateOne");
      updateOne.onFirstCall().resolves({ matchedCount: 1 });
      updateOne.onSecondCall().resolves({ matchedCount: 0 });
      const fix = () =>
        DomainEventManager.fixRecipients("tenant-1", "evt_1", {
          recipients: ["portal"],
          claimedUntil: NOW,
        });

      assert.strictEqual(await fix(), true);
      assert.strictEqual(await fix(), false);
      assert.deepStrictEqual(updateOne.firstCall.args, [
        { id: "evt_1", tenantId: "tenant-1", "webhook.claimedUntil": NOW },
        { $set: { "webhook.recipients": ["portal"] } },
      ]);
    });
  });
});

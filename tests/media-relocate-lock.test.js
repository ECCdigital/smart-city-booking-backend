/**
 * One relocation at a time (ECCdigital/tickets#1766): a real run of
 * `media-cli relocate` holds a lease lock of its own through cleanup, so two
 * runs never move and delete the same medium in opposite directions. The
 * lock is not the one of the migration runner: a relocation never holds up a
 * boot.
 */

const assert = require("assert");
const sinon = require("sinon");

const MediaManager = require("../src/commons/data-managers/media-manager");
const {
  relocateExclusively,
} = require("../src/commons/services/media/media-maintenance");
const { createFakeMongoose } = require("./helpers/fake-mongoose");

const silent = { info() {}, error() {} };
const timing = { leaseMs: 200, pollMs: 5, waitTimeoutMs: 50, logger: silent };

function lockModel(locks = []) {
  return createFakeMongoose(
    { MigrationLock: locks },
    { unique: { MigrationLock: ["_id"] } },
  ).model("MigrationLock");
}

const heldBy = (key, owner) => ({
  _id: key,
  owner,
  expiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
});

describe("media relocate: one run at a time (ECCdigital/tickets#1766)", () => {
  beforeEach(() => {
    sinon.stub(MediaManager, "getAllMedia").resolves([]);
  });

  afterEach(() => {
    sinon.restore();
  });

  it("runs under its own lock and gives it back", async () => {
    const model = lockModel();
    let held;
    MediaManager.getAllMedia.callsFake(async () => {
      held = model.documents.map((lock) => lock._id);
      return [];
    });

    const report = await relocateExclusively(
      model,
      { to: "s3" },
      { ...timing, ownerId: "run-a" },
    );

    assert.strictEqual(report.errors.length, 0);
    assert.deepStrictEqual(held, ["media-relocate"]);
    assert.deepStrictEqual(model.documents, []);
  });

  it("does not start while another run holds the lock", async () => {
    const model = lockModel([heldBy("media-relocate", "run-a")]);

    await assert.rejects(
      relocateExclusively(model, { to: "nextcloud" }, timing),
      (error) =>
        error.name === "MigrationLockTimeoutError" &&
        error.message.includes("run-a"),
    );
    assert.strictEqual(MediaManager.getAllMedia.callCount, 0);
  });

  it("is not held up by the migration runner", async () => {
    const model = lockModel([heldBy("migrations", "boot")]);

    await relocateExclusively(model, { to: "s3" }, timing);

    assert.strictEqual(MediaManager.getAllMedia.callCount, 1);
  });

  it("takes no lock for a dry run", async () => {
    const model = lockModel([heldBy("media-relocate", "run-a")]);

    const report = await relocateExclusively(
      model,
      { to: "s3", dryRun: true },
      timing,
    );

    assert.strictEqual(report.errors.length, 0);
    assert.strictEqual(model.documents[0].owner, "run-a");
  });
});

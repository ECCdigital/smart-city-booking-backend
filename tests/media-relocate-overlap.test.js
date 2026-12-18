/**
 * Two relocations of the same medium that overlap in opposite directions
 * (ECCdigital/tickets#1766): the old copy goes only while the medium still
 * reads from the target, so a run never deletes the files another run has
 * just made live again.
 */

const assert = require("assert");
const crypto = require("node:crypto");
const sinon = require("sinon");

const MediaManager = require("../src/commons/data-managers/media-manager");
const storage = require("../src/commons/services/storage");
const { StorageNotFoundError } = require("../src/errors/StorageError");
const { relocate } = require("../src/commons/services/media/media-maintenance");

const TENANT = "tenant1";
const ORIGINAL = Buffer.from("original-bytes");
const ORIGINAL_KEY = `${TENANT}/media/media-1/original.png`;

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function memoryProvider(name, bytes) {
  const notFound = (key) => new StorageNotFoundError({ provider: name, key });

  return {
    name,
    bytes,
    put: sinon.stub().callsFake(async ({ key, data }) => {
      bytes.set(key, data);
      return { key, size: data.length };
    }),
    stat: sinon.stub().callsFake(async ({ key }) => {
      if (!bytes.has(key)) throw notFound(key);
      return { size: bytes.get(key).length };
    }),
    getBuffer: sinon.stub().callsFake(async ({ key }) => {
      if (!bytes.has(key)) throw notFound(key);
      return bytes.get(key);
    }),
    delete: sinon.stub().callsFake(async ({ key }) => {
      bytes.delete(key);
    }),
  };
}

describe("media relocate: overlapping runs of one medium (ECCdigital/tickets#1766)", () => {
  let nextcloud;
  let s3;
  let stored;

  beforeEach(() => {
    nextcloud = memoryProvider(
      "nextcloud",
      new Map([[ORIGINAL_KEY, ORIGINAL]]),
    );
    s3 = memoryProvider("s3", new Map());

    stored = {
      id: "media-1",
      tenantId: TENANT,
      kind: "image",
      mimeType: "image/png",
      originalFileName: "logo.png",
      size: ORIGINAL.length,
      checksum: sha256(ORIGINAL),
      storage: { provider: "nextcloud", key: ORIGINAL_KEY },
      variants: [],
    };

    sinon
      .stub(storage, "getStorageProvider")
      .callsFake((name) => (name === "s3" ? s3 : nextcloud));
    sinon
      .stub(MediaManager, "getAllMedia")
      .callsFake(async () => [structuredClone(stored)]);
    sinon
      .stub(MediaManager, "getMedia")
      .callsFake(async () => (stored ? structuredClone(stored) : null));
  });

  afterEach(() => {
    sinon.restore();
  });

  it("keeps a readable copy when two runs overlap in opposite directions", async () => {
    // Run A (to s3) flips the medium. Before it deletes at nextcloud, run B
    // (to nextcloud) loads the medium at s3, copies it back, flips it and
    // deletes at s3.
    const flip = sinon.stub(MediaManager, "setStorageProvider");
    flip.callsFake(async (mediaId, tenantId, provider) => {
      stored.storage.provider = provider;
    });
    let reportB;
    flip.onFirstCall().callsFake(async (mediaId, tenantId, provider) => {
      stored.storage.provider = provider;
      reportB = await relocate({ to: "nextcloud" });
    });

    const reportA = await relocate({ to: "s3" });

    assert.strictEqual(stored.storage.provider, "nextcloud");
    assert.deepStrictEqual(nextcloud.bytes.get(ORIGINAL_KEY), ORIGINAL);
    assert.strictEqual(nextcloud.delete.callCount, 0);
    assert.strictEqual(reportB.errors.length, 0, reportB.errors[0]?.message);
    assert.strictEqual(reportA.errors.length, 0, reportA.errors[0]?.message);
    assert.ok(
      reportA.notes.some((note) =>
        note.includes(
          `nextcloud:${ORIGINAL_KEY} left in place, media:media-1 reads from nextcloud again`,
        ),
      ),
      reportA.notes.join(" | "),
    );
  });

  it("removes the old copy of a medium deleted meanwhile", async () => {
    sinon.stub(MediaManager, "setStorageProvider").callsFake(async () => {
      stored = null;
    });

    const report = await relocate({ to: "s3" });

    assert.strictEqual(nextcloud.delete.callCount, 1);
    assert.strictEqual(report.errors.length, 0, report.errors[0]?.message);
  });
});

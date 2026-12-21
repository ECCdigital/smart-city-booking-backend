/**
 * A read that loaded a medium before a relocation flipped it
 * (ECCdigital/tickets#1766): the relocation deletes the old copy, so the read
 * finds its file missing there. It reads the medium afresh and, once its
 * provider changed, reads once more from the new one.
 */

const assert = require("assert");
const { Readable } = require("stream");
const sinon = require("sinon");

const MediaManager = require("../src/commons/data-managers/media-manager");
const MediaService = require("../src/commons/services/media/media-service");
const storage = require("../src/commons/services/storage");
const { StorageNotFoundError } = require("../src/errors/StorageError");

const KEY = "tenant1/media/media-1/original.pdf";
const BYTES = Buffer.from("the bytes of the medium");

function medium(provider) {
  return {
    id: "media-1",
    tenantId: "tenant1",
    kind: "document",
    mimeType: "application/pdf",
    originalFileName: "plan.pdf",
    storage: { provider, key: KEY },
    variants: [],
  };
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// The WebDAV client opens its stream lazily: a missing file shows as an
// error of the stream, not of the call.
function lazilyMissing() {
  return new Readable({
    read() {
      this.destroy(Object.assign(new Error("Not Found"), { status: 404 }));
    },
  });
}

describe("media read after a relocation (ECCdigital/tickets#1766)", () => {
  let nextcloud;
  let s3;
  let current;

  beforeEach(() => {
    const missing = (provider) => async () => {
      throw new StorageNotFoundError({ provider, key: KEY });
    };

    nextcloud = {
      name: "nextcloud",
      _isMissing: (error) => error?.status === 404,
      getStream: sinon.stub().callsFake(async () => lazilyMissing()),
      getBuffer: sinon.stub().callsFake(missing("nextcloud")),
    };
    s3 = {
      name: "s3",
      getStream: sinon.stub().callsFake(async () => Readable.from([BYTES])),
      getBuffer: sinon.stub().resolves(BYTES),
    };

    current = medium("s3");
    sinon
      .stub(storage, "getStorageProvider")
      .callsFake((name) => (name === "s3" ? s3 : nextcloud));
    sinon.stub(MediaManager, "getMedia").callsFake(async () => current);
  });

  afterEach(() => {
    sinon.restore();
  });

  it("reads the buffer from the new provider", async () => {
    const data = await MediaService.getBuffer(medium("nextcloud"));

    assert.deepStrictEqual(data, BYTES);
    assert.deepStrictEqual(MediaManager.getMedia.firstCall.args.slice(0, 2), [
      "media-1",
      "tenant1",
    ]);
  });

  it("streams from the new provider when the old stream finds nothing", async () => {
    const stream = await MediaService.getStream(medium("nextcloud"));

    assert.deepStrictEqual(await collect(stream), BYTES);
  });

  it("streams from the new provider when opening the old stream fails", async () => {
    // Moved the other way: S3 reports a missing key when the stream opens.
    current = medium("nextcloud");
    s3.getStream.callsFake(async () => {
      throw new StorageNotFoundError({ provider: "s3", key: KEY });
    });
    nextcloud.getStream.callsFake(async () => Readable.from([BYTES]));

    const stream = await MediaService.getStream(medium("s3"));

    assert.deepStrictEqual(await collect(stream), BYTES);
  });

  it("stays missing when the medium has not moved", async () => {
    current = medium("nextcloud");

    await assert.rejects(
      MediaService.getBuffer(medium("nextcloud")),
      StorageNotFoundError,
    );
    const stream = await MediaService.getStream(medium("nextcloud"));
    await assert.rejects(collect(stream), /Not Found/);
    assert.strictEqual(s3.getBuffer.callCount, 0);
    assert.strictEqual(s3.getStream.callCount, 0);
  });

  it("does not read the medium again for a failure other than a missing file", async () => {
    nextcloud.getBuffer.rejects(new Error("nextcloud is down"));

    await assert.rejects(
      MediaService.getBuffer(medium("nextcloud")),
      /nextcloud is down/,
    );
    assert.strictEqual(MediaManager.getMedia.callCount, 0);
  });
});

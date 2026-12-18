/**
 * A metadata write never moves a medium back (ECCdigital/tickets#1766):
 * `storeMedia` writes where the bytes live only when it creates the medium,
 * so a write of a medium loaded before a relocation leaves its new provider
 * alone; only `setStorageProvider` moves it.
 */

const assert = require("assert");
const sinon = require("sinon");

const MediaManager = require("../src/commons/data-managers/media-manager");
const MediaModel = require("../src/commons/data-managers/models/mediaModel");
const { createFakeMongoose } = require("./helpers/fake-mongoose");

const KEY = "tenant1/media/media-1/original.png";

function medium(overrides = {}) {
  return {
    id: "media-1",
    tenantId: "tenant1",
    kind: "image",
    title: "Logo",
    originalFileName: "logo.png",
    storage: { provider: "nextcloud", key: KEY },
    variants: [],
    ...overrides,
  };
}

describe("MediaManager.storeMedia: where the bytes live (ECCdigital/tickets#1766)", () => {
  let media;

  beforeEach(() => {
    const model = createFakeMongoose({ Media: [] }).model("Media");
    media = model.documents;

    sinon
      .stub(MediaModel, "findOneAndUpdate")
      .callsFake(async (filter, update, options) => {
        // As mongoose does: a document without operators is one `$set`.
        const operators = Object.keys(update).every((key) =>
          key.startsWith("$"),
        );
        const stored = await model.findOneAndUpdate(
          filter,
          operators ? update : { $set: update },
          options,
        );
        return stored && { toEntity: () => stored };
      });
  });

  afterEach(() => {
    sinon.restore();
  });

  it("keeps the provider a relocation set when a stale medium is written back", async () => {
    media.push(medium({ storage: { provider: "s3", key: KEY } }));

    // Loaded at nextcloud before the relocation flipped it, edited after.
    const stale = medium({ title: "New logo" });
    const stored = await MediaManager.storeMedia(stale, false);

    assert.strictEqual(media.length, 1);
    assert.strictEqual(media[0].title, "New logo");
    assert.deepStrictEqual(media[0].storage, { provider: "s3", key: KEY });
    assert.deepStrictEqual(stored.storage, { provider: "s3", key: KEY });
  });

  it("stores where the bytes live when it creates the medium", async () => {
    await MediaManager.storeMedia(medium());

    assert.strictEqual(media.length, 1);
    assert.deepStrictEqual(media[0].storage, {
      provider: "nextcloud",
      key: KEY,
    });
    assert.strictEqual(media[0].title, "Logo");
  });
});

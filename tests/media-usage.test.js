const assert = require("assert");
const sinon = require("sinon");

const BookingManager = require("../src/commons/data-managers/booking-manager");
const { DOMAIN } = require("../src/commons/services/authorization/reach");
const BookingModel = require("../src/commons/data-managers/models/bookingModel");
const BookableModel = require("../src/commons/data-managers/models/bookableModel");
const CatalogManager = require("../src/commons/data-managers/catalog-manager");
const CatalogModel = require("../src/commons/data-managers/models/catalogModel");
const EventManager = require("../src/commons/data-managers/event-manager");
const EventModel = require("../src/commons/data-managers/models/eventModel");
const InstanceManager = require("../src/commons/data-managers/instance-manager");
const InstanceModel = require("../src/commons/data-managers/models/instanceModel");
const TenantModel = require("../src/commons/data-managers/models/tenantModel");
const MediaManager = require("../src/commons/data-managers/media-manager");
const MediaModel = require("../src/commons/data-managers/models/mediaModel");
const MediaService = require("../src/commons/services/media/media-service");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const {
  bookingDeletion,
} = require("../src/commons/services/booking-lifecycle");
const AccessService = require("../src/commons/services/access/access-service");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const { Media } = require("../src/commons/entities/media/media");
const {
  MediaUsageService,
} = require("../src/commons/services/media/media-usage");
const {
  deleteBookingDocuments,
} = require("../src/commons/services/media/booking-documents");

const TENANT = "tenant1";
const MEDIA = "media-1";
const BOOKING = "booking-1";
const CATALOG = "catalog-1";

/**
 * A `find(filter, projection).lean()` that answers with the given documents.
 */
function leanFind(sandbox, Model, docs) {
  return sandbox.stub(Model, "find").returns({ lean: async () => docs });
}

/** Every value a dotted path reaches in a record, through arrays as MongoDB does. */
function valuesAt(value, [key, ...rest]) {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => valuesAt(entry, [key, ...rest]));
  }
  if (key === undefined) return [value];
  if (value === null || typeof value !== "object") return [];
  return valuesAt(value[key], rest);
}

/** Whether a stored record meets a filter of equalities, `$and` and `$or`; others throw. */
function matches(record, filter) {
  return Object.entries(filter).every(([key, wanted]) => {
    if (key === "$and") return wanted.every((part) => matches(record, part));
    if (key === "$or") return wanted.some((part) => matches(record, part));
    assert.notStrictEqual(typeof wanted, "object", `operator at ${key}`);
    return valuesAt(record, key.split(".")).includes(wanted);
  });
}

function documentFixture(overrides = {}) {
  return new Media({
    id: "media-1",
    tenantId: TENANT,
    kind: "document",
    mimeType: "application/pdf",
    size: 100,
    originalFileName: "invoice-1.pdf",
    bookingIds: [BOOKING],
    visibility: "intern",
    storage: {
      provider: "nextcloud",
      key: `${TENANT}/media/media-1/original.pdf`,
    },
    ...overrides,
  });
}

describe("media usage proof", function () {
  let sandbox;

  beforeEach(function () {
    sandbox = sinon.createSandbox();
  });

  afterEach(function () {
    sandbox.restore();
  });

  describe("reference sites", function () {
    it("finds bookables by their image list and their attachments", async function () {
      leanFind(sandbox, BookableModel, [
        { id: "bookable-1", title: "Meeting room 1" },
      ]);

      const sites = await BookableManager.getMediaUsage(TENANT, MEDIA);

      assert.deepStrictEqual(sites, [
        { id: "bookable-1", title: "Meeting room 1" },
      ]);
      assert.deepStrictEqual(BookableModel.find.firstCall.args[0], {
        tenantId: TENANT,
        $or: [
          { "images.mediaId": MEDIA },
          { "attachments.reference.mediaId": MEDIA },
        ],
      });
    });

    it("finds events by every image site and their attachments", async function () {
      leanFind(sandbox, EventModel, [
        { id: "event-1", information: { name: "Summer party" } },
      ]);

      const sites = await EventManager.getMediaUsage(TENANT, MEDIA);

      assert.deepStrictEqual(sites, [{ id: "event-1", title: "Summer party" }]);
      assert.deepStrictEqual(EventModel.find.firstCall.args[0], {
        tenantId: TENANT,
        $or: [
          { "information.teaserImage.mediaId": MEDIA },
          { "eventOrganizer.contactPersonImage.mediaId": MEDIA },
          { "eventOrganizer.speakers.image.mediaId": MEDIA },
          { "images.mediaId": MEDIA },
          { "attachments.reference.mediaId": MEDIA },
        ],
      });
    });

    it("finds bookings by their attachments", async function () {
      leanFind(sandbox, BookingModel, [{ id: BOOKING, name: "Jane Doe" }]);

      const sites = await BookingManager.getMediaUsage(TENANT, MEDIA);

      assert.deepStrictEqual(sites, [{ id: BOOKING, title: "Jane Doe" }]);
      assert.deepStrictEqual(BookingModel.find.firstCall.args[0], {
        tenantId: TENANT,
        "attachments.reference.mediaId": MEDIA,
      });
    });

    it("finds the instance by its branding and legal documents", async function () {
      sandbox
        .stub(InstanceModel, "findOne")
        .returns({ lean: async () => ({ _id: "instance" }) });

      const sites = await InstanceManager.getMediaUsage(MEDIA);

      assert.deepStrictEqual(sites, [{ id: null, title: "instance" }]);
      assert.deepStrictEqual(InstanceModel.findOne.firstCall.args[0], {
        $or: [
          { "branding.logo.mediaId": MEDIA },
          { "branding.logoDark.mediaId": MEDIA },
          { "branding.favicon.mediaId": MEDIA },
          { "branding.footerLogos.image.mediaId": MEDIA },
          { "branding.footerLogos.imageDark.mediaId": MEDIA },
          { "branding.font.reference.mediaId": MEDIA },
          { "dataProtection.reference.mediaId": MEDIA },
          { "legalNotice.reference.mediaId": MEDIA },
          { "termsAndConditions.reference.mediaId": MEDIA },
        ],
      });
    });

    it("reports an unreferenced instance as unused", async function () {
      sandbox
        .stub(InstanceModel, "findOne")
        .returns({ lean: async () => null });

      assert.deepStrictEqual(await InstanceManager.getMediaUsage(MEDIA), []);
    });

    it("finds the branding alone, without the legal documents", async function () {
      sandbox
        .stub(InstanceModel, "findOne")
        .returns({ lean: async () => ({ _id: "instance" }) });

      const sites = await InstanceManager.getBrandingMediaUsage(MEDIA);

      assert.deepStrictEqual(sites, [{ id: null, title: "instance" }]);
      assert.deepStrictEqual(InstanceModel.findOne.firstCall.args[0], {
        $or: [
          { "branding.logo.mediaId": MEDIA },
          { "branding.logoDark.mediaId": MEDIA },
          { "branding.favicon.mediaId": MEDIA },
          { "branding.footerLogos.image.mediaId": MEDIA },
          { "branding.footerLogos.imageDark.mediaId": MEDIA },
          { "branding.font.reference.mediaId": MEDIA },
        ],
      });
    });

    it("finds the Background on the branding", async function () {
      sandbox
        .stub(InstanceModel, "findOne")
        .returns({ lean: async () => ({ _id: "instance" }) });

      assert.strictEqual(await InstanceManager.hasBackgroundMedia(MEDIA), true);
      assert.deepStrictEqual(InstanceModel.findOne.firstCall.args[0], {
        "branding.background.image.mediaId": MEDIA,
      });
    });

    it("reports a Background that holds another medium as unused", async function () {
      sandbox
        .stub(InstanceModel, "findOne")
        .returns({ lean: async () => null });

      assert.strictEqual(
        await InstanceManager.hasBackgroundMedia(MEDIA),
        false,
      );
    });

    it("finds the image Blocks of the stored Hero Layout", async function () {
      sandbox
        .stub(CatalogModel, "findOne")
        .returns({ lean: async () => ({ _id: CATALOG }) });

      assert.strictEqual(await CatalogManager.hasHeroLayoutMedia(MEDIA), true);
      assert.deepStrictEqual(CatalogModel.findOne.firstCall.args[0], {
        type: "instance",
        "heroLayout.blocks.image.mediaId": MEDIA,
      });
    });

    it("reports a Hero Layout that holds another medium as unused", async function () {
      sandbox.stub(CatalogModel, "findOne").returns({ lean: async () => null });

      assert.strictEqual(await CatalogManager.hasHeroLayoutMedia(MEDIA), false);
    });

    it("names the Hero's site after the instance catalog and its Portal Name", async function () {
      sandbox
        .stub(CatalogModel, "findOne")
        .returns({ lean: async () => ({ _id: CATALOG, name: "Stadtportal" }) });

      assert.deepStrictEqual(await CatalogManager.getHeroSite(), {
        id: CATALOG,
        title: "Stadtportal",
      });
      assert.deepStrictEqual(CatalogModel.findOne.firstCall.args[0], {
        type: "instance",
      });
    });

    it("has no Hero site while the instance has no catalog", async function () {
      sandbox.stub(CatalogModel, "findOne").returns({ lean: async () => null });

      assert.strictEqual(await CatalogManager.getHeroSite(), null);
    });
  });

  describe("MediaUsageService", function () {
    /**
     * Every usage site stubbed as unused; each test opens the one it is about.
     */
    function stubUnused() {
      sandbox.stub(BookableManager, "getMediaUsage").resolves([]);
      sandbox.stub(EventManager, "getMediaUsage").resolves([]);
      sandbox.stub(BookingManager, "getMediaUsage").resolves([]);
      sandbox.stub(InstanceManager, "getMediaUsage").resolves([]);
      sandbox.stub(InstanceManager, "getBrandingMediaUsage").resolves([]);
      sandbox.stub(InstanceManager, "hasBackgroundMedia").resolves(false);
      sandbox.stub(TenantManager, "getMediaUsage").resolves([]);
      sandbox.stub(CatalogManager, "hasHeroLayoutMedia").resolves(false);
      sandbox
        .stub(CatalogManager, "getHeroSite")
        .resolves({ id: CATALOG, title: "Stadtportal" });
    }

    it("labels every finding with its entity type", async function () {
      stubUnused();
      BookableManager.getMediaUsage.resolves([
        { id: "bookable-1", title: "Meeting room 1" },
      ]);
      EventManager.getMediaUsage.resolves([
        { id: "event-1", title: "Summer party" },
      ]);
      BookingManager.getMediaUsage.resolves([
        { id: BOOKING, title: "Jane Doe" },
      ]);
      InstanceManager.getMediaUsage.resolves([{ id: null, title: "instance" }]);
      TenantManager.getMediaUsage.resolves([{ id: TENANT, title: "Stadt" }]);
      CatalogManager.hasHeroLayoutMedia.resolves(true);

      const usage = await MediaUsageService.findUsage({
        tenantId: TENANT,
        mediaId: MEDIA,
      });

      assert.deepStrictEqual(usage, [
        { type: "bookable", id: "bookable-1", title: "Meeting room 1" },
        { type: "event", id: "event-1", title: "Summer party" },
        { type: "booking", id: BOOKING, title: "Jane Doe" },
        { type: "instance", id: null, title: "instance" },
        { type: "tenant", id: TENANT, title: "Stadt" },
        { type: "hero", id: CATALOG, title: "Stadtportal" },
      ]);
    });

    it("answers an empty proof for an unused medium", async function () {
      stubUnused();

      const usage = await MediaUsageService.findUsage({
        tenantId: TENANT,
        mediaId: MEDIA,
      });

      assert.deepStrictEqual(usage, []);
    });

    it("reports a medium in an image Block as one hero site", async function () {
      stubUnused();
      CatalogManager.hasHeroLayoutMedia.resolves(true);

      const usage = await MediaUsageService.findUsage({
        tenantId: TENANT,
        mediaId: MEDIA,
      });

      assert.deepStrictEqual(usage, [
        { type: "hero", id: CATALOG, title: "Stadtportal" },
      ]);
    });

    it("reports a medium in the Background as the same hero site", async function () {
      stubUnused();
      InstanceManager.hasBackgroundMedia.resolves(true);

      const usage = await MediaUsageService.findUsage({
        tenantId: TENANT,
        mediaId: MEDIA,
      });

      assert.deepStrictEqual(usage, [
        { type: "hero", id: CATALOG, title: "Stadtportal" },
      ]);
    });

    it("reports a medium in both a Block and the Background once", async function () {
      stubUnused();
      CatalogManager.hasHeroLayoutMedia.resolves(true);
      InstanceManager.hasBackgroundMedia.resolves(true);

      const usage = await MediaUsageService.findUsage({
        tenantId: TENANT,
        mediaId: MEDIA,
      });

      // One entry, not two: the Blocks and the Background are one place to an
      // admin, so the Hero reports as a single site.
      assert.deepStrictEqual(usage, [
        { type: "hero", id: CATALOG, title: "Stadtportal" },
      ]);
    });

    it("reports the Background of an instance without a catalog without an id", async function () {
      stubUnused();
      InstanceManager.hasBackgroundMedia.resolves(true);
      CatalogManager.getHeroSite.resolves(null);

      const usage = await MediaUsageService.findUsage({
        tenantId: TENANT,
        mediaId: MEDIA,
      });

      // Nothing to name the site after, but the finding still blocks the
      // deletion — a Hero that went unreported would not.
      assert.deepStrictEqual(usage, [{ type: "hero", id: null, title: "" }]);
    });

    it("searches the Hero for a tenant medium too", async function () {
      stubUnused();
      CatalogManager.hasHeroLayoutMedia.resolves(true);

      const usage = await MediaUsageService.findUsage({
        tenantId: TENANT,
        mediaId: MEDIA,
      });

      // The Hero belongs to the instance, so neither lookup is narrowed by the
      // tenant of the medium: a tenant medium that somehow sits in it is found
      // and blocks the deletion.
      assert.deepStrictEqual(usage, [
        { type: "hero", id: CATALOG, title: "Stadtportal" },
      ]);
      assert.deepStrictEqual(
        InstanceManager.hasBackgroundMedia.firstCall.args,
        [MEDIA],
      );
      assert.deepStrictEqual(CatalogManager.hasHeroLayoutMedia.firstCall.args, [
        MEDIA,
      ]);
    });

    describe("the sites that keep a medium public", function () {
      it("are the branding and the Hero, not the legal documents of the instance", async function () {
        stubUnused();
        InstanceManager.getBrandingMediaUsage.resolves([
          { id: null, title: "instance" },
        ]);
        CatalogManager.hasHeroLayoutMedia.resolves(true);

        const usage = await MediaUsageService.findPublicUsage({
          mediaId: MEDIA,
        });

        assert.deepStrictEqual(usage, [
          { type: "instance", id: null, title: "instance" },
          { type: "hero", id: CATALOG, title: "Stadtportal" },
        ]);
        assert.strictEqual(InstanceManager.getMediaUsage.called, false);
      });

      it("are empty for a medium nothing public references", async function () {
        stubUnused();
        InstanceManager.getMediaUsage.resolves([
          { id: null, title: "instance" },
        ]);

        const usage = await MediaUsageService.findPublicUsage({
          mediaId: MEDIA,
        });

        assert.deepStrictEqual(usage, []);
      });

      describe("at the tenant", function () {
        const reference = { source: "media", mediaId: MEDIA };
        let bookables;
        let events;
        let tenants;

        // Stored records behind the real managers: what counts is which of
        // them the search finds, not how it asks.
        beforeEach(function () {
          bookables = [];
          events = [];
          tenants = [];
          sandbox
            .stub(InstanceModel, "findOne")
            .returns({ lean: async () => null });
          sandbox
            .stub(CatalogModel, "findOne")
            .returns({ lean: async () => null });
          sandbox.stub(BookableModel, "find").callsFake((filter) => ({
            lean: async () =>
              bookables.filter((record) => matches(record, filter)),
          }));
          sandbox.stub(EventModel, "find").callsFake((filter) => ({
            lean: async () =>
              events.filter((record) => matches(record, filter)),
          }));
          sandbox.stub(TenantModel, "findOne").callsFake((filter) => ({
            lean: async () =>
              tenants.find((record) => matches(record, filter)) ?? null,
          }));
        });

        function findPublicUsage(tenantId = TENANT) {
          return MediaUsageService.findPublicUsage({
            tenantId,
            mediaId: MEDIA,
          });
        }

        function bookable(overrides = {}) {
          return {
            id: "bookable-1",
            tenantId: TENANT,
            title: "Meeting room 1",
            images: [reference],
            isPublic: false,
            isListedInCatalog: false,
            ...overrides,
          };
        }

        function event(overrides = {}) {
          return {
            id: "event-1",
            tenantId: TENANT,
            information: { name: "Summer party" },
            isPublic: false,
            isListedInCatalog: false,
            ...overrides,
          };
        }

        for (const [name, wish] of [
          ["on websites alone", { isPublic: true }],
          ["in the catalog alone", { isListedInCatalog: true }],
        ]) {
          it(`include a bookable to be listed ${name}`, async function () {
            bookables = [bookable(wish)];

            assert.deepStrictEqual(await findPublicUsage(), [
              { type: "bookable", id: "bookable-1", title: "Meeting room 1" },
            ]);
          });

          it(`include an event to be listed ${name}`, async function () {
            events = [event({ ...wish, images: [reference] })];

            assert.deepStrictEqual(await findPublicUsage(), [
              { type: "event", id: "event-1", title: "Summer party" },
            ]);
          });
        }

        it("include a bookable by its attachments", async function () {
          bookables = [
            bookable({
              isPublic: true,
              images: [],
              attachments: [{ reference }],
            }),
          ];

          assert.deepStrictEqual(await findPublicUsage(), [
            { type: "bookable", id: "bookable-1", title: "Meeting room 1" },
          ]);
        });

        for (const [site, holder] of [
          [
            "teaser image",
            { information: { name: "Summer party", teaserImage: reference } },
          ],
          [
            "contact person image",
            { eventOrganizer: { contactPersonImage: reference } },
          ],
          [
            "photo of a speaker",
            { eventOrganizer: { speakers: [{ image: reference }] } },
          ],
          ["attachments", { attachments: [{ reference }] }],
        ]) {
          it(`include an event by its ${site}`, async function () {
            events = [event({ isPublic: true, ...holder })];

            assert.deepStrictEqual(await findPublicUsage(), [
              { type: "event", id: "event-1", title: "Summer party" },
            ]);
          });
        }

        it("leave out offers without a publication wish", async function () {
          bookables = [bookable()];
          events = [event({ images: [reference] })];

          assert.deepStrictEqual(await findPublicUsage(), []);
        });

        it("leave out an offer with a publication wish that holds another medium", async function () {
          bookables = [
            bookable({
              isPublic: true,
              images: [{ source: "media", mediaId: "media-2" }],
            }),
          ];

          assert.deepStrictEqual(await findPublicUsage(), []);
        });

        it("include the legal documents of the tenant", async function () {
          tenants = [
            { id: TENANT, name: "Stadt", legalDocuments: [{ reference }] },
          ];

          assert.deepStrictEqual(await findPublicUsage(), [
            { type: "tenant", id: TENANT, title: "Stadt" },
          ]);
        });

        it("stay within the tenant of the medium", async function () {
          bookables = [bookable({ isPublic: true })];
          tenants = [
            { id: TENANT, name: "Stadt", legalDocuments: [{ reference }] },
          ];

          assert.deepStrictEqual(await findPublicUsage("tenant2"), []);
        });
      });
    });
  });
});

describe("media deletion", function () {
  let sandbox;
  let provider;

  beforeEach(function () {
    sandbox = sinon.createSandbox();

    provider = {
      delete: sandbox.stub().resolves(),
      deleteMany: sandbox.stub().resolves(),
      deletePrefix: sandbox.stub().resolves(),
    };

    sandbox.stub(MediaService, "providerFor").returns(provider);
  });

  afterEach(function () {
    sandbox.restore();
  });

  it("accepts an orphan when the bytes cannot be removed", async function () {
    const removeMedia = sandbox
      .stub(MediaManager, "removeMedia")
      .resolves(true);
    provider.deletePrefix.rejects(new Error("storage down"));

    const removed = await MediaService.deleteMedia(documentFixture());

    assert.strictEqual(removed, true);
    assert.ok(removeMedia.calledBefore(provider.deletePrefix));
  });

  describe("booking documents", function () {
    it("cascade with their booking, system receipts included", async function () {
      const documents = [
        documentFixture({ id: "media-1", tags: ["receipt"] }),
        documentFixture({ id: "media-2", tags: ["invoice"] }),
      ];
      sandbox.stub(MediaManager, "getBookingDocuments").resolves(documents);
      sandbox
        .stub(MediaManager, "removeBookingReference")
        .callsFake(async (mediaId) =>
          documentFixture({ id: mediaId, bookingIds: [] }),
        );
      const removeMedia = sandbox
        .stub(MediaManager, "removeMedia")
        .resolves(true);

      const count = await deleteBookingDocuments({
        tenantId: TENANT,
        bookingId: BOOKING,
      });

      assert.strictEqual(count, 2);
      assert.deepStrictEqual(
        MediaManager.removeBookingReference.getCalls().map((call) => call.args),
        [
          ["media-1", TENANT, BOOKING],
          ["media-2", TENANT, BOOKING],
        ],
      );
      assert.deepStrictEqual(
        removeMedia.getCalls().map((call) => call.args[0]),
        ["media-1", "media-2"],
      );
    });

    it("only lose the reference while other bookings still hold the document", async function () {
      sandbox.stub(MediaManager, "getBookingDocuments").resolves([
        documentFixture({
          id: "media-1",
          bookingIds: [BOOKING, "booking-2"],
        }),
      ]);
      sandbox
        .stub(MediaManager, "removeBookingReference")
        .resolves(
          documentFixture({ id: "media-1", bookingIds: ["booking-2"] }),
        );
      const removeMedia = sandbox.stub(MediaManager, "removeMedia");

      const count = await deleteBookingDocuments({
        tenantId: TENANT,
        bookingId: BOOKING,
      });

      assert.strictEqual(count, 1);
      assert.strictEqual(removeMedia.called, false);
    });

    it("drop a reference with one atomic pull, never a read-modify-write", async function () {
      // Two concurrent booking deletions on the same aggregated medium must
      // not lose each other's update (ticket 01: `$pull`).
      sandbox.stub(MediaModel, "findOneAndUpdate").returns({
        toEntity: () => documentFixture({ bookingIds: [] }),
      });

      await MediaManager.removeBookingReference("media-1", TENANT, BOOKING);

      assert.deepStrictEqual(MediaModel.findOneAndUpdate.firstCall.args, [
        { id: "media-1", tenantId: TENANT },
        { $pull: { bookingIds: BOOKING } },
        { new: true },
      ]);
    });

    it("are searched by their booking alone", async function () {
      sandbox
        .stub(MediaModel, "find")
        .resolves([{ toEntity: () => documentFixture() }]);

      const documents = await MediaManager.getBookingDocuments(
        TENANT,
        BOOKING,
        DOMAIN,
      );

      assert.strictEqual(documents.length, 1);
      assert.deepStrictEqual(MediaModel.find.firstCall.args[0], {
        tenantId: TENANT,
        bookingIds: BOOKING,
      });
    });

    it("are gone before the booking that carried them", async function () {
      const booking = { id: BOOKING, tenantId: TENANT };
      sandbox.stub(BookingManager, "getBooking").resolves(booking);
      const removeBooking = sandbox
        .stub(BookingManager, "removeBooking")
        .resolves();
      const getDocuments = sandbox
        .stub(MediaManager, "getBookingDocuments")
        .resolves([documentFixture()]);
      sandbox
        .stub(MediaManager, "removeBookingReference")
        .resolves(documentFixture({ bookingIds: [] }));
      const removeMedia = sandbox
        .stub(MediaManager, "removeMedia")
        .resolves(true);
      sandbox.stub(AccessService, "revokeForBooking").resolves([]);

      await bookingDeletion.remove(TENANT, BOOKING);

      assert.ok(getDocuments.calledWith(TENANT, BOOKING));
      assert.ok(removeMedia.calledBefore(removeBooking));
    });
  });
});

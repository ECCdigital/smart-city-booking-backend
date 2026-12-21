const MediaModel = require("./models/mediaModel");
const { escapeRegex } = require("../utilities/regex-utils");
const { ownCondition } = require("../services/authorization/reach");
const { REACH } = require("../services/authorization/policy");

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

/**
 * The condition of a reach on the media (ADR 0002). Under `public` there
 * is none: what the public sees of a medium is its visibility, which the
 * media rights decide (`services/media/media-rights.js`) - the offers
 * alone have their projection in the manager (ADR 0003).
 */
const condition = (scope) =>
  scope?.reach === REACH.PUBLIC ? {} : ownCondition("media", scope);

/**
 * Data Manager for media objects.
 */
class MediaManager {
  /**
   * Get a specific medium of a tenant.
   *
   * @param {string} mediaId - Unique ID of the medium.
   * @param {string} tenantId - Tenant ID.
   * @returns {Promise<Object|null>} The medium or null.
   */
  static async getMedia(mediaId, tenantId, scope) {
    if (!mediaId) {
      throw new Error("mediaId is required.");
    }

    const rawMedia = await MediaModel.findOne({
      id: mediaId,
      tenantId: tenantId ?? null,
      ...condition(scope),
    });

    return rawMedia ? rawMedia.toEntity() : null;
  }

  /**
   * List media of a tenant, paginated and filtered.
   *
   * @param {Object} params
   * @param {string} params.tenantId - Tenant ID (null for instance media).
   * @param {number} [params.page] - 1-based page number.
   * @param {number} [params.pageSize] - Page size, capped at 100.
   * @param {string} [params.kind] - Filter by `image` or `document`.
   * @param {string} [params.tag] - Filter by a single tag.
   * @param {string} [params.q] - Free-text filter on title and file name.
   * @param {string[]} [params.visibility] - Allowed visibilities.
   * @param {{reach: string, userId?: string|null}} scope - The reach the
   *   caller reads under (ADR 0002): the own uploads under `own`, the
   *   whole library under `any`, the domain says `DOMAIN`; none is a
   *   programming error.
   * @returns {Promise<{ items: Object[], total: number, page: number, pageSize: number }>}
   */
  static async getMediaList(
    {
      tenantId,
      page = 1,
      pageSize = DEFAULT_PAGE_SIZE,
      kind,
      tag,
      q,
      visibility,
    } = {},
    scope,
  ) {
    const reach = condition(scope);
    const safePage = Math.max(1, Number(page) || 1);
    const safePageSize = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, Number(pageSize) || DEFAULT_PAGE_SIZE),
    );

    // Booking documents are never part of the library listing or the picker.
    // Normal media carry no booking references at all, so `null` (which also
    // matches an absent field) is the whole non-document stock.
    const filter = { tenantId: tenantId ?? null, bookingIds: null, ...reach };

    if (kind) {
      filter.kind = kind;
    }

    if (tag) {
      filter.tags = tag;
    }

    // An empty list is meaningful: the caller may read no visibility at all.
    if (Array.isArray(visibility)) {
      filter.visibility = { $in: visibility };
    }

    if (q) {
      const term = new RegExp(escapeRegex(q), "i");
      filter.$or = [
        { title: term },
        { originalFileName: term },
        { altText: term },
      ];
    }

    const [rawMedia, total] = await Promise.all([
      MediaModel.find(filter)
        .sort({ createdAt: -1 })
        .skip((safePage - 1) * safePageSize)
        .limit(safePageSize),
      MediaModel.countDocuments(filter),
    ]);

    return {
      items: rawMedia.map((raw) => raw.toEntity()),
      total,
      page: safePage,
      pageSize: safePageSize,
    };
  }

  /**
   * Find an imported medium by the place its bytes had in the legacy tree —
   * the lookup behind the permanent resolver route `GET /files/get?name=`
   * (§4.10). Only imported media carry a legacy path.
   *
   * @param {string|null} tenantId - Tenant ID (null for instance media).
   * @param {string} legacyPath - Normalised legacy path.
   * @param {{reach: string, userId?: string|null}} scope - As of `getMedia`.
   * @returns {Promise<Object|null>} The medium or null.
   */
  static async getMediaByLegacyPath(tenantId, legacyPath, scope) {
    const reach = condition(scope);
    if (!legacyPath) {
      return null;
    }

    const rawMedia = await MediaModel.findOne({
      tenantId: tenantId ?? null,
      legacyPath,
      ...reach,
    });

    return rawMedia ? rawMedia.toEntity() : null;
  }

  /**
   * Every medium matching a filter, unpaginated — the media CLI walks the whole
   * stock (regenerate, verify, cleanup) and has no page to show it on.
   *
   * @param {Object} [filter] - Mongo filter, e.g. `{ kind: "image" }`.
   * @param {{reach: string, userId?: string|null}} scope - As of `getMediaList`.
   * @returns {Promise<Object[]>} The matching media.
   */
  static async getAllMedia(filter = {}, scope) {
    const rawMedia = await MediaModel.find({
      ...filter,
      ...condition(scope),
    }).sort({ createdAt: 1 });

    return rawMedia.map((raw) => raw.toEntity());
  }

  /**
   * How many media match a filter — for the media CLI, which reports what a
   * scope holds without needing the documents themselves.
   *
   * @param {Object} [filter] - Mongo filter, e.g. `{ tenantId: "t1" }`.
   * @returns {Promise<number>} Number of matching media.
   */
  static async countMedia(filter = {}) {
    return await MediaModel.countDocuments(filter);
  }

  /**
   * How many media the import brought over. Zero means the media import has not
   * run on this installation — the boot warning and the legacy fallback of the
   * resolver route hang off that (§4.10).
   *
   * @returns {Promise<number>} Number of imported media.
   */
  static async countImportedMedia() {
    return await MediaModel.countDocuments({ legacyPath: { $ne: null } });
  }

  /**
   * Find the booking document a download route asks for by file name. The
   * booking routes address their documents by the name stored in the booking
   * attachment, not by media id.
   *
   * @param {string} tenantId - Tenant ID.
   * @param {string} fileName - Original file name of the document.
   * @param {string} [bookingId] - Restrict to the documents of one booking.
   * @param {{reach: string, userId?: string|null}} scope - As of `getMediaList`.
   * @returns {Promise<Object|null>} The newest matching medium or null.
   */
  static async getBookingDocumentByFileName(
    tenantId,
    fileName,
    bookingId,
    scope,
  ) {
    const reach = condition(scope);
    if (!fileName) {
      return null;
    }

    const filter = {
      tenantId: tenantId ?? null,
      originalFileName: fileName,
      ...reach,
    };

    // Without a booking the name alone decides, so a caller authorised for
    // one booking could reach another one's document — always scope when the
    // booking is known.
    if (bookingId) {
      filter.bookingIds = bookingId;
    } else {
      filter["bookingIds.0"] = { $exists: true };
    }

    const rawMedia = await MediaModel.findOne(filter).sort({ createdAt: -1 });

    return rawMedia ? rawMedia.toEntity() : null;
  }

  /**
   * All documents of one booking — the media that cascade when the booking is
   * removed, system receipts included.
   *
   * @param {string} tenantId - Tenant ID.
   * @param {string} bookingId - The booking the documents belong to.
   * @param {{reach: string, userId?: string|null}} scope - As of `getMediaList`.
   * @returns {Promise<Object[]>} The booking documents.
   */
  static async getBookingDocuments(tenantId, bookingId, scope) {
    const reach = condition(scope);
    if (!bookingId) {
      return [];
    }

    const rawMedia = await MediaModel.find({
      tenantId: tenantId ?? null,
      bookingIds: bookingId,
      ...reach,
    });

    return rawMedia.map((raw) => raw.toEntity());
  }

  /**
   * Drops one booking reference from a medium in a single atomic update, so
   * concurrent deletions of bookings sharing an aggregated document can never
   * lose each other's write. The caller decides what to do with a medium whose
   * reference list ran empty.
   *
   * @param {string} mediaId - Unique ID of the medium.
   * @param {string} tenantId - Tenant ID.
   * @param {string} bookingId - The booking reference to drop.
   * @returns {Promise<Object|null>} The updated medium or null.
   */
  static async removeBookingReference(mediaId, tenantId, bookingId) {
    if (!mediaId || !bookingId) {
      throw new Error("mediaId and bookingId are required.");
    }

    const updated = await MediaModel.findOneAndUpdate(
      { id: mediaId, tenantId: tenantId ?? null },
      { $pull: { bookingIds: bookingId } },
      { new: true },
    );

    return updated ? updated.toEntity() : null;
  }

  /**
   * Insert or update a medium.
   *
   * @param {Object} media - The medium to store.
   * @param {boolean} [upsert] - Whether to insert when missing.
   * @returns {Promise<Object>} The stored medium.
   */
  static async storeMedia(media, upsert = true) {
    if (!media || typeof media !== "object") {
      throw new Error("media object is required.");
    }

    if (!media.id) {
      throw new Error("media.id is required.");
    }

    // Where the bytes live is written only when the medium is created; after
    // that only `setStorageProvider` moves it. A medium loaded before a
    // relocation and written back after it would otherwise point at the old
    // provider again, whose files the relocation has deleted.
    const { storage, ...fields } = media;
    const update = { $set: fields };
    if (storage !== undefined) {
      update.$setOnInsert = { storage };
    }

    const updated = await MediaModel.findOneAndUpdate(
      { id: media.id, tenantId: media.tenantId ?? null },
      update,
      { upsert, new: true, runValidators: true },
    );

    if (!updated) {
      throw new Error("Media not found for update.");
    }

    return updated.toEntity();
  }

  /**
   * Flip the storage provider of a medium — a targeted update, so a
   * relocation running during operation never writes back the stale document
   * it fetched at the start of its run.
   *
   * @param {string} mediaId - Unique ID of the medium.
   * @param {string|null} tenantId - Tenant ID, null for instance media.
   * @param {string} provider - The provider the medium's bytes now live on.
   * @returns {Promise<void>}
   */
  static async setStorageProvider(mediaId, tenantId, provider) {
    if (!mediaId) {
      throw new Error("mediaId is required.");
    }

    const result = await MediaModel.updateOne(
      { id: mediaId, tenantId: tenantId ?? null },
      { $set: { "storage.provider": provider } },
      { runValidators: true },
    );

    if (result.matchedCount === 0) {
      throw new Error("Media not found for update.");
    }
  }

  /**
   * Write the original dimensions of a medium — a targeted update of the two
   * numbers and nothing else, so the backfill running during operation never
   * writes back the stale document it fetched at the start of its run.
   *
   * @param {string} mediaId - Unique ID of the medium.
   * @param {string|null} tenantId - Tenant ID, null for instance media.
   * @param {{width: number|null, height: number|null}} dimensions
   * @returns {Promise<void>}
   */
  static async setDimensions(mediaId, tenantId, { width, height }) {
    if (!mediaId) {
      throw new Error("mediaId is required.");
    }

    const result = await MediaModel.updateOne(
      { id: mediaId, tenantId: tenantId ?? null },
      { $set: { width, height } },
      { runValidators: true },
    );

    if (result.matchedCount === 0) {
      throw new Error("Media not found for update.");
    }
  }

  /**
   * Remove a medium from the database. Bytes are removed separately.
   *
   * @param {string} mediaId - Unique ID of the medium.
   * @param {string} tenantId - Tenant ID.
   * @returns {Promise<boolean>} True if a document was removed.
   */
  static async removeMedia(mediaId, tenantId) {
    if (!mediaId) {
      throw new Error("mediaId is required.");
    }

    const result = await MediaModel.deleteOne({
      id: mediaId,
      tenantId: tenantId ?? null,
    });

    return result.deletedCount > 0;
  }
}

module.exports = MediaManager;

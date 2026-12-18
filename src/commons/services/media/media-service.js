const crypto = require("crypto");
const { PassThrough, Readable } = require("stream");
const createComponentLogger = require("../../../middleware/logger");
const { v4: uuidv4 } = require("uuid");

const MediaManager = require("../../data-managers/media-manager");
const { Media } = require("../../entities/media/media");
const {
  MEDIA_VISIBILITY,
  CUSTOMER_UPLOAD_TAG,
} = require("../../schemas/mediaSchema");
const { BadRequestError } = require("../../../errors/BaseError");
const { StorageNotFoundError } = require("../../../errors/StorageError");
const { DOMAIN } = require("../authorization/reach");
const { CACHE_POLICY, strongEtag } = require("../../utilities/cache-headers");
const storage = require("../storage");
const {
  mediaPrefix,
  originalKey,
  variantKey,
} = require("../storage/media-keys");
const {
  IMAGE_PRESETS,
  PRESET_NAMES,
  VARIANT_MIME_TYPE,
  generateImageVariants,
  presetByName,
} = require("./image-variants");
const { largestMediaLimitBytes, maxBytesForKind } = require("./media-config");
const {
  SVG_MIME_TYPE,
  detectStoredType,
  detectUploadType,
} = require("./media-file-type");
const {
  ENCRYPTION,
  decryptUpload,
  encryptUpload,
} = require("../customer-upload/customer-upload-crypto");

const logger = createComponentLogger("media-service");

/**
 * Reduces a file name to something a `Content-Disposition` header can carry
 * verbatim.
 *
 * @param {string} fileName - The original file name.
 * @returns {string} An ASCII-only file name.
 */
function asciiFileName(fileName) {
  const sanitised = String(fileName || "")
    .replace(/[^\w.\- ]+/g, "_")
    .trim();

  return sanitised || "download";
}

/**
 * Normalises booking references for storage: a booking document carries its
 * non-empty list, everything else carries no field at all — the invariant
 * `Media.isBookingDocument()` relies on.
 *
 * @param {string[]} [bookingIds] - Linked bookings, if any.
 * @returns {string[]|null}
 */
function normaliseBookingIds(bookingIds) {
  return bookingIds?.length ? bookingIds : null;
}

/**
 * The original dimensions a detected type carries: those of the decoded
 * image, or none for a document and an image sharp cannot read.
 *
 * @param {Object} detected - Result of the type detection.
 * @returns {{width: number|null, height: number|null}}
 */
function imageDimensions(detected) {
  return {
    width: detected.image?.width ?? null,
    height: detected.image?.height ?? null,
  };
}

/**
 * Rejects an upload above a byte limit.
 *
 * @param {number} size - Size of the upload in bytes.
 * @param {number} maxBytes - The limit that applies.
 * @param {string} [kind] - Media kind, once it is known.
 * @throws {BadRequestError} When the upload is too large.
 */
function assertWithinLimit(size, maxBytes, kind) {
  if (size > maxBytes) {
    throw new BadRequestError("file_too_large", { size, maxBytes, kind });
  }
}

/**
 * Orchestrates the two halves of a medium: the database record (source of
 * truth) and the bytes in the configured storage.
 */
class MediaService {
  /**
   * Removes everything a failed upload left in storage — bytes and the
   * medium's folder — so no half medium is left behind.
   *
   * @param {Object} provider - The storage provider the bytes went to.
   * @param {Object} media - The medium whose upload failed.
   * @returns {Promise<void>}
   */
  static async _rollbackUpload(provider, media) {
    const prefix = mediaPrefix({
      tenantId: media.tenantId ?? null,
      mediaId: media.id,
    });

    try {
      await provider.deletePrefix({ prefix });
    } catch (error) {
      logger.warn(
        { err: error, prefix },
        "Rollback of a failed upload left orphans in storage",
      );
    }
  }

  /**
   * Stores an uploaded file: the type is decided from the content, the size is
   * checked against the limit of that type, images get their variants, and
   * only then do bytes and metadata land. Anything that fails takes the whole
   * upload with it — bytes already written are removed again.
   *
   * @param {Object} params
   * @param {string|null} params.tenantId - Owning tenant, null for instance media.
   * @param {Object} params.file - Upload as delivered by express-fileupload.
   * @param {Object} [params.metadata] - title, altText, tags, visibility.
   * @param {string} [params.uploadedBy] - Id of the uploading user.
   * @param {string[]} [params.bookingIds] - Linked bookings, for booking documents.
   * @returns {Promise<Object>} The stored medium.
   * @throws {BadRequestError} On oversized, unsupported or unprocessable files.
   */
  static async createMedia({
    tenantId,
    file,
    metadata = {},
    uploadedBy,
    bookingIds,
  }) {
    const data = file.data;

    // The express-fileupload backstop truncates instead of rejecting
    // when an operator turns `abortOnLimit` off.
    if (file.truncated) {
      throw new BadRequestError("file_too_large");
    }

    // No kind is known yet, so this only rejects what no limit could allow —
    // but it does so before sharp decodes tens of megabytes for nothing.
    assertWithinLimit(data.length, largestMediaLimitBytes());

    const detected = await detectUploadType(data);
    assertWithinLimit(
      data.length,
      maxBytesForKind(detected.kind),
      detected.kind,
    );

    const variants = detected.variants
      ? await generateImageVariants({
          data,
          mimeType: detected.mimeType,
          sourceWidth: detected.image?.width,
        })
      : [];

    const providerName = storage.configuredProviderName();
    const provider = storage.getStorageProvider(providerName);
    const mediaId = uuidv4();

    const media = Media.create({
      id: mediaId,
      tenantId: tenantId ?? null,
      kind: detected.kind,
      mimeType: detected.mimeType,
      size: data.length,
      checksum: crypto.createHash("sha256").update(data).digest("hex"),
      originalFileName: file.name,
      ...imageDimensions(detected),
      defaultWeight: detected.font?.defaultWeight ?? null,
      title: metadata.title || file.name,
      altText: metadata.altText || "",
      tags: metadata.tags || [],
      visibility: metadata.visibility || MEDIA_VISIBILITY.PUBLIC,
      uploadedBy: uploadedBy || null,
      bookingIds: normaliseBookingIds(bookingIds),
      storage: {
        provider: providerName,
        key: originalKey({
          tenantId: tenantId ?? null,
          mediaId,
          mimeType: detected.mimeType,
          fileName: file.name,
        }),
      },
      variants: variants.map((variant) => ({
        name: variant.name,
        format: variant.format,
        width: variant.width,
        height: variant.height,
        size: variant.size,
        checksum: variant.checksum,
        key: variantKey({
          tenantId: tenantId ?? null,
          mediaId,
          name: variant.name,
          format: variant.format,
        }),
      })),
    });

    return await MediaService._persist({
      provider,
      media,
      payloads: [
        { key: media.storage.key, data, contentType: detected.mimeType },
        ...variants.map((variant, index) => ({
          key: media.variants[index].key,
          data: variant.data,
          contentType: VARIANT_MIME_TYPE,
        })),
      ],
    });
  }

  /**
   * Writes the bytes of a medium and then its database record. Anything that
   * fails takes the whole medium with it — bytes already written are removed
   * again, so no half medium is left behind.
   *
   * @param {Object} params
   * @param {Object} params.provider - Storage provider to write to.
   * @param {Object} params.media - The medium to store.
   * @param {Array<{key: string, data: Buffer, contentType: string}>} params.payloads
   * @returns {Promise<Object>} The stored medium.
   */
  static async _persist({ provider, media, payloads }) {
    try {
      for (const payload of payloads) {
        await provider.put(payload);
      }

      return await MediaManager.storeMedia(media);
    } catch (error) {
      await MediaService._rollbackUpload(provider, media);
      throw error;
    }
  }

  /**
   * Takes a file of the legacy tree into the media library (§4.10). The upload
   * allowlist and the size limits are rules for what may come in, not for what
   * is already there — the import moves the stock as it stands, keeps the place
   * it had as its legacy path and leaves `uploadedBy` empty, because an
   * imported file has no known uploader. Variants follow with `regenerate`.
   *
   * @param {Object} params
   * @param {string|null} params.tenantId - Owning tenant, null for instance media.
   * @param {string} params.legacyPath - The place the file had in the old tree.
   * @param {Object} params.file - `{ name, data }` of the stored file.
   * @param {Object} [params.metadata] - title, tags, visibility.
   * @param {string[]} [params.bookingIds] - Linked bookings, for booking documents.
   * @returns {Promise<Object>} The stored medium.
   */
  static async importMedia({
    tenantId,
    legacyPath,
    file,
    metadata = {},
    bookingIds,
  }) {
    const data = file.data;
    const detected = await detectStoredType(data, file.name);

    const providerName = storage.configuredProviderName();
    const provider = storage.getStorageProvider(providerName);
    const mediaId = uuidv4();

    const media = Media.create({
      id: mediaId,
      tenantId: tenantId ?? null,
      kind: detected.kind,
      mimeType: detected.mimeType,
      size: data.length,
      checksum: crypto.createHash("sha256").update(data).digest("hex"),
      originalFileName: file.name,
      ...imageDimensions(detected),
      title: metadata.title || file.name,
      altText: "",
      tags: metadata.tags || [],
      visibility: metadata.visibility || MEDIA_VISIBILITY.PUBLIC,
      uploadedBy: null,
      bookingIds: normaliseBookingIds(bookingIds),
      legacyPath,
      storage: {
        provider: providerName,
        key: originalKey({
          tenantId: tenantId ?? null,
          mediaId,
          mimeType: detected.mimeType,
          fileName: file.name,
        }),
      },
      variants: [],
    });

    return await MediaService._persist({
      provider,
      media,
      payloads: [
        { key: media.storage.key, data, contentType: detected.mimeType },
      ],
    });
  }

  /**
   * Regenerates the variants of an image medium — the way stock catches up with
   * a changed preset set (§4.10). The variants are written to the provider the
   * medium lives on, never to the configured one: a medium only ever moves as a
   * whole. Variants that no longer belong to any preset are removed
   * best-effort; whatever survives is what `cleanup` finds later.
   *
   * @param {Object} media - The medium to regenerate.
   * @returns {Promise<{media: Object, added: string[], removed: string[]}>}
   */
  static async regenerateVariants(media) {
    const provider = MediaService.providerFor(media);
    const data = await provider.getBuffer({ key: media.storage.key });

    const detected = await detectStoredType(data, media.originalFileName);

    if (!detected.variants) {
      return { media, added: [], removed: [] };
    }

    const variants = await generateImageVariants({
      data,
      mimeType: detected.mimeType,
      sourceWidth: detected.image?.width,
    });

    const regenerated = variants.map((variant) => ({
      name: variant.name,
      format: variant.format,
      width: variant.width,
      height: variant.height,
      size: variant.size,
      checksum: variant.checksum,
      key: variantKey({
        tenantId: media.tenantId ?? null,
        mediaId: media.id,
        name: variant.name,
        format: variant.format,
      }),
    }));

    const keptKeys = new Set(regenerated.map((variant) => variant.key));
    const removed = (media.variants || [])
      .map((variant) => variant.key)
      .filter((key) => key && !keptKeys.has(key));

    // What the medium already has, by key. A regeneration that produces the
    // same bytes must leave the storage alone — a second run of the command
    // changes nothing.
    const existing = new Map(
      (media.variants || []).map((variant) => [variant.key, variant.checksum]),
    );

    const added = [];

    for (let index = 0; index < regenerated.length; index++) {
      const variant = regenerated[index];

      if (existing.get(variant.key) === variant.checksum) {
        continue;
      }

      await provider.put({
        key: variant.key,
        data: variants[index].data,
        contentType: VARIANT_MIME_TYPE,
      });
      added.push(variant.key);
    }

    if (added.length === 0 && removed.length === 0) {
      return { media, added, removed };
    }

    media.variants = regenerated;
    const stored = await MediaManager.storeMedia(media, false);

    if (removed.length > 0) {
      try {
        await provider.deleteMany({ keys: removed });
      } catch (error) {
        logger.warn(
          { err: error, mediaId: media.id, keys: removed },
          "Superseded variants could not be removed, leaving orphans in storage",
        );
      }
    }

    return { media: stored, added, removed };
  }

  /**
   * Stores a document the platform generated for one or more bookings
   * (receipt, invoice, cancellation) as a booking document medium.
   * `bookingIds` is the only thing that sets it apart: access follows the
   * receipt rule, its visibility is meaningless and it never appears in the
   * library listing. An aggregated document is one medium referencing every
   * booking of its group.
   *
   * @param {Object} params
   * @param {string} params.tenantId - Owning tenant.
   * @param {string[]} params.bookingIds - The bookings the document belongs to.
   * @param {Object} params.file - `{ name, data }` of the generated document.
   * @param {string[]} [params.tags] - Tags, e.g. `["invoice"]`.
   * @returns {Promise<Object>} The stored medium.
   */
  static async createBookingDocument({
    tenantId,
    bookingIds,
    file,
    tags = [],
  }) {
    if (!Array.isArray(bookingIds) || bookingIds.length === 0) {
      throw new BadRequestError("missing_booking_ids");
    }

    return await MediaService.createMedia({
      tenantId,
      file,
      bookingIds,
      metadata: {
        title: file.name,
        tags,
        // Meaningless for booking documents, but never the public default.
        visibility: MEDIA_VISIBILITY.INTERN,
      },
    });
  }

  /**
   * Stores a customer upload as a booking document:
   * the bytes as the customer upload service accepted them - checked,
   * scanned and an image encoded anew - encrypted before they reach the
   * storage, without variants, so no preview copy of a proof exists. Its
   * bookings are the only way to it; it never shows in the library or the
   * picker.
   *
   * @param {Object} params
   * @param {string} params.tenantId - Owning tenant.
   * @param {string[]} params.bookingIds - The bookings it is handed in for.
   * @param {Buffer} params.data - The accepted bytes.
   * @param {{mimeType: string, kind: string, image: Object|null}} params.detected
   *   The type of the bytes.
   * @param {string} params.fileName - The customer's file name.
   * @param {string} params.uploadedBy - Id of the customer.
   * @returns {Promise<Object>} The stored medium.
   */
  static async createCustomerUpload({
    tenantId,
    bookingIds,
    data,
    detected,
    fileName,
    uploadedBy,
  }) {
    if (!Array.isArray(bookingIds) || bookingIds.length === 0) {
      throw new BadRequestError("missing_booking_ids");
    }

    const providerName = storage.configuredProviderName();
    const provider = storage.getStorageProvider(providerName);
    const mediaId = uuidv4();

    const media = Media.create({
      id: mediaId,
      tenantId,
      kind: detected.kind,
      mimeType: detected.mimeType,
      size: data.length,
      checksum: crypto.createHash("sha256").update(data).digest("hex"),
      originalFileName: fileName,
      ...imageDimensions(detected),
      title: fileName,
      tags: [CUSTOMER_UPLOAD_TAG],
      visibility: MEDIA_VISIBILITY.INTERN,
      uploadedBy,
      bookingIds,
      encryption: ENCRYPTION,
      storage: {
        provider: providerName,
        key: originalKey({
          tenantId,
          mediaId,
          mimeType: detected.mimeType,
          fileName,
        }),
      },
      variants: [],
    });

    return await MediaService._persist({
      provider,
      media,
      payloads: [
        {
          key: media.storage.key,
          data: encryptUpload(data),
          contentType: "application/octet-stream",
        },
      ],
    });
  }

  /**
   * Resolves the provider a medium's bytes actually live on — reading always
   * follows the medium, never the instance configuration.
   *
   * @param {Object} media - The medium.
   * @returns {import("../storage/storage-provider").StorageProvider}
   */
  static providerFor(media) {
    return storage.getStorageProvider(media?.storage?.provider);
  }

  /**
   * Picks the variant a requested preset is served with: the variant itself if
   * it exists, otherwise the next larger one, otherwise the original. A preset
   * choice never produces a 404.
   *
   * @param {Object} media - The medium.
   * @param {string} [requestedSize] - Preset name from `?size=`.
   * @returns {Object|null} The variant to serve, null for the original.
   * @throws {BadRequestError} When the preset name is unknown.
   */
  static resolveVariant(media, requestedSize) {
    if (!requestedSize) {
      return null;
    }

    const preset = presetByName(requestedSize);

    if (!preset) {
      throw new BadRequestError("invalid_size", { allowed: PRESET_NAMES });
    }

    const available = new Map(
      (media.variants || []).map((variant) => [variant.name, variant]),
    );

    const ladder = IMAGE_PRESETS.filter(
      (candidate) => candidate.width >= preset.width,
    );

    for (const candidate of ladder) {
      if (available.has(candidate.name)) {
        return available.get(candidate.name);
      }
    }

    return null;
  }

  /**
   * Everything the binary endpoint needs to answer a request: which bytes to
   * read and how they may be cached (§4.6 of the media spec).
   *
   * @param {Object} media - The medium.
   * @param {string} [requestedSize] - Preset name from `?size=`.
   * @returns {Object} Key, headers and the resolved variant.
   * @throws {BadRequestError} When the preset name is unknown.
   */
  static describeDelivery(media, requestedSize) {
    const variant = MediaService.resolveVariant(media, requestedSize);

    // A booking document is never cached anywhere; its visibility is
    // meaningless, access follows its bookings.
    const isBookingDocument = media.isBookingDocument();
    const checksum = variant ? variant.checksum : media.checksum;

    let cacheControl = CACHE_POLICY.PUBLIC_IMMUTABLE;
    let etag = null;

    if (isBookingDocument) {
      cacheControl = CACHE_POLICY.PRIVATE_NO_STORE;
    } else if (media.visibility !== MEDIA_VISIBILITY.PUBLIC) {
      cacheControl = CACHE_POLICY.PRIVATE_NO_CACHE;
      etag = strongEtag(checksum);
    } else if (requestedSize) {
      // Only the bare original is immutable. A preset URL can start resolving
      // to a different variant — a degradation that a later regeneration
      // fills in, for one — so it always stays revalidatable.
      cacheControl = CACHE_POLICY.PUBLIC_REVALIDATE;
      etag = strongEtag(checksum);
    }

    return {
      variant,
      key: variant ? variant.key : media.storage.key,
      contentType: variant
        ? VARIANT_MIME_TYPE
        : media.mimeType || "application/octet-stream",
      contentLength: variant ? variant.size : media.size,
      // Serving an SVG inline would run its script in our origin; the original
      // of a vector medium is a download, its variants are the rendered image.
      // A customer upload is a download in a sandbox, never a page of our
      // origin.
      disposition:
        !variant && (media.mimeType === SVG_MIME_TYPE || media.encryption)
          ? `attachment; filename="${asciiFileName(media.originalFileName)}"`
          : "inline",
      contentSecurityPolicy: media.encryption ? "sandbox" : null,
      cacheControl,
      etag,
    };
  }

  /**
   * Opens a readable stream for a key of a medium.
   *
   * @param {Object} media - The medium.
   * @param {string} [key] - Key to read, defaults to the original.
   * @returns {Promise<import("node:stream").Readable>}
   */
  static async getStream(media, key) {
    if (media.encryption && (!key || key === media.storage.key)) {
      return Readable.from([await MediaService.getBuffer(media)]);
    }

    // Keys do not change when a medium moves, so the moved one reads the same.
    const open = (medium) =>
      MediaService.providerFor(medium).getStream({
        key: key || medium.storage.key,
      });

    let stream;
    try {
      stream = await open(media);
    } catch (error) {
      const moved = await MediaService._movedOn(media, error);
      if (!moved) throw error;
      return await open(moved);
    }

    // A stream may only find its file missing once it reads (WebDAV): before
    // the first byte it can still turn to the medium's new provider.
    const out = new PassThrough();
    let started = false;
    stream.once("data", () => {
      started = true;
    });
    stream.on("error", async (error) => {
      if (started) {
        out.destroy(error);
        return;
      }
      try {
        const moved = await MediaService._movedOn(media, error);
        if (!moved) {
          out.destroy(error);
          return;
        }
        const retry = await open(moved);
        retry.on("error", (retryError) => out.destroy(retryError));
        out.on("close", () => retry.destroy());
        retry.pipe(out);
      } catch (retryError) {
        out.destroy(retryError);
      }
    });
    stream.pipe(out, { end: true });
    out.on("close", () => stream.destroy());

    return out;
  }

  /**
   * Reads the full bytes of a medium — for callers that hand a file on as a
   * buffer instead of streaming it (mail attachments, document downloads).
   *
   * @param {Object} media - The medium.
   * @returns {Promise<Buffer>}
   */
  static async getBuffer(media) {
    const read = (medium) =>
      MediaService.providerFor(medium).getBuffer({ key: medium.storage.key });

    let data;
    try {
      data = await read(media);
    } catch (error) {
      const moved = await MediaService._movedOn(media, error);
      if (!moved) throw error;
      data = await read(moved);
    }
    return media.encryption ? decryptUpload(data) : data;
  }

  /**
   * The medium as it reads now, when a read of it found its file missing
   * because a relocation moved it on since it was loaded: the relocation
   * deletes the old copy once the medium reads from the new provider.
   *
   * @param {Object} media - The medium as the read loaded it.
   * @param {Error} error - What the read failed with.
   * @returns {Promise<Object|null>} The medium at its new provider, or null
   *   when the file is missing for another reason.
   */
  static async _movedOn(media, error) {
    const provider = MediaService.providerFor(media);
    const missing =
      error instanceof StorageNotFoundError || provider._isMissing?.(error);
    if (!missing || !media?.id) return null;

    const current = await MediaManager.getMedia(
      media.id,
      media.tenantId,
      DOMAIN,
    );
    if (!current || MediaService.providerFor(current).name === provider.name) {
      return null;
    }
    return current;
  }

  /**
   * Deletes a customer upload for good: its bytes first, then its document.
   * A storage that fails throws and leaves the document, so the caller notes
   * nothing and the job of customer uploads tries again - a sensitive proof
   * must not stay behind as an orphan.
   *
   * @param {Object} media - The medium of the customer upload.
   * @returns {Promise<void>}
   * @throws {Error} When the bytes could not be removed.
   */
  static async deleteCustomerUpload(media) {
    const prefix = mediaPrefix({
      tenantId: media.tenantId ?? null,
      mediaId: media.id,
    });
    await MediaService.providerFor(media).deletePrefix({ prefix });
    await MediaManager.removeMedia(media.id, media.tenantId);
  }

  /**
   * Deletes a medium: database document first, bytes best-effort afterwards.
   * The whole storage folder of the medium goes, not just the recorded keys —
   * otherwise an empty folder would stay behind on every deletion. A failed
   * byte removal leaves an orphan in the storage — accepted, the media CLI
   * cleans up.
   *
   * @param {Object} media - The medium to delete.
   * @returns {Promise<boolean>} True if the document was removed.
   */
  static async deleteMedia(media) {
    const removed = await MediaManager.removeMedia(media.id, media.tenantId);

    const prefix = mediaPrefix({
      tenantId: media.tenantId ?? null,
      mediaId: media.id,
    });

    try {
      await MediaService.providerFor(media).deletePrefix({ prefix });
    } catch (error) {
      logger.warn(
        { err: error, mediaId: media.id, prefix },
        "Media bytes could not be removed, leaving orphans in storage",
      );
    }

    return removed;
  }
}

MediaService.CUSTOMER_UPLOAD_TAG = CUSTOMER_UPLOAD_TAG;

module.exports = MediaService;

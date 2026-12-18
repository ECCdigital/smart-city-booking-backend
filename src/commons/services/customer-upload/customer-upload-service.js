const createComponentLogger = require("../../../middleware/logger");
const sharp = require("sharp");

const BookingManager = require("../../data-managers/booking-manager");
const GroupBookingManager = require("../../data-managers/group-booking-manager");
const { BookableManager } = require("../../data-managers/bookable-manager");
const MediaManager = require("../../data-managers/media-manager");
const TenantManager = require("../../data-managers/tenant-manager");
const InstanceManager = require("../../data-managers/instance-manager");
const MediaService = require("../media/media-service");
const mailService = require("../../mail-service");
const RateLimiter = require("../rate-limit/rate-limiter");
const limits = require("../rate-limit/limits");
const { DOMAIN, REACH } = require("../authorization");
const { detectUploadType } = require("../media/media-file-type");
const { imageMaxPixels } = require("../media/media-config");
const {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
} = require("../../../errors/BaseError");
const {
  CUSTOMER_UPLOAD_REVIEW,
} = require("../../schemas/customerUploadReferenceSchema");
const {
  FILES_PER_FIELD,
  UPLOAD_FIELD_CATEGORIES,
  UPLOAD_FIELD_TIMINGS,
  customerUploadLimits,
  effectiveCustomerUploadSettings,
  normalizeCustomerUploadSettings,
  VIRUS_SCAN,
  virusScanMode,
} = require("./customer-upload-rules");
const {
  LIVE_STATES,
  countsAgainstBooking,
  deriveCustomerUploadState,
  isFieldOpen,
  isWaiting,
  uploadFieldsOf,
} = require("./customer-upload-state");
const { ScannerUnavailableError, virusScanner } = require("./virus-scanner");
const {
  linkHolds,
  verifyCustomerUploadLink,
} = require("./customer-upload-link");

const logger = createComponentLogger("customer-upload-service");

const MEGABYTE = 1024 * 1024;

/**
 * The instance's settings of customer uploads and the limits they hold:
 * while the instance has them off, no tenant has them on.
 */
async function instanceUploads() {
  const settings = await InstanceManager.getCustomerUploads();
  return { settings, limits: customerUploadLimits(settings) };
}

/**
 * The tenant's settings as they hold under the instance's, and the limits.
 * The instance is read only for a tenant that has customer uploads on.
 */
async function tenantUploads(tenant) {
  const stored = normalizeCustomerUploadSettings(tenant?.customerUploads);
  if (!stored.enabled) {
    return { settings: stored, limits: customerUploadLimits() };
  }
  const ofInstance = await instanceUploads();
  return {
    settings: effectiveCustomerUploadSettings(stored, ofInstance.settings),
    limits: ofInstance.limits,
  };
}

/** The formats of an upload field by the type detected from the content. */
const FORMAT_OF_MIME_TYPE = Object.freeze({
  "application/pdf": "pdf",
  "image/jpeg": "jpeg",
  "image/png": "png",
});

/**
 * The reasons a customer upload is refused for,
 * each with its own code the storefront shows.
 */
const CUSTOMER_UPLOAD_REASONS = Object.freeze({
  BOOKING_NOT_FOUND: "booking_not_found",
  FIELD_NOT_FOUND: "customer_upload_field_not_found",
  UPLOAD_NOT_FOUND: "customer_upload_not_found",
  NOT_OPEN: "customer_upload_not_open",
  ALREADY_REVIEWED: "customer_upload_already_reviewed",
  FILE_MISSING: "customer_upload_file_missing",
  FORMAT: "customer_upload_format_not_allowed",
  SIZE: "customer_upload_too_large",
  FIELD_FULL: "customer_upload_field_full",
  BOOKING_LIMIT: "customer_upload_booking_limit",
  VIRUS_FOUND: "customer_upload_virus_found",
  SCANNER_UNAVAILABLE: "customer_upload_scanner_unavailable",
  RATE_LIMITED: "customer_upload_rate_limited",
  // A required upload field of the checkout without a file.
  REQUIRED_MISSING: "customer_upload_required_missing",
  // An upload of a group for other bookings: a
  // booking or field that is not one of the group's, one named twice, or
  // a choice a guest does not have.
  TARGET_INVALID: "customer_upload_target_invalid",
  // The signed link of a guest: not signed here,
  // or not for this booking; or the booking has ended.
  LINK_INVALID: "customer_upload_link_invalid",
  LINK_EXPIRED: "customer_upload_link_expired",
});

const R = CUSTOMER_UPLOAD_REASONS;

const isPending = isWaiting;

/** The category of an upload field, normal where it names none. */
const categoryOf = (field) => field?.category ?? UPLOAD_FIELD_CATEGORIES.NORMAL;

/**
 * The reference a booking holds of a stored customer upload. An upload of a
 * group handed in for several bookings names all of them in `sharedWith`.
 */
const referenceOf = (
  media,
  field,
  uploadedBy,
  sharedWith = [],
  virusScan = "clean",
) => ({
  source: "media",
  mediaId: media.id,
  url: null,
  fieldId: field.id,
  fieldLabel: field.label,
  category: categoryOf(field),
  originalFileName: media.originalFileName,
  mimeType: media.mimeType,
  size: media.size,
  virusScan,
  uploadedAt: Date.now(),
  uploadedBy,
  sharedWith,
  review: {
    status: CUSTOMER_UPLOAD_REVIEW.SUBMITTED,
    reason: "",
    reviewedAt: null,
    reviewedBy: null,
  },
});

/** The `sharedWith` of the references of an upload for some targets. */
const sharedWithOf = (targets) =>
  targets.length > 1
    ? targets.map(({ booking, field }) => ({
        bookingId: booking.id,
        fieldId: field.id,
        fieldLabel: field.label,
      }))
    : [];

/**
 * What a booking holds already: the files waiting in the field, and the
 * files and bytes that count against the booking.
 */
function countsOf(booking, fieldId, { replacing = null } = {}) {
  const held = (booking.customerUploads || []).filter(
    (reference) => reference.mediaId !== replacing,
  );
  const counted = held.filter(countsAgainstBooking);
  return {
    inField: held.filter((r) => isPending(r) && r.fieldId === fieldId).length,
    inBooking: counted.length,
    bytesInBooking: counted.reduce((sum, r) => sum + (r.size || 0), 0),
  };
}

/**
 * The one place a customer upload comes in (glossary "Kunden-Upload"): the
 * customer hands it in later on the page „Nachweise einreichen“, or with the
 * checkout. Every file runs through the same steps,
 * in this order, and the first one that fails stores nothing:
 *
 *   rights and booking → rate limit → size of the original against field
 *   and instance → number against field and booking (stored files only)
 *   → type by the content against the field's formats → clamd (INSTREAM)
 *   → an image encoded anew without EXIF and GPS → stored encrypted →
 *   the reference at the booking.
 *
 * Handing in later, the first two run before the body is parsed (`admit`),
 * so nobody without a booking makes the server read a file. At the
 * checkout the booking is the one being made: every file of the request
 * passes every check before the first one is stored, and the references go
 * into the booking before it is stored (`acceptAtCheckout`).
 */
class CustomerUploadService {
  /**
   * Rights and booking, then the rate limit: what the routes check before
   * a byte of the file is read.
   *
   * @param {Object} params
   * @param {string} params.tenantId
   * @param {string} params.bookingId
   * @param {string} params.fieldId
   * @param {string} params.userId The signed-in customer
   * @param {string} params.ip
   * @param {boolean} [params.forUpload] Whether a file comes: the field must
   *   exist and take uploads; a deletion only needs the booking
   * @returns {Promise<Object>} The context of the request
   */
  static async admit({
    tenantId,
    bookingId,
    fieldId,
    userId,
    ip,
    forUpload = true,
  }) {
    // The booking person's own booking alone, whoever asks.
    const booking = await BookingManager.getBooking(bookingId, tenantId, {
      reach: REACH.OWN,
      userId,
    });
    if (!booking) {
      throw new NotFoundError(R.BOOKING_NOT_FOUND, { bookingId });
    }
    return CustomerUploadService._admitTo(booking, {
      fieldId,
      userId,
      ip,
      forUpload,
    });
  }

  /**
   * The booking a signed link names: the booking of the route, not ended
   * yet. The link stands in for the sign-in; nothing else of the tenant
   * opens. Only a guest gets one where a storefront runs; without one,
   * the customer of an account's booking gets one too (`usesSignedLink`),
   * so the link is not refused for an account's booking. The link of a
   * series opens each booking of its group.
   *
   * @param {Object} params
   * @param {string} params.tenantId
   * @param {string} params.bookingId
   * @param {string} params.link The token of the link
   * @param {number} [params.now]
   * @returns {Promise<Object>} The booking
   */
  static async bookingOfLink({ tenantId, bookingId, link, now = Date.now() }) {
    const named = verifyCustomerUploadLink(link);
    if (!named || named.tenantId !== tenantId) {
      throw new ForbiddenError(R.LINK_INVALID);
    }
    const opens = named.groupBookingId
      ? (await CustomerUploadService._groupOfLink(named)).bookingIds.includes(
          bookingId,
        )
      : named.bookingId === bookingId;
    if (!opens) {
      throw new ForbiddenError(R.LINK_INVALID);
    }
    const booking = await BookingManager.getBooking(
      bookingId,
      tenantId,
      DOMAIN,
    );
    if (!booking) {
      throw new ForbiddenError(R.LINK_INVALID);
    }
    if (!linkHolds(booking, now)) {
      throw new ForbiddenError(R.LINK_EXPIRED);
    }
    return booking;
  }

  /**
   * The bookings a signed link opens, for the page „Nachweise einreichen“:
   * the one booking of a booking's link, the bookings of the group not
   * ended yet of a series' link, in the order of the group.
   *
   * @param {Object} params
   * @param {string} params.tenantId
   * @param {string} params.link The token of the link
   * @param {number} [params.now]
   * @returns {Promise<Object[]>} The bookings, never none
   */
  static async bookingsOfLink({ tenantId, link, now = Date.now() }) {
    const named = verifyCustomerUploadLink(link);
    if (!named || named.tenantId !== tenantId) {
      throw new ForbiddenError(R.LINK_INVALID);
    }
    if (!named.groupBookingId) {
      return [
        await CustomerUploadService.bookingOfLink({
          tenantId,
          bookingId: named.bookingId,
          link,
          now,
        }),
      ];
    }
    const group = await CustomerUploadService._groupOfLink(named);
    const bookings = await Promise.all(
      group.bookingIds.map((id) =>
        BookingManager.getBooking(id, tenantId, DOMAIN),
      ),
    );
    const open = bookings.filter(
      (booking) => booking && linkHolds(booking, now),
    );
    if (open.length === 0) {
      throw new ForbiddenError(R.LINK_EXPIRED);
    }
    return open;
  }

  /** The group a series' link names; none is a link refused. */
  static async _groupOfLink({ tenantId, groupBookingId }) {
    const group = await GroupBookingManager.getGroupBooking(
      tenantId,
      groupBookingId,
      false,
      DOMAIN,
    );
    if (!group) {
      throw new ForbiddenError(R.LINK_INVALID);
    }
    return group;
  }

  /**
   * {@link admit} for a guest with the signed link of the booking:
   * the same field checks and rate limits as for
   * a booking person, per booking and IP.
   *
   * @param {Object} params As {@link admit}, `link` in place of `userId`
   * @returns {Promise<Object>} The context of the request
   */
  static async admitByLink({
    tenantId,
    bookingId,
    fieldId,
    link,
    ip,
    forUpload = true,
  }) {
    const booking = await CustomerUploadService.bookingOfLink({
      tenantId,
      bookingId,
      link,
    });
    return CustomerUploadService._admitTo(booking, {
      fieldId,
      userId: null,
      // A series' link chooses among the bookings of its group.
      seriesId: verifyCustomerUploadLink(link)?.groupBookingId ?? null,
      ip,
      forUpload,
    });
  }

  /**
   * What the page „Nachweise einreichen“ of a guest shows of the booking of
   * the link: its provider, its time, the titles of
   * its offers and the derived state of its uploads - no more of it.
   *
   * @param {Object} booking Of {@link bookingOfLink}
   * @returns {Promise<{tenant: Object, booking: Object}>}
   */
  static async guestViewOf(booking) {
    const { tenant, bookings } = await CustomerUploadService.guestViewsOf([
      booking,
    ]);
    return { tenant, booking: bookings[0] };
  }

  /**
   * {@link guestViewOf} for all bookings a link opens, of one tenant.
   *
   * @param {Object[]} bookings Of {@link bookingsOfLink}
   * @returns {Promise<{tenant: Object, bookings: Object[]}>}
   */
  static async guestViewsOf(bookings) {
    const { tenantId } = bookings[0];
    const tenant = await TenantManager.getTenant(tenantId, DOMAIN);
    const states = await CustomerUploadService.statesOf(bookings);
    return {
      tenant: { id: tenantId, name: tenant?.name ?? "" },
      bookings: bookings.map((booking) => ({
        id: booking.id,
        tenantId: booking.tenantId,
        timeBegin: booking.timeBegin ?? null,
        timeEnd: booking.timeEnd ?? null,
        bookableItems: (booking.bookableItems || []).map((item) => ({
          bookableId: item.bookableId,
          _bookableUsed: { title: item._bookableUsed?.title ?? "" },
        })),
        customerUploadState: states.get(booking.id) ?? null,
      })),
    };
  }

  /** The field and the rate limit at an admitted booking. */
  static async _admitTo(
    booking,
    { fieldId, userId, seriesId = null, ip, forUpload },
  ) {
    const tenantId = booking.tenantId;
    const bookingId = booking.id;
    const context = { tenantId, booking, fieldId, userId, seriesId };

    if (forUpload) {
      const {
        settings,
        fields,
        limits: uploadLimits,
      } = await CustomerUploadService._fieldsOf(booking);
      const field = settings.enabled
        ? fields.find((candidate) => candidate.id === fieldId)
        : null;
      if (!field) {
        throw new NotFoundError(R.FIELD_NOT_FOUND, { fieldId });
      }
      if (!isFieldOpen(field, booking)) {
        throw new ConflictError(R.NOT_OPEN, { fieldId });
      }
      context.field = field;
      context.limits = uploadLimits;
    }

    const gate = await RateLimiter.consumeAll(
      limits.customerUploadLimits({ bookingId, userId, ip }),
    );
    if (!gate.allowed) {
      throw new TooManyRequestsError(R.RATE_LIMITED, {
        retryAfterSeconds: gate.retryAfterSeconds,
      });
    }

    return context;
  }

  /**
   * The other bookings of the group an upload counts for too,
   * as the booking person chose them: `{
   * bookingId, fieldId }` each - there is no rule which fields are "the
   * same". Each is a booking of the group of the request's booking, the
   * booking person's own, with the field taking uploads there, and no
   * booking twice. A booking's link covers that one booking: it has no
   * choice. A series' link chooses among the bookings of its group whose
   * link still holds.
   *
   * @param {Object} context Of {@link admit}
   * @param {Array<{bookingId: string, fieldId: string}>|null} alsoFor
   * @returns {Promise<{targets: Array<{booking: Object, field: Object}>,
   *   groupBookingId: string|null}>} The other bookings with their field
   */
  static async targetsOf(context, alsoFor) {
    const none = { targets: [], groupBookingId: null };
    if (alsoFor === null || alsoFor === undefined) return none;
    if (!Array.isArray(alsoFor)) {
      throw new BadRequestError(R.TARGET_INVALID);
    }
    if (alsoFor.length === 0) return none;

    const { tenantId, booking, userId, seriesId = null } = context;
    if (!userId && !seriesId) {
      throw new BadRequestError(R.TARGET_INVALID, { guest: true });
    }
    const group = await GroupBookingManager.getGroupBookingByBookingId(
      tenantId,
      booking.id,
      false,
      DOMAIN,
    );
    const members = new Set(
      !userId && group?.id !== seriesId ? [] : group?.bookingIds || [],
    );

    const seen = new Set([booking.id]);
    const targets = [];
    for (const target of alsoFor) {
      const bookingId = target?.bookingId;
      const fieldId = target?.fieldId;
      if (
        typeof bookingId !== "string" ||
        typeof fieldId !== "string" ||
        seen.has(bookingId) ||
        !members.has(bookingId)
      ) {
        throw new BadRequestError(R.TARGET_INVALID, { bookingId });
      }
      seen.add(bookingId);

      // The booking person's own booking alone, as for the request's one;
      // with a series' link one its link still opens.
      const other = userId
        ? await BookingManager.getBooking(bookingId, tenantId, {
            reach: REACH.OWN,
            userId,
          })
        : await BookingManager.getBooking(bookingId, tenantId, DOMAIN);
      if (!other || (!userId && !linkHolds(other))) {
        throw new BadRequestError(R.TARGET_INVALID, { bookingId });
      }
      const { settings, fields } = await CustomerUploadService._fieldsOf(other);
      const field = settings.enabled
        ? fields.find((candidate) => candidate.id === fieldId)
        : null;
      if (!field) {
        throw new NotFoundError(R.FIELD_NOT_FOUND, { bookingId, fieldId });
      }
      if (!isFieldOpen(field, other)) {
        throw new ConflictError(R.NOT_OPEN, { bookingId, fieldId });
      }
      targets.push({ booking: other, field });
    }
    return { targets, groupBookingId: group.id };
  }

  /**
   * Hands a file in for an upload field of the booking - in a group, for
   * the chosen fields of other bookings of the group too:
   * one medium with the ids of all of them and a
   * reference at each. The file counts at each booking against its field
   * and the limit of the booking.
   *
   * @param {Object} context Of {@link admit}
   * @param {Object} file The upload as express-fileupload delivers it
   * @param {Object} [options]
   * @param {string} [options.replacing] The medium the file takes the place
   *   of: it does not count against the limits
   * @param {Array<{bookingId: string, fieldId: string}>} [options.alsoFor]
   *   The other bookings of the group and their fields, see
   *   {@link targetsOf}; not with a replacement
   * @param {boolean} [options.notify] Whether the staff is told of it
   * @returns {Promise<Object>} The stored medium
   */
  static async upload(
    context,
    file,
    { replacing = null, alsoFor = null, notify = true } = {},
  ) {
    const { tenantId, booking, field, limits: instance, userId } = context;

    const { targets: others, groupBookingId } = replacing
      ? { targets: [], groupBookingId: null }
      : await CustomerUploadService.targetsOf(context, alsoFor);
    // One file, one category: a sensitive file is deleted with its check,
    // a normal one stays - shared between both it would be neither.
    const mixed = others.find(
      (target) => categoryOf(target.field) !== categoryOf(field),
    );
    if (mixed) {
      throw new BadRequestError(R.TARGET_INVALID, {
        bookingId: mixed.booking.id,
        fieldId: mixed.field.id,
        category: categoryOf(mixed.field),
      });
    }
    const targets = [{ booking, field }, ...others];

    // Only files still stored count, at every booking the file is for.
    const {
      data: accepted,
      detected,
      virusScan,
    } = await CustomerUploadService._accept(file, {
      tenantId,
      bookingId: booking.id,
      field,
      instance,
      ...countsOf(booking, field.id, { replacing }),
      alsoFor: others.map((target) => ({
        at: { bookingId: target.booking.id },
        field: target.field,
        ...countsOf(target.booking, target.field.id),
      })),
    });

    const media = await MediaService.createCustomerUpload({
      tenantId,
      bookingIds: targets.map((target) => target.booking.id),
      data: accepted,
      detected,
      fileName: file.name || "upload",
      uploadedBy: userId,
    });

    const sharedWith = sharedWithOf(targets);
    const added = [];
    for (const target of targets) {
      // Only while the booking still takes uploads: one cancelled while
      // the file was scanned gets none.
      const ok = await BookingManager.addCustomerUpload(
        tenantId,
        target.booking.id,
        referenceOf(media, target.field, userId, sharedWith, virusScan),
        { statuses: [...LIVE_STATES] },
      );
      if (!ok) {
        await CustomerUploadService._withdraw(tenantId, media, targets, added);
        const still = await BookingManager.getBooking(
          target.booking.id,
          tenantId,
          DOMAIN,
        );
        if (still) {
          throw new ConflictError(R.NOT_OPEN, {
            fieldId: target.field.id,
            ...(target.booking.id !== booking.id
              ? { bookingId: target.booking.id }
              : {}),
          });
        }
        throw new NotFoundError(R.BOOKING_NOT_FOUND, {
          bookingId: target.booking.id,
        });
      }
      added.push(target);
    }

    // Two uploads at once may both have passed the count above: the later
    // one gives its place back, at every booking.
    for (const target of targets) {
      const now = await BookingManager.getBooking(
        target.booking.id,
        tenantId,
        DOMAIN,
      );
      const pendingNow = (now?.customerUploads || []).filter(
        (r) =>
          isPending(r) &&
          r.fieldId === target.field.id &&
          r.mediaId !== replacing,
      );
      if (pendingNow.length > FILES_PER_FIELD) {
        await CustomerUploadService._withdraw(tenantId, media, targets, added);
        throw new BadRequestError(R.FIELD_FULL, {
          maxFiles: FILES_PER_FIELD,
          ...(target.booking.id !== booking.id
            ? { bookingId: target.booking.id }
            : {}),
        });
      }
      // The limits of the booking, against the files stored before this
      // one - in the order of the writes, as `$push` appends: of two
      // uploads at once the later one gives its place back.
      const held = now?.customerUploads || [];
      const at = held.findIndex((r) => r.mediaId === media.id);
      const earlier = at === -1 ? held : held.slice(0, at);
      const counts = countsOf({ customerUploads: earlier }, target.field.id, {
        replacing,
      });
      if (
        counts.inBooking + 1 > instance.maxFilesPerBooking ||
        counts.bytesInBooking + (media.size || 0) >
          instance.maxTotalSizeMbPerBooking * MEGABYTE
      ) {
        await CustomerUploadService._withdraw(tenantId, media, targets, added);
        throw new BadRequestError(R.BOOKING_LIMIT, {
          fieldId: target.field.id,
          maxFiles: instance.maxFilesPerBooking,
          maxTotalSizeMb: instance.maxTotalSizeMbPerBooking,
          ...(target.booking.id !== booking.id
            ? { bookingId: target.booking.id }
            : {}),
        });
      }
    }

    logger.info(
      `${tenantId} -- customer upload ${media.id} for field ${field.id} of booking ${booking.id}${
        others.length
          ? ` and ${others.map((t) => `${t.field.id} of ${t.booking.id}`).join(", ")}`
          : ""
      }`,
    );
    // A replacement tells the staff once it is complete; handed in with
    // others, the request tells once for all.
    if (!replacing && notify) {
      await CustomerUploadService._tellSubmitted(context, {
        targets,
        groupBookingId,
      });
    }
    return media;
  }

  /**
   * Every proof of a booking at once, the button „Nachweise einreichen“:
   * new files for its upload fields and
   * replacements of uploads not checked yet, in the order of the request.
   * Each file runs through {@link upload} on its own, against what the
   * booking holds by then: a refused file stores nothing and leaves the
   * others standing, a refused replacement keeps the old file. Then one
   * notice „Nachweis eingereicht“ for the fields of the files stored, none
   * where every file was refused.
   *
   * A new file may name fields of other bookings of the booking person's
   * group it counts for too (`alsoFor`): one
   * medium for all of them, one notice for the group.
   *
   * @param {Object} context Of {@link admit}, `forUpload: false`
   * @param {Array<{fieldId: string, replacing: string|null, file: Object, alsoFor?: Object[]}>} entries
   * @returns {Promise<{stored: Object[], refused: Object[]}>} The stored
   *   media, and per refused file its position in `entries`, field,
   *   replaced upload, name, code and params
   */
  static async submitAll(context, entries) {
    // A series' link chooses among the bookings of its group, as one upload.
    const { tenantId, userId, seriesId = null } = context;
    if (!entries?.length) {
      throw new BadRequestError(R.FILE_MISSING);
    }

    const { settings, fields, limits } = await CustomerUploadService._fieldsOf(
      context.booking,
    );
    let booking = context.booking;
    const stored = [];
    const refused = [];
    const replaced = new Set();

    for (const [
      index,
      { fieldId, replacing = null, file, alsoFor = null },
    ] of entries.entries()) {
      try {
        const field = settings.enabled
          ? fields.find((candidate) => candidate.id === fieldId)
          : null;
        if (!field) {
          throw new NotFoundError(R.FIELD_NOT_FOUND, { fieldId });
        }
        if (!isFieldOpen(field, booking)) {
          throw new ConflictError(R.NOT_OPEN, { fieldId });
        }
        if (replacing && replaced.has(replacing)) {
          throw new NotFoundError(R.UPLOAD_NOT_FOUND, { mediaId: replacing });
        }
        const ofFile = {
          tenantId,
          booking,
          field,
          fieldId,
          userId,
          seriesId,
          limits,
        };
        if (replacing) {
          CustomerUploadService._pendingReference(ofFile, replacing);
        }

        const media = await CustomerUploadService.upload(ofFile, file, {
          replacing,
          alsoFor: replacing ? null : alsoFor,
          notify: false,
        });
        if (replacing) {
          await CustomerUploadService._replaced(
            tenantId,
            booking.id,
            replacing,
            media,
          );
          replaced.add(replacing);
        }
        stored.push({ media, field });
      } catch (error) {
        if (!CustomerUploadService._isRefusal(error)) throw error;
        refused.push({
          index,
          fieldId,
          replacing,
          fileName: file?.name ?? "",
          code: error.code,
          params: { fieldId, ...error.params },
        });
      }
      // The next file counts against what the booking holds now.
      booking =
        (await BookingManager.getBooking(booking.id, tenantId, DOMAIN)) ??
        booking;
    }

    logger.info(
      `${tenantId} -- ${stored.length} customer upload(s) handed in at once for booking ${booking.id}, ${refused.length} refused`,
    );
    if (stored.length > 0) {
      const storedFields = [...new Set(stored.map((entry) => entry.field))];
      // A file for other bookings of the group too: one notice for the
      // group, naming all of them.
      const others = [
        ...new Set(stored.flatMap((entry) => entry.media.bookingIds || [])),
      ].filter((id) => id !== booking.id);
      const group = others.length
        ? await GroupBookingManager.getGroupBookingByBookingId(
            tenantId,
            booking.id,
            false,
            DOMAIN,
          )
        : null;
      await CustomerUploadService._tellSubmitted(
        { tenantId, booking, field: storedFields[0] },
        {
          targets: [
            ...storedFields.map((field) => ({ booking, field })),
            ...others.map((id) => ({
              booking: { id },
              field: storedFields[0],
            })),
          ],
          groupBookingId: group?.id ?? null,
        },
      );
    }
    return { stored: stored.map((entry) => entry.media), refused };
  }

  /** Whether an error refuses one file, not the whole request. */
  static _isRefusal(error) {
    return (
      typeof error?.code === "string" &&
      error.code.startsWith("customer_upload_") &&
      error.code !== R.RATE_LIMITED
    );
  }

  /**
   * Takes an upload back from the bookings it was handed in for: the
   * references already added, then the medium, which goes with its last
   * booking.
   */
  static async _withdraw(tenantId, media, targets, added) {
    for (const target of targets) {
      if (added.includes(target)) {
        await CustomerUploadService._takeOff(
          tenantId,
          target.booking.id,
          media.id,
        );
      } else {
        await CustomerUploadService._release(
          tenantId,
          target.booking.id,
          media.id,
        );
      }
    }
  }

  /**
   * The customer uploads of a checkout: the files
   * of the upload fields "in the checkout" of the booking being made. Every
   * file passes every check before the first one is stored; a refusal
   * stores nothing. A required field of the checkout without a file is a
   * refusal of its own. The booking is not stored yet: the caller puts the
   * references into it and stores it, and hands the references to
   * {@link releaseAll} where that fails.
   *
   * @param {Object} params
   * @param {Object} params.booking The booking as prepared, with its id
   * @param {Array<{fieldId: string, file: Object}>} params.files The files
   *   of the request, each with the field it is for
   * @param {string|null} params.uploadedBy The booking person
   * @returns {Promise<Object[]>} The references for the booking
   */
  static async acceptAtCheckout({ booking, files = [], uploadedBy = null }) {
    return CustomerUploadService._acceptWithBooking({
      booking,
      files,
      uploadedBy,
      fields: await CustomerUploadService._checkoutFieldsOfBooking(booking),
      requireAll: true,
    });
  }

  /**
   * The files the staff hands in with a manual booking, for any of its
   * upload fields, whatever their timing: the checks of the checkout, no
   * field required. As at the checkout the booking is not stored yet; the
   * references are pending, and the caller accepts them once the booking
   * is stored ({@link CustomerUploadReview.review}).
   *
   * @param {Object} params As {@link acceptAtCheckout}, `uploadedBy` the
   *   staff member
   * @returns {Promise<Object[]>} The references for the booking
   */
  static async acceptByStaff({ booking, files = [], uploadedBy = null }) {
    if (files.length === 0) return [];
    return CustomerUploadService._acceptWithBooking({
      booking,
      files,
      uploadedBy,
      fields: await CustomerUploadService._snapshotFieldsOfBooking(booking),
      requireAll: false,
    });
  }

  /** The common part of {@link acceptAtCheckout} and {@link acceptByStaff}. */
  static async _acceptWithBooking({
    booking,
    files,
    uploadedBy,
    fields: checkoutFields,
    requireAll,
  }) {
    const filesOf = new Map(checkoutFields.map((field) => [field.id, []]));
    for (const { fieldId, file } of files) {
      if (!filesOf.has(fieldId)) {
        throw new BadRequestError(R.FIELD_NOT_FOUND, { fieldId });
      }
      filesOf.get(fieldId).push(file);
    }

    const missing = checkoutFields.filter(
      (field) =>
        requireAll && field.required && filesOf.get(field.id).length === 0,
    );
    if (missing.length > 0) {
      throw new BadRequestError(R.REQUIRED_MISSING, {
        fieldIds: missing.map((field) => field.id),
        labels: missing.map((field) => field.label),
      });
    }

    if (checkoutFields.length === 0) return [];

    // Every check first: the counts grow with each file of the request.
    const { limits: instance } = await instanceUploads();
    const accepted = [];
    let bytesInBooking = 0;
    for (const field of checkoutFields) {
      const ofField = filesOf.get(field.id);
      for (const [index, file] of ofField.entries()) {
        const result = await CustomerUploadService._accept(file, {
          tenantId: booking.tenantId,
          bookingId: booking.id,
          field,
          instance,
          inField: index,
          inBooking: accepted.length,
          bytesInBooking,
        });
        // The bytes as stored, an image encoded anew, as later uploads count them.
        bytesInBooking += result.data.length;
        accepted.push({ field, file, ...result });
      }
    }

    // Then stored; a failure takes back what was stored before it.
    const references = [];
    try {
      for (const { field, file, data, detected, virusScan } of accepted) {
        const media = await MediaService.createCustomerUpload({
          tenantId: booking.tenantId,
          bookingIds: [booking.id],
          data,
          detected,
          fileName: file.name || "upload",
          uploadedBy,
        });
        references.push(referenceOf(media, field, uploadedBy, [], virusScan));
      }
    } catch (error) {
      await CustomerUploadService.releaseAll(
        booking.tenantId,
        booking.id,
        references,
      );
      throw error;
    }

    if (references.length > 0) {
      logger.info(
        `${booking.tenantId} -- ${references.length} customer upload(s) with the checkout of booking ${booking.id}`,
      );
    }
    return references;
  }

  /**
   * The upload fields of the tenant's bookables in a public answer, as
   * customer uploads hold for the tenant - by its switch and the
   * instance's. The tenant is read once, and only once a bookable has upload
   * fields; while customer uploads are off, a public answer names none
   * (ECCdigital/tickets#1764).
   *
   * - `withoutDefinitionsWhileOff(answer)`: the public answer of a bookable,
   *   without its `uploadFieldDefinitions` while customer uploads are off
   * - `checkoutFieldsOf(bookable)`: the fields "in the checkout" a checkout
   *   shows, each with the size limit that counts - the field's, at most
   *   the instance's. None of the timing, deadline or category details the
   *   checkout does not need
   * - `releaseFieldsOf(bookable)`: the fields "before the release", as the
   *   status page of the storefront names them: each by its label and
   *   whether it is required, nothing of the rest of the definition
   *
   * @param {string} tenantId
   * @returns {{
   *   withoutDefinitionsWhileOff: (answer: Object) => Promise<Object>,
   *   checkoutFieldsOf: (bookable: Object) => Promise<Object[]>,
   *   releaseFieldsOf: (bookable: Object) => Promise<Array<{id: string, label: string, required: boolean}>>,
   * }}
   */
  static publicUploadFields(tenantId) {
    let held = null;
    const uploads = () => {
      held ??= TenantManager.getTenant(tenantId, DOMAIN).then(tenantUploads);
      return held;
    };
    const fieldsOf = async (bookable, timing) => {
      const definitions = (bookable?.uploadFieldDefinitions || []).filter(
        (field) => field?.timing === timing,
      );
      if (definitions.length === 0) return { definitions };
      const { settings, limits } = await uploads();
      return { definitions: settings.enabled ? definitions : [], limits };
    };

    return {
      async withoutDefinitionsWhileOff(answer) {
        if (!(answer?.uploadFieldDefinitions?.length > 0)) return answer;
        if ((await uploads()).settings.enabled) return answer;
        // eslint-disable-next-line no-unused-vars
        const { uploadFieldDefinitions, ...rest } = answer;
        return rest;
      },

      async checkoutFieldsOf(bookable) {
        const { definitions, limits: instance } = await fieldsOf(
          bookable,
          UPLOAD_FIELD_TIMINGS.CHECKOUT,
        );
        return definitions.map((field) => ({
          id: field.id,
          label: field.label,
          hint: field.hint ?? "",
          consentText: field.consentText ?? "",
          required: Boolean(field.required),
          maxFiles: FILES_PER_FIELD,
          formats: field.formats,
          maxFileSizeMb: Math.min(
            field.maxFileSizeMb ?? instance.maxFileSizeMb,
            instance.maxFileSizeMb,
          ),
        }));
      },

      async releaseFieldsOf(bookable) {
        const { definitions } = await fieldsOf(
          bookable,
          UPLOAD_FIELD_TIMINGS.BEFORE_RELEASE,
        );
        return definitions.map((field) => ({
          id: field.id,
          label: field.label,
          required: Boolean(field.required),
        }));
      },
    };
  }

  /**
   * Whether customer uploads hold for the tenant: its switch on, and the
   * instance's.
   *
   * @param {string} tenantId
   * @returns {Promise<boolean>}
   */
  static async enabledFor(tenantId) {
    const tenant = await TenantManager.getTenant(tenantId, DOMAIN);
    return (await tenantUploads(tenant)).settings.enabled === true;
  }

  /**
   * The customer uploads of a group checkout, first part:
   * every file of the request passes every check
   * before a booking or a file is stored. Each file names the bookings of
   * the group and the upload field of each it is for, `targets[key]` a
   * list of `{ attempt, fieldId }` with `attempt` the index of the booking
   * attempt as sent - there is no rule which fields are "the same"; a
   * guest chooses as a signed-in booking person does. Every
   * required upload field "in the checkout" of every booking needs a file.
   * A file counts at each of its bookings against the field and the limit
   * of the booking.
   *
   * @param {Object} params
   * @param {string} params.tenantId
   * @param {Object[]} params.attempts The booking attempts as sent
   * @param {Array<{key: string, file: Object}>} params.files
   * @param {Object<string, Array<{attempt: number, fieldId: string}>>}
   *   params.targets By the key of each file
   * @returns {Promise<Object[]>} The accepted files, each with its bytes and
   *   its targets `{ attempt, field }`, for {@link storeAtGroupCheckout}
   */
  static async checkAtGroupCheckout({
    tenantId,
    attempts,
    files = [],
    targets = {},
  }) {
    const fieldsOf = await CustomerUploadService._groupCheckoutFieldsOf(
      tenantId,
      attempts,
    );
    if (
      files.length > 0 &&
      (targets === null ||
        typeof targets !== "object" ||
        Array.isArray(targets))
    ) {
      throw new BadRequestError(R.TARGET_INVALID);
    }

    const resolved = files.map(({ key, file }) => ({
      key,
      file,
      targets: CustomerUploadService._groupTargetsOf(targets[key], {
        key,
        fieldsOf,
      }),
    }));

    const missing = [];
    fieldsOf.forEach((fields, attempt) => {
      for (const field of fields) {
        if (!field.required) continue;
        const handedIn = resolved.some((entry) =>
          entry.targets.some(
            (target) => target.attempt === attempt && target.field === field,
          ),
        );
        if (!handedIn) missing.push({ attempt, field });
      }
    });
    if (missing.length > 0) {
      throw new BadRequestError(R.REQUIRED_MISSING, {
        fieldIds: [...new Set(missing.map(({ field }) => field.id))],
        labels: [...new Set(missing.map(({ field }) => field.label))],
        attempts: [...new Set(missing.map(({ attempt }) => attempt))],
      });
    }

    if (resolved.length === 0) return [];

    // Every check first: the counts of each booking grow with each file of
    // the request that is for it.
    const { limits: instance } = await instanceUploads();
    const counts = attempts.map(() => ({
      inBooking: 0,
      bytesInBooking: 0,
      inField: new Map(),
    }));
    const countsAt = ({ attempt, field }) => ({
      at: { attempt },
      field,
      inField: counts[attempt].inField.get(field.id) ?? 0,
      inBooking: counts[attempt].inBooking,
      bytesInBooking: counts[attempt].bytesInBooking,
    });

    const accepted = [];
    for (const { file, targets: ofFile } of resolved) {
      const [first, ...others] = ofFile;
      const result = await CustomerUploadService._accept(file, {
        tenantId,
        bookingId: null,
        instance,
        ...countsAt(first),
        alsoFor: others.map(countsAt),
      });
      for (const { attempt, field } of ofFile) {
        const count = counts[attempt];
        count.inBooking += 1;
        count.bytesInBooking += result.data.length;
        count.inField.set(field.id, (count.inField.get(field.id) ?? 0) + 1);
      }
      accepted.push({ file, targets: ofFile, ...result });
    }
    return accepted;
  }

  /**
   * The customer uploads of a group checkout, second part:
   * the members are stored; each accepted file
   * becomes one medium with the ids of its bookings and a reference at
   * each. Where a write fails, what was written of the uploads is taken
   * back and the error thrown; the caller takes the members back.
   *
   * @param {Object} params
   * @param {string} params.tenantId
   * @param {Object[]} params.accepted Of {@link checkAtGroupCheckout}
   * @param {Object[]} params.bookings The stored members, by the index of
   *   their attempt as sent
   * @param {string|null} params.uploadedBy The booking person
   * @returns {Promise<Map<string, Object[]>>} The references by booking id
   */
  static async storeAtGroupCheckout({
    tenantId,
    accepted,
    bookings,
    uploadedBy = null,
  }) {
    const references = new Map();
    const written = [];
    try {
      for (const { file, data, detected, targets, virusScan } of accepted) {
        const ofFile = targets.map(({ attempt, field }) => ({
          booking: bookings[attempt],
          field,
        }));
        const media = await MediaService.createCustomerUpload({
          tenantId,
          bookingIds: ofFile.map((target) => target.booking.id),
          data,
          detected,
          fileName: file.name || "upload",
          uploadedBy,
        });
        const added = [];
        written.push({ media, targets: ofFile, added });
        const sharedWith = sharedWithOf(ofFile);
        for (const target of ofFile) {
          const reference = referenceOf(
            media,
            target.field,
            uploadedBy,
            sharedWith,
            virusScan,
          );
          if (
            !(await BookingManager.addCustomerUpload(
              tenantId,
              target.booking.id,
              reference,
            ))
          ) {
            throw new NotFoundError(R.BOOKING_NOT_FOUND, {
              bookingId: target.booking.id,
            });
          }
          added.push(target);
          const list = references.get(target.booking.id) ?? [];
          list.push(reference);
          references.set(target.booking.id, list);
        }
      }
    } catch (error) {
      for (const { media, targets, added } of written) {
        try {
          await CustomerUploadService._withdraw(
            tenantId,
            media,
            targets,
            added,
          );
        } catch (releaseError) {
          logger.error(
            { err: releaseError, tenantId, mediaId: media.id },
            "Customer upload of a group checkout that did not come about not released",
          );
        }
      }
      throw error;
    }

    if (written.length > 0) {
      logger.info(
        `${tenantId} -- ${written.length} customer upload(s) with the checkout of the group of ${bookings
          .map((b) => b.id)
          .join(", ")}`,
      );
    }
    return references;
  }

  /**
   * The upload fields "in the checkout" of each attempt of a group
   * checkout, by the index of the attempt: read off the current offers,
   * none while the tenant has customer uploads off.
   */
  static async _groupCheckoutFieldsOf(tenantId, attempts) {
    const idsOf = (attempt) =>
      (attempt?.bookableItems || [])
        .map((item) => item?.bookableId ?? item?.bookable?.id)
        .filter(Boolean);
    const ids = [...new Set(attempts.flatMap(idsOf))];

    const tenant = await TenantManager.getTenant(tenantId, DOMAIN);
    if (ids.length === 0 || !(await tenantUploads(tenant)).settings.enabled) {
      return attempts.map(() => []);
    }
    const bookables = await BookableManager.getBookablesByIds(
      tenantId,
      ids,
      DOMAIN,
    );
    const byId = new Map(bookables.map((b) => [b.id, b]));
    return attempts.map((attempt) =>
      uploadFieldsOf(
        { bookableItems: idsOf(attempt).map((bookableId) => ({ bookableId })) },
        byId,
      ).filter((field) => field.timing === UPLOAD_FIELD_TIMINGS.CHECKOUT),
    );
  }

  /** The targets of one file of a group checkout, each `{ attempt, field }`. */
  static _groupTargetsOf(list, { key, fieldsOf }) {
    if (!Array.isArray(list) || list.length === 0) {
      throw new BadRequestError(R.TARGET_INVALID, { key });
    }
    const seen = new Set();
    const resolved = list.map((target) => {
      const attempt = target?.attempt;
      if (
        !Number.isInteger(attempt) ||
        attempt < 0 ||
        attempt >= fieldsOf.length ||
        seen.has(attempt)
      ) {
        throw new BadRequestError(R.TARGET_INVALID, { key, attempt });
      }
      seen.add(attempt);
      const field = fieldsOf[attempt].find(
        (candidate) => candidate.id === target?.fieldId,
      );
      if (!field) {
        throw new BadRequestError(R.FIELD_NOT_FOUND, {
          fieldId: target?.fieldId,
          attempt,
        });
      }
      return { attempt, field };
    });
    // One file, one category, as for a file handed in later.
    const mixed = resolved.find(
      (target) => categoryOf(target.field) !== categoryOf(resolved[0].field),
    );
    if (mixed) {
      throw new BadRequestError(R.TARGET_INVALID, {
        key,
        attempt: mixed.attempt,
        fieldId: mixed.field.id,
        category: categoryOf(mixed.field),
      });
    }
    return resolved;
  }

  /**
   * Takes the media of some references back from a booking that does not
   * come about: the checkout's store failed, or its admission aborted. A
   * medium goes with its last booking. A failure is logged; the error of
   * the checkout is the one the caller sees.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {Object[]} references
   * @returns {Promise<void>}
   */
  static async releaseAll(tenantId, bookingId, references = []) {
    for (const { mediaId } of references) {
      try {
        await CustomerUploadService._release(tenantId, bookingId, mediaId);
      } catch (error) {
        logger.error(
          { err: error, tenantId, bookingId, mediaId },
          "Customer upload of a checkout that did not come about not released",
        );
      }
    }
  }

  /**
   * Replaces a customer upload not checked yet: the new file runs through
   * every step first, the old one goes only once the new one is stored.
   *
   * @param {Object} context Of {@link admit}
   * @param {string} mediaId The upload to replace
   * @param {Object} file
   * @returns {Promise<Object>} The new medium
   */
  static async replace(context, mediaId, file) {
    CustomerUploadService._pendingReference(context, mediaId);
    const media = await CustomerUploadService.upload(context, file, {
      replacing: mediaId,
    });
    await CustomerUploadService._replaced(
      context.tenantId,
      context.booking.id,
      mediaId,
      media,
    );
    await CustomerUploadService._tellSubmitted(context);
    return media;
  }

  /**
   * Takes the replaced upload off once its replacement is stored. Accepted
   * while the replacement was checked, it stays, and the replacement is
   * taken back: `customer_upload_already_reviewed`, as for a deletion.
   * Rejected meanwhile, or gone, the replacement stays as the new file the
   * field asks for.
   *
   * @throws {ConflictError} Where the replaced upload was accepted
   */
  static async _replaced(tenantId, bookingId, replacedId, media) {
    const removed = await CustomerUploadService._takeOff(
      tenantId,
      bookingId,
      replacedId,
    );
    if (removed) return;
    const now = await BookingManager.getBooking(bookingId, tenantId, DOMAIN);
    const replaced = (now?.customerUploads || []).find(
      (reference) => reference.mediaId === replacedId,
    );
    if (replaced?.review?.status !== CUSTOMER_UPLOAD_REVIEW.ACCEPTED) return;
    await CustomerUploadService._takeOff(tenantId, bookingId, media.id);
    throw new ConflictError(R.ALREADY_REVIEWED, { mediaId: replacedId });
  }

  /**
   * Deletes a customer upload not checked yet: the customer's withdrawal of
   * the proof, the field is open again.
   *
   * @param {Object} context Of {@link admit}, `forUpload: false`
   * @param {string} mediaId
   * @returns {Promise<void>}
   */
  static async remove(context, mediaId) {
    CustomerUploadService._pendingReference(context, mediaId);
    const removed = await CustomerUploadService._takeOff(
      context.tenantId,
      context.booking.id,
      mediaId,
    );
    if (!removed) {
      // Checked in between.
      throw new ConflictError(R.ALREADY_REVIEWED, { mediaId });
    }
  }

  /**
   * The derived state of the customer uploads of some bookings, by booking
   * id - for the booking answers of the booking person and of the readers of
   * the tenant's bookings. One tenant query, one bookable query per tenant.
   *
   * @param {Object[]} bookings
   * @param {Object} [options]
   * @param {number} [options.now]
   * @param {boolean} [options.withReviewer] Whether the names of the
   *   reviewers go along - for the staff, not the customer
   * @param {boolean} [options.withGroup] Whether a booking with upload
   *   fields names its group, `group: { id, bookingIds }` - for the page
   *   „Nachweise einreichen“, which hands a file in for several bookings of
   *   the group at once
   * @returns {Promise<Map<string, Object>>}
   */
  static async statesOf(
    bookings,
    { now = Date.now(), withReviewer = false, withGroup = false } = {},
  ) {
    const states = new Map();
    if (!bookings?.length) return states;

    const tenantIds = [...new Set(bookings.map((b) => b.tenantId))];
    const tenants = await TenantManager.getTenantsByIds(tenantIds, DOMAIN);
    const ofTenants = await Promise.all(tenants.map(tenantUploads));
    const settingsByTenant = new Map(
      tenants.map((t, index) => [t.id, ofTenants[index].settings]),
    );
    // The same for every tenant: the instance's, or the ceilings while no
    // tenant has customer uploads on.
    const instance = (
      ofTenants.find((ofTenant) => ofTenant.settings.enabled) ?? {
        limits: customerUploadLimits(),
      }
    ).limits;

    const bookablesById = new Map();
    for (const tenantId of tenantIds) {
      if (!settingsByTenant.get(tenantId)?.enabled) continue;
      const ids = [
        ...new Set(
          bookings
            .filter((b) => b.tenantId === tenantId)
            .flatMap((b) => (b.bookableItems || []).map((i) => i.bookableId))
            .filter(Boolean),
        ),
      ];
      const bookables = await BookableManager.getBookablesByIds(
        tenantId,
        ids,
        DOMAIN,
      );
      for (const bookable of bookables) {
        bookablesById.set(`${tenantId}\u0000${bookable.id}`, bookable);
      }
    }

    const holders = await CustomerUploadService._holdersOf(bookings);
    const times = await CustomerUploadService._timesOfShared(bookings);
    for (const booking of bookings) {
      const ofTenant = new Map(
        (booking.bookableItems || []).map((item) => [
          item.bookableId,
          bookablesById.get(`${booking.tenantId}\u0000${item.bookableId}`),
        ]),
      );
      states.set(
        booking.id,
        deriveCustomerUploadState({
          booking,
          fields: uploadFieldsOf(booking, ofTenant),
          settings: settingsByTenant.get(booking.tenantId),
          limits: instance,
          now,
          withReviewer,
          holders,
          times,
        }),
      );
    }
    if (withGroup) {
      await CustomerUploadService._withGroups(bookings, states);
    }
    return states;
  }

  /**
   * Names the group of each booking with upload fields in its state; a
   * group found once stands for all its members.
   */
  static async _withGroups(bookings, states) {
    const groupOf = new Map();
    for (const booking of bookings) {
      const state = states.get(booking.id);
      if (!state?.fields?.length) continue;
      if (!groupOf.has(booking.id)) {
        const group = await GroupBookingManager.getGroupBookingByBookingId(
          booking.tenantId,
          booking.id,
          false,
          DOMAIN,
        );
        const named = group
          ? { id: group.id, bookingIds: [...(group.bookingIds || [])] }
          : null;
        groupOf.set(booking.id, named);
        for (const id of named?.bookingIds ?? []) groupOf.set(id, named);
      }
      state.group = groupOf.get(booking.id);
    }
  }

  /**
   * The times of the other bookings the uploads of a group count for,
   * by booking id, for the dialog of a check:
   * one query per tenant, none where no booking has such an upload.
   *
   * @param {Object[]} bookings
   * @returns {Promise<Map<string, {timeBegin: number, timeEnd: number}>>}
   */
  static async _timesOfShared(bookings) {
    const idsByTenant = new Map();
    for (const booking of bookings) {
      for (const reference of booking.customerUploads || []) {
        for (const target of reference.sharedWith || []) {
          if (target.bookingId === booking.id) continue;
          const ids = idsByTenant.get(booking.tenantId) ?? new Set();
          ids.add(target.bookingId);
          idsByTenant.set(booking.tenantId, ids);
        }
      }
    }
    const times = new Map();
    for (const [tenantId, ids] of idsByTenant) {
      const found = await BookingManager.getBookings(
        tenantId,
        [...ids],
        DOMAIN,
      );
      for (const other of found) {
        times.set(other.id, {
          timeBegin: other.timeBegin,
          timeEnd: other.timeEnd,
        });
      }
    }
    return times;
  }

  /**
   * The bookings still holding each medium of an upload of a group that
   * waits for its check, by media id: one query
   * per tenant, none where no booking has such an upload.
   *
   * @param {Object[]} bookings
   * @returns {Promise<Map<string, string[]>>}
   */
  static async _holdersOf(bookings) {
    const idsByTenant = new Map();
    for (const booking of bookings) {
      for (const reference of booking.customerUploads || []) {
        if (!isPending(reference)) continue;
        if ((reference.sharedWith || []).length < 2) continue;
        const ids = idsByTenant.get(booking.tenantId) ?? new Set();
        ids.add(reference.mediaId);
        idsByTenant.set(booking.tenantId, ids);
      }
    }
    const holders = new Map();
    for (const [tenantId, ids] of idsByTenant) {
      const media = await MediaManager.getAllMedia(
        { tenantId, id: { $in: [...ids] } },
        DOMAIN,
      );
      for (const medium of media) {
        holders.set(medium.id, [...(medium.bookingIds || [])]);
      }
    }
    return holders;
  }

  /**
   * The derived state of the booking of a request after its change, read
   * afresh.
   *
   * @param {Object} context Of {@link admit}
   * @returns {Promise<{state: string|null, fields: Object[]}>}
   */
  static async stateAfter({ tenantId, booking }) {
    const fresh =
      (await BookingManager.getBooking(booking.id, tenantId, DOMAIN)) ??
      booking;
    const states = await CustomerUploadService.statesOf([fresh]);
    return states.get(fresh.id);
  }

  /**
   * Tells the staff that a proof came in: one
   * notice „Nachweis eingereicht“ per request and booking, behind the
   * tenant's switch - one per request and group for an upload of a group
   * handed in for several of its bookings. Not at
   * the checkout - its proofs stand in the notice of the new booking. A
   * failure is logged; the upload stands.
   *
   * @param {Object} context Of {@link admit}, with the field
   * @param {Object} [shared] The bookings the upload is for, of
   *   {@link targetsOf} with the request's one first, and their group
   * @returns {Promise<void>}
   */
  static async _tellSubmitted(
    { tenantId, booking, field },
    { targets = [{ booking, field }], groupBookingId = null } = {},
  ) {
    const bookingIds = [...new Set(targets.map((target) => target.booking.id))];
    const group = bookingIds.length > 1 ? groupBookingId : null;
    try {
      await mailService.notify("CUSTOMER_UPLOAD_SUBMITTED", {
        tenantId,
        bookingId: booking.id,
        ...(group ? { groupBookingId: group, bookingIds } : {}),
        fieldLabels: [...new Set(targets.map((target) => target.field.label))],
      });
    } catch (error) {
      logger.error(
        { err: error, tenantId, bookingId: booking.id },
        "Mail about a customer upload handed in could not be sent",
      );
    }
  }

  /**
   * The upload fields "in the checkout" of a booking being made: read off
   * the offers the checkout snapshots at its items (`_bookableUsed`), the
   * tenant asked only where there are any.
   */
  static async _checkoutFieldsOfBooking(booking) {
    return CustomerUploadService._snapshotFieldsOfBooking(
      booking,
      (field) => field.timing === UPLOAD_FIELD_TIMINGS.CHECKOUT,
    );
  }

  /**
   * The upload fields of a booking not stored yet, off the snapshots of its
   * offers, those `pick` keeps; none while the tenant has customer uploads
   * off.
   */
  static async _snapshotFieldsOfBooking(booking, pick = () => true) {
    const snapshots = new Map(
      (booking.bookableItems || []).map((item) => [
        item.bookableId,
        item._bookableUsed,
      ]),
    );
    const fields = uploadFieldsOf(booking, snapshots).filter(pick);
    if (fields.length === 0) return [];

    const tenant = await TenantManager.getTenant(booking.tenantId, DOMAIN);
    return (await tenantUploads(tenant)).settings.enabled ? fields : [];
  }

  /**
   * The tenant's settings under the instance's, the instance limits and
   * the upload fields of the booked offers.
   */
  static async _fieldsOf(booking) {
    const tenant = await TenantManager.getTenant(booking.tenantId, DOMAIN);
    const { settings, limits } = await tenantUploads(tenant);
    const ids = [
      ...new Set((booking.bookableItems || []).map((i) => i.bookableId)),
    ].filter(Boolean);
    const bookables = await BookableManager.getBookablesByIds(
      booking.tenantId,
      ids,
      DOMAIN,
    );
    const byId = new Map(bookables.map((b) => [b.id, b]));
    return {
      settings,
      limits,
      fields: uploadFieldsOf(booking, byId),
    };
  }

  /**
   * The reference a replacement or deletion names: the booking's, of the
   * field of the route, not checked yet.
   */
  static _pendingReference(context, mediaId) {
    const reference = (context.booking.customerUploads || []).find(
      (r) => r.mediaId === mediaId && r.fieldId === context.fieldId,
    );
    if (!reference) {
      throw new NotFoundError(R.UPLOAD_NOT_FOUND, { mediaId });
    }
    if (!isPending(reference)) {
      throw new ConflictError(R.ALREADY_REVIEWED, { mediaId });
    }
    return reference;
  }

  /**
   * Takes a pending reference off the booking and the booking off the
   * medium; the medium goes with its last booking.
   *
   * @returns {Promise<boolean>} Whether a pending reference was taken off
   */
  static async _takeOff(tenantId, bookingId, mediaId) {
    const removed = await BookingManager.removeCustomerUpload(
      tenantId,
      bookingId,
      mediaId,
      CUSTOMER_UPLOAD_REVIEW.SUBMITTED,
    );
    if (!removed) return false;

    await CustomerUploadService._release(tenantId, bookingId, mediaId);
    return true;
  }

  /** Takes the booking off a medium; the medium goes with its last one. */
  static async _release(tenantId, bookingId, mediaId) {
    const media = await MediaManager.removeBookingReference(
      mediaId,
      tenantId,
      bookingId,
    );
    if (media && (media.bookingIds || []).length === 0) {
      await MediaService.deleteMedia(media);
    }
  }

  /**
   * The checks of one file before it is stored, in the order of the class:
   * size, number, type, clamd, an image anew. Stores nothing.
   *
   * @param {Object} file The upload as express-fileupload delivers it
   * @param {Object} params
   * @param {string} params.tenantId
   * @param {string} params.bookingId
   * @param {Object} params.field The upload field
   * @param {Object} params.instance The instance limits
   * @param {number} params.inField Files of the field stored already
   * @param {number} params.inBooking Files of the booking stored already
   * @param {number} params.bytesInBooking Their bytes
   * @param {Object} [params.at] What names the booking in a refusal of a
   *   group checkout, `{ attempt }`
   * @param {Object[]} [params.alsoFor] The other bookings of a group the
   *   file counts for, each `{ at, field, inField,
   *   inBooking, bytesInBooking }` with `at` naming the booking in a
   *   refusal: size, number and format are checked at each
   * @returns {Promise<{data: Buffer, detected: Object}>} The bytes to store
   */
  static async _accept(
    file,
    {
      tenantId,
      bookingId,
      field,
      instance,
      inField,
      inBooking,
      bytesInBooking,
      at = {},
      alsoFor = [],
    },
  ) {
    if (!file?.data || file.data.length === 0) {
      throw new BadRequestError(R.FILE_MISSING, { fieldId: field.id });
    }
    const data = file.data;

    // Size of the original, against the field and the instance - at a
    // group, against every field the file is for.
    for (const target of [{ field, at }, ...alsoFor]) {
      const maxFileSizeMb = Math.min(
        target.field.maxFileSizeMb ?? instance.maxFileSizeMb,
        instance.maxFileSizeMb,
      );
      if (file.truncated || data.length > maxFileSizeMb * MEGABYTE) {
        throw new BadRequestError(R.SIZE, {
          fieldId: target.field.id,
          maxFileSizeMb,
          ...target.at,
        });
      }
    }

    // Number against the field and the limits of the booking, at every
    // booking the file is for: an upload of a group counts at each.
    CustomerUploadService._assertRoom(data, {
      at,
      field,
      instance,
      inField,
      inBooking,
      bytesInBooking,
    });
    for (const target of alsoFor) {
      CustomerUploadService._assertRoom(data, { ...target, instance });
    }

    // Type by the content against the formats of the field - of every
    // field the file is for.
    const detected = await CustomerUploadService._detect(data, field, at);
    for (const target of alsoFor) {
      await CustomerUploadService._detect(data, target.field, target.at);
    }

    // clamd; no answer is a refusal.
    const virusScan = await CustomerUploadService._scan(data, {
      tenantId,
      bookingId,
      field,
    });

    // An image anew, without its metadata.
    return {
      data: await CustomerUploadService._reencode(data, detected, field, at),
      detected,
      virusScan,
    };
  }

  /**
   * Room for one more file at a booking: the field's number and the
   * limits of the booking. `at` names another booking of a group in the
   * refusal.
   */
  static _assertRoom(
    data,
    { at = {}, field, instance, inField, inBooking, bytesInBooking },
  ) {
    if (inField >= FILES_PER_FIELD) {
      throw new BadRequestError(R.FIELD_FULL, {
        fieldId: field.id,
        maxFiles: FILES_PER_FIELD,
        ...at,
      });
    }
    if (
      inBooking + 1 > instance.maxFilesPerBooking ||
      bytesInBooking + data.length >
        instance.maxTotalSizeMbPerBooking * MEGABYTE
    ) {
      throw new BadRequestError(R.BOOKING_LIMIT, {
        fieldId: field.id,
        maxFiles: instance.maxFilesPerBooking,
        maxTotalSizeMb: instance.maxTotalSizeMbPerBooking,
        ...at,
      });
    }
  }

  /** The type of the bytes, if the field takes it. */
  static async _detect(data, field, at = {}) {
    const refusal = () =>
      new BadRequestError(R.FORMAT, {
        fieldId: field.id,
        formats: field.formats,
        ...at,
      });
    let detected;
    try {
      detected = await detectUploadType(data);
    } catch (error) {
      if (error instanceof BadRequestError) {
        throw refusal();
      }
      throw error;
    }
    const format = FORMAT_OF_MIME_TYPE[detected.mimeType];
    if (!format || !field.formats.includes(format)) {
      throw refusal();
    }
    return detected;
  }

  /**
   * clamd's answer on a file: `clean`, or `notScanned` where the operator
   * switched the scan off. A virus and no answer refuse the file.
   *
   * @returns {Promise<"clean"|"notScanned">}
   */
  static async _scan(data, { tenantId, bookingId, field }) {
    if (virusScanMode() === VIRUS_SCAN.OFF) return "notScanned";
    let result;
    try {
      result = await virusScanner().scan(data);
    } catch (error) {
      if (error instanceof ScannerUnavailableError) {
        logger.error(
          { err: error, tenantId, bookingId },
          "Virus scanner unavailable, customer upload refused",
        );
        throw new ServiceUnavailableError(R.SCANNER_UNAVAILABLE, {
          fieldId: field.id,
        });
      }
      throw error;
    }
    if (!result?.clean) {
      logger.warn(
        { tenantId, bookingId, signature: result?.signature },
        "Virus found in a customer upload, refused",
      );
      throw new BadRequestError(R.VIRUS_FOUND, { fieldId: field.id });
    }
    return "clean";
  }

  /**
   * An image encoded anew: turned by its EXIF orientation, then written
   * without any metadata (sharp keeps none unless asked), so EXIF and GPS
   * are gone. A PDF stays as it is.
   */
  /**
   * An image encoded anew, without its metadata; any other file as it is.
   * An image whose header reads but whose data does not - cut off, garbled -
   * is refused as a format the field does not take, as the type check
   * refuses one it cannot read.
   */
  static async _reencode(data, detected, field, at = {}) {
    const encode = {
      "image/jpeg": (image) => image.jpeg({ quality: 90 }),
      "image/png": (image) => image.png(),
    }[detected.mimeType];
    if (!encode) return data;
    try {
      return await encode(
        sharp(data, { limitInputPixels: imageMaxPixels() }).rotate(),
      ).toBuffer();
    } catch (error) {
      logger.warn(
        `customer upload for field ${field.id}: image not encoded anew: ${error.message}`,
      );
      throw new BadRequestError(R.FORMAT, {
        fieldId: field.id,
        formats: field.formats,
        ...at,
      });
    }
  }
}

module.exports = { CustomerUploadService, CUSTOMER_UPLOAD_REASONS };

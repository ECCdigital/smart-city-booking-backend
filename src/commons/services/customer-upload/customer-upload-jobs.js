const createComponentLogger = require("../../../middleware/logger");
const schedule = require("node-schedule");

const BookingManager = require("../../data-managers/booking-manager");
const MediaManager = require("../../data-managers/media-manager");
const TenantManager = require("../../data-managers/tenant-manager");
const InstanceManager = require("../../data-managers/instance-manager");
const EventManager = require("../../data-managers/event-manager");
const MediaService = require("../media/media-service");
const mailService = require("../../mail-service");
const { MailType } = require("../../mail-service/mail-types");
const { DOMAIN } = require("../authorization");
const {
  CUSTOMER_UPLOAD_NOTICE,
  CUSTOMER_UPLOAD_REVIEW,
} = require("../../schemas/customerUploadReferenceSchema");
const { LIVE_STATUSES } = require("../booking-lifecycle/booking-state");
const {
  effectiveCustomerUploadSettings,
  isSensitiveUpload,
  normalizeCustomerUploadSettings,
} = require("./customer-upload-rules");
const {
  isWaiting,
  missingRequiredFieldsOf,
} = require("./customer-upload-state");
const { CustomerUploadService } = require("./customer-upload-service");
const { CustomerUploadReview } = require("./customer-upload-review");

// An event whose read failed: its tickets have no known end this run.
const EVENT_UNREAD = Symbol("event unread");

const logger = createComponentLogger("customer-upload-jobs");

const DAY = 24 * 60 * 60 * 1000;

/** Every hour, a few minutes past, away from the full hour. */
const SCHEDULE = "7 * * * *";

const LIVE = new Set(LIVE_STATUSES);

/**
 * The notices of the job to the staff, which go to the members of the
 * roles the tenant named: one that reaches nobody while the tenant wants it
 * is not noted, so it goes once the tenant names a role
 * (ECCdigital/tickets#1768). A reminder to the customer stays noted.
 */
const STAFF_NOTICES = new Set([CUSTOMER_UPLOAD_NOTICE.OVERDUE]);

const timeOf = (value) => {
  if (value === null || value === undefined) return null;
  const time = Number(value);
  return Number.isFinite(time) ? time : null;
};

/** The event a ticket booking is for, or null for any other booking. */
const eventIdOf = (booking) =>
  (booking.bookableItems || [])
    .map((item) => item?._bookableUsed?.eventId)
    .find((id) => typeof id === "string" && id !== "") ?? null;

/**
 * The end of an event as a time: its end date and time, the start date
 * without an end date, the end of that day without a time. Null for an
 * event without dates.
 */
function eventEndOf(event) {
  const info = event?.information;
  const day = info?.endDate || info?.startDate;
  if (!day) return null;
  const time = new Date(`${day}T${info.endTime || "23:59"}`).getTime();
  return Number.isFinite(time) ? time : null;
}

/**
 * Where the deletion deadline of a customer upload starts, in stages: the
 * end of the event for a ticket, else the end of the booking, else - a
 * booking without a time - the upload itself. A cancellation, withdrawal or
 * rejection ends it earlier: the moment the job first found it so. Null
 * where none of them is known.
 *
 * @param {Object} booking
 * @param {Object} [options]
 * @param {?number} [options.eventEnd] The end of the ticket's event
 * @param {?number} [options.uploadedAt] When the upload was handed in
 * @returns {?number}
 */
function endOf(booking, { eventEnd = null, uploadedAt = null } = {}) {
  const end = timeOf(eventEnd) ?? timeOf(booking.timeEnd) ?? timeOf(uploadedAt);
  if (LIVE.has(booking.status)) return end;
  const endedAt = timeOf(booking.customerUploadEndedAt);
  if (end === null) return endedAt;
  if (endedAt === null) return end;
  return Math.min(end, endedAt);
}

/**
 * The job of customer uploads, run regularly and
 * idempotent - a second run sends and deletes nothing twice:
 *
 * - Reminder: a required upload field still missing, its deadline minus the
 *   tenant's distance reached → one mail to the customer per booking.
 * - Overdue: the deadline of a required upload field passed and the field
 *   still missing → one notice „Nachweis überfällig“ to the tenant per
 *   booking, behind the tenant's switch.
 * - Deletion deadline, for sensitive uploads alone - a normal one stays
 *   with its booking: the latest start of the deadline over the bookings a
 *   customer upload is handed in for (`endOf`: the end of the event for a
 *   ticket, of the booking, or the upload), plus the tenant's deletion
 *   deadline, reached → the file is deleted, and every booking keeps the
 *   note „automatisch gelöscht“. A cancellation, withdrawal or rejection of
 *   the booking is its end.
 *
 * The booking remembers what the job sent (`customerUploadNotices`), per
 * kind and upload field, noted atomically before the mail goes: of two
 * runs at once only one sends. A mail that fails is taken off again, so
 * the next run sends it. Biletado blocks and cancels nothing for a missing
 * proof.
 */
class CustomerUploadJobs {
  /**
   * One run of the job.
   *
   * @param {Object} [options]
   * @param {number} [options.now] The clock of the run
   * @returns {Promise<{reminded: string[], overdue: string[], deleted: string[]}>}
   *   The ids of the bookings reminded and reported, and of the media deleted
   */
  static async run({ now = Date.now() } = {}) {
    const outcome = { reminded: [], overdue: [], deleted: [] };
    await CustomerUploadJobs._tell(now, outcome);
    await CustomerUploadJobs._deleteExpired(now, outcome);
    await CustomerUploadJobs._releaseOrphans(now, outcome);
    return outcome;
  }

  /**
   * Plans the job every hour; a run still going when the next is due lets
   * that one pass.
   *
   * @returns {Object} The job of `node-schedule`
   */
  static schedule() {
    let running = false;
    return schedule.scheduleJob(SCHEDULE, async () => {
      if (running) return;
      running = true;
      try {
        const outcome = await CustomerUploadJobs.run();
        logger.info(
          `customer upload job: ${outcome.reminded.length} reminded, ${outcome.overdue.length} overdue, ${outcome.deleted.length} deleted`,
        );
      } catch (error) {
        logger.error({ err: error }, "customer upload job failed");
      } finally {
        running = false;
      }
    });
  }

  /**
   * Reminders and notices „Nachweis überfällig“, per tenant with the
   * feature; none while the instance has it off. The deletion runs apart.
   */
  static async _tell(now, outcome) {
    const ofInstance = await InstanceManager.getCustomerUploads();
    if (!ofInstance.enabled) return;
    const tenants = await TenantManager.getTenants(DOMAIN);
    for (const tenant of tenants) {
      const settings = effectiveCustomerUploadSettings(
        tenant.customerUploads,
        ofInstance,
      );
      if (!settings.enabled) continue;
      try {
        await CustomerUploadJobs._tellTenant(tenant, settings, now, outcome);
      } catch (error) {
        logger.error(
          { err: error, tenantId: tenant.id },
          "customer upload job: reminders of a tenant failed",
        );
      }
    }
  }

  static async _tellTenant(tenant, settings, now, outcome) {
    // Live and not over: an upload field takes uploads only so long.
    const bookings = await BookingManager.getBookingsCustomFilter(
      tenant.id,
      {
        status: { $in: LIVE_STATUSES },
        $or: [{ timeEnd: { $gte: now } }, { timeEnd: null }],
      },
      DOMAIN,
    );
    if (bookings.length === 0) return;

    const states = await CustomerUploadService.statesOf(bookings, { now });
    const distance = settings.reminderDaysBeforeDeadline * DAY;

    for (const booking of bookings) {
      const missing = missingRequiredFieldsOf(states.get(booking.id));
      if (missing.length === 0) continue;

      const due = missing.filter(
        (field) =>
          field.deadline !== null &&
          !field.pastDeadline &&
          now >= field.deadline - distance,
      );
      if (
        await CustomerUploadJobs._notice({
          kind: CUSTOMER_UPLOAD_NOTICE.REMINDER,
          type: "CUSTOMER_UPLOAD_REMINDER",
          tenantId: tenant.id,
          booking,
          fields: due,
          now,
        })
      ) {
        outcome.reminded.push(booking.id);
      }

      if (!settings.notifyOnOverdue) continue;
      const overdue = missing.filter((field) => field.pastDeadline);
      if (
        await CustomerUploadJobs._notice({
          kind: CUSTOMER_UPLOAD_NOTICE.OVERDUE,
          type: "CUSTOMER_UPLOAD_OVERDUE",
          tenantId: tenant.id,
          booking,
          fields: overdue,
          now,
        })
      ) {
        outcome.overdue.push(booking.id);
      }
    }
  }

  /**
   * One mail of a kind for the fields of a booking not told yet: each field
   * noted at the booking first, the mail for the ones this run noted, and
   * the notes taken off again where the mail fails, or where a notice to
   * the staff reaches nobody while the tenant wants it - a tenant without a
   * role to tell gets it on the run after it names one.
   *
   * @returns {Promise<boolean>} Whether a mail went
   */
  static async _notice({ kind, type, tenantId, booking, fields, now }) {
    const told = new Set(
      (booking.customerUploadNotices || [])
        .filter((notice) => notice.kind === kind)
        .map((notice) => notice.fieldId),
    );
    const claimed = [];
    for (const field of fields) {
      if (told.has(field.fieldId)) continue;
      const notice = { kind, fieldId: field.fieldId, sentAt: now };
      if (
        await BookingManager.claimCustomerUploadNotice(
          tenantId,
          booking.id,
          notice,
        )
      ) {
        claimed.push(field);
      }
    }
    if (claimed.length === 0) return false;

    const fieldLabels = claimed.map((field) => field.label);
    const ctx =
      type === "CUSTOMER_UPLOAD_OVERDUE"
        ? { tenantId, bookingId: booking.id, fieldLabels }
        : { tenantId, bookingIds: [booking.id], fieldLabels };
    try {
      const outcomes = await mailService.notify(type, ctx);
      if (outcomes.length > 0) return true;
      if (!(await CustomerUploadJobs._wantedByStaff(kind, type, tenantId))) {
        return false;
      }
    } catch (error) {
      logger.error(
        { err: error, tenantId, bookingId: booking.id },
        `customer upload job: ${type} could not be sent, next run again`,
      );
    }

    for (const field of claimed) {
      await BookingManager.releaseCustomerUploadNotice(tenantId, booking.id, {
        kind,
        fieldId: field.fieldId,
      });
    }
    return false;
  }

  /**
   * Whether a notice of the kind is one to the staff that the tenant
   * wants, by the switch its mail type asks: one that went to nobody then
   * found no one in the roles the tenant named.
   */
  static async _wantedByStaff(kind, type, tenantId) {
    if (!STAFF_NOTICES.has(kind)) return false;
    const tenant = await TenantManager.getTenant(tenantId, DOMAIN);
    return Boolean(tenant) && (MailType[type].gate?.({ tenant }) ?? true);
  }

  /**
   * The deletion deadline: every sensitive customer upload whose file is
   * still stored, over all tenants - one switched off since keeps its
   * deadline.
   */
  static async _deleteExpired(now, outcome) {
    const bookings =
      await BookingManager.getBookingsWithStoredCustomerUploads();
    if (bookings.length === 0) return;

    for (const booking of bookings) {
      await CustomerUploadJobs._markEnd(booking, now);
    }

    const tenantIds = [...new Set(bookings.map((b) => b.tenantId))];
    const tenants = await TenantManager.getTenantsByIds(tenantIds, DOMAIN);
    const retentionOf = new Map(
      tenants.map((tenant) => [
        tenant.id,
        normalizeCustomerUploadSettings(tenant.customerUploads).retentionDays,
      ]),
    );

    const eventEnds = await CustomerUploadJobs._eventEnds(bookings);

    // The bookings each stored sensitive medium is handed in for, with the
    // start of its deadline at each; apart, the checked ones whose deletion
    // at the check failed.
    const byMedia = new Map();
    const checked = new Map();
    for (const booking of bookings) {
      for (const reference of booking.customerUploads || []) {
        if (!isSensitiveUpload(reference)) continue;
        if (
          !isWaiting(reference) &&
          reference.review?.status !== CUSTOMER_UPLOAD_REVIEW.SUBMITTED &&
          (reference.review?.fileDeletedAt ?? null) === null
        ) {
          const key = `${booking.tenantId}\u0000${reference.mediaId}`;
          const entry = checked.get(key) ?? {
            tenantId: booking.tenantId,
            mediaId: reference.mediaId,
            bookingIds: [],
          };
          entry.bookingIds.push(booking.id);
          checked.set(key, entry);
          continue;
        }
        if (!isWaiting(reference)) continue;
        const key = `${booking.tenantId}\u0000${reference.mediaId}`;
        const entry = byMedia.get(key) ?? {
          tenantId: booking.tenantId,
          mediaId: reference.mediaId,
          bookings: [],
          ends: [],
        };
        const eventId = eventIdOf(booking);
        entry.bookings.push(booking);
        const eventEnd = eventId
          ? eventEnds.get(`${booking.tenantId}\u0000${eventId}`)
          : null;
        // An event that could not be read has no known end: no deadline
        // this run, rather than the earlier end of the booking.
        entry.ends.push(
          eventEnd === EVENT_UNREAD
            ? null
            : endOf(booking, { eventEnd, uploadedAt: reference.uploadedAt }),
        );
        byMedia.set(key, entry);
      }
    }

    for (const {
      tenantId,
      mediaId,
      bookings: holders,
      ends,
    } of byMedia.values()) {
      if (ends.some((end) => end === null)) continue;
      const retentionDays = retentionOf.get(tenantId);
      if (retentionDays === undefined) continue;
      if (now < Math.max(...ends) + retentionDays * DAY) continue;

      try {
        await CustomerUploadJobs._deleteUpload(tenantId, mediaId, holders, now);
        outcome.deleted.push(mediaId);
      } catch (error) {
        logger.error(
          { err: error, tenantId, mediaId },
          "customer upload job: deletion by the deadline failed, next run again",
        );
      }
    }

    // A check deleted nothing where the storage failed: finished here.
    for (const { tenantId, mediaId, bookingIds } of checked.values()) {
      try {
        await CustomerUploadReview.releaseChecked(
          tenantId,
          mediaId,
          bookingIds,
          now,
        );
        outcome.deleted.push(mediaId);
      } catch (error) {
        logger.error(
          { err: error, tenantId, mediaId },
          "customer upload job: deletion of a checked upload failed, next run again",
        );
      }
    }
  }

  /**
   * The ends of the events of the ticket bookings, read once per run, by
   * tenant and event. An event not found has no end: its bookings fall
   * back to their own end or the upload. An event whose read failed is
   * {@link EVENT_UNREAD}: its tickets wait for the next run.
   *
   * @returns {Promise<Map<string, ?number|symbol>>}
   */
  static async _eventEnds(bookings) {
    const ends = new Map();
    for (const booking of bookings) {
      const eventId = eventIdOf(booking);
      if (!eventId) continue;
      const key = `${booking.tenantId}\u0000${eventId}`;
      if (ends.has(key)) continue;
      try {
        const event = await EventManager.getEvent(
          eventId,
          booking.tenantId,
          DOMAIN,
        );
        ends.set(key, eventEndOf(event));
      } catch (error) {
        logger.error(
          { err: error, tenantId: booking.tenantId, eventId },
          "customer upload job: the event of a ticket could not be read",
        );
        ends.set(key, EVENT_UNREAD);
      }
    }
    return ends;
  }

  /**
   * The customer uploads a booking still names as a holder but no longer
   * refers to - its reference went, the release of the medium failed
   * after it - are taken off those bookings, and a medium no booking holds
   * any more is deleted. Only media stored a day before: a fresh upload is
   * stored a moment before its booking refers to it.
   */
  static async _releaseOrphans(now, outcome) {
    let media;
    try {
      media = await MediaManager.getAllMedia(
        {
          tags: MediaService.CUSTOMER_UPLOAD_TAG,
          createdAt: { $lt: new Date(now - DAY) },
        },
        DOMAIN,
      );
    } catch (error) {
      logger.error(
        { err: error },
        "customer upload job: the customer uploads could not be read",
      );
      return;
    }
    for (const medium of media) {
      try {
        const holders = medium.bookingIds || [];
        const bookings = holders.length
          ? await BookingManager.getBookings(medium.tenantId, holders, DOMAIN)
          : [];
        const referring = new Set(
          bookings
            .filter((booking) =>
              (booking.customerUploads || []).some(
                (reference) => reference.mediaId === medium.id,
              ),
            )
            .map((booking) => booking.id),
        );
        const stale = holders.filter((id) => !referring.has(id));
        if (holders.length > 0 && stale.length === 0) continue;

        let current = medium;
        for (const id of stale) {
          current =
            (await MediaManager.removeBookingReference(
              medium.id,
              medium.tenantId,
              id,
            )) ?? current;
        }
        if ((current.bookingIds || []).length === 0) {
          await MediaService.deleteCustomerUpload(current);
          outcome.deleted.push(medium.id);
        }
        logger.info(
          `${medium.tenantId} -- customer upload ${medium.id} released from ${stale.join(", ") || "no booking"}`,
        );
      } catch (error) {
        logger.error(
          { err: error, tenantId: medium.tenantId, mediaId: medium.id },
          "customer upload job: release of an orphaned upload failed, next run again",
        );
      }
    }
  }

  /**
   * Notes when a booking was first found ended by cancellation, withdrawal
   * or rejection, and takes that off a booking live again.
   */
  static async _markEnd(booking, now) {
    const live = LIVE.has(booking.status);
    const endedAt = timeOf(booking.customerUploadEndedAt);
    if (!live && endedAt === null) {
      await BookingManager.setCustomerUploadEndedAt(
        booking.tenantId,
        booking.id,
        now,
      );
      booking.customerUploadEndedAt = now;
    } else if (live && endedAt !== null) {
      await BookingManager.setCustomerUploadEndedAt(
        booking.tenantId,
        booking.id,
        null,
      );
      booking.customerUploadEndedAt = null;
    }
  }

  /**
   * The file first, then the note at every booking: a run that stops in
   * between finds the reference still waiting and finishes it.
   */
  static async _deleteUpload(tenantId, mediaId, holders, now) {
    const media = await MediaManager.getMedia(mediaId, tenantId, DOMAIN);
    if (media) {
      // Throws where the storage fails: nothing is noted, the next run
      // tries again.
      await MediaService.deleteCustomerUpload(media);
    }
    const note = {
      status: CUSTOMER_UPLOAD_REVIEW.SUBMITTED,
      reason: "",
      reviewedAt: null,
      reviewedBy: null,
      reviewedByName: "",
      autoDeleted: true,
      fileDeletedAt: now,
    };
    for (const booking of holders) {
      await BookingManager.reviewCustomerUpload(
        tenantId,
        booking.id,
        mediaId,
        note,
      );
    }
    logger.info(
      `${tenantId} -- customer upload ${mediaId} deleted by the deadline for bookings ${holders.map((b) => b.id).join(", ")}`,
    );
  }
}

module.exports = { CustomerUploadJobs, endOf, eventEndOf };

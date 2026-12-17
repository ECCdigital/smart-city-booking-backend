const PdfService = require("../../pdf-service/pdf-service");
const GroupBookingManager = require("../../data-managers/group-booking-manager");
const { DOMAIN } = require("../authorization/reach");
const { LIVE_STATUSES } = require("../booking-lifecycle/booking-state");
const {
  BOOKING_DOCUMENT,
  isStorageFailure,
  readBookingDocument,
} = require("../media/booking-documents");
const createComponentLogger = require("../../../middleware/logger");

const logger = createComponentLogger("withdrawal-service");

/**
 * The withdrawal receipt (glossary "Widerrufbeleg"): rendered for the
 * issuance (`document-issuance.js`), which draws its number, stores it and
 * attaches it, and read back for the download route. One booking, or
 * several dates of a series accepted together (`groupBookingId`).
 */
class WithdrawalService {
  /**
   * Renders the withdrawal receipt under its number against the documents
   * the withdrawal annuls - per booking the latest invoice, else the latest
   * receipt, where there is one; a series names each one once, as a list,
   * with the dates it was the latest for and whether it covers other dates
   * of the series too (`originalInvoices`) - the refund audit of the
   * withdrawal (`options.refundCalculation`) and whether the booking was
   * paid (`options.alreadyPaid`). The attachment's `timeCreated` is the
   * moment of the withdrawal.
   *
   * @param {import("../documents/document-issuance").RenderInput} input
   * @returns {Promise<import("../documents/document-issuance").Rendered>}
   */
  static async render({
    tenantId,
    bookingIds,
    bookings,
    number,
    groupBookingId,
    options = {},
  }) {
    // Dates of a series may each have an invoice of their own (ticket 1559).
    const originals = _originalDocumentsOf(
      groupBookingId ? bookings : bookings.slice(0, 1),
    );
    const originalInvoices = await _withOtherDates(
      tenantId,
      bookingIds,
      originals,
    );
    const invoiceOptions = {
      originalInvoiceDate: originalInvoices[0]?.timeCreated,
      originalInvoices,
    };
    const originalInvoiceNumber =
      [...new Set(originalInvoices.map(({ number }) => number))].join(", ") ||
      null;

    const pdf = groupBookingId
      ? await PdfService.generateAggregatedWithdrawalReceipt(
          tenantId,
          bookingIds,
          number,
          originalInvoiceNumber,
          { ...options, ...invoiceOptions, groupBookingId },
        )
      : await PdfService.generateWithdrawalReceipt(
          tenantId,
          bookingIds[0],
          number,
          originalInvoiceNumber,
          { ...options, ...invoiceOptions },
        );

    const withdrawnAt = (
      options.refundCalculation || options.refundCalculations?.[0]
    )?.cancelledAt;
    return {
      name: pdf.name,
      buffer: pdf.buffer,
      attachmentFields:
        withdrawnAt !== undefined ? { timeCreated: withdrawnAt } : {},
    };
  }

  /**
   * The withdrawal receipt file from the media library.
   *
   * @param {string} tenantId - Tenant of the booking.
   * @param {string} withdrawalName - File name stored on the attachment.
   * @param {string} [bookingId] - Booking the receipt belongs to.
   * @returns {Promise<Buffer>} The receipt bytes.
   */
  static async getWithdrawal(tenantId, withdrawalName, bookingId) {
    try {
      return await readBookingDocument({
        tenantId,
        bookingId,
        fileName: withdrawalName,
        type: BOOKING_DOCUMENT.WITHDRAWAL,
      });
    } catch (err) {
      if (isStorageFailure(err)) {
        logger.error("Failed to get withdrawal receipt", {
          tenantId,
          withdrawalName,
          error: err.message,
          statusCode: err.statusCode,
        });
        throw new Error(
          "Failed to retrieve withdrawal receipt: storage is unavailable. Please try again later.",
        );
      }
      throw err;
    }
  }
}

module.exports = WithdrawalService;

function _findLatestAttachment(booking, type) {
  const attachments = booking.attachments?.filter((a) => a.type === type) || [];
  if (attachments.length === 0) return null;

  return attachments.sort((a, b) => (b.revision || 0) - (a.revision || 0))[0];
}

/** The document a withdrawal annuls: the latest invoice, else receipt. */
function _originalDocumentOf(booking) {
  return (
    _findLatestAttachment(booking, "invoice") ||
    _findLatestAttachment(booking, "receipt")
  );
}

/**
 * The documents a withdrawal annuls, each once, with the withdrawn dates it
 * was the latest for (ticket 1746).
 *
 * @param {Object[]} bookings The dates withdrawn
 * @returns {Array<{ document: Object, bookingIds: string[] }>}
 */
function _originalDocumentsOf(bookings) {
  const originals = [];
  for (const booking of bookings) {
    const document = _originalDocumentOf(booking);
    if (!document) continue;
    const known = originals.find((original) =>
      _isSameDocument(document, original.document),
    );
    if (known) known.bookingIds.push(booking.id);
    else originals.push({ document, bookingIds: [booking.id] });
  }
  return originals;
}

/**
 * The originals as the receipt names them: each with whether it covers dates
 * of the series the withdrawal leaves out, and whether it stays in force for
 * one of those: not for a date cancelled or withdrawn before, nor for one
 * invoiced anew since (ticket 1730).
 *
 * @param {string} tenantId
 * @param {string[]} bookingIds The dates withdrawn
 * @param {Array<{ document: Object, bookingIds: string[] }>} originals
 * @returns {Promise<Array<{ number: string, timeCreated: number, bookingIds: string[], coversOtherDates: boolean, remainsForOtherDates: boolean }>>}
 */
async function _withOtherDates(tenantId, bookingIds, originals) {
  const group = originals.length
    ? await GroupBookingManager.getGroupBookingByBookingId(
        tenantId,
        bookingIds[0],
        true,
        DOMAIN,
      )
    : null;
  const otherDates = (group?.bookings || []).filter(
    (booking) => !bookingIds.includes(booking.id),
  );

  return originals.map(({ document, bookingIds: withdrawnIds }) => {
    const isOriginal = (other) =>
      Boolean(other) && _isSameDocument(other, document);
    return {
      number: `${document.invoiceId || document.receiptId}-${document.revision}`,
      timeCreated: document.timeCreated,
      bookingIds: withdrawnIds,
      coversOtherDates: otherDates.some((booking) =>
        (booking.attachments || []).some(isOriginal),
      ),
      remainsForOtherDates: otherDates.some(
        (booking) =>
          LIVE_STATUSES.includes(booking.status) &&
          isOriginal(_originalDocumentOf(booking)),
      ),
    };
  });
}

/**
 * Whether two bookings carry the same document: an aggregated one hangs at
 * each of them with one number, revision and moment of issue. Number and
 * revision alone do not tell: two dates invoiced on their own after an
 * aggregated invoice both get its number with the next revision.
 */
function _isSameDocument(a, b) {
  return (
    a.type === b.type &&
    a.invoiceId === b.invoiceId &&
    a.receiptId === b.receiptId &&
    a.revision === b.revision &&
    // Stored as Double, so read from the database each is an object.
    Number(a.timeCreated ?? 0) === Number(b.timeCreated ?? 0)
  );
}

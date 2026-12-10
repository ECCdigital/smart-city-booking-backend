const PdfService = require("../../pdf-service/pdf-service");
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
   * receipt, where there is one; a series names each one once, as a list -
   * with the refund audit of the withdrawal (`options.refundCalculation`)
   * and whether the booking was paid (`options.alreadyPaid`). The
   * attachment's `timeCreated` is the moment of the withdrawal.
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
    const originals = (groupBookingId ? bookings : bookings.slice(0, 1))
      .map(
        (booking) =>
          _findLatestAttachment(booking, "invoice") ||
          _findLatestAttachment(booking, "receipt"),
      )
      .filter(Boolean);
    const numbers = [
      ...new Set(
        originals.map(
          (original) =>
            `${original.invoiceId || original.receiptId}-${original.revision}`,
        ),
      ),
    ];
    const original = originals[0];
    const originalInvoiceNumber = numbers.length ? numbers.join(", ") : null;

    const pdf = groupBookingId
      ? await PdfService.generateAggregatedWithdrawalReceipt(
          tenantId,
          bookingIds,
          number,
          originalInvoiceNumber,
          {
            ...options,
            originalInvoiceDate: original?.timeCreated,
            groupBookingId,
          },
        )
      : await PdfService.generateWithdrawalReceipt(
          tenantId,
          bookingIds[0],
          number,
          originalInvoiceNumber,
          { ...options, originalInvoiceDate: original?.timeCreated },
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

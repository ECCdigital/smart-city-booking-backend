const BookingManager = require("../data-managers/booking-manager");
const { BookableManager } = require("../data-managers/bookable-manager");
const TenantManager = require("../data-managers/tenant-manager");
const createComponentLogger = require("../../middleware/logger");
const cheerio = require("cheerio");
const Handlebars = require("./pdf-handlebars");
const lazyBrowser = require("./LazyBrowser");
const fs = require("fs");
const path = require("path");
const formatters = require("./pdf-formatters");
const { COUPON_TYPE } = require("../entities/coupon/coupon");
const { buildSampleData } = require("./pdf-sample-data");
const {
  buildCancellationSettlement,
  buildWithdrawalSettlement,
  retainedLabelOf,
  retainedPartsOf,
} = require("./cancellation-settlement");
const { resolveBookingLayout } = require("./pdf-booking-layout");
const {
  resolveBookingTableMeta,
  buildCompactMetaHtml,
  HIDDEN_PDF_BOOKING_TABLE_META,
} = require("./pdf-booking-table-meta");
const { DOMAIN } = require("../services/authorization/reach");
const {
  CancellationRefundService,
} = require("../services/payment/cancellation-refund-service");

const logger = createComponentLogger("pdf-service");

/**
 * Pagination rules injected into every document before rendering. They only
 * affect page breaks (no visual change on single-page documents), so they are
 * safe for legacy tenant templates as well:
 * - table rows are kept on one page,
 * - table headers repeat on every page,
 * - `.page-break` / `.avoid-break` utility classes for template authors.
 * - Compact styling for the built-in item table partials (`table.pdf-items`),
 *   so the partial output looks consistent even in tenant templates that only
 *   render {{{bookingEntries}}} / {{{mainContent}}}. Template authors can
 *   override these rules with more specific selectors, e.g.
 *   `table.pdf-items.booking-detail td { ... }`.
 */
const PRINT_CSS = `
  thead { display: table-header-group; }
  tfoot { display: table-footer-group; }
  tr { page-break-inside: avoid; }
  .page-break { page-break-before: always; }
  .avoid-break { page-break-inside: avoid; }

  table.pdf-items { width: 100%; border-collapse: collapse; }

  table.pdf-items--summary td {
    padding: 3px 6px;
    font-size: 10px;
    line-height: 1.4;
    vertical-align: top;
    border-bottom: 1px solid #ddd;
  }
  table.pdf-items--summary td.label { width: 40%; color: #333; }
  table.pdf-items--summary td.value { text-align: right; }
  table.pdf-items--summary tr.totals td { font-weight: bold; }
  table.pdf-items--summary tr.objects td.value { line-height: 1.5; }
  table.pdf-items--summary tr.booking-sep td {
    border-top: 2px solid #bbb;
    padding-top: 6px;
    border-bottom: none;
  }

  table.pdf-items--compact th,
  table.pdf-items--compact td {
    padding: 2px 6px;
    font-size: 9px;
    line-height: 1.4;
    vertical-align: top;
    border: none;
    text-align: left;
  }
  table.pdf-items--compact thead th {
    background: #eee;
    border-bottom: 1px solid #bbb;
    font-weight: bold;
  }
  table.pdf-items--compact tbody tr.item:nth-child(even) td { background: #f5f5f5; }
  table.pdf-items--compact tbody tr.item td { border-bottom: 1px solid #eee; }
  table.pdf-items--compact .num { text-align: right; white-space: nowrap; }
  table.pdf-items--compact td.sub {
    color: #555;
    font-size: 8px;
    padding-top: 0;
    padding-bottom: 4px;
    border-bottom: 1px solid #ddd;
    background: #fafafa;
  }
  table.pdf-items--compact tr.coupon td { color: #555; }
  table.pdf-items--compact tr.totals-sub td {
    padding-top: 4px;
    border-top: 2px solid #000;
    text-align: right;
    color: #444;
  }
  table.pdf-items--compact tr.brutto td {
    font-weight: bold;
    font-size: 10px;
    border-bottom: 2px solid #000;
    padding-bottom: 4px;
    background: none;
    text-align: right;
  }
  table.pdf-items--compact tr.brutto td:first-child,
  table.pdf-items--compact tr.totals-sub td:first-child { text-align: left; }
  table.pdf-items--compact tr.meta td {
    font-size: 10px;
    color: #444;
    background: none;
    border-bottom: 1px solid #ddd;
    padding-bottom: 4px;
  }

  table.pdf-items--detailed th,
  table.pdf-items--detailed td {
    padding: 4px 6px;
    font-size: 10px;
    line-height: 1.4;
    vertical-align: top;
    border: none;
    text-align: left;
  }
  table.pdf-items--detailed thead th {
    background: #eee;
    border-bottom: 1px solid #bbb;
    font-weight: bold;
  }
  table.pdf-items--detailed tbody tr.item:nth-child(even) td { background: #f5f5f5; }
  table.pdf-items--detailed tbody tr.item td { border-bottom: 1px solid #eee; }
  table.pdf-items--detailed .num { text-align: right; white-space: nowrap; }
  .pdf-booking-meta {
    font-size: 10px;
    color: #666;
    line-height: 1.6;
    margin: 0 0 8px;
  }
  table.pdf-items--detailed td.sub {
    color: #555;
    font-size: 9px;
    padding-top: 0;
    padding-bottom: 6px;
    border-bottom: 1px solid #ddd;
    background: #fafafa;
  }
  table.pdf-items tr.position td.sub {
    padding-left: 18px;
    text-align: left;
    border-bottom: none;
    background: none;
  }
  table.pdf-items--detailed ul.item-list {
    margin: 4px 0 0;
    padding-left: 18px;
  }
  table.pdf-items--detailed tr.coupon td { color: #555; }
  table.pdf-items--detailed tr.netto td {
    padding-top: 8px;
    border-top: 2px solid #000;
  }
  table.pdf-items--detailed tr.netto td:not(.num),
  table.pdf-items--detailed tr.mwst td:not(.num),
  table.pdf-items--detailed tr.brutto td:not(.num) { text-align: left; }
  table.pdf-items--detailed tr.netto td.num,
  table.pdf-items--detailed tr.mwst td.num,
  table.pdf-items--detailed tr.brutto td.num,
  table.pdf-items--detailed tr.coupon td.num { text-align: right; }
  table.pdf-items--detailed tr.netto td:not(.num) .num,
  table.pdf-items--detailed tr.mwst td:not(.num) .num,
  table.pdf-items--detailed tr.brutto td:not(.num) .num {
    float: right;
  }
  table.pdf-items--detailed tr.brutto td {
    font-weight: bold;
    border-bottom: 2px solid #000;
    padding-bottom: 4px;
  }
`;

const BASE_MARGIN = "10mm";
const HEADER_MARGIN = "30mm";
const FOOTER_MARGIN = "22mm";

/** Matches the default body font in PDF templates. */
const PDF_FONT_FAMILY = '"Helvetica Neue", Helvetica, Arial, sans-serif';
/** Slightly below body text (12px) but above the previous 8px footer size. */
const PDF_HEADER_FOOTER_FONT_SIZE = "10px";

const HEADER_FOOTER_STYLE_BLOCK = `<style>
.pdf-hf {
  width: 100%;
  font-family: ${PDF_FONT_FAMILY};
  font-size: ${PDF_HEADER_FOOTER_FONT_SIZE};
  line-height: 1.4;
  color: #666;
  padding: 0 10mm;
  box-sizing: border-box;
}
.pdf-hf, .pdf-hf * {
  font-family: ${PDF_FONT_FAMILY} !important;
  font-size: ${PDF_HEADER_FOOTER_FONT_SIZE} !important;
}
</style>`;

const TEMPLATE_REQUIRED_PATTERNS = [
  { pattern: /<!DOCTYPE html>/i, label: "<!DOCTYPE html>" },
  { pattern: /<html[\s>]/i, label: "<html>" },
  { pattern: /<\/html>/i, label: "</html>" },
  { pattern: /<head[\s>]/i, label: "<head>" },
  { pattern: /<\/head>/i, label: "</head>" },
  { pattern: /<body[\s>]/i, label: "<body>" },
  { pattern: /<\/body>/i, label: "</body>" },
];

// The table a receipt template must carry. Keep in sync with the receipt's
// requiredVariables in the vue app (src/components/PDF/pdfTemplateCatalog.js).
const RECEIPT_TABLE_VARIABLE = "bookingEntries";
const RECEIPT_TABLE_PARTIALS = [
  "pdfBookingItemsTable",
  "pdfAggregatedReceiptTable",
];
// `bookingItemsTable` leaves out the booking's meta, so the template has to
// place it itself.
const RECEIPT_ITEMS_TABLE_VARIABLE = "bookingItemsTable";
const RECEIPT_ITEMS_TABLE_REQUIRES = [
  "booking.id",
  "booking.period",
  "booking.paymentDate",
  "booking.paymentMethod",
];

const DEFAULT_TEMPLATES = {
  receipt: "default-receipt-template.temp.html",
  invoice: "default-invoice-template.temp.html",
  cancellation: "default-cancellation-receipt.temp.html",
  withdrawal: "default-withdrawal-receipt.temp.html",
};

// Keep in sync with MAX_PDF_TEMPLATE_SIZE_BYTES in the vue app
// (src/components/PDF/pdfTemplateCatalog.js).
const MAX_TEMPLATE_SIZE_BYTES = 200 * 1024;

const DEFAULT_TEMPLATE_CACHE = new Map();

/** Whether the invoice app names a bank, an IBAN or a BIC: the invoice then shows its box „Bankverbindung“. */
const hasBankDetails = (invoiceApp) =>
  Boolean(invoiceApp.bank || invoiceApp.iban || invoiceApp.bic);

class PdfService {
  /**
   * Renders a full HTML document to a PDF buffer.
   *
   * Templates may define repeating page headers/footers via
   * `<template data-pdf-header>` and `<template data-pdf-footer>` elements.
   * Their content is extracted and passed to the browser's native PDF
   * header/footer mechanism, so it repeats on every page and supports the
   * special `pageNumber` / `totalPages` / `date` / `title` span classes.
   * Documents without these elements render exactly as before.
   */
  static async convertToPdf(html, filename) {
    const { documentHtml, headerTemplate, footerTemplate } =
      PdfService._prepareDocument(html);

    return await lazyBrowser.execute(async (browser) => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();

        await page.setContent(documentHtml, {
          waitUntil: "load",
          timeout: 10000,
        });

        // Web fonts (e.g. Google Fonts via @import) may finish loading after
        // the load event. Wait for them so text does not render in a fallback
        // font, but never block PDF generation on it.
        await page
          .evaluate(() => (document.fonts ? document.fonts.ready : null))
          .catch(() => {});

        const pdfOptions = {
          format: "A4",
          printBackground: true,
          margin: {
            top: headerTemplate ? HEADER_MARGIN : BASE_MARGIN,
            bottom: footerTemplate ? FOOTER_MARGIN : BASE_MARGIN,
            left: BASE_MARGIN,
            right: BASE_MARGIN,
          },
        };

        if (headerTemplate || footerTemplate) {
          pdfOptions.displayHeaderFooter = true;
          pdfOptions.headerTemplate = headerTemplate || "<span></span>";
          pdfOptions.footerTemplate = footerTemplate || "<span></span>";
        }

        const buffer = await page.pdf(pdfOptions);

        logger.info(`Generated PDF: ${filename} (${buffer.length} bytes)`);

        return { buffer, name: filename };
      } finally {
        await context.close().catch(() => {});
      }
    });
  }

  /**
   * Injects the pagination CSS and extracts optional page header/footer
   * templates from the document.
   */
  static _prepareDocument(html) {
    let headerTemplate = null;
    let footerTemplate = null;
    let documentHtml = html;

    try {
      const $ = cheerio.load(html);

      const headerEl = $("template[data-pdf-header]").first();
      if (headerEl.length) {
        headerTemplate = PdfService._styleHeaderFooterTemplate(
          headerEl.html()?.trim() || null,
        );
      }
      const footerEl = $("template[data-pdf-footer]").first();
      if (footerEl.length) {
        footerTemplate = PdfService._styleHeaderFooterTemplate(
          footerEl.html()?.trim() || null,
        );
      }
      $("template[data-pdf-header], template[data-pdf-footer]").remove();

      $("head").append(`<style data-pdf-print-css>${PRINT_CSS}</style>`);
      documentHtml = $.html();
    } catch (err) {
      logger.warn(
        err,
        "Could not post-process PDF document, rendering it unchanged",
      );
    }

    return { documentHtml, headerTemplate, footerTemplate };
  }

  /**
   * Chromium renders header/footer templates in an isolated context without
   * access to the document's stylesheets. Inject matching typography here so
   * tenant templates inherit the same font as the PDF body.
   */
  static _styleHeaderFooterTemplate(html) {
    if (!html) {
      return html;
    }
    return `${HEADER_FOOTER_STYLE_BLOCK}<div class="pdf-hf">${html}</div>`;
  }

  static formatDateTime(value) {
    return formatters.formatDateTime(value);
  }

  static formatDate(value) {
    return formatters.formatDate(value);
  }

  static formatCurrency(value) {
    return formatters.formatCurrency(value);
  }

  static formatNegativeCurrency(value) {
    return formatters.formatNegativeCurrency(value);
  }

  static formatAmount(value) {
    return formatters.formatAmount(value);
  }

  static translatePayMethod(value, paymentProvider) {
    return formatters.translatePayMethod(value, paymentProvider);
  }

  static async generateSingleReceipt(tenantId, bookingId, receiptNumber) {
    const [tenant, booking, allBookables] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      BookingManager.getBooking(bookingId, tenantId, DOMAIN),
      BookableManager.getBookables(tenantId, DOMAIN),
    ]);

    const items = PdfService._buildItems(booking, allBookables);
    const coupon = PdfService._buildCoupon(booking);
    const totals = PdfService._buildTableTotals(booking);

    const bookingContext = PdfService._buildBookingContext(
      booking,
      allBookables,
      {
        includePayment: true,
      },
    );

    const tableData = {
      tableClass: "booking-detail",
      items,
      coupon,
      totals,
      booking: bookingContext,
    };
    const bookingEntries = PdfService._renderBookingItemsTable(
      tenant,
      tableData,
    );
    // The same table without the booking's meta, which the template then
    // places itself with booking.id, booking.period, booking.paymentDate
    // and booking.paymentMethod.
    const bookingItemsTable = PdfService._renderBookingItemsTable(
      tenant,
      tableData,
      null,
      HIDDEN_PDF_BOOKING_TABLE_META,
    );

    const partialContext = PdfService._tablePartialContext(tenant);
    const today = formatters.formatDate(new Date());
    const data = {
      isAggregated: false,
      receiptNumber,
      ...partialContext,
      // For `{{> pdfBookingItemsTable}}` in the template, whose compact
      // layout shows the meta line only from here.
      compactMetaHtml: buildCompactMetaHtml(
        bookingContext,
        partialContext.tableMeta,
      ),
      bookingDate: today,
      issueDate: today,
      bookingCount: 1,
      receiptAddress: PdfService._buildAddressHtml(booking),
      bookingEntries,
      bookingItemsTable,
      booking: bookingContext,
      items,
      coupon,
      totals,
    };

    const template = PdfService._loadTemplate(
      tenant.receiptTemplate,
      DEFAULT_TEMPLATES.receipt,
    );

    const renderedHtml = template(data);
    const filename = PdfService._buildReceiptFilename("single", receiptNumber);

    return await PdfService.convertToPdf(renderedHtml, filename);
  }

  static async generateAggregatedReceipt(
    tenantId,
    bookingIds,
    receiptNumber,
    options = {},
  ) {
    const { groupBookingId = null } = options;
    try {
      const [tenant, bookings, allBookables] = await Promise.all([
        TenantManager.getTenant(tenantId, DOMAIN),
        BookingManager.getBookings(tenantId, bookingIds, DOMAIN),
        BookableManager.getBookables(tenantId, DOMAIN),
      ]);

      const { bookingRows, totals } = PdfService._buildAggregatedData(
        bookings,
        allBookables,
      );

      const bookingEntries = PdfService._renderAggregatedReceiptTable(tenant, {
        bookings: bookingRows,
        totals,
      });

      const data = {
        isAggregated: true,
        receiptNumber,
        ...PdfService._tablePartialContext(tenant),
        bookingDate: PdfService._firstBookingDate(bookings),
        issueDate: formatters.formatDate(new Date()),
        // The bookings of the series on this receipt.
        bookingCount: bookings.length,
        groupBookingId,
        receiptAddress: PdfService._buildAddressHtml(bookings[0]),
        bookingEntries,
        // An aggregated receipt has no table of its own without the meta.
        bookingItemsTable: bookingEntries,
        bookings: bookingRows,
        totals,
      };

      const template = PdfService._loadTemplate(
        tenant.receiptTemplate,
        DEFAULT_TEMPLATES.receipt,
      );
      const renderedHtml = template(data);
      const filename = PdfService._buildReceiptFilename(
        "aggregated",
        receiptNumber,
      );

      return await PdfService.convertToPdf(renderedHtml, filename);
    } catch (err) {
      logger.error(err);
      throw err;
    }
  }

  static async generateSingleInvoice(tenantId, bookingId, invoiceNumber) {
    const [tenant, invoiceApp, booking, allBookables] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      TenantManager.getTenantApp(tenantId, "invoice"),
      BookingManager.getBooking(bookingId, tenantId, DOMAIN),
      BookableManager.getBookables(tenantId, DOMAIN),
    ]);

    const items = PdfService._buildItems(booking, allBookables);
    const coupon = PdfService._buildCoupon(booking);
    const totals = PdfService._buildTableTotals(booking);

    const bookingContext = PdfService._buildBookingContext(
      booking,
      allBookables,
      { includePayment: false },
    );
    const bookingPeriod = bookingContext.period;

    const mainContent = PdfService._renderBookingItemsTable(tenant, {
      tableClass: "booked-items",
      items,
      coupon,
      totals,
      booking: bookingContext,
    });

    const data = {
      title: "Ihre Rechnung",
      invoiceNumber,
      bookingDate: formatters.formatDate(new Date(booking.timeCreated)),
      daysUntilPaymentDue: invoiceApp.daysUntilPaymentDue,
      purposeOfPayment: `${invoiceNumber} ${tenant.paymentPurposeSuffix}`,
      bank: invoiceApp.bank,
      iban: invoiceApp.iban,
      bic: invoiceApp.bic,
      hasBankDetails: hasBankDetails(invoiceApp),
      invoiceAddress: PdfService._buildAddressHtml(booking),
      mainContent,
      location: tenant.location,
      ...PdfService._tenantTaxData(tenant),
      totalAmount: formatters.formatAmount(booking.priceEur),
      invoiceDate: formatters.formatDate(new Date()),
      bookingId: booking.id,
      bookingPeriod,
      items,
      coupon,
      totals,
    };

    const template = PdfService._loadTemplate(
      tenant.invoiceTemplate,
      DEFAULT_TEMPLATES.invoice,
    );
    const renderedHtml = template(data);
    const filename = `Rechnung-${invoiceNumber}.pdf`;

    return await PdfService.convertToPdf(renderedHtml, filename);
  }

  static async generateAggregatedInvoice(
    tenantId,
    bookingIds,
    invoiceNumber,
    options = {},
  ) {
    const { groupBookingId, bookings: providedBookings } = options;

    const bookingsPromise = providedBookings
      ? Promise.resolve(providedBookings)
      : BookingManager.getBookings(tenantId, bookingIds, DOMAIN);

    const [tenant, invoiceApp, bookings, allBookables] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      TenantManager.getTenantApp(tenantId, "invoice"),
      bookingsPromise,
      BookableManager.getBookables(tenantId, DOMAIN),
    ]);

    const { bookingRows, totals } = PdfService._buildAggregatedData(
      bookings,
      allBookables,
    );

    const mainContent = PdfService._renderAggregatedBookingsTable(tenant, {
      bookings: bookingRows,
      totals,
    });

    const data = {
      title: "Ihre Sammelrechnung",
      invoiceNumber,
      invoiceDate: formatters.formatDate(new Date()),
      bookingDate: PdfService._firstBookingDate(bookings),
      daysUntilPaymentDue: invoiceApp.daysUntilPaymentDue,
      purposeOfPayment: `${invoiceNumber} ${tenant.paymentPurposeSuffix}`,
      bank: invoiceApp.bank,
      iban: invoiceApp.iban,
      bic: invoiceApp.bic,
      hasBankDetails: hasBankDetails(invoiceApp),
      invoiceAddress: PdfService._buildAddressHtml(bookings[0]),
      mainContent,
      location: tenant.location,
      ...PdfService._tenantTaxData(tenant),
      totalAmount: formatters.formatAmount(totals.bruttoEur),
      bookingId: groupBookingId,
      bookings: bookingRows,
      totals,
    };

    const template = PdfService._loadTemplate(
      tenant.invoiceTemplate,
      DEFAULT_TEMPLATES.invoice,
    );
    const renderedHtml = template(data);
    const filename = `Sammelrechnung-${invoiceNumber}.pdf`;

    return await PdfService.convertToPdf(renderedHtml, filename);
  }

  static async generateSingleCancellationReceipt(
    tenantId,
    bookingId,
    cancellationNumber,
    originalInvoiceNumber,
    options = {},
  ) {
    const {
      cancellationReason,
      alreadyPaid = false,
      originalInvoiceDate,
      bankDetails,
      refundCalculation,
    } = options;

    const [tenant, booking, allBookables] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      BookingManager.getBooking(bookingId, tenantId, DOMAIN),
      BookableManager.getBookables(tenantId, DOMAIN),
    ]);

    const calculation = refundCalculation || {
      cancelledAt: Date.now(),
      hoursBeforeStart: null,
      originalAmountEur: booking.priceEur,
      suggestedRefundPercentage: 100,
      appliedRefundPercentage: 100,
      refundAmountEur: booking.priceEur,
      cancellationFeeEur: 0,
      appliedTierHours: null,
      origin: "system",
      adminOverride: false,
    };
    const scale = calculation.appliedRefundPercentage / 100;
    const documentOptions = {
      negative: true,
      scale,
      targetBruttoEur: calculation.refundAmountEur,
      targetVatEur: PdfService._scaleCurrency(booking.vatIncludedEur, scale),
    };
    const items = PdfService._buildItems(
      booking,
      allBookables,
      documentOptions,
    );
    const coupon = PdfService._buildCoupon(booking, documentOptions);
    const totals = PdfService._buildTableTotals(booking, documentOptions);
    const calculationData =
      PdfService._buildCancellationCalculationData(calculation);

    const bookingContext = PdfService._buildBookingContext(
      booking,
      allBookables,
      {
        includePayment: false,
      },
    );

    const settlement = buildCancellationSettlement({
      originalBruttoEur: booking.priceEur,
      originalVatEur: booking.vatIncludedEur,
      refundBruttoEur: calculation.refundAmountEur,
      refundVatEur: documentOptions.targetVatEur,
      paidBruttoEur: alreadyPaid ? booking.priceEur : 0,
      paidVatEur: alreadyPaid ? booking.vatIncludedEur : 0,
      retainedLabel: PdfService._retainedLabel([calculation]),
    });
    const mainContent = PdfService._renderCancellationSettlementTable(tenant, {
      settlement,
      booking: bookingContext,
      positions: PdfService._buildOriginalPositions(booking, allBookables),
      originalCoupon: PdfService._buildCoupon(booking),
    });

    const data = {
      title: "Stornorechnung",
      cancellationNumber,
      originalInvoiceNumber,
      originalInvoiceDate: originalInvoiceDate
        ? formatters.formatDate(originalInvoiceDate)
        : formatters.formatDate(new Date(booking.timeCreated)),
      cancellationDate: formatters.formatDateTime(calculation.cancelledAt),
      cancellationReason,
      alreadyPaid,
      originalAmount: formatters.formatCurrency(booking.priceEur),
      refundAmount: formatters.formatCurrency(calculation.refundAmountEur),
      cancellationFee: formatters.formatCurrency(
        calculation.cancellationFeeEur,
      ),
      ...calculationData,
      customerBankDetails: PdfService._buildCustomerBankDetails(bankDetails),
      invoiceAddress: PdfService._buildAddressHtml(booking),
      mainContent,
      location: tenant.location,
      ...PdfService._tenantTaxData(tenant),
      totalAmount: formatters.formatNegativeCurrency(
        calculation.refundAmountEur,
      ),
      bookingId: booking.id,
      items,
      coupon,
      totals,
      settlement,
    };

    const template = PdfService._loadTemplate(
      tenant.cancellationTemplate,
      DEFAULT_TEMPLATES.cancellation,
    );

    const renderedHtml = template(data);
    const filename = PdfService._buildCancellationFilename(
      "single",
      cancellationNumber,
    );

    return await PdfService.convertToPdf(renderedHtml, filename);
  }

  /**
   * The withdrawal receipt (glossary "Widerrufbeleg"): the confirmation of a
   * private customer's withdrawal the staff accepted. A withdrawal costs
   * nothing, so the booking's share of the original invoice is reversed in
   * full - refunded where the booking was paid, the invoiced amount lapsing
   * otherwise - with no fee and no tier calculation. An aggregated invoice
   * over other dates of the series too is only reduced by that share
   * (`coversOtherDates`), and stays in force where one of those is live and
   * not invoiced anew (`remainsForOtherDates`). Its table is settled like
   * the cancellation receipt's (`buildWithdrawalSettlement`).
   * Rendered from the tenant's withdrawal template where it has one, the
   * default otherwise; its cancellation template does not apply.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {string} withdrawalNumber The full document number
   * @param {string|null} originalInvoiceNumber The invoice or receipt the
   *   withdrawal annuls, `null` where the booking had none
   * @param {{ alreadyPaid?: boolean, originalInvoiceDate?: number, originalInvoices?: WithdrawnInvoice[], refundCalculation?: Object, bankDetails?: Object }} [options]
   * @returns {Promise<{ buffer: Buffer, name: string }>}
   */
  static async generateWithdrawalReceipt(
    tenantId,
    bookingId,
    withdrawalNumber,
    originalInvoiceNumber,
    options = {},
  ) {
    const {
      alreadyPaid = false,
      originalInvoiceDate,
      originalInvoices = [],
      refundCalculation,
      bankDetails,
    } = options;

    const [tenant, booking, allBookables] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      BookingManager.getBooking(bookingId, tenantId, DOMAIN),
      BookableManager.getBookables(tenantId, DOMAIN),
    ]);

    const withdrawnAt = refundCalculation?.cancelledAt ?? Date.now();
    const { originalEur, documentOptions } = PdfService._withdrawalAmountsOf(
      booking,
      refundCalculation,
    );
    const amountEur = documentOptions.targetBruttoEur;
    const items = PdfService._buildItems(
      booking,
      allBookables,
      documentOptions,
    );
    const coupon = PdfService._buildCoupon(booking, documentOptions);
    const totals = PdfService._buildTableTotals(booking, documentOptions);

    const bookingContext = PdfService._buildBookingContext(
      booking,
      allBookables,
      { includePayment: false },
    );

    const settlement = buildWithdrawalSettlement({
      originalBruttoEur: originalEur,
      originalVatEur: documentOptions.targetVatEur,
      alreadyPaid,
    });
    const mainContent = PdfService._renderCancellationSettlementTable(tenant, {
      settlement,
      booking: bookingContext,
      positions: PdfService._buildOriginalPositions(booking, allBookables),
      originalCoupon: PdfService._buildCoupon(booking),
    });

    const data = {
      title: "Widerrufbeleg",
      withdrawalNumber,
      hasOriginalDocument: Boolean(originalInvoiceNumber),
      ...PdfService._buildWithdrawnInvoices(originalInvoices, [
        { booking, amountEur },
      ]),
      originalInvoiceNumber,
      originalInvoiceDate: originalInvoiceDate
        ? formatters.formatDate(originalInvoiceDate)
        : formatters.formatDate(new Date(booking.timeCreated)),
      withdrawalDate: formatters.formatDateTime(withdrawnAt),
      alreadyPaid,
      // The account of the customer's withdrawal request.
      customerBankDetails: PdfService._buildCustomerBankDetails(bankDetails),
      originalAmount: formatters.formatCurrency(originalEur),
      refundAmount: formatters.formatCurrency(amountEur),
      invoiceAddress: PdfService._buildAddressHtml(booking),
      mainContent,
      location: tenant.location,
      ...PdfService._tenantTaxData(tenant),
      totalAmount: formatters.formatNegativeCurrency(amountEur),
      bookingId: booking.id,
      items,
      coupon,
      totals,
      settlement,
    };

    const template = PdfService._loadTemplate(
      tenant.withdrawalTemplate,
      DEFAULT_TEMPLATES.withdrawal,
    );

    return await PdfService.convertToPdf(
      template(data),
      `Widerrufbeleg-${withdrawalNumber}.pdf`,
    );
  }

  /**
   * The withdrawal receipt of several dates of a series accepted together:
   * one document over them all, as the aggregated cancellation receipt,
   * on the withdrawal template - the full amount annulled, refunded where
   * it was paid.
   *
   * @param {string} tenantId
   * @param {string[]} bookingIds The dates withdrawn
   * @param {string} withdrawalNumber The full document number
   * @param {string|null} originalInvoiceNumber
   * @param {{ alreadyPaid?: boolean, originalInvoiceDate?: number, originalInvoices?: WithdrawnInvoice[], refundCalculations?: Object[], bankDetails?: Object, groupBookingId: string }} [options]
   * @returns {Promise<{ buffer: Buffer, name: string }>}
   */
  static async generateAggregatedWithdrawalReceipt(
    tenantId,
    bookingIds,
    withdrawalNumber,
    originalInvoiceNumber,
    options = {},
  ) {
    const {
      alreadyPaid = false,
      originalInvoiceDate,
      originalInvoices = [],
      refundCalculations = [],
      bankDetails,
      groupBookingId,
    } = options;

    const [tenant, bookings] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      BookingManager.getBookings(tenantId, bookingIds, DOMAIN),
    ]);

    const sum = (values) =>
      values.reduce((total, value) => total + Math.round(value * 100), 0) / 100;
    // Each date as its single receipt reads it: the amounts of its audit.
    const calculationOf = new Map(
      refundCalculations.map((calculation) => [
        calculation.bookingId,
        calculation,
      ]),
    );
    const members = bookings.map((booking) => {
      const amounts = PdfService._withdrawalAmountsOf(
        booking,
        calculationOf.get(booking.id),
      );
      return {
        booking,
        ...amounts,
        tableTotals: PdfService._buildTableTotals(
          booking,
          amounts.documentOptions,
        ),
      };
    });
    const originalBruttoEur = sum(members.map((m) => m.originalEur));
    const amountEur = sum(
      members.map((m) => m.documentOptions.targetBruttoEur),
    );
    // The net is summed on its own: with a coupon, a date shows the net
    // before the discount, which gross minus VAT does not give.
    const nettoEur = sum(members.map((m) => m.tableTotals.nettoEur));
    const totals = {
      ...PdfService._buildTotals(
        sum(members.map((m) => m.tableTotals.bruttoEur)),
        sum(members.map((m) => m.tableTotals.vatEur)),
        { negative: true },
      ),
      nettoEur,
      netto: formatters.formatNegativeCurrency(nettoEur),
    };
    const withdrawnAt = refundCalculations[0]?.cancelledAt ?? Date.now();

    const settlement = buildWithdrawalSettlement({
      originalBruttoEur,
      originalVatEur: sum(members.map((m) => m.documentOptions.targetVatEur)),
      alreadyPaid,
    });
    const mainContent = PdfService._renderCancellationSettlementTable(tenant, {
      settlement,
      group: PdfService._buildGroupContext(groupBookingId, bookings),
    });

    const data = {
      title: "Sammel-Widerrufbeleg",
      withdrawalNumber,
      hasOriginalDocument: Boolean(originalInvoiceNumber),
      ...PdfService._buildWithdrawnInvoices(
        originalInvoices,
        members.map((member) => ({
          booking: member.booking,
          amountEur: member.documentOptions.targetBruttoEur,
        })),
      ),
      originalInvoiceNumber,
      originalInvoiceDate: originalInvoiceDate
        ? formatters.formatDate(originalInvoiceDate)
        : formatters.formatDate(new Date(bookings[0].timeCreated)),
      withdrawalDate: formatters.formatDateTime(withdrawnAt),
      alreadyPaid,
      customerBankDetails: PdfService._buildCustomerBankDetails(bankDetails),
      originalAmount: formatters.formatCurrency(originalBruttoEur),
      refundAmount: formatters.formatCurrency(amountEur),
      invoiceAddress: PdfService._buildAddressHtml(bookings[0]),
      mainContent,
      location: tenant.location,
      ...PdfService._tenantTaxData(tenant),
      totalAmount: formatters.formatNegativeCurrency(amountEur),
      bookingId: groupBookingId,
      totals,
      settlement,
    };

    const template = PdfService._loadTemplate(
      tenant.withdrawalTemplate,
      DEFAULT_TEMPLATES.withdrawal,
    );

    return await PdfService.convertToPdf(
      template(data),
      `Widerrufbeleg-${withdrawalNumber}.pdf`,
    );
  }

  static async generateAggregatedCancellationReceipt(
    tenantId,
    bookingIds,
    cancellationNumber,
    originalInvoiceNumber,
    options = {},
  ) {
    const {
      cancellationReason,
      alreadyPaid = false,
      paidBookingIds,
      originalInvoiceDate,
      bankDetails,
      groupBookingId,
      refundCalculations,
    } = options;

    const [tenant, bookings, allBookables] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      BookingManager.getBookings(tenantId, bookingIds, DOMAIN),
      BookableManager.getBookables(tenantId, DOMAIN),
    ]);

    const calculations =
      refundCalculations ||
      bookings.map((booking) => ({
        bookingId: booking.id,
        cancelledAt: Date.now(),
        hoursBeforeStart: null,
        originalAmountEur: booking.priceEur,
        suggestedRefundPercentage: 100,
        appliedRefundPercentage: 100,
        refundAmountEur: booking.priceEur,
        cancellationFeeEur: 0,
        appliedTierHours: null,
        origin: "system",
        adminOverride: false,
      }));
    const { bookingRows, totals, finalVatEur } =
      PdfService._buildAggregatedData(bookings, allBookables, {
        negative: true,
        refundCalculations: calculations,
      });
    const formattedCalculations = calculations.map((calculation) => ({
      bookingId: calculation.bookingId,
      ...PdfService._buildCancellationCalculationData(calculation),
      refundAmount: formatters.formatCurrency(calculation.refundAmountEur),
      cancellationFee: formatters.formatCurrency(
        calculation.cancellationFeeEur,
      ),
    }));
    const cancellationFeeEur =
      calculations.reduce(
        (total, calculation) =>
          total + Math.round(calculation.cancellationFeeEur * 100),
        0,
      ) / 100;
    const isFullRefund = calculations.every(
      (calculation) => calculation.appliedRefundPercentage === 100,
    );
    const hasNoRefund = calculations.every(
      (calculation) => calculation.appliedRefundPercentage === 0,
    );

    const sum = (values) =>
      values.reduce((total, value) => total + Math.round(value * 100), 0) / 100;
    const originalBruttoEur = sum(
      bookings.map((booking) => booking.priceEur || 0),
    );
    // The members actually paid: those named where a series is paid in
    // part, else all or none as `alreadyPaid` says.
    const paidBookings = paidBookingIds
      ? bookings.filter((booking) => paidBookingIds.includes(booking.id))
      : alreadyPaid
        ? bookings
        : [];
    const paidInPart =
      paidBookings.length > 0 && paidBookings.length < bookings.length;
    const settlement = buildCancellationSettlement({
      originalBruttoEur,
      originalVatEur: sum(
        bookings.map((booking) => booking.vatIncludedEur || 0),
      ),
      refundBruttoEur: totals.bruttoEur,
      // The VAT of the refund itself, not the pre-discount display VAT of
      // a coupon booking that `totals.vatEur` shows.
      refundVatEur: finalVatEur,
      paidBruttoEur: sum(paidBookings.map((booking) => booking.priceEur || 0)),
      paidVatEur: sum(
        paidBookings.map((booking) => booking.vatIncludedEur || 0),
      ),
      retainedParts: PdfService._retainedParts(
        bookings,
        bookingRows,
        calculations,
      ),
    });
    const mainContent = PdfService._renderCancellationSettlementTable(tenant, {
      settlement,
      group: PdfService._buildGroupContext(groupBookingId, bookings),
    });

    const data = {
      title: "Sammel-Stornorechnung",
      cancellationNumber,
      originalInvoiceNumber,
      originalInvoiceDate: originalInvoiceDate
        ? formatters.formatDate(originalInvoiceDate)
        : formatters.formatDate(new Date(bookings[0].timeCreated)),
      cancellationDate: formatters.formatDateTime(
        calculations[0]?.cancelledAt ?? Date.now(),
      ),
      cancellationReason,
      // A series paid in part is neither: its text reads the settlement.
      alreadyPaid: alreadyPaid && !paidInPart,
      paidInPart,
      paidAmount: formatters.formatCurrency(
        sum(paidBookings.map((booking) => booking.priceEur || 0)),
      ),
      remainingAmount: formatters.formatCurrency(
        Math.abs(settlement.remaining.bruttoEur),
      ),
      originalAmount: formatters.formatCurrency(originalBruttoEur),
      refundAmount: formatters.formatCurrency(totals.bruttoEur),
      cancellationFee: formatters.formatCurrency(cancellationFeeEur),
      refundCalculations: formattedCalculations,
      isFullRefund,
      hasNoRefund,
      hasCancellationFee: cancellationFeeEur > 0,
      customerBankDetails: PdfService._buildCustomerBankDetails(bankDetails),
      invoiceAddress: PdfService._buildAddressHtml(bookings[0]),
      mainContent,
      location: tenant.location,
      ...PdfService._tenantTaxData(tenant),
      totalAmount: formatters.formatNegativeCurrency(totals.bruttoEur),
      bookingId: groupBookingId,
      bookings: bookingRows,
      totals,
      settlement,
    };

    const template = PdfService._loadTemplate(
      tenant.cancellationTemplate,
      DEFAULT_TEMPLATES.cancellation,
    );
    const renderedHtml = template(data);
    const filename = PdfService._buildCancellationFilename(
      "aggregated",
      cancellationNumber,
    );

    return await PdfService.convertToPdf(renderedHtml, filename);
  }

  /**
   * Renders a preview PDF for a template with generated sample data. Used by
   * the template editor so authors can verify page breaks and multi-page
   * behavior with realistic amounts of content.
   *
   * @param {string} tenantId
   * @param {string} templateType - "receipt" | "invoice" | "cancellation"
   * @param {string|null} templateOverride - Template to preview. Falls back
   *   to the template stored on the tenant, then to the default template.
   * @param {string|null} [layoutOverride] - Optional layout override for
   *   preview (summary | compact | detailed).
   * @returns {Promise<{buffer: Buffer, name: string}>}
   */
  static async generatePreview(
    tenantId,
    templateType,
    templateOverride,
    layoutOverride = null,
    tableMetaOverride = null,
  ) {
    if (!DEFAULT_TEMPLATES[templateType]) {
      throw new Error(`Unknown template type: ${templateType}`);
    }

    const tenant = await TenantManager.getTenant(tenantId, DOMAIN);
    const tenantTemplates = {
      receipt: tenant.receiptTemplate,
      invoice: tenant.invoiceTemplate,
      cancellation: tenant.cancellationTemplate,
      withdrawal: tenant.withdrawalTemplate,
    };

    const template = PdfService._loadTemplate(
      templateOverride || tenantTemplates[templateType],
      DEFAULT_TEMPLATES[templateType],
    );

    const tableMeta = resolveBookingTableMeta(tenant, tableMetaOverride);
    const data = buildSampleData(
      templateType,
      resolveBookingLayout(tenant, layoutOverride),
      tableMeta,
    );

    const renderedHtml = template(data);
    return await PdfService.convertToPdf(
      renderedHtml,
      `Vorschau-${templateType}.pdf`,
    );
  }

  /**
   * Validates a PDF template. Returns a list of human-readable problems;
   * an empty list means the template is valid.
   *
   * With `templateType` "receipt" the template must also carry the booking
   * table: `bookingEntries`, a table partial, or `bookingItemsTable` together
   * with the booking's meta it leaves out.
   *
   * @param {string} template
   * @param {string|null} [templateType]
   * @returns {string[]}
   */
  static validateTemplate(template, templateType = null) {
    const errors = [];
    const source = String(template || "");

    if (Buffer.byteLength(source, "utf-8") > MAX_TEMPLATE_SIZE_BYTES) {
      errors.push(
        `Template exceeds maximum size of ${MAX_TEMPLATE_SIZE_BYTES / 1024} KB`,
      );
    }

    for (const { pattern, label } of TEMPLATE_REQUIRED_PATTERNS) {
      if (!pattern.test(source)) {
        errors.push(`Missing required element: ${label}`);
      }
    }

    let ast = null;
    try {
      ast = Handlebars.parse(source);
    } catch (err) {
      errors.push(`Invalid Handlebars syntax: ${err.message}`);
    }

    if (ast && templateType === "receipt") {
      errors.push(...PdfService._missingReceiptTable(ast));
    }

    return errors;
  }

  /**
   * The expressions a parsed template renders: its mustaches (path and
   * whether they escape) and the partials it calls, in blocks too. Comments
   * render nothing and are left out; whitespace control does not matter.
   */
  static _collectTemplateExpressions(ast) {
    const mustaches = [];
    const partials = new Set();
    const visit = (node) => {
      if (!node) return;
      switch (node.type) {
        case "Program":
          node.body.forEach(visit);
          break;
        case "MustacheStatement":
          if (node.path && node.path.type === "PathExpression") {
            mustaches.push({
              path: node.path.original,
              escaped: node.escaped,
            });
          }
          break;
        case "PartialStatement":
          partials.add(node.name.original);
          break;
        case "PartialBlockStatement":
          partials.add(node.name.original);
          visit(node.program);
          break;
        case "BlockStatement":
        case "DecoratorBlock":
          visit(node.program);
          visit(node.inverse);
          break;
        default:
          break;
      }
    };
    visit(ast);
    return { mustaches, partials };
  }

  /**
   * What a parsed receipt template lacks of its booking table, as messages;
   * empty when it has one. The two tables are HTML and count only unescaped
   * (`{{{…}}}`); with `bookingItemsTable` it names each meta tag missing.
   */
  static _missingReceiptTable(ast) {
    const { mustaches, partials } = PdfService._collectTemplateExpressions(ast);
    const hasHtml = (name) =>
      mustaches.some((m) => m.path === name && m.escaped === false);
    const hasVariable = (name) => mustaches.some((m) => m.path === name);

    if (
      hasHtml(RECEIPT_TABLE_VARIABLE) ||
      RECEIPT_TABLE_PARTIALS.some((name) => partials.has(name))
    ) {
      return [];
    }
    if (hasHtml(RECEIPT_ITEMS_TABLE_VARIABLE)) {
      return RECEIPT_ITEMS_TABLE_REQUIRES.filter(
        (name) => !hasVariable(name),
      ).map(
        (name) =>
          `Missing required element: {{${name}}} (required with {{{${RECEIPT_ITEMS_TABLE_VARIABLE}}}})`,
      );
    }
    const metaTags = RECEIPT_ITEMS_TABLE_REQUIRES.map(
      (name) => `{{${name}}}`,
    ).join(", ");
    const partialTags = RECEIPT_TABLE_PARTIALS.map((name) => `{{> ${name}}}`);
    return [
      `Missing required element: {{{${RECEIPT_TABLE_VARIABLE}}}}, ` +
        `a table partial (${partialTags.join(", ")}) ` +
        `or {{{${RECEIPT_ITEMS_TABLE_VARIABLE}}}} with ${metaTags}`,
    ];
  }

  static isValidTemplate(template) {
    const errors = PdfService.validateTemplate(template);
    if (errors.length) {
      logger.error(`PDF template is invalid: ${errors.join("; ")}`);
    }
    return errors.length === 0;
  }

  static _escape(value) {
    return Handlebars.Utils.escapeExpression(String(value ?? ""));
  }

  static _renderPartial(name, data) {
    return Handlebars.renderPartial(name, data);
  }

  /**
   * The tenant's tax details as issuer, from its invoice app: `tenantVatId`
   * and `tenantTaxNumber`, empty when not set or without an invoice app.
   * Read from the tenant already loaded, whose applications come decrypted.
   *
   * @param {Object|null} tenant
   * @returns {{tenantVatId: string, tenantTaxNumber: string}}
   */
  static _tenantTaxData(tenant) {
    const invoiceApp = tenant?.applications?.find(
      (app) => app.id === "invoice",
    );
    return {
      tenantVatId: invoiceApp?.tenantVatId || "",
      tenantTaxNumber: invoiceApp?.tenantTaxNumber || "",
    };
  }

  /**
   * Builds the recipient address block used by receipts, invoices and
   * cancellation receipts.
   */
  static _buildAddressHtml(booking) {
    const esc = PdfService._escape;
    const lines = [];
    if (booking.company) {
      lines.push(esc(booking.company));
    }
    lines.push(esc(booking.name || ""));
    lines.push(esc(booking.street || ""));
    lines.push(`${esc(booking.zipCode || "")} ${esc(booking.location || "")}`);
    return lines.join("<br/>\n");
  }

  /** The creation date of the series' earliest booking, as `TT.MM.JJJJ`. */
  static _firstBookingDate(bookings) {
    const first = Math.min(
      ...bookings.map((booking) => new Date(booking.timeCreated).getTime()),
    );
    return formatters.formatDate(new Date(first));
  }

  /**
   * `layout` and `tableMeta` of the tenant, for templates that call the
   * table partials themselves (`{{> pdfAggregatedReceiptTable … tableMeta=tableMeta}}`).
   */
  static _tablePartialContext(tenant) {
    return {
      layout: resolveBookingLayout(tenant),
      tableMeta: resolveBookingTableMeta(tenant),
    };
  }

  static _renderBookingItemsTable(
    tenant,
    data,
    layoutOverride,
    tableMetaOverride,
  ) {
    const layout = resolveBookingLayout(tenant, layoutOverride || data.layout);
    const tableMeta = resolveBookingTableMeta(
      tenant,
      tableMetaOverride || data.tableMeta,
    );
    return PdfService._renderPartial("pdfBookingItemsTable", {
      ...data,
      layout,
      tableMeta,
      compactMetaHtml: buildCompactMetaHtml(data.booking, tableMeta),
    });
  }

  static _renderAggregatedReceiptTable(
    tenant,
    data,
    layoutOverride,
    tableMetaOverride,
  ) {
    const layout = resolveBookingLayout(tenant, layoutOverride || data.layout);
    const tableMeta = resolveBookingTableMeta(
      tenant,
      tableMetaOverride || data.tableMeta,
    );
    return PdfService._renderPartial("pdfAggregatedReceiptTable", {
      ...data,
      layout,
      tableMeta,
    });
  }

  static _renderAggregatedBookingsTable(
    tenant,
    data,
    layoutOverride,
    tableMetaOverride,
  ) {
    const layout = resolveBookingLayout(tenant, layoutOverride || data.layout);
    const tableMeta = resolveBookingTableMeta(
      tenant,
      tableMetaOverride || data.tableMeta,
    );
    return PdfService._renderPartial("pdfAggregatedBookingsTable", {
      ...data,
      layout,
      tableMeta,
    });
  }

  /**
   * The settlement table of a cancellation receipt; see
   * `buildCancellationSettlement`. Headed by the booking where `booking` is
   * given, by the group where `group` is (`_buildGroupContext`), and laid
   * out as the tenant's booking table: summary, compact or detailed. The
   * compact and detailed layouts list the original invoice's `positions`
   * and `originalCoupon` under its row where they are given
   * (`_buildOriginalPositions`).
   */
  static _renderCancellationSettlementTable(tenant, data) {
    const tableMeta = resolveBookingTableMeta(tenant, data.tableMeta);
    return PdfService._renderPartial("pdfCancellationSettlementTable", {
      ...data,
      layout: resolveBookingLayout(tenant, data.layout),
      tableMeta,
      compactMetaHtml: buildCompactMetaHtml(data.booking, tableMeta),
      showGroupHeader:
        !!data.group &&
        (tableMeta.showBookingId || tableMeta.showBookingPeriod),
    });
  }

  /**
   * The positions of a booking's original invoice, as the settlement table
   * lists them: title, amount and unit price, net and before the coupon,
   * which the table names in a row of its own (`_buildCoupon`). A position
   * priced regardless of its amount (`ignoreAmount`) goes without one.
   */
  static _buildOriginalPositions(booking, allBookables) {
    const bookableItems = booking.bookableItems || [];
    return PdfService._buildItems(booking, allBookables).map((item, index) => ({
      title: item.title,
      amount: bookableItems[index]?.ignoreAmount ? null : item.amount,
      price: item.unitPrice,
      priceBasis: "netto",
    }));
  }

  /**
   * The label of the share a cancellation keeps: by the tenant's tier where
   * every calculation followed one, without an override.
   */
  static _retainedLabel(calculations) {
    const byTier = calculations.every(PdfService._followsTier);
    return retainedLabelOf(calculations, byTier);
  }

  /**
   * The share a group cancellation keeps, in one part per tier or share set
   * by an admin; see `retainedPartsOf`. Each date keeps its gross amount and
   * VAT less its refund: the gross amount of its row of the table and the
   * VAT of that amount (`finalVatEur`), not the row's VAT before a coupon.
   */
  static _retainedParts(bookings, bookingRows, calculations) {
    const calculationsByBookingId = new Map(
      calculations.map((calculation) => [calculation.bookingId, calculation]),
    );
    return retainedPartsOf(
      bookings.map((booking, index) => {
        const calculation = calculationsByBookingId.get(booking.id) || {
          appliedRefundPercentage: 100,
        };
        return {
          appliedRefundPercentage: calculation.appliedRefundPercentage,
          byTier: PdfService._followsTier(calculation),
          originalBruttoEur: booking.priceEur || 0,
          originalVatEur: booking.vatIncludedEur || 0,
          refundBruttoEur: bookingRows[index].bruttoEur,
          refundVatEur: bookingRows[index].finalVatEur,
        };
      }),
    );
  }

  /** Whether a tier of the tenant decided a refund, not an admin. */
  static _followsTier(calculation) {
    return (
      !calculation.adminOverride &&
      !!CancellationRefundService.describeAppliedTier(calculation).label
    );
  }

  /**
   * The head of a group's table: its number and the span from the start
   * of its first date to the end of its last.
   */
  static _buildGroupContext(groupBookingId, bookings) {
    const begins = bookings
      .map((booking) => booking.timeBegin)
      .filter((time) => time > 0);
    const ends = bookings
      .map((booking) => booking.timeEnd)
      .filter((time) => time > 0);
    const period =
      begins.length && ends.length
        ? `${formatters.formatDateTime(Math.min(...begins))} – ${formatters.formatDateTime(Math.max(...ends))}`
        : "-";
    return { id: groupBookingId, period };
  }

  /**
   * Builds the booking metadata object passed into the item table partials.
   */
  static _buildBookingContext(booking, allBookables, options = {}) {
    const period =
      options.period ||
      (booking.timeBegin && booking.timeEnd
        ? `${formatters.formatDateTime(booking.timeBegin)} – ${formatters.formatDateTime(booking.timeEnd)}`
        : "-");
    const paymentDate =
      booking.timePaid > 0 ? formatters.formatDateTime(booking.timePaid) : "-";

    return {
      id: booking.id,
      period,
      paymentDate,
      paymentMethod: formatters.translatePayMethod(
        booking.paymentMethod,
        booking.paymentProvider,
      ),
      hasPayment: options.includePayment === true && booking.timePaid > 0,
      summaryItems: PdfService._buildSummaryItems(booking, allBookables),
    };
  }

  static _buildSummaryItems(booking, allBookables) {
    return (booking.bookableItems || []).map((item) => {
      const bookable =
        item._bookableUsed ||
        allBookables.find((b) => b.id === item.bookableId);

      return {
        label: bookable?.title || "Unbekannt",
        amount: item.amount,
      };
    });
  }

  static _bookingVatRate(booking) {
    const nettoEur = booking.priceEur - booking.vatIncludedEur;
    if (!nettoEur) {
      return 0;
    }
    return booking.vatIncludedEur / nettoEur;
  }

  static _resolveUserGrossPriceEur(item, booking) {
    if (item.userGrossPriceEur != null) {
      return item.userGrossPriceEur;
    }
    const vatRate = PdfService._bookingVatRate(booking);
    return Math.round(item.userPriceEur * (1 + vatRate) * 100) / 100;
  }

  static _sumUserGrossPriceEur(booking) {
    let total = 0;
    for (const item of booking.bookableItems || []) {
      total +=
        PdfService._resolveUserGrossPriceEur(item, booking) *
        PdfService._itemAmountMultiplier(item);
    }
    return Math.round(total * 100) / 100;
  }

  static _fixedCouponDiscountAtBookingLevel(booking) {
    const coupon = booking._couponUsed;
    if (coupon?.type !== COUPON_TYPE.FIXED) {
      return false;
    }

    const totalUserGross = PdfService._sumUserGrossPriceEur(booking);
    const bookingGross = booking.priceEur ?? totalUserGross;
    const expectedAfterDiscount =
      Math.round(Math.max(0, totalUserGross - coupon.discount) * 100) / 100;

    return Math.abs(expectedAfterDiscount - bookingGross) < 0.02;
  }

  static _allocateFixedCouponDiscountToItem(item, booking) {
    const coupon = booking._couponUsed;
    if (coupon?.type !== COUPON_TYPE.FIXED) {
      return 0;
    }

    const items = booking.bookableItems || [];
    if (items.length <= 1) {
      return coupon.discount;
    }

    const totalUserGross = PdfService._sumUserGrossPriceEur(booking);
    if (!totalUserGross) {
      return 0;
    }

    const itemGross =
      PdfService._resolveUserGrossPriceEur(item, booking) *
      PdfService._itemAmountMultiplier(item);
    return (
      Math.round(((coupon.discount * itemGross) / totalUserGross) * 100) / 100
    );
  }

  static _resolveRegularGrossPriceEur(item, booking) {
    if (item.regularGrossPriceEur != null) {
      return item.regularGrossPriceEur;
    }

    const coupon = booking._couponUsed;
    const userGross = PdfService._resolveUserGrossPriceEur(item, booking);

    if (coupon?.type === COUPON_TYPE.FIXED) {
      if (PdfService._fixedCouponDiscountAtBookingLevel(booking)) {
        return userGross;
      }
      const allocated = PdfService._allocateFixedCouponDiscountToItem(
        item,
        booking,
      );
      return Math.round((userGross + allocated) * 100) / 100;
    }

    if (
      coupon?.type === COUPON_TYPE.PERCENTAGE &&
      coupon.discount > 0 &&
      coupon.discount < 100
    ) {
      return Math.round((userGross / (1 - coupon.discount / 100)) * 100) / 100;
    }

    return userGross;
  }

  static _resolveRegularNetPriceEur(item, booking) {
    if (item.regularPriceEur != null) {
      return item.regularPriceEur;
    }

    if (item.regularGrossPriceEur != null) {
      const vatRate = PdfService._bookingVatRate(booking);
      return (
        Math.round((item.regularGrossPriceEur / (1 + vatRate)) * 100) / 100
      );
    }

    const coupon = booking._couponUsed;
    if (coupon?.type === COUPON_TYPE.FIXED) {
      const vatRate = PdfService._bookingVatRate(booking);
      const regularGross = PdfService._resolveRegularGrossPriceEur(
        item,
        booking,
      );
      return Math.round((regularGross / (1 + vatRate)) * 100) / 100;
    }

    if (
      coupon?.type === COUPON_TYPE.PERCENTAGE &&
      coupon.discount > 0 &&
      coupon.discount < 100
    ) {
      return (
        Math.round((item.userPriceEur / (1 - coupon.discount / 100)) * 100) /
        100
      );
    }

    return item.userPriceEur;
  }

  static _usesPreDiscountCouponDisplay(coupon) {
    return (
      coupon &&
      Object.keys(coupon).length > 0 &&
      (coupon.type === COUPON_TYPE.FIXED ||
        coupon.type === COUPON_TYPE.PERCENTAGE)
    );
  }

  static _calculatePreDiscountNetTotal(booking) {
    let nettoEur = 0;
    for (const item of booking.bookableItems || []) {
      nettoEur +=
        PdfService._resolveRegularNetPriceEur(item, booking) *
        PdfService._itemAmountMultiplier(item);
    }
    return Math.round(nettoEur * 100) / 100;
  }

  static _itemAmountMultiplier(item) {
    return item.ignoreAmount ? 1 : item.amount;
  }

  /**
   * The amounts a withdrawal receipt reads for one booking (ticket 1559):
   * those the withdrawal recorded in its audit, not a price changed since.
   * The original amount is the audit's, the items and the VAT are scaled
   * from the booking's current price to it, and the amount credited is the
   * audit's refund. Without an audit, the booking's price.
   *
   * @param {Object} booking
   * @param {Object} [calculation] The refund audit of the withdrawal
   * @returns {{ originalEur: number, documentOptions: { negative: true, scale: number, targetBruttoEur: number, targetVatEur: number } }}
   */
  static _withdrawalAmountsOf(booking, calculation) {
    const priceEur = Number(booking.priceEur) || 0;
    const originalEur = calculation?.originalAmountEur ?? priceEur;
    const scale = priceEur > 0 ? originalEur / priceEur : 1;
    return {
      originalEur,
      documentOptions: {
        negative: true,
        scale,
        targetBruttoEur: calculation?.refundAmountEur ?? originalEur,
        targetVatEur: PdfService._scaleCurrency(booking.vatIncludedEur, scale),
      },
    };
  }

  /**
   * An invoice (or receipt) a withdrawal annuls, as `WithdrawalService`
   * finds it.
   *
   * @typedef {Object} WithdrawnInvoice
   * @property {string} number
   * @property {number} [timeCreated] The moment of issue
   * @property {string[]} bookingIds The withdrawn dates it was the latest for
   * @property {boolean} coversOtherDates Whether it covers dates of the
   *   series not withdrawn here: it is reduced, not annulled in full
   * @property {boolean} remainsForOtherDates Whether it stays in force for
   *   one of those
   */

  /**
   * What a withdrawal receipt says of the invoices (ticket 1746): each with
   * the amount of the withdrawn dates it was the latest for, and the amount
   * of the dates without one, so that together they give the amount credited.
   *
   * @param {WithdrawnInvoice[]} invoices
   * @param {Array<{ booking: Object, amountEur: number }>} members The dates
   *   withdrawn, each with the amount credited
   * @returns {{ originalInvoices: Object[], uninvoicedAmount: string|null }}
   *   `uninvoicedAmount` is `null` where no such amount is left, or where
   *   there is no invoice at all
   */
  static _buildWithdrawnInvoices(invoices, members) {
    const centsOf = (dates) =>
      dates.reduce(
        (total, { amountEur }) => total + Math.round(amountEur * 100),
        0,
      );
    const uninvoicedCents = centsOf(
      members.filter(
        ({ booking }) =>
          !invoices.some(({ bookingIds }) => bookingIds.includes(booking.id)),
      ),
    );
    return {
      originalInvoices: invoices.map((invoice) => ({
        number: invoice.number,
        date: formatters.formatDate(
          invoice.timeCreated || new Date(members[0].booking.timeCreated),
        ),
        amount: formatters.formatCurrency(
          centsOf(
            members.filter(({ booking }) =>
              invoice.bookingIds.includes(booking.id),
            ),
          ) / 100,
        ),
        coversOtherDates: invoice.coversOtherDates,
        remainsForOtherDates: invoice.remainsForOtherDates,
      })),
      uninvoicedAmount:
        invoices.length && uninvoicedCents
          ? formatters.formatCurrency(uninvoicedCents / 100)
          : null,
    };
  }

  static _buildTableTotals(booking, options = {}) {
    const coupon = booking._couponUsed;
    const scale = options.scale ?? 1;
    const bruttoEur =
      options.targetBruttoEur ??
      PdfService._scaleCurrency(booking.priceEur, scale);
    const finalVatEur =
      options.targetVatEur ??
      PdfService._scaleCurrency(booking.vatIncludedEur, scale);

    if (!PdfService._usesPreDiscountCouponDisplay(coupon)) {
      return PdfService._buildTotals(bruttoEur, finalVatEur, options);
    }

    const nettoEur = PdfService._scaleCurrency(
      PdfService._calculatePreDiscountNetTotal(booking),
      scale,
    );
    const vatRate = PdfService._bookingVatRate(booking);
    const vatEur = Math.round(nettoEur * vatRate * 100) / 100;
    const finalTotals = PdfService._buildTotals(
      bruttoEur,
      finalVatEur,
      options,
    );
    const format = options.negative
      ? formatters.formatNegativeCurrency
      : formatters.formatCurrency;

    return {
      ...finalTotals,
      nettoEur,
      vatEur,
      netto: format(nettoEur),
      vat: format(vatEur),
    };
  }

  /**
   * Builds the structured line items of a booking.
   *
   * @param {Object} booking
   * @param {Array} allBookables
   * @param {Object} [options]
   * @param {boolean} [options.negative] - Render prices as negative amounts
   *   (used for cancellation receipts).
   */
  static _buildItems(booking, allBookables, options = {}) {
    const format = options.negative
      ? formatters.formatNegativeCurrency
      : formatters.formatCurrency;
    const coupon = booking._couponUsed;
    const scale = options.scale ?? 1;
    const showRegularNetPrice =
      PdfService._usesPreDiscountCouponDisplay(coupon);

    const items = (booking.bookableItems || []).map((item) => {
      const bookable =
        item._bookableUsed ||
        allBookables.find((b) => b.id === item.bookableId);
      const originalUnitPriceEur = showRegularNetPrice
        ? PdfService._resolveRegularNetPriceEur(item, booking)
        : item.userPriceEur;
      const multiplier = PdfService._itemAmountMultiplier(item);
      const unitPriceEur = PdfService._scaleCurrency(
        originalUnitPriceEur,
        scale,
      );
      const totalPriceEur = PdfService._scaleCurrency(
        originalUnitPriceEur * multiplier,
        scale,
      );

      return {
        title: bookable?.title || "Unbekannt",
        amount: item.amount,
        unitPriceEur,
        totalPriceEur,
        unitPrice: format(unitPriceEur),
        totalPrice: format(totalPriceEur),
      };
    });

    if (items.length > 0 && scale !== 1) {
      const originalTotal = (booking.bookableItems || []).reduce(
        (total, item) => {
          const unitPriceEur = showRegularNetPrice
            ? PdfService._resolveRegularNetPriceEur(item, booking)
            : item.userPriceEur;
          return total + unitPriceEur * PdfService._itemAmountMultiplier(item);
        },
        0,
      );
      const targetTotal = PdfService._scaleCurrency(originalTotal, scale);
      const currentTotal = items.reduce(
        (total, item) => total + item.totalPriceEur,
        0,
      );
      const remainder = Math.round((targetTotal - currentTotal) * 100) / 100;
      if (remainder !== 0) {
        const lastItem = items[items.length - 1];
        lastItem.totalPriceEur =
          Math.round((lastItem.totalPriceEur + remainder) * 100) / 100;
        lastItem.totalPrice = format(lastItem.totalPriceEur);
      }
    }

    return items;
  }

  static _formatCouponDescription(coupon) {
    const description = (coupon.description || "").trim();
    const discountText = String(coupon.discount);

    if (coupon.type === COUPON_TYPE.FIXED) {
      if (!description || description === discountText) {
        return "Rabatt";
      }
      return `Rabatt (${description})`;
    }

    if (!description) {
      return "Rabatt";
    }
    return `Rabatt (${description})`;
  }

  static _buildCoupon(booking, options = {}) {
    const coupon = booking._couponUsed;
    if (!coupon || !Object.keys(coupon).length) {
      return null;
    }

    const sign = options.negative ? "+" : "-";
    let discountLabel;
    let discount = coupon.discount;

    if (coupon.type === COUPON_TYPE.FIXED) {
      discount = PdfService._scaleCurrency(coupon.discount, options.scale ?? 1);
      discountLabel = options.negative
        ? `+${formatters.formatAmount(discount)} €`
        : formatters.formatNegativeCurrency(discount);
    } else if (coupon.type === COUPON_TYPE.PERCENTAGE) {
      discountLabel = `${sign}${coupon.discount} %`;
    } else {
      return null;
    }

    return {
      description: PdfService._formatCouponDescription(coupon),
      discount,
      type: coupon.type,
      discountLabel,
    };
  }

  static _buildTotals(bruttoEur, vatEur, options = {}) {
    const format = options.negative
      ? formatters.formatNegativeCurrency
      : formatters.formatCurrency;
    const nettoEur = bruttoEur - vatEur;

    return {
      nettoEur,
      vatEur,
      bruttoEur,
      netto: format(nettoEur),
      vat: format(vatEur),
      brutto: format(bruttoEur),
    };
  }

  static _scaleCurrency(value, scale) {
    return Math.round((Number(value) || 0) * scale * 100) / 100;
  }

  /**
   * Builds receipt PDF filenames from the receipt number. The number already
   * includes an optional tenant prefix when configured. Earlier receipts start
   * with a dash where there is none (`-2026-0001-1`); the file name leaves it
   * out.
   */
  static _buildReceiptFilename(documentType, receiptNumber) {
    const label =
      documentType === "aggregated" ? "Sammelbeleg" : "Zahlungsbeleg";
    return `${label}-${String(receiptNumber).replace(/^-/, "")}.pdf`;
  }

  /**
   * Builds cancellation PDF filenames from the cancellation number. The number
   * already includes an optional tenant prefix when configured.
   */
  static _buildCancellationFilename(documentType, cancellationNumber) {
    if (documentType === "aggregated") {
      return `Sammel-Stornorechnung-${cancellationNumber}.pdf`;
    }
    return `Stornorechnung-${cancellationNumber}.pdf`;
  }

  /**
   * Builds the structured rows and totals for aggregated documents
   * (Sammelbeleg, Sammelrechnung, Sammel-Stornorechnung).
   */
  static _buildAggregatedData(bookings, allBookables, options = {}) {
    let bruttoEur = 0;
    let vatEur = 0;
    // The VAT of the amounts themselves, in cents: `vatEur` follows the
    // table, which shows a coupon booking's VAT before the discount.
    let finalVatCents = 0;
    const refundCalculationsByBookingId = new Map(
      (options.refundCalculations || []).map((calculation) => [
        calculation.bookingId,
        calculation,
      ]),
    );

    const bookingRows = bookings.map((booking) => {
      const refundCalculation = refundCalculationsByBookingId.get(booking.id);
      const scale = refundCalculation
        ? refundCalculation.appliedRefundPercentage / 100
        : options.scale;
      const bookingOptions = {
        ...options,
        scale,
        targetBruttoEur: refundCalculation?.refundAmountEur,
        targetVatEur: refundCalculation
          ? PdfService._scaleCurrency(booking.vatIncludedEur, scale)
          : undefined,
      };

      const period =
        booking.timeBegin && booking.timeEnd
          ? `${formatters.formatDateTime(booking.timeBegin)} – ${formatters.formatDateTime(booking.timeEnd)}`
          : "-";
      const paymentDate =
        booking.timePaid > 0
          ? formatters.formatDateTime(booking.timePaid)
          : "-";
      const tableTotals = PdfService._buildTableTotals(booking, bookingOptions);
      const coupon = PdfService._buildCoupon(booking, bookingOptions);
      const timeBeforeStart =
        CancellationRefundService.describeTimeBeforeStart(refundCalculation);
      bruttoEur += tableTotals.bruttoEur;
      vatEur += tableTotals.vatEur;
      const rowFinalVatEur =
        Math.round(
          (bookingOptions.targetVatEur ??
            PdfService._scaleCurrency(booking.vatIncludedEur, scale ?? 1)) *
            100,
        ) / 100;
      finalVatCents += Math.round(rowFinalVatEur * 100);

      return {
        id: booking.id,
        period,
        paymentDate,
        paymentMethod: formatters.translatePayMethod(
          booking.paymentMethod,
          booking.paymentProvider,
        ),
        nettoEur: tableTotals.nettoEur,
        netto: tableTotals.netto,
        vat: tableTotals.vat,
        vatEur: tableTotals.vatEur,
        // The VAT of the amount itself; `vatEur` is the table's, before a
        // coupon's discount.
        finalVatEur: rowFinalVatEur,
        brutto: tableTotals.brutto,
        bruttoEur: tableTotals.bruttoEur,
        refundPercentage: refundCalculation?.appliedRefundPercentage,
        hoursBeforeStart: timeBeforeStart.hoursBeforeStart,
        daysBeforeStart: timeBeforeStart.daysBeforeStart,
        coupon,
        items: PdfService._buildItems(booking, allBookables, bookingOptions),
        summaryItems: PdfService._buildSummaryItems(booking, allBookables),
      };
    });

    return {
      bookingRows,
      totals: PdfService._buildTotals(bruttoEur, vatEur, options),
      finalVatEur: finalVatCents / 100,
    };
  }

  static _buildCancellationCalculationData(calculation) {
    let calculationMode = "Automatisch durch das System";
    if (
      calculation.origin === "user" ||
      (calculation.origin === "admin" && !calculation.adminOverride)
    ) {
      calculationMode = "Automatisch nach Mandantenregel";
    } else if (calculation.origin === "admin") {
      calculationMode = "Manuell durch Administration";
    }

    const timeBeforeStart =
      CancellationRefundService.describeTimeBeforeStart(calculation);
    const appliedTier =
      CancellationRefundService.describeAppliedTier(calculation);

    return {
      hoursBeforeStart: timeBeforeStart.hoursBeforeStart,
      daysBeforeStart: timeBeforeStart.daysBeforeStart,
      daysBeforeStartLabel:
        timeBeforeStart.daysBeforeStart === null
          ? "nicht verfügbar"
          : String(timeBeforeStart.daysBeforeStart),
      timeBeforeStartLabel: timeBeforeStart.label ?? "nicht verfügbar",
      timeBeforeStartText: timeBeforeStart.detailedLabel,
      appliedTierLabel: appliedTier.label,
      suggestedRefundPercentage: calculation.suggestedRefundPercentage,
      refundPercentage: calculation.appliedRefundPercentage,
      appliedTierHours: appliedTier.appliedTierHours,
      appliedTierDays: appliedTier.appliedTierDays,
      calculationMode,
      adminOverride: calculation.adminOverride,
      isFullRefund: calculation.appliedRefundPercentage === 100,
      hasNoRefund: calculation.appliedRefundPercentage === 0,
      hasCancellationFee: calculation.cancellationFeeEur > 0,
    };
  }

  /**
   * Build the customer bank details HTML block for the cancellation receipt
   * template. Returns null when no usable details are provided so the section
   * can be omitted in the rendered PDF.
   *
   * The block is rendered here (and not in the template) to guarantee a
   * consistent look across the default template and tenant-specific overrides.
   *
   * @param {Object|null|undefined} bankDetails - Customer-provided bank details
   * @returns {string|null} HTML block or null when no details are available
   */
  static _buildCustomerBankDetails(bankDetails) {
    if (!bankDetails || typeof bankDetails !== "object") {
      return null;
    }

    const accountHolder = (bankDetails.accountHolder || "").toString().trim();
    const bank = (bankDetails.bankName || bankDetails.bank || "")
      .toString()
      .trim();
    const iban = (bankDetails.iban || "").toString().trim();
    const bic = (bankDetails.bic || "").toString().trim();

    if (!accountHolder && !bank && !iban && !bic) {
      return null;
    }

    const escape = (value) =>
      Handlebars.Utils.escapeExpression(value).replace(/\n/g, "<br />");

    const rows = [
      accountHolder ? `Kontoinhaber: ${escape(accountHolder)}` : null,
      bank ? escape(bank) : null,
      iban ? `IBAN: ${escape(iban)}` : null,
      bic ? `BIC: ${escape(bic)}` : null,
    ].filter(Boolean);

    return `
      <div class="information customer-bank-details">
        <strong>Bankverbindung für die Rückerstattung:</strong><br />
        ${rows.join("<br />\n        ")}
      </div>
    `;
  }

  static _loadTemplate(customTemplate, defaultTemplateName) {
    if (customTemplate) {
      return Handlebars.compile(customTemplate);
    }

    if (!DEFAULT_TEMPLATE_CACHE.has(defaultTemplateName)) {
      const templatePath = path.join(
        __dirname,
        "templates",
        defaultTemplateName,
      );
      const templateContent = fs.readFileSync(templatePath, "utf-8");
      DEFAULT_TEMPLATE_CACHE.set(
        defaultTemplateName,
        Handlebars.compile(templateContent),
      );
    }

    return DEFAULT_TEMPLATE_CACHE.get(defaultTemplateName);
  }
}

module.exports = PdfService;

const Handlebars = require("./pdf-handlebars");
const formatters = require("./pdf-formatters");
const { DEFAULT_PDF_BOOKING_LAYOUT } = require("./pdf-booking-layout");
const {
  buildCancellationSettlement,
  buildWithdrawalSettlement,
} = require("./cancellation-settlement");
const {
  resolveBookingTableMeta,
  buildCompactMetaHtml,
  HIDDEN_PDF_BOOKING_TABLE_META,
} = require("./pdf-booking-table-meta");

/**
 * Sample data for PDF template previews. Intentionally contains enough line
 * items to span multiple pages, so template authors can verify page breaks,
 * repeating table headers and page footers in the editor.
 */

const SAMPLE_ITEM_COUNT = 60;

function renderPartial(name, data) {
  return Handlebars.renderPartial(name, data);
}

function buildTotals(bruttoEur, vatEur, { negative = false } = {}) {
  const format = negative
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

function buildSampleItems({ negative = false } = {}) {
  const format = negative
    ? formatters.formatNegativeCurrency
    : formatters.formatCurrency;

  const titles = [
    "Sitzungsraum Rathaus",
    "Beamer inkl. Leinwand",
    "Bestuhlung (Reihe)",
    "Sporthalle Feld 1",
    "Werkraum Volkshochschule",
    "Marktstand Wochenmarkt",
  ];

  return Array.from({ length: SAMPLE_ITEM_COUNT }, (_, i) => {
    const unitPriceEur = 12.5 + (i % 5) * 7.25;
    const amount = (i % 3) + 1;
    const totalPriceEur = unitPriceEur * amount;
    return {
      title: `${titles[i % titles.length]} – Position ${i + 1}`,
      amount,
      unitPriceEur,
      totalPriceEur,
      unitPrice: format(unitPriceEur),
      totalPrice: format(totalPriceEur),
    };
  });
}

function buildSampleSummaryItems(items) {
  return items.map((item) => ({
    label: item.title,
    amount: item.amount,
  }));
}

function sumItems(items) {
  return items.reduce((sum, item) => sum + item.totalPriceEur, 0);
}

const SAMPLE_ADDRESS =
  "Musterfirma GmbH<br/>\nMax Mustermann<br/>\nMusterstraße 12<br/>\n12345 Musterstadt";

const SAMPLE_BOOKING = {
  id: "BK-2026-0042",
  period: "01.08.2026, 09:00 – 01.08.2026, 17:00",
  paymentDate: "15.07.2026, 10:24",
  paymentMethod: "Überweisung",
  hasPayment: true,
};

function renderItemsTable(tableData, tableMeta) {
  return renderPartial("pdfBookingItemsTable", {
    ...tableData,
    tableMeta,
    compactMetaHtml: buildCompactMetaHtml(tableData.booking, tableMeta),
  });
}

function buildBaseSampleData(
  layout,
  tableMeta,
  {
    negative = false,
    tableClass,
    includePayment = false,
    bookingOverrides = {},
  } = {},
) {
  const items = buildSampleItems({ negative });
  const bruttoEur = sumItems(items);
  // Gross prices: the VAT included is 19/119 of the gross amount, in cents.
  const vatEur = Math.round(((bruttoEur * 19) / 119) * 100) / 100;
  const totals = buildTotals(bruttoEur, vatEur, { negative });
  const coupon = null;
  const booking = {
    id: SAMPLE_BOOKING.id,
    period: SAMPLE_BOOKING.period,
    summaryItems: buildSampleSummaryItems(items),
    ...(includePayment
      ? {
          paymentDate: SAMPLE_BOOKING.paymentDate,
          paymentMethod: SAMPLE_BOOKING.paymentMethod,
          hasPayment: true,
        }
      : { hasPayment: false }),
    ...bookingOverrides,
  };

  const resolvedTableMeta =
    tableMeta && tableMeta.aggregatedReceiptColumnCount != null
      ? tableMeta
      : resolveBookingTableMeta(null, tableMeta);
  const tableData = { layout, tableClass, items, coupon, totals, booking };
  const renderedTable = renderItemsTable(tableData, resolvedTableMeta);

  return {
    tableData,
    items,
    totals,
    coupon,
    booking,
    renderedTable,
    bruttoEur,
    tableMeta: resolvedTableMeta,
  };
}

/**
 * Two bookings of a series, the first with a fixed coupon, for templates
 * that render `{{> pdfAggregatedReceiptTable bookings=bookings …}}`.
 */
function buildSampleBookingRows(items) {
  const rows = [
    {
      ...SAMPLE_BOOKING,
      items: items.slice(0, 2),
      coupon: {
        description: "Rabatt (Sommeraktion)",
        type: "fixed",
        discount: 10,
        discountLabel: formatters.formatNegativeCurrency(10),
      },
    },
    {
      ...SAMPLE_BOOKING,
      id: "BK-2026-0043",
      period: "08.08.2026, 09:00 – 08.08.2026, 17:00",
      items: items.slice(2, 4),
      coupon: null,
    },
  ];
  return rows.map((row) => {
    const nettoEur = sumItems(row.items) / 1.19;
    return {
      ...row,
      nettoEur,
      netto: formatters.formatCurrency(nettoEur),
      summaryItems: buildSampleSummaryItems(row.items),
    };
  });
}

function buildReceiptSampleData(
  layout = DEFAULT_PDF_BOOKING_LAYOUT,
  tableMeta = null,
) {
  const {
    items,
    totals,
    coupon,
    booking,
    renderedTable,
    tableData,
    tableMeta: resolvedTableMeta,
  } = buildBaseSampleData(layout, tableMeta, {
    tableClass: "booking-detail",
    includePayment: true,
    bookingOverrides: { ...SAMPLE_BOOKING },
  });
  const today = formatters.formatDate(new Date());

  return {
    isAggregated: false,
    receiptNumber: "BLG-1042-1",
    layout,
    tableMeta: resolvedTableMeta,
    bookingDate: today,
    issueDate: today,
    bookingCount: 1,
    groupBookingId: null,
    receiptAddress: SAMPLE_ADDRESS,
    bookingEntries: renderedTable,
    bookingItemsTable: renderItemsTable(
      tableData,
      resolveBookingTableMeta(null, HIDDEN_PDF_BOOKING_TABLE_META),
    ),
    booking,
    bookings: buildSampleBookingRows(items),
    items,
    coupon,
    totals,
  };
}

function buildInvoiceSampleData(
  layout = DEFAULT_PDF_BOOKING_LAYOUT,
  tableMeta = null,
) {
  const { items, totals, coupon, booking, renderedTable, bruttoEur } =
    buildBaseSampleData(layout, tableMeta, {
      tableClass: "booked-items",
    });

  return {
    title: "Ihre Rechnung",
    invoiceNumber: "RE-1042-1",
    bookingDate: formatters.formatDate(new Date()),
    invoiceDate: formatters.formatDate(new Date()),
    daysUntilPaymentDue: 14,
    purposeOfPayment: "RE-1042-1 Musterstadt",
    bank: "Musterbank",
    iban: "DE02 1203 0000 0000 2020 51",
    bic: "BYLADEM1001",
    invoiceAddress: SAMPLE_ADDRESS,
    mainContent: renderedTable,
    location: "Musterstadt",
    totalAmount: formatters.formatAmount(bruttoEur),
    bookingId: SAMPLE_BOOKING.id,
    bookingPeriod: booking.period,
    booking,
    items,
    coupon,
    totals,
  };
}

/**
 * The coupon of the sample booking: 10,00 € off its gross amount, so the
 * settlement table shows its row under the positions.
 */
const SAMPLE_COUPON = Object.freeze({
  description: "Rabatt (Sommeraktion)",
  type: "fixed",
  discount: 10,
});

/**
 * The single booking of the cancellation sample: paid, cancelled two days
 * before its start (01.08.2026, 09:00) under the tier of 48 hours, which
 * refunds half.
 */
const SAMPLE_CANCELLED_AT = Date.parse("2026-07-30T09:00:00+02:00");
const SAMPLE_REFUND_PERCENTAGE = 50;

const sumCents = (values) =>
  values.reduce((total, value) => total + Math.round(value * 100), 0);

/**
 * The gross amount and VAT of the sample booking's invoice: its positions
 * less the coupon, the VAT 19/119 of it, in cents.
 */
function sampleOriginalInvoice(items) {
  const bruttoCents =
    sumCents(items.map((item) => item.totalPriceEur)) -
    Math.round(SAMPLE_COUPON.discount * 100);
  const vatCents = Math.round((bruttoCents * 19) / 119);
  return { bruttoEur: bruttoCents / 100, vatEur: vatCents / 100 };
}

/**
 * The positions of the sample invoice, as the settlement table lists them:
 * gross, as the sample prices are, where a real receipt's are net
 * (`PdfService._buildOriginalPositions`).
 */
function samplePositions(items) {
  return items.map((item) => ({
    title: item.title,
    amount: item.amount,
    price: formatters.formatCurrency(Math.abs(item.unitPriceEur)),
    priceBasis: "brutto",
  }));
}

/** The coupon as the original invoice states it: subtracted. */
function sampleOriginalCoupon() {
  return {
    ...SAMPLE_COUPON,
    discountLabel: formatters.formatNegativeCurrency(SAMPLE_COUPON.discount),
  };
}

/**
 * The coupon as a negative document states it, as `_buildCoupon(…,
 * { negative: true, scale })` does: scaled by the share refunded, added back.
 */
function sampleRefundedCoupon(scale) {
  const discount = Math.round(SAMPLE_COUPON.discount * scale * 100) / 100;
  return {
    ...SAMPLE_COUPON,
    discount,
    discountLabel: `+${formatters.formatAmount(discount)} €`,
  };
}

/** The positions refunded: each scaled by the refund, formatted negative. */
function refundedItems(items, scale) {
  return items.map((item) => {
    const unitPriceEur = item.unitPriceEur * scale;
    const totalPriceEur = item.totalPriceEur * scale;
    return {
      ...item,
      unitPriceEur,
      totalPriceEur,
      unitPrice: formatters.formatNegativeCurrency(unitPriceEur),
      totalPrice: formatters.formatNegativeCurrency(totalPriceEur),
    };
  });
}

/**
 * The refund calculation of the cancellation sample, as the booking's
 * `CANCELLATION_REFUND_CALCULATED` hook keeps it.
 */
function sampleRefundCalculation(original) {
  const refundAmountEur =
    Math.round(original.bruttoEur * SAMPLE_REFUND_PERCENTAGE) / 100;
  return {
    bookingId: SAMPLE_BOOKING.id,
    cancelledAt: SAMPLE_CANCELLED_AT,
    hoursBeforeStart: 48,
    originalAmountEur: original.bruttoEur,
    suggestedRefundPercentage: SAMPLE_REFUND_PERCENTAGE,
    appliedRefundPercentage: SAMPLE_REFUND_PERCENTAGE,
    refundAmountEur,
    cancellationFeeEur:
      (Math.round(original.bruttoEur * 100) -
        Math.round(refundAmountEur * 100)) /
      100,
    appliedTierHours: 48,
    origin: "user",
    adminOverride: false,
  };
}

/**
 * The cancellation sample is the receipt of a single booking, as
 * `generateSingleCancellationReceipt` renders it: the settlement table
 * headed by the booking, in the booking layout, with the positions and the
 * coupon of the original invoice and one row of the share kept.
 */
function buildCancellationSampleData(
  layout = DEFAULT_PDF_BOOKING_LAYOUT,
  tableMeta = null,
) {
  // Required here: pdf-service requires this module at load.
  const PdfService = require("./pdf-service");
  const items = buildSampleItems();
  const booking = {
    id: SAMPLE_BOOKING.id,
    period: SAMPLE_BOOKING.period,
    summaryItems: buildSampleSummaryItems(items),
    hasPayment: false,
  };
  const original = sampleOriginalInvoice(items);
  const calculation = sampleRefundCalculation(original);
  const scale = calculation.appliedRefundPercentage / 100;
  const refundVatEur = Math.round(original.vatEur * scale * 100) / 100;
  const totals = buildTotals(calculation.refundAmountEur, refundVatEur, {
    negative: true,
  });

  const settlement = buildCancellationSettlement({
    originalBruttoEur: original.bruttoEur,
    originalVatEur: original.vatEur,
    refundBruttoEur: calculation.refundAmountEur,
    refundVatEur,
    alreadyPaid: true,
    retainedLabel: PdfService._retainedLabel([calculation]),
  });
  const settlementTable = PdfService._renderCancellationSettlementTable(null, {
    settlement,
    booking,
    positions: samplePositions(items),
    originalCoupon: sampleOriginalCoupon(),
    layout,
    tableMeta,
  });

  return {
    title: "Stornorechnung",
    cancellationNumber: "ST-1042-1",
    originalInvoiceNumber: "RE-1042-1",
    originalInvoiceDate: formatters.formatDate(new Date()),
    cancellationDate: formatters.formatDateTime(SAMPLE_CANCELLED_AT),
    cancellationReason: "Veranstaltung wurde abgesagt",
    alreadyPaid: true,
    originalAmount: formatters.formatCurrency(original.bruttoEur),
    refundAmount: formatters.formatCurrency(calculation.refundAmountEur),
    cancellationFee: formatters.formatCurrency(calculation.cancellationFeeEur),
    ...PdfService._buildCancellationCalculationData(calculation),
    customerBankDetails:
      '<div class="information customer-bank-details">' +
      "<strong>Bankverbindung für die Rückerstattung:</strong><br />" +
      "Kontoinhaber: Max Mustermann<br />Musterbank<br />" +
      "IBAN: DE02 1203 0000 0000 2020 51<br />BIC: BYLADEM1001</div>",
    invoiceAddress: SAMPLE_ADDRESS,
    mainContent: settlementTable,
    settlement,
    location: "Musterstadt",
    totalAmount: formatters.formatNegativeCurrency(calculation.refundAmountEur),
    bookingId: SAMPLE_BOOKING.id,
    booking,
    items: refundedItems(items, scale),
    coupon: sampleRefundedCoupon(scale),
    totals,
  };
}

/**
 * The withdrawal sample is the receipt of a single booking, as
 * `generateWithdrawalReceipt` renders it: the whole invoice reversed and
 * refunded, in the settlement table with the positions and the coupon of
 * the original invoice, in the booking layout.
 */
function buildWithdrawalSampleData(
  layout = DEFAULT_PDF_BOOKING_LAYOUT,
  tableMeta = null,
) {
  // Required here: pdf-service requires this module at load.
  const PdfService = require("./pdf-service");
  const { items, booking } = buildBaseSampleData(layout, tableMeta, {
    negative: true,
    tableClass: "booked-items",
  });
  const original = sampleOriginalInvoice(items);
  const totals = buildTotals(original.bruttoEur, original.vatEur, {
    negative: true,
  });
  const settlement = buildWithdrawalSettlement({
    originalBruttoEur: original.bruttoEur,
    originalVatEur: original.vatEur,
    alreadyPaid: true,
  });
  const settlementTable = PdfService._renderCancellationSettlementTable(null, {
    settlement,
    booking,
    positions: samplePositions(items),
    originalCoupon: sampleOriginalCoupon(),
    layout,
    tableMeta,
  });

  return {
    title: "Widerrufbeleg",
    withdrawalNumber: "WB-1042-1",
    hasOriginalDocument: true,
    originalInvoiceNumber: "RE-1042-1",
    originalInvoiceDate: formatters.formatDate(new Date()),
    withdrawalDate: formatters.formatDate(new Date()),
    alreadyPaid: true,
    originalAmount: formatters.formatCurrency(original.bruttoEur),
    refundAmount: formatters.formatCurrency(original.bruttoEur),
    invoiceAddress: SAMPLE_ADDRESS,
    mainContent: settlementTable,
    settlement,
    location: "Musterstadt",
    totalAmount: formatters.formatNegativeCurrency(original.bruttoEur),
    bookingId: SAMPLE_BOOKING.id,
    booking,
    items,
    coupon: sampleRefundedCoupon(1),
    totals,
  };
}

function buildSampleData(
  templateType,
  layout = DEFAULT_PDF_BOOKING_LAYOUT,
  tableMetaOverride = null,
) {
  switch (templateType) {
    case "receipt":
      return buildReceiptSampleData(layout, tableMetaOverride);
    case "invoice":
      return buildInvoiceSampleData(layout, tableMetaOverride);
    case "cancellation":
      return buildCancellationSampleData(layout, tableMetaOverride);
    case "withdrawal":
      return buildWithdrawalSampleData(layout, tableMetaOverride);
    default:
      throw new Error(`Unknown template type: ${templateType}`);
  }
}

module.exports = {
  buildSampleData,
  DEFAULT_PDF_BOOKING_LAYOUT,
};

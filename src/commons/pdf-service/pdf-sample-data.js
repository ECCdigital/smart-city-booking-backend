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

const SAMPLE_GROUP_BOOKING_ID = "G-2026-0042";

/**
 * The dates of the sample series, cancelled together: the first two days
 * before its start under the tier of 48 hours (50 % back), the others under
 * the tier of 7 days (all back), so the table keeps one row per tier.
 */
const SAMPLE_CANCELLED_AT = Date.parse("2026-08-01T09:00:00+02:00");
const SAMPLE_SERIES_DATES = [3, 10, 17].map((day, index) => ({
  id: `${SAMPLE_BOOKING.id}-${index + 1}`,
  priceEur: 119,
  vatIncludedEur: 19,
  timeBegin: Date.parse(
    `2026-08-${String(day).padStart(2, "0")}T09:00:00+02:00`,
  ),
  timeEnd: Date.parse(`2026-08-${String(day).padStart(2, "0")}T17:00:00+02:00`),
}));
const SAMPLE_REFUND_CALCULATIONS = SAMPLE_SERIES_DATES.map((date, index) => {
  const appliedRefundPercentage = index === 0 ? 50 : 100;
  const refundAmountEur = (date.priceEur * appliedRefundPercentage) / 100;
  return {
    bookingId: date.id,
    cancelledAt: SAMPLE_CANCELLED_AT,
    hoursBeforeStart: Math.round(
      (date.timeBegin - SAMPLE_CANCELLED_AT) / (60 * 60 * 1000),
    ),
    originalAmountEur: date.priceEur,
    suggestedRefundPercentage: appliedRefundPercentage,
    appliedRefundPercentage,
    refundAmountEur,
    cancellationFeeEur: date.priceEur - refundAmountEur,
    appliedTierHours: index === 0 ? 48 : 168,
    origin: "user",
    adminOverride: false,
  };
});

/**
 * The cancellation sample is a series cancelled as a whole, as the
 * aggregated cancellation receipt renders it: a table headed by the group,
 * one row of the share kept per tier, and the calculation per date. The
 * booking layout does not apply to the settlement table.
 */
function buildCancellationSampleData(tableMeta = null) {
  // Required here: pdf-service requires this module at load.
  const PdfService = require("./pdf-service");
  const sum = (values) =>
    values.reduce((total, value) => total + Math.round(value * 100), 0) / 100;

  const bookingRows = SAMPLE_SERIES_DATES.map((date, index) => {
    const calculation = SAMPLE_REFUND_CALCULATIONS[index];
    const scale = calculation.appliedRefundPercentage / 100;
    const totals = buildTotals(
      calculation.refundAmountEur,
      date.vatIncludedEur * scale,
      { negative: true },
    );
    return {
      id: date.id,
      period: `${formatters.formatDateTime(date.timeBegin)} – ${formatters.formatDateTime(date.timeEnd)}`,
      refundPercentage: calculation.appliedRefundPercentage,
      ...totals,
    };
  });
  const totals = buildTotals(
    sum(bookingRows.map((row) => row.bruttoEur)),
    sum(bookingRows.map((row) => row.vatEur)),
    { negative: true },
  );
  const originalBruttoEur = sum(SAMPLE_SERIES_DATES.map((d) => d.priceEur));
  const cancellationFeeEur = sum(
    SAMPLE_REFUND_CALCULATIONS.map((c) => c.cancellationFeeEur),
  );

  const settlement = buildCancellationSettlement({
    originalBruttoEur,
    originalVatEur: sum(SAMPLE_SERIES_DATES.map((d) => d.vatIncludedEur)),
    refundBruttoEur: totals.bruttoEur,
    refundVatEur: totals.vatEur,
    alreadyPaid: true,
    retainedParts: PdfService._retainedParts(
      SAMPLE_SERIES_DATES,
      bookingRows,
      SAMPLE_REFUND_CALCULATIONS,
    ),
  });
  const settlementTable = PdfService._renderCancellationSettlementTable(null, {
    settlement,
    group: PdfService._buildGroupContext(
      SAMPLE_GROUP_BOOKING_ID,
      SAMPLE_SERIES_DATES,
    ),
    tableMeta,
  });

  return {
    title: "Sammel-Stornorechnung",
    cancellationNumber: "ST-1042-1",
    originalInvoiceNumber: "RE-1042-1",
    originalInvoiceDate: formatters.formatDate(new Date()),
    cancellationDate: formatters.formatDateTime(SAMPLE_CANCELLED_AT),
    cancellationReason: "Veranstaltung wurde abgesagt",
    alreadyPaid: true,
    originalAmount: formatters.formatCurrency(originalBruttoEur),
    refundAmount: formatters.formatCurrency(totals.bruttoEur),
    cancellationFee: formatters.formatCurrency(cancellationFeeEur),
    refundCalculations: SAMPLE_REFUND_CALCULATIONS.map((calculation) => ({
      bookingId: calculation.bookingId,
      ...PdfService._buildCancellationCalculationData(calculation),
      refundAmount: formatters.formatCurrency(calculation.refundAmountEur),
      cancellationFee: formatters.formatCurrency(
        calculation.cancellationFeeEur,
      ),
    })),
    isFullRefund: false,
    hasNoRefund: false,
    hasCancellationFee: cancellationFeeEur > 0,
    customerBankDetails:
      '<div class="information customer-bank-details">' +
      "<strong>Bankverbindung für die Rückerstattung:</strong><br />" +
      "Kontoinhaber: Max Mustermann<br />Musterbank<br />" +
      "IBAN: DE02 1203 0000 0000 2020 51<br />BIC: BYLADEM1001</div>",
    invoiceAddress: SAMPLE_ADDRESS,
    mainContent: settlementTable,
    settlement,
    location: "Musterstadt",
    totalAmount: formatters.formatNegativeCurrency(totals.bruttoEur),
    bookingId: SAMPLE_GROUP_BOOKING_ID,
    bookings: bookingRows,
    totals,
  };
}

function buildWithdrawalSampleData(
  layout = DEFAULT_PDF_BOOKING_LAYOUT,
  tableMeta = null,
) {
  const { items, totals, coupon, booking, bruttoEur } = buildBaseSampleData(
    layout,
    tableMeta,
    { negative: true, tableClass: "booked-items" },
  );
  const settlement = buildWithdrawalSettlement({
    originalBruttoEur: bruttoEur,
    originalVatEur: totals.vatEur,
    alreadyPaid: true,
  });
  const settlementTable = renderPartial("pdfCancellationSettlementTable", {
    settlement,
    booking,
    tableMeta:
      tableMeta && tableMeta.aggregatedReceiptColumnCount != null
        ? tableMeta
        : resolveBookingTableMeta(null, tableMeta),
  });

  return {
    title: "Widerrufbeleg",
    withdrawalNumber: "WB-1042-1",
    hasOriginalDocument: true,
    originalInvoiceNumber: "RE-1042-1",
    originalInvoiceDate: formatters.formatDate(new Date()),
    withdrawalDate: formatters.formatDate(new Date()),
    alreadyPaid: true,
    originalAmount: formatters.formatCurrency(bruttoEur),
    refundAmount: formatters.formatCurrency(bruttoEur),
    invoiceAddress: SAMPLE_ADDRESS,
    mainContent: settlementTable,
    settlement,
    location: "Musterstadt",
    totalAmount: formatters.formatNegativeCurrency(bruttoEur),
    bookingId: SAMPLE_BOOKING.id,
    booking,
    items,
    coupon,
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
      return buildCancellationSampleData(tableMetaOverride);
    case "withdrawal":
      return buildWithdrawalSampleData(layout, tableMetaOverride);
    default:
      throw new Error(`Unknown template type: ${templateType}`);
  }
}

module.exports = {
  buildSampleData,
  DEFAULT_PDF_BOOKING_LAYOUT,
  SAMPLE_REFUND_CALCULATIONS,
};

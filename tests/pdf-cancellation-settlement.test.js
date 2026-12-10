const assert = require("assert");
const {
  buildCancellationSettlement,
  retainedLabelOf,
} = require("../src/commons/pdf-service/cancellation-settlement");

/** The rows as "label: netto | vat | brutto", whitespace normalised. */
function lines(settlement) {
  return [...settlement.rows, settlement.remaining].map((row) =>
    `${row.label}: ${row.netto} | ${row.vat} | ${row.brutto}`.replace(
      /\s/g,
      " ",
    ),
  );
}

const SIXTY_KEPT = {
  originalBruttoEur: 119,
  originalVatEur: 19,
  refundBruttoEur: 47.6,
  refundVatEur: 7.6,
  retainedLabel: "Einbehalt nach Erstattungsstufe (60 %)",
};
const PAID = { paidBruttoEur: 119, paidVatEur: 19 };
const UNPAID = { paidBruttoEur: 0, paidVatEur: 0 };

/**
 * The settlement table of a cancellation receipt: the invoice reversed, the
 * share kept charged anew with its VAT, the payment set against it, and
 * what is left named a refund or a payment by its sign.
 */
describe("cancellation settlement", () => {
  it("settles a paid booking as a refund, every column with the same sign", () => {
    assert.deepStrictEqual(
      lines(buildCancellationSettlement({ ...SIXTY_KEPT, ...PAID })),
      [
        "Ursprünglicher Rechnungsbetrag: 100,00 € | 19,00 € | 119,00 €",
        "Stornierung: -100,00 € | -19,00 € | -119,00 €",
        "Einbehalt nach Erstattungsstufe (60 %): 60,00 € | 11,40 € | 71,40 €",
        "Bezahlter Betrag: -100,00 € | -19,00 € | -119,00 €",
        "Verbleibende Erstattung: -40,00 € | -7,60 € | -47,60 €",
      ],
    );
  });

  it("settles an unpaid booking as a payment still due", () => {
    const settlement = buildCancellationSettlement({
      ...SIXTY_KEPT,
      ...UNPAID,
    });

    assert.deepStrictEqual(lines(settlement).slice(3), [
      "Bezahlter Betrag: 0,00 € | 0,00 € | 0,00 €",
      "Verbleibende Zahlung: 60,00 € | 11,40 € | 71,40 €",
    ]);
  });

  it("sets only what was paid against a series paid in part", () => {
    // Two members of 119 € each, 50 % kept of both, only the first paid.
    const settlement = buildCancellationSettlement({
      originalBruttoEur: 238,
      originalVatEur: 38,
      refundBruttoEur: 119,
      refundVatEur: 19,
      paidBruttoEur: 119,
      paidVatEur: 19,
      retainedLabel: "Einbehalt nach Erstattungsstufe (50 %)",
    });

    assert.deepStrictEqual(lines(settlement).slice(3), [
      "Bezahlter Betrag: -100,00 € | -19,00 € | -119,00 €",
      "Verbleibender Betrag: 0,00 € | 0,00 € | 0,00 €",
    ]);
  });

  it("names nothing left where the payment and the share kept match", () => {
    const settlement = buildCancellationSettlement({
      ...SIXTY_KEPT,
      refundBruttoEur: 0,
      refundVatEur: 0,
      ...PAID,
    });

    assert.strictEqual(settlement.remaining.label, "Verbleibender Betrag");
    assert.strictEqual(settlement.remaining.bruttoEur, 0);
  });

  it("adds up to the last row in cents", () => {
    const settlement = buildCancellationSettlement({
      originalBruttoEur: 33.33,
      originalVatEur: 5.32,
      refundBruttoEur: 11.11,
      refundVatEur: 1.77,
      paidBruttoEur: 33.33,
      paidVatEur: 5.32,
      retainedLabel: "Einbehalt",
    });
    const sum = (field) =>
      settlement.rows.reduce(
        (total, row) => total + Math.round(row[field] * 100),
        0,
      );

    for (const field of ["nettoEur", "vatEur", "bruttoEur"]) {
      assert.strictEqual(
        sum(field),
        Math.round(settlement.remaining[field] * 100),
        field,
      );
    }
  });

  describe("the label of the share kept", () => {
    it("names the tier and the share", () => {
      assert.strictEqual(
        retainedLabelOf([{ appliedRefundPercentage: 40 }], true),
        "Einbehalt nach Erstattungsstufe (60 %)",
      );
    });

    it("names no tier for an override", () => {
      assert.strictEqual(
        retainedLabelOf([{ appliedRefundPercentage: 75 }], false),
        "Einbehalt (25 %)",
      );
    });

    it("names no share where the members of a series keep different ones", () => {
      assert.strictEqual(
        retainedLabelOf(
          [{ appliedRefundPercentage: 100 }, { appliedRefundPercentage: 50 }],
          true,
        ),
        "Einbehalt nach Erstattungsstufe",
      );
    });
  });
});

describe("cancellation receipt template variables", () => {
  const sinon = require("sinon");
  const PdfService = require("../src/commons/pdf-service/pdf-service");
  const TenantManager = require("../src/commons/data-managers/tenant-manager");
  const BookingManager = require("../src/commons/data-managers/booking-manager");
  const {
    BookableManager,
  } = require("../src/commons/data-managers/bookable-manager");

  const TEMPLATE =
    "<html><body>[{{originalAmount}}|{{#if hasNoRefund}}none{{else}}some{{/if}}]</body></html>";

  const booking = (id) => ({
    id,
    tenantId: "tenant-1",
    priceEur: 119,
    vatIncludedEur: 19,
    timeCreated: Date.parse("2026-07-01T10:00:00+02:00"),
    bookableItems: [],
  });

  const calculation = (bookingId, appliedRefundPercentage) => ({
    bookingId,
    cancelledAt: Date.parse("2026-07-20T12:00:00+02:00"),
    hoursBeforeStart: 13,
    originalAmountEur: 119,
    suggestedRefundPercentage: appliedRefundPercentage,
    appliedRefundPercentage,
    refundAmountEur: (119 * appliedRefundPercentage) / 100,
    cancellationFeeEur: 119 - (119 * appliedRefundPercentage) / 100,
    appliedTierHours: 12,
    origin: "admin",
    adminOverride: false,
  });

  /** The text between the brackets of `TEMPLATE`, whitespace normalised. */
  const rendered = (result) =>
    /\[(.*?)\]/.exec(result.buffer.toString())[1].replace(/\s/g, " ");

  beforeEach(() => {
    sinon.stub(PdfService, "convertToPdf").callsFake(async (html, name) => ({
      buffer: Buffer.from(html),
      name,
    }));
    sinon
      .stub(TenantManager, "getTenant")
      .resolves({ id: "tenant-1", cancellationTemplate: TEMPLATE });
    sinon.stub(BookableManager, "getBookables").resolves([]);
  });

  afterEach(() => sinon.restore());

  it("hands a single receipt the original gross amount and whether nothing comes back", async () => {
    sinon.stub(BookingManager, "getBooking").resolves(booking("bk-1"));

    for (const [percentage, expected] of [
      [0, "119,00 €|none"],
      [50, "119,00 €|some"],
    ]) {
      const result = await PdfService.generateSingleCancellationReceipt(
        "tenant-1",
        "bk-1",
        "ST-1",
        "RE-1",
        { refundCalculation: calculation("bk-1", percentage) },
      );
      assert.strictEqual(rendered(result), expected);
    }
  });

  it("sums a series, and has no refund only where no member gets one", async () => {
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([booking("bk-1"), booking("bk-2")]);
    const receipt = (percentages) =>
      PdfService.generateAggregatedCancellationReceipt(
        "tenant-1",
        ["bk-1", "bk-2"],
        "ST-2",
        "RE-2",
        {
          refundCalculations: percentages.map((percentage, index) =>
            calculation(`bk-${index + 1}`, percentage),
          ),
        },
      );

    assert.strictEqual(rendered(await receipt([0, 0])), "238,00 €|none");
    assert.strictEqual(rendered(await receipt([0, 50])), "238,00 €|some");
  });
});

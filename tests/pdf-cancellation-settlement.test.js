const assert = require("assert");
const {
  buildCancellationSettlement,
  retainedLabelOf,
  retainedPartsOf,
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

/**
 * The settlement table of a cancellation receipt: the invoice reversed, the
 * share kept charged anew with its VAT, the payment set against it, and
 * what is left named a refund or a payment by its sign.
 */
describe("cancellation settlement", () => {
  it("settles a paid booking as a refund, every column with the same sign", () => {
    assert.deepStrictEqual(
      lines(buildCancellationSettlement({ ...SIXTY_KEPT, alreadyPaid: true })),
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
      alreadyPaid: false,
    });

    assert.deepStrictEqual(lines(settlement).slice(3), [
      "Bezahlter Betrag: 0,00 € | 0,00 € | 0,00 €",
      "Verbleibende Zahlung: 60,00 € | 11,40 € | 71,40 €",
    ]);
  });

  it("names nothing left where the payment and the share kept match", () => {
    const settlement = buildCancellationSettlement({
      ...SIXTY_KEPT,
      refundBruttoEur: 0,
      refundVatEur: 0,
      alreadyPaid: true,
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
      alreadyPaid: true,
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

describe("the share a group cancellation keeps", () => {
  /** A date of 119,00 € with 19,00 € VAT, refunded by `refundPercentage`. */
  const date = (refundPercentage, byTier = true) => ({
    appliedRefundPercentage: refundPercentage,
    byTier,
    originalBruttoEur: 119,
    originalVatEur: 19,
    refundBruttoEur: (119 * refundPercentage) / 100,
    refundVatEur: (19 * refundPercentage) / 100,
  });
  const settle = (dates, alreadyPaid = true) =>
    buildCancellationSettlement({
      originalBruttoEur: 119 * dates.length,
      originalVatEur: 19 * dates.length,
      refundBruttoEur: dates.reduce((sum, d) => sum + d.refundBruttoEur, 0),
      refundVatEur: dates.reduce((sum, d) => sum + d.refundVatEur, 0),
      alreadyPaid,
      retainedParts: retainedPartsOf(dates),
    });

  it("keeps one row per tier, the highest share first", () => {
    assert.deepStrictEqual(
      lines(settle([date(50), date(100), date(50)])).slice(2, 4),
      [
        "Einbehalt nach Erstattungsstufe (50 %, 2 Termine): 100,00 € | 19,00 € | 119,00 €",
        "Einbehalt nach Erstattungsstufe (0 %, 1 Termin): 0,00 € | 0,00 € | 0,00 €",
      ],
    );
  });

  it("keeps one row as today where all dates have the same tier", () => {
    assert.deepStrictEqual(
      retainedPartsOf([date(50), date(50), date(50)]).map((part) => part.label),
      ["Einbehalt nach Erstattungsstufe (50 %)"],
    );
  });

  it("keeps an admin's share in a row of its own, after the tiers", () => {
    assert.deepStrictEqual(
      retainedPartsOf([date(75, false), date(50), date(100), date(50)]).map(
        (part) => part.label,
      ),
      [
        "Einbehalt nach Erstattungsstufe (50 %, 2 Termine)",
        "Einbehalt nach Erstattungsstufe (0 %, 1 Termin)",
        "Einbehalt (25 %, 1 Termin)",
      ],
    );
  });

  it("adds the rows up to the share the group keeps, in cents", () => {
    const dates = [
      { ...date(0), refundBruttoEur: 33.33, refundVatEur: 5.32 },
      { ...date(0), refundBruttoEur: 33.34, refundVatEur: 5.33 },
      date(100),
    ];
    const kept = (originalEur, field) =>
      Math.round(originalEur * 3 * 100) -
      dates.reduce((sum, d) => sum + Math.round(d[field] * 100), 0);
    const parts = retainedPartsOf(dates);

    assert.strictEqual(
      parts.reduce((sum, part) => sum + part.bruttoCents, 0),
      kept(119, "refundBruttoEur"),
    );
    assert.strictEqual(
      parts.reduce((sum, part) => sum + part.vatCents, 0),
      kept(19, "refundVatEur"),
    );
  });

  it("settles paid and unpaid groups as today", () => {
    const dates = [date(50), date(100), date(50)];
    assert.deepStrictEqual(lines(settle(dates, true)).slice(4), [
      "Bezahlter Betrag: -300,00 € | -57,00 € | -357,00 €",
      "Verbleibende Erstattung: -200,00 € | -38,00 € | -238,00 €",
    ]);
    assert.deepStrictEqual(lines(settle(dates, false)).slice(4), [
      "Bezahlter Betrag: 0,00 € | 0,00 € | 0,00 €",
      "Verbleibende Zahlung: 100,00 € | 19,00 € | 119,00 €",
    ]);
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

  /**
   * The settlement table of a single booking's receipt follows the tenant's
   * booking layout and lists the original invoice's positions, net, and its
   * coupon under its row in the compact and detailed layouts.
   */
  describe("the table of a single booking's receipt", () => {
    const priced = {
      ...booking("bk-1"),
      bookableItems: [
        {
          bookableId: "room",
          amount: 2,
          userPriceEur: 45,
          regularPriceEur: 50,
        },
      ],
      _couponUsed: { type: "fixed", discount: 10, description: "Sommer" },
    };

    /** The table of a tenant template that sets `{{{mainContent}}}`. */
    const table = async (generate, pdfBookingLayout) => {
      const template = "<html><body>{{{mainContent}}}</body></html>";
      TenantManager.getTenant.resolves({
        id: "tenant-1",
        cancellationTemplate: template,
        withdrawalTemplate: template,
        pdfBookingLayout,
      });
      BookableManager.getBookables.resolves([
        { id: "room", title: "Sitzungsraum" },
      ]);
      const result = await generate();
      return result.buffer.toString().replace(/\s+/g, " ");
    };
    const cancellation = () =>
      PdfService.generateSingleCancellationReceipt(
        "tenant-1",
        "bk-1",
        "ST-4",
        "RE-4",
        { refundCalculation: calculation("bk-1", 50), alreadyPaid: true },
      );
    const withdrawal = () =>
      PdfService.generateWithdrawalReceipt("tenant-1", "bk-1", "WB-4", "RE-4", {
        alreadyPaid: true,
      });

    beforeEach(() => {
      sinon.stub(BookingManager, "getBooking").resolves(priced);
    });

    it("lists the positions, net and before the coupon, then the coupon", async () => {
      const html = await table(cancellation, "detailed");

      assert.match(html, /pdf-items--detailed/);
      assert.match(
        html,
        /Ursprünglicher Rechnungsbetrag[\s\S]*Sitzungsraum \(2x 50,00 € netto\)[\s\S]*Rabatt \(Sommer\): -10,00 €[\s\S]*Stornierung/,
      );
    });

    it("heads the compact table with the booking and lists the positions", async () => {
      const html = await table(cancellation, "compact");

      assert.match(html, /pdf-items--compact/);
      assert.match(html, /Buchung <strong>bk-1<\/strong>/);
      assert.match(html, /Sitzungsraum \(2x 50,00 € netto\)/);
      assert.match(html, /zzgl\. MwSt\./);
    });

    it("lists label and gross amount in the summary, without positions", async () => {
      const html = await table(cancellation, "summary");

      assert.match(html, /pdf-items--summary/);
      assert.doesNotMatch(html, /class="position/);
      assert.match(html, /Verbleibende Erstattung \(brutto\)/);
    });

    it("keeps the coupon row out of the reach of a template's coupon styles", async () => {
      const html = await table(cancellation, "detailed");

      // Older templates right-align `.booked-items .coupon td:last-child`.
      assert.match(html, /<tr class="position position-coupon">/);
      assert.doesNotMatch(html, /class="(?:[^"]* )?coupon(?: [^"]*)?"/);
    });

    it("lists the positions of a withdrawal receipt too", async () => {
      const html = await table(withdrawal, "detailed");

      assert.match(
        html,
        /Ursprünglicher Rechnungsbetrag[\s\S]*Sitzungsraum \(2x 50,00 € netto\)[\s\S]*Rabatt \(Sommer\): -10,00 €[\s\S]*Widerruf/,
      );
    });
  });

  describe("the table of a group's receipt", () => {
    const dated = (id, day) => ({
      ...booking(id),
      timeBegin: Date.parse(`2026-08-0${day}T09:00:00+02:00`),
      timeEnd: Date.parse(`2026-08-0${day}T17:00:00+02:00`),
    });

    beforeEach(() => {
      sinon
        .stub(BookingManager, "getBookings")
        .resolves([dated("bk-1", 3), dated("bk-2", 1), dated("bk-3", 5)]);
    });

    /** The table of a tenant template that sets `{{{mainContent}}}`. */
    const table = async (calculations, pdfBookingTableMeta) => {
      TenantManager.getTenant.resolves({
        id: "tenant-1",
        cancellationTemplate: "<html><body>{{{mainContent}}}</body></html>",
        pdfBookingTableMeta,
      });
      const result = await PdfService.generateAggregatedCancellationReceipt(
        "tenant-1",
        ["bk-1", "bk-2", "bk-3"],
        "ST-3",
        "RE-3",
        { groupBookingId: "grp-1", refundCalculations: calculations },
      );
      return result.buffer.toString().replace(/\s+/g, " ");
    };

    it("keeps one row per tier and one per share an admin set", async () => {
      const html = await table([
        calculation("bk-1", 50),
        calculation("bk-2", 100),
        { ...calculation("bk-3", 80), adminOverride: true },
      ]);

      const labels = [...html.matchAll(/<td class="bi-title">(.*?)<\/td>/g)]
        .map((match) => match[1])
        .filter((label) => label.startsWith("Einbehalt"));
      assert.deepStrictEqual(labels, [
        "Einbehalt nach Erstattungsstufe (50 %, 1 Termin)",
        "Einbehalt nach Erstattungsstufe (0 %, 1 Termin)",
        "Einbehalt (20 %, 1 Termin)",
      ]);
    });

    it("heads the table with the group's number and span", async () => {
      const calculations = ["bk-1", "bk-2", "bk-3"].map((id) =>
        calculation(id, 50),
      );

      const both = await table(calculations);
      assert.match(both, /Gruppennummer: grp-1/);
      assert.match(
        both,
        /Buchungszeitraum: 01\.08\.2026,? 09:00( Uhr)? – 05\.08\.2026,? 17:00/,
      );

      const noId = await table(calculations, { showBookingId: false });
      assert.doesNotMatch(noId, /Gruppennummer/);
      assert.match(noId, /Buchungszeitraum/);
    });

    it("follows the tenant's layout, the compact one headed by the group", async () => {
      TenantManager.getTenant.resolves({
        id: "tenant-1",
        cancellationTemplate: "<html><body>{{{mainContent}}}</body></html>",
        pdfBookingLayout: "compact",
      });
      const result = await PdfService.generateAggregatedCancellationReceipt(
        "tenant-1",
        ["bk-1", "bk-2", "bk-3"],
        "ST-3",
        "RE-3",
        {
          groupBookingId: "grp-1",
          refundCalculations: [calculation("bk-1", 50)],
        },
      );
      const html = result.buffer.toString().replace(/\s+/g, " ");

      assert.match(html, /pdf-items--compact/);
      assert.match(html, /Gruppe <strong>grp-1<\/strong>/);
      assert.doesNotMatch(html, /class="position/);
    });

    it("has no head where neither number nor span is shown", async () => {
      const html = await table([calculation("bk-1", 50)], {
        showBookingId: false,
        showBookingPeriod: false,
      });
      assert.doesNotMatch(html, /pdf-booking-meta/);
    });
  });
});

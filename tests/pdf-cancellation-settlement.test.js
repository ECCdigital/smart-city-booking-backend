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
  retainedLabel: "Einbehalt nach Erstattungsstufe",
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
        "Einbehalt nach Erstattungsstufe: 60,00 € | 11,40 € | 71,40 €",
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
      retainedLabel: "Einbehalt nach Erstattungsstufe",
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
    it("names the tier, without a percentage", () => {
      assert.strictEqual(
        retainedLabelOf(true),
        "Einbehalt nach Erstattungsstufe",
      );
    });

    it("names no tier for an override", () => {
      assert.strictEqual(retainedLabelOf(false), "Einbehalt");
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
      paidBruttoEur: alreadyPaid ? 119 * dates.length : 0,
      paidVatEur: alreadyPaid ? 19 * dates.length : 0,
      retainedParts: retainedPartsOf(dates),
    });

  it("keeps one row per tier, the highest share first", () => {
    assert.deepStrictEqual(
      lines(settle([date(50), date(100), date(50)])).slice(2, 4),
      [
        "Einbehalt nach Erstattungsstufe (2 Termine): 100,00 € | 19,00 € | 119,00 €",
        "Einbehalt nach Erstattungsstufe (1 Termin): 0,00 € | 0,00 € | 0,00 €",
      ],
    );
  });

  it("keeps one row where every date is refunded in full", () => {
    assert.deepStrictEqual(
      retainedPartsOf([date(100), date(100)]).map((part) => part.label),
      ["Einbehalt nach Erstattungsstufe"],
    );
  });

  it("keeps one row as today where all dates have the same tier", () => {
    assert.deepStrictEqual(
      retainedPartsOf([date(50), date(50), date(50)]).map((part) => part.label),
      ["Einbehalt nach Erstattungsstufe"],
    );
  });

  it("keeps an admin's share in a row of its own, after the tiers", () => {
    assert.deepStrictEqual(
      retainedPartsOf([date(75, false), date(50), date(100), date(50)]).map(
        (part) => part.label,
      ),
      [
        "Einbehalt nach Erstattungsstufe (2 Termine)",
        "Einbehalt nach Erstattungsstufe (1 Termin)",
        "Einbehalt (1 Termin)",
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

    it("lists a position priced regardless of its amount without one", async () => {
      BookingManager.getBooking.resolves({
        ...priced,
        bookableItems: [{ ...priced.bookableItems[0], ignoreAmount: true }],
      });
      const html = await table(cancellation, "detailed");

      assert.match(html, /Sitzungsraum \(50,00 € netto\)/);
      assert.doesNotMatch(html, /2x 50,00 €/);
    });

    it("names the share kept by its tier without a percentage of its own", async () => {
      // The note above says "Die Erstattung beträgt 0 %": no "100 %" beside it.
      const html = await table(
        () =>
          PdfService.generateSingleCancellationReceipt(
            "tenant-1",
            "bk-1",
            "ST-4",
            "RE-4",
            { refundCalculation: calculation("bk-1", 0), alreadyPaid: true },
          ),
        "detailed",
      );

      const labels = [...html.matchAll(/<td class="bi-title">(.*?)<\/td>/g)]
        .map((match) => match[1])
        .filter((label) => label.startsWith("Einbehalt"));
      assert.deepStrictEqual(labels, ["Einbehalt nach Erstattungsstufe"]);
    });

    it("keeps the amounts of a share kept, only the wording is new", async () => {
      BookingManager.getBooking.resolves(booking("bk-1"));
      const html = await table(
        () =>
          PdfService.generateSingleCancellationReceipt(
            "tenant-1",
            "bk-1",
            "ST-4",
            "RE-4",
            { refundCalculation: calculation("bk-1", 60), alreadyPaid: true },
          ),
        "detailed",
      );

      // 40 % of 119,00 € with 19,00 € VAT kept, 60 % refunded.
      assert.match(
        html,
        /<td class="bi-title">Einbehalt nach Erstattungsstufe<\/td> <td[^>]*>40,00 €<\/td> <td[^>]*>7,60 €<\/td> <td[^>]*>47,60 €/,
      );
      assert.match(
        html,
        /Verbleibende Erstattung<\/td> <td[^>]*>-60,00 €<\/td> <td[^>]*>-11,40 €<\/td> <td[^>]*>-71,40 €/,
      );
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
        "Einbehalt nach Erstattungsstufe (1 Termin)",
        "Einbehalt nach Erstattungsstufe (1 Termin)",
        "Einbehalt (1 Termin)",
      ]);
    });

    it("names each tier's row by its dates, without a percentage of its own", async () => {
      const html = await table([
        calculation("bk-1", 50),
        calculation("bk-2", 100),
        calculation("bk-3", 0),
      ]);

      const rows = [
        ...html.matchAll(
          /<td class="bi-title">(Einbehalt[^<]*)<\/td>(?: <td[^>]*>[^<]*<\/td>){2} <td[^>]*>([^<]*)<\/td>/g,
        ),
      ].map((match) => `${match[1]}: ${match[2]}`);
      assert.deepStrictEqual(rows, [
        "Einbehalt nach Erstattungsstufe (1 Termin): 119,00 €",
        "Einbehalt nach Erstattungsstufe (1 Termin): 59,50 €",
        "Einbehalt nach Erstattungsstufe (1 Termin): 0,00 €",
      ]);
    });

    it("sets the members paid against the share kept", async () => {
      TenantManager.getTenant.resolves({
        id: "tenant-1",
        cancellationTemplate: "<html><body>{{{mainContent}}}</body></html>",
        pdfBookingLayout: "detailed",
      });
      const html = (
        await PdfService.generateAggregatedCancellationReceipt(
          "tenant-1",
          ["bk-1", "bk-2", "bk-3"],
          "ST-3",
          "RE-3",
          {
            groupBookingId: "grp-1",
            alreadyPaid: true,
            refundCalculations: [
              calculation("bk-1", 50),
              calculation("bk-2", 100),
              calculation("bk-3", 50),
            ],
          },
        )
      ).buffer
        .toString()
        .replace(/\s+/g, " ");

      assert.match(
        html,
        /Bezahlter Betrag[^€]*-300,00 €[^€]*-57,00 €[^€]*-357,00 €/,
      );
      assert.match(
        html,
        /Verbleibende Erstattung[^€]*-200,00 €[^€]*-38,00 €[^€]*-238,00 €/,
      );
    });

    it("keeps the VAT of the refund for a date with a coupon, not the VAT before its discount", async () => {
      const couponed = {
        ...dated("bk-1", 3),
        priceEur: 107.1,
        vatIncludedEur: 17.1,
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
      BookingManager.getBookings.resolves([couponed, dated("bk-2", 1)]);
      TenantManager.getTenant.resolves({
        id: "tenant-1",
        cancellationTemplate: "<html><body>{{{mainContent}}}</body></html>",
        pdfBookingLayout: "detailed",
      });
      BookableManager.getBookables.resolves([
        { id: "room", title: "Sitzungsraum" },
      ]);
      const result = await PdfService.generateAggregatedCancellationReceipt(
        "tenant-1",
        ["bk-1", "bk-2"],
        "ST-5",
        "RE-5",
        {
          groupBookingId: "grp-1",
          refundCalculations: [
            {
              ...calculation("bk-1", 50),
              originalAmountEur: 107.1,
              refundAmountEur: 53.55,
              cancellationFeeEur: 53.55,
            },
            calculation("bk-2", 100),
          ],
        },
      );
      const html = result.buffer.toString().replace(/\s+/g, " ");

      // Half of 107,10 € with half of its 17,10 € VAT, in cents.
      assert.match(
        html,
        /Einbehalt nach Erstattungsstufe \(1 Termin\)<\/td> <td[^>]*>45,00 €<\/td> <td[^>]*>8,55 €<\/td> <td[^>]*>53,55 €/,
      );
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

    it("heads the aggregated withdrawal receipt with the group too", async () => {
      TenantManager.getTenant.resolves({
        id: "tenant-1",
        withdrawalTemplate: "<html><body>{{{mainContent}}}</body></html>",
      });
      const result = await PdfService.generateAggregatedWithdrawalReceipt(
        "tenant-1",
        ["bk-1", "bk-2", "bk-3"],
        "WB-3",
        "RE-3",
        {
          groupBookingId: "grp-1",
          refundCalculations: ["bk-1", "bk-2", "bk-3"].map((id) =>
            calculation(id, 100),
          ),
        },
      );
      const html = result.buffer.toString().replace(/\s+/g, " ");

      assert.match(html, /Gruppennummer: grp-1/);
      assert.match(
        html,
        /Buchungszeitraum: 01\.08\.2026,? 09:00( Uhr)? – 05\.08\.2026,? 17:00/,
      );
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

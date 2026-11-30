const assert = require("assert");
const sinon = require("sinon");
const PdfService = require("../src/commons/pdf-service/pdf-service");
const {
  buildWithdrawalSettlement,
} = require("../src/commons/pdf-service/cancellation-settlement");
const {
  buildSampleData,
} = require("../src/commons/pdf-service/pdf-sample-data");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");

/** The rows as "label: netto | vat | brutto", whitespace normalised. */
function lines(settlement) {
  return [...settlement.rows, settlement.remaining].map((row) =>
    `${row.label}: ${row.netto} | ${row.vat} | ${row.brutto}`.replace(
      /\s/g,
      " ",
    ),
  );
}

/**
 * The settlement table of a withdrawal receipt, laid out like the
 * cancellation receipt's: the original invoice, its reversal in full, the
 * payment set against it and what is left. A withdrawal costs nothing, so
 * there is no row for a share kept.
 */
describe("withdrawal settlement", () => {
  it("refunds a paid booking in full", () => {
    assert.deepStrictEqual(
      lines(
        buildWithdrawalSettlement({
          originalBruttoEur: 119,
          originalVatEur: 19,
          alreadyPaid: true,
        }),
      ),
      [
        "Ursprünglicher Rechnungsbetrag: 100,00 € | 19,00 € | 119,00 €",
        "Widerruf: -100,00 € | -19,00 € | -119,00 €",
        "Bezahlter Betrag: -100,00 € | -19,00 € | -119,00 €",
        "Verbleibende Erstattung: -100,00 € | -19,00 € | -119,00 €",
      ],
    );
  });

  it("leaves nothing of an unpaid booking", () => {
    assert.deepStrictEqual(
      lines(
        buildWithdrawalSettlement({
          originalBruttoEur: 119,
          originalVatEur: 19,
          alreadyPaid: false,
        }),
      ),
      [
        "Ursprünglicher Rechnungsbetrag: 100,00 € | 19,00 € | 119,00 €",
        "Widerruf: -100,00 € | -19,00 € | -119,00 €",
        "Bezahlter Betrag: 0,00 € | 0,00 € | 0,00 €",
        "Verbleibender Betrag: 0,00 € | 0,00 € | 0,00 €",
      ],
    );
  });

  it("adds up to the last row to the cent", () => {
    const settlement = buildWithdrawalSettlement({
      originalBruttoEur: 33.33,
      originalVatEur: 5.32,
      alreadyPaid: true,
    });
    for (const column of ["nettoEur", "vatEur", "bruttoEur"]) {
      const sum = settlement.rows.reduce(
        (total, row) => total + Math.round(row[column] * 100),
        0,
      );
      assert.strictEqual(
        sum,
        Math.round(settlement.remaining[column] * 100),
        column,
      );
    }
  });
});

describe("withdrawal receipt", () => {
  beforeEach(() => {
    sinon
      .stub(PdfService, "convertToPdf")
      .callsFake(async (html, name) => ({ buffer: Buffer.from(html), name }));
    sinon
      .stub(BookableManager, "getBookables")
      .resolves([{ id: "bookable-1", title: "Sitzungsraum" }]);
  });

  afterEach(() => {
    sinon.restore();
  });

  function stubBooking() {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      location: "Musterstadt",
    });
    sinon.stub(BookingManager, "getBooking").resolves({
      id: "booking-1",
      tenantId: "tenant-1",
      priceEur: 119,
      vatIncludedEur: 19,
      timeBegin: Date.parse("2026-08-01T09:00:00+02:00"),
      timeEnd: Date.parse("2026-08-01T17:00:00+02:00"),
      timeCreated: Date.parse("2026-07-01T08:00:00+02:00"),
      name: "Max Mustermann",
      bookableItems: [
        { bookableId: "bookable-1", amount: 1, userPriceEur: 119 },
      ],
      attachments: [],
    });
  }

  it("settles in the cancellation receipt's table, the original amount first", async () => {
    stubBooking();

    const result = await PdfService.generateWithdrawalReceipt(
      "tenant-1",
      "booking-1",
      "WB-2026-0001-1",
      "2026-0007-1",
      { alreadyPaid: true },
    );

    const html = result.buffer.toString().replace(/\s+/g, " ");
    assert.ok(html.includes("cancellation-settlement"));
    assert.match(
      html,
      /Ursprünglicher Rechnungsbetrag[\s\S]*?Widerruf<[\s\S]*?Bezahlter Betrag[\s\S]*?Verbleibende Erstattung/,
    );
    assert.match(
      html,
      /Ursprünglicher Rechnungsbetrag<\/td>[^<]*<td class="num">100,00 €/,
    );
    assert.ok(!html.includes("Einbehalt"));
  });

  it("hands the original amount and the settlement to a tenant's template", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      withdrawalTemplate:
        "<html><body>{{originalAmount}}|{{settlement.remaining.label}}</body></html>",
    });
    sinon.stub(BookingManager, "getBooking").resolves({
      id: "booking-1",
      tenantId: "tenant-1",
      priceEur: 119,
      vatIncludedEur: 19,
      timeCreated: Date.parse("2026-07-01T08:00:00+02:00"),
      bookableItems: [],
      attachments: [],
    });

    const result = await PdfService.generateWithdrawalReceipt(
      "tenant-1",
      "booking-1",
      "WB-2026-0002-1",
      null,
    );

    assert.strictEqual(
      result.buffer.toString().replace(/\s/g, " "),
      "<html><body>119,00 €|Verbleibender Betrag</body></html>",
    );
  });

  it("shows the same table in the template preview's sample data", () => {
    const data = buildSampleData("withdrawal");

    assert.ok(data.mainContent.includes("cancellation-settlement"));
    assert.ok(data.mainContent.includes("Ursprünglicher Rechnungsbetrag"));
    assert.ok(data.originalAmount);
    assert.strictEqual(data.settlement.rows[1].label, "Widerruf");
  });
});

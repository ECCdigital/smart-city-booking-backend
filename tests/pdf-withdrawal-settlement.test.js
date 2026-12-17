const assert = require("assert");
const fs = require("fs");
const path = require("path");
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
const GroupBookingManager = require("../src/commons/data-managers/group-booking-manager");
const BookingModel = require("../src/commons/data-managers/models/bookingModel");
const {
  GroupBooking,
} = require("../src/commons/entities/groupBooking/groupBooking");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const WithdrawalService = require("../src/commons/services/payment/withdrawal-service");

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
    // A single booking: its invoice covers no other date.
    assert.strictEqual(data.originalInvoices.length, 1);
    const [invoice] = data.originalInvoices;
    assert.strictEqual(invoice.number, data.originalInvoiceNumber);
    assert.strictEqual(invoice.amount, data.refundAmount);
    assert.strictEqual(invoice.coversOtherDates, false);
    assert.strictEqual(invoice.remainsForOtherDates, false);
    assert.strictEqual(data.uninvoicedAmount, null);
  });

  it("gives the visual editor the sentence on the invoices the default template renders", () => {
    // The Admin UI rebuilds a template it opens visually from the block list
    // in its first line, so a sentence missing there is lost on saving.
    const [marker, ...body] = fs
      .readFileSync(
        path.join(
          __dirname,
          "../src/commons/pdf-service/templates/default-withdrawal-receipt.temp.html",
        ),
        "utf8",
      )
      .split("\n");
    const blocks = JSON.parse(
      Buffer.from(
        marker.match(/^<!--MAILBLOCKS:v=1;b64=([A-Za-z0-9+/=]+)-->$/)[1],
        "base64",
      ).toString(),
    );
    const refundBlock = blocks[0].columns[0].blocks.find((block) =>
      block.html?.includes('class="refund-note"'),
    );

    assert.ok(body.includes(refundBlock.html));
  });
});

/**
 * The withdrawal receipt in the edge cases of ticket 1559: it reads the
 * amounts the withdrawal recorded (`cancellationRefund`), not a price
 * changed since; the receipt of a series names the invoice of every date
 * and hands a template its totals as the single one does.
 */
describe("withdrawal receipt: the edge cases", () => {
  // The audit of a booking of 119 € withdrawn and refunded in full.
  const AUDIT = Object.freeze({
    cancelledAt: Date.parse("2026-07-10T10:00:00+02:00"),
    originalAmountEur: 119,
    appliedRefundPercentage: 100,
    refundAmountEur: 119,
    cancellationFeeEur: 0,
    origin: "admin",
    cancelledFrom: "confirmed",
  });

  function member(id, overrides = {}) {
    return {
      id,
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
      ...overrides,
    };
  }

  function stubTenant(withdrawalTemplate) {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      location: "Musterstadt",
      withdrawalTemplate,
    });
  }

  const text = (result) => result.buffer.toString().replace(/\s/g, " ");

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

  it("reprinted after the price changed, names the 119 € of the audit in table and refund", async () => {
    stubTenant(
      "<html><body>{{originalAmount}}|{{refundAmount}}|{{totals.brutto}}|{{totals.vat}}|{{#each items}}{{totalPrice}}{{/each}}|{{#each settlement.rows}}{{brutto}};{{/each}}</body></html>",
    );
    // The staff changed the price of the withdrawn booking to 238 €.
    sinon.stub(BookingManager, "getBooking").resolves(
      member("booking-1", {
        priceEur: 238,
        vatIncludedEur: 38,
        bookableItems: [
          { bookableId: "bookable-1", amount: 1, userPriceEur: 238 },
        ],
      }),
    );

    const result = await PdfService.generateWithdrawalReceipt(
      "tenant-1",
      "booking-1",
      "WB-2026-0003-2",
      null,
      { alreadyPaid: true, refundCalculation: AUDIT },
    );

    assert.strictEqual(
      text(result),
      "<html><body>119,00 €|119,00 €|-119,00 €|-19,00 €|-119,00 €|119,00 €;-119,00 €;-119,00 €;</body></html>",
    );
  });

  it("of a series, hands a tenant's template the totals as the single one does", async () => {
    stubTenant("<html><body>{{totals.brutto}}|{{totals.vat}}</body></html>");
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([member("booking-1"), member("booking-2")]);

    const result = await PdfService.generateAggregatedWithdrawalReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "WB-2026-0004-1",
      null,
      {
        alreadyPaid: true,
        groupBookingId: "G-1",
        refundCalculations: [
          { bookingId: "booking-1", ...AUDIT },
          { bookingId: "booking-2", ...AUDIT },
        ],
      },
    );

    assert.strictEqual(
      text(result),
      "<html><body>-238,00 €|-38,00 €</body></html>",
    );
  });

  it("of a series with a coupon, sums the net of every date as the single one shows it", async () => {
    stubTenant(
      "<html><body>{{totals.netto}}|{{totals.vat}}|{{totals.brutto}}</body></html>",
    );
    // 100 € net regular, 50 % off: 59,50 € gross, 9,50 € VAT per date.
    const couponMember = (id) =>
      member(id, {
        priceEur: 59.5,
        vatIncludedEur: 9.5,
        _couponUsed: { type: "percentage", discount: 50 },
        bookableItems: [
          {
            bookableId: "bookable-1",
            amount: 1,
            userPriceEur: 50,
            regularPriceEur: 100,
          },
        ],
      });
    const audit = { ...AUDIT, originalAmountEur: 59.5, refundAmountEur: 59.5 };
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([couponMember("booking-1"), couponMember("booking-2")]);

    const result = await PdfService.generateAggregatedWithdrawalReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "WB-2026-0006-1",
      null,
      {
        alreadyPaid: true,
        groupBookingId: "G-1",
        refundCalculations: [
          { bookingId: "booking-1", ...audit },
          { bookingId: "booking-2", ...audit },
        ],
      },
    );

    assert.strictEqual(
      text(result),
      "<html><body>-200,00 €|-38,00 €|-119,00 €</body></html>",
    );
  });

  it("of a series whose dates have invoices of their own, names every invoice", async () => {
    stubTenant("<html><body>{{originalInvoiceNumber}}</body></html>");
    const invoice = (invoiceId, revision) => ({
      type: "invoice",
      invoiceId,
      revision,
      timeCreated: Date.parse("2026-07-02T08:00:00+02:00"),
    });
    const bookings = [
      member("booking-1", { attachments: [invoice("RE-2026-0001", 1)] }),
      member("booking-2", {
        attachments: [invoice("RE-2026-0002", 1), invoice("RE-2026-0002", 2)],
      }),
    ];
    sinon.stub(BookingManager, "getBookings").resolves(bookings);
    sinon
      .stub(GroupBookingManager, "getGroupBookingByBookingId")
      .resolves({ id: "G-1", bookings });

    const rendered = await WithdrawalService.render({
      tenantId: "tenant-1",
      bookingIds: ["booking-1", "booking-2"],
      bookings,
      number: "WB-2026-0005-1",
      groupBookingId: "G-1",
      options: { alreadyPaid: true },
    });

    assert.strictEqual(
      rendered.buffer.toString(),
      "<html><body>RE-2026-0001-1, RE-2026-0002-2</body></html>",
    );
  });

  it("of a series paid by one invoice, names it once", async () => {
    stubTenant("<html><body>{{originalInvoiceNumber}}</body></html>");
    const shared = {
      type: "invoice",
      invoiceId: "RE-2026-0009",
      revision: 1,
      timeCreated: Date.parse("2026-07-02T08:00:00+02:00"),
    };
    const bookings = [
      member("booking-1", { attachments: [shared] }),
      member("booking-2", { attachments: [shared] }),
    ];
    sinon.stub(BookingManager, "getBookings").resolves(bookings);
    sinon
      .stub(GroupBookingManager, "getGroupBookingByBookingId")
      .resolves({ id: "G-1", bookings });

    const rendered = await WithdrawalService.render({
      tenantId: "tenant-1",
      bookingIds: ["booking-1", "booking-2"],
      bookings,
      number: "WB-2026-0006-1",
      groupBookingId: "G-1",
      options: { alreadyPaid: true },
    });

    assert.strictEqual(
      rendered.buffer.toString(),
      "<html><body>RE-2026-0009-1</body></html>",
    );
  });

  it("of a series read from the database, knows the aggregated invoice of the other dates", async () => {
    stubTenant();
    // As the model hands them over: every booking with values of its own,
    // `timeCreated` a Double object (ticket 1730).
    const fromDatabase = (id, status) =>
      BookingModel.hydrate(
        member(id, {
          status,
          attachments: [
            {
              type: "invoice",
              invoiceId: "RE-2026-0010",
              revision: 1,
              timeCreated: Date.parse("2026-07-02T08:00:00+02:00"),
            },
          ],
        }),
      ).toEntity();
    const withdrawn = fromDatabase("booking-1", "withdrawn");
    sinon.stub(BookingManager, "getBooking").resolves(withdrawn);
    sinon.stub(GroupBookingManager, "getGroupBookingByBookingId").resolves(
      new GroupBooking({
        id: "G-1",
        bookings: [
          fromDatabase("booking-1", "withdrawn"),
          fromDatabase("booking-2", "payment_due"),
        ],
      }),
    );

    const rendered = await WithdrawalService.render({
      tenantId: "tenant-1",
      bookingIds: ["booking-1"],
      bookings: [withdrawn],
      number: "WB-2026-0007-1",
      groupBookingId: null,
    });

    const sentence = text(rendered).replace(/<[^>]+>/g, "");
    assert.match(
      sentence,
      /RE-2026-0010-1 vom [\d.]+ verringert sich damit um 119,00 €\. Für die übrigen Termine bleibt sie bestehen\./,
    );
  });
});

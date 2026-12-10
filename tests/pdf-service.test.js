const assert = require("assert");
const sinon = require("sinon");
const fs = require("fs");
const path = require("path");
const Handlebars = require("../src/commons/pdf-service/pdf-handlebars");
const PdfService = require("../src/commons/pdf-service/pdf-service");
const formatters = require("../src/commons/pdf-service/pdf-formatters");
const {
  buildSampleData,
} = require("../src/commons/pdf-service/pdf-sample-data");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");

const TEMPLATES_DIR = path.join(
  __dirname,
  "../src/commons/pdf-service/templates",
);

function loadDefaultTemplate(name) {
  return fs.readFileSync(path.join(TEMPLATES_DIR, name), "utf-8");
}

function makeBooking(overrides = {}) {
  return {
    id: "booking-1",
    tenantId: "tenant-1",
    priceEur: 119,
    vatIncludedEur: 19,
    timeBegin: Date.parse("2026-08-01T09:00:00+02:00"),
    timeEnd: Date.parse("2026-08-01T17:00:00+02:00"),
    timePaid: Date.parse("2026-07-15T10:24:00+02:00"),
    timeCreated: Date.parse("2026-07-01T08:00:00+02:00"),
    paymentMethod: "TRANSFER",
    company: "Musterfirma GmbH",
    name: "Max Mustermann",
    street: "Musterstraße 12",
    zipCode: "12345",
    location: "Musterstadt",
    bookableItems: [
      { bookableId: "bookable-1", amount: 2, userPriceEur: 50 },
      { bookableId: "bookable-2", amount: 1, userPriceEur: 19 },
    ],
    attachments: [],
    ...overrides,
  };
}

const BOOKABLES = [
  { id: "bookable-1", title: "Sitzungsraum" },
  { id: "bookable-2", title: "Beamer" },
];

describe("pdf-formatters", () => {
  it("formats zero as currency instead of a dash", () => {
    assert.notStrictEqual(formatters.formatCurrency(0), "-");
    assert.ok(formatters.formatCurrency(0).includes("0,00"));
  });

  it("keeps the dash for missing values", () => {
    assert.strictEqual(formatters.formatCurrency(null), "-");
    assert.strictEqual(formatters.formatCurrency(undefined), "-");
    assert.strictEqual(formatters.formatAmount(null), "-");
    assert.strictEqual(formatters.formatNegativeCurrency(null), "-");
  });

  it("formats negative currency from absolute values", () => {
    assert.ok(formatters.formatNegativeCurrency(10).startsWith("-"));
    assert.ok(formatters.formatNegativeCurrency(-10).startsWith("-"));
    assert.ok(formatters.formatNegativeCurrency(0).includes("0,00"));
    assert.ok(!formatters.formatNegativeCurrency(0).startsWith("-0"));
  });

  it("returns a dash for nullish date values", () => {
    assert.strictEqual(formatters.formatDateTime(null), "-");
    assert.strictEqual(formatters.formatDateTime(undefined), "-");
    assert.strictEqual(formatters.formatDate(null), "-");
    assert.strictEqual(formatters.formatDate(undefined), "-");
  });

  it("translates payment methods", () => {
    assert.strictEqual(formatters.translatePayMethod("CASH"), "Bar");
    assert.strictEqual(formatters.translatePayMethod("NOPE"), "Unbekannt");
  });

  it("names the invoice where the administration gave no payment method", () => {
    assert.strictEqual(
      formatters.translatePayMethod("", "invoice"),
      "Rechnung",
    );
    assert.strictEqual(
      formatters.translatePayMethod(undefined, "invoice"),
      "Rechnung",
    );
  });

  it("keeps the payment method the administration gave for an invoice", () => {
    assert.strictEqual(
      formatters.translatePayMethod("TRANSFER", "invoice"),
      "Überweisung",
    );
  });

  it("keeps Unbekannt without a payment method for an online provider", () => {
    assert.strictEqual(
      formatters.translatePayMethod("", "pmPayment"),
      "Unbekannt",
    );
  });
});

describe("template helper payMethod", () => {
  const render = (source, booking) => Handlebars.compile(source)({ booking });

  it("names the invoice of a booking marked as paid without a payment method", () => {
    assert.strictEqual(
      render("{{payMethod booking.paymentMethod booking.paymentProvider}}", {
        paymentMethod: "",
        paymentProvider: "invoice",
      }),
      "Rechnung",
    );
  });

  it("keeps the payment method the administration gave", () => {
    assert.strictEqual(
      render("{{payMethod booking.paymentMethod booking.paymentProvider}}", {
        paymentMethod: "TRANSFER",
        paymentProvider: "invoice",
      }),
      "Überweisung",
    );
  });

  it("still takes the payment method alone", () => {
    assert.strictEqual(
      render("{{payMethod booking.paymentMethod}}", { paymentMethod: "CASH" }),
      "Bar",
    );
    assert.strictEqual(
      render("{{payMethod booking.paymentMethod}}", { paymentMethod: "" }),
      "Unbekannt",
    );
  });
});

describe("PdfService.validateTemplate", () => {
  it("accepts all default templates", () => {
    for (const name of [
      "default-receipt-template.temp.html",
      "default-invoice-template.temp.html",
      "default-cancellation-receipt.temp.html",
      "default-withdrawal-receipt.temp.html",
    ]) {
      const errors = PdfService.validateTemplate(loadDefaultTemplate(name));
      assert.deepStrictEqual(errors, [], `${name}: ${errors.join("; ")}`);
    }
  });

  it("rejects templates without a document structure", () => {
    const errors = PdfService.validateTemplate("<p>hello</p>");
    assert.ok(errors.length > 0);
  });

  it("rejects templates with broken handlebars syntax", () => {
    const template =
      "<!DOCTYPE html><html><head></head><body>{{#if foo}}{{/each}}</body></html>";
    const errors = PdfService.validateTemplate(template);
    assert.ok(errors.some((e) => e.includes("Handlebars")));
  });
});

describe("PdfService._prepareDocument", () => {
  it("injects pagination CSS into the document head", () => {
    const html =
      "<!DOCTYPE html><html><head></head><body><p>x</p></body></html>";
    const { documentHtml } = PdfService._prepareDocument(html);
    assert.ok(documentHtml.includes("data-pdf-print-css"));
    assert.ok(documentHtml.includes("page-break-inside: avoid"));
  });

  it("extracts page footer templates", () => {
    const html =
      "<!DOCTYPE html><html><head></head><body>" +
      '<template data-pdf-footer><span class="pageNumber"></span></template>' +
      "<p>content</p></body></html>";
    const { documentHtml, footerTemplate, headerTemplate } =
      PdfService._prepareDocument(html);
    assert.ok(footerTemplate.includes("pageNumber"));
    assert.ok(footerTemplate.includes("pdf-hf"));
    assert.ok(footerTemplate.includes("Helvetica Neue"));
    assert.ok(footerTemplate.includes("font-size: 10px"));
    assert.strictEqual(headerTemplate, null);
    assert.ok(!documentHtml.includes("data-pdf-footer"));
  });
});

describe("PdfService document generation (rendering only)", () => {
  beforeEach(() => {
    sinon
      .stub(PdfService, "convertToPdf")
      .callsFake(async (html, filename) => ({
        buffer: Buffer.from(html),
        name: filename,
      }));
  });

  afterEach(() => {
    sinon.restore();
  });

  it("renders a single receipt with items, totals and address", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: "",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateSingleReceipt(
      "tenant-1",
      "booking-1",
      "BLG-1-1",
    );

    const html = result.buffer.toString();
    assert.strictEqual(result.name, "Zahlungsbeleg-BLG-1-1.pdf");
    assert.ok(html.includes("Sitzungsraum"));
    assert.ok(html.includes("Beamer"));
    assert.ok(html.includes("Musterfirma GmbH"));
    assert.ok(html.includes("Buchungszeitraum"));
    assert.ok(html.includes("Einzelpreis"));
    assert.ok(html.includes("Gesamt (brutto)"));
    assert.ok(html.includes("100,00"));
    assert.ok(html.includes("119,00"));
  });

  it("renders a single receipt in summary layout", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: "",
      pdfBookingLayout: "summary",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateSingleReceipt(
      "tenant-1",
      "booking-1",
      "BLG-1-1",
    );

    const html = result.buffer.toString();
    assert.ok(html.includes("pdf-items--summary"));
    assert.ok(html.includes("Buchungsobjekt"));
    assert.ok(html.includes("Sitzungsraum, Menge: 2"));
    assert.ok(!html.includes("Einzelpreis"));
  });

  it("renders a single receipt in compact layout", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: "",
      pdfBookingLayout: "compact",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateSingleReceipt(
      "tenant-1",
      "booking-1",
      "BLG-1-1",
    );

    const html = result.buffer.toString();
    assert.ok(html.includes("pdf-items--compact"));
    assert.ok(html.includes("Menge × Einzelpreis"));
    assert.ok(html.includes("bezahlt am"));
  });

  describe("payment method of a booking paid by invoice", () => {
    const PAYMENT_METHOD_ROW = /Zahlungsmethode:\s*([^<]*?)\s*<br/;

    const singleReceiptMethod = async (fields) => {
      sinon.stub(TenantManager, "getTenant").resolves({
        id: "tenant-1",
        receiptTemplate: "",
      });
      sinon.stub(BookingManager, "getBooking").resolves(makeBooking(fields));
      sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

      const result = await PdfService.generateSingleReceipt(
        "tenant-1",
        "booking-1",
        "BLG-1-1",
      );
      return result.buffer.toString().match(PAYMENT_METHOD_ROW)?.[1];
    };

    it("names Rechnung on the receipt without a payment method", async () => {
      assert.strictEqual(
        await singleReceiptMethod({
          paymentMethod: "",
          paymentProvider: "invoice",
        }),
        "Rechnung",
      );
    });

    it("names the payment method the administration gave", async () => {
      assert.strictEqual(
        await singleReceiptMethod({
          paymentMethod: "TRANSFER",
          paymentProvider: "invoice",
        }),
        "Überweisung",
      );
    });

    it("keeps Unbekannt for an online provider without a payment method", async () => {
      assert.strictEqual(
        await singleReceiptMethod({
          paymentMethod: "",
          paymentProvider: "pmPayment",
        }),
        "Unbekannt",
      );
    });

    it("names Rechnung on the aggregated receipt of a series without a payment method", async () => {
      sinon.stub(TenantManager, "getTenant").resolves({
        id: "tenant-1",
        receiptTemplate: "",
      });
      const fields = { paymentMethod: "", paymentProvider: "invoice" };
      sinon
        .stub(BookingManager, "getBookings")
        .resolves([
          makeBooking(fields),
          makeBooking({ ...fields, id: "booking-2" }),
        ]);
      sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

      const result = await PdfService.generateAggregatedReceipt(
        "tenant-1",
        ["booking-1", "booking-2"],
        "BLG-1-1",
        { groupBookingId: "group-1" },
      );
      const html = result.buffer.toString();

      assert.ok(html.includes("Rechnung"));
      assert.ok(!html.includes("Unbekannt"));
    });
  });

  it("renders an aggregated invoice without _bookableUsed (regression)", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      invoiceTemplate: "",
      paymentPurposeSuffix: "Musterstadt",
      location: "Musterstadt",
    });
    sinon.stub(TenantManager, "getTenantApp").resolves({
      daysUntilPaymentDue: 14,
      bank: "Musterbank",
      iban: "DE00",
      bic: "XXX",
    });
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([makeBooking(), makeBooking({ id: "booking-2" })]);
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateAggregatedInvoice(
      "tenant-1",
      ["booking-1", "booking-2"],
      "RE-1-1",
      { groupBookingId: "group-1" },
    );

    const html = result.buffer.toString();
    assert.ok(html.includes("booking-1"));
    assert.ok(html.includes("booking-2"));
    assert.ok(html.includes("Sitzungsraum"));
    assert.ok(html.includes("238,00"));
  });

  describe("the default invoice of a tenant without payment details", () => {
    const COMPLETE_APP = {
      daysUntilPaymentDue: 14,
      bank: "Musterbank",
      iban: "DE02120300000000202051",
      bic: "BYLADEM1001",
    };

    async function renderInvoice({ tenant = {}, app = {} } = {}) {
      sinon.stub(TenantManager, "getTenant").resolves({
        id: "tenant-1",
        invoiceTemplate: "",
        paymentPurposeSuffix: "Musterstadt",
        location: "Kiel",
        ...tenant,
      });
      sinon
        .stub(TenantManager, "getTenantApp")
        .resolves({ ...COMPLETE_APP, ...app });
      sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
      sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

      const result = await PdfService.generateSingleInvoice(
        "tenant-1",
        "booking-1",
        "RE-1-1",
      );
      return result.buffer.toString();
    }

    it("leaves out the payment period without one", async () => {
      const html = await renderInvoice({ app: { daysUntilPaymentDue: null } });

      assert.ok(!html.includes("innerhalb von"));
      assert.ok(html.includes("Verwendungszweck"));
      assert.ok(html.includes("RE-1-1 Musterstadt"));
    });

    it("looks as before with payment period, bank account and location", async () => {
      const html = await renderInvoice();

      assert.ok(
        html.includes(
          "Bitte überweisen Sie den Betrag innerhalb von 14 Tagen mit dem Verwendungszweck <strong>RE-1-1 Musterstadt</strong> auf folgendes Konto:",
        ),
      );
      assert.ok(html.includes("Bankverbindung"));
      assert.ok(
        html.includes(
          "Musterbank<br>IBAN: DE02120300000000202051<br>BIC: BYLADEM1001",
        ),
      );
      assert.ok(html.includes(`Kiel, ${formatters.formatDate(new Date())}`));
    });

    it("names neither IBAN nor BIC without them, and leaves out the box without any bank detail", async () => {
      const html = await renderInvoice({
        app: { bank: "", iban: "", bic: "" },
      });

      assert.ok(!html.includes("IBAN:"));
      assert.ok(!html.includes("BIC:"));
      assert.ok(!html.includes("Bankverbindung"));
      assert.ok(!html.includes("auf folgendes Konto:"));
    });

    it("names the IBAN alone without a BIC", async () => {
      const html = await renderInvoice({ app: { bank: "", bic: "" } });

      assert.ok(html.includes("Bankverbindung"));
      assert.ok(html.includes("IBAN: DE02120300000000202051"));
      assert.ok(!html.includes("BIC:"));
    });

    it("dates the invoice without a comma when the tenant has no location", async () => {
      const html = await renderInvoice({ tenant: { location: "" } });
      const today = formatters.formatDate(new Date());

      assert.ok(html.includes(`Rechnungsnummer: RE-1-1<br>${today}</div>`));
      assert.ok(!html.includes(`, ${today}`));
    });

    it("leaves out payment period and bank account on an aggregated invoice as well", async () => {
      sinon.stub(TenantManager, "getTenant").resolves({
        id: "tenant-1",
        invoiceTemplate: "",
        paymentPurposeSuffix: "Musterstadt",
        location: "",
      });
      sinon.stub(TenantManager, "getTenantApp").resolves({
        daysUntilPaymentDue: null,
        bank: "",
        iban: "",
        bic: "",
      });
      sinon
        .stub(BookingManager, "getBookings")
        .resolves([makeBooking(), makeBooking({ id: "booking-2" })]);
      sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

      const result = await PdfService.generateAggregatedInvoice(
        "tenant-1",
        ["booking-1", "booking-2"],
        "RE-1-1",
        { groupBookingId: "group-1" },
      );

      const html = result.buffer.toString();
      assert.ok(!html.includes("innerhalb von"));
      assert.ok(!html.includes("Bankverbindung"));
      assert.ok(!html.includes(`, ${formatters.formatDate(new Date())}`));
    });
  });

  it("fills bookingDate of an aggregated invoice with the first booking's date", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      invoiceTemplate:
        "<!DOCTYPE html><html><head></head><body>BOOKED[{{bookingDate}}]</body></html>",
      paymentPurposeSuffix: "Musterstadt",
      location: "Musterstadt",
    });
    sinon.stub(TenantManager, "getTenantApp").resolves({
      daysUntilPaymentDue: 14,
      bank: "Musterbank",
      iban: "DE00",
      bic: "XXX",
    });
    // Out of order, as the database may hand them back.
    sinon.stub(BookingManager, "getBookings").resolves([
      makeBooking({
        id: "booking-2",
        timeCreated: Date.parse("2026-07-03T08:00:00+02:00"),
      }),
      makeBooking(),
    ]);
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateAggregatedInvoice(
      "tenant-1",
      ["booking-1", "booking-2"],
      "RE-1-1",
      { groupBookingId: "group-1" },
    );

    assert.ok(result.buffer.toString().includes("BOOKED[01.07.2026]"));
  });

  it("renders a cancellation receipt with negative amounts", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      cancellationTemplate: "",
      location: "Musterstadt",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateSingleCancellationReceipt(
      "tenant-1",
      "booking-1",
      "ST-1-1",
      "RE-1-1",
      { cancellationReason: "Absage", alreadyPaid: true },
    );

    const html = result.buffer.toString();
    assert.ok(html.includes("Stornorechnung"));
    assert.ok(html.includes("Absage"));
    assert.ok(html.includes("-119,00"));
  });

  it("renders a withdrawal receipt: no costs, a paid amount refunded in full", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      cancellationTemplate: "<html>tenant cancellation</html>",
      location: "Musterstadt",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateWithdrawalReceipt(
      "tenant-1",
      "booking-1",
      "WB-2026-0001-1",
      "2026-0007-1",
      { alreadyPaid: true },
    );

    const html = result.buffer.toString();
    assert.strictEqual(result.name, "Widerrufbeleg-WB-2026-0001-1.pdf");
    assert.ok(html.includes("Widerrufbeleg"));
    assert.ok(html.includes("keine Kosten"));
    assert.ok(html.includes("vollständig erstattet"));
    assert.ok(html.includes("2026-0007-1"));
    assert.ok(html.includes("-119,00"));
    assert.ok(!html.includes("tenant cancellation"));
    assert.ok(!html.includes("Stornorechnung"));
  });

  it("renders a withdrawal receipt from the tenant's withdrawal template", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      withdrawalTemplate:
        "<html><body>Eigener Widerruf {{withdrawalNumber}}</body></html>",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateWithdrawalReceipt(
      "tenant-1",
      "booking-1",
      "WR-2026-0001-1",
      null,
    );

    assert.ok(
      result.buffer.toString().includes("Eigener Widerruf WR-2026-0001-1"),
    );
  });

  it("renders a withdrawal receipt without an invoice: the invoiced amount lapses", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({ id: "tenant-1" });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateWithdrawalReceipt(
      "tenant-1",
      "booking-1",
      "WB-2026-0002-1",
      null,
    );

    const html = result.buffer.toString();
    assert.ok(html.includes("Der eingetragene Rechnungsbetrag"));
    assert.ok(!html.includes("Ursprüngliche Rechnungsnummer"));
    assert.ok(!html.includes("vollständig erstattet"));
  });

  it("renders a partial cancellation with scaled amounts and audit details", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      cancellationTemplate: "",
      location: "Musterstadt",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateSingleCancellationReceipt(
      "tenant-1",
      "booking-1",
      "ST-1-1",
      "RE-1-1",
      {
        alreadyPaid: true,
        refundCalculation: {
          cancelledAt: Date.parse("2026-07-20T12:00:00+02:00"),
          hoursBeforeStart: 290,
          originalAmountEur: 119,
          suggestedRefundPercentage: 50,
          appliedRefundPercentage: 50,
          refundAmountEur: 59.5,
          cancellationFeeEur: 59.5,
          appliedTierHours: 0,
          origin: "user",
          adminOverride: false,
        },
      },
    );

    const html = result.buffer.toString();
    assert.match(
      html,
      /Storniert\s+12 Tage\s+vor Beginn der Buchung\.\s+Es gilt die\s+Erstattungsstufe:\s+bis zum Beginn\./,
    );
    assert.match(
      html,
      /Die Erstattung beträgt\s+50 %\s+\(59,50\s?€\),\s+Automatisch nach Mandantenregel\./,
    );
    assert.ok(!html.includes("Kalendertage"));
    assert.ok(html.includes("Automatisch nach Mandantenregel"));
    assert.ok(html.includes("cancellation-settlement"));
    assert.match(html, /Einbehalt nach Erstattungsstufe \(50 %\)/);
    assert.match(html, /Verbleibende Erstattung[\s\S]*?-59,50/);
  });

  /** The text of the refund note above the settlement table, without tags. */
  function refundNote(html) {
    const match = html.match(/<div class="refund-note">([\s\S]*?)<\/div>/);
    return match
      ? match[1]
          .replace(/<[^>]+>/g, "")
          .replace(/\s+/g, " ")
          .trim()
      : null;
  }

  /** A paid booking of 119 € cancelled with the given percentage refunded. */
  function paidCalculation(percentage, bookingId) {
    const refundAmountEur = Math.round(119 * percentage) / 100;
    return {
      bookingId,
      cancelledAt: Date.parse("2026-07-20T12:00:00+02:00"),
      hoursBeforeStart: 290,
      originalAmountEur: 119,
      suggestedRefundPercentage: percentage,
      appliedRefundPercentage: percentage,
      refundAmountEur,
      cancellationFeeEur: Math.round((119 - refundAmountEur) * 100) / 100,
      appliedTierHours: 0,
      origin: "user",
      adminOverride: false,
    };
  }

  it("names the amount paid and the share refunded of a paid booking refunded in part", async () => {
    const html = await renderSingleCancellation(paidCalculation(50));

    assert.strictEqual(
      refundNote(html),
      "Von dem gezahlten Betrag in Höhe von 119,00 € werden Ihnen 59,50 € erstattet. Der einbehaltene Betrag beläuft sich auf 59,50 €.",
    );
    assert.ok(!html.includes("Der bereits gezahlte Betrag"));
  });

  it("keeps the sentence of a full refund of a paid booking", async () => {
    const html = await renderSingleCancellation(paidCalculation(100));

    assert.strictEqual(
      refundNote(html),
      "Der bereits gezahlte Betrag in Höhe von 119,00 € wird Ihnen erstattet.",
    );
  });

  it("promises no refund of a paid booking refunded with 0 %", async () => {
    const html = await renderSingleCancellation(paidCalculation(0));

    assert.strictEqual(
      refundNote(html),
      "Eine Erstattung erfolgt nicht. Der einbehaltene Betrag beläuft sich auf 119,00 €.",
    );
    assert.ok(!/wird Ihnen erstattet|werden Ihnen .* erstattet/.test(html));
  });

  it("names the sums of a series paid in full and refunded in part", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      cancellationTemplate: "",
      location: "Musterstadt",
    });
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([makeBooking(), makeBooking({ id: "booking-2" })]);
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateAggregatedCancellationReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "2026-0017-1",
      "RE-1-1",
      {
        alreadyPaid: true,
        groupBookingId: "group-1",
        refundCalculations: [
          paidCalculation(50, "booking-1"),
          paidCalculation(50, "booking-2"),
        ],
      },
    );

    assert.strictEqual(
      refundNote(result.buffer.toString()),
      "Von dem gezahlten Betrag in Höhe von 238,00 € werden Ihnen 119,00 € erstattet. Der einbehaltene Betrag beläuft sich auf 119,00 €.",
    );
  });

  it("gives the visual editor the refund note the default cancellation template renders", () => {
    // The Admin UI rebuilds a template it opens visually from the block list
    // in its first line, so a sentence missing there is lost on saving.
    const template = loadDefaultTemplate(
      "default-cancellation-receipt.temp.html",
    );
    const [marker, ...body] = template.split("\n");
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

  /** Renders the default single cancellation receipt; without a calculation the fallback one. */
  function renderSingleCancellation(refundCalculation) {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      cancellationTemplate: "",
      location: "Musterstadt",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    return PdfService.generateSingleCancellationReceipt(
      "tenant-1",
      "booking-1",
      "ST-1-1",
      "RE-1-1",
      refundCalculation
        ? { alreadyPaid: true, refundCalculation }
        : { alreadyPaid: true },
    ).then((result) => result.buffer.toString());
  }

  it("names no tier on a cancellation by the system or an override", async () => {
    const system = {
      cancelledAt: Date.parse("2026-07-20T12:00:00+02:00"),
      hoursBeforeStart: 5,
      originalAmountEur: 119,
      suggestedRefundPercentage: 0,
      appliedRefundPercentage: 100,
      refundAmountEur: 119,
      cancellationFeeEur: 0,
      appliedTierHours: 0,
      origin: "system",
      adminOverride: false,
    };

    const html = await renderSingleCancellation(system);

    assert.ok(!html.includes("Erstattungsstufe"));
    assert.match(html, /Die Erstattung beträgt\s+100 %/);

    const data = PdfService._buildCancellationCalculationData({
      ...system,
      hoursBeforeStart: 50,
      appliedTierHours: 48,
      suggestedRefundPercentage: 50,
      origin: "admin",
      adminOverride: true,
    });
    assert.strictEqual(data.appliedTierLabel, null);
    assert.strictEqual(data.appliedTierHours, 48);
    assert.strictEqual(data.appliedTierDays, 2);
  });

  it("prints no time before the start once the booking has begun", async () => {
    const html = await renderSingleCancellation({
      cancelledAt: Date.parse("2026-07-20T12:00:00+02:00"),
      hoursBeforeStart: -3,
      originalAmountEur: 119,
      suggestedRefundPercentage: 0,
      appliedRefundPercentage: 0,
      refundAmountEur: 0,
      cancellationFeeEur: 119,
      appliedTierHours: 0,
      origin: "admin",
      adminOverride: false,
    });

    assert.ok(!html.includes("-3"));
    assert.ok(!html.includes("vor Beginn der Buchung"));
    assert.match(html, /Es gilt die\s+Erstattungsstufe:\s+nach Beginn\./);
  });

  it("leaves no empty line in the calculation without a time span", async () => {
    const html = await renderSingleCancellation(null);
    assert.doesNotMatch(html, /<br \/>\s*<br \/>\s*Die Erstattung/);
    assert.match(html, /Die Erstattung beträgt\s+100 %/);
  });

  it("renders aggregated cancellations using each booking refund", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      cancellationTemplate: "",
      location: "Musterstadt",
    });
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([makeBooking(), makeBooking({ id: "booking-2" })]);
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const cancelledAt = Date.parse("2026-07-20T12:00:00+02:00");
    const result = await PdfService.generateAggregatedCancellationReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "2026-0014-1",
      "RE-1-1",
      {
        alreadyPaid: true,
        groupBookingId: "group-1",
        bankDetails: {
          accountHolder: "Max Mustermann",
          bankName: "Musterbank",
          iban: "DE89370400440532013000",
          bic: "COBADEFFXXX",
        },
        refundCalculations: [
          {
            bookingId: "booking-1",
            cancelledAt,
            hoursBeforeStart: 290,
            originalAmountEur: 119,
            suggestedRefundPercentage: 100,
            appliedRefundPercentage: 100,
            refundAmountEur: 119,
            cancellationFeeEur: 0,
            appliedTierHours: 240,
            origin: "admin",
            adminOverride: false,
          },
          {
            bookingId: "booking-2",
            cancelledAt,
            hoursBeforeStart: 13,
            originalAmountEur: 119,
            suggestedRefundPercentage: 50,
            appliedRefundPercentage: 50,
            refundAmountEur: 59.5,
            cancellationFeeEur: 59.5,
            appliedTierHours: 12,
            origin: "admin",
            adminOverride: false,
          },
        ],
      },
    );

    const html = result.buffer.toString();
    assert.strictEqual(result.name, "Sammel-Stornorechnung-2026-0014-1.pdf");
    assert.ok(html.includes("2026-0014-1"));
    assert.ok(html.includes("pdf-items--detailed booked-items"));
    assert.ok(html.includes("cancellation-settlement"));
    assert.match(
      html,
      /Einbehalt nach Erstattungsstufe \(50 %, 1 Termin\)[\s\S]*Einbehalt nach Erstattungsstufe \(0 %, 1 Termin\)/,
    );
    assert.match(html, /Gruppennummer: group-1/);
    assert.ok(html.includes("Automatisch nach Mandantenregel"));
    assert.ok(!html.includes("Manuell durch Administration"));
    assert.ok(html.includes("Bankverbindung für die Rückerstattung"));
    assert.ok(html.includes("IBAN: DE89370400440532013000"));
    assert.match(html, /Buchung\s+booking-1/);
    assert.match(html, /Buchung\s+booking-2/);
    assert.match(
      html,
      /Storniert\s+12 Tage\s+vor Beginn der Buchung\.\s+Es gilt die\s+Erstattungsstufe:\s+bis 10 Tage vor Beginn\.\s+Die Erstattung beträgt\s+100 %\s+\(119,00\s?€\),\s+Automatisch nach Mandantenregel\./,
    );
    assert.match(
      html,
      /Storniert\s+13 Stunden\s+vor Beginn der Buchung\.\s+Es gilt die\s+Erstattungsstufe:\s+bis 12 Stunden vor Beginn\./,
    );
    assert.ok(html.includes("-178,50"));
    assert.ok(html.includes("59,50"));
  });

  it("settles an unpaid aggregated cancellation as a payment still due", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      cancellationTemplate: "",
      location: "Musterstadt",
    });
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([makeBooking(), makeBooking({ id: "booking-2" })]);
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const calculation = (bookingId) => ({
      bookingId,
      cancelledAt: Date.parse("2026-07-20T12:00:00+02:00"),
      hoursBeforeStart: 13,
      originalAmountEur: 119,
      suggestedRefundPercentage: 50,
      appliedRefundPercentage: 50,
      refundAmountEur: 59.5,
      cancellationFeeEur: 59.5,
      appliedTierHours: 12,
      origin: "admin",
      adminOverride: false,
    });
    const result = await PdfService.generateAggregatedCancellationReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "2026-0015-1",
      "RE-1-1",
      {
        alreadyPaid: false,
        groupBookingId: "group-1",
        refundCalculations: [
          calculation("booking-1"),
          calculation("booking-2"),
        ],
      },
    );

    const html = result.buffer.toString();
    assert.match(html, /Einbehalt nach Erstattungsstufe \(50 %\)/);
    assert.match(html, /Bezahlter Betrag[\s\S]*?0,00/);
    assert.match(html, /Verbleibende Zahlung[\s\S]*?119,00/);
    assert.ok(!html.includes("Verbleibende Erstattung"));
  });

  it("sets only the members paid against a series paid in part", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      cancellationTemplate: "",
      location: "Musterstadt",
    });
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([makeBooking(), makeBooking({ id: "booking-2" })]);
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const calculation = (bookingId) => ({
      bookingId,
      cancelledAt: Date.parse("2026-07-20T12:00:00+02:00"),
      hoursBeforeStart: 13,
      originalAmountEur: 119,
      suggestedRefundPercentage: 50,
      appliedRefundPercentage: 50,
      refundAmountEur: 59.5,
      cancellationFeeEur: 59.5,
      appliedTierHours: 12,
      origin: "admin",
      adminOverride: false,
    });
    const result = await PdfService.generateAggregatedCancellationReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "2026-0016-1",
      "RE-1-1",
      {
        alreadyPaid: true,
        paidBookingIds: ["booking-1"],
        groupBookingId: "group-1",
        refundCalculations: [
          calculation("booking-1"),
          calculation("booking-2"),
        ],
      },
    );

    const html = result.buffer.toString();
    assert.match(html, /Bezahlter Betrag[\s\S]*?-119,00/);
    assert.match(html, /Verbleibender Betrag[\s\S]*?0,00/);
    assert.ok(!html.includes("Verbleibende Erstattung"));
    // The text above the table reads the settlement, not a full refund.
    assert.match(html, /Bezahlt wurden bisher\s*<strong>119,00/);
    assert.ok(!html.includes("wird Ihnen erstattet"));
  });

  it("builds cancellation filenames from the cancellation number", () => {
    assert.strictEqual(
      PdfService._buildCancellationFilename("aggregated", "2026-0014-1"),
      "Sammel-Stornorechnung-2026-0014-1.pdf",
    );
    assert.strictEqual(
      PdfService._buildCancellationFilename("single", "2026-0014-1"),
      "Stornorechnung-2026-0014-1.pdf",
    );
    assert.strictEqual(
      PdfService._buildCancellationFilename("aggregated", "STO-2026-0014-1"),
      "Sammel-Stornorechnung-STO-2026-0014-1.pdf",
    );
  });

  it("legacy templates using only bookingEntries still render", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate:
        "<!DOCTYPE html><html><head></head><body>" +
        "<p>{{{receiptAddress}}}</p>{{{bookingEntries}}}</body></html>",
    });
    sinon.stub(BookingManager, "getBooking").resolves(makeBooking());
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateSingleReceipt(
      "tenant-1",
      "booking-1",
      "BLG-1-1",
    );

    const html = result.buffer.toString();
    assert.ok(html.includes("Sitzungsraum"));
    assert.ok(html.includes("booking-detail"));
  });

  it("escapes HTML in booking data", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: "",
    });
    sinon
      .stub(BookingManager, "getBooking")
      .resolves(makeBooking({ name: "<script>alert(1)</script>" }));
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);

    const result = await PdfService.generateSingleReceipt(
      "tenant-1",
      "booking-1",
      "BLG-1-1",
    );

    const html = result.buffer.toString();
    assert.ok(!html.includes("<script>alert(1)</script>"));
  });
});

describe("PdfService.generatePreview", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("renders previews for all template types with sample data", async () => {
    sinon.stub(PdfService, "convertToPdf").callsFake(async (html, name) => ({
      buffer: Buffer.from(html),
      name,
    }));
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: "",
      invoiceTemplate: "",
      cancellationTemplate: "",
      withdrawalTemplate: "",
    });

    for (const type of ["receipt", "invoice", "cancellation", "withdrawal"]) {
      const result = await PdfService.generatePreview("tenant-1", type, null);
      const html = result.buffer.toString();
      const content =
        type === "cancellation" || type === "withdrawal"
          ? "Ursprünglicher Rechnungsbetrag"
          : "Position 30";
      assert.ok(html.includes(content), `${type} preview has its table`);
      assert.ok(html.includes("Musterstadt"), `${type} preview has address`);
    }
  });

  it("rejects unknown template types", async () => {
    await assert.rejects(
      () => PdfService.generatePreview("tenant-1", "unknown", null),
      /Unknown template type/,
    );
  });
});

describe("pdf booking table meta", () => {
  const {
    resolveBookingTableMeta,
    validatePdfBookingTableMeta,
    DEFAULT_PDF_BOOKING_TABLE_META,
  } = require("../src/commons/pdf-service/pdf-booking-table-meta");

  it("defaults all table meta flags to true", () => {
    assert.deepStrictEqual(resolveBookingTableMeta({}), {
      ...DEFAULT_PDF_BOOKING_TABLE_META,
      showPaymentInTable: true,
      showSingleBookingHeader: true,
      aggregatedMetaColumnCount: 4,
      aggregatedReceiptColumnCount: 5,
      aggregatedInvoiceColumnCount: 3,
      aggregatedReceiptLabelColspan: 4,
      aggregatedInvoiceLabelColspan: 2,
      useSplitAggregatedReceiptTotals: true,
      useSplitAggregatedInvoiceTotals: true,
      showAggregatedPaymentColumn: true,
    });
  });

  it("merges tenant and override flags", () => {
    const meta = resolveBookingTableMeta(
      {
        pdfBookingTableMeta: {
          showBookingId: false,
          showPaymentDate: false,
        },
      },
      { showBookingPeriod: false },
    );
    assert.strictEqual(meta.showBookingId, false);
    assert.strictEqual(meta.showBookingPeriod, false);
    assert.strictEqual(meta.showPaymentDate, false);
    assert.strictEqual(meta.showPaymentMethod, true);
    assert.strictEqual(meta.showSingleBookingHeader, true);
  });

  it("validates pdfBookingTableMeta objects", () => {
    assert.strictEqual(validatePdfBookingTableMeta(null), null);
    assert.ok(validatePdfBookingTableMeta({ unknown: true }));
    assert.ok(validatePdfBookingTableMeta({ showBookingId: "yes" }));
    assert.strictEqual(
      validatePdfBookingTableMeta({ showBookingId: false }),
      null,
    );
  });

  it("keeps single-booking total amounts in right-aligned cells", () => {
    const html = Handlebars.renderPartial("pdfBookingItemsTable", {
      layout: "detailed",
      tableClass: "booked-items",
      items: [
        {
          title: "Tisch",
          amount: 1,
          unitPrice: "-20,00 €",
          totalPrice: "-20,00 €",
        },
      ],
      coupon: null,
      totals: {
        netto: "-20,00 €",
        vat: "-3,80 €",
        brutto: "-23,80 €",
      },
      booking: null,
      tableMeta: resolveBookingTableMeta({}),
    });

    assert.match(
      html,
      /<tr class="netto">\s*<td colspan="3">Gesamt \(netto\)<\/td>\s*<td class="num">-20,00 €<\/td>/,
    );
    assert.match(
      html,
      /<tr class="brutto">\s*<td colspan="3">Gesamt \(brutto\)<\/td>\s*<td class="num">-23,80 €<\/td>/,
    );

    const { documentHtml } = PdfService._prepareDocument(
      `<!DOCTYPE html><html><head></head><body>${html}</body></html>`,
    );
    assert.ok(documentHtml.includes("tr.netto td.num"));
    assert.ok(documentHtml.includes("tr.netto td:not(.num) .num"));
  });

  it("renders single-column aggregated tables without invalid colspans", () => {
    const tableMeta = resolveBookingTableMeta({
      pdfBookingTableMeta: {
        showBookingId: false,
        showBookingPeriod: false,
        showPaymentDate: false,
        showPaymentMethod: false,
      },
    });
    const html = Handlebars.renderPartial("pdfAggregatedBookingsTable", {
      layout: "detailed",
      tableMeta,
      bookings: [
        {
          id: "QMEY-FCNJ",
          period: "20.07.2026, 10:00 – 20.07.2026, 12:00",
          netto: "0,00 €",
          items: [{ title: "Serie", amount: 1, totalPrice: "0,00 €" }],
          coupon: null,
        },
      ],
      totals: {
        netto: "0,00 €",
        vat: "0,00 €",
        brutto: "0,00 €",
      },
    });

    assert.strictEqual(tableMeta.useSplitAggregatedInvoiceTotals, false);
    assert.ok(!html.includes('colspan="0"'));
    assert.ok(html.includes("Details / Artikel:"));
    assert.ok(html.includes('colspan="1"'));
  });

  it("hides booking metadata in detailed receipt tables when disabled", () => {
    const tableMeta = resolveBookingTableMeta({
      pdfBookingTableMeta: {
        showBookingId: false,
        showBookingPeriod: false,
        showPaymentDate: false,
        showPaymentMethod: false,
      },
    });
    const html = Handlebars.renderPartial("pdfBookingItemsTable", {
      layout: "detailed",
      tableClass: "booking-detail",
      items: [
        {
          title: "Sitzungsraum",
          amount: 2,
          unitPrice: "50,00 €",
          totalPrice: "100,00 €",
        },
      ],
      coupon: null,
      totals: {
        netto: "100,00 €",
        vat: "19,00 €",
        brutto: "119,00 €",
      },
      booking: {
        id: "booking-1",
        period: "01.08.2026, 09:00 – 01.08.2026, 17:00",
        paymentDate: "15.07.2026, 10:24",
        paymentMethod: "Überweisung",
        hasPayment: true,
      },
      tableMeta,
      compactMetaHtml: null,
    });

    assert.ok(!html.includes("pdf-booking-meta"));
    assert.ok(!html.includes("Buchungsnummer:"));
    assert.ok(!html.includes("Buchungszeitraum:"));
    assert.ok(!html.includes("Zahlungsdatum:"));
    assert.ok(!html.includes("Zahlungsmethode:"));
    assert.ok(html.includes("Sitzungsraum"));
  });

  it("keeps booking variables available when table meta is hidden", () => {
    const data = buildSampleData("receipt", "detailed", {
      showBookingId: false,
      showBookingPeriod: false,
      showPaymentDate: false,
      showPaymentMethod: false,
    });
    const template = Handlebars.compile(
      "<p>Ref: {{booking.id}} · {{booking.period}} · {{booking.paymentDate}} · {{booking.paymentMethod}}</p>{{{bookingEntries}}}",
    );
    const html = template(data);

    assert.ok(html.includes("Ref: BK-2026-0042"));
    assert.ok(html.includes("01.08.2026"));
    assert.ok(html.includes("Überweisung"));
    assert.ok(!html.includes("pdf-booking-meta"));
  });
});

describe("PdfService fixed coupon display", () => {
  const bookables = [{ id: "week-room", title: "Week" }];

  function makeFixedCouponBooking(overrides = {}) {
    return makeBooking({
      priceEur: 109,
      vatIncludedEur: 17.4,
      _couponUsed: {
        description: "Sommeraktion",
        type: "fixed",
        discount: 10,
      },
      bookableItems: [
        {
          bookableId: "week-room",
          amount: 1,
          regularPriceEur: 100,
          regularGrossPriceEur: 119,
          userPriceEur: 91.6,
          userGrossPriceEur: 109,
        },
      ],
      ...overrides,
    });
  }

  it("shows regular net prices on line items", () => {
    const items = PdfService._buildItems(makeFixedCouponBooking(), bookables);

    assert.strictEqual(items[0].unitPriceEur, 100);
    assert.strictEqual(items[0].totalPriceEur, 100);
  });

  it("hands the settlement of a series the VAT of the refund, not the display VAT", () => {
    const refund = (bookingId) => ({
      bookingId,
      appliedRefundPercentage: 100,
      refundAmountEur: 109,
    });
    const { totals, finalVatEur } = PdfService._buildAggregatedData(
      [makeFixedCouponBooking(), makeFixedCouponBooking({ id: "booking-2" })],
      bookables,
      {
        negative: true,
        refundCalculations: [refund("booking-1"), refund("booking-2")],
      },
    );

    assert.strictEqual(totals.vatEur, 38);
    assert.strictEqual(finalVatEur, 34.8);
  });

  it("labels fixed coupons explicitly as Rabatt", () => {
    const coupon = PdfService._buildCoupon(makeFixedCouponBooking());

    assert.strictEqual(coupon.description, "Rabatt (Sommeraktion)");
  });

  it("uses Rabatt without suffix when the description equals the discount amount", () => {
    const coupon = PdfService._buildCoupon(
      makeFixedCouponBooking({
        _couponUsed: {
          description: "10",
          type: "fixed",
          discount: 10,
        },
      }),
    );

    assert.strictEqual(coupon.description, "Rabatt");
  });

  it("shows the fixed coupon after VAT with a euro discount", () => {
    const coupon = PdfService._buildCoupon(makeFixedCouponBooking());

    assert.ok(coupon.discountLabel.includes("-10,00"));
  });

  it("shows pre-discount net and VAT totals before the coupon", () => {
    const totals = PdfService._buildTableTotals(makeFixedCouponBooking());

    assert.strictEqual(totals.nettoEur, 100);
    assert.strictEqual(totals.vatEur, 19);
    assert.strictEqual(totals.bruttoEur, 109);
  });

  it("renders a detailed invoice table with net items and coupon after VAT", () => {
    const booking = makeFixedCouponBooking();
    const html = Handlebars.renderPartial("pdfBookingItemsTable", {
      layout: "detailed",
      tableClass: "booked-items",
      items: PdfService._buildItems(booking, bookables),
      coupon: PdfService._buildCoupon(booking),
      totals: PdfService._buildTableTotals(booking),
      booking: null,
      tableMeta: {},
      compactMetaHtml: null,
    });

    const nettoIndex = html.indexOf("Gesamt (netto)");
    const mwstIndex = html.indexOf("zzgl. MwSt.");
    const couponIndex = html.indexOf("Rabatt (Sommeraktion)");
    const bruttoIndex = html.lastIndexOf("Gesamt (brutto)");

    assert.ok(/100,00/.test(html));
    assert.ok(/-10,00/.test(html));
    assert.ok(/109,00/.test(html));
    assert.ok(nettoIndex < mwstIndex);
    assert.ok(mwstIndex < couponIndex);
    assert.ok(couponIndex < bruttoIndex);
  });

  it("derives the regular net price for legacy bookings without stored values", () => {
    const booking = makeFixedCouponBooking({
      bookableItems: [
        {
          bookableId: "week-room",
          amount: 1,
          userPriceEur: 91.6,
          userGrossPriceEur: 109,
        },
      ],
    });

    const items = PdfService._buildItems(booking, bookables);

    assert.strictEqual(items[0].unitPriceEur, 100);
  });

  it("uses a plus prefix for fixed coupons on cancellation receipts", () => {
    const coupon = PdfService._buildCoupon(makeFixedCouponBooking(), {
      negative: true,
    });

    assert.strictEqual(coupon.discountLabel, "+10,00 €");
  });

  it("allocates legacy fixed coupon discount proportionally across items", () => {
    const bookables = [
      { id: "room-a", title: "Room A" },
      { id: "room-b", title: "Room B" },
    ];
    const booking = makeFixedCouponBooking({
      priceEur: 168.5,
      vatIncludedEur: 26.9,
      bookableItems: [
        {
          bookableId: "room-a",
          amount: 1,
          userPriceEur: 100,
          userGrossPriceEur: 119,
        },
        {
          bookableId: "room-b",
          amount: 1,
          userPriceEur: 50,
          userGrossPriceEur: 59.5,
        },
      ],
    });

    const items = PdfService._buildItems(booking, bookables);

    assert.strictEqual(items[0].unitPriceEur, 100);
    assert.strictEqual(items[1].unitPriceEur, 50);
  });
});

describe("PdfService percentage coupon display", () => {
  const bookables = [{ id: "week-room", title: "Week" }];

  function makePercentageCouponBooking(overrides = {}) {
    return makeBooking({
      priceEur: 107.1,
      vatIncludedEur: 17.1,
      _couponUsed: {
        description: "Prozent",
        type: "percentage",
        discount: 10,
      },
      bookableItems: [
        {
          bookableId: "week-room",
          amount: 1,
          regularPriceEur: 100,
          userPriceEur: 90,
          userGrossPriceEur: 107.1,
        },
      ],
      ...overrides,
    });
  }

  it("shows regular net prices on line items", () => {
    const items = PdfService._buildItems(
      makePercentageCouponBooking(),
      bookables,
    );

    assert.strictEqual(items[0].unitPriceEur, 100);
  });

  it("shows the percentage coupon after VAT", () => {
    const coupon = PdfService._buildCoupon(makePercentageCouponBooking());

    assert.strictEqual(coupon.description, "Rabatt (Prozent)");
    assert.strictEqual(coupon.discountLabel, "-10 %");
  });

  it("shows pre-discount net and VAT totals before the coupon", () => {
    const totals = PdfService._buildTableTotals(makePercentageCouponBooking());

    assert.strictEqual(totals.nettoEur, 100);
    assert.strictEqual(totals.vatEur, 19);
    assert.strictEqual(totals.bruttoEur, 107.1);
  });
});

describe("PdfService aggregated coupon display", () => {
  const bookables = [{ id: "week-room", title: "Week" }];

  function makeFixedCouponBooking(overrides = {}) {
    return makeBooking({
      priceEur: 109,
      vatIncludedEur: 17.4,
      _couponUsed: {
        description: "Sommeraktion",
        type: "fixed",
        discount: 10,
      },
      bookableItems: [
        {
          bookableId: "week-room",
          amount: 1,
          regularPriceEur: 100,
          regularGrossPriceEur: 119,
          userPriceEur: 91.6,
          userGrossPriceEur: 109,
        },
      ],
      ...overrides,
    });
  }

  it("shows pre-discount net totals and coupon data per booking row", () => {
    const booking = makeFixedCouponBooking();
    const { bookingRows } = PdfService._buildAggregatedData(
      [booking],
      bookables,
    );

    assert.strictEqual(bookingRows[0].nettoEur, 100);
    assert.strictEqual(
      bookingRows[0].coupon.description,
      "Rabatt (Sommeraktion)",
    );
    assert.ok(bookingRows[0].coupon.discountLabel.includes("-10,00"));
    assert.strictEqual(bookingRows[0].items[0].unitPriceEur, 100);
  });
});

describe("pdf booking layout", () => {
  it("defaults to detailed when tenant has no layout configured", () => {
    const {
      resolveBookingLayout,
    } = require("../src/commons/pdf-service/pdf-booking-layout");
    assert.strictEqual(resolveBookingLayout({}), "detailed");
    assert.strictEqual(resolveBookingLayout({}, "summary"), "summary");
    assert.strictEqual(
      resolveBookingLayout({ pdfBookingLayout: "compact" }),
      "compact",
    );
    assert.strictEqual(
      resolveBookingLayout({ pdfBookingLayout: "invalid" }),
      "detailed",
    );
  });
});

describe("pdf sample data", () => {
  it("contains enough items to span multiple pages", () => {
    const data = buildSampleData("receipt", "detailed");
    assert.ok(data.items.length >= 25);
    assert.ok(data.bookingEntries.includes("Position 1"));
    assert.ok(data.bookingEntries.includes("pdf-items--detailed"));
  });

  it("renders summary sample data without item price columns", () => {
    const data = buildSampleData("receipt", "summary");
    assert.ok(data.bookingEntries.includes("Buchungsobjekt"));
    assert.ok(!data.bookingEntries.includes("Einzelpreis"));
  });

  it("hides configured booking metadata in sample tables", () => {
    const data = buildSampleData("receipt", "detailed", {
      showBookingId: false,
      showBookingPeriod: false,
      showPaymentDate: false,
      showPaymentMethod: false,
    });
    assert.ok(!data.bookingEntries.includes("pdf-booking-meta"));
    assert.ok(!data.bookingEntries.includes("Buchungsnummer:"));
    assert.strictEqual(data.booking.id, "BK-2026-0042");
    assert.ok(data.booking.paymentDate);
  });

  it("previews the cancellation of a single booking, refund fields at the top", () => {
    const sample = buildSampleData("cancellation");

    assert.strictEqual(sample.title, "Stornorechnung");
    assert.strictEqual(sample.bookingId, "BK-2026-0042");
    assert.strictEqual(sample.refundCalculations, undefined);
    assert.strictEqual(sample.bookings, undefined);
    assert.strictEqual(sample.refundPercentage, 50);
    assert.strictEqual(sample.appliedTierLabel, "bis 2 Tage vor Beginn");
    assert.strictEqual(sample.coupon.discountLabel, "+5,00 €");
  });

  it("previews the settlement of the single booking with its positions and coupon", () => {
    const text = (html) =>
      html
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/\s+/g, " ");
    const detailed = text(buildSampleData("cancellation").mainContent);

    assert.match(detailed, /Buchungsnummer: BK-2026-0042/);
    assert.doesNotMatch(detailed, /Gruppennummer/);
    assert.match(
      detailed,
      /Ursprünglicher Rechnungsbetrag 2\.714,29 € 515,71 € 3\.230,00 € Sitzungsraum Rathaus – Position 1 \(1x 12,50 € brutto\)/,
    );
    assert.match(
      detailed,
      /Position 60 \(3x 41,50 € brutto\) Rabatt \(Sommeraktion\): -10,00 € Stornierung/,
    );
    assert.match(
      detailed,
      /Einbehalt nach Erstattungsstufe \(50 %\) 1\.357,15 € 257,85 € 1\.615,00 €/,
    );
    assert.match(
      detailed,
      /Verbleibende Erstattung -1\.357,14 € -257,86 € -1\.615,00 €/,
    );

    assert.match(
      buildSampleData("cancellation", "compact").mainContent,
      /pdf-items--compact/,
    );
    const summary = buildSampleData("cancellation", "summary").mainContent;
    assert.match(summary, /pdf-items--summary/);
    assert.doesNotMatch(summary, /class="position/);

    const headless = buildSampleData("cancellation", "detailed", {
      showBookingId: false,
      showBookingPeriod: false,
      showPaymentDate: false,
      showPaymentMethod: false,
    });
    assert.ok(!headless.mainContent.includes("pdf-booking-meta"));
  });

  it("includes 19/119 of the gross sample amount as VAT, in cents", () => {
    const { totals } = buildSampleData("invoice");

    assert.strictEqual(totals.bruttoEur, 3240);
    assert.strictEqual(totals.vatEur, 517.31);
    assert.strictEqual(totals.netto.replace(/\s/g, " "), "2.722,69 €");
  });

  it("default templates render with sample data without errors", () => {
    const templates = {
      receipt: "default-receipt-template.temp.html",
      invoice: "default-invoice-template.temp.html",
      cancellation: "default-cancellation-receipt.temp.html",
    };
    for (const [type, file] of Object.entries(templates)) {
      const template = Handlebars.compile(loadDefaultTemplate(file));
      const html = template(buildSampleData(type));
      const content =
        type === "cancellation"
          ? "Ursprünglicher Rechnungsbetrag"
          : "Position 1";
      assert.ok(html.includes(content), `${type} renders its table`);
    }
  });
});

describe("receipt variables issueDate, bookingCount, groupBookingId and bookingItemsTable", () => {
  const BOOKING_META = [
    "BK-2026-0042",
    "01.08.2026, 09:00",
    "15.07.2026, 10:24",
    "Überweisung",
  ];
  const TEMPLATE =
    "<!DOCTYPE html><html><head></head><body>" +
    "ISSUE[{{issueDate}}] BOOKED[{{bookingDate}}] COUNT[{{bookingCount}}] GROUP[{{groupBookingId}}]" +
    "<div>ITEMS[{{{bookingItemsTable}}}]</div>" +
    "<div>ENTRIES[{{{bookingEntries}}}]</div>" +
    "</body></html>";

  function between(html, start) {
    const from = html.indexOf(`${start}[`) + start.length + 1;
    return html.slice(from, html.indexOf("]", from));
  }

  function section(html, start) {
    const from = html.indexOf(`${start}[`) + start.length + 1;
    return html.slice(from, html.indexOf("]</div>", from));
  }

  beforeEach(() => {
    sinon.useFakeTimers({
      now: Date.parse("2026-12-04T10:00:00+01:00"),
      toFake: ["Date"],
    });
    sinon
      .stub(PdfService, "convertToPdf")
      .callsFake(async (html, filename) => ({
        buffer: Buffer.from(html),
        name: filename,
      }));
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);
  });

  afterEach(() => {
    sinon.restore();
  });

  for (const layout of ["detailed", "compact", "summary"]) {
    it(`sample data in layout ${layout} leaves the booking fields out of bookingItemsTable`, () => {
      const data = buildSampleData("receipt", layout);

      assert.strictEqual(data.issueDate, "04.12.2026");
      assert.strictEqual(data.bookingCount, 1);
      assert.ok(data.bookingItemsTable.includes("Position 1"));
      assert.ok(data.bookingItemsTable.includes("Gesamt (brutto)"));
      for (const value of BOOKING_META) {
        assert.ok(!data.bookingItemsTable.includes(value), value);
        assert.ok(data.bookingEntries.includes(value), value);
      }
    });

    it(`a single receipt in layout ${layout} carries issueDate and bookingItemsTable`, async () => {
      sinon.stub(TenantManager, "getTenant").resolves({
        id: "tenant-1",
        receiptTemplate: TEMPLATE,
        pdfBookingLayout: layout,
      });
      sinon.stub(BookingManager, "getBooking").resolves(makeBooking());

      const result = await PdfService.generateSingleReceipt(
        "tenant-1",
        "booking-1",
        "BLG-1-1",
      );
      const html = result.buffer.toString();
      const items = section(html, "ITEMS");
      const entries = section(html, "ENTRIES");

      assert.strictEqual(between(html, "ISSUE"), "04.12.2026");
      assert.strictEqual(between(html, "COUNT"), "1");
      assert.strictEqual(between(html, "GROUP"), "");
      assert.ok(items.includes("Sitzungsraum"));
      assert.ok(items.includes("119,00"));
      for (const value of ["booking-1", "01.08.2026", "15.07.2026"]) {
        assert.ok(!items.includes(value), value);
        assert.ok(entries.includes(value), value);
      }
    });
  }

  it("an aggregated receipt keeps bookingDate, names its series and repeats bookingEntries as bookingItemsTable", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: TEMPLATE,
    });
    sinon
      .stub(BookingManager, "getBookings")
      .resolves([makeBooking(), makeBooking({ id: "booking-2" })]);

    const result = await PdfService.generateAggregatedReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "BLG-1-1",
      { groupBookingId: "group-1" },
    );
    const html = result.buffer.toString();

    assert.strictEqual(between(html, "ISSUE"), "04.12.2026");
    assert.strictEqual(between(html, "BOOKED"), "01.07.2026");
    assert.strictEqual(between(html, "COUNT"), "2");
    assert.strictEqual(between(html, "GROUP"), "group-1");
    assert.strictEqual(section(html, "ITEMS"), section(html, "ENTRIES"));
    assert.ok(section(html, "ITEMS").includes("booking-2"));
  });

  it("an aggregated receipt takes bookingDate from the earliest booking, whatever the order", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: TEMPLATE,
    });
    sinon.stub(BookingManager, "getBookings").resolves([
      makeBooking({
        id: "booking-2",
        timeCreated: Date.parse("2026-07-03T08:00:00+02:00"),
      }),
      makeBooking(),
    ]);

    const result = await PdfService.generateAggregatedReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "BLG-1-1",
      { groupBookingId: "group-1" },
    );

    assert.strictEqual(
      between(result.buffer.toString(), "BOOKED"),
      "01.07.2026",
    );
  });
});

/**
 * A single receipt's template may call `{{> pdfBookingItemsTable}}` itself.
 * In the compact layout the partial shows the booking's meta line only from
 * `compactMetaHtml`, so the receipt and its preview hand it over as well.
 */
describe("receipt templates calling the booking items table", () => {
  const TEMPLATE =
    "<!DOCTYPE html><html><head></head><body>" +
    "{{> pdfBookingItemsTable}}" +
    "</body></html>";

  beforeEach(() => {
    sinon
      .stub(PdfService, "convertToPdf")
      .callsFake(async (html, filename) => ({
        buffer: Buffer.from(html),
        name: filename,
      }));
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);
  });

  afterEach(() => {
    sinon.restore();
  });

  for (const layout of ["detailed", "compact"]) {
    it(`shows the booking's meta in layout ${layout}`, async () => {
      sinon.stub(TenantManager, "getTenant").resolves({
        id: "tenant-1",
        receiptTemplate: TEMPLATE,
        pdfBookingLayout: layout,
      });
      sinon.stub(BookingManager, "getBooking").resolves(makeBooking());

      const result = await PdfService.generateSingleReceipt(
        "tenant-1",
        "booking-1",
        "BLG-1-1",
      );
      const html = result.buffer.toString();

      for (const value of ["booking-1", "01.08.2026", "15.07.2026"]) {
        assert.ok(html.includes(value), value);
      }
    });

    it(`shows the booking's meta in the preview's sample data in layout ${layout}`, () => {
      const data = buildSampleData("receipt", layout);
      const html = Handlebars.compile(TEMPLATE)(data);

      for (const value of [
        "BK-2026-0042",
        "01.08.2026, 09:00",
        "Überweisung",
      ]) {
        assert.ok(html.includes(value), value);
      }
    });
  }
});

describe("PdfService.validateTemplate for receipts", () => {
  function receipt(body) {
    return `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;
  }
  const META =
    "{{booking.id}} {{booking.period}} {{booking.paymentDate}} {{ booking.paymentMethod }}";

  it("accepts the default receipt template", () => {
    assert.deepStrictEqual(
      PdfService.validateTemplate(
        loadDefaultTemplate("default-receipt-template.temp.html"),
        "receipt",
      ),
      [],
    );
  });

  it("accepts a template with bookingEntries", () => {
    assert.deepStrictEqual(
      PdfService.validateTemplate(receipt("{{{bookingEntries}}}"), "receipt"),
      [],
    );
  });

  it("accepts a template with a table partial", () => {
    assert.deepStrictEqual(
      PdfService.validateTemplate(
        receipt("{{> pdfAggregatedReceiptTable bookings=bookings}}"),
        "receipt",
      ),
      [],
    );
  });

  it("accepts a template with bookingItemsTable and all four booking tags", () => {
    assert.deepStrictEqual(
      PdfService.validateTemplate(
        receipt(`{{{bookingItemsTable}}} ${META}`),
        "receipt",
      ),
      [],
    );
  });

  it("rejects bookingItemsTable without booking.paymentMethod and names the tag", () => {
    const errors = PdfService.validateTemplate(
      receipt(
        "{{{bookingItemsTable}}} {{booking.id}} {{booking.period}} {{booking.paymentDate}}",
      ),
      "receipt",
    );

    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].includes("{{booking.paymentMethod}}"), errors[0]);
  });

  it("rejects a template without any booking table", () => {
    const errors = PdfService.validateTemplate(
      receipt("{{receiptNumber}}"),
      "receipt",
    );

    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].includes("{{{bookingEntries}}}"), errors[0]);
  });

  it("rejects an escaped {{bookingEntries}}, which prints the table's markup", () => {
    const errors = PdfService.validateTemplate(
      receipt("{{bookingEntries}}"),
      "receipt",
    );

    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].includes("{{{bookingEntries}}}"), errors[0]);
  });

  it("accepts the table with whitespace control", () => {
    for (const body of [
      "{{~{bookingEntries}~}}",
      "{{~> pdfBookingItemsTable}}",
      `{{~{bookingItemsTable}~}} ${META}`,
    ]) {
      assert.deepStrictEqual(
        PdfService.validateTemplate(receipt(body), "receipt"),
        [],
        body,
      );
    }
  });

  it("does not count a table inside a comment", () => {
    const errors = PdfService.validateTemplate(
      receipt("{{!-- {{{bookingEntries}}} --}}"),
      "receipt",
    );

    assert.strictEqual(errors.length, 1);
  });

  it("counts the booking tags inside blocks", () => {
    assert.deepStrictEqual(
      PdfService.validateTemplate(
        receipt(
          "{{{bookingItemsTable}}} {{booking.id}} {{booking.period}}" +
            "{{#if booking.paymentDate}}{{booking.paymentDate}}{{/if}}" +
            "{{#if booking.paymentMethod}}{{booking.paymentMethod}}{{else}}-{{/if}}",
        ),
        "receipt",
      ),
      [],
    );
  });

  it("checks no booking table without a template type", () => {
    assert.deepStrictEqual(
      PdfService.validateTemplate(receipt("{{receiptNumber}}")),
      [],
    );
  });
});

/**
 * A template may call the table partials itself, as the Admin UI's variable
 * offers them: `{{> pdfAggregatedReceiptTable bookings=bookings totals=totals
 * tableMeta=tableMeta}}`. The receipt hands it the tenant's tableMeta and
 * layout, so payment and discounts show as in {{{bookingEntries}}}.
 */
describe("receipt templates calling the aggregated receipt table", () => {
  const TEMPLATE =
    "<!DOCTYPE html><html><head></head><body>" +
    "{{> pdfAggregatedReceiptTable bookings=bookings totals=totals tableMeta=tableMeta}}" +
    "</body></html>";

  beforeEach(() => {
    sinon
      .stub(PdfService, "convertToPdf")
      .callsFake(async (html, filename) => ({
        buffer: Buffer.from(html),
        name: filename,
      }));
    sinon.stub(BookableManager, "getBookables").resolves(BOOKABLES);
  });

  afterEach(() => {
    sinon.restore();
  });

  it("shows payment date, payment method and the coupon of a series booking", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: TEMPLATE,
    });
    sinon.stub(BookingManager, "getBookings").resolves([
      makeBooking({
        _couponUsed: {
          description: "Sommeraktion",
          type: "fixed",
          discount: 10,
        },
      }),
      makeBooking({ id: "booking-2" }),
    ]);

    const result = await PdfService.generateAggregatedReceipt(
      "tenant-1",
      ["booking-1", "booking-2"],
      "BLG-1-1",
      { groupBookingId: "group-1" },
    );
    const html = result.buffer.toString();

    assert.ok(html.includes("<th>Zahlungsdatum</th>"));
    assert.ok(html.includes("<th>Bezahlmethode</th>"));
    assert.ok(html.includes("15.07.2026, 10:24"));
    assert.ok(html.includes("Überweisung"));
    assert.ok(html.includes("Rabatt (Sommeraktion)"));
  });

  it("follows the tenant's layout", async () => {
    sinon.stub(TenantManager, "getTenant").resolves({
      id: "tenant-1",
      receiptTemplate: TEMPLATE,
      pdfBookingLayout: "summary",
    });
    sinon.stub(BookingManager, "getBookings").resolves([makeBooking()]);

    const result = await PdfService.generateAggregatedReceipt(
      "tenant-1",
      ["booking-1"],
      "BLG-1-1",
      { groupBookingId: "group-1" },
    );

    assert.ok(result.buffer.toString().includes("pdf-items--summary"));
  });

  it("stays empty in the preview, as on a single receipt", () => {
    const data = buildSampleData("receipt", "detailed");
    const html = Handlebars.compile(TEMPLATE)(data);

    assert.strictEqual(data.isAggregated, false);
    assert.strictEqual(data.bookings, undefined);
    assert.ok(!html.includes("BK-2026-0042"));
  });
});

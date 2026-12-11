/**
 * The tenant's VAT ID and tax number as issuer of invoices: kept on the
 * invoice application in plain text, trimmed at their edges, and handed to
 * the templates of invoice, cancellation and withdrawal receipt as
 * `tenantVatId` and `tenantTaxNumber`, empty when not set.
 */

process.env.CRYPTO_SECRET =
  process.env.CRYPTO_SECRET || "0123456789abcdef0123456789abcdef";

const assert = require("assert");
const sinon = require("sinon");

const {
  TenantEncryptionService,
} = require("../src/commons/services/encryptionService");
const InvoiceApplication = require("../src/commons/entities/application/payment/invoiceApplication");
const PdfService = require("../src/commons/pdf-service/pdf-service");
const {
  buildSampleData,
} = require("../src/commons/pdf-service/pdf-sample-data");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");

const TAX = { tenantVatId: "DE123456789", tenantTaxNumber: "12/345/67890" };

function invoiceApp(overrides = {}) {
  return { type: "payment", id: "invoice", active: true, ...overrides };
}

describe("the tenant's tax details on the invoice application", function () {
  it("are kept, in plain text, when the tenant is written and read", function () {
    const tenant = { applications: [invoiceApp(TAX)] };

    TenantEncryptionService.encrypt(tenant);
    assert.deepStrictEqual(
      {
        tenantVatId: tenant.applications[0].tenantVatId,
        tenantTaxNumber: tenant.applications[0].tenantTaxNumber,
      },
      TAX,
    );

    TenantEncryptionService.decrypt(tenant);
    assert.strictEqual(tenant.applications[0].tenantVatId, TAX.tenantVatId);
  });

  it("are trimmed at their edges", function () {
    const app = new InvoiceApplication(
      invoiceApp({ tenantVatId: " DE123456789 ", tenantTaxNumber: " 12 / 3 " }),
    );

    assert.strictEqual(app.tenantVatId, "DE123456789");
    assert.strictEqual(app.tenantTaxNumber, "12 / 3");
  });

  it("are empty when not set", function () {
    const app = new InvoiceApplication(invoiceApp());

    assert.strictEqual(app.tenantVatId, "");
    assert.strictEqual(app.tenantTaxNumber, "");
  });
});

describe("the tenant's tax details in the PDF templates", function () {
  const TEMPLATE =
    "<html><body>[{{tenantVatId}}|{{tenantTaxNumber}}]</body></html>";
  const booking = {
    id: "booking-1",
    tenantId: "tenant-1",
    priceEur: 119,
    vatIncludedEur: 19,
    timeBegin: Date.parse("2026-08-01T09:00:00+02:00"),
    timeEnd: Date.parse("2026-08-01T17:00:00+02:00"),
    timeCreated: Date.parse("2026-07-01T08:00:00+02:00"),
    bookableItems: [],
    attachments: [],
  };

  function stubTenant(applications) {
    const tenant = {
      id: "tenant-1",
      location: "Musterstadt",
      paymentPurposeSuffix: "",
      invoiceTemplate: TEMPLATE,
      cancellationTemplate: TEMPLATE,
      withdrawalTemplate: TEMPLATE,
      applications,
    };
    sinon.stub(TenantManager, "getTenant").resolves(tenant);
    sinon
      .stub(TenantManager, "getTenantApp")
      .resolves(applications.find((app) => app.id === "invoice") || null);
  }

  beforeEach(function () {
    sinon
      .stub(PdfService, "convertToPdf")
      .callsFake(async (html) => ({ buffer: Buffer.from(html) }));
    sinon.stub(BookableManager, "getBookables").resolves([]);
    sinon.stub(BookingManager, "getBooking").resolves(booking);
    sinon.stub(BookingManager, "getBookings").resolves([booking]);
  });

  afterEach(function () {
    sinon.restore();
  });

  const DOCUMENTS = {
    invoice: () =>
      PdfService.generateSingleInvoice("tenant-1", "booking-1", "R-1"),
    "aggregated invoice": () =>
      PdfService.generateAggregatedInvoice("tenant-1", ["booking-1"], "R-2"),
    cancellation: () =>
      PdfService.generateSingleCancellationReceipt(
        "tenant-1",
        "booking-1",
        "S-1",
        "R-1",
      ),
    "aggregated cancellation": () =>
      PdfService.generateAggregatedCancellationReceipt(
        "tenant-1",
        ["booking-1"],
        "S-2",
        "R-2",
      ),
    withdrawal: () =>
      PdfService.generateWithdrawalReceipt(
        "tenant-1",
        "booking-1",
        "W-1",
        "R-1",
      ),
    "aggregated withdrawal": () =>
      PdfService.generateAggregatedWithdrawalReceipt(
        "tenant-1",
        ["booking-1"],
        "W-2",
        "R-2",
      ),
  };

  for (const [name, generate] of Object.entries(DOCUMENTS)) {
    it(`hands them to the ${name} template`, async function () {
      stubTenant([invoiceApp(TAX)]);

      const result = await generate();

      assert.ok(
        result.buffer.toString().includes("[DE123456789|12/345/67890]"),
      );
    });

    it(`leaves them empty in the ${name} template when not set`, async function () {
      stubTenant([invoiceApp()]);

      const result = await generate();

      assert.ok(result.buffer.toString().includes("[|]"));
    });
  }

  for (const type of ["invoice", "cancellation", "withdrawal"]) {
    it(`has sample values in the ${type} preview`, function () {
      const data = buildSampleData(type);

      assert.strictEqual(data.tenantVatId, "DE123456789");
      assert.strictEqual(data.tenantTaxNumber, "12/345/67890");
    });
  }
});

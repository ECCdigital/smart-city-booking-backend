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
const Tenant = require("../src/commons/entities/tenant/tenant");
const {
  TenantController,
} = require("../src/platform/api/controllers/tenant-controller");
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

  it("keeps the VAT ID in capitals", function () {
    const app = new InvoiceApplication(
      invoiceApp({ tenantVatId: " de123456789 " }),
    );

    assert.strictEqual(app.tenantVatId, "DE123456789");
  });

  it("are empty when not set", function () {
    const app = new InvoiceApplication(invoiceApp());

    assert.strictEqual(app.tenantVatId, "");
    assert.strictEqual(app.tenantTaxNumber, "");
  });
});

describe("the tenant's VAT ID on saving the tenant", function () {
  function response() {
    return {
      status: sinon.stub().returnsThis(),
      send: sinon.stub().returnsThis(),
      sendStatus: sinon.stub().returnsThis(),
    };
  }

  function update(app) {
    const tenant = new Tenant({ id: "tenant-1", name: "Tenant" });
    sinon.stub(TenantManager, "getTenant").resolves(tenant);
    const storeTenant = sinon
      .stub(TenantManager, "storeTenant")
      .callsFake(async (value) => value);
    const res = response();
    return TenantController.updateTenant(
      {
        user: { id: "admin-1" },
        body: { id: "tenant-1", applications: [invoiceApp(app)] },
      },
      res,
    ).then(() => ({ storeTenant, res }));
  }

  afterEach(function () {
    sinon.restore();
  });

  for (const tenantVatId of ["123456789", "DE 123456789", "D1"]) {
    it(`refuses the malformed "${tenantVatId}" with 400`, async function () {
      const { storeTenant, res } = await update({ tenantVatId });

      assert.strictEqual(res.status.calledWith(400), true);
      assert.ok(res.send.firstCall.args[0].includes("tenantVatId"));
      assert.strictEqual(storeTenant.called, false);
    });
  }

  for (const tenantVatId of ["", " DE123456789 ", "de123456789"]) {
    it(`does not refuse "${tenantVatId}"`, async function () {
      const { res } = await update({ tenantVatId });

      assert.strictEqual(res.status.calledWith(400), false);
    });
  }

  it("refuses a malformed VAT ID before creating a tenant", async function () {
    const res = response();

    await TenantController.createTenant(
      {
        user: { id: "admin-1" },
        body: {
          name: "Verein",
          contactName: "Alex",
          mail: "alex@example.org",
          applications: [invoiceApp({ tenantVatId: "123" })],
        },
      },
      res,
    );

    assert.strictEqual(res.status.calledWith(400), true);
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

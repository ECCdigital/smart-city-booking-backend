/**
 * The migration that brings a tenant's unchanged copy of an older default
 * invoice or cancellation template up to today's default
 * (ECCdigital/tickets#1762). The migrations of 4.6.0 reached only copies of
 * the defaults from 4.4.1 on. A copy the tenant changed stays. Runs over an
 * in-memory connection, no database.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const migration = require("../migrations/scripts/18-12-2026-update-older-unchanged-templates");

const read = (relative) =>
  fs.readFileSync(path.join(__dirname, "..", relative), "utf8");
const frozen = (file) => read(`migrations/lib/templates/${file}`);

// The older defaults a tenant may have stored at its creation.
const INVOICES = ["2.10.0", "3.2.3", "4.1.4", "4.2.0"].map((version) =>
  frozen(`default-invoice-template-v${version}.temp.html`),
);
const CANCELLATIONS = ["4.0.0", "4.1.4", "4.2.0"].map((version) =>
  frozen(`default-cancellation-receipt-${version}.temp.html`),
);
// The defaults the migrations of 4.6.0 replace and write.
const INVOICE_4_4_1 = frozen("default-invoice-template-v4.4.1.temp.html");
const CURRENT_INVOICE = frozen(
  "default-invoice-template-4.6-without-empty-details.temp.html",
);
const CURRENT_CANCELLATION = frozen(
  "default-cancellation-receipt-4.6-partial-refund.temp.html",
);

const matches = (value, condition) =>
  condition && typeof condition === "object" && "$in" in condition
    ? condition.$in.includes(value)
    : value === condition;

/**
 * Tenants and further collections in memory, with the few operations of
 * the Tenant model and of the driver the migration uses.
 */
function fakeConnection(tenants) {
  const docs = tenants.map((templates, i) => ({ id: `t${i}`, ...templates }));
  const hits = (filter) =>
    docs.filter((doc) =>
      Object.entries(filter).every(([field, condition]) =>
        matches(doc[field], condition),
      ),
    );
  const Tenant = {
    find: (filter) => ({
      lean: async () => hits(filter).map((doc) => ({ ...doc })),
    }),
    updateMany: async (filter, update) => {
      hits(filter).forEach((doc) => Object.assign(doc, update.$set));
    },
    updateOne: async (filter, update) => {
      const [doc] = hits(filter);
      if (doc) Object.assign(doc, update.$set);
      return { matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
    },
  };

  const collections = new Map();
  const collection = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    const rows = collections.get(name);
    return {
      updateOne: async ({ _id }, update) => {
        const row = rows.get(_id) ?? { _id };
        for (const [field, value] of Object.entries(update.$addToSet ?? {})) {
          const added = value?.$each ?? [value];
          row[field] = [...new Set([...(row[field] ?? []), ...added])];
        }
        for (const [field, value] of Object.entries(update.$pull ?? {})) {
          row[field] = (row[field] ?? []).filter((entry) => entry !== value);
        }
        rows.set(_id, row);
      },
      find: () => ({ toArray: async () => [...rows.values()] }),
      deleteMany: async () => rows.clear(),
    };
  };

  return {
    tenants: docs,
    connection: {
      model: (name) => ({ Tenant })[name],
      db: { collection },
    },
  };
}

describe("18-12-2026-update-older-unchanged-templates migration", () => {
  it("writes fixed copies that equal today's defaults", () => {
    const templates = "src/commons/pdf-service/templates";
    assert.strictEqual(
      CURRENT_INVOICE,
      read(`${templates}/default-invoice-template.temp.html`),
    );
    assert.strictEqual(
      CURRENT_CANCELLATION,
      read(`${templates}/default-cancellation-receipt.temp.html`),
    );
  });

  it("starts from invoices that always print bank account and location", () => {
    for (const invoice of INVOICES) {
      assert.match(invoice, /IBAN: \{\{ iban \}\}/);
    }
    for (const invoice of INVOICES.slice(1)) {
      assert.match(invoice, /\{\{location\}\}, \{\{(invoice|booking)Date\}\}/);
    }
    assert.doesNotMatch(CURRENT_INVOICE, /IBAN: \{\{ iban \}\}/);
  });

  it("replaces an unchanged copy of every older default invoice", async () => {
    const { tenants, connection } = fakeConnection(
      INVOICES.map((invoiceTemplate) => ({ invoiceTemplate })),
    );

    await migration.up(connection);

    assert.deepStrictEqual(
      tenants.map((t) => t.invoiceTemplate),
      INVOICES.map(() => CURRENT_INVOICE),
    );
  });

  it("replaces an unchanged copy of every older default cancellation receipt", async () => {
    const { tenants, connection } = fakeConnection(
      CANCELLATIONS.map((cancellationTemplate) => ({ cancellationTemplate })),
    );

    await migration.up(connection);

    assert.deepStrictEqual(
      tenants.map((t) => t.cancellationTemplate),
      CANCELLATIONS.map(() => CURRENT_CANCELLATION),
    );
  });

  it("keeps a template the tenant changed, and an empty one", async () => {
    const invoice = INVOICES[3].replace("Rechnung", "Unsere Rechnung");
    const cancellation = CANCELLATIONS[2].replace("Storno", "Unser Storno");
    assert.notStrictEqual(invoice, INVOICES[3]);
    assert.notStrictEqual(cancellation, CANCELLATIONS[2]);
    const { tenants, connection } = fakeConnection([
      { invoiceTemplate: invoice, cancellationTemplate: cancellation },
      { invoiceTemplate: "", cancellationTemplate: "" },
    ]);

    await migration.up(connection);

    assert.deepStrictEqual(
      tenants.map(({ invoiceTemplate, cancellationTemplate }) => [
        invoiceTemplate,
        cancellationTemplate,
      ]),
      [
        [invoice, cancellation],
        ["", ""],
      ],
    );
  });

  it("gives the same result when run twice, and down puts every older copy back", async () => {
    const before = [
      ...INVOICES.map((invoiceTemplate) => ({ invoiceTemplate })),
      ...CANCELLATIONS.map((cancellationTemplate) => ({
        cancellationTemplate,
      })),
      { invoiceTemplate: INVOICES[3], cancellationTemplate: CANCELLATIONS[0] },
    ];
    const { tenants, connection } = fakeConnection(before);

    await migration.up(connection);
    const once = tenants.map((t) => ({ ...t }));
    await migration.up(connection);

    assert.deepStrictEqual(tenants, once);

    await migration.down(connection);

    assert.deepStrictEqual(
      tenants,
      before.map((templates, i) => ({ id: `t${i}`, ...templates })),
    );
  });

  it("leaves on down the copies it did not replace", async () => {
    // A copy of 4.4.1 the migration of 4.6.0 brought up to today's default,
    // a copy of today's default from a tenant created in 4.6, and one the
    // tenant changed after `up`.
    const { tenants, connection } = fakeConnection([
      { invoiceTemplate: INVOICE_4_4_1 },
      { invoiceTemplate: CURRENT_INVOICE },
      { invoiceTemplate: INVOICES[0] },
    ]);
    await require("../migrations/scripts/10-12-2026-update-unchanged-invoice-template").up(
      connection,
    );
    await migration.up(connection);
    const changed = CURRENT_INVOICE.replace("Rechnung", "Unsere Rechnung");
    tenants[2].invoiceTemplate = changed;

    await migration.down(connection);

    assert.deepStrictEqual(
      tenants.map((t) => t.invoiceTemplate),
      [CURRENT_INVOICE, CURRENT_INVOICE, changed],
    );
  });

  it("leaves on down a copy the tenant changed while up ran (ECCdigital/tickets#1762)", async () => {
    const { tenants, connection } = fakeConnection([
      { invoiceTemplate: INVOICES[0] },
    ]);
    // The tenant saves its own template between the selection of `up` and
    // its write, which therefore leaves the copy alone.
    const Tenant = connection.model("Tenant");
    const find = Tenant.find;
    const own = INVOICES[0].replace("Rechnung", "Unsere Rechnung");
    Tenant.find = (filter) => ({
      lean: async () => {
        const found = await find(filter).lean();
        if (found.length > 0) tenants[0].invoiceTemplate = own;
        return found;
      },
    });

    await migration.up(connection);
    assert.strictEqual(tenants[0].invoiceTemplate, own);

    // Later the tenant chooses today's default; a late `down` keeps it.
    tenants[0].invoiceTemplate = CURRENT_INVOICE;
    await migration.down(connection);

    assert.strictEqual(tenants[0].invoiceTemplate, CURRENT_INVOICE);
  });

  it("is named after its file", () => {
    assert.strictEqual(
      migration.name,
      "18-12-2026-update-older-unchanged-templates",
    );
  });
});

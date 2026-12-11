/**
 * The migration that brings a tenant's unchanged copy of the default
 * cancellation template up to the default that names the amount paid on a
 * partial refund (ECCdigital/tickets#1604). A copy the tenant changed stays.
 * Runs over an in-memory Tenant model, no database.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const migration = require("../migrations/scripts/10-12-2026-cancellation-template-partial-refund");

const read = (relative) =>
  fs.readFileSync(path.join(__dirname, "..", relative), "utf8");

// The fixed copy of the new default the migration writes.
const CURRENT = read(
  "migrations/lib/templates/default-cancellation-receipt-4.6-partial-refund.temp.html",
);
const DEFAULT_4_4 = read(
  "migrations/lib/templates/default-cancellation-receipt-4.4.temp.html",
);
const DEFAULT_4_5 = read(
  "migrations/lib/templates/default-cancellation-receipt-4.5.temp.html",
);
const DEFAULT_4_6_BEFORE = read(
  "migrations/lib/templates/default-cancellation-receipt-4.6-series-paid-in-part.temp.html",
);

/** A Tenant model over `tenants` that answers `updateMany` by one field. */
function tenantModel(tenants) {
  const matches = (value, condition) =>
    condition && typeof condition === "object" && "$in" in condition
      ? condition.$in.includes(value)
      : value === condition;

  return {
    tenants,
    async updateMany(filter, update) {
      const [[field, condition]] = Object.entries(filter);
      let modifiedCount = 0;
      for (const tenant of tenants) {
        if (matches(tenant[field], condition)) {
          Object.assign(tenant, update.$set);
          modifiedCount += 1;
        }
      }
      return { modifiedCount };
    },
  };
}

const fakeMongoose = (Tenant) => ({
  model: (name) => {
    assert.strictEqual(name, "Tenant");
    return Tenant;
  },
});

describe("10-12-2026-cancellation-template-partial-refund migration", () => {
  it("writes a fixed copy that equals today's default", () => {
    assert.strictEqual(
      CURRENT,
      read(
        "src/commons/pdf-service/templates/default-cancellation-receipt.temp.html",
      ),
    );
  });

  it("brings the unchanged default of 4.5 and of 4.6 before the fix up to the current default", async () => {
    const Tenant = tenantModel([
      { id: "from-4-5", cancellationTemplate: DEFAULT_4_5 },
      { id: "from-4-6", cancellationTemplate: DEFAULT_4_6_BEFORE },
    ]);

    await migration.up(fakeMongoose(Tenant));

    assert.strictEqual(Tenant.tenants[0].cancellationTemplate, CURRENT);
    assert.strictEqual(Tenant.tenants[1].cancellationTemplate, CURRENT);
    assert.match(CURRENT, /Von dem gezahlten Betrag in Höhe von/);
  });

  it("brings the unchanged default of 4.4.1 to 4.4.4 up to the current default", async () => {
    assert.match(
      DEFAULT_4_4,
      /Der bereits gezahlte Betrag in Höhe von <strong>\{\{refundAmount\}\}<\/strong> wird Ihnen erstattet/,
    );
    const Tenant = tenantModel([
      { id: "from-4-4", cancellationTemplate: DEFAULT_4_4 },
    ]);

    await migration.up(fakeMongoose(Tenant));

    assert.strictEqual(Tenant.tenants[0].cancellationTemplate, CURRENT);
  });

  it("keeps a template the tenant changed, an empty one and the current default", async () => {
    const changed = DEFAULT_4_5.replace(
      "Sehr geehrte Damen und Herren",
      "Liebe Kundin, lieber Kunde",
    );
    const Tenant = tenantModel([
      { id: "changed", cancellationTemplate: changed },
      { id: "empty", cancellationTemplate: "" },
      { id: "current", cancellationTemplate: CURRENT },
    ]);

    await migration.up(fakeMongoose(Tenant));

    assert.deepStrictEqual(
      Tenant.tenants.map((tenant) => tenant.cancellationTemplate),
      [changed, "", CURRENT],
    );
  });

  it("puts the default before the fix back on down, a changed template stays", async () => {
    const Tenant = tenantModel([
      { id: "current", cancellationTemplate: CURRENT },
      { id: "custom", cancellationTemplate: "<p>Eigene Vorlage</p>" },
    ]);

    await migration.down(fakeMongoose(Tenant));

    assert.strictEqual(
      Tenant.tenants[0].cancellationTemplate,
      DEFAULT_4_6_BEFORE,
    );
    assert.strictEqual(
      Tenant.tenants[1].cancellationTemplate,
      "<p>Eigene Vorlage</p>",
    );
  });
});

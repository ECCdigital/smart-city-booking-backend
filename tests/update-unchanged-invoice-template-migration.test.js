const assert = require("assert");
const fs = require("fs");
const path = require("path");
const migration = require("../migrations/scripts/10-12-2026-update-unchanged-invoice-template");

const read = (relative) =>
  fs.readFileSync(path.join(__dirname, "..", relative), "utf8");

// The copy every tenant created from v4.4.1 on stores, and the fixed copy
// of the new default the migration writes.
const PREVIOUS = read(
  "migrations/lib/templates/default-invoice-template-v4.4.1.temp.html",
);
const CURRENT = read(
  "migrations/lib/templates/default-invoice-template-4.6-without-empty-details.temp.html",
);

/** Tenants in memory, matched by `updateMany` on equal field values. */
function fakeTenants(templates) {
  const docs = templates.map((invoiceTemplate, i) => ({
    id: `t${i}`,
    invoiceTemplate,
  }));
  const Tenant = {
    updateMany: async (filter, update) => {
      const hits = docs.filter((doc) =>
        Object.entries(filter).every(([field, value]) => doc[field] === value),
      );
      hits.forEach((doc) => Object.assign(doc, update.$set));
      return { modifiedCount: hits.length };
    },
  };
  return { docs, mongoose: { model: (name) => ({ Tenant })[name] } };
}

describe("10-12-2026-update-unchanged-invoice-template migration", () => {
  it("writes a fixed copy that equals today's default", () => {
    assert.strictEqual(
      CURRENT,
      read(
        "src/commons/pdf-service/templates/default-invoice-template.temp.html",
      ),
    );
  });

  it("starts from the default with the payment period always printed", () => {
    assert.ok(
      PREVIOUS.includes("innerhalb von {{daysUntilPaymentDue}} Tagen mit dem"),
    );
    assert.ok(CURRENT.includes("{{#if daysUntilPaymentDue}}"));
  });

  it("replaces an unchanged copy of the previous default with the current one", async () => {
    const { docs, mongoose } = fakeTenants([PREVIOUS]);

    await migration.up(mongoose);

    assert.strictEqual(docs[0].invoiceTemplate, CURRENT);
  });

  it("keeps a template the tenant changed, and an empty one", async () => {
    const changed = PREVIOUS.replace("Ihre Rechnung", "Unsere Rechnung");
    const { docs, mongoose } = fakeTenants([changed, ""]);

    await migration.up(mongoose);

    assert.strictEqual(docs[0].invoiceTemplate, changed);
    assert.strictEqual(docs[1].invoiceTemplate, "");
  });

  it("is a no-op the second time", async () => {
    const { docs, mongoose } = fakeTenants([PREVIOUS]);

    await migration.up(mongoose);
    await migration.up(mongoose);

    assert.strictEqual(docs[0].invoiceTemplate, CURRENT);
  });

  it("goes back to the previous default only where the current one is unchanged", async () => {
    const changed = CURRENT.replace("Ihre Rechnung", "Unsere Rechnung");
    const { docs, mongoose } = fakeTenants([CURRENT, changed]);

    await migration.down(mongoose);

    assert.strictEqual(docs[0].invoiceTemplate, PREVIOUS);
    assert.strictEqual(docs[1].invoiceTemplate, changed);
  });

  it("is named after its file", () => {
    assert.strictEqual(
      migration.name,
      "10-12-2026-update-unchanged-invoice-template",
    );
  });
});

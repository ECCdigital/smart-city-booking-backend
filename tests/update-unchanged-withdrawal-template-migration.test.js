/**
 * The migration that brings a tenant's unchanged copy of the default
 * withdrawal template up to the default that names the reduction of an
 * aggregated invoice (ECCdigital/tickets#1730). A copy the tenant changed
 * stays. Runs over an in-memory Tenant model, no database.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const migration = require("../migrations/scripts/17-12-2026-update-unchanged-withdrawal-template");

const read = (relative) =>
  fs.readFileSync(path.join(__dirname, "..", relative), "utf8");

// The defaults a tenant may have stored at its creation, and the fixed copy
// of the new default the migration writes.
const [DEFAULT_4_4_0, DEFAULT_4_4_1, DEFAULT_4_6_0, CURRENT] = [
  "4.4.0",
  "4.4.1",
  "4.6.0",
  "4.6-invoice-reduced",
].map((version) =>
  read(
    `migrations/lib/templates/default-withdrawal-receipt-${version}.temp.html`,
  ),
);

/** Tenants in memory, matched by `updateMany` on one value or `$in`. */
function fakeTenants(templates) {
  const docs = templates.map((withdrawalTemplate) => ({ withdrawalTemplate }));
  const Tenant = {
    updateMany: async (filter, update) => {
      const hits = docs.filter((doc) =>
        Object.entries(filter).every(([field, condition]) =>
          condition.$in
            ? condition.$in.includes(doc[field])
            : doc[field] === condition,
        ),
      );
      hits.forEach((doc) => Object.assign(doc, update.$set));
    },
  };
  return {
    stored: () => docs.map((doc) => doc.withdrawalTemplate),
    mongoose: { model: (name) => ({ Tenant })[name] },
  };
}

describe("17-12-2026-update-unchanged-withdrawal-template migration", () => {
  it("writes a fixed copy that equals today's default", () => {
    assert.strictEqual(
      CURRENT,
      read(
        "src/commons/pdf-service/templates/default-withdrawal-receipt.temp.html",
      ),
    );
  });

  it("replaces an unchanged copy of every default shipped before, also when run twice", async () => {
    const { stored, mongoose } = fakeTenants([
      DEFAULT_4_4_0,
      DEFAULT_4_4_1,
      DEFAULT_4_6_0,
    ]);

    await migration.up(mongoose);
    await migration.up(mongoose);

    assert.deepStrictEqual(stored(), [CURRENT, CURRENT, CURRENT]);
    assert.match(CURRENT, /verringert sich damit um/);
  });

  it("keeps a template the tenant changed, and an empty one", async () => {
    const changed = DEFAULT_4_6_0.replace(
      "Sehr geehrte Damen und Herren",
      "Liebe Kundin, lieber Kunde",
    );
    const { stored, mongoose } = fakeTenants([changed, ""]);

    await migration.up(mongoose);

    assert.deepStrictEqual(stored(), [changed, ""]);
  });

  it("puts the default of 4.6.0 back on down, a changed template stays", async () => {
    const { stored, mongoose } = fakeTenants([CURRENT, "<p>Eigene</p>"]);

    await migration.down(mongoose);

    assert.deepStrictEqual(stored(), [DEFAULT_4_6_0, "<p>Eigene</p>"]);
  });

  it("is named after its file", () => {
    assert.strictEqual(
      migration.name,
      "17-12-2026-update-unchanged-withdrawal-template",
    );
  });
});

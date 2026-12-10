/**
 * The migration that gives bookables and events the catalog switch
 *: every offer takes the value of `isPublic`,
 * so every list looks as before, and a second run changes nothing.
 */

const { expect } = require("chai");

const migration = require("../migrations/scripts/03-12-2026-add-is-listed-in-catalog");

/** Matches the two filters the migration writes with. */
function matches(doc, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (value && typeof value === "object" && "$exists" in value) {
      return key in doc === value.$exists;
    }
    return doc[key] === value;
  });
}

/** A connection whose models hold their documents in memory. */
function fakeConnection(collections) {
  const model = (docs) => ({
    async updateMany(filter, update) {
      for (const doc of docs.filter((d) => matches(d, filter))) {
        Object.assign(doc, update.$set ?? {});
        for (const key of Object.keys(update.$unset ?? {})) delete doc[key];
      }
    },
  });
  const models = Object.fromEntries(
    Object.entries(collections).map(([name, docs]) => [name, model(docs)]),
  );
  return { model: (name) => models[name] };
}

describe("migration 03-12-2026-add-is-listed-in-catalog", function () {
  const fresh = () => ({
    Bookable: [
      { id: "b-public", isPublic: true },
      { id: "b-hidden", isPublic: false },
      { id: "b-legacy" },
    ],
    Event: [
      { id: "e-public", isPublic: true },
      { id: "e-hidden", isPublic: false },
    ],
  });

  it("gives every offer the value of isPublic: true for true, false else", async function () {
    const data = fresh();
    await migration.up(fakeConnection(data));

    expect(data.Bookable.map((d) => d.isListedInCatalog)).to.deep.equal([
      true,
      false,
      false,
    ]);
    expect(data.Event.map((d) => d.isListedInCatalog)).to.deep.equal([
      true,
      false,
    ]);
  });

  it("changes nothing on a second run, a switch set since included", async function () {
    const data = fresh();
    const connection = fakeConnection(data);
    await migration.up(connection);
    data.Bookable[0].isListedInCatalog = false;
    data.Bookable[1].isListedInCatalog = true;
    const before = JSON.stringify(data);

    await migration.up(connection);

    expect(JSON.stringify(data)).to.equal(before);
  });

  it("takes the switch away again on the way down", async function () {
    const data = fresh();
    const connection = fakeConnection(data);
    await migration.up(connection);
    await migration.down(connection);

    expect(
      [...data.Bookable, ...data.Event].some((d) => "isListedInCatalog" in d),
    ).to.equal(false);
  });
});

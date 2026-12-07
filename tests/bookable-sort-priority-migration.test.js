/**
 * The migration that gives every bookable its sort priority
 * (ECCdigital/tickets#1519): `up` sets 50 where the field is missing and
 * keeps a value that is there, `down` removes the field. Runs over a stubbed
 * model that keeps the documents in memory, no database.
 */

const { expect } = require("chai");

const migration = require("../migrations/scripts/07-12-2026-add-bookable-sort-priority");

/**
 * A Bookable model over the given documents. `updateMany` understands what
 * a backfill asks: an empty filter or `{ <field>: { $exists: <bool> } }`,
 * and `$set` / `$unset`.
 */
function bookableModel(docs) {
  const matches = (doc, filter) =>
    Object.entries(filter).every(([field, condition]) =>
      condition && typeof condition === "object" && "$exists" in condition
        ? field in doc === condition.$exists
        : doc[field] === condition,
    );

  return {
    docs,
    async updateMany(filter, update) {
      let modifiedCount = 0;
      for (const doc of docs.filter((d) => matches(d, filter))) {
        Object.assign(doc, update.$set || {});
        for (const field of Object.keys(update.$unset || {})) {
          delete doc[field];
        }
        modifiedCount += 1;
      }
      return { modifiedCount };
    },
  };
}

const fakeMongoose = (Bookable) => ({
  model: (name) => ({ Bookable })[name],
});

/** Two bookables from before the field, one that already carries 70. */
const threeBookables = () => [
  { _id: "a", id: "ohne-1", tenantId: "t1" },
  { _id: "b", id: "ohne-2", tenantId: "t2" },
  { _id: "c", id: "mit-70", tenantId: "t1", sortPriority: 70 },
];

describe("07-12-2026-add-bookable-sort-priority migration", function () {
  it("up sets 50 on the bookables without the field and keeps 70", async function () {
    const Bookable = bookableModel(threeBookables());

    await migration.up(fakeMongoose(Bookable));

    expect(
      Bookable.docs.map(({ id, sortPriority }) => [id, sortPriority]),
    ).to.deep.equal([
      ["ohne-1", 50],
      ["ohne-2", 50],
      ["mit-70", 70],
    ]);
  });

  it("up is a no-op the second time", async function () {
    const Bookable = bookableModel(threeBookables());

    await migration.up(fakeMongoose(Bookable));
    Bookable.docs[0].sortPriority = 10;
    await migration.up(fakeMongoose(Bookable));

    expect(Bookable.docs.map((doc) => doc.sortPriority)).to.deep.equal([
      10, 50, 70,
    ]);
  });

  it("down removes the field from every bookable", async function () {
    const Bookable = bookableModel(threeBookables());

    await migration.up(fakeMongoose(Bookable));
    await migration.down(fakeMongoose(Bookable));

    for (const doc of Bookable.docs) {
      expect(doc).not.to.have.property("sortPriority");
    }
  });

  it("is named after its file", function () {
    expect(migration.name).to.equal("07-12-2026-add-bookable-sort-priority");
  });
});

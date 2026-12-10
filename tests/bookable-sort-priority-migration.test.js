/**
 * The migration that gives every bookable its sort priority
 * (ECCdigital/tickets#1519): `up` sets 50 where the field is missing and
 * keeps a value that is there, `down` removes the field. Runs over the
 * in-memory fake mongoose, no database.
 */

const { expect } = require("chai");

const migration = require("../migrations/scripts/07-12-2026-add-bookable-sort-priority");
const { createFakeMongoose } = require("./helpers/fake-mongoose");

/** Two bookables from before the field, one that already carries 70. */
const threeBookables = () =>
  createFakeMongoose({
    Bookable: [
      { _id: "a", id: "ohne-1", tenantId: "t1" },
      { _id: "b", id: "ohne-2", tenantId: "t2" },
      { _id: "c", id: "mit-70", tenantId: "t1", sortPriority: 70 },
    ],
  });

const bookablesOf = (mongoose) => mongoose.model("Bookable").documents;

describe("07-12-2026-add-bookable-sort-priority migration", function () {
  it("up sets 50 on the bookables without the field and keeps 70", async function () {
    const mongoose = threeBookables();

    await migration.up(mongoose);

    expect(
      bookablesOf(mongoose).map(({ id, sortPriority }) => [id, sortPriority]),
    ).to.deep.equal([
      ["ohne-1", 50],
      ["ohne-2", 50],
      ["mit-70", 70],
    ]);
  });

  it("up is a no-op the second time", async function () {
    const mongoose = threeBookables();

    await migration.up(mongoose);
    bookablesOf(mongoose)[0].sortPriority = 10;
    await migration.up(mongoose);

    expect(bookablesOf(mongoose).map((doc) => doc.sortPriority)).to.deep.equal([
      10, 50, 70,
    ]);
  });

  it("down removes the field from every bookable", async function () {
    const mongoose = threeBookables();

    await migration.up(mongoose);
    await migration.down(mongoose);

    for (const doc of bookablesOf(mongoose)) {
      expect(doc).not.to.have.property("sortPriority");
    }
  });

  it("is named after its file", function () {
    expect(migration.name).to.equal("07-12-2026-add-bookable-sort-priority");
  });
});

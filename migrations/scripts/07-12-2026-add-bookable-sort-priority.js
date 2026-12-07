/**
 * Every bookable gets its sort priority (glossary "Sortierpriorität",
 * ECCdigital/tickets#1519, ADR 0005): 50, the default, where the field is
 * missing; a value that is already there stays. The entity reads a missing
 * field as 50 as well, so the order is the same before and after the run.
 * Idempotent: a second run finds no bookable without the field.
 */
const {
  DEFAULT_SORT_PRIORITY,
} = require("../../src/commons/entities/bookable/sort-priority");

module.exports = {
  name: "07-12-2026-add-bookable-sort-priority",

  up: async function (mongoose) {
    const Bookable = mongoose.model("Bookable");

    await Bookable.updateMany(
      { sortPriority: { $exists: false } },
      { $set: { sortPriority: DEFAULT_SORT_PRIORITY } },
    );
  },

  down: async function (mongoose) {
    const Bookable = mongoose.model("Bookable");

    await Bookable.updateMany(
      { sortPriority: { $exists: true } },
      { $unset: { sortPriority: "" } },
    );
  },
};

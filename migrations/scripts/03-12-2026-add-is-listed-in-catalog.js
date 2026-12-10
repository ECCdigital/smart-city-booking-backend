/**
 * The catalog switch of an offer: bookables and
 * events get `isListedInCatalog`, the switch „Im Katalog anzeigen“ beside
 * `isPublic`, which now lists on websites alone. Every offer takes the
 * value `isPublic` had, so after the deploy every list looks as before:
 * `isPublic` true gives true, anything else false. Only an offer without
 * the field is touched, so a second run changes nothing.
 */

const MODELS = ["Bookable", "Event"];

const WITHOUT_SWITCH = { isListedInCatalog: { $exists: false } };

module.exports = {
  name: "03-12-2026-add-is-listed-in-catalog",

  up: async function (mongoose) {
    for (const name of MODELS) {
      const Model = mongoose.model(name);
      // The listed ones first: the second update takes all that remain.
      await Model.updateMany(
        { ...WITHOUT_SWITCH, isPublic: true },
        { $set: { isListedInCatalog: true } },
      );
      await Model.updateMany(WITHOUT_SWITCH, {
        $set: { isListedInCatalog: false },
      });
    }
  },

  down: async function (mongoose) {
    for (const name of MODELS) {
      await mongoose
        .model(name)
        .updateMany({}, { $unset: { isListedInCatalog: "" } });
    }
  },
};

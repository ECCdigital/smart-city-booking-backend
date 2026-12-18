const { readDefaultTemplate } = require("../lib/default-templates");

// A new tenant stores a copy of the default withdrawal template, and the PDF
// service prefers it to the default. Every default so far called an
// aggregated invoice annulled in full also where it covers dates of the
// series that were not withdrawn; a copy still equal to one of them takes
// the new default (ECCdigital/tickets#1730). A changed copy stays.

// As shipped in 4.4.0.
const DEFAULT_4_4_0 = readDefaultTemplate(
  "default-withdrawal-receipt-4.4.0.temp.html",
);
// As shipped in 4.4.1 to 4.5.2.
const DEFAULT_4_4_1 = readDefaultTemplate(
  "default-withdrawal-receipt-4.4.1.temp.html",
);
// As shipped in 4.6.0.
const DEFAULT_4_6_0 = readDefaultTemplate(
  "default-withdrawal-receipt-4.6.0.temp.html",
);
const CURRENT = readDefaultTemplate(
  "default-withdrawal-receipt-4.6-invoice-reduced.temp.html",
);

module.exports = {
  name: "17-12-2026-update-unchanged-withdrawal-template",

  up: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");
    await Tenant.updateMany(
      {
        withdrawalTemplate: {
          $in: [DEFAULT_4_4_0, DEFAULT_4_4_1, DEFAULT_4_6_0],
        },
      },
      { $set: { withdrawalTemplate: CURRENT } },
    );
  },

  // Gives a copy still equal to what `up` wrote the default of 4.6.0,
  // whichever default it had before: which one is not recorded.
  down: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");
    await Tenant.updateMany(
      { withdrawalTemplate: CURRENT },
      { $set: { withdrawalTemplate: DEFAULT_4_6_0 } },
    );
  },
};

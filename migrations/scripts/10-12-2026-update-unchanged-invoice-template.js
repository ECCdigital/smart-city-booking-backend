const { readDefaultTemplate } = require("../lib/default-templates");

// A new tenant stores a copy of the default invoice template, and the PDF
// service prefers it to the default. The default of v4.4.1 to v4.5.1
// printed an empty payment period, bank account and location; a copy still
// equal to it takes the new default (ECCdigital/tickets#1607). A changed
// copy stays, and so does a copy of an older default.
const PREVIOUS = readDefaultTemplate(
  "default-invoice-template-v4.4.1.temp.html",
);
const CURRENT = readDefaultTemplate(
  "default-invoice-template-4.6-without-empty-details.temp.html",
);

module.exports = {
  name: "10-12-2026-update-unchanged-invoice-template",

  up: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");
    await Tenant.updateMany(
      { invoiceTemplate: PREVIOUS },
      { $set: { invoiceTemplate: CURRENT } },
    );
  },

  // Gives the default of v4.4.1 back to a copy still equal to what `up` wrote.
  down: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");
    await Tenant.updateMany(
      { invoiceTemplate: CURRENT },
      { $set: { invoiceTemplate: PREVIOUS } },
    );
  },
};

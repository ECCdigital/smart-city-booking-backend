const fs = require("fs");
const path = require("path");

const read = (relative) =>
  fs.readFileSync(path.join(__dirname, relative), "utf8");

// A new tenant stores a copy of the default invoice template, and the PDF
// service prefers it to the default. The default of v4.4.1 up to here
// printed an empty payment period, bank account and location; a copy still
// equal to it takes the current default. A changed copy stays, and so does
// a copy of an older default.
const PREVIOUS = read(
  "../lib/templates/default-invoice-template-v4.4.1.temp.html",
);
const CURRENT = read(
  "../../src/commons/pdf-service/templates/default-invoice-template.temp.html",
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

  down: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");
    await Tenant.updateMany(
      { invoiceTemplate: CURRENT },
      { $set: { invoiceTemplate: PREVIOUS } },
    );
  },
};

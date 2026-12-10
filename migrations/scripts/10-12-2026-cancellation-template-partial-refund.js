const fs = require("fs");
const path = require("path");

// Every tenant stores its own copy of the default cancellation template
// (tenant creation), and that copy wins over the default. A copy that still
// equals a previous default exactly was never changed by the tenant, so it
// takes the current default, which names the amount paid on a partial refund
// (ECCdigital/tickets#1604). A changed copy stays as it is.
const read = (file) => fs.readFileSync(file, "utf8");

const CURRENT_DEFAULT = path.join(
  __dirname,
  "../../src/commons/pdf-service/templates/default-cancellation-receipt.temp.html",
);
// As shipped in 4.5.0 and 4.5.1.
const DEFAULT_4_5 = path.join(
  __dirname,
  "../lib/templates/default-cancellation-receipt-4.5.temp.html",
);
// 4.6 before this fix, with the wording of a series paid in part.
const DEFAULT_4_6_BEFORE = path.join(
  __dirname,
  "../lib/templates/default-cancellation-receipt-4.6-series-paid-in-part.temp.html",
);

module.exports = {
  name: "10-12-2026-cancellation-template-partial-refund",

  up: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");

    await Tenant.updateMany(
      {
        cancellationTemplate: {
          $in: [read(DEFAULT_4_5), read(DEFAULT_4_6_BEFORE)],
        },
      },
      { $set: { cancellationTemplate: read(CURRENT_DEFAULT) } },
    );
  },

  down: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");

    await Tenant.updateMany(
      { cancellationTemplate: read(CURRENT_DEFAULT) },
      { $set: { cancellationTemplate: read(DEFAULT_4_6_BEFORE) } },
    );
  },
};

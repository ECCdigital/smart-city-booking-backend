const { readDefaultTemplate } = require("../lib/default-templates");

// Every tenant stores its own copy of the default cancellation template
// (tenant creation), and that copy wins over the default. A copy that still
// equals a previous default exactly was never changed by the tenant, so it
// takes the new default, which names the amount paid on a partial refund
// (ECCdigital/tickets#1604). A changed copy stays as it is.

// As shipped in 4.4.1 to 4.4.4, with the same wrong sentence.
const DEFAULT_4_4 = readDefaultTemplate(
  "default-cancellation-receipt-4.4.temp.html",
);
// As shipped in 4.5.0 and 4.5.1.
const DEFAULT_4_5 = readDefaultTemplate(
  "default-cancellation-receipt-4.5.temp.html",
);
// 4.6 before this fix, with the wording of a series paid in part.
const DEFAULT_4_6_BEFORE = readDefaultTemplate(
  "default-cancellation-receipt-4.6-series-paid-in-part.temp.html",
);
const CURRENT = readDefaultTemplate(
  "default-cancellation-receipt-4.6-partial-refund.temp.html",
);

module.exports = {
  name: "10-12-2026-cancellation-template-partial-refund",

  up: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");

    await Tenant.updateMany(
      {
        cancellationTemplate: {
          $in: [DEFAULT_4_4, DEFAULT_4_5, DEFAULT_4_6_BEFORE],
        },
      },
      { $set: { cancellationTemplate: CURRENT } },
    );
  },

  // Gives every copy still equal to what `up` wrote the default of 4.6
  // before this fix, whichever default (4.4, 4.5 or 4.6) it had before `up`:
  // which one is not recorded, so `down` sets this one defined default. A
  // changed copy stays as it is.
  down: async function (mongoose) {
    const Tenant = mongoose.model("Tenant");

    await Tenant.updateMany(
      { cancellationTemplate: CURRENT },
      { $set: { cancellationTemplate: DEFAULT_4_6_BEFORE } },
    );
  },
};

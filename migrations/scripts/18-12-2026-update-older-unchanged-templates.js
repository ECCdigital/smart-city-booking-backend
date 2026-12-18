const { readDefaultTemplate } = require("../lib/default-templates");

// The migrations of 4.6.0 brought only copies of the defaults from 4.4.1 on
// up to the new default invoice and cancellation receipt. A tenant still
// holding an unchanged copy of an older default printed empty lines for
// bank account and location (ECCdigital/tickets#1762); such a copy takes
// today's default too. A changed copy stays.

// Per field the older defaults, by the release that shipped them first, and
// the default the copy takes. Tenants from before 3.2.0 hold no copy of the
// invoice; 2.10.0 was still the default of 3.2.0 to 3.2.2.
const TEMPLATES = {
  invoiceTemplate: {
    older: {
      "2.10.0": "default-invoice-template-v2.10.0.temp.html",
      "3.2.3": "default-invoice-template-v3.2.3.temp.html",
      "4.1.4": "default-invoice-template-v4.1.4.temp.html",
      "4.2.0": "default-invoice-template-v4.2.0.temp.html",
    },
    current: "default-invoice-template-4.6-without-empty-details.temp.html",
  },
  cancellationTemplate: {
    older: {
      "4.0.0": "default-cancellation-receipt-4.0.0.temp.html",
      "4.1.4": "default-cancellation-receipt-4.1.4.temp.html",
      "4.2.0": "default-cancellation-receipt-4.2.0.temp.html",
    },
    current: "default-cancellation-receipt-4.6-partial-refund.temp.html",
  },
};

// Which tenant's copy `up` replaced, one row per field and older default
// (`_id` "<field>:<release>", `tenantIds`), so that `down` gives each copy
// back the default it had: the template alone cannot tell, as the
// migrations of 4.6.0 wrote the same default, and a tenant may choose
// today's default itself. Only a tenant whose copy the guarded write did
// change stays recorded.
const REPLACED = "migrationreplacedtemplates";

module.exports = {
  name: "18-12-2026-update-older-unchanged-templates",

  up: async function (connection) {
    const Tenant = connection.model("Tenant");
    const replaced = connection.db.collection(REPLACED);

    for (const [field, { older, current }] of Object.entries(TEMPLATES)) {
      const CURRENT = readDefaultTemplate(current);
      for (const [release, file] of Object.entries(older)) {
        const PREVIOUS = readDefaultTemplate(file);
        const tenantIds = (
          await Tenant.find({ [field]: PREVIOUS }, { id: 1 }).lean()
        ).map((tenant) => tenant.id);
        const _id = `${field}:${release}`;

        for (const tenantId of tenantIds) {
          // Recorded first: a run that stops in between finds the tenant
          // again. A copy the tenant changed since the selection is left
          // alone by the guarded write and taken off the record again.
          await replaced.updateOne(
            { _id },
            { $addToSet: { tenantIds: tenantId } },
            { upsert: true },
          );
          const { modifiedCount } = await Tenant.updateOne(
            { id: tenantId, [field]: PREVIOUS },
            { $set: { [field]: CURRENT } },
          );
          if (modifiedCount === 0) {
            await replaced.updateOne(
              { _id },
              { $pull: { tenantIds: tenantId } },
            );
          }
        }
      }
    }
  },

  // Gives every copy `up` replaced and the tenant did not change since the
  // older default it had. A copy of 4.4.1 or later that the migrations of
  // 4.6.0 replaced stays: their own `down` gives it back.
  down: async function (connection) {
    const Tenant = connection.model("Tenant");
    const replaced = connection.db.collection(REPLACED);

    for (const { _id, tenantIds } of await replaced.find({}).toArray()) {
      const [field, release] = _id.split(":");
      const { older, current } = TEMPLATES[field] ?? {};
      if (!older?.[release]) continue;

      await Tenant.updateMany(
        { id: { $in: tenantIds }, [field]: readDefaultTemplate(current) },
        { $set: { [field]: readDefaultTemplate(older[release]) } },
      );
    }
    await replaced.deleteMany({});
  },
};

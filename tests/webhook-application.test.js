/**
 * The webhook application of a tenant (glossary "Webhook"): what may be
 * stored, where it may point, and that its secret is write only.
 */

const assert = require("assert");
const dns = require("dns");
const sinon = require("sinon");

process.env.CRYPTO_SECRET =
  process.env.CRYPTO_SECRET || "0123456789abcdef0123456789abcdef";

const ApplicationFactory = require("../src/commons/entities/application/applicationFactory");
const WebhookApplication = require("../src/commons/entities/application/webhookApplication");
const StoredSecretService = require("../src/commons/services/stored-secret-service");
const { STORED_SECRET } = StoredSecretService;
const {
  TenantEncryptionService,
} = require("../src/commons/services/encryptionService");
const {
  assertWebhookApplications,
} = require("../src/commons/services/domain-event/webhook-application-validation");
const {
  domainEventCatalogue,
} = require("../src/commons/services/domain-event/domain-event-catalogue");
const {
  targetRefusal,
  isPublicAddress,
  publicLookup,
} = require("../src/commons/services/domain-event/webhook-target");
const {
  TenantController,
} = require("../src/platform/api/controllers/tenant-controller");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const MediaReferenceGuard = require("../src/commons/services/media/media-reference-guard");
const Tenant = require("../src/commons/entities/tenant/tenant");

const SECRET = "whsec-0123456789abcdef";

const webhook = (overrides = {}) => ({
  type: "webhook",
  id: "portal",
  active: true,
  title: "Portal",
  url: "https://portal.example.org/hooks/booking",
  secret: SECRET,
  events: ["booking.*"],
  ...overrides,
});

function refusalOf(applications) {
  try {
    assertWebhookApplications(applications);
  } catch (err) {
    return err;
  }
  return null;
}

describe("webhook application", function () {
  afterEach(function () {
    sinon.restore();
    delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
  });

  it("is an application type of its own", function () {
    const application = ApplicationFactory.create(webhook());

    assert.ok(application instanceof WebhookApplication);
    assert.deepStrictEqual(
      { ...application },
      {
        type: "webhook",
        id: "portal",
        active: true,
        title: "Portal",
        url: "https://portal.example.org/hooks/booking",
        secret: SECRET,
        events: ["booking.*"],
      },
    );
  });

  it("is inactive and subscribes to nothing unless told", function () {
    const application = new WebhookApplication({ id: "portal" });

    assert.strictEqual(application.active, false);
    assert.deepStrictEqual(application.events, []);
    assert.strictEqual(application.secret, null);
  });

  describe("the secret", function () {
    it("is stored encrypted and read back", function () {
      const tenant = { applications: [webhook()] };

      TenantEncryptionService.encrypt(tenant);
      const stored = JSON.stringify(tenant);
      assert.ok(!stored.includes(SECRET), "the secret is stored in plain text");
      assert.deepStrictEqual(Object.keys(tenant.applications[0].secret), [
        "iv",
        "data",
      ]);

      TenantEncryptionService.decrypt(tenant);
      assert.strictEqual(tenant.applications[0].secret, SECRET);
    });

    it("never goes out: the answer carries the marker", function () {
      const answer = StoredSecretService.mask({ applications: [webhook()] });

      assert.ok(!JSON.stringify(answer).includes(SECRET));
      assert.strictEqual(answer.applications[0].secret, STORED_SECRET);
      assert.strictEqual(answer.applications[0].url, webhook().url);
    });

    it("is kept where a save hands the marker back for the same address", function () {
      const next = {
        applications: [webhook({ secret: STORED_SECRET, events: ["*"] })],
      };

      StoredSecretService.restore({ applications: [webhook()] }, next);

      assert.strictEqual(next.applications[0].secret, SECRET);
    });

    it("is not kept for another address", function () {
      const next = {
        applications: [
          webhook({
            secret: STORED_SECRET,
            url: "https://elsewhere.example.net/hooks",
          }),
        ],
      };

      assert.throws(
        () => StoredSecretService.restore({ applications: [webhook()] }, next),
        (err) =>
          err.code === "secret_required" &&
          err.params.missing[0].field === "secret" &&
          err.params.missing[0].reason === "url_changed",
      );
    });
  });

  describe("validation", function () {
    it("accepts a webhook and leaves other applications alone", function () {
      assert.strictEqual(
        refusalOf([
          webhook(),
          webhook({ id: "erp", events: ["*"] }),
          webhook({ id: "exact", events: ["booking.committed"] }),
          { type: "payment", id: "invoice" },
          { type: "access", id: "nuki", url: "not a url" },
        ]),
        null,
      );
      assert.strictEqual(refusalOf(undefined), null);
    });

    const refused = [
      [
        "a pattern outside the catalogue",
        { events: ["bookable.*"] },
        "events",
        "unknown_pattern",
      ],
      [
        "an undeclared type",
        { events: ["booking.*", "booking.exploded"] },
        "events",
        "unknown_pattern",
      ],
      ["no pattern", { events: [] }, "events", "events_required"],
      [
        "patterns that are no list",
        { events: "booking.*" },
        "events",
        "events_required",
      ],
      [
        "an http address",
        { url: "http://portal.example.org/hooks" },
        "url",
        "https_required",
      ],
      [
        "a loopback address",
        { url: "https://127.0.0.1/hooks" },
        "url",
        "private_address",
      ],
      [
        "a private address",
        { url: "https://10.1.2.3/hooks" },
        "url",
        "private_address",
      ],
      [
        "localhost",
        { url: "https://localhost/hooks" },
        "url",
        "private_address",
      ],
      [
        "credentials in the address",
        { url: "https://user:pass@portal.example.org/" },
        "url",
        "credentials_not_allowed",
      ],
      ["no address", { url: "" }, "url", "invalid_url"],
      [
        "another scheme",
        { url: "ftp://portal.example.org/" },
        "url",
        "invalid_url",
      ],
      ["a short secret", { secret: "short" }, "secret", "secret_length"],
      ["no secret", { secret: null }, "secret", "secret_length"],
      [
        "a marker that stands for no stored secret",
        { secret: STORED_SECRET },
        "secret",
        "secret_required",
      ],
      ["an id with a space", { id: "my hook" }, "id", "invalid_id"],
      ["no id", { id: "" }, "id", "invalid_id"],
    ];

    for (const [name, overrides, field, reason] of refused) {
      it(`refuses ${name}`, function () {
        const err = refusalOf([webhook(overrides)]);

        assert.strictEqual(err?.code, "invalid_webhook_application");
        assert.strictEqual(err.statusCode, 400);
        assert.strictEqual(err.params.field, field);
        assert.strictEqual(err.params.reason, reason);
      });
    }

    it("names the pattern it refuses", function () {
      const err = refusalOf([webhook({ events: ["booking.exploded"] })]);

      assert.deepStrictEqual(err.params, {
        id: "portal",
        field: "events",
        reason: "unknown_pattern",
        pattern: "booking.exploded",
      });
    });

    it("refuses the id of an application the platform looks up by it", function () {
      for (const id of [
        "invoice",
        "ePayBL",
        "pmPayment",
        "giroCockpit",
        "nuki",
        "salto-ks",
        "ifbs",
        "pareva",
        "keycloak",
      ]) {
        const err = refusalOf([webhook({ id })]);

        assert.strictEqual(err?.code, "invalid_webhook_application", id);
        assert.deepStrictEqual(err.params, {
          id,
          field: "id",
          reason: "id_reserved",
        });
      }
    });

    it("refuses an id another application of the tenant has", function () {
      const err = refusalOf([
        { type: "access", id: "portal" },
        webhook({ id: "portal" }),
      ]);

      assert.strictEqual(err.params.reason, "id_not_unique");
    });
  });

  describe("the address", function () {
    it("is public for addresses out in the world only", function () {
      for (const address of ["93.184.216.34", "2606:2800:220:1::1"]) {
        assert.strictEqual(isPublicAddress(address), true, address);
      }
      for (const address of [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",
        "0.0.0.0",
        "224.0.0.1",
        "::1",
        "::",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "not-an-address",
      ]) {
        assert.strictEqual(isPublicAddress(address), false, address);
      }
    });

    it("refuses a literal private address in IPv6 notation", function () {
      assert.strictEqual(
        targetRefusal("https://[::1]/hooks"),
        "private_address",
      );
      assert.strictEqual(
        targetRefusal("https://[::ffff:10.0.0.1]/hooks"),
        "private_address",
      );
      assert.strictEqual(targetRefusal("https://[2606:2800:220:1::1]/"), null);
    });

    it("allows http and private addresses where the operator says so", function () {
      process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = "true";

      assert.strictEqual(targetRefusal("http://receiver:3000/hooks"), null);
      assert.strictEqual(targetRefusal("http://127.0.0.1:3000/hooks"), null);
      assert.strictEqual(
        targetRefusal("https://user:pass@portal.example.org/"),
        "credentials_not_allowed",
      );
    });

    function lookup(answer) {
      sinon
        .stub(dns, "lookup")
        .callsFake((hostname, options, callback) => callback(null, ...answer));
      return new Promise((resolve) =>
        publicLookup("portal.example.org", { all: true }, (err, address) =>
          resolve({ err, address }),
        ),
      );
    }

    it("resolves a name to public addresses", async function () {
      const addresses = [{ address: "93.184.216.34", family: 4 }];

      const { err, address } = await lookup([addresses]);

      assert.strictEqual(err, null);
      assert.deepStrictEqual(address, addresses);
    });

    it("refuses a name that resolves to a private address, also among public ones", async function () {
      for (const answer of [
        [[{ address: "10.0.0.5", family: 4 }]],
        [
          [
            { address: "93.184.216.34", family: 4 },
            { address: "::1", family: 6 },
          ],
        ],
        ["169.254.169.254", 4],
      ]) {
        const { err } = await lookup(answer);
        assert.strictEqual(err?.code, "EWEBHOOKPRIVATE");
        sinon.restore();
      }
    });
  });

  describe("the tenant routes", function () {
    function response() {
      return {
        status: sinon.stub().returnsThis(),
        send: sinon.stub().returnsThis(),
        sendStatus: sinon.stub().returnsThis(),
      };
    }

    const storedTenant = () =>
      new Tenant({ id: "tenant-1", name: "Verein", applications: [webhook()] });

    async function update(body) {
      sinon
        .stub(TenantManager, "getTenant")
        .callsFake(async () => storedTenant());
      sinon.stub(MediaReferenceGuard, "assertTenantStorable").resolves();
      const storeTenant = sinon
        .stub(TenantManager, "storeTenant")
        .callsFake(async (value) => value);
      const res = response();

      await TenantController.updateTenant(
        { user: { id: "admin-1" }, body: { id: "tenant-1", ...body } },
        res,
      );
      return { storeTenant, res };
    }

    it("answer the tenant without the secret", async function () {
      sinon.stub(TenantManager, "getTenant").resolves(storedTenant());
      const res = response();

      await TenantController.getTenant(
        { user: { id: "admin-1" }, params: { tenant: "tenant-1" } },
        res,
      );

      const answer = res.send.firstCall.args[0];
      assert.ok(!JSON.stringify(answer).includes(SECRET));
      assert.strictEqual(answer.applications[0].secret, STORED_SECRET);
    });

    it("store a webhook and answer without its secret", async function () {
      const { storeTenant, res } = await update({
        applications: [
          webhook({ secret: STORED_SECRET }),
          webhook({
            id: "erp",
            secret: "another-secret-0123456789",
            events: ["*"],
          }),
        ],
      });

      const stored = storeTenant.firstCall.args[0].applications;
      assert.strictEqual(stored[0].secret, SECRET);
      assert.strictEqual(stored[1].secret, "another-secret-0123456789");
      assert.strictEqual(res.status.firstCall.args[0], 200);
      const answer = JSON.stringify(res.send.firstCall.args[0]);
      assert.ok(!answer.includes(SECRET));
      assert.ok(!answer.includes("another-secret-0123456789"));
    });

    it("refuse a pattern outside the catalogue on save", async function () {
      const { storeTenant, res } = await update({
        applications: [
          webhook({ secret: STORED_SECRET, events: ["bookable.*"] }),
        ],
      });

      assert.ok(storeTenant.notCalled);
      assert.strictEqual(res.status.firstCall.args[0], 400);
      assert.strictEqual(
        res.send.firstCall.args[0].code,
        "invalid_webhook_application",
      );
      assert.strictEqual(
        res.send.firstCall.args[0].params.pattern,
        "bookable.*",
      );
    });

    it("refuse a webhook whose marker stands for no stored secret", async function () {
      const { storeTenant, res } = await update({
        applications: [webhook({ id: "new", secret: STORED_SECRET })],
      });

      assert.ok(storeTenant.notCalled);
      assert.strictEqual(
        res.send.firstCall.args[0].params.reason,
        "secret_length",
      );
    });

    it("name the types of the catalogue a webhook may subscribe to", async function () {
      const res = {
        status: sinon.stub().returnsThis(),
        json: sinon.stub().returnsThis(),
      };

      await TenantController.getDomainEventTypes(
        { user: { id: "owner-1" }, params: { tenant: "tenant-1" } },
        res,
      );

      sinon.assert.calledWith(res.status, 200);
      const answer = res.json.firstCall.args[0];
      assert.deepStrictEqual(
        answer.types.map((entry) => entry.type),
        domainEventCatalogue.types(),
      );
      assert.ok(answer.types.every((entry) => Array.isArray(entry.related)));
      assert.deepStrictEqual(answer.patterns, ["*", "booking.*"]);
      assert.ok(
        answer.patterns.every((p) => domainEventCatalogue.isPattern(p)),
      );
    });

    it("leave an update that names no applications alone", async function () {
      const { storeTenant, res } = await update({ name: "Verein e.V." });

      assert.ok(storeTenant.calledOnce);
      assert.strictEqual(res.status.firstCall.args[0], 200);
    });
  });
});

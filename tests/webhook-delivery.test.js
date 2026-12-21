/**
 * The delivery of domain events to the webhooks of a tenant (glossary
 * "Fachereignis", "Webhook"), over the domain events in memory and a real
 * receiver on the loopback interface: the envelope and its signature,
 * which webhook gets what, the retries and where they end, and that a
 * tenant's events only ever reach that tenant's webhooks.
 */

const assert = require("assert");
const crypto = require("crypto");
const dns = require("dns");
const sinon = require("sinon");

const TenantManager = require("../src/commons/data-managers/tenant-manager");
const DomainEventManager = require("../src/commons/data-managers/domain-event-manager");
const WebhookApplication = require("../src/commons/entities/application/webhookApplication");
const WebhookDeliveryService = require("../src/commons/services/domain-event/webhook-delivery-service");
const { RETRY_DELAYS_MS, MAX_ATTEMPTS } = WebhookDeliveryService;
const {
  createDomainEventCatalogue,
  DOMAIN_EVENTS,
} = require("../src/commons/services/domain-event/domain-event-catalogue");
const {
  createDomainEventPublisher,
  domainEventPublisher,
} = require("../src/commons/services/domain-event/domain-event-publisher");
const { installDomainEventStore } = require("./helpers/domain-event-store");
const { startWebhookReceiver } = require("./helpers/webhook-receiver");

const SECRET = "whsec-0123456789abcdef";
const TENANT = "tenant-1";
const OTHER_TENANT = "tenant-2";

const committed = (overrides = {}) => ({
  type: "booking.committed",
  tenantId: TENANT,
  resource: { type: "booking", id: "B-1" },
  related: { groupBookingId: "G-1", bookableIds: ["room-1"] },
  ...overrides,
});

describe("webhook delivery", function () {
  let rows;
  let receiver;
  let webhooks;
  let clock;

  /** A webhook application of a tenant, pointing at the receiver. */
  function webhook(id, events, overrides = {}) {
    return new WebhookApplication({
      id,
      active: true,
      url: `${receiver.url}/${id}`,
      secret: SECRET,
      events,
      ...overrides,
    });
  }

  const requestsOf = (id) =>
    receiver.requests.filter((request) => request.path === `/hooks/${id}`);

  async function publishAndDeliver(event = committed()) {
    const recorded = await domainEventPublisher.publish(event);
    await WebhookDeliveryService.deliver(recorded.id);
    return rows.find((row) => row.id === recorded.id);
  }

  before(function () {
    process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = "true";
  });

  after(function () {
    delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
  });

  beforeEach(async function () {
    receiver = await startWebhookReceiver();
    rows = installDomainEventStore();
    webhooks = { [TENANT]: [], [OTHER_TENANT]: [] };
    sinon
      .stub(TenantManager, "getTenantAppByType")
      .callsFake(async (tenantId, type) =>
        type === "webhook" ? webhooks[tenantId] ?? [] : [],
      );
    // Time is the test's: only `Date` is faked, the sockets keep their timers.
    clock = sinon.useFakeTimers({
      now: Date.UTC(2027, 3, 1, 9, 12, 0),
      toFake: ["Date"],
    });
  });

  afterEach(async function () {
    WebhookDeliveryService.stop();
    await WebhookDeliveryService.whenIdle();
    sinon.restore();
    await receiver.close();
    process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = "true";
  });

  describe("the envelope", function () {
    it("is the same for every resource and carries ids only", async function () {
      webhooks[TENANT] = [webhook("portal", ["booking.*"])];

      const row = await publishAndDeliver();

      assert.strictEqual(receiver.requests.length, 1);
      const [request] = receiver.requests;
      assert.strictEqual(request.method, "POST");
      assert.strictEqual(request.headers["content-type"], "application/json");
      assert.deepStrictEqual(JSON.parse(request.body), {
        id: row.id,
        type: "booking.committed",
        occurredAt: "2027-04-01T09:12:00.000Z",
        tenantId: TENANT,
        resource: { type: "booking", id: "B-1" },
        related: { groupBookingId: "G-1", bookableIds: ["room-1"] },
      });
    });

    it("names the event in a header", async function () {
      webhooks[TENANT] = [webhook("portal", ["*"])];

      const row = await publishAndDeliver();

      assert.strictEqual(
        receiver.requests[0].headers["x-biletado-event-id"],
        row.id,
      );
    });

    it("is signed with the webhook's secret over the raw body", async function () {
      webhooks[TENANT] = [
        webhook("portal", ["*"]),
        webhook("erp", ["*"], { secret: "another-secret-0123456789" }),
      ];

      await publishAndDeliver();

      const expected = (body, secret) =>
        `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
      const [portal] = requestsOf("portal");
      const [erp] = requestsOf("erp");
      assert.strictEqual(
        portal.headers["x-biletado-signature"],
        expected(portal.body, SECRET),
      );
      assert.strictEqual(
        erp.headers["x-biletado-signature"],
        expected(erp.body, "another-secret-0123456789"),
      );
      assert.notStrictEqual(
        portal.headers["x-biletado-signature"],
        erp.headers["x-biletado-signature"],
      );
      assert.ok(!portal.body.includes(SECRET));
    });
  });

  describe("subscriptions", function () {
    it("delivers once to every active webhook whose pattern covers the type", async function () {
      webhooks[TENANT] = [
        webhook("by-resource", ["booking.*"]),
        webhook("everything", ["*"]),
        webhook("exact", ["booking.requested", "booking.committed"]),
        webhook("both-ways", ["*", "booking.*", "booking.committed"]),
        webhook("other-type", ["booking.cancelled"]),
        webhook("inactive", ["*"], { active: false }),
      ];

      const row = await publishAndDeliver();

      assert.deepStrictEqual(
        receiver.requests.map((request) => request.path).sort(),
        [
          "/hooks/both-ways",
          "/hooks/by-resource",
          "/hooks/everything",
          "/hooks/exact",
        ],
      );
      assert.strictEqual(row.webhook.status, "done");
      assert.deepStrictEqual(
        row.webhook.deliveries.map((entry) => entry.applicationId).sort(),
        ["both-ways", "by-resource", "everything", "exact"],
      );
    });

    it("has nothing to do for a tenant without a webhook", async function () {
      const row = await publishAndDeliver();

      assert.strictEqual(receiver.requests.length, 0);
      assert.strictEqual(row.webhook.status, "done");
      assert.deepStrictEqual(row.webhook.deliveries, []);
      assert.strictEqual(await WebhookDeliveryService.sweep(), 0);
    });

    it("delivers an event of another resource from the catalogue and publish alone", async function () {
      const catalogue = createDomainEventCatalogue([
        ...DOMAIN_EVENTS,
        { type: "thing.created", related: ["shelfId"] },
      ]);
      const publisher = createDomainEventPublisher({ catalogue });
      WebhookDeliveryService.start({ publisher });
      webhooks[TENANT] = [
        webhook("everything", ["*"]),
        webhook("things", ["thing.*"]),
        webhook("bookings", ["booking.*"]),
      ];

      const recorded = await publisher.publish({
        type: "thing.created",
        tenantId: TENANT,
        resource: { type: "thing", id: "T-1" },
        related: { shelfId: "S-1" },
      });
      await WebhookDeliveryService.whenIdle();

      assert.deepStrictEqual(
        receiver.requests.map((request) => request.path).sort(),
        ["/hooks/everything", "/hooks/things"],
      );
      assert.deepStrictEqual(JSON.parse(receiver.requests[0].body), {
        id: recorded.id,
        type: "thing.created",
        occurredAt: "2027-04-01T09:12:00.000Z",
        tenantId: TENANT,
        resource: { type: "thing", id: "T-1" },
        related: { shelfId: "S-1" },
      });
    });
  });

  describe("tenant isolation", function () {
    it("delivers a tenant's event to that tenant's webhooks only", async function () {
      webhooks[TENANT] = [webhook("mine", ["*"])];
      webhooks[OTHER_TENANT] = [webhook("theirs", ["*"])];

      await publishAndDeliver();
      await publishAndDeliver(
        committed({
          tenantId: OTHER_TENANT,
          resource: { type: "booking", id: "B-2" },
        }),
      );

      const tenantsOf = (id) =>
        requestsOf(id).map((request) => JSON.parse(request.body).tenantId);
      assert.deepStrictEqual(tenantsOf("mine"), [TENANT]);
      assert.deepStrictEqual(tenantsOf("theirs"), [OTHER_TENANT]);
      assert.deepStrictEqual(
        TenantManager.getTenantAppByType.args.map(([tenantId]) => tenantId),
        [TENANT, OTHER_TENANT],
      );
    });

    it("keeps the outcome of an attempt under the row's own tenant", async function () {
      webhooks[TENANT] = [webhook("mine", ["*"])];

      const row = await publishAndDeliver();

      for (const method of ["markDelivered", "markDone"]) {
        for (const [tenantId, id] of DomainEventManager[method].args) {
          assert.strictEqual(tenantId, TENANT);
          assert.strictEqual(id, row.id);
        }
      }
      await DomainEventManager.markAbandoned(OTHER_TENANT, row.id, {
        lastError: "of another tenant",
      });
      assert.strictEqual(row.webhook.status, "done");
    });
  });

  describe("a receiver that does not answer 2xx", function () {
    it("gets the event again after a growing wait, and only the one that failed", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({
        status: (request) =>
          request.path === "/hooks/flaky" && requestsOf("flaky").length === 1
            ? 500
            : 200,
      });
      webhooks[TENANT] = [webhook("steady", ["*"]), webhook("flaky", ["*"])];

      const row = await publishAndDeliver();

      assert.strictEqual(row.webhook.status, "pending");
      assert.strictEqual(row.webhook.attempts, 1);
      assert.strictEqual(row.webhook.lastError, "flaky: http_500");
      assert.strictEqual(
        row.webhook.nextAttemptAt.getTime(),
        Date.now() + RETRY_DELAYS_MS[0],
      );

      // Not due yet: neither the sweep nor a second call delivers.
      clock.tick(RETRY_DELAYS_MS[0] - 1);
      assert.strictEqual(await WebhookDeliveryService.sweep(), 0);
      assert.strictEqual(await WebhookDeliveryService.deliver(row.id), false);
      assert.strictEqual(requestsOf("flaky").length, 1);

      clock.tick(1);
      assert.strictEqual(await WebhookDeliveryService.sweep(), 1);

      assert.strictEqual(requestsOf("flaky").length, 2);
      assert.strictEqual(requestsOf("steady").length, 1);
      assert.strictEqual(
        requestsOf("flaky")[0].body,
        requestsOf("flaky")[1].body,
      );
      assert.strictEqual(
        requestsOf("flaky")[0].headers["x-biletado-event-id"],
        requestsOf("flaky")[1].headers["x-biletado-event-id"],
      );
      assert.strictEqual(row.webhook.status, "done");
      assert.strictEqual(row.webhook.lastError, null);
    });

    it("keeps the event to the webhooks of its first attempt, one added or widened since gets none", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({
        status: (request) =>
          request.path === "/hooks/flaky" && requestsOf("flaky").length === 1
            ? 500
            : 200,
      });
      webhooks[TENANT] = [
        webhook("flaky", ["*"]),
        webhook("narrow", ["booking.cancelled"]),
        webhook("asleep", ["*"], { active: false }),
      ];

      const row = await publishAndDeliver();
      assert.deepStrictEqual(row.webhook.recipients, ["flaky"]);

      webhooks[TENANT] = [
        webhook("flaky", ["*"]),
        webhook("narrow", ["booking.*"]),
        webhook("asleep", ["*"]),
        webhook("new", ["*"]),
      ];
      clock.tick(RETRY_DELAYS_MS[0]);
      assert.strictEqual(await WebhookDeliveryService.sweep(), 1);

      assert.deepStrictEqual(
        receiver.requests.map((request) => request.path),
        ["/hooks/flaky", "/hooks/flaky"],
      );
      assert.strictEqual(row.webhook.status, "done");

      // The next event is theirs too.
      await publishAndDeliver();
      assert.strictEqual(requestsOf("new").length, 1);
    });

    it("leaves out a webhook of the first attempt that was switched off since", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ status: () => 500 });
      webhooks[TENANT] = [webhook("down", ["*"])];

      const row = await publishAndDeliver();
      webhooks[TENANT] = [webhook("down", ["*"], { active: false })];
      clock.tick(RETRY_DELAYS_MS[0]);
      await WebhookDeliveryService.sweep();

      assert.strictEqual(receiver.requests.length, 1);
      assert.strictEqual(row.webhook.status, "done");
    });

    it("is given up after the last attempt, about a day later", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ status: () => 500 });
      webhooks[TENANT] = [webhook("down", ["*"])];
      const started = Date.now();

      const row = await publishAndDeliver();
      const waits = [];
      while (row.webhook.status === "pending") {
        waits.push(row.webhook.nextAttemptAt.getTime() - Date.now());
        clock.tick(waits.at(-1));
        assert.strictEqual(await WebhookDeliveryService.sweep(), 1);
      }

      assert.deepStrictEqual(waits, [...RETRY_DELAYS_MS]);
      assert.strictEqual(MAX_ATTEMPTS, 7);
      assert.strictEqual(receiver.requests.length, MAX_ATTEMPTS);
      assert.strictEqual(row.webhook.attempts, MAX_ATTEMPTS);
      assert.strictEqual(row.webhook.status, "abandoned");
      assert.strictEqual(row.webhook.lastError, "down: http_500");
      const hours = (Date.now() - started) / (60 * 60 * 1000);
      assert.ok(hours > 23 && hours <= 24, `${hours} h`);

      clock.tick(7 * 24 * 60 * 60 * 1000);
      assert.strictEqual(await WebhookDeliveryService.sweep(), 0);
      assert.strictEqual(receiver.requests.length, MAX_ATTEMPTS);
    });

    it("counts a redirect as a failure and does not follow it", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ status: () => 302 });
      webhooks[TENANT] = [webhook("moved", ["*"])];

      const row = await publishAndDeliver();

      assert.strictEqual(receiver.requests.length, 1);
      assert.strictEqual(row.webhook.lastError, "moved: http_302");
    });

    it("tries again where nothing listens", async function () {
      webhooks[TENANT] = [webhook("gone", ["*"])];
      await receiver.close();

      const row = await publishAndDeliver();

      assert.strictEqual(row.webhook.status, "pending");
      assert.match(row.webhook.lastError, /^gone: unreachable_ECONNREFUSED$/);
      receiver = await startWebhookReceiver();
    });

    it("tries again where the tenant's webhooks cannot be read", async function () {
      webhooks[TENANT] = [webhook("portal", ["*"])];
      TenantManager.getTenantAppByType
        .onFirstCall()
        .rejects(new Error("database gone"));

      const row = await publishAndDeliver();

      assert.strictEqual(row.webhook.status, "pending");
      assert.strictEqual(row.webhook.lastError, "database gone");
      assert.strictEqual(row.webhook.claimedUntil, null);
    });
  });

  describe("where a webhook may not point", function () {
    beforeEach(function () {
      delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
    });

    it("never connects to a loopback or private address", async function () {
      webhooks[TENANT] = [
        webhook("loopback", ["*"], {
          url: receiver.url.replace("http:", "https:"),
        }),
        webhook("private", ["*"], { url: "https://10.0.0.5/hooks" }),
        webhook("local-name", ["*"], { url: "https://localhost/hooks" }),
      ];

      const row = await publishAndDeliver();

      assert.strictEqual(receiver.requests.length, 0);
      assert.strictEqual(row.webhook.status, "pending");
      for (const id of ["loopback", "private", "local-name"]) {
        assert.ok(
          row.webhook.lastError.includes(`${id}: private_address`),
          row.webhook.lastError,
        );
      }
    });

    /** Every name resolves to the loopback address, as a rebinding name would. */
    function resolveEveryNameToLoopback() {
      return sinon
        .stub(dns, "lookup")
        .callsFake((hostname, options, callback) =>
          options?.all
            ? callback(null, [{ address: "127.0.0.1", family: 4 }])
            : callback(null, "127.0.0.1", 4),
        );
    }

    it("never connects to a name that resolves to a private address", async function () {
      const lookup = resolveEveryNameToLoopback();
      const { port } = new URL(receiver.url);
      webhooks[TENANT] = [
        webhook("rebound", ["*"], {
          url: `https://portal.example.org:${port}/hooks/rebound`,
        }),
      ];

      const row = await publishAndDeliver();

      assert.ok(lookup.called, "the name was not resolved by the guard");
      assert.strictEqual(receiver.requests.length, 0);
      assert.strictEqual(row.webhook.lastError, "rebound: private_address");
    });

    it("connects to the same name where the operator allows private targets", async function () {
      process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = "true";
      const lookup = resolveEveryNameToLoopback();
      const { port } = new URL(receiver.url);
      webhooks[TENANT] = [
        webhook("inside", ["*"], {
          url: `http://receiver.internal:${port}/hooks/inside`,
        }),
      ];

      const row = await publishAndDeliver();

      assert.ok(lookup.called);
      assert.strictEqual(requestsOf("inside").length, 1);
      assert.strictEqual(row.webhook.status, "done");
    });

    it("never delivers over http", async function () {
      webhooks[TENANT] = [webhook("plain", ["*"])];

      const row = await publishAndDeliver();

      assert.strictEqual(receiver.requests.length, 0);
      assert.strictEqual(row.webhook.lastError, "plain: https_required");
    });
  });

  describe("attempts", function () {
    it("of two at the same event only one posts", async function () {
      webhooks[TENANT] = [webhook("portal", ["*"])];
      const recorded = await domainEventPublisher.publish(committed());

      const made = await Promise.all([
        WebhookDeliveryService.deliver(recorded.id),
        WebhookDeliveryService.deliver(recorded.id),
      ]);

      assert.deepStrictEqual(made.sort(), [false, true]);
      assert.strictEqual(receiver.requests.length, 1);
    });

    it("of a process that went away are picked up by the sweep", async function () {
      webhooks[TENANT] = [webhook("portal", ["*"])];
      const recorded = await domainEventPublisher.publish(committed());
      // Claimed, then nothing: the process is gone.
      await DomainEventManager.claimDue({
        id: recorded.id,
        now: new Date(),
        leaseMs: 2 * 60 * 1000,
      });

      assert.strictEqual(await WebhookDeliveryService.sweep(), 0);
      clock.tick(2 * 60 * 1000 + 1);
      assert.strictEqual(await WebhookDeliveryService.sweep(), 1);

      assert.strictEqual(receiver.requests.length, 1);
    });

    it("that outlived their claim settle nothing of the attempt that followed", async function () {
      webhooks[TENANT] = [webhook("portal", ["*"])];
      const recorded = await domainEventPublisher.publish(committed());
      const claim = () =>
        DomainEventManager.claimDue({
          id: recorded.id,
          now: new Date(),
          leaseMs: 2 * 60 * 1000,
        });
      const stale = await claim();
      clock.tick(2 * 60 * 1000 + 1);
      const current = await claim();
      const [row] = rows;

      await WebhookDeliveryService.fail(stale, "too late");
      assert.strictEqual(
        row.webhook.claimedUntil.getTime(),
        current.webhook.claimedUntil.getTime(),
      );
      assert.strictEqual(row.webhook.lastError, null);

      // It has lost its turn: nothing is posted either.
      await WebhookDeliveryService.attempt(stale);
      assert.strictEqual(receiver.requests.length, 0);

      await WebhookDeliveryService.attempt(current);
      assert.strictEqual(row.webhook.status, "done");
      await WebhookDeliveryService.fail(
        { ...stale, webhook: { ...stale.webhook, attempts: MAX_ATTEMPTS } },
        "too late",
      );
      assert.strictEqual(row.webhook.status, "done");
    });

    it("at a retry that outlived their claim post nothing after the attempt that followed", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({
        status: () => (receiver.requests.length === 1 ? 500 : 200),
      });
      webhooks[TENANT] = [webhook("flaky", ["*"])];
      const row = await publishAndDeliver();
      assert.deepStrictEqual(row.webhook.recipients, ["flaky"]);
      clock.tick(RETRY_DELAYS_MS[0]);

      // The retry claims the row and stalls for longer than its lease.
      const stale = await DomainEventManager.claimDue({
        id: row.id,
        now: new Date(),
        leaseMs: 2 * 60 * 1000,
      });
      clock.tick(2 * 60 * 1000 + 1);
      assert.strictEqual(await WebhookDeliveryService.sweep(), 1);
      assert.strictEqual(row.webhook.status, "done");
      assert.strictEqual(receiver.requests.length, 2);

      await WebhookDeliveryService.attempt(stale);
      assert.strictEqual(receiver.requests.length, 2);
      assert.strictEqual(row.webhook.deliveries.length, 1);
    });

    it("end with the last one, also where its process went away before it was settled", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ status: () => 500 });
      webhooks[TENANT] = [webhook("down", ["*"])];
      const row = await publishAndDeliver();
      while (row.webhook.attempts < MAX_ATTEMPTS - 1) {
        clock.tick(row.webhook.nextAttemptAt.getTime() - Date.now());
        await WebhookDeliveryService.sweep();
      }
      const posted = receiver.requests.length;
      clock.tick(row.webhook.nextAttemptAt.getTime() - Date.now());
      // The last attempt is claimed, then nothing: the process is gone.
      await DomainEventManager.claimDue({
        id: row.id,
        now: new Date(),
        leaseMs: 2 * 60 * 1000,
      });
      clock.tick(2 * 60 * 1000 + 1);

      assert.strictEqual(await WebhookDeliveryService.sweep(), 1);
      assert.strictEqual(receiver.requests.length, posted);
      assert.strictEqual(row.webhook.status, "abandoned");
      assert.strictEqual(
        row.webhook.lastError,
        "down: the last attempt was interrupted",
      );
    });

    it("start right after the record once the delivery is started, detached from the publisher", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ delayMs: 150 });
      webhooks[TENANT] = [webhook("slow", ["*"])];
      WebhookDeliveryService.start();

      const recorded = await domainEventPublisher.publish(committed());
      const row = rows.find((candidate) => candidate.id === recorded.id);

      // The publisher has answered; the receiver has not.
      assert.strictEqual(row.webhook.status, "pending");
      await WebhookDeliveryService.whenIdle();
      assert.strictEqual(row.webhook.status, "done");
      assert.strictEqual(receiver.requests.length, 1);
    });

    it("do not start by themselves before the delivery is started", async function () {
      webhooks[TENANT] = [webhook("portal", ["*"])];

      await domainEventPublisher.publish(committed());
      await WebhookDeliveryService.whenIdle();

      assert.strictEqual(receiver.requests.length, 0);
    });

    it("under way are settled before a shutdown goes on, and none starts after it", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ delayMs: 150 });
      webhooks[TENANT] = [webhook("slow", ["*"])];
      WebhookDeliveryService.start();
      const { id: underWay } = await domainEventPublisher.publish(committed());

      const shutdown = WebhookDeliveryService.shutdown();
      const { id: later } = await domainEventPublisher.publish(committed());
      await shutdown;

      const statusOf = (id) => rows.find((row) => row.id === id).webhook.status;
      assert.strictEqual(statusOf(underWay), "done");
      assert.strictEqual(statusOf(later), "pending");
      assert.strictEqual(receiver.requests.length, 1);
      // The next process makes up for it.
      WebhookDeliveryService.start();
      assert.strictEqual(await WebhookDeliveryService.sweep(), 1);
      assert.strictEqual(statusOf(later), "done");
    });

    it("wait for every webhook, also where the answer of one cannot be kept", async function () {
      const slow = await startWebhookReceiver({ delayMs: 150 });
      try {
        webhooks[TENANT] = [
          webhook("broken", ["*"]),
          webhook("slow", ["*"], { url: `${slow.url}/slow` }),
        ];
        // A stub of the store already; only this webhook's write fails.
        DomainEventManager.markDelivered
          .withArgs(
            sinon.match.any,
            sinon.match.any,
            sinon.match({ applicationId: "broken" }),
          )
          .rejects(new Error("write failed"));

        const row = await publishAndDeliver();

        assert.deepStrictEqual(
          row.webhook.deliveries.map((entry) => entry.applicationId),
          ["slow"],
        );
        assert.strictEqual(row.webhook.status, "pending");
        assert.strictEqual(row.webhook.lastError, "broken: write failed");
      } finally {
        await slow.close();
      }
    });

    it("of a sweep end with the current event at a shutdown", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ delayMs: 150 });
      webhooks[TENANT] = [webhook("slow", ["*"])];
      await domainEventPublisher.publish(committed());
      await domainEventPublisher.publish(committed());

      const sweep = WebhookDeliveryService.sweep();
      await WebhookDeliveryService.shutdown();

      // Read before the sweep itself is awaited: the shutdown waited for it.
      assert.deepStrictEqual(rows.map((row) => row.webhook.status).sort(), [
        "done",
        "pending",
      ]);
      assert.strictEqual(await sweep, 1);
      WebhookDeliveryService.start();
    });
  });
});

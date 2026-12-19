/**
 * The domain events of the booking lifecycle (glossary "Fachereignis"),
 * end to end over the in-memory adapters of the seam, the real publisher
 * and delivery, the domain events in memory and a receiver on the loopback
 * interface: which transition announces what, once per matching webhook,
 * for a single booking and per member of a group - and that neither a
 * failing record nor a slow or failing receiver touches the transition.
 */

process.env.CRYPTO_SECRET =
  process.env.CRYPTO_SECRET || "0123456789abcdef0123456789abcdef";

const assert = require("assert");
const sinon = require("sinon");

const {
  createBookingLifecycle,
} = require("../src/commons/services/booking-lifecycle/booking-lifecycle");
const {
  createGroupBookingLifecycle,
} = require("../src/commons/services/booking-lifecycle/group-booking-lifecycle");
const {
  TRIGGER,
} = require("../src/commons/services/booking-lifecycle/booking-state");
const {
  domainEventOf,
} = require("../src/commons/services/booking-lifecycle/booking-domain-events");
const productionAdapters = require("../src/commons/services/booking-lifecycle/adapters");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const DomainEventManager = require("../src/commons/data-managers/domain-event-manager");
const WebhookApplication = require("../src/commons/entities/application/webhookApplication");
const WebhookDeliveryService = require("../src/commons/services/domain-event/webhook-delivery-service");
const {
  inMemoryAdapters,
  effectTable,
} = require("./helpers/in-memory-lifecycle-adapters");
const { installDomainEventStore } = require("./helpers/domain-event-store");
const { startWebhookReceiver } = require("./helpers/webhook-receiver");

const TENANT = "tenant-1";
const GROUP = "G-1";
const NOW = 1_756_800_000_000;
const DAY = 24 * 60 * 60 * 1000;
const ADMIN = { trigger: TRIGGER.ADMIN };

function booking(overrides = {}) {
  return {
    id: "B-1",
    tenantId: TENANT,
    status: "requested",
    priceEur: 40,
    timeCreated: NOW,
    timeBegin: NOW + 10 * DAY,
    timeEnd: NOW + 10 * DAY + 2 * 60 * 60 * 1000,
    paymentProvider: "giroCockpit",
    mail: "erika@example.test",
    name: "Erika Muster",
    street: "Musterweg 1",
    phone: "0431 000000",
    comment: "Bitte Beamer bereitstellen",
    attachments: [],
    hooks: [],
    accessInfo: [],
    cancellationPolicy: { userCancellable: true, contactHint: "" },
    bookableItems: [
      { bookableId: "room", amount: 1, _bookableUsed: { type: "room" } },
      { bookableId: "beamer", amount: 2, _bookableUsed: { type: "resource" } },
      { bookableId: "room", amount: 1, _bookableUsed: { type: "room" } },
    ],
    ...overrides,
  };
}

function group(bookingIds) {
  return {
    id: GROUP,
    tenantId: TENANT,
    bookingIds,
    mail: "erika@example.test",
    assignedUserId: "user-1",
    hooks: [],
  };
}

describe("booking lifecycle: domain events", function () {
  let rows;
  let receiver;
  let webhooks;

  function webhook(id, events, overrides = {}) {
    return new WebhookApplication({
      id,
      active: true,
      url: `${receiver.url}/${id}`,
      secret: "whsec-0123456789abcdef",
      events,
      ...overrides,
    });
  }

  /** The envelopes a webhook received, in the order they arrived. */
  const receivedBy = (id) =>
    receiver.requests
      .filter((request) => request.path === `/hooks/${id}`)
      .map((request) => JSON.parse(request.body));

  /** A single lifecycle over the seam in memory, announcing for real. */
  function single(stored, options = {}) {
    const adapters = {
      ...inMemoryAdapters({ bookings: [stored], ...options }),
      domainEvents: productionAdapters.domainEvents,
    };
    return { adapters, lifecycle: createBookingLifecycle(adapters) };
  }

  /** A group lifecycle over two members in the given state. */
  function groupOf(status, overrides = {}) {
    const adapters = {
      ...inMemoryAdapters({
        bookings: [
          booking({ id: "B-1", status, ...overrides }),
          booking({ id: "B-2", status, ...overrides }),
        ],
        groups: [group(["B-1", "B-2"])],
      }),
      domainEvents: productionAdapters.domainEvents,
    };
    return { adapters, lifecycle: createGroupBookingLifecycle(adapters) };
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
    webhooks = [
      webhook("bookings", ["booking.*"]),
      webhook("everything", ["*"]),
    ];
    sinon
      .stub(TenantManager, "getTenantAppByType")
      .callsFake(async (tenantId, type) =>
        tenantId === TENANT && type === "webhook" ? webhooks : [],
      );
    WebhookDeliveryService.start();
  });

  afterEach(async function () {
    WebhookDeliveryService.stop();
    await WebhookDeliveryService.whenIdle();
    sinon.restore();
    await receiver.close();
  });

  describe("the transition table", function () {
    it("maps the state a transition lands in to a type, and nothing else", function () {
      const mapped = {};
      for (const transition of [
        "admit",
        "confirm",
        "pay",
        "cancel",
        "reinstate",
        "amend",
        "requestCancel",
        "acceptWithdrawal",
      ]) {
        for (const status of [
          "requested",
          "payment_due",
          "confirmed",
          "rejected",
          "cancelled",
          "withdrawn",
        ]) {
          const type = domainEventOf(transition, status);
          if (type) mapped[`${transition} → ${status}`] = type;
        }
      }

      assert.deepStrictEqual(mapped, {
        "admit → requested": "booking.requested",
        "admit → payment_due": "booking.committed",
        "admit → confirmed": "booking.committed",
        "confirm → payment_due": "booking.committed",
        "confirm → confirmed": "booking.committed",
        "cancel → rejected": "booking.rejected",
        "cancel → cancelled": "booking.cancelled",
      });
    });
  });

  describe("a single booking", function () {
    const cases = [
      ["admit", { status: "requested" }, "booking.requested"],
      ["admit", { status: "payment_due" }, "booking.committed"],
      ["admit", { status: "confirmed" }, "booking.committed"],
      ["confirm", { status: "requested" }, "booking.committed"],
      ["confirm", { status: "requested", priceEur: 0 }, "booking.committed"],
      ["cancel", { status: "requested" }, "booking.rejected"],
      ["cancel", { status: "payment_due" }, "booking.cancelled"],
      ["cancel", { status: "confirmed" }, "booking.cancelled"],
    ];

    for (const [transition, overrides, type] of cases) {
      const from = `${overrides.status}${overrides.priceEur === 0 ? " (free)" : ""}`;

      it(`${transition} from ${from} announces ${type}, once per matching webhook`, async function () {
        webhooks.push(webhook("unrelated", ["booking.exploded"]));
        const { lifecycle } = single(booking(overrides));

        const outcome = await lifecycle[transition](TENANT, "B-1", ADMIN);
        await WebhookDeliveryService.whenIdle();

        assert.strictEqual(rows.length, 1);
        const envelope = {
          id: rows[0].id,
          type,
          occurredAt: rows[0].occurredAt.toISOString(),
          tenantId: TENANT,
          resource: { type: "booking", id: "B-1" },
          related: { bookableIds: ["room", "beamer"] },
        };
        assert.deepStrictEqual(receivedBy("bookings"), [envelope]);
        assert.deepStrictEqual(receivedBy("everything"), [envelope]);
        assert.deepStrictEqual(receivedBy("unrelated"), []);
        assert.strictEqual(rows[0].webhook.status, "done");
        assert.ok(
          effectTable(outcome).includes("notify domainEvents.publish ok"),
        );
      });
    }

    it("announces ahead of the workflow event and the mails", async function () {
      const { lifecycle } = single(booking());

      const table = effectTable(await lifecycle.confirm(TENANT, "B-1", ADMIN));

      assert.deepStrictEqual(table.slice(0, 4), [
        "persist store.save ok",
        "provision access.provision skipped",
        "notify domainEvents.publish ok",
        "notify workflow.emit ok",
      ]);
    });

    it("announces a transition a workflow action set off as any other", async function () {
      const { lifecycle } = single(booking());

      await lifecycle.confirm(TENANT, "B-1", { trigger: TRIGGER.WORKFLOW });
      await WebhookDeliveryService.whenIdle();

      assert.deepStrictEqual(
        receivedBy("bookings").map((envelope) => envelope.type),
        ["booking.committed"],
      );
    });

    it("carries ids only: no name, no address, no text of the booking", async function () {
      const stored = booking();
      const { lifecycle } = single(stored);

      await lifecycle.admit(TENANT, "B-1", { trigger: TRIGGER.CUSTOMER });
      await WebhookDeliveryService.whenIdle();

      const [request] = receiver.requests;
      assert.deepStrictEqual(Object.keys(JSON.parse(request.body)), [
        "id",
        "type",
        "occurredAt",
        "tenantId",
        "resource",
        "related",
      ]);
      const sent = `${request.body} ${JSON.stringify(request.headers)}`;
      for (const personal of [
        stored.name,
        "Erika",
        "Muster",
        stored.mail,
        "example.test",
        stored.street,
        stored.phone,
        stored.comment,
      ]) {
        assert.ok(!sent.includes(personal), `${personal} left the backend`);
      }
      assert.ok(!JSON.stringify(rows[0]).includes("Erika"));
    });

    const silent = [
      ["pay", { status: "payment_due" }, (l) => l.pay(TENANT, "B-1", ADMIN)],
      [
        "reinstate",
        { status: "rejected" },
        (l) => l.reinstate(TENANT, "B-1", ADMIN),
      ],
      [
        "requestCancel",
        { status: "confirmed" },
        (l) => l.requestCancel(TENANT, "B-1", { trigger: TRIGGER.CUSTOMER }),
      ],
      [
        "acceptWithdrawal",
        { status: "confirmed", isBusiness: false },
        (l) =>
          l.acceptWithdrawal(TENANT, "B-1", {
            ...ADMIN,
            withdrawalRequestId: null,
          }),
      ],
      [
        "amend",
        { status: "confirmed" },
        (l) =>
          l.amend(TENANT, booking({ status: "confirmed", comment: "" }), ADMIN),
      ],
    ];

    for (const [transition, overrides, run] of silent) {
      it(`${transition} announces nothing yet`, async function () {
        const { lifecycle } = single(booking(overrides));

        const outcome = await run(lifecycle);
        await WebhookDeliveryService.whenIdle();

        assert.strictEqual(rows.length, 0);
        assert.strictEqual(receiver.requests.length, 0);
        assert.ok(
          !effectTable(outcome).some((row) => row.includes("domainEvents")),
        );
      });
    }
  });

  describe("a group booking", function () {
    const cases = [
      ["admit", "requested", {}, "booking.requested"],
      ["admit", "confirmed", {}, "booking.committed"],
      ["confirm", "requested", {}, "booking.committed"],
      ["cancel", "requested", {}, "booking.rejected"],
      ["cancel", "confirmed", {}, "booking.cancelled"],
    ];

    for (const [transition, status, overrides, type] of cases) {
      it(`${transition} from ${status} announces ${type} per member, once per matching webhook`, async function () {
        const { lifecycle } = groupOf(status, overrides);

        const outcome = await lifecycle[transition](TENANT, GROUP, ADMIN);
        await WebhookDeliveryService.whenIdle();

        const expected = ["B-1", "B-2"].map((id) => ({
          type,
          tenantId: TENANT,
          resource: { type: "booking", id },
          related: { groupBookingId: GROUP, bookableIds: ["room", "beamer"] },
        }));
        for (const id of ["bookings", "everything"]) {
          const received = receivedBy(id)
            .map(({ type, tenantId, resource, related }) => ({
              type,
              tenantId,
              resource,
              related,
            }))
            .sort((a, b) => a.resource.id.localeCompare(b.resource.id));
          assert.deepStrictEqual(received, expected);
        }
        assert.strictEqual(new Set(rows.map((row) => row.id)).size, 2);
        const table = effectTable(outcome);
        assert.ok(table.includes("notify domainEvents.publish B-1 ok"));
        assert.ok(table.includes("notify domainEvents.publish B-2 ok"));
      });
    }

    for (const [status, type] of [
      ["requested", "booking.rejected"],
      ["confirmed", "booking.cancelled"],
    ]) {
      it(`a series' cancellation request announces nothing, its confirmation from ${status} ${type} per date it names`, async function () {
        const { adapters, lifecycle } = groupOf(status);
        const { rows: stored } = adapters.store;
        const customer = { trigger: TRIGGER.CUSTOMER, bookingIds: ["B-2"] };

        await lifecycle.requestCancel(TENANT, GROUP, customer);
        assert.strictEqual(rows.length, 0);

        const [hook] = stored.get("B-2").hooks;
        await lifecycle.cancelRequested(TENANT, GROUP, {
          ...customer,
          hookId: hook.id,
        });
        await WebhookDeliveryService.whenIdle();

        assert.strictEqual(stored.get("B-1").status, status);
        assert.deepStrictEqual(
          receivedBy("bookings").map((envelope) => [
            envelope.type,
            envelope.resource.id,
            envelope.related.groupBookingId,
          ]),
          [[type, "B-2", GROUP]],
        );
      });
    }

    it("pay and reinstate announce nothing yet", async function () {
      const paid = groupOf("payment_due");
      await paid.lifecycle.pay(TENANT, GROUP, ADMIN);
      const reinstated = groupOf("rejected");
      await reinstated.lifecycle.reinstate(TENANT, GROUP, ADMIN);
      await WebhookDeliveryService.whenIdle();

      assert.strictEqual(rows.length, 0);
      assert.strictEqual(receiver.requests.length, 0);
    });
  });

  describe("the transition is not the delivery's", function () {
    it("stands where the announcement cannot be recorded: the failure is a recorded effect", async function () {
      DomainEventManager.record.rejects(new Error("database gone"));
      const { adapters, lifecycle } = single(booking());

      const outcome = await lifecycle.confirm(TENANT, "B-1", ADMIN);
      await WebhookDeliveryService.whenIdle();

      assert.strictEqual(outcome.failure, null);
      assert.strictEqual(outcome.status, "payment_due");
      assert.strictEqual(adapters.store.rows.get("B-1").status, "payment_due");
      const table = effectTable(outcome);
      assert.ok(table.includes("notify domainEvents.publish recorded"));
      assert.ok(table.includes("notify workflow.emit ok"));
      assert.ok(table.includes("notify payment.requestPayment ok"));
      assert.strictEqual(receiver.requests.length, 0);
    });

    it("stands for a group where one member's announcement cannot be recorded", async function () {
      DomainEventManager.record
        .onFirstCall()
        .rejects(new Error("database gone"));
      const { adapters, lifecycle } = groupOf("requested");

      const outcome = await lifecycle.cancel(TENANT, GROUP, ADMIN);
      await WebhookDeliveryService.whenIdle();

      assert.strictEqual(outcome.failure, null);
      assert.strictEqual(outcome.status, "rejected");
      assert.strictEqual(adapters.store.rows.get("B-1").status, "rejected");
      const table = effectTable(outcome);
      assert.ok(table.includes("notify domainEvents.publish B-1 recorded"));
      assert.ok(table.includes("notify domainEvents.publish B-2 ok"));
      assert.deepStrictEqual(
        receivedBy("bookings").map((envelope) => envelope.resource.id),
        ["B-2"],
      );
    });

    it("does not wait for a slow receiver", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ delayMs: 400 });
      webhooks = [webhook("slow", ["*"])];
      const { lifecycle } = single(booking());

      const outcome = await lifecycle.confirm(TENANT, "B-1", ADMIN);

      // The transition has answered; the receiver has not.
      assert.strictEqual(outcome.status, "payment_due");
      assert.strictEqual(rows[0].webhook.status, "pending");
      assert.strictEqual(rows[0].webhook.deliveries.length, 0);

      await WebhookDeliveryService.whenIdle();
      assert.strictEqual(rows[0].webhook.status, "done");
      assert.strictEqual(receiver.requests.length, 1);
    });

    it("stands where the receiver fails; the event is kept for another attempt", async function () {
      await receiver.close();
      receiver = await startWebhookReceiver({ status: () => 500 });
      webhooks = [webhook("down", ["*"])];
      const { adapters, lifecycle } = single(booking({ status: "confirmed" }));

      const outcome = await lifecycle.cancel(TENANT, "B-1", ADMIN);
      await WebhookDeliveryService.whenIdle();

      assert.strictEqual(outcome.failure, null);
      assert.strictEqual(adapters.store.rows.get("B-1").status, "cancelled");
      assert.ok(
        effectTable(outcome).includes("notify domainEvents.publish ok"),
      );
      assert.strictEqual(rows[0].webhook.status, "pending");
      assert.strictEqual(rows[0].webhook.lastError, "down: http_500");
    });
  });

  describe("without a webhook", function () {
    it("nothing leaves the backend and the transition runs as before", async function () {
      webhooks = [];
      const announcing = single(booking());
      const silent = inMemoryAdapters({ bookings: [booking()] });

      const outcome = await announcing.lifecycle.confirm(TENANT, "B-1", ADMIN);
      const before = await createBookingLifecycle(silent).confirm(
        TENANT,
        "B-1",
        ADMIN,
      );
      await WebhookDeliveryService.whenIdle();

      assert.strictEqual(receiver.requests.length, 0);
      assert.strictEqual(rows[0].webhook.status, "done");
      // The same effects in the same order, but for the announcement.
      assert.deepStrictEqual(
        effectTable(outcome).filter((row) => !row.includes("domainEvents")),
        effectTable(before),
      );
      assert.deepStrictEqual(
        announcing.adapters.mail.calls.map((call) => call.args[0]),
        silent.mail.calls.map((call) => call.args[0]),
      );
      assert.deepStrictEqual(
        announcing.adapters.store.rows.get("B-1"),
        silent.store.rows.get("B-1"),
      );
    });

    it("a lifecycle built without the adapter declares no announcement", async function () {
      const adapters = inMemoryAdapters({ bookings: [booking()] });

      const outcome = await createBookingLifecycle(adapters).confirm(
        TENANT,
        "B-1",
        ADMIN,
      );

      assert.ok(
        !effectTable(outcome).some((row) => row.includes("domainEvents")),
      );
      assert.strictEqual(rows.length, 0);
    });
  });

  describe("the production seam", function () {
    it("carries the adapter, so every transition of the API announces", function () {
      assert.strictEqual(
        typeof productionAdapters.domainEvents.publish,
        "function",
      );
    });
  });
});

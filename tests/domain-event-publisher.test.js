/**
 * The catalogue and the publisher of domain events (glossary
 * "Fachereignis"): only a declared type is announced, with ids alone; an
 * announcement that cannot be recorded never fails its caller.
 */

const assert = require("assert");
const sinon = require("sinon");

const {
  DOMAIN_EVENTS,
  createDomainEventCatalogue,
  domainEventCatalogue,
  patternCovers,
} = require("../src/commons/services/domain-event/domain-event-catalogue");
const {
  createDomainEventPublisher,
  publish,
  RETENTION_MS,
} = require("../src/commons/services/domain-event/domain-event-publisher");
const DomainEventManager = require("../src/commons/data-managers/domain-event-manager");
const { installDomainEventStore } = require("./helpers/domain-event-store");

const NOW = Date.UTC(2027, 3, 1, 9, 12, 0);

const committed = (overrides = {}) => ({
  type: "booking.committed",
  tenantId: "tenant-1",
  resource: { type: "booking", id: "B-1" },
  related: { bookableIds: ["room-1"] },
  ...overrides,
});

async function failing(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

describe("domain event catalogue", function () {
  it("declares the four booking events", function () {
    assert.deepStrictEqual(domainEventCatalogue.types(), [
      "booking.requested",
      "booking.committed",
      "booking.rejected",
      "booking.cancelled",
    ]);
  });

  it("relates ids only", function () {
    for (const { related } of DOMAIN_EVENTS) {
      for (const key of related) {
        assert.match(key, /Ids?$/);
      }
    }
    assert.throws(
      () =>
        createDomainEventCatalogue([
          { type: "booking.requested", related: ["mail"] },
        ]),
      /names no id/,
    );
  });

  it("refuses a type that is not <resource>.<action> or declared twice", function () {
    for (const type of ["booking", "booking.", "Booking.created", "a.b.c"]) {
      assert.throws(
        () => createDomainEventCatalogue([{ type }]),
        /not <resource>\.<action>/,
      );
    }
    assert.throws(
      () =>
        createDomainEventCatalogue([
          { type: "thing.created" },
          { type: "thing.created" },
        ]),
      /declared twice/,
    );
  });

  describe("patterns", function () {
    it("accepts *, <resource>.* of a declared resource and a declared type", function () {
      for (const pattern of ["*", "booking.*", "booking.committed"]) {
        assert.strictEqual(domainEventCatalogue.isPattern(pattern), true);
      }
    });

    it("refuses a pattern outside the catalogue", function () {
      for (const pattern of [
        "bookable.*",
        "booking.exploded",
        "booking",
        "booking.*.x",
        "*.committed",
        "book*",
        "",
        null,
        42,
      ]) {
        assert.strictEqual(
          domainEventCatalogue.isPattern(pattern),
          false,
          `${pattern} accepted`,
        );
      }
    });

    it("covers by *, by resource and exactly", function () {
      assert.strictEqual(patternCovers("*", "booking.committed"), true);
      assert.strictEqual(patternCovers("*", "thing.created"), true);
      assert.strictEqual(patternCovers("booking.*", "booking.rejected"), true);
      assert.strictEqual(
        patternCovers("booking.committed", "booking.committed"),
        true,
      );

      assert.strictEqual(patternCovers("booking.*", "bookable.created"), false);
      assert.strictEqual(patternCovers("booking.*", "thing.created"), false);
      assert.strictEqual(
        patternCovers("booking.committed", "booking.cancelled"),
        false,
      );
      assert.strictEqual(patternCovers("booking", "booking.committed"), false);
    });
  });
});

describe("domain event publisher", function () {
  afterEach(function () {
    sinon.restore();
  });

  function publisherOver(rows = [], parts = {}) {
    return createDomainEventPublisher({
      store: {
        record: async (event) => {
          rows.push(event);
          return event;
        },
      },
      clock: () => NOW,
      ...parts,
    });
  }

  it("records the announcement with a fixed id, its time and its retention", async function () {
    const rows = [];
    const recorded = await publisherOver(rows).publish(
      committed({
        related: { groupBookingId: "G-1", bookableIds: ["room-1"] },
      }),
    );

    assert.strictEqual(rows.length, 1);
    assert.strictEqual(recorded, rows[0]);
    assert.match(recorded.id, /^evt_[0-9a-f-]{36}$/);
    assert.deepStrictEqual(
      { ...recorded, id: "evt" },
      {
        id: "evt",
        type: "booking.committed",
        tenantId: "tenant-1",
        resource: { type: "booking", id: "B-1" },
        related: { groupBookingId: "G-1", bookableIds: ["room-1"] },
        occurredAt: new Date(NOW),
        expiresAt: new Date(NOW + RETENTION_MS),
      },
    );
  });

  it("leaves a related key without a value out", async function () {
    const recorded = await publisherOver().publish(
      committed({ related: { groupBookingId: null, bookableIds: [] } }),
    );

    assert.deepStrictEqual(recorded.related, { bookableIds: [] });
  });

  it("refuses an undeclared type", async function () {
    const rows = [];
    const err = await failing(
      publisherOver(rows).publish(committed({ type: "booking.exploded" })),
    );

    assert.match(err.message, /booking\.exploded is not declared/);
    assert.strictEqual(rows.length, 0);
  });

  it("refuses what the catalogue does not allow the type to carry", async function () {
    const rows = [];
    const refused = [
      committed({ tenantId: "" }),
      committed({ resource: { type: "bookable", id: "B-1" } }),
      committed({ resource: { type: "booking" } }),
      committed({ related: { userId: "user-1" } }),
      committed({ related: { mail: "erika@example.test" } }),
      committed({ related: { bookableIds: [{ name: "Erika Muster" }] } }),
      committed({ related: { groupBookingId: 42 } }),
    ];

    for (const event of refused) {
      const err = await failing(publisherOver(rows).publish(event));
      assert.match(err?.message ?? "", /^domain event refused: /);
    }
    assert.strictEqual(rows.length, 0);
  });

  it("logs a refused announcement outside tests and announces nothing", async function () {
    const rows = [];
    sinon.stub(process.env, "NODE_ENV").value("production");

    const recorded = await publisherOver(rows).publish(
      committed({ type: "booking.exploded" }),
    );

    assert.strictEqual(recorded, null);
    assert.strictEqual(rows.length, 0);
  });

  it("answers null where the announcement cannot be recorded", async function () {
    const publisher = publisherOver([], {
      store: {
        record: async () => {
          throw new Error("database gone");
        },
      },
    });

    assert.strictEqual(await publisher.publish(committed()), null);
  });

  it("answers null without a database connection, at once", async function () {
    const started = Date.now();

    assert.strictEqual(await publish(committed()), null);
    assert.ok(Date.now() - started < 1000);
  });

  it("tells its listeners after the record, without waiting for them", async function () {
    const publisher = publisherOver();
    const told = [];
    let release;
    const slow = new Promise((resolve) => (release = resolve));
    publisher.onPublished(async (event) => {
      await slow;
      told.push(event.id);
    });
    publisher.onPublished(() => {
      throw new Error("a listener that fails");
    });

    const recorded = await publisher.publish(committed());

    assert.deepStrictEqual(told, []);
    release();
    await slow;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(told, [recorded.id]);
  });

  it("stops telling a listener that was taken off", async function () {
    const publisher = publisherOver();
    const told = [];
    const off = publisher.onPublished((event) => told.push(event.id));
    off();

    await publisher.publish(committed());
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(told, []);
  });

  it("records through the data manager by default, pending and due", async function () {
    const rows = installDomainEventStore();

    const recorded = await publish(committed());

    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].id, recorded.id);
    assert.ok(DomainEventManager.record.calledOnce);
    assert.strictEqual(recorded.webhook.status, "pending");
    assert.deepStrictEqual(recorded.webhook.nextAttemptAt, recorded.occurredAt);
  });
});

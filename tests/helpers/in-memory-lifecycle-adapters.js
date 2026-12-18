/**
 * In-memory adapters for the booking lifecycle seam (spec part 2, section
 * 10): every adapter records its calls and fails on demand, the store keeps
 * a write log and answers the conditional write the way the database does.
 * Modelled on `.scratch/architecture/booking-lifecycle/prototype/in-memory-adapters.js`.
 *
 * A test builds its own lifecycle instance over these:
 *
 *   const adapters = inMemoryAdapters({ bookings: [booking], failOn: { access: ["provision"] } });
 *   const lifecycle = createBookingLifecycle(adapters);
 */

const { ConflictError } = require("../../src/errors/BaseError");
const { Booking } = require("../../src/commons/entities/booking/booking");
const {
  GroupBooking,
} = require("../../src/commons/entities/groupBooking/groupBooking");
const {
  skip,
} = require("../../src/commons/services/booking-lifecycle/pipeline");
const {
  carriesHook,
  hooksAfter,
  endRequest,
  settleCancellation,
  cancellationTakenBack,
  snapshotOf,
  restored,
} = require("./hook-write");

const DOCUMENT_ID_FIELD = {
  receipt: "receiptId",
  invoice: "invoiceId",
  cancellation: "cancellationId",
  withdrawal: "withdrawalId",
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * A booking entity as `updateOne` stores it: the own fields of its hooks,
 * not their API form (`BookingHook#toJSON` masks the bank details).
 */
function toDocument(booking) {
  return clone({
    ...booking,
    hooks: (booking.hooks || []).map((hook) => ({ ...hook })),
  });
}

/**
 * An adapter of async methods that records every call, throws for the
 * operations named in `failOn` and answers `skip(skipReason)` for those
 * named in `skipOn` (a tenant without a payment service, say).
 *
 * @param {string} name The adapter's name, for the error message
 * @param {string[]} ops The method names to expose
 * @param {{ failOn?: string[], skipOn?: string[], skipReason?: string, returns?: Object<string, Function> }} [options]
 */
function recordingAdapter(
  name,
  ops,
  { failOn = [], skipOn = [], skipReason = "skipped", returns = {} } = {},
) {
  const adapter = {
    name,
    calls: [],
    failOn: new Set(failOn),
    skipOn: new Set(skipOn),
  };
  for (const op of ops) {
    adapter[op] = async (...args) => {
      adapter.calls.push({ op, args });
      if (adapter.failOn.has(op)) {
        throw new Error(`${name}.${op} failed (simulated)`);
      }
      if (adapter.skipOn.has(op)) {
        return skip(skipReason);
      }
      return returns[op] ? returns[op](...args) : undefined;
    };
  }
  return adapter;
}

/** The tenant the seam answers unless a test hands one in: no refund tiers. */
const DEFAULT_TENANT = Object.freeze({
  id: "tenant-1",
  cancellationRefundTiers: [],
});

/**
 * The booking store: rows keyed by id, handed out as `Booking` entities.
 * `save` is the conditional write of the spec (section 5): it only writes
 * where the stored state is `expectStatus` and answers the previous row;
 * otherwise it throws `ConflictError invalid_transition`, and with
 * `expectHook` the conflict it names where the row carries another hook;
 * with `hook` it writes that hook alone.
 * `restore` puts a
 * previous row back or takes one cancellation back, `remove` takes a row out. `failOn` takes `save` or `save <bookingId>`. The
 * recorded `save` call names the fields a write removes where it does.
 * `groups` are the group bookings the seam knows, by id, handed out as
 * `GroupBooking` entities without their members.
 */
function inMemoryStore(seed = [], tenant = DEFAULT_TENANT, groups = []) {
  const rows = new Map(seed.map((booking) => [booking.id, clone(booking)]));
  const groupRows = new Map(groups.map((group) => [group.id, clone(group)]));
  const store = {
    name: "store",
    rows,
    groups: groupRows,
    writes: [],
    calls: [],
    failOn: new Set(),
    async get(tenantId, id) {
      const row = rows.get(id);
      return row && row.tenantId === tenantId ? new Booking(clone(row)) : null;
    },
    async getTenant(tenantId) {
      return tenant && tenant.id === tenantId ? clone(tenant) : null;
    },
    async getGroup(tenantId, groupBookingId) {
      const row = groupRows.get(groupBookingId);
      return row && row.tenantId === tenantId
        ? new GroupBooking(clone(row))
        : null;
    },
    async getMany(tenantId, ids) {
      return ids
        .map((id) => rows.get(id))
        .filter((row) => row && row.tenantId === tenantId)
        .map((row) => new Booking(clone(row)));
    },
    async save(
      booking,
      {
        expectStatus,
        transition,
        unset = [],
        hook,
        expectHook,
        writeHooks = false,
        pendingRun,
      } = {},
    ) {
      store.calls.push({
        op: "save",
        args:
          unset.length > 0
            ? [booking.id, expectStatus, unset]
            : [booking.id, expectStatus],
      });
      if (store.failOn.has("save") || store.failOn.has(`save ${booking.id}`)) {
        throw new Error("store.save failed (simulated)");
      }
      const row = rows.get(booking.id);
      if (!row || row.status !== expectStatus) {
        throw new ConflictError("invalid_transition", {
          bookingId: booking.id,
          status: row?.status,
          transition,
        });
      }
      if (expectHook && !carriesHook(row, expectHook)) {
        throw new ConflictError(expectHook.conflict, { bookingId: booking.id });
      }
      const hooks = hook ? hooksAfter(row, hook) : null;
      if (hook && !hooks) {
        throw new ConflictError(hook.conflict, { bookingId: booking.id });
      }
      const previous = snapshotOf(row, { hook, writeHooks });
      // A hook alone is written without the rest of the booking.
      const next = hook ? clone({ ...row, hooks }) : toDocument(booking);
      if (!hook && !writeHooks) next.hooks = clone(row.hooks || []);
      for (const field of unset) {
        delete next[field];
      }
      if (pendingRun) next.cancellationRefund.pendingRun = pendingRun;
      rows.set(booking.id, next);
      store.writes.push({ id: booking.id, status: booking.status });
      return previous;
    },
    async remove(tenantId, id) {
      store.calls.push({ op: "remove", args: [tenantId, id] });
      rows.delete(id);
    },
    async restore(previous, { cancellation } = {}) {
      store.calls.push({ op: "restore", args: [previous.id] });
      const row = rows.get(previous.id);
      const back = cancellation
        ? cancellationTakenBack(
            row,
            previous,
            toDocument(cancellation.booking),
            cancellation.run,
          )
        : restored(row, previous);
      if (!back) return false;
      rows.set(previous.id, back);
      store.writes.push({
        id: previous.id,
        status: previous.status,
        restored: true,
      });
      return true;
    },
    async takeBackHook(previous, hook) {
      return endRequest(rows.get(previous.id), hook, { settled: false });
    },
    async settleCancellation(tenantId, ids, run) {
      for (const id of ids) settleCancellation(rows.get(id), run);
    },
    async settleCancellationRequest(tenantId, ids, hook) {
      for (const id of ids) endRequest(rows.get(id), hook, { settled: true });
    },
    /** The stamp of a payment link sent, on the rows. */
    async stampPaymentLinkSent(tenantId, ids, sentAt) {
      for (const id of ids) {
        const row = rows.get(id);
        if (row && row.tenantId === tenantId) row.paymentLinkSentAt = sentAt;
      }
    },
    /** The `$push` of an issued document, as the issuance does it. */
    attach(id, attachment) {
      const row = rows.get(id);
      row.attachments = [...(row.attachments || []), clone(attachment)];
    },
  };
  return store;
}

function inMemoryAccess(options) {
  return recordingAdapter(
    "access",
    ["hold", "provision", "update", "revoke", "refreshHolds"],
    {
      ...options,
      returns: {
        hold: () => [],
        provision: () => [],
        update: () => [],
        revoke: () => [],
        refreshHolds: () => [],
      },
    },
  );
}

/**
 * The issuance at the seam: numbers `receipt-1`, `receipt-2`, ... per type,
 * a second issue of a type at a booking a revision under the same number;
 * the attachment goes to the store rows and to the entities handed in.
 */
function inMemoryDocuments(store, options = {}) {
  const counters = {};
  const adapter = recordingAdapter("documents", ["issue", "remove"], options);
  const issue = adapter.issue;
  adapter.issue = async (params) => {
    await issue(params);
    const { bookingIds, type, bookings = [] } = params;
    const idField = DOCUMENT_ID_FIELD[type];
    const existing = bookingIds
      .flatMap((id) => store.rows.get(id)?.attachments || [])
      .filter((att) => att.type === type);
    const number =
      existing[0]?.[idField] ||
      `${type}-${(counters[type] = (counters[type] || 0) + 1)}`;
    const revision =
      existing.reduce((max, att) => Math.max(max, att.revision || 1), 0) + 1;
    const name = `${number}${revision > 1 ? `-r${revision}` : ""}.pdf`;
    const attachment = {
      type,
      name,
      title: name,
      [idField]: number,
      revision,
      timeCreated: Date.now(),
    };
    for (const id of bookingIds) {
      store.attach(id, attachment);
    }
    for (const booking of bookings) {
      booking.attachments = [...(booking.attachments || []), { ...attachment }];
    }
    return {
      attachment,
      number: `${number}-${revision}`,
      file: { name, buffer: Buffer.from(`%PDF-${name}`) },
    };
  };
  return adapter;
}

/**
 * The mail adapter at the seam: `send(type, ctx)` records
 * `{ op: "send", args: [type, ctx] }`; `failOn` and `skipOn` name notice
 * types (`BOOKING_CONFIRMATION`), a skipped one being a notice nobody gets
 * (`no_recipient`), or one the instance does not send with `mailDisabled`.
 */
function inMemoryMail({ failOn = [], skipOn = [], mailDisabled = false } = {}) {
  const adapter = {
    name: "mail",
    calls: [],
    failOn: new Set(failOn),
    skipOn: new Set(skipOn),
    async send(type, ctx) {
      adapter.calls.push({ op: "send", args: [type, ctx] });
      if (adapter.failOn.has(type)) {
        throw new Error(`mail.${type} failed (simulated)`);
      }
      if (adapter.skipOn.has(type)) {
        return skip("no_recipient");
      }
      if (mailDisabled) {
        return skip("mail_disabled");
      }
      return [];
    },
  };
  return adapter;
}

function inMemoryWorkflow(options) {
  return recordingAdapter("workflow", ["emit"], options);
}

/**
 * The payment adapter at the seam: `requestPayment` answers what the
 * provider answers - `paymentRequest`, the value of the payment request
 * (`{ form: "link" | "invoice" | "pending", paymentUrl?, files? }`), or
 * nothing where a test does not care what the provider says.
 */
function inMemoryPayment({ failOn, skipOn, paymentRequest } = {}) {
  return recordingAdapter("payment", ["requestPayment"], {
    failOn,
    skipOn,
    skipReason: "no_payment_service",
    returns:
      paymentRequest === undefined
        ? {}
        : { requestPayment: () => paymentRequest },
  });
}

/**
 * Every adapter at once, the way a test injects them at the one seam.
 *
 * @param {{ bookings?: Object[], groups?: Object[], tenant?: Object, failOn?: Object<string, string[]>, skipOn?: Object<string, string[]>, mailDisabled?: boolean, paymentRequest?: Object, clock?: () => number }} [options]
 */
function inMemoryAdapters({
  bookings = [],
  groups = [],
  tenant = DEFAULT_TENANT,
  failOn = {},
  skipOn = {},
  mailDisabled = false,
  paymentRequest,
  clock,
} = {}) {
  const store = inMemoryStore(bookings, tenant, groups);
  for (const op of failOn.store || []) {
    store.failOn.add(op);
  }
  return {
    store,
    access: inMemoryAccess({ failOn: failOn.access }),
    documents: inMemoryDocuments(store, { failOn: failOn.documents }),
    payment: inMemoryPayment({
      failOn: failOn.payment,
      skipOn: skipOn.payment,
      paymentRequest,
    }),
    mail: inMemoryMail({
      failOn: failOn.mail,
      skipOn: skipOn.mail,
      mailDisabled,
    }),
    workflow: inMemoryWorkflow({ failOn: failOn.workflow }),
    clock: clock || (() => 1_756_800_000_000),
  };
}

/**
 * The effect rows of an outcome as `phase adapter.op status` strings; the
 * row of one member of a group names it: `phase adapter.op bookingId status`.
 */
function effectTable(outcome) {
  return outcome.effects.map((effect) =>
    [
      effect.phase,
      `${effect.adapter}.${effect.op}`,
      ...(effect.bookingId ? [effect.bookingId] : []),
      effect.status,
    ].join(" "),
  );
}

module.exports = {
  inMemoryAdapters,
  inMemoryStore,
  DEFAULT_TENANT,
  recordingAdapter,
  effectTable,
  clone,
};

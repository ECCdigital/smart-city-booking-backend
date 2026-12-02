const { isRangeOverlap } = require("range-overlap");
const {
  overlapsBufferedInterval,
  widenQueryWindow,
} = require("../availability/booking-buffer");
const { Booking } = require("../entities/booking/booking");
const BookingModel = require("./models/bookingModel");
const BookableModel = require("./models/bookableModel");
const { BookableManager } = require("./bookable-manager");
const { NotFoundError } = require("../../errors/BaseError");
const {
  ownCondition,
  DOMAIN,
  PUBLIC,
} = require("../services/authorization/reach");
const { REACH } = require("../services/authorization/policy");
const { ownerKeyOf } = require("../services/authorization/table");
const { STATUS } = require("../services/booking-lifecycle/booking-state");
const {
  REFUND_STATE,
} = require("../services/payment/cancellation-refund-service");

/**
 * The condition of a reach on the bookings (ADR 0002). Under `public` there
 * is none: what the public sees of them is the handler's projection
 * (the anonymized list under `?public=true`), so the manager reads the tenant's records whole and the
 * handler shapes them - the offers alone have their projection in the
 * manager (ADR 0003).
 */
const condition = (scope) =>
  scope?.reach === REACH.PUBLIC ? {} : ownCondition("booking", scope);

/**
 * The fields of a booking that the customer upload service and its job
 * write with atomic updates of their own (`addCustomerUpload`,
 * `reviewCustomerUpload`, ...). A write of the whole booking never carries
 * them: it holds them as read, and a customer upload or check in between
 * would be undone. Only a new booking - the checkout with its files -
 * gets them, on insert.
 */
const CUSTOMER_UPLOAD_FIELDS = Object.freeze([
  "customerUploads",
  "customerUploadRequests",
  "customerUploadNotices",
  "customerUploadEndedAt",
]);

/**
 * The moments of the invoice and payment link notices that their routes
 * and the payment link mail write with atomic updates of their own
 * (`setInvoiceNoticeDismissedAt`, `setPaymentLinkSentAt`,
 * `setPaymentLinkNoticeDismissedAt`). Like the customer uploads, a write
 * of the whole booking never carries them, and a restore keeps them as
 * stored: a dismissal or a link sent in between is not undone.
 */
const NOTICE_FIELDS = Object.freeze([
  "invoiceNoticeDismissedAt",
  "paymentLinkSentAt",
  "paymentLinkNoticeDismissedAt",
]);

/** The fields a write of the whole booking leaves to their atomic writes. */
const WRITTEN_APART = Object.freeze([
  ...CUSTOMER_UPLOAD_FIELDS,
  ...NOTICE_FIELDS,
]);

/**
 * The hooks, the open requests of a booking: a write of the whole booking
 * leaves them alone unless it means to change them, so a request that came
 * in since the booking was read is not undone. A restore puts them back only
 * where the write it undoes changed them (`snapshotOf`).
 */
const HOOKS_FIELD = "hooks";

/**
 * A booking split for a write: `rest` to set, `onInsert` the fields written
 * apart it carries, for a new booking alone. Leaves the entity as it is.
 *
 * @param {Booking} bookingEntity
 * @param {{ withHooks?: boolean }} [options] Whether the hooks are set too
 * @returns {{rest: Object, onInsert: Object}}
 */
function splitForWrite(bookingEntity, { withHooks = false } = {}) {
  const apart = withHooks ? WRITTEN_APART : [...WRITTEN_APART, HOOKS_FIELD];
  const rest = {};
  const onInsert = {};
  for (const [field, value] of Object.entries(bookingEntity)) {
    if (!apart.includes(field)) {
      rest[field] = value;
    } else if (value !== undefined) {
      onInsert[field] = value;
    }
  }
  return { rest, onInsert };
}

/**
 * The document before a conditional write as an abort restores it: with its
 * hooks where the write changed them, also where there were none, without
 * them where it left them alone.
 *
 * @param {Object|null} previous
 * @param {{ withHooks: boolean }} options
 * @returns {Object|null}
 */
function snapshotOf(previous, { withHooks }) {
  if (!previous) return null;
  const { [HOOKS_FIELD]: hooks = [], ...rest } = previous;
  return withHooks ? { ...rest, [HOOKS_FIELD]: hooks } : rest;
}

/** The `$unset` of some fields, or nothing. */
const unsetOf = (unsetFields) =>
  unsetFields.length === 0
    ? {}
    : { $unset: Object.fromEntries(unsetFields.map((field) => [field, ""])) };

/**
 * The filter of `storeBookingIfStatus` with `expectHook`: the hook of the
 * type by its id, or none of the type where the id is `null`; nothing
 * without a condition.
 */
function hookConditionOf(expectHook) {
  if (!expectHook) return {};
  return expectHook.id === null
    ? { "hooks.type": { $ne: expectHook.type } }
    : { hooks: { $elemMatch: { type: expectHook.type, id: expectHook.id } } };
}

/**
 * The update pipeline that puts the hook in place of every hook of its type:
 * taking the old ones out and putting the new one in is one operation, so
 * of two requests racing exactly one is left. The hook stands as a literal,
 * no value of it read as an expression.
 */
function inPlaceOfType(hook) {
  const others = {
    $filter: {
      input: { $ifNull: ["$hooks", []] },
      as: "hook",
      cond: { $ne: ["$$hook.type", hook.type] },
    },
  };
  const literals = [{ $literal: { ...hook } }];
  return [{ $set: { hooks: { $concatArrays: [others, literals] } } }];
}

/**
 * The update pipeline that takes out the hooks of its type that stood before
 * the one stored with the id of the hook. One that came in after it is newer
 * and stays, so of two requests the later one is left, whichever is settled
 * first.
 */
function inPlaceOfOlder(hook) {
  const at = { $indexOfArray: ["$hooks.id", hook.id] };
  const kept = {
    $filter: {
      input: { $range: [0, { $size: "$hooks" }] },
      as: "index",
      cond: {
        $or: [
          { $gte: ["$$index", at] },
          { $ne: [{ $arrayElemAt: ["$hooks.type", "$$index"] }, hook.type] },
        ],
      },
    },
  };
  const each = { $arrayElemAt: ["$hooks", "$$index"] };
  return [
    { $set: { hooks: { $map: { input: kept, as: "index", in: each } } } },
  ];
}

/**
 * The fields a cancellation writes: the state with its flags, the reason,
 * the refund audit and the hooks of the requests it ends.
 */
const CANCELLATION_FIELDS = Object.freeze([
  "status",
  "isCommitted",
  "isPayed",
  "isRejected",
  "rejectionReason",
  "cancellationRefund",
  HOOKS_FIELD,
]);

/**
 * The update pipeline that takes the write of a cancellation back: its own
 * fields are as before. Of the others the write, which is of the whole
 * booking, may have undone a change that came in since the booking was
 * read: that is back too, unless the field was changed once more since.
 *
 * @param {Object} previous The document before the write
 * @param {Object} written The fields it wrote
 */
function cancellationTakenBack(previous, written) {
  const before = (field) =>
    previous[field] === undefined ? "$$REMOVE" : { $literal: previous[field] };
  const asWritten = (field) => ({ $literal: written[field] });
  const undone = Object.keys(written).filter(
    (field) =>
      !["_id", "__v", ...CANCELLATION_FIELDS].includes(field) &&
      written[field] !== undefined &&
      JSON.stringify(written[field]) !== JSON.stringify(previous[field]),
  );
  return [
    {
      $set: Object.fromEntries([
        ...CANCELLATION_FIELDS.map((field) => [field, before(field)]),
        ...undone.map((field) => [
          field,
          {
            $cond: [
              { $eq: [`$${field}`, asWritten(field)] },
              before(field),
              `$${field}`,
            ],
          },
        ]),
      ]),
    },
  ];
}

/** The condition and the change of a write of one hook. */
function hookWriteOf({ push, pull, replace, add }) {
  if (push) {
    return {
      condition: { "hooks.type": { $ne: push.type } },
      change: { $push: { hooks: { ...push } } },
    };
  }
  if (pull) {
    return {
      condition: { "hooks.id": pull.id },
      change: { $pull: { hooks: { id: pull.id } } },
    };
  }
  if (add) {
    return { condition: {}, change: { $push: { hooks: { ...add } } } };
  }
  return { condition: {}, change: inPlaceOfType(replace) };
}

/**
 * The condition of a reach on the bookings a decision is asked for
 * (`booking.commit`, `booking.reject` and the same of a group). Under
 * `own` the owner key of these entries goes over the bookables
 * (`requestsFor` in `OWNER_KEY`): the requests - no booking that is
 * decided already - whose every bookable names the user, the assigned
 * user (glossary "Zugewiesener User"). The booking's own owner key, the
 * booker, is not asked: a booker decides no request by having made it. A
 * booking without a bookable is nobody's. Every other reach as of
 * `ownCondition`: nothing under `any` and `domain`, a throw without one.
 *
 * @param {string} tenantId
 * @param {{reach: string, userId?: string|null}} scope
 * @param {Object} [options]
 * @param {boolean} [options.decided=false] - Leaves the state out: the
 *   decider reads back what they just decided.
 * @returns {Promise<Object>} The condition to spread into the query.
 */
async function decisionCondition(tenantId, scope, { decided = false } = {}) {
  if (scope?.reach !== REACH.OWN) {
    return ownCondition("booking", scope);
  }
  if (!scope.userId) {
    throw new Error("authorization: reach own without a user");
  }
  const { requestsFor } = ownerKeyOf("booking", "commit");
  const assigned = await BookableManager.getBookableIdsNaming(
    tenantId,
    requestsFor,
    scope.userId,
  );
  return {
    ...(!decided && { status: STATUS.REQUESTED }),
    "bookableItems.0": { $exists: true },
    bookableItems: {
      $not: { $elemMatch: { bookableId: { $nin: assigned } } },
    },
  };
}

/**
 * The condition of a reach on the bookings of one bookable
 * (`bookable.relatedBookings`): under `own` the user's own bookings of it
 * - and all of them where the route's second question
 * (`bookable.assignedBookings`) reaches the bookable: it is assigned to
 * the user (glossary "Zugewiesener User"), so it is theirs, and its
 * bookings are the domain's to read (ADR 0002).
 *
 * @param {string} tenantId
 * @param {string} bookableId
 * @param {{reach: string, userId?: string|null}} scope
 * @param {Object<string, string|null>} [reaches] - The decided reaches of
 *   the route (`reachesOf`), for a caller that reads for it.
 * @returns {Promise<Object>} The condition to spread into the query.
 */
async function conditionAtBookable(tenantId, bookableId, scope, reaches) {
  if (scope?.reach === REACH.OWN && reaches?.assignedBookings === REACH.OWN) {
    const { key } = ownerKeyOf("bookable", "assignedBookings");
    const [assigned] = await BookableManager.getBookableIdsNaming(
      tenantId,
      key,
      scope.userId,
      [bookableId],
    );
    if (assigned) {
      return {};
    }
  }
  return condition(scope);
}

/** A bookable without the user assigned to it; a copy, the same prototype. */
function withoutAssignedUser(bookable) {
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(bookable)),
    bookable,
  );
  delete copy.assignedUserId;
  return copy;
}

/**
 * Data Manager for Booking objects.
 */
class BookingManager {
  /**
   * The public's view of a tenant's bookings (ADR 0003): the bookings of
   * the bookables the public's list carries, and none of another - a
   * tenant without a public projection has no list, and the bookable
   * manager throws its `tenant_not_found`. The anonymizing is the
   * handler's; which bookings are the public's is the manager's.
   */
  static async _ofListedBookables(tenantId, bookings) {
    const listed = await BookableManager.getBookables(tenantId, PUBLIC);
    const listedIds = new Set(listed.map((bookable) => bookable.id));
    return bookings.filter((booking) =>
      (booking.bookableIds || []).every((id) => listedIds.has(id)),
    );
  }

  /**
   * The entities of some documents as a reach sees them: under `own` - the
   * booker reading their bookings - without the refund state (glossary
   * "Erstattungsstand"), which is the administration's.
   */
  static async _toEntities(rawBookings, scope) {
    const bookings = rawBookings.map((doc) => doc.toEntity());
    await BookingManager._enrichBookingsWithCustomFields(bookings);
    if (scope?.reach === REACH.OWN) {
      bookings.forEach((booking) => booking.hideRefundState());
    }
    return bookings;
  }

  static async _enrichBookingsWithCustomFields(bookings) {
    if (!bookings.length) {
      return bookings;
    }

    const bookingsByTenant = bookings.reduce((groups, booking) => {
      if (!groups.has(booking.tenantId)) {
        groups.set(booking.tenantId, []);
      }
      groups.get(booking.tenantId).push(booking);
      return groups;
    }, new Map());

    await Promise.all(
      [...bookingsByTenant.entries()].map(
        async ([tenantId, tenantBookings]) => {
          const { instanceFields, tenantFields } =
            await BookableManager.getCustomFieldDefinitions(tenantId);

          const bookableIds = [
            ...new Set(
              tenantBookings.flatMap((booking) =>
                booking.bookableItems.map((item) => item.bookableId),
              ),
            ),
          ];

          const bookables = await BookableManager.getBookablesByIds(
            tenantId,
            bookableIds,
            DOMAIN,
          );
          const bookableFieldsById = new Map(
            bookables.map((bookable) => [
              bookable.id,
              bookable.customFieldDefinitions || [],
            ]),
          );

          for (const booking of tenantBookings) {
            const bookingBookableIds = [
              ...new Set(booking.bookableItems.map((item) => item.bookableId)),
            ];
            const bookableFields = bookingBookableIds.flatMap(
              (bookableId) => bookableFieldsById.get(bookableId) || [],
            );

            booking.enrichCustomFields({
              instanceFields,
              tenantFields,
              bookableFields,
            });
          }
        },
      ),
    );

    return bookings;
  }

  /**
   * Get all bookings related to a tenant
   * @param {string} tenantId Identifier of the tenant
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @param {Object} [options]
   * @param {boolean} [options.populate=false] Carry the primary bookable
   *   and the workflow status of each booking as `_populated`, read by
   *   the domain: a booking within reach brings its dependents along
   * @param {string} [options.refundState] Only the bookings in this
   *   refund state (glossary "Erstattungsstand")
   * @returns {Promise<Booking[]>} List of bookings
   */
  static async getTenantBookings(
    tenantId,
    scope,
    { populate = false, refundState } = {},
  ) {
    const reach = condition(scope);
    // The booker's view has no refund state, so under `own` nothing is in
    // one: the filter must not tell what the booking itself does not.
    if (refundState && scope?.reach === REACH.OWN) {
      return [];
    }
    const rawBookings = await BookingModel.find({
      tenantId: tenantId,
      ...(refundState && { "cancellationRefund.refundState": refundState }),
      ...reach,
    });
    let bookings = await BookingManager._toEntities(rawBookings, scope);
    if (scope?.reach === REACH.PUBLIC) {
      bookings = await BookingManager._ofListedBookables(tenantId, bookings);
    }
    if (populate) {
      await BookingManager._populate(bookings, scope);
    }
    return bookings;
  }

  /**
   * The primary bookable of a booking: the one it names, else the first
   * of its items.
   *
   * @param {Booking} booking
   * @returns {string|null}
   */
  static _primaryBookableIdOf(booking) {
    return booking.bookableId ?? booking.bookableItems?.[0]?.bookableId ?? null;
  }

  /**
   * The dependents of some bookings the caller may embed: the primary
   * bookable with its custom fields and the workflow status, read by the
   * domain (ADR 0002), one bookable query and one workflow read per tenant.
   * Under `own` - the booker reading their bookings - the bookable comes
   * without the user assigned to it (`assignedUserId`): the booker is not
   * told a person.
   *
   * @param {Booking[]} bookings
   * @param {{reach?: string}} [scope] The reach the bookings were read under
   * @returns {Promise<void>}
   */
  static async _populate(bookings, scope) {
    // The workflow service reads the bookings through this manager; the
    // require waits until the module is whole.
    const WorkflowService = require("../services/workflow/workflow-service");

    const byTenant = new Map();
    for (const booking of bookings) {
      if (!byTenant.has(booking.tenantId)) byTenant.set(booking.tenantId, []);
      byTenant.get(booking.tenantId).push(booking);
    }

    await Promise.all(
      [...byTenant.entries()].map(async ([tenantId, tenantBookings]) => {
        const bookableIds = [
          ...new Set(
            tenantBookings
              .map(BookingManager._primaryBookableIdOf)
              .filter(Boolean),
          ),
        ];
        const [bookables, workflowStatusMap] = await Promise.all([
          BookableManager.getBookablesByIdsWithCustomFields(
            tenantId,
            bookableIds,
            DOMAIN,
          ),
          WorkflowService.getWorkflowStatusMap(tenantId),
        ]);
        const bookableById = new Map(
          bookables.map((b) => [
            b.id,
            scope?.reach === REACH.OWN ? withoutAssignedUser(b) : b,
          ]),
        );

        for (const booking of tenantBookings) {
          const bookableId = BookingManager._primaryBookableIdOf(booking);
          booking._populated = {
            bookable: bookableId ? bookableById.get(bookableId) ?? null : null,
            workflowStatus: WorkflowService.resolveWorkflowStatus(
              workflowStatusMap,
              booking.id,
            ),
          };
        }
      }),
    );
  }

  /**
   * Get bookings by IDs
   * @param {string} tenantId Identifier of the tenant
   * @param {string[]} bookingIds Array of booking IDs
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>} List of bookings
   */
  static async getBookings(tenantId, bookingIds, scope) {
    const rawBookings = await BookingModel.find({
      tenantId: tenantId,
      id: { $in: bookingIds },
      ...condition(scope),
    });
    return BookingManager._toEntities(rawBookings, scope);
  }

  /**
   * A booking that carries a hook, where only the hook is known; any of
   * them where several carry the same one, as the dates of a series'
   * cancellation request do.
   * @param {string} tenantId Identifier of the tenant
   * @param {string} hookId
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking|null>} Booking or null
   */
  static async getBookingByHookId(tenantId, hookId, scope) {
    const rawBooking = await BookingModel.findOne({
      tenantId: tenantId,
      "hooks.id": hookId,
      ...condition(scope),
    });
    if (!rawBooking) return null;
    const [booking] = await BookingManager._toEntities([rawBooking], scope);
    return booking;
  }

  /**
   * Get all bookings related to a bookable object
   * @param {string} tenantId Identifier of the tenant
   * @param {string} bookableId Bookable ID
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @param {Object<string, string|null>} [reaches] The decided reaches of
   *   the route that asks (`reachesOf`): where `assignedBookings` reaches
   *   the bookable - it is assigned to the user - `own` narrows nothing
   * @returns {Promise<Booking[]>} List of bookings
   */
  static async getRelatedBookings(tenantId, bookableId, scope, reaches) {
    const rawBookings = await BookingModel.find({
      tenantId: tenantId,
      "bookableItems.bookableId": bookableId,
      ...(await conditionAtBookable(tenantId, bookableId, scope, reaches)),
    });
    return BookingManager._toEntities(rawBookings, scope);
  }

  /**
   * Get bookings related to multiple bookables
   * @param {string} tenantId Identifier of the tenant
   * @param {string[]} bookableIds Array of bookable IDs
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>} List of bookings
   */
  static async getRelatedBookingsBatch(tenantId, bookableIds, scope) {
    const rawBookings = await BookingModel.find({
      tenantId: tenantId,
      "bookableItems.bookableId": { $in: bookableIds },
      ...condition(scope),
    });
    return BookingManager._toEntities(rawBookings, scope);
  }

  /**
   * The bookings assigned to a user, in one tenant or across all.
   * @param {string} userId The assigned user
   * @param {string|null} tenantId The tenant, or null for every tenant
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002); the domain reads "my bookings" for
   *   the route and says `DOMAIN`; none is a programming error
   * @param {Object} [options]
   * @param {boolean} [options.populate=false] As of `getTenantBookings`
   * @returns {Promise<Booking[]>} List of bookings
   */
  static async getAssignedBookings(
    userId,
    tenantId,
    scope,
    { populate = false } = {},
  ) {
    const rawBookings = await BookingModel.find({
      assignedUserId: userId,
      ...(tenantId ? { tenantId } : {}),
      ...condition(scope),
    });
    const bookings = await BookingManager._toEntities(rawBookings, scope);
    // The assigned user is the booker, whatever reach the read runs under:
    // the refund state is the administration's.
    bookings.forEach((booking) => booking.hideRefundState());
    if (populate) {
      await BookingManager._populate(bookings, { reach: REACH.OWN });
    }
    return bookings;
  }

  /**
   * The number of bookings assigned to a user across every tenant (the
   * preview of a suspension).
   * @param {string} userId The assigned user
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002); the domain says `DOMAIN`
   * @returns {Promise<number>}
   */
  static async countAssignedBookings(userId, scope) {
    return BookingModel.countDocuments({
      assignedUserId: userId,
      ...condition(scope),
    });
  }

  /**
   * Get a specific booking
   * @param {string} id Booking ID
   * @param {string} tenantId Tenant ID
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @param {Object} [options]
   * @param {boolean} [options.populate=false] As of `getTenantBookings`
   * @returns {Promise<Booking|null>} Booking or null
   */
  static async getBooking(id, tenantId, scope, { populate = false } = {}) {
    const rawBooking = await BookingModel.findOne({
      id: id,
      tenantId: tenantId,
      ...condition(scope),
    });

    if (!rawBooking) {
      return null;
    }

    const [booking] = await BookingManager._toEntities([rawBooking], scope);
    if (populate) {
      await BookingManager._populate([booking], scope);
    }
    return booking;
  }

  /**
   * The booking a decision is asked for (commit, reject), within the reach
   * of the route: under `own` a request for bookables that are all
   * assigned to the user (`decisionCondition`), never the booker's own.
   * @param {string} id Booking ID
   * @param {string} tenantId Tenant ID
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002); none is a programming error
   * @returns {Promise<Booking|null>} Booking or null
   */
  static async getBookingToDecide(id, tenantId, scope) {
    const rawBooking = await BookingModel.findOne({
      id: id,
      tenantId: tenantId,
      ...(await decisionCondition(tenantId, scope)),
    });
    if (!rawBooking) {
      return null;
    }
    const [booking] = await BookingManager._toEntities([rawBooking], scope);
    return booking;
  }

  /**
   * How many of some bookings a decision may be asked for, within the
   * reach: what the group booking manager asks of the members of a group.
   * @param {string} tenantId Tenant ID
   * @param {string[]} bookingIds Booking IDs
   * @param {{reach: string, userId?: string|null}} scope As of
   *   `getBookingToDecide`
   * @param {Object} [options]
   * @param {boolean} [options.decided=false] As of `decisionCondition`
   * @returns {Promise<number>}
   */
  static async countBookingsToDecide(tenantId, bookingIds, scope, options) {
    return BookingModel.countDocuments({
      tenantId: tenantId,
      id: { $in: bookingIds },
      ...(await decisionCondition(tenantId, scope, options)),
    });
  }

  /**
   * Store a booking (create or update). An existing one keeps its hooks.
   * @param {Booking|Object} booking Booking to store
   * @param {boolean} upsert Whether to create if not exists
   * @param {{ unset?: string[] }} [options] Optional fields to remove via $unset
   * @returns {Promise<Booking>} The stored booking
   */
  static async storeBooking(booking, upsert = true, options = {}) {
    const bookingEntity =
      booking instanceof Booking ? booking : new Booking(booking);

    bookingEntity.validate();

    const unsetFields = Array.isArray(options.unset) ? options.unset : [];
    const filter = { id: bookingEntity.id, tenantId: bookingEntity.tenantId };

    for (const field of unsetFields) {
      delete bookingEntity[field];
    }
    // The fields of customer uploads and the hooks only for a new booking:
    // an existing one keeps what their own writes stored.
    const { rest, onInsert } = splitForWrite(bookingEntity);
    const update = { $set: rest, ...unsetOf(unsetFields) };
    if (upsert && Object.keys(onInsert).length > 0) {
      update.$setOnInsert = onInsert;
    }

    await BookingModel.updateOne(filter, update, { upsert });

    return bookingEntity;
  }

  /**
   * The conditional write of the booking lifecycle (spec part 2, section 5):
   * writes the booking only where the stored one is in `expectStatus`, in one
   * atomic operation, and answers the document as it was before - the
   * snapshot an abort restores with {@link replaceBooking}. No match answers
   * `null`; the caller reads the state and raises the guard error.
   *
   * With `hook` the write is of one hook alone, the rest of the stored
   * booking untouched: `push` adds the hook where the booking carries none
   * of its type yet, `pull` removes the hook it names by its id where the
   * booking still carries that very hook - not one that replaced it
   * meanwhile -, `replace` puts the hook in place of every hook of its
   * type, `add` puts it beside them, until `settleCancellationRequest` takes
   * them out. So a step that changes only a hook - a withdrawal request, its
   * rejection, a cancellation request - never writes back fields another
   * write changed.
   *
   * With `expectHook` the whole booking is written, but only where the
   * stored one still carries the hook of that type by its id - or, with
   * the id `null`, none of that type: the acceptance of a withdrawal takes
   * over the request the staff saw, not one that replaced it.
   *
   * The hooks of the stored booking stay as they are, unless `writeHooks`
   * says that the transition changes them - one that ends the open requests.
   * A snapshot of a write that left them alone does not carry them, so an
   * abort leaves them alone too.
   *
   * With `pendingRun` the refund audit it writes names the run of a
   * cancellation of several bookings that is not through with all of them
   * yet: until `settleCancellation` it may still be taken back.
   *
   * @param {Booking|Object} booking The booking to store
   * @param {string} expectStatus The state the stored booking must be in
   * @param {{ unset?: string[], writeHooks?: boolean, hook?: { push?: Object, pull?: Object, replace?: Object, add?: Object }, expectHook?: { type: string, id: string|null }, pendingRun?: string }} [options]
   *   Fields to remove from the document with the write (`reinstate` drops
   *   the refund audit), or the one hook to add, to remove or to put in place
   *   of those of its type, or the hook the stored booking must carry, or the
   *   run of the cancellation
   * @returns {Promise<Object|null>} The previous document, or null
   */
  static async storeBookingIfStatus(booking, expectStatus, options = {}) {
    const bookingEntity =
      booking instanceof Booking ? booking : new Booking(booking);

    // A hook alone writes nothing else of the booking, so only the hook
    // is checked (`BookingHook.create`), not the booking as it was read.
    if (options.hook) {
      return await BookingManager._storeHookIfStatus(
        bookingEntity,
        expectStatus,
        options.hook,
      );
    }

    bookingEntity.validate();

    const unsetFields = Array.isArray(options.unset) ? options.unset : [];
    for (const field of unsetFields) {
      delete bookingEntity[field];
    }
    // Never the fields of customer uploads and notices: the booking
    // exists, and they are their atomic writes'.
    const { rest } = splitForWrite(bookingEntity, {
      withHooks: options.writeHooks === true,
    });
    if (options.pendingRun) {
      rest.cancellationRefund = {
        ...rest.cancellationRefund,
        pendingRun: options.pendingRun,
      };
    }
    const update = { $set: rest, ...unsetOf(unsetFields) };

    const previous = await BookingModel.findOneAndUpdate(
      {
        id: bookingEntity.id,
        tenantId: bookingEntity.tenantId,
        status: expectStatus,
        ...hookConditionOf(options.expectHook),
      },
      update,
      { upsert: false, new: false },
    ).lean();
    return snapshotOf(previous, { withHooks: options.writeHooks === true });
  }

  /**
   * The write of `storeBookingIfStatus` with `hook`: one hook added where
   * the booking carries none of its type or beside those it carries, one
   * hook put in place of every hook of its type, or one hook removed by its
   * id where the booking still carries it; all under the state.
   */
  static async _storeHookIfStatus(bookingEntity, expectStatus, hook) {
    const { condition, change } = hookWriteOf(hook);
    const previous = await BookingModel.findOneAndUpdate(
      {
        id: bookingEntity.id,
        tenantId: bookingEntity.tenantId,
        status: expectStatus,
        ...condition,
      },
      change,
      { upsert: false, new: false },
    ).lean();
    return snapshotOf(previous, { withHooks: true });
  }

  /**
   * Takes back a hook written with `add`: it goes by its id, those it stood
   * beside and the rest of the booking stay as they are by now. Where the
   * booking does not carry it any more - a newer one or a cancellation took
   * it along - nothing changes.
   *
   * @param {Object} previous What `storeBookingIfStatus` answered
   * @param {Object} hook The hook it wrote
   * @returns {Promise<boolean>} Whether the booking still carried it
   */
  static async takeBackHook(previous, hook) {
    const carriers = await BookingManager._endRequest(
      previous.tenantId,
      [previous.id],
      { id: hook.id, settled: false },
      { $pull: { hooks: { id: hook.id } } },
    );
    return carriers > 0;
  }

  /**
   * Settles a cancellation request written with `add` at each of its
   * bookings: there it takes the place of every older one. A booking that
   * does not carry it any more stays as it is.
   *
   * @param {string} tenantId Tenant ID
   * @param {string[]} bookingIds The bookings it was written at
   * @param {Object} hook The request
   * @returns {Promise<void>}
   */
  static async settleCancellationRequest(tenantId, bookingIds, hook) {
    await BookingManager._endRequest(
      tenantId,
      bookingIds,
      { id: hook.id, settled: true },
      inPlaceOfOlder(hook),
    );
  }

  /**
   * The end of a request written with `add`: the `change` where a booking
   * carries it. A cancellation that may still be taken back has taken it
   * along, and brings it back with the booking: how it ended is noted there
   * for `takeBackCancellation`. Should the booking be back before the note,
   * it carries the request again, so the change is tried once more.
   *
   * @param {string} tenantId Tenant ID
   * @param {string[]} bookingIds The bookings it was written at
   * @param {{ id: string, settled: boolean }} ended The request, and whether
   *   it stands or failed
   * @param {Object} change What its end changes where it is carried
   * @returns {Promise<number>} At how many bookings it was carried
   */
  static async _endRequest(tenantId, bookingIds, ended, change) {
    const named = { tenantId, id: { $in: bookingIds } };
    const end = async () => {
      const { matchedCount } = await BookingModel.updateMany(
        { ...named, "hooks.id": ended.id },
        change,
      );
      return matchedCount;
    };
    const carriers = await end();
    if (carriers === bookingIds.length) return carriers;
    await BookingModel.updateMany(
      { ...named, "cancellationRefund.pendingRun": { $exists: true } },
      { $push: { "cancellationRefund.endedRequests": ended } },
    );
    return Math.max(carriers, await end());
  }

  /**
   * Takes back a cancellation written with `pendingRun`: what it changed is
   * as before, anything else stays as it is by now. Only while the booking
   * still carries that very cancellation as it was written: one reinstated,
   * cancelled again or settled since stays, and where it is still that
   * cancellation, with its refund or payment state set since, it stands for
   * good. A cancellation request that came back with it and has ended since
   * ends here too.
   *
   * @param {Object} previous What `storeBookingIfStatus` answered
   * @param {Booking|Object} written The booking it wrote
   * @param {string} run The `pendingRun` it wrote
   * @returns {Promise<boolean>} Whether the cancellation was taken back
   */
  static async takeBackCancellation(previous, written, run) {
    const { id, tenantId } = previous;
    const { refundState = null, paymentState = null } =
      written.cancellationRefund;
    const { rest } = splitForWrite(written, { withHooks: true });
    const found = await BookingModel.collection.findOneAndUpdate(
      {
        id,
        tenantId,
        status: written.status,
        "cancellationRefund.pendingRun": run,
        "cancellationRefund.refundState": refundState,
        "cancellationRefund.paymentState": paymentState,
      },
      cancellationTakenBack(previous, rest),
      { returnDocument: "before" },
    );
    if (!found) {
      await BookingManager.settleCancellation(tenantId, [id], run);
      return false;
    }
    for (const ended of found.cancellationRefund.endedRequests ?? []) {
      const request = previous.hooks.find((hook) => hook.id === ended.id);
      if (!request) continue;
      if (ended.settled) {
        await BookingManager.settleCancellationRequest(tenantId, [id], request);
      } else {
        await BookingManager.takeBackHook(previous, request);
      }
    }
    return true;
  }

  /**
   * Settles a cancellation of several bookings written with `pendingRun`:
   * it is through, nothing takes it back any more.
   *
   * @param {string} tenantId Tenant ID
   * @param {string[]} bookingIds The bookings it was written at
   * @param {string} run The `pendingRun` it wrote
   * @returns {Promise<void>}
   */
  static async settleCancellation(tenantId, bookingIds, run) {
    await BookingModel.updateMany(
      {
        tenantId,
        id: { $in: bookingIds },
        "cancellationRefund.pendingRun": run,
      },
      {
        $unset: {
          "cancellationRefund.pendingRun": "",
          "cancellationRefund.endedRequests": "",
        },
      },
    );
  }

  /**
   * Sets the refund state of a booking that carries one (glossary
   * "Erstattungsstand") with one atomic write of those fields alone: a
   * booking without a refund state - not cancelled, nothing to refund,
   * reinstated in between - is no match and answers `null`, and so is one
   * already in that state, whose moment and person stay. `completed`
   * records the moment and the person; `open` drops both.
   *
   * @param {string} tenantId Tenant ID
   * @param {string} bookingId Booking ID
   * @param {{ refundState: string, completedAt?: number, completedByUserId?: string|null }} state
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller writes under (ADR 0002)
   * @returns {Promise<Booking|null>} The booking as written, or null
   */
  static async setRefundState(
    tenantId,
    bookingId,
    { refundState, completedAt, completedByUserId = null },
    scope,
  ) {
    return BookingManager._setSettlementState(
      "refund",
      tenantId,
      bookingId,
      { state: refundState, completedAt, completedByUserId },
      scope,
    );
  }

  /**
   * Sets the payment state of a booking that carries one - the fee an
   * unpaid booking owes after its cancellation - as `setRefundState` does
   * the refund state.
   *
   * @param {string} tenantId Tenant ID
   * @param {string} bookingId Booking ID
   * @param {{ paymentState: string, completedAt?: number, completedByUserId?: string|null }} state
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller writes under (ADR 0002)
   * @returns {Promise<Booking|null>} The booking as written, or null
   */
  static async setPaymentState(
    tenantId,
    bookingId,
    { paymentState, completedAt, completedByUserId = null },
    scope,
  ) {
    return BookingManager._setSettlementState(
      "payment",
      tenantId,
      bookingId,
      { state: paymentState, completedAt, completedByUserId },
      scope,
    );
  }

  /**
   * The one write of `setRefundState` and `setPaymentState`: the fields
   * `<kind>State`, `<kind>CompletedAt` and `<kind>CompletedByUserId` of the
   * refund audit.
   */
  static async _setSettlementState(
    kind,
    tenantId,
    bookingId,
    { state, completedAt, completedByUserId },
    scope,
  ) {
    const stateField = `cancellationRefund.${kind}State`;
    const completion = {
      [`cancellationRefund.${kind}CompletedAt`]: completedAt,
      [`cancellationRefund.${kind}CompletedByUserId`]: completedByUserId,
    };
    const rawBooking = await BookingModel.findOneAndUpdate(
      {
        id: bookingId,
        tenantId: tenantId,
        [stateField]: { $exists: true, $ne: state },
        ...condition(scope),
      },
      state === REFUND_STATE.COMPLETED
        ? { $set: { [stateField]: state, ...completion } }
        : {
            $set: { [stateField]: state },
            $unset: Object.fromEntries(
              Object.keys(completion).map((field) => [field, ""]),
            ),
          },
      { new: true },
    );

    if (!rawBooking) {
      return null;
    }
    const [booking] = await BookingManager._toEntities([rawBooking], scope);
    return booking;
  }

  /**
   * Puts a previous document back as a whole, as
   * {@link storeBookingIfStatus} answered it: what the document did not
   * carry is gone again, unlike a `$set` of it. The fields of customer
   * uploads and notices stay as stored now, in the same write: an upload,
   * check, dismissal or link sent since the snapshot is not undone. So do
   * the hooks where the snapshot carries none: its write left them alone.
   *
   * @param {Object} document The document to put back
   * @returns {Promise<void>}
   */
  static async replaceBooking(document) {
    const { rest: fields } = splitForWrite(document, { withHooks: true });
    delete fields._id;
    delete fields.__v;
    const kept = ["_id", ...WRITTEN_APART];
    if (!document[HOOKS_FIELD]) kept.push(HOOKS_FIELD);
    // An update pipeline on the driver: the snapshot as a literal (no value
    // of it read as an expression), the fields kept from the stored document.
    await BookingModel.collection.updateOne(
      { id: fields.id, tenantId: fields.tenantId },
      [
        {
          $replaceWith: {
            $mergeObjects: [
              { $literal: fields },
              Object.fromEntries(kept.map((field) => [field, `$${field}`])),
            ],
          },
        },
      ],
    );
  }

  /**
   * Find the bookings whose attachments reference a medium. The usage proof is
   * searched on demand (§4.7 of the media spec); a medium never carries a back
   * reference. Booking documents are not found this way — they hang on their
   * booking by `bookingId` and cascade with it.
   *
   * @param {string} tenantId Tenant ID
   * @param {string} mediaId ID of the medium
   * @returns {Promise<Array<{id: string, title: string}>>} Usage sites
   */
  static async getMediaUsage(tenantId, mediaId) {
    if (!mediaId) {
      return [];
    }

    const docs = await BookingModel.find(
      {
        tenantId: tenantId,
        "attachments.reference.mediaId": mediaId,
      },
      { id: 1, name: 1 },
    ).lean();

    return docs.map((doc) => ({ id: doc.id, title: doc.name || "" }));
  }

  /**
   * Every booking of a tenant that carries attachments — the stock the media
   * import walks when it converts stored addresses into media references.
   *
   * @param {string} tenantId Tenant ID
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>} Bookings with at least one attachment
   */
  static async getBookingsWithAttachments(tenantId, scope) {
    const rawBookings = await BookingModel.find({
      tenantId: tenantId,
      "attachments.0": { $exists: true },
      ...condition(scope),
    });

    return BookingManager._toEntities(rawBookings, scope);
  }

  /**
   * Bookings whose attachments name a file. Generated documents are attached
   * under `title` (receipts, cancellations) or `name` (invoices), so both are
   * matched — this is how the media import places a legacy booking document
   * without guessing (§4.10). An aggregated document names several bookings.
   *
   * @param {string} tenantId Tenant ID
   * @param {string} fileName File name from the legacy document tree
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>} Bookings that name the file
   */
  static async getBookingsByAttachmentFileName(tenantId, fileName, scope) {
    if (!fileName) {
      return [];
    }

    const rawBookings = await BookingModel.find({
      tenantId: tenantId,
      $or: [
        { "attachments.title": fileName },
        { "attachments.name": fileName },
      ],
      ...condition(scope),
    });

    return BookingManager._toEntities(rawBookings, scope);
  }

  /**
   * Appends a document attachment to a booking with one atomic push. The
   * attachment never travels in a whole-document write: that could lose it
   * to the state write of a transition running next to it, or overwrite a
   * parallel amendment.
   *
   * @param {string} tenantId Tenant ID
   * @param {string} bookingId Booking ID
   * @param {Object} attachment The attachment, in the shape of the schema
   * @returns {Promise<Object>} The attachment
   * @throws {NotFoundError} If the booking does not exist
   */
  static async addAttachment(tenantId, bookingId, attachment) {
    const result = await BookingModel.updateOne(
      { id: bookingId, tenantId },
      { $push: { attachments: attachment } },
    );

    if (result.matchedCount === 0) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }

    return attachment;
  }

  /**
   * Adds a customer upload to a booking in one atomic push, so a write of
   * the booking in between loses nothing.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {Object} reference In the shape of `customerUploadReferenceSchema`
   * @param {Object} [options]
   * @param {string[]} [options.statuses] The states the booking must be in
   *   when the reference is added: a booking cancelled meanwhile takes none
   * @returns {Promise<boolean>} Whether the booking was there, in such a state
   */
  static async addCustomerUpload(
    tenantId,
    bookingId,
    reference,
    { statuses } = {},
  ) {
    const result = await BookingModel.updateOne(
      {
        id: bookingId,
        tenantId,
        ...(Array.isArray(statuses) && { status: { $in: statuses } }),
      },
      { $push: { customerUploads: reference } },
    );
    return result.matchedCount > 0;
  }

  /**
   * Takes the reference of a medium off a booking, in one atomic pull, and
   * only while its check is still the one given.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {string} mediaId
   * @param {string} reviewStatus The review status the reference must have
   * @returns {Promise<boolean>} Whether a reference was taken off
   */
  static async removeCustomerUpload(
    tenantId,
    bookingId,
    mediaId,
    reviewStatus,
  ) {
    const result = await BookingModel.updateOne(
      { id: bookingId, tenantId },
      {
        $pull: {
          customerUploads: { mediaId, "review.status": reviewStatus },
        },
      },
    );
    return result.modifiedCount > 0;
  }

  /**
   * Writes the note of a check onto the reference of a medium, in one atomic
   * update, and only while it still waits for its check: of two checks at
   * once only the first one counts. The file name
   * goes with the file - the note keeps no content.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {string} mediaId
   * The job of customer uploads writes its note of an automatic deletion
   * the same way; a file deleted so is checked no
   * more.
   *
   * @param {Object} review In the shape of the reference's `review`
   * @returns {Promise<boolean>} Whether a waiting reference was checked
   */
  static async reviewCustomerUpload(tenantId, bookingId, mediaId, review) {
    const result = await BookingModel.updateOne(
      {
        id: bookingId,
        tenantId,
        customerUploads: {
          $elemMatch: {
            mediaId,
            "review.status": "submitted",
            "review.fileDeletedAt": null,
          },
        },
      },
      {
        $set: {
          "customerUploads.$.review": review,
          // The name goes with the file; a file kept keeps it.
          ...(review.fileDeletedAt !== null
            ? { "customerUploads.$.originalFileName": "" }
            : {}),
        },
      },
    );
    return result.modifiedCount > 0;
  }

  /**
   * Notes at a checked customer upload that its file is gone, once the
   * bytes are deleted: the check writes its note first, without the time,
   * so a deletion that fails is finished by the job of customer uploads.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {string} mediaId
   * @param {number} at When the file was deleted
   * @returns {Promise<boolean>} Whether a checked reference was marked
   */
  static async markCustomerUploadFileDeleted(tenantId, bookingId, mediaId, at) {
    const result = await BookingModel.updateOne(
      {
        id: bookingId,
        tenantId,
        customerUploads: {
          $elemMatch: {
            mediaId,
            "review.status": { $ne: "submitted" },
            "review.fileDeletedAt": null,
          },
        },
      },
      {
        $set: {
          "customerUploads.$.review.fileDeletedAt": at,
          "customerUploads.$.originalFileName": "",
        },
      },
    );
    return result.modifiedCount > 0;
  }

  /**
   * Adds „Erneut anfordern“ of an upload field to a booking, in one atomic
   * push.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {Object} request In the shape of `customerUploadRequestSchema`
   * @returns {Promise<boolean>} Whether the booking was there
   */
  static async addCustomerUploadRequest(tenantId, bookingId, request) {
    const result = await BookingModel.updateOne(
      { id: bookingId, tenantId },
      { $push: { customerUploadRequests: request } },
    );
    return result.matchedCount > 0;
  }

  /**
   * The bookings of every tenant with a sensitive customer upload whose
   * file is still stored: what the job of customer uploads looks at - a
   * waiting one for its deletion deadline, a checked one whose deletion at
   * the check failed. A normal upload stays with its booking. A reference
   * without a category is from before and counts as sensitive.
   *
   * @returns {Promise<Booking[]>}
   */
  static async getBookingsWithStoredCustomerUploads() {
    const rawBookings = await BookingModel.find({
      customerUploads: {
        $elemMatch: {
          "review.fileDeletedAt": null,
          category: { $ne: "normal" },
        },
      },
    });
    return BookingManager._toEntities(rawBookings, DOMAIN);
  }

  /**
   * Notes at a booking that the job of customer uploads sends a notice for
   * an upload field, in one atomic push and only while the booking has none
   * of its kind for the field: of two runs at once only one sends it.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{kind: string, fieldId: string, sentAt: number}} notice
   * @returns {Promise<boolean>} Whether this call noted it
   */
  static async claimCustomerUploadNotice(tenantId, bookingId, notice) {
    const result = await BookingModel.updateOne(
      {
        id: bookingId,
        tenantId,
        customerUploadNotices: {
          $not: {
            $elemMatch: { kind: notice.kind, fieldId: notice.fieldId },
          },
        },
      },
      { $push: { customerUploadNotices: notice } },
    );
    return result.modifiedCount > 0;
  }

  /**
   * Takes a notice off a booking again, so the next run of the job sends it:
   * its mail could not be sent.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{kind: string, fieldId: string}} notice
   * @returns {Promise<void>}
   */
  static async releaseCustomerUploadNotice(tenantId, bookingId, notice) {
    await BookingModel.updateOne(
      { id: bookingId, tenantId },
      {
        $pull: {
          customerUploadNotices: {
            kind: notice.kind,
            fieldId: notice.fieldId,
          },
        },
      },
    );
  }

  /**
   * Sets when the job of customer uploads first found a booking ended by
   * cancellation, withdrawal or rejection - only where none is set yet - or
   * takes it off again with null.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {number|null} endedAt
   * @returns {Promise<void>}
   */
  static async setCustomerUploadEndedAt(tenantId, bookingId, endedAt) {
    await BookingModel.updateOne(
      endedAt === null
        ? { id: bookingId, tenantId }
        : { id: bookingId, tenantId, customerUploadEndedAt: null },
      { $set: { customerUploadEndedAt: endedAt } },
    );
  }

  /**
   * Records that an admin answered „Keine neue Rechnung“ to the notice that
   * the invoice no longer fits, on each of the bookings.
   *
   * @param {string} tenantId
   * @param {string[]} bookingIds
   * @param {number} dismissedAt
   * @returns {Promise<void>}
   */
  static async setInvoiceNoticeDismissedAt(tenantId, bookingIds, dismissedAt) {
    await BookingModel.updateMany(
      { id: { $in: bookingIds }, tenantId },
      { $set: { invoiceNoticeDismissedAt: dismissedAt } },
    );
  }

  /**
   * Records that the payment link went to the booker of the bookings.
   *
   * @param {string} tenantId
   * @param {string[]} bookingIds
   * @param {number} sentAt
   * @returns {Promise<void>}
   */
  static async setPaymentLinkSentAt(tenantId, bookingIds, sentAt) {
    await BookingModel.updateMany(
      { id: { $in: bookingIds }, tenantId },
      { $set: { paymentLinkSentAt: sentAt } },
    );
  }

  /**
   * Records that an admin answered „Nicht versenden“ to the notice that
   * the payment link of the bookings changed, a booking's or a series'.
   *
   * @param {string} tenantId
   * @param {string[]} bookingIds
   * @param {number} dismissedAt
   * @returns {Promise<void>}
   */
  static async setPaymentLinkNoticeDismissedAt(
    tenantId,
    bookingIds,
    dismissedAt,
  ) {
    await BookingModel.updateMany(
      { id: { $in: bookingIds }, tenantId },
      { $set: { paymentLinkNoticeDismissedAt: dismissedAt } },
    );
  }

  /**
   * Remove a booking
   * @param {string} id Booking ID
   * @param {string} tenantId Tenant ID
   * @returns {Promise<void>}
   */
  static async removeBooking(id, tenantId) {
    await BookingModel.deleteOne({ id: id, tenantId: tenantId });
  }

  /**
   * Get concurrent bookings for a bookable in a time window
   * @param {string} bookableId Bookable ID
   * @param {string} tenantId Tenant ID
   * @param {number} timeBegin Start time
   * @param {number} timeEnd End time
   * @param {string|null} bookingToIgnore Booking ID to ignore
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>} Concurrent bookings
   */
  static async getConcurrentBookings(
    bookableId,
    tenantId,
    timeBegin,
    timeEnd,
    bookingToIgnore = null,
    scope,
  ) {
    const relatedBookings = await BookingManager.getRelatedBookings(
      tenantId,
      bookableId,
      scope,
    );

    return BookingManager.filterConcurrentBookings(
      relatedBookings,
      timeBegin,
      timeEnd,
      bookingToIgnore,
    );
  }

  /**
   * Filter bookings that overlap a time window.
   * @param {Booking[]} bookings
   * @param {number} timeBegin
   * @param {number} timeEnd
   * @param {string|null} bookingToIgnore
   * @param {{ beforeMs?: number, afterMs?: number }} [buffer]
   * @returns {Booking[]}
   */
  static filterConcurrentBookings(
    bookings,
    timeBegin,
    timeEnd,
    bookingToIgnore = null,
    buffer = { beforeMs: 0, afterMs: 0 },
  ) {
    const { beforeMs = 0, afterMs = 0 } = buffer;
    const useBuffer = beforeMs > 0 || afterMs > 0;
    const queryWindow = useBuffer
      ? widenQueryWindow(timeBegin, timeEnd, beforeMs, afterMs)
      : { timeBegin, timeEnd };

    return bookings.filter((booking) => {
      if (booking.isRejected || booking.id === bookingToIgnore) {
        return false;
      }

      if (useBuffer) {
        return overlapsBufferedInterval(
          timeBegin,
          timeEnd,
          booking.timeBegin,
          booking.timeEnd,
          beforeMs,
          afterMs,
        );
      }

      return isRangeOverlap(
        booking.timeBegin,
        booking.timeEnd,
        queryWindow.timeBegin,
        queryWindow.timeEnd,
        true,
      );
    });
  }

  /**
   * Load bookings for a bookable family in a single query, scoped to a time range.
   * @param {string} tenantId
   * @param {string[]} bookableIds
   * @param {number} timeBegin
   * @param {number} timeEnd
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>}
   */
  static async getBookingsForBookableFamily(
    tenantId,
    bookableIds,
    timeBegin,
    timeEnd,
    scope,
  ) {
    const reach = condition(scope);
    if (!bookableIds.length) {
      return [];
    }

    const rawBookings = await BookingModel.find({
      tenantId: tenantId,
      "bookableItems.bookableId": { $in: bookableIds },
      isRejected: { $ne: true },
      timeBegin: { $lt: timeEnd },
      timeEnd: { $gt: timeBegin },
      ...reach,
    });

    return rawBookings.map((doc) => doc.toEntity());
  }

  /**
   * Get bookings for an event
   * @param {string} tenantId Tenant ID
   * @param {string} eventId Event ID
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>} Event bookings
   */
  static async getEventBookings(tenantId, eventId, scope) {
    const bookables = await BookableModel.find({
      tenantId: tenantId,
      eventId: eventId,
      type: "ticket",
    });

    const bookableIds = bookables.map((b) => b.id);
    return await BookingManager.getRelatedBookingsBatch(
      tenantId,
      bookableIds,
      scope,
    );
  }

  /**
   * The booked seats of an event, whole: every ticket of every booking
   * that is not rejected. The event is the caller's to bring within reach
   * (ADR 0002); its seats are the domain's to count.
   *
   * @param {string} tenantId
   * @param {string} eventId
   * @returns {Promise<number>}
   */
  static async getBookedSeatsCount(tenantId, eventId) {
    const matchStage = {
      tenantId: tenantId,
      isRejected: false,
      "bookableItems._bookableUsed.eventId": eventId,
    };

    const result = await BookingModel.aggregate([
      { $match: matchStage },
      { $unwind: "$bookableItems" },
      {
        $match: {
          "bookableItems._bookableUsed.eventId": eventId,
        },
      },
      {
        $group: {
          _id: null,
          totalSeats: {
            $sum: {
              $toInt: {
                $ifNull: ["$bookableItems.amount", 0],
              },
            },
          },
        },
      },
    ]);

    return result.length > 0 ? result[0].totalSeats : 0;
  }

  static async reassignUserReferences(
    previousUserId,
    newUserId,
    session = null,
  ) {
    const options = session ? { session } : {};

    await BookingModel.updateMany(
      { assignedUserId: previousUserId },
      { $set: { assignedUserId: newUserId } },
      options,
    );

    await BookingModel.updateMany(
      { mail: previousUserId },
      { $set: { mail: newUserId } },
      options,
    );

    await BookingModel.updateMany(
      { "bookableItems._bookableUsed.ownerUserId": previousUserId },
      {
        $set: {
          "bookableItems.$[item]._bookableUsed.ownerUserId": newUserId,
        },
      },
      {
        ...options,
        arrayFilters: [{ "item._bookableUsed.ownerUserId": previousUserId }],
      },
    );
  }

  static async updateAssignedSelfBookingNames(userId, fullName) {
    await BookingModel.updateMany(
      {
        assignedUserId: userId,
        mail: userId,
      },
      { $set: { name: fullName } },
    );
  }

  /**
   * Get bookings with custom filter - a free condition of the domain,
   * within a reach like every other record read (ticket 22).
   * @param {string} tenantId Tenant ID
   * @param {Object} filter MongoDB filter object
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>} Filtered bookings
   */
  static async getBookingsCustomFilter(tenantId, filter, scope) {
    const rawBookings = await BookingModel.find({
      tenantId: tenantId,
      ...filter,
      ...condition(scope),
    });
    return BookingManager._toEntities(rawBookings, scope);
  }

  /**
   * Get committed, non-rejected bookings of a single user (the assigned user),
   * narrowed down at the database level. Used by the access/booking queries to
   * avoid loading the whole tenant.
   *
   * The price/payment validity (`isPayed` for priced bookings) is intentionally
   * NOT enforced here - it depends on `priceEur` and is re-checked in memory via
   * `Booking.isBookingValid()`.
   *
   * @param {string|null} tenantId Tenant ID, or null/undefined to search across all tenants
   * @param {string} userId Assigned user ID
   * @param {Object} [opts]
   * @param {Object} [opts.timeFilter={}] Extra time conditions (e.g. on timeBegin/timeEnd)
   * @param {Object} [opts.match={}] Extra MongoDB conditions (e.g. bookable/locker $or)
   * @param {boolean} [opts.requireCommitted=true] When false, also returns uncommitted bookings
   * @param {{reach: string, userId?: string|null}} scope The reach the
   *   caller reads under (ADR 0002): `own` narrows to the user's own,
   *   the domain says `DOMAIN`; none is a programming error
   * @returns {Promise<Booking[]>} List of bookings
   */
  static async getUserBookingsFiltered(
    tenantId,
    userId,
    { timeFilter = {}, match = {}, requireCommitted = true } = {},
    scope,
  ) {
    const rawBookings = await BookingModel.find({
      ...(tenantId ? { tenantId: tenantId } : {}),
      assignedUserId: userId,
      ...(requireCommitted ? { isCommitted: true } : {}),
      isRejected: false,
      ...timeFilter,
      ...match,
      ...condition(scope),
    });
    return rawBookings.map((doc) => doc.toEntity());
  }
}

module.exports = BookingManager;

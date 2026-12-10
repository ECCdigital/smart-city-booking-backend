/**
 * The queries of a booking (spec part 1, 10.4): what the API reads off a
 * booking or a group without changing it - the refund previews of a
 * cancellation, the public status view, the ownership check, the booked
 * seats of an event - and the consistency checks that stand in front of a
 * lifecycle transition or a reprint with their own answer form. The
 * checkout lives in `booking-checkout.js`, the transitions in
 * `booking-lifecycle/`, the deletion in `booking-lifecycle/booking-deletion.js`.
 */

const createComponentLogger = require("../../../middleware/logger");
const { BookableManager } = require("../../data-managers/bookable-manager");
const BookingManager = require("../../data-managers/booking-manager");
const EventManager = require("../../data-managers/event-manager");
const GroupBookingManager = require("../../data-managers/group-booking-manager");
const TenantManager = require("../../data-managers/tenant-manager");
const { Bookable } = require("../../entities/bookable/bookable");
const { BOOKING_HOOK_TYPES } = require("../../entities/booking/bookingHook");
const {
  BookingConsistencyService,
  checkSameContactDetails,
  checkSameStatus,
  checkSamePaymentProvider,
  checkInvoicePaymentProvider,
  checkPayedStatus,
  validatePaymentProviderRequirement,
} = require("../booking-consitency-service");
const { STATUS, TRANSITION } = require("../booking-lifecycle/booking-state");
const {
  CancellationRefundService,
  CANCELLATION_ORIGINS,
} = require("../payment/cancellation-refund-service");
const {
  BadRequestError,
  ConflictError,
  NotFoundError,
  MethodNotAllowedError,
  ForbiddenError,
  UnauthorizedError,
} = require("../../../errors/BaseError");
const { DOMAIN } = require("../authorization/reach");

/**
 * A ticket as the public bookable: no permitted persons or roles, no
 * discounts, no configuration of the providers, no owner. Takes the entity
 * or the copy a booking stores (`_bookableUsed`).
 */
const publicTicket = (ticket) => new Bookable(ticket).exportPublic();

const logger = createComponentLogger("booking-service");
const { logIntervention } = require("../booking-lifecycle/booking-log");

class BookingService {
  /**
   * The consistency checks a transition runs in front of the lifecycle's
   * guard, with their `{ success: false, errors }` answer of before (spec
   * part 2, section 9 and the notes on tickets 5 and 8): a priced booking
   * needs a payment provider to be confirmed; a group needs one contact,
   * one state and, for its confirmation, one payment provider. The state
   * guard of the lifecycle closes the race behind them.
   *
   * @param {string} transition `confirm` or `cancel`
   * @param {Object[]} bookings One booking, or the members of a group
   * @returns {Object[]} The consistency errors, empty where the transition may run
   */
  static transitionErrors(transition, bookings) {
    const group = bookings.length > 1;
    const groupChecks = group ? [checkSameContactDetails, checkSameStatus] : [];
    const checks =
      transition === TRANSITION.CONFIRM
        ? [
            ...groupChecks,
            ...(group ? [checkSamePaymentProvider] : []),
            validatePaymentProviderRequirement,
          ]
        : groupChecks;
    return new BookingConsistencyService(checks).validate(bookings);
  }

  static async getCancellationRefundPreview(tenantId, bookingId) {
    const [tenant, booking] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      BookingManager.getBooking(bookingId, tenantId, DOMAIN),
    ]);

    if (!tenant) {
      throw new NotFoundError("tenant_not_found", { tenantId });
    }
    if (!booking) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }

    const calculation = CancellationRefundService.calculate({
      tenant,
      booking,
      origin: CANCELLATION_ORIGINS.ADMIN,
      rejection: booking.status === STATUS.REQUESTED,
    });
    return {
      bookingId,
      ...calculation,
      timeBeforeStart:
        CancellationRefundService.timeBeforeStartParts(calculation),
    };
  }

  static async getUserCancellationRefundPreview(tenantId, bookingId) {
    const [tenant, booking] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      BookingManager.getBooking(bookingId, tenantId, DOMAIN),
    ]);

    if (!tenant) {
      throw new NotFoundError("tenant_not_found", { tenantId });
    }
    if (!booking || !booking.id) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }
    if (booking.isRejected === true) {
      throw new ForbiddenError("booking_already_rejected", { bookingId });
    }
    if (booking.cancellationPolicy?.userCancellable !== true) {
      throw new ForbiddenError("booking_user_cancellation_disabled", {
        bookingId,
      });
    }

    const calculation = CancellationRefundService.calculate({
      tenant,
      booking,
      origin: CANCELLATION_ORIGINS.USER,
    });

    // The time before the start in days and hours, worded by the client
    // in its language; the rule stays here.
    return {
      ...CancellationRefundService.toCustomerPreview(calculation, bookingId),
      timeBeforeStart:
        CancellationRefundService.timeBeforeStartParts(calculation),
    };
  }

  static async getPublicCancellationRefundPreview(tenantId, bookingId, name) {
    if (!name || typeof name !== "string" || !name.trim()) {
      throw new BadRequestError("missing_name");
    }

    const ownsBooking = await this.verifyBookingOwnership(
      tenantId,
      bookingId,
      name,
    );
    if (!ownsBooking) {
      throw new UnauthorizedError("booking_name_mismatch", { bookingId });
    }

    return this.getUserCancellationRefundPreview(tenantId, bookingId);
  }

  static async getHookCancellationRefundPreview(tenantId, bookingId, hookId) {
    const booking = await BookingManager.getBooking(
      bookingId,
      tenantId,
      DOMAIN,
    );

    if (!booking || !booking.id) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }

    const hook = booking.getHook ? booking.getHook(hookId) : null;
    if (!hook || hook.type !== BOOKING_HOOK_TYPES.REJECT) {
      throw new NotFoundError("booking_hook_not_found", { bookingId, hookId });
    }

    return this.getUserCancellationRefundPreview(tenantId, bookingId);
  }

  static async getGroupCancellationRefundPreview(tenantId, groupBookingId) {
    const [tenant, groupBooking] = await Promise.all([
      TenantManager.getTenant(tenantId, DOMAIN),
      GroupBookingManager.getGroupBooking(
        tenantId,
        groupBookingId,
        false,
        DOMAIN,
      ),
    ]);

    if (!tenant) {
      throw new NotFoundError("tenant_not_found", { tenantId });
    }
    if (!groupBooking) {
      throw new NotFoundError("group_booking_not_found", { groupBookingId });
    }

    const bookings = await BookingManager.getBookings(
      tenantId,
      groupBooking.bookingIds,
      DOMAIN,
    );
    if (bookings.length !== groupBooking.bookingIds.length) {
      throw new NotFoundError("booking_not_found", {
        groupBookingId,
      });
    }

    bookings.sort((a, b) => Number(a.timeBegin) - Number(b.timeBegin));

    const cancelledAt = Date.now();
    const previewBookings = bookings.map((booking) => ({
      bookingId: booking.id,
      timeBegin: booking.timeBegin,
      timeEnd: booking.timeEnd,
      ...CancellationRefundService.calculate({
        tenant,
        booking,
        cancelledAt,
        origin: CANCELLATION_ORIGINS.ADMIN,
        rejection: booking.status === STATUS.REQUESTED,
      }),
    }));

    return {
      groupBookingId,
      cancelledAt,
      bookings: previewBookings,
      originalAmountEur:
        previewBookings.reduce(
          (total, booking) =>
            total + Math.round(booking.originalAmountEur * 100),
          0,
        ) / 100,
      refundAmountEur:
        previewBookings.reduce(
          (total, booking) => total + Math.round(booking.refundAmountEur * 100),
          0,
        ) / 100,
      cancellationFeeEur:
        previewBookings.reduce(
          (total, booking) =>
            total + Math.round(booking.cancellationFeeEur * 100),
          0,
        ) / 100,
    };
  }

  static async checkBookingStatus(bookingId, name, tenantId) {
    const tenant = await TenantManager.getTenant(tenantId, DOMAIN);

    if (!tenant.enablePublicStatusView) {
      throw new MethodNotAllowedError("public_status_view_disabled", {
        message: "Public status view disabled",
      });
    }

    const booking = await BookingManager.getBooking(
      bookingId,
      tenantId,
      DOMAIN,
    );

    if (!booking) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }

    const normalizedBookingName = booking.name.trim().toLowerCase();
    const normalizedInputName = name.trim().toLowerCase();

    if (normalizedBookingName !== normalizedInputName) {
      throw new UnauthorizedError("booking_name_mismatch", {
        message: "Provided name does not match booking name",
      });
    }

    const leadingBookableItem = booking.bookableItems[0]._bookableUsed;

    let valid;

    if (booking.timeEnd && booking.timeEnd) {
      if (booking.timeEnd < new Date()) {
        valid = "expired";
      } else if (booking.timeBegin > new Date()) {
        valid = "pending";
      } else {
        valid = "active";
      }
    }

    return {
      bookingId: booking.id,
      title: leadingBookableItem.title,
      name: booking.name,
      status: {
        paymentStatus: booking.isPayed ? "paid" : "pending",
        bookingStatus: booking.isCommitted ? "confirmed" : "pending",
        activeStatus: valid,
      },
      timeBegin: booking.timeBegin,
      timeEnd: booking.timeEnd,
      timeCreated: booking.timeCreated,
      comment: booking.comment,
    };
  }

  /**
   * What stands against reprinting a document for these bookings: the
   * consistency errors of the reprint endpoints (`POST .../receipt`,
   * `.../invoice`), empty when the document may be issued. A receipt needs
   * paid bookings; an invoice needs bookings paying by invoice; a group
   * needs one contact and one state.
   *
   * @param {"receipt"|"invoice"} type
   * @param {Booking[]} bookings One booking, or the members of a group
   * @returns {Object[]} The consistency errors
   */
  static reprintErrors(type, bookings) {
    const groupChecks =
      bookings.length > 1 ? [checkSameContactDetails, checkSameStatus] : [];
    const checks =
      type === "invoice"
        ? [
            ...groupChecks,
            checkSamePaymentProvider,
            checkInvoicePaymentProvider,
          ]
        : [...groupChecks, checkPayedStatus];
    return new BookingConsistencyService(checks).validate(bookings);
  }

  static async verifyBookingOwnership(tenantId, bookingId, name) {
    const booking = await BookingManager.getBooking(
      bookingId,
      tenantId,
      DOMAIN,
    );

    if (!booking || !booking.id) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }

    return booking.name.toLowerCase() === name.toLowerCase();
  }

  static async getBookingStatus(tenantId, bookingId) {
    const booking = await BookingManager.getBooking(
      bookingId,
      tenantId,
      DOMAIN,
    );
    if (!booking) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }
    return booking;
  }

  /**
   * The booked seats of an event within the reach of the route
   * (`event.seatCount`, ADR 0002): the event has to be within reach, its
   * seats are then counted whole by the domain - a ticket of the event
   * that another user owns counts too.
   *
   * @param {string} tenantId
   * @param {string} eventId
   * @param {{reach: string, userId?: string|null}} scope
   * @returns {Promise<number>}
   * @throws {NotFoundError} `event_not_found` for an event out of reach
   */
  static async getBookedSeatsCount(tenantId, eventId, scope) {
    await BookingService._eventWithinReach(tenantId, eventId, scope);
    return await BookingManager.getBookedSeatsCount(tenantId, eventId);
  }

  /**
   * The bookings of an event within the reach of the route (the attendee
   * list of the CSV export, `exporter.export`): the event has to be within
   * reach, its bookings are the domain's to read.
   *
   * @param {string} tenantId
   * @param {string} eventId
   * @param {{reach: string, userId?: string|null}} scope
   * @returns {Promise<Booking[]>}
   * @throws {NotFoundError} `event_not_found` for an event out of reach
   */
  static async getEventBookings(tenantId, eventId, scope) {
    await BookingService._eventWithinReach(tenantId, eventId, scope);
    return await BookingManager.getEventBookings(tenantId, eventId, DOMAIN);
  }

  /**
   * The bookings of an event as `GET /api/:tenant/events/:id/bookings`
   * answers them (ECCdigital/tickets#1308): as `getEventBookings`, but the
   * ticket of each item (`_bookableUsed`, stored whole) as the public
   * bookable, so no person, discount or provider configuration of another
   * member's ticket leaves. The attendee list keeps the stored copy.
   *
   * @param {string} tenantId
   * @param {string} eventId
   * @param {{reach: string, userId?: string|null}} scope
   * @returns {Promise<Booking[]>}
   * @throws {NotFoundError} `event_not_found` for an event out of reach
   */
  static async getEventBookingsWithPublicTickets(tenantId, eventId, scope) {
    const bookings = await BookingService.getEventBookings(
      tenantId,
      eventId,
      scope,
    );
    bookings.forEach((booking) => {
      if (!Array.isArray(booking.bookableItems)) return;
      booking.bookableItems = booking.bookableItems.map((item) =>
        item._bookableUsed
          ? { ...item, _bookableUsed: publicTicket(item._bookableUsed) }
          : item,
      );
    });
    return bookings;
  }

  /** The event within the reach, or the 404 that names no reason. */
  static async _eventWithinReach(tenantId, eventId, scope) {
    const event = await EventManager.getEvent(eventId, tenantId, scope);
    if (!event) {
      throw new NotFoundError("event_not_found", { eventId });
    }
    return event;
  }

  /**
   * The tickets of an event within the reach of the route (`event.tickets`,
   * ECCdigital/tickets#1312): the event has to be within reach, its tickets
   * are then the domain's to read - a ticket another user owns too. Only
   * bookables of the type `ticket`, each in its public form plus its owner;
   * the permitted persons, the discounts and the providers' configuration
   * stay behind.
   *
   * @param {string} tenantId
   * @param {string} eventId
   * @param {{reach: string, userId?: string|null}} scope
   * @returns {Promise<Object[]>}
   * @throws {NotFoundError} `event_not_found` for an event out of reach
   */
  static async getEventTickets(tenantId, eventId, scope) {
    await BookingService._eventWithinReach(tenantId, eventId, scope);
    const bookables = await BookableManager.getEventBookables(
      tenantId,
      eventId,
      DOMAIN,
    );
    return bookables
      .filter((bookable) => bookable.type === "ticket")
      .map((ticket) => ({
        ...publicTicket(ticket),
        ownerUserId: ticket.ownerUserId,
      }));
  }

  /**
   * The bookings a payment names, for the provider's callbacks and return
   * pages (`tokenAuthorized`: the payment's own reference is the
   * authorization, the domain reads for it). A `G-` id names a group
   * booking and stands for its bookings; an unknown group is skipped.
   *
   * @param {string} tenantId
   * @param {string[]} ids Booking ids, group booking ids among them
   * @returns {Promise<Booking[]>}
   */
  static async getBookingsOfPayment(tenantId, ids) {
    const bookingIds = [];
    for (const id of ids) {
      if (!id.startsWith("G-")) {
        bookingIds.push(id);
        continue;
      }
      const group = await GroupBookingManager.getGroupBooking(
        tenantId,
        id,
        false,
        DOMAIN,
      );
      if (group?.bookingIds) {
        bookingIds.push(...group.bookingIds);
      } else {
        logger.warn(`${tenantId} -- could not resolve group booking ${id}`);
      }
    }
    return await BookingManager.getBookings(tenantId, bookingIds, DOMAIN);
  }

  /**
   * The one group some bookings form, for an aggregated payment: its id,
   * or null where they form none or more than one.
   *
   * @param {string} tenantId
   * @param {string[]} bookingIds
   * @returns {Promise<string|null>}
   */
  static async getGroupBookingIdOf(tenantId, bookingIds) {
    const groups = await GroupBookingManager.getGroupBookingsByBookingIds(
      tenantId,
      bookingIds,
      false,
      DOMAIN,
    );
    return groups.length === 1 ? groups[0].id : null;
  }

  /**
   * "My bookings" (`booking.readMine`, reach `self`): the bookings assigned
   * to the user, read by the domain by the user - in one tenant or across
   * all. No record of anyone else is in reach, so the route's reach does
   * not narrow the read.
   *
   * @param {string} userId
   * @param {Object} [options]
   * @param {string|null} [options.tenantId=null] The tenant, or every one
   * @param {boolean} [options.populate=false] Carry the primary bookable
   *   and the workflow status of each booking as `_populated`
   * @returns {Promise<Booking[]>}
   */
  static async getAssignedBookings(
    userId,
    { tenantId = null, populate = false } = {},
  ) {
    return await BookingManager.getAssignedBookings(userId, tenantId, DOMAIN, {
      populate,
    });
  }

  /**
   * Sets the refund state of a cancelled booking (glossary
   * "Erstattungsstand"): the administration marks the refund as paid out,
   * with the moment and the person, or takes that back, and writes
   * `booking.refund_state` with the person. No lifecycle transition - the
   * booking's state stays.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ refundState: string, userId?: string|null }} state
   * @param {{reach: string, userId?: string|null}} scope The route's reach
   * @returns {Promise<Booking>} The booking as written
   * @throws {BadRequestError} `invalid_refund_state`
   * @throws {NotFoundError} `booking_not_found`
   * @throws {ConflictError} `refund_state_not_applicable` for a booking
   *   that carries no refund state
   */
  static async setRefundState(
    tenantId,
    bookingId,
    { refundState, userId = null },
    scope,
  ) {
    CancellationRefundService.validateRefundState(refundState);
    return this._setSettlementState(
      {
        write: (...args) => BookingManager.setRefundState(...args),
        field: "refundState",
        logEvent: "booking.refund_state",
        conflict: "refund_state_not_applicable",
      },
      tenantId,
      bookingId,
      { refundState, userId },
      scope,
    );
  }

  /**
   * Sets the payment state of a cancelled booking: the administration marks
   * the fee an unpaid booking still owes as received, with the moment and
   * the person, or takes that back. No lifecycle transition.
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @param {{ paymentState: string, userId?: string|null }} state
   * @param {{reach: string, userId?: string|null}} scope The route's reach
   * @returns {Promise<Booking>} The booking as written
   * @throws {BadRequestError} `invalid_payment_state`
   * @throws {NotFoundError} `booking_not_found`
   * @throws {ConflictError} `payment_state_not_applicable` for a booking
   *   that carries no payment state
   */
  static async setPaymentState(
    tenantId,
    bookingId,
    { paymentState, userId = null },
    scope,
  ) {
    CancellationRefundService.validatePaymentState(paymentState);
    return this._setSettlementState(
      {
        write: (...args) => BookingManager.setPaymentState(...args),
        field: "paymentState",
        logEvent: "booking.payment_state",
        conflict: "payment_state_not_applicable",
      },
      tenantId,
      bookingId,
      { paymentState, userId },
      scope,
    );
  }

  /**
   * The one flow of `setRefundState` and `setPaymentState`: the write, and
   * where it matched nothing, whether the booking is missing, already in
   * that state - the first mark stands - or carries no such state.
   */
  static async _setSettlementState(
    { write, field, logEvent, conflict },
    tenantId,
    bookingId,
    { userId, ...state },
    scope,
  ) {
    const booking = await write(
      tenantId,
      bookingId,
      { ...state, completedAt: Date.now(), completedByUserId: userId },
      scope,
    );
    if (booking) {
      logIntervention(logEvent, {
        tenantId,
        bookingIds: [bookingId],
        actorId: userId,
        ...state,
        result: "ok",
      });
      return booking;
    }

    const existing = await BookingManager.getBooking(
      bookingId,
      tenantId,
      scope,
    );
    if (!existing) {
      throw new NotFoundError("booking_not_found", { bookingId });
    }
    if (existing.cancellationRefund?.[field] === state[field]) {
      return existing;
    }
    throw new ConflictError(conflict, { bookingId });
  }

  /**
   * The booking a hook names, for the hook routes (`tokenAuthorized`: the
   * hook's secret is the authorization, the domain reads for it).
   *
   * @param {string} tenantId
   * @param {string} bookingId
   * @returns {Promise<Booking|null>}
   */
  static async getBookingOfHook(tenantId, bookingId) {
    return await BookingManager.getBooking(bookingId, tenantId, DOMAIN);
  }
}

module.exports = BookingService;

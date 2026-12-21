/**
 * What the withdrawal request's routes read: the
 * booking, its group and the group's members in the domain's reach, who may
 * withdraw them, and the form's view of them. The controller
 * (`withdrawal-request-controller.js`) answers; the lifecycle writes.
 */

const BookingManager = require("../../data-managers/booking-manager");
const GroupBookingManager = require("../../data-managers/group-booking-manager");
const TenantManager = require("../../data-managers/tenant-manager");
const { DOMAIN } = require("../authorization");
const { isPaidBooking } = require("../booking-lifecycle/booking-lifecycle");
const { withdrawableOf, withdrawalOffered } = require("./booking-withdrawal");
const {
  openWithdrawalRequestOf,
  readWithdrawalToken,
} = require("./withdrawal-request");
const { maskBankDetails } = require("../../utilities/bank-details");
const { NotFoundError } = require("../../../errors/BaseError");

/**
 * Whether the request may withdraw these bookings: a token signed for the
 * group, or for one of the bookings; else a signed-in user who owns every
 * one of them.
 *
 * @param {{ tenantId: string, token?: string, userId?: string|null, bookings: Object[], groupBookingId?: string|null }} subject
 * @returns {boolean}
 */
function mayWithdraw({ tenantId, token, userId, bookings, groupBookingId }) {
  const read = token ? readWithdrawalToken(String(token), tenantId) : null;
  if (read?.groupBookingId && read.groupBookingId === groupBookingId) {
    return true;
  }
  if (read?.bookingId && bookings.some((b) => b.id === read.bookingId)) {
    return true;
  }
  return (
    Boolean(userId) &&
    bookings.length > 0 &&
    bookings.every((booking) => booking.assignedUserId === userId)
  );
}

/**
 * The booking, its group and the group's members - the booking alone
 * without a group -, read in the domain's reach: whether the caller may see
 * them decides `mayWithdraw`, or the token of the cancellation link. `null`
 * for a booking that is not there.
 *
 * @param {string} tenantId
 * @param {string} bookingId
 * @returns {Promise<{ booking: Object, group: Object|null, bookings: Object[] }|null>}
 */
async function loadSubject(tenantId, bookingId) {
  const booking = await BookingManager.getBooking(bookingId, tenantId, DOMAIN);
  if (!booking) {
    return null;
  }
  const group = await GroupBookingManager.getGroupBookingByBookingId(
    tenantId,
    bookingId,
    false,
    DOMAIN,
  );
  if (!group) {
    return { booking, group: null, bookings: [booking] };
  }
  return {
    booking,
    group,
    bookings: await membersOf(group, tenantId, booking),
  };
}

/** A group's members that are there; `known` is taken as it is. */
async function membersOf(group, tenantId, known = null) {
  const members = await Promise.all(
    group.bookingIds.map((id) =>
      id === known?.id
        ? known
        : BookingManager.getBooking(id, tenantId, DOMAIN),
    ),
  );
  return members.filter(Boolean);
}

/**
 * The booking (and its group) the caller may withdraw, or `NotFoundError
 * booking_not_found` - also where the caller may not, so no booking number
 * can be probed.
 *
 * @param {{ tenantId: string, bookingId: string, token?: string, userId?: string|null }} caller
 */
async function authorizedSubject({ tenantId, bookingId, token, userId }) {
  const subject = await loadSubject(tenantId, bookingId);
  if (
    !subject ||
    !mayWithdraw({
      tenantId,
      token,
      userId,
      bookings: subject.bookings,
      groupBookingId: subject.group?.id ?? null,
    })
  ) {
    throw new NotFoundError("booking_not_found", { bookingId });
  }
  return subject;
}

/** The form's view of the booking the caller may withdraw. */
async function withdrawalFormOf(caller) {
  const subject = await authorizedSubject(caller);
  const tenant = await TenantManager.getTenant(caller.tenantId, DOMAIN);
  return formView(subject, tenant);
}

/** The titles of the objects a booking books, in its order. */
function titlesOf(booking) {
  return (booking.bookableItems || [])
    .map((item) => item?._bookableUsed?.title)
    .filter(Boolean);
}

/** A booking as the pages behind the links of its mails name it. */
function bookingSummaryOf(booking) {
  return {
    id: booking.id,
    tenantId: booking.tenantId,
    // One line for older readers, the list for the form's own.
    title: titlesOf(booking).join(", "),
    bookableTitles: titlesOf(booking),
    timeBegin: booking.timeBegin ?? null,
    timeEnd: booking.timeEnd ?? null,
  };
}

/** The open request of a booking as the form shows it: the IBAN masked. */
function openRequestView(booking) {
  const hook = openWithdrawalRequestOf(booking);
  if (!hook) return null;
  return {
    timeCreated: hook.timeCreated ?? null,
    refundMethod: hook.payload?.refundMethod ?? null,
    ibanMasked: hook.payload?.bankDetails
      ? maskBankDetails(hook.payload.bankDetails).iban
      : "",
  };
}

/**
 * The form's view of a booking (and its group), as the storefront's
 * `readWithdrawalForm` reads it.
 */
function formView({ booking, group, bookings }, tenant, now = Date.now()) {
  const paid = isPaidBooking(booking);
  return {
    booking: {
      ...bookingSummaryOf(booking),
      // What the booking costs: 0 tells a free booking from an unpaid one.
      priceEur: priceOf(booking),
    },
    tenantName: tenant?.name ?? "",
    // The dates of the series that can still be withdrawn: the form offers
    // them together as the alternative to this booking alone.
    group: group ? seriesView(group, bookings, tenant, now) : null,
    paid,
    amountEur: paid ? amountOf([booking]) : null,
    withdrawalOffered: withdrawalOffered(tenant, booking, now),
    openRequest: openRequestView(booking),
  };
}

/** A booking's price, `null` where it has none recorded. */
function priceOf(booking) {
  const raw = booking.priceEur;
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return null;
  }
  const price = Number(raw);
  return Number.isFinite(price) ? price : null;
}

/** What the bookings cost together, `null` where one price is unknown. */
function priceOfAll(bookings) {
  const prices = bookings.map(priceOf);
  return prices.includes(null)
    ? null
    : prices.reduce((sum, price) => sum + price, 0);
}

function amountOf(bookings) {
  return bookings.reduce(
    (sum, member) => sum + (Number(member.priceEur) || 0),
    0,
  );
}

function seriesView(group, bookings, tenant, now) {
  const withdrawable = withdrawableOf(tenant, bookings, now);
  const paidMembers = withdrawable.filter((member) => isPaidBooking(member));
  return {
    id: group.id,
    bookingCount: bookings.length,
    withdrawableCount: withdrawable.length,
    paid: paidMembers.length > 0,
    // Those paid: the refund `amountEur` is theirs.
    paidCount: paidMembers.length,
    amountEur: paidMembers.length > 0 ? amountOf(paidMembers) : null,
    // What the dates still open cost: 0 where all of them are free.
    priceEur: priceOfAll(withdrawable),
  };
}

module.exports = {
  mayWithdraw,
  loadSubject,
  bookingSummaryOf,
  formView,
  authorizedSubject,
  withdrawalFormOf,
};

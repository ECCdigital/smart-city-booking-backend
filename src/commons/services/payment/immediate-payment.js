/**
 * Whether a checkout leads straight to the payment provider: the one place
 * that says so, for the checkout, which asks before anything is stored
 * whether the provider is available, and for the API, which starts the
 * payment after it.
 */

/**
 * Whether the booking is to be paid at once: committed, unpaid and priced.
 *
 * @param {import("../../entities/booking/booking").Booking} booking
 * @returns {boolean}
 */
function needsPayment(booking) {
  if (!booking) return false;
  return booking.isCommitted && !booking.isPayed && booking.priceEur > 0;
}

/**
 * Whether the bookings of a group are to be paid at once, as one: every one
 * is committed, none is paid already and together they have a price.
 *
 * @param {import("../../entities/booking/booking").Booking[]} bookings
 * @returns {boolean}
 */
function needsGroupPayment(bookings) {
  if (!Array.isArray(bookings) || bookings.length === 0) return false;
  return (
    bookings.every((booking) => booking.isCommitted) &&
    !bookings.some((booking) => booking.isPayed) &&
    bookings.some((booking) => booking.priceEur > 0)
  );
}

module.exports = { needsPayment, needsGroupPayment };

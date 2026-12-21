const { BadRequestError } = require("../../errors/BaseError");

/**
 * The payment methods a booking may name (`booking.paymentMethod`), each with
 * its word on receipts, exports and mails. The administration marks a booking
 * paid with one of them, or with none.
 */
const PAY_METHOD_LABELS = Object.freeze({
  CASH: "Bar",
  TRANSFER: "Überweisung",
  CREDIT_CARD: "Kreditkarte",
  DEBIT_CARD: "EC-Karte",
  PAYPAL: "PayPal",
  OTHER: "Sonstiges",
  GIROPAY: "Giropay",
  APPLE_PAY: "Apple Pay",
  GOOGLE_PAY: "Google Pay",
  EPS: "EPS",
  IDEAL: "iDEAL",
  MAESTRO: "Maestro",
  PAYDIRECT: "paydirekt",
  SOFORT: "SOFORT-Überweisung",
  BLUECODE: "Bluecode",
});

const PAYMENT_METHODS = Object.freeze(Object.keys(PAY_METHOD_LABELS));

/** The word for a payment method, `null` for one the list lacks. */
function payMethodLabel(value) {
  return Object.hasOwn(PAY_METHOD_LABELS, value)
    ? PAY_METHOD_LABELS[value]
    : null;
}

/**
 * Checks the payment method the administration marks a booking paid with.
 * None (absent, `null` or empty) passes: the booking is paid without one.
 *
 * @throws {BadRequestError} `payment_method_invalid` with `value` and the
 *   `allowed` methods, for a method outside the list (case counts)
 */
function assertPaymentMethod(value) {
  if (value === undefined || value === null || value === "") {
    return;
  }
  if (!PAYMENT_METHODS.includes(value)) {
    throw new BadRequestError("payment_method_invalid", {
      value,
      allowed: PAYMENT_METHODS,
    });
  }
}

module.exports = { PAYMENT_METHODS, payMethodLabel, assertPaymentMethod };

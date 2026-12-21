const { CHECK_TYPES } = require("../../availability/checkout-check-types");

/**
 * Stable reason codes used as i18n keys in the frontend.
 * NEVER rename these without coordinating with the frontend.
 */
const CHECKOUT_REASONS = {
  // generic / request
  MISSING_PARAMETERS: "checkout.missing_parameters",
  UNAUTHORIZED: "checkout.unauthorized",
  LOGIN_REQUIRED: "checkout.login_required",
  PERMISSION_DENIED: "checkout.permission_denied",
  BAD_REQUEST: "checkout.bad_request",
  CUSTOM_FIELDS_INVALID: "checkout.custom_fields_invalid",
  // The customer uploads of the checkout: a
  // required upload field without a file, and a file refused, whose own
  // code (`customer_upload_*`) and field stand in `params`.
  CUSTOMER_UPLOAD_REQUIRED: "checkout.customer_upload_required",
  CUSTOMER_UPLOAD_REFUSED: "checkout.customer_upload_refused",
  // An address of `mail` on the blacklist; the
  // answer carries the instance's `mailAddress` to write to with questions.
  ADDRESS_BLACKLISTED: "checkout.address_blacklisted",
  UNKNOWN: "checkout.unknown",

  // bookable
  // Also the offer a new self-booking cannot reach (ADR 0003): a pending
  // or declined tenant's, or - under supervision - one not approved. The
  // checkout reads as the public, and what the public cannot reach is not
  // there - the reason names no cause on purpose (spec §5.2).
  BOOKABLE_NOT_FOUND: "checkout.bookable_not_found",
  BOOKABLE_NOT_BOOKABLE: "checkout.bookable_not_bookable",
  BOOKABLE_UNAVAILABLE: "checkout.bookable_unavailable",
  PARENT_UNAVAILABLE: "checkout.parent_unavailable",
  CHILD_UNAVAILABLE: "checkout.child_unavailable",

  // time / duration
  OUTSIDE_OPENING_HOURS: "checkout.outside_opening_hours",
  DURATION_TOO_SHORT: "checkout.duration_too_short",
  DURATION_TOO_LONG: "checkout.duration_too_long",
  DURATION_INVALID: "checkout.duration_invalid",
  BLOCK_PERIOD_MISMATCH: "checkout.block_period_mismatch",
  TIME_PERIOD_MISMATCH: "checkout.time_period_mismatch",
  TIME_REQUIRED: "checkout.time_required",
  MAX_BOOKING_DATE_EXCEEDED: "checkout.max_booking_date_exceeded",
  TIME_IN_PAST: "checkout.time_in_past",
  // A begin within the bookable's preparation lead time (`Vorlauf`).
  INSUFFICIENT_LEAD_TIME: "checkout.insufficient_lead_time",
  OUTSIDE_VALIDITY_PERIOD: "checkout.outside_validity_period",

  // event
  EVENT_IN_PAST: "checkout.event_in_past",
  EVENT_FULL: "checkout.event_full",
  EVENT_NOT_FOUND: "checkout.event_not_found",

  // pricing / amount
  // A manual price of the administration that is no number of 0 or more.
  INVALID_MANUAL_PRICE: "checkout.invalid_manual_price",
  NO_PRICE_CATEGORY: "checkout.no_price_category",
  MAX_AMOUNT_EXCEEDED: "checkout.max_amount_exceeded",
  MAX_AMOUNT_PER_BOOKING_EXCEEDED: "checkout.max_amount_per_booking_exceeded",

  // group booking
  BOOKING_ATTEMPTS_MISSING: "checkout.booking_attempts_missing",
  INVALID_BOOKABLE_ITEMS: "checkout.invalid_bookable_items",
  GROUP_BOOKING_DISABLED: "checkout.group_booking_disabled",
  GROUP_BOOKING_ROLE_REQUIRED: "checkout.group_booking_role_required",

  // payment and state
  // Paying by invoice without the invoice permission.
  INVOICE_PAYMENT_NOT_PERMITTED: "checkout.invoice_payment_not_permitted",
  // A manual booking in a state it cannot be born in, or `confirmed` with
  // a price and no payment named.
  INVALID_STATUS: "checkout.invalid_status",
  MISSING_PAYMENT_DETAILS: "checkout.missing_payment_details",

  // payment (triggered as part of v2 checkout)
  LOCKER_UNAVAILABLE: "checkout.locker_unavailable",
  COMPARTMENTS_UNAVAILABLE: "checkout.compartments_unavailable",
  PAYMENT_PROVIDER_UNAVAILABLE: "checkout.payment_provider_unavailable",
  PAYMENT_FAILED: "checkout.payment_failed",
};

/**
 * Default mapping CHECK_TYPE -> reason code.
 * Used as a fallback when a check throws without naming a `reason`.
 * A check that can distinguish more than one cause (duration too short
 * vs. too long, not bookable vs. not permitted) sets `reason` itself.
 */
const REASON_BY_CHECK_TYPE = {
  [CHECK_TYPES.PERMISSION]: CHECKOUT_REASONS.PERMISSION_DENIED,
  [CHECK_TYPES.AVAILABILITY]: CHECKOUT_REASONS.BOOKABLE_UNAVAILABLE,
  [CHECK_TYPES.PARENT_AVAILABILITY]: CHECKOUT_REASONS.PARENT_UNAVAILABLE,
  [CHECK_TYPES.CHILD_BOOKINGS]: CHECKOUT_REASONS.CHILD_UNAVAILABLE,
  [CHECK_TYPES.OPENING_HOURS]: CHECKOUT_REASONS.OUTSIDE_OPENING_HOURS,
  [CHECK_TYPES.BOOKING_DURATION]: CHECKOUT_REASONS.DURATION_INVALID,
  [CHECK_TYPES.BLOCK_PERIOD]: CHECKOUT_REASONS.BLOCK_PERIOD_MISMATCH,
  [CHECK_TYPES.TIME_PERIOD]: CHECKOUT_REASONS.TIME_PERIOD_MISMATCH,
  [CHECK_TYPES.EVENT_DATE]: CHECKOUT_REASONS.EVENT_IN_PAST,
  [CHECK_TYPES.EVENT_SEATS]: CHECKOUT_REASONS.EVENT_FULL,
  [CHECK_TYPES.MAX_BOOKING_DATE]: CHECKOUT_REASONS.MAX_BOOKING_DATE_EXCEEDED,
  [CHECK_TYPES.TIME_IN_PAST]: CHECKOUT_REASONS.TIME_IN_PAST,
  [CHECK_TYPES.INSUFFICIENT_LEAD_TIME]: CHECKOUT_REASONS.INSUFFICIENT_LEAD_TIME,
  [CHECK_TYPES.VALIDITY_PERIOD]: CHECKOUT_REASONS.OUTSIDE_VALIDITY_PERIOD,
  [CHECK_TYPES.TIME_RELATION]: CHECKOUT_REASONS.TIME_REQUIRED,
  [CHECK_TYPES.PRICE_CATEGORY]: CHECKOUT_REASONS.NO_PRICE_CATEGORY,
  [CHECK_TYPES.MAX_AMOUNT]: CHECKOUT_REASONS.MAX_AMOUNT_EXCEEDED,
};

/**
 * The reason of a refusal the checkout raises as a plain `BaseError`, by
 * its `code`: the API answers these codes where it always did (the
 * administration's manual booking, the legacy checkout), and the v2
 * checkout and the log name them with the prefix of the checkout.
 */
const REASON_BY_ERROR_CODE = {
  invoice_payment_not_permitted: CHECKOUT_REASONS.INVOICE_PAYMENT_NOT_PERMITTED,
  invalid_manual_price: CHECKOUT_REASONS.INVALID_MANUAL_PRICE,
  invalid_status: CHECKOUT_REASONS.INVALID_STATUS,
  missing_payment_details: CHECKOUT_REASONS.MISSING_PAYMENT_DETAILS,
  missing_booking_attempts: CHECKOUT_REASONS.BOOKING_ATTEMPTS_MISSING,
  compartments_unavailable: CHECKOUT_REASONS.COMPARTMENTS_UNAVAILABLE,
  // A booking whose entered data its schema refuses (a malformed address,
  // an end before its begin): the input to correct, its fields in `errors`.
  validation_failed: CHECKOUT_REASONS.BAD_REQUEST,
};

module.exports = {
  CHECKOUT_REASONS,
  REASON_BY_CHECK_TYPE,
  REASON_BY_ERROR_CODE,
};

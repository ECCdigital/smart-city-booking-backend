const {
  CHECKOUT_REASONS,
  REASON_BY_CHECK_TYPE,
  REASON_BY_ERROR_CODE,
} = require("./checkout-reasons");

/**
 * Maps a raw check error (thrown by ItemCheckoutService) to its reason
 * code: the reason the check named itself, otherwise the default reason
 * for that checkType.
 */
function resolveReason(rawErr) {
  const { checkType, reason } = rawErr;

  if (typeof reason === "string" && reason) return reason;

  return REASON_BY_CHECK_TYPE[checkType] || CHECKOUT_REASONS.UNKNOWN;
}

/**
 * Sanitizes a thrown check error into a frontend-friendly payload:
 *   { reason, checkType, params, debugMessage }
 *
 * - `reason` is a stable i18n key
 * - `params` contains structured data the frontend can interpolate
 *   (e.g. {title}, {remaining}, {totalCapacity})
 * - `debugMessage` is the original German message — only for logs/debug.
 *
 * The bookings a capacity check counted (`concurrentBookings`, and a
 * parent check's `ticketBookings`) stay behind: they are bookings of
 * others, and the answer goes to whoever asks, the anonymous included
 * (ECCdigital/tickets#260).
 */
function normalizeCheckError(err) {
  if (err && typeof err === "object" && err.checkType) {
    const {
      checkType,
      message,
      /* eslint-disable no-unused-vars */
      available,
      reason: _reason,
      concurrentBookings: _concurrentBookings,
      ticketBookings: _ticketBookings,
      /* eslint-enable no-unused-vars */
      ...rest
    } = err;

    return {
      reason: resolveReason(err),
      checkType,
      params: rest,
      debugMessage: message,
    };
  }

  return {
    reason: CHECKOUT_REASONS.UNKNOWN,
    checkType: null,
    params: {},
    debugMessage: err?.message || "Unknown error",
  };
}

/**
 * The reason code of anything a checkout throws, as the v2 API answers it:
 * the reason of a `CheckoutError`, the reason of a check, the reason of a
 * refusal raised as a plain error by its `code` (`REASON_BY_ERROR_CODE`),
 * else `checkout.unknown`.
 *
 * @param {*} err
 * @returns {string}
 */
function checkoutReasonOf(err) {
  if (err?.checkType || (typeof err?.reason === "string" && err.reason)) {
    return resolveReason(err);
  }
  return REASON_BY_ERROR_CODE[err?.code] || CHECKOUT_REASONS.UNKNOWN;
}

module.exports = { normalizeCheckError, resolveReason, checkoutReasonOf };

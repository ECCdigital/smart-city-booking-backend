/**
 * The signed token of the cancellation link in the booking mails. It lets
 * its holder see the cancellation page and send a cancellation request
 * (glossary "Stornoanfrage"), both in `cancellation-request-service.js`.
 *
 * The token names tenant and booking, `{t, b}`, and is signed for the
 * cancellation alone (`utilities/signed-token.js`). It carries no expiry of
 * its own: whether the booking can still be cancelled is read off it each
 * time.
 */

const { readToken, signToken } = require("../../utilities/signed-token");

const PURPOSE = "biletado:cancellation-link:v1";

/**
 * The token of a booking's cancellation link.
 *
 * @param {{ tenantId: string, bookingId: string }} subject
 * @returns {string}
 */
function signCancellationToken({ tenantId, bookingId }) {
  return signToken(PURPOSE, { t: tenantId, b: bookingId });
}

/**
 * @param {*} token What the request sent
 * @param {{ tenantId: string, bookingId: string }} subject
 * @returns {boolean} Whether the token was signed for this booking
 */
function isCancellationTokenOf(token, { tenantId, bookingId }) {
  const { t, b } = readToken(PURPOSE, token) ?? {};
  return t === tenantId && b === bookingId;
}

module.exports = { signCancellationToken, isCancellationTokenOf };

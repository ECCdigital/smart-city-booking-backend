/**
 * Row 11, `kc_idp_hint` (ECCdigital/tickets#1481): with a stored hint, the
 * realm forwards the silent check to the identity provider of that alias.
 * The Authorize-Probe (`authorize-probe.js`) with the first redirect URI
 * row 4 accepted, `prompt=none` and the hint, without cookies. Keycloak
 * 26.8 answered it in the lab of ECCdigital/tickets#744 with a `303` to the
 * realm's own broker endpoint, `<issuer>/broker/<alias>/login`, when it
 * forwards (the probe never sees the identity provider's address, only the
 * next step leads there). An unknown alias and an identity provider without
 * „Accepts prompt=none forward from client“ answer alike: back to the
 * redirect URI with `error=login_required`. That is a warning, not a
 * failure: the sign-in by click still works.
 *
 * Runs after row 4. Without an accepted URI there is nothing to probe with
 * (`no_redirect_uri_accepted`), and an unknown or disabled Web-Client
 * (`web_client_invalid`) leaves the probe meaningless. No row without a
 * stored hint.
 */

const { STATUS, finding, originAndPath, notCheckable } = require("../findings");
const { probeAuthorize, errorSentBackTo } = require("./authorize-probe");
const { firstAcceptedRedirectUri } = require("./redirect-uris-row");
const {
  WEB_CLIENT_INVALID,
  webClientUnknownOrDisabled,
} = require("./web-client-token-part");

const ROW_ID = 11;

const REASONS = Object.freeze({
  FORWARDED: "idp_hint_forwarded",
  NOT_FORWARDED: "idp_hint_not_forwarded",
  NO_REDIRECT_URI_ACCEPTED: "no_redirect_uri_accepted",
});

/**
 * The realm's broker endpoint of an alias, where Keycloak forwards a
 * request with `kc_idp_hint`.
 *
 * @param {Object} context The check context
 * @returns {string} `<issuer>/broker/<alias>/login`
 */
function brokerLoginOf(context) {
  return `${context.issuer}/broker/${encodeURIComponent(context.kcIdpHint)}/login`;
}

/**
 * Whether the probe was forwarded to the broker endpoint of the alias.
 *
 * @param {Object} context The check context
 * @param {Object} result The probe result
 * @returns {boolean} Forwarded
 */
function forwardedToBroker(context, result) {
  if (result.outcome !== "response") return false;
  if (result.status < 300 || result.status >= 400) return false;
  const location = result.headers.location;
  if (!location) return false;
  try {
    return originAndPath(location, result.url) === brokerLoginOf(context);
  } catch {
    return false;
  }
}

/**
 * Probes with the hint and answers row 11.
 *
 * @param {Object} context The check context
 * @param {import("../check-results").CheckResults} results The rows so far
 * @returns {Promise<void>}
 */
async function evaluate(context, results) {
  if (!context.kcIdpHint) return;
  const uri = firstAcceptedRedirectUri(results);
  if (webClientUnknownOrDisabled(results)) {
    results.set(ROW_ID, finding(STATUS.NA, WEB_CLIENT_INVALID));
    return;
  }
  if (!uri) {
    results.set(ROW_ID, finding(STATUS.NA, REASONS.NO_REDIRECT_URI_ACCEPTED));
    return;
  }
  const result = await probeAuthorize(context, uri, {
    idpHint: context.kcIdpHint,
  });
  results.set(ROW_ID, hintFinding(context, uri, result));
}

/**
 * The finding of the probe with the hint.
 *
 * @param {Object} context The check context
 * @param {string} uri The probed redirect URI
 * @param {Object} result The probe result
 * @returns {Object} The finding
 */
function hintFinding(context, uri, result) {
  const hint = context.kcIdpHint;
  if (forwardedToBroker(context, result)) {
    return finding(STATUS.OK, REASONS.FORWARDED, { hint });
  }
  const error = errorSentBackTo(result, uri);
  if (error === "login_required") {
    return finding(STATUS.WARN, REASONS.NOT_FORWARDED, { hint, error });
  }
  return notCheckable(result);
}

module.exports = {
  rowIds: (context) => (context.kcIdpHint ? [ROW_ID] : []),
  evaluate,
};

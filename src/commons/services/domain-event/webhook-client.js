/**
 * The one HTTP client of the webhook delivery: every domain event that
 * leaves the backend goes out here, after the pattern of
 * `keycloak-check/probe-client.js`. One signed `POST` per call, 10 s at
 * most, socket and in total; a redirect is never followed; the answer's
 * body is never read, its status is all that counts; a call never throws
 * for the network or an HTTP status. The address is checked before the
 * call and again when the connection is made (`webhook-target.js`).
 *
 * The signature is `sha256=<hex>`, the HMAC-SHA256 of the exact bytes of
 * the body with the webhook's secret, so a receiver verifies it over the
 * raw body before parsing.
 */

const axios = require("axios");
const crypto = require("crypto");
const http = require("http");
const https = require("https");

const { targetRefusal, publicLookup } = require("./webhook-target");

/** How long a delivery may take, socket and in total. */
const DELIVERY_TIMEOUT_MS = 10_000;

const SIGNATURE_HEADER = "X-Biletado-Signature";
const EVENT_ID_HEADER = "X-Biletado-Event-Id";
const USER_AGENT = "smart-city-booking-webhook";

/** The axios codes of a request that got no answer in time. */
const TIMEOUT_CODES = new Set(["ECONNABORTED", "ETIMEDOUT"]);

// No connection is kept: every delivery resolves and checks its address.
const httpAgent = new http.Agent({ lookup: publicLookup });
const httpsAgent = new https.Agent({ lookup: publicLookup });

/**
 * @param {string} body The body as sent
 * @param {string} secret The webhook's secret
 * @returns {string} `sha256=<hex>`
 */
function signatureOf(body, secret) {
  return `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

/**
 * Sends one domain event to one webhook.
 *
 * @param {Object} delivery
 * @param {string} delivery.url The webhook's address
 * @param {string} delivery.secret The webhook's secret
 * @param {string} delivery.eventId
 * @param {string} delivery.body The envelope as JSON text
 * @returns {Promise<{ ok: boolean, reason?: string }>} `ok` for a 2xx
 *   answer; otherwise the reason: `http_<status>`, `timeout`,
 *   `unreachable_<code>`, or why the address is refused
 */
async function post({ url, secret, eventId, body }) {
  if (typeof secret !== "string" || secret.length === 0) {
    return { ok: false, reason: "secret_missing" };
  }
  const refusal = targetRefusal(url);
  if (refusal) {
    return { ok: false, reason: refusal };
  }

  try {
    const response = await axios.request({
      method: "POST",
      url,
      data: body,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        [EVENT_ID_HEADER]: eventId,
        [SIGNATURE_HEADER]: signatureOf(body, secret),
      },
      timeout: DELIVERY_TIMEOUT_MS,
      // `timeout` alone is the socket's idle time; this bounds the whole call.
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      maxRedirects: 0,
      validateStatus: () => true,
      // The status is the answer: the body is dropped unread.
      responseType: "stream",
      proxy: false,
      httpAgent,
      httpsAgent,
      transformRequest: [(data) => data],
    });
    response.data?.destroy?.();
    return response.status >= 200 && response.status < 300
      ? { ok: true }
      : { ok: false, reason: `http_${response.status}` };
  } catch (error) {
    if (axios.isCancel(error) || TIMEOUT_CODES.has(error?.code)) {
      return { ok: false, reason: "timeout" };
    }
    const code = error?.code || error?.cause?.code || "unknown";
    return {
      ok: false,
      reason:
        code === "EWEBHOOKPRIVATE" ? "private_address" : `unreachable_${code}`,
    };
  }
}

module.exports = {
  post,
  signatureOf,
  DELIVERY_TIMEOUT_MS,
  SIGNATURE_HEADER,
  EVENT_ID_HEADER,
};

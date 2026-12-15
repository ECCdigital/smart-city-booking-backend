/**
 * The signed tokens of the links in the mails: who holds the link may do
 * the one thing it is for, without an account. A token is
 * `base64url(JSON content) "." base64url(signature)`, signed with
 * HMAC-SHA256 under a key derived from `CRYPTO_SECRET` for its purpose
 * alone, so a token of one purpose is none of another. It carries no expiry
 * of its own; its reader decides on the record it names.
 *
 * The withdrawal link keeps the token of its own in `withdrawal-request.js`:
 * the links in mails already sent have to stay good.
 */

const crypto = require("crypto");

function keyOf(purpose) {
  const secret = process.env.CRYPTO_SECRET;
  if (!secret) {
    throw new Error(
      `CRYPTO_SECRET is not set; tokens for ${purpose} cannot be signed`,
    );
  }
  return crypto.createHash("sha256").update(`${purpose}:${secret}`).digest();
}

const signatureOf = (purpose, payload) =>
  crypto
    .createHmac("sha256", keyOf(purpose))
    .update(payload)
    .digest("base64url");

/**
 * @param {string} purpose What the token is for, the key is derived from it
 * @param {Object} content What the token names
 * @returns {string} The token
 */
function signToken(purpose, content) {
  const payload = Buffer.from(JSON.stringify(content)).toString("base64url");
  return `${payload}.${signatureOf(purpose, payload)}`;
}

/**
 * @param {string} purpose The purpose the token has to be signed for
 * @param {*} token What a request sent as token
 * @returns {Object|null} What the token names, or null when it is not a
 *   token signed here for this purpose
 */
function readToken(purpose, token) {
  if (typeof token !== "string") return null;
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length > 0) return null;

  // Compared as text: base64url reads several spellings as the same bytes.
  const expected = Buffer.from(signatureOf(purpose, payload));
  const given = Buffer.from(signature);
  if (
    given.length !== expected.length ||
    !crypto.timingSafeEqual(given, expected)
  ) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

module.exports = { signToken, readToken };

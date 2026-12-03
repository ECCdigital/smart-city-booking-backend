/**
 * The fixed codes of the answers when the account of a Keycloak token is
 * not found or not bound (ECCdigital/tickets#1478), in the field `code` next
 * to `success` and `message`. A client tells the cases apart by them, never
 * by the text.
 */
const SSO_ACCOUNT_CODES = Object.freeze({
  /** No account in Biletado for the token's `sub` or `email`. */
  NO_LOCAL_ACCOUNT: "NO_LOCAL_ACCOUNT",
  /**
   * An account has the token's `email`, but the token does not confirm it
   * (`email_verified` not `true`), so it is not bound.
   */
  EMAIL_NOT_VERIFIED: "EMAIL_NOT_VERIFIED",
});

module.exports = { SSO_ACCOUNT_CODES };

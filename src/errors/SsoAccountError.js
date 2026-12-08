const { ConflictError, ForbiddenError, NotFoundError } = require("./BaseError");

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

/** No account for the token's `sub` or `email`; `params.keycloakEmail`. */
class NoLocalAccountError extends NotFoundError {
  constructor(keycloakEmail = null) {
    super(SSO_ACCOUNT_CODES.NO_LOCAL_ACCOUNT, { keycloakEmail });
    this.name = "NoLocalAccountError";
    this.message = "User not found";
  }
}

/** An account has the token's `email`, which the token does not confirm. */
class EmailNotVerifiedError extends ForbiddenError {
  constructor() {
    super(SSO_ACCOUNT_CODES.EMAIL_NOT_VERIFIED);
    this.name = "EmailNotVerifiedError";
    this.message = "Email address not verified by the identity provider";
  }
}

/** The token's `sub` and `email` name two different accounts. */
class SsoIdentityConflictError extends ConflictError {
  constructor() {
    super("sso_identity_conflict");
    this.name = "SsoIdentityConflictError";
    this.message = "Identity conflict: email already bound to another account";
  }
}

/**
 * The fixed code of an SSO account refusal (`NO_LOCAL_ACCOUNT`,
 * `EMAIL_NOT_VERIFIED`) for the answer, `undefined` for any other error.
 */
function ssoAccountCodeOf(error) {
  return error instanceof NoLocalAccountError ||
    error instanceof EmailNotVerifiedError
    ? error.code
    : undefined;
}

module.exports = {
  SSO_ACCOUNT_CODES,
  NoLocalAccountError,
  EmailNotVerifiedError,
  SsoIdentityConflictError,
  ssoAccountCodeOf,
};

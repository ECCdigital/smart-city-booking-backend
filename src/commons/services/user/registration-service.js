const UserManager = require("../../data-managers/user-manager");
const UserService = require("../user-service");
const { User, USER_HOOK_TYPES } = require("../../entities/user/user");
const { notify } = require("../../mail-service");
const RateLimiter = require("../rate-limit/rate-limiter");
const limits = require("../rate-limit/limits");
const { afterAnswer } = require("./after-answer");
const { normalizeClientPage } = require("./client-page");
const BlacklistService = require("../blacklist/blacklist-service");
const createComponentLogger = require("../../../middleware/logger");
const { personHash } = require("../../../middleware/log-hash");

const logger = createComponentLogger("registration-service.js");

/** The line of a verification mail asked for again, without its result. */
const VERIFY_REQUEST = (id) => ({
  logEvent: "account.verify",
  step: "request",
  userHash: personHash(id),
});

/**
 * Writes the outcome of a mail asked for after the answer: `ok` when it went
 * out, else `rejected` with why not.
 *
 * @param {Object} event The line without its result
 * @param {string|null} skipped Why no mail went out, `null` when it did
 */
function logOutcome(event, skipped) {
  if (skipped) {
    logger.info(
      { ...event, result: "rejected", reason: skipped },
      "No mail sent",
    );
  } else {
    logger.info({ ...event, result: "ok" }, "Mail sent");
  }
}

/** The line of a reset link asked for, without its result. */
const RESET_REQUEST = (id) => ({
  logEvent: "account.password_reset",
  step: "request",
  userHash: personHash(id),
});

/**
 * The public registration path (spec §6.3): signup, verification resend and
 * forgot password are rate-limited and answer account-neutrally. Whatever
 * the caller learns from an outcome here must not depend on whether the
 * address has an account: the per-IP limits are the only ones that surface as a 429, the
 * per-account limits and the "account exists" branches end silently. All
 * that depends on the address - the lookup, the account, the mail - runs
 * after the answer (ECCdigital/tickets#259), so neither the time of the
 * answer nor a failing mail server tells it; a failure is only logged.
 */
class RegistrationService {
  /**
   * Signs a user up, or - when the address already has an account - does
   * what is safe instead: an unverified local account gets its verification
   * mail again, a verified one a hint that the account exists with a link to
   * „Passwort vergessen“, both within the verification limits. Either way
   * nothing tells the caller which branch ran: everything after the
   * validation runs after the answer.
   *
   * @param {Object} params
   * @param {User} params.user The account to create
   * @param {string} [params.nextUrl]
   * @param {string} [params.verifyUrl]
   * @param {string} [params.forgotPasswordUrl] The client's „Passwort
   *   vergessen“ page the hint of an existing account links
   * @param {{ token: string, tenantId: string }|null} [params.invitation]
   * @param {string} params.ip The client IP the signup limit counts against
   * @throws {TooManyRequestsError} Past the per-IP signup limit
   */
  static async signup({
    user,
    nextUrl,
    verifyUrl,
    forgotPasswordUrl,
    invitation = null,
    ip,
  }) {
    await RateLimiter.enforce(limits.signupPerIp(ip));
    // Validated before the lookup, so a malformed body fails the same way
    // whether or not the address has an account.
    user.validate();
    // The one answer that tells: an address
    // on the blacklist gets no account and no mail.
    await BlacklistService.assertMayRegister(user.id);

    afterAnswer(
      () =>
        RegistrationService._register({
          user,
          nextUrl,
          verifyUrl,
          forgotPasswordUrl,
          invitation,
          ip,
        }),
      { logEvent: "account.signup", userHash: personHash(user.id) },
    );
  }

  static async _register({
    user,
    nextUrl,
    verifyUrl,
    forgotPasswordUrl,
    invitation,
    ip,
  }) {
    const existing = await UserManager.getUser(user.id, true);
    if (existing) {
      logger.info(
        {
          logEvent: "account.signup",
          result: "rejected",
          reason: "account_exists",
          userHash: personHash(user.id),
        },
        "Signup refused: the address has an account",
      );
      if (RegistrationService._canResetPassword(existing)) {
        await RegistrationService._sendAccountExistsMail(existing, {
          forgotPasswordUrl,
          ip,
        });
        return;
      }
      await RegistrationService._sendVerificationMail(existing, {
        nextUrl,
        verifyUrl,
        ip,
      });
      return;
    }

    const { tenantId } = await UserService.singUpUser(
      user,
      nextUrl,
      verifyUrl,
      invitation,
    );
    logger.info(
      {
        logEvent: "account.signup",
        result: "ok",
        tenantId,
        userHash: personHash(user.id),
      },
      "Account signed up",
    );
    // The new account's first verification mail counts toward the
    // verification windows, so a resend right after it waits like any other.
    // A failed mail counts nothing, so the mail can be requested again.
    await RateLimiter.consumeAll(
      RegistrationService._verificationLimits(user.id, ip),
    );
  }

  /**
   * Sends the verification mail of an unverified local account again. The
   * per-IP limit answers visibly; the address' own limits and the "no such
   * account" and "already verified" cases end silently.
   *
   * @param {Object} params
   * @param {string} params.id The address
   * @param {string} [params.verifyUrl]
   * @param {string} [params.nextUrl]
   * @param {string} params.ip
   * @throws {TooManyRequestsError} Past the per-IP verification mail limit
   */
  static async requestVerificationMail({ id, verifyUrl, nextUrl, ip }) {
    await RateLimiter.enforce(limits.verificationMailPerIp(ip));

    afterAnswer(async () => {
      const user = await UserManager.getUser(id, true);
      const skipped = await RegistrationService._sendVerificationMail(user, {
        nextUrl,
        verifyUrl,
        // The IP limit is already spent above; only the account's own remain.
        ip: null,
      });
      logOutcome(VERIFY_REQUEST(id), skipped);
    }, VERIFY_REQUEST(id));
  }

  /**
   * Mails a reset link to a local account. The per-IP limit answers
   * visibly; the account's own limits and the "no such account", SSO and
   * suspended cases end silently.
   *
   * @param {Object} params
   * @param {string} params.id The address
   * @param {string} [params.resetUrl]
   * @param {string} params.ip
   * @throws {TooManyRequestsError} Past the per-IP forgot-password limit
   */
  static async requestForgotPassword({ id, resetUrl, ip }) {
    await RateLimiter.enforce(limits.forgotPasswordPerIp(ip));

    afterAnswer(async () => {
      const user = await UserManager.getUser(id, true);
      const skipped = await RegistrationService._sendResetMail(user, resetUrl);
      logOutcome(RESET_REQUEST(id), skipped);
    }, RESET_REQUEST(id));
  }

  static _verificationLimits(id, ip) {
    return [
      ...limits.verificationMailPerAccount(id),
      ...(ip ? [limits.verificationMailPerIp(ip)] : []),
    ];
  }

  /**
   * Whether the account is one „Passwort vergessen“ helps: verified, local
   * and not suspended - the accounts `UserService.requestForgotPassword`
   * mails a reset link.
   */
  static _canResetPassword(user) {
    return (
      user.isVerified &&
      !user.isSuspended &&
      (!user.authType || user.authType === "local")
    );
  }

  /**
   * Mails a verified account that someone signed up with its address again,
   * linking the client's „Passwort vergessen“ page. Counts toward the
   * address' verification limits, so repeated signups cannot flood its
   * inbox; past them it does nothing. A failed send gives the reservation
   * back and rethrows.
   */
  static async _sendAccountExistsMail(user, { forgotPasswordUrl, ip }) {
    const gate = await RateLimiter.consumeAll(
      RegistrationService._verificationLimits(user.id, ip),
    );
    if (!gate.allowed) {
      return;
    }

    try {
      await notify("ACCOUNT_EXISTS", {
        to: user.id,
        firstName: user.firstName,
        forgotPasswordUrl: normalizeClientPage(forgotPasswordUrl),
      });
    } catch (error) {
      await gate.release();
      throw error;
    }
  }

  /**
   * Mails a fresh verification link when the account can use one and its
   * limits allow it; otherwise does nothing. A failed send gives the
   * reservation back and rethrows; the caller decides what the failure may
   * tell.
   *
   * @returns {Promise<string|null>} Why no mail went out, for the log;
   *   `null` when it went out
   */
  static async _sendVerificationMail(user, { nextUrl, verifyUrl, ip }) {
    if (!user) return "unknown_user";
    if (user.isVerified) return "already_verified";
    if (user.isSuspended) return "suspended";
    if (user.authType && user.authType !== "local") return "sso_account";

    const gate = await RateLimiter.consumeAll(
      RegistrationService._verificationLimits(user.id, ip),
    );
    if (!gate.allowed) {
      return "rate_limited";
    }

    try {
      const entity = user instanceof User ? user : new User(user);
      entity.revokeActiveHooks(USER_HOOK_TYPES.VERIFY);
      const ownVerifyUrl = normalizeClientPage(verifyUrl);
      const hook = entity.addHook(USER_HOOK_TYPES.VERIFY, {
        nextUrl,
        verifyUrl: ownVerifyUrl,
      });
      await UserManager.updateUser(entity);
      await notify("VERIFICATION_REQUEST", {
        to: entity.id,
        hookId: hook.id,
        verifyUrl: ownVerifyUrl,
      });
      return null;
    } catch (error) {
      await gate.release();
      throw error;
    }
  }
  /**
   * Mails a fresh reset link when the account can use one and its limits
   * allow it; otherwise does nothing. A failed send gives the reservation
   * back and rethrows.
   *
   * @returns {Promise<string|null>} Why no mail went out, for the log;
   *   `null` when it went out
   */
  static async _sendResetMail(user, resetUrl) {
    if (!user) return "unknown_user";
    if (user.authType !== "local") return "sso_account";
    if (user.isSuspended) return "suspended";

    const gate = await RateLimiter.consumeAll(
      limits.forgotPasswordPerAccount(user.id),
    );
    if (!gate.allowed) {
      return "rate_limited";
    }

    try {
      const entity = user instanceof User ? user : new User(user);
      entity.revokeActiveHooks(USER_HOOK_TYPES.FORGOT_PASSWORD);
      const ownResetUrl = normalizeClientPage(resetUrl);
      const hook = entity.addForgotPasswordHook(ownResetUrl);
      await UserManager.updateUser(entity);
      await notify("FORGOT_PASSWORD_REQUEST", {
        to: entity.id,
        hookId: hook.id,
        resetUrl: ownResetUrl,
      });
      return null;
    } catch (error) {
      await gate.release();
      throw error;
    }
  }
}

module.exports = RegistrationService;

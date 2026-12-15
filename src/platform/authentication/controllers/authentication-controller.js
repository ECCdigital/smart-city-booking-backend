const UserManager = require("../../../commons/data-managers/user-manager");
const { User } = require("../../../commons/entities/user/user");
const createComponentLogger = require("../../../middleware/logger");
const {
  failRequestWith,
  routineRequest,
} = require("../../../middleware/logger");
const { personHash } = require("../../../middleware/log-hash");
const { logTokenRefusal } = require("../../../middleware/auth-middleware");
const {
  countCredentialsAttempt,
  countSigninAttempt,
} = require("../signin-attempt");
const { SIGNIN_RESULT, logSignin } = require("../signin-log");
const limits = require("../../../commons/services/rate-limit/limits");
const SsoService = require("../../../commons/services/sso/sso-service");
const UserService = require("../../../commons/services/user-service");
const RegistrationService = require("../../../commons/services/user/registration-service");
const ApiResponse = require("../../../commons/utilities/api-response");
const {
  BaseError,
  BadRequestError,
  ConflictError,
  TooManyRequestsError,
} = require("../../../errors/BaseError");
const {
  CHECKOUT_REASONS,
} = require("../../../commons/services/checkout/checkout-reasons");
const CardAuthService = require("../../../commons/services/card-auth/card-auth-service");
const {
  EmailNotVerifiedError,
  NoLocalAccountError,
  ssoAccountCodeOf,
} = require("../../../errors/SsoAccountError");

const JwtHelper = require("../../../commons/utilities/jwt-helper");

const logger = createComponentLogger("authentication-controller");

/**
 * Writes the refusal of an account request (`account.*`) with its code in
 * `reason` and the address that was entered as `user_hash`.
 *
 * @param {Object} event `logEvent` and, where the request has one, `step`
 * @param {string} reason
 * @param {*} address The address of the request, as it was entered
 */
function logRefused(event, reason, address) {
  logger.info(
    {
      ...event,
      result: "rejected",
      reason,
      userHash: typeof address === "string" ? personHash(address) : undefined,
    },
    "Account request refused",
  );
}

const SIGNUP = { logEvent: "account.signup" };
const VERIFY_REQUEST = { logEvent: "account.verify", step: "request" };
const VERIFY_CONFIRM = { logEvent: "account.verify", step: "confirm" };
const RESET_REQUEST = { logEvent: "account.password_reset", step: "request" };
const RESET_CONFIRM = { logEvent: "account.password_reset", step: "confirm" };
const PASSWORD_CHANGE = { logEvent: "account.password_change" };

/**
 * Whether an error is a refusal of the request with a code of the API (a
 * 4xx of a `BaseError`), not a failure.
 */
const refusedWithCode = (error) =>
  error instanceof BaseError &&
  error.statusCode >= 400 &&
  error.statusCode < 500;

/** The one answer of signup and resend, whatever the address (#259). */
const VERIFICATION_MAIL_ANSWER = {
  success: true,
  message:
    "If the address is not verified yet, a verification mail has been sent",
};

/**
 * Names what an account request failed with: a refusal the service gave a
 * `reason` as `rejected` in the account line, anything else in the request
 * line. The answer stays the caller's.
 */
function logRefusedOrFail(response, event, error, address) {
  if (typeof error?.reason === "string") {
    logRefused(event, error.reason, address);
  } else {
    failRequestWith(response, error);
  }
}

/**
 * Answers the refusal of an address on the blacklist
 * as the legacy checkout does: `409` with `{ error, params }`, the
 * reason and the instance's `mailAddress`.
 *
 * @returns {boolean} Whether the error was that refusal and is answered
 */
function answeredAddressBlacklisted(response, error) {
  if (
    !(error instanceof ConflictError) ||
    error.code !== CHECKOUT_REASONS.ADDRESS_BLACKLISTED
  ) {
    return false;
  }
  response.status(409).json({ error: error.code, params: error.params });
  return true;
}

/**
 * The HTTP status of an error of the SSO and card sign-in: a typed error's
 * `statusCode`, else the `status` of the plain objects their services throw.
 */
const statusOf = (error) =>
  error instanceof BaseError ? error.statusCode : error?.status;

/**
 * The fixed `code` of an SSO refusal for the answer (`NO_LOCAL_ACCOUNT`,
 * `EMAIL_NOT_VERIFIED`, ECCdigital/tickets#1478), none for any other.
 *
 * @returns {Object} `{ code }` or nothing, to spread into the answer
 */
function ssoAccountCode(error) {
  const code = ssoAccountCodeOf(error);
  return code ? { code } : {};
}

/** Why Keycloak's token did not sign in, for the log. */
function ssoRefusal(error) {
  if (error instanceof NoLocalAccountError) return "unknown_user";
  if (error instanceof EmailNotVerifiedError) return "not_verified";
  if (/suspended/.test(error.message)) return "suspended";
  return "invalid_token";
}

/**
 * The reasons of the card app that say the credentials are wrong: only these
 * count against the limits of a card.
 */
const WRONG_CARD_CREDENTIALS = ["not_found", "secret_mismatch"];

/**
 * The limits of a card, shared by its sign-in and its registration: both
 * check the same secret (ECCdigital/tickets#1705).
 */
function cardLimits(request) {
  const { appId, publicId } = request.body;
  return {
    perAccount: limits.cardSigninPerCard(appId, publicId),
    perIp: limits.cardSigninPerIp(request.ip),
  };
}

/** Wraps the call that checks a card: wrong credentials stay counted. */
function checkCard(check) {
  return async (keepCounted) => {
    try {
      return await check();
    } catch (error) {
      if (WRONG_CARD_CREDENTIALS.includes(error.reason)) keepCounted();
      throw error;
    }
  };
}

/** Both name the card in its limit, so both have one spelling only. */
function namesCardAsText({ appId, publicId }) {
  return typeof appId === "string" && typeof publicId === "string";
}

/** Why a card did not sign in, for the log. */
function cardRefusal(error) {
  if (error.reason === "email_not_verified") return "not_verified";
  if (/suspended/.test(error.message)) return "suspended";
  if (error.reason) return `card_${error.reason}`;
  return "card_app_unavailable";
}

/**
 * Writes a sign-in by SSO or card that failed: refused (status below 500)
 * as `auth.signin` `rejected` with the reason `refusalOf` names; any other
 * error goes to the request line, which names it, once.
 */
function logSigninFailure(method, error, refusalOf, response) {
  const status = statusOf(error);
  if (typeof status === "number" && status < 500) {
    logSignin({
      method,
      result: SIGNIN_RESULT.REJECTED,
      reason: refusalOf(error),
    });
  } else {
    failRequestWith(response, error);
  }
}

/**
 * Controller for user authentication.
 *
 * @author Lennard Scheffler, lennard.scheffler@e-c-crew.de
 */
class AuthenticationController {
  static async signin(request, response) {
    const user = request.user;
    try {
      const permissions = await UserManager.getUserPermissions(user.id);
      const requestedUser = await UserManager.getUser(user.id, false);

      const context = {
        ip: request.ip || request.connection?.remoteAddress,
        userAgent: request.headers["user-agent"],
      };

      const accessToken = await JwtHelper.generateToken(requestedUser, context);
      const refreshToken = await JwtHelper.generateRefreshToken(
        requestedUser,
        context,
      );

      logSignin({
        method: "password",
        result: SIGNIN_RESULT.OK,
        address: user.id,
      });
      response.status(200).json({
        user: requestedUser,
        permissions,
        accessToken,
        refreshToken,
      });
    } catch (error) {
      failRequestWith(response, error);
      response.sendStatus(500);
    }
  }

  static async ssoLogin(request, response) {
    try {
      const { token } = request.body;

      if (!token) {
        return response.status(400).json({
          success: false,
          message: "Keycloak token required",
        });
      }

      const user = await SsoService.handleLogin(token);

      logSignin({ method: "sso", result: SIGNIN_RESULT.OK, address: user.id });

      response.status(200).json({
        success: true,
        user,
        permissions: user.permissions,
        authType: "keycloak",
      });
    } catch (error) {
      logSigninFailure("sso", error, ssoRefusal, response);
      const message =
        error instanceof NoLocalAccountError
          ? "User not found. Registration required."
          : error.message || "SSO authentication failed";
      failRequestWith(response, error);
      response.status(statusOf(error) || 401).json({
        success: false,
        message,
        ...ssoAccountCode(error),
      });
    }
  }

  static async ssoVerify(request, response) {
    try {
      const { token } = request.body;

      if (!token) {
        return response.status(400).json({
          success: false,
          message: "Token required",
        });
      }

      const user = await SsoService.handleLogin(token);

      response.status(200).json({
        success: true,
        user,
        permissions: user.permissions,
        authType: "keycloak",
      });
    } catch (error) {
      failRequestWith(response, error);
      const keycloakEmail = error.params?.keycloakEmail;
      response.status(statusOf(error) || 401).json({
        success: false,
        message: error.message || "Token verification failed",
        ...ssoAccountCode(error),
        ...(keycloakEmail ? { keycloakEmail } : {}),
      });
    }
  }

  static async refreshToken(request, response) {
    try {
      const { refreshToken } = request.body;
      if (!refreshToken) {
        return response.status(401).json({
          success: false,
          message: "Refresh token required",
        });
      }

      const decoded = await JwtHelper.verifyRefreshToken(refreshToken);

      const user = await UserManager.getUser(decoded.sub || decoded.id);

      if (!user) {
        return response.status(401).json({
          success: false,
          message: "User not found",
        });
      }

      if (user.isSuspended) {
        return response.status(403).json({
          success: false,
          message: "User account is suspended",
        });
      }

      const context = {
        ip: request.ip || request.connection?.remoteAddress,
        userAgent: request.headers["user-agent"],
      };

      const newAccessToken = await JwtHelper.generateToken(user, context);
      const newRefreshToken = await JwtHelper.generateRefreshToken(
        user,
        context,
      );

      if (decoded.jti) {
        await JwtHelper.revokeToken(refreshToken, "token_rotation");
      }

      logger.debug(
        {
          logEvent: "auth.refresh",
          result: "ok",
          userHash: personHash(user.id),
        },
        "Tokens refreshed",
      );
      routineRequest(response);

      response.json({
        success: true,
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
      });
    } catch (error) {
      logTokenRefusal(error);
      response.status(401).json({
        success: false,
        message: "Invalid refresh token",
      });
    }
  }

  /**
   * Public signup. Answers account-neutrally (spec §6.3): 201 whether or not
   * the address already has an account - an existing account is never
   * duplicated and, if still unverified, gets its verification mail again;
   * a verified one gets a hint that links `forgotPasswordUrl`.
   * The answer does not wait for the account or its mail
   * (ECCdigital/tickets#259); a failing mail is only logged. The per-IP
   * signup limit answers 429 with `Retry-After`.
   */
  static async signup(request, response) {
    try {
      const {
        id: userID,
        password,
        firstName,
        lastName,
        company,
        vatId,
        nextUrl,
        verifyUrl,
        forgotPasswordUrl,
        legalAcceptance,
        invitationToken,
        invitationTenantId,
      } = request.body;

      if (typeof userID !== "string" || !userID.trim() || !password) {
        logRefused(SIGNUP, "missing_credentials", userID);
        return response.status(400).send("Email and password are required");
      }

      const user = new User({
        id: userID.trim(),
        secret: undefined,
        firstName: firstName,
        lastName: lastName,
        company: company,
        vatId: vatId,
        legalAcceptance: legalAcceptance,
      });
      user.setPassword(password);

      const invitation =
        invitationToken && invitationTenantId
          ? { token: invitationToken, tenantId: invitationTenantId }
          : null;

      await RegistrationService.signup({
        user,
        nextUrl,
        verifyUrl,
        forgotPasswordUrl,
        invitation,
        ip: request.ip,
      });

      return response.status(201).json(VERIFICATION_MAIL_ANSWER);
    } catch (error) {
      if (refusedWithCode(error)) {
        logRefused(SIGNUP, error.code, request.body.id);
      }
      failRequestWith(response, error);
      if (error instanceof TooManyRequestsError) {
        return ApiResponse.fail(response, error);
      }
      if (answeredAddressBlacklisted(response, error)) return;
      if (error.status) {
        return response.status(error.status).send(error.message);
      }
      return response.status(500).send("Internal server error");
    }
  }

  /**
   * Sends the verification mail of an unverified account again. Always 202
   * for a well-formed request, whether the address is known or not, without
   * waiting for the mail (ECCdigital/tickets#259); only the per-IP limit
   * answers 429 with `Retry-After`.
   */
  static async resendVerification(request, response) {
    const { id, verifyUrl, nextUrl } = request.body;

    if (!id) {
      logRefused(VERIFY_REQUEST, "missing_address");
      return response.status(400).send("Email is required");
    }

    try {
      await RegistrationService.requestVerificationMail({
        id,
        verifyUrl,
        nextUrl,
        ip: request.ip,
      });
      return response.status(202).json(VERIFICATION_MAIL_ANSWER);
    } catch (error) {
      if (refusedWithCode(error)) logRefused(VERIFY_REQUEST, error.code, id);
      if (error instanceof TooManyRequestsError) {
        return ApiResponse.fail(response, error);
      }
      failRequestWith(response, error);
      return response.status(500).send("Internal server error");
    }
  }

  static async ssoSignup(request, response) {
    try {
      const {
        body: { token, legalAcceptance },
      } = request;
      await SsoService.handleSignup(token, legalAcceptance);
      response.sendStatus(201);
    } catch (error) {
      if (answeredAddressBlacklisted(response, error)) return;
      if (error instanceof BadRequestError) {
        return ApiResponse.fail(response, error);
      }
      failRequestWith(response, error);
      if (error instanceof EmailNotVerifiedError) {
        return response.status(error.statusCode).json({
          success: false,
          message: error.message,
          code: error.code,
        });
      }
      response.status(statusOf(error)).send(error.message);
    }
  }

  static async signout(request, response) {
    try {
      const authHeader = request.headers.authorization;
      const token = JwtHelper.extractToken(authHeader);

      if (token) {
        await JwtHelper.revokeToken(token, "logout");

        const { refreshToken } = request.body;
        if (refreshToken) {
          await JwtHelper.revokeToken(refreshToken, "logout");
        }

        logger.debug(
          {
            logEvent: "auth.signout",
            result: "ok",
            userHash: personHash(request.user?.id),
          },
          "Signed out",
        );
      }
      routineRequest(response);

      response.status(200).json({
        success: true,
        message: "Logged out successfully",
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).json({
        success: false,
        message: "Logout failed",
      });
    }
  }

  static async me(request, response) {
    try {
      const user = request.user;
      if (!user) {
        response.status(401);
        return;
      }

      const permissions = await UserManager.getUserPermissions(user.id);
      const requestedUser = await UserManager.getUser(user.id, false);

      response.status(200).send({ user: requestedUser, permissions });
    } catch (error) {
      failRequestWith(response, error);
      response.sendStatus(500);
    }
  }

  static async releaseHook(request, response) {
    const hookID = request.params.hookId;

    try {
      const additionalUrl = await UserService.releaseHook(hookID);

      // No line: the hook id is a secret, and a release says nothing.
      response.redirect(`${process.env.FRONTEND_URL}${additionalUrl}`);
    } catch (err) {
      // A link not found or used before is no failure of the API.
      if (!(err?.status < 500)) {
        logger.error({ err }, "Hook could not be released");
      }
      response.redirect(`${process.env.FRONTEND_URL}/login`);
    }
  }

  /**
   * Mails a reset link to a local account. Answers every address alike and
   * before the mail goes out (ECCdigital/tickets#259); a failure is only
   * logged. Only the per-IP limit answers 429 with `Retry-After`.
   */
  static async forgotPassword(request, response) {
    const { id, resetUrl } = request.body;

    if (!id) {
      logRefused(RESET_REQUEST, "missing_address");
      return response.status(400).send("Email is required");
    }

    try {
      await RegistrationService.requestForgotPassword({
        id,
        resetUrl,
        ip: request.ip,
      });
      return response
        .status(200)
        .send("If the email exists, a reset link has been sent");
    } catch (error) {
      if (refusedWithCode(error)) logRefused(RESET_REQUEST, error.code, id);
      if (error instanceof TooManyRequestsError) {
        return ApiResponse.fail(response, error);
      }
      failRequestWith(response, error);
      return response.status(500).send("Internal server error");
    }
  }

  static async resetPasswordWithToken(request, response) {
    const { token, password, id } = request.body;

    if (!token || !password || !id) {
      logRefused(RESET_CONFIRM, "missing_token", id);
      return response.status(400).send("Token, password, and ID are required");
    }

    try {
      await UserService.resetPasswordWithToken(token, password, id);
      logger.info(
        { ...RESET_CONFIRM, result: "ok", userHash: personHash(id) },
        "Password reset",
      );
      return response.status(200).send("Password reset successfully");
    } catch (error) {
      logRefusedOrFail(response, RESET_CONFIRM, error, id);
      failRequestWith(response, error);
      return response
        .status(error.status || 500)
        .send(error.message || "Password reset failed");
    }
  }

  /**
   * The password change of the signed-in account: only its own password,
   * and only with the current one. The account named in the body is no
   * longer read. The new password stands behind a hook the user confirms
   * from the mail, as before.
   *
   * @param {import("express").Request} request - `body`: `{ currentPassword, password }`; `user`: the signed-in account
   * @param {import("express").Response} response - `200`; `400` without both passwords; `403` for a wrong current password or an account without one (SSO)
   * @returns {Promise<void>}
   */
  static async resetPassword(request, response) {
    const { currentPassword, password } = request.body;

    if (
      typeof currentPassword !== "string" ||
      typeof password !== "string" ||
      !currentPassword ||
      !password
    ) {
      logRefused(PASSWORD_CHANGE, "missing_password", request.user?.id);
      return response
        .status(400)
        .send("Current password and password are required");
    }

    try {
      const user = await UserManager.getUser(request.user.id, true);
      if (
        !user ||
        user.authType !== "local" ||
        !user.verifyPassword(currentPassword)
      ) {
        logRefused(
          PASSWORD_CHANGE,
          !user
            ? "unknown_user"
            : user.authType !== "local"
              ? "sso_account"
              : "wrong_password",
          request.user.id,
        );
        return response.status(403).send("Current password is wrong");
      }

      await UserService.resetPassword(user, password);
      logger.info(
        {
          ...PASSWORD_CHANGE,
          result: "ok",
          userHash: personHash(user.id),
        },
        "Password change asked for",
      );
      return response.sendStatus(200);
    } catch (err) {
      failRequestWith(response, err);
      return response.status(500).send("could not reset password");
    }
  }

  /**
   * Once told whether an address was free; now answers every well-formed
   * address alike (spec §6.3), so the check reveals no account. Kept for the
   * clients that still call it.
   */
  static async checkEmail(request, response) {
    if (process.env.DISABLE_EMAIL_CHECK === "true") {
      return response.status(200).send("Email check is disabled");
    }

    const { email } = request.body;

    if (!email) {
      return response.status(400).send("Email is required");
    }

    return response.status(200).send("Email accepted");
  }

  static async verifyEmail(request, response) {
    const { token, id } = request.body;

    if (!token || !id) {
      logRefused(VERIFY_CONFIRM, "missing_token", id);
      return response.status(400).send("Token and ID are required");
    }

    try {
      const { success, nextUrl } = await UserService.verifyEmail(token, id);
      if (!success) {
        throw new Error("Email verification failed");
      }
      logger.info(
        { ...VERIFY_CONFIRM, result: "ok", userHash: personHash(id) },
        "Email verified",
      );
      return response.status(200).json({
        success: true,
        message: "Email verified successfully",
        nextUrl: nextUrl ?? null,
      });
    } catch (error) {
      logRefusedOrFail(response, VERIFY_CONFIRM, error, id);
      failRequestWith(response, error);
      return response
        .status(error.status || 500)
        .send(error.message || "Email verification failed");
    }
  }

  static async getCardAuthMethods(request, response) {
    try {
      const methods = await CardAuthService.getAvailableCardAuthMethods();
      response.status(200).json({ methods });
    } catch (error) {
      failRequestWith(response, error);
      response.sendStatus(500);
    }
  }

  /**
   * Sign-in with a card. Wrong credentials count per card and per IP; past a
   * limit it answers 429 with `Retry-After` and does not call the card app
   * (ECCdigital/tickets#1510).
   */
  static async cardSignin(request, response) {
    try {
      const { appId, publicId, secret } = request.body;

      if (!appId || !publicId || !secret) {
        return response.status(400).json({
          message: "appId, publicId, and secret are required",
        });
      }
      if (!namesCardAsText(request.body)) {
        return response.status(400).json({
          message: "appId and publicId must be strings",
        });
      }

      const result = await countSigninAttempt(
        { method: "card", ...cardLimits(request) },
        checkCard(() =>
          CardAuthService.verifyCardAndResolveUser(appId, publicId, secret),
        ),
      );

      if (result.status === "registration_required") {
        return response.status(200).json({
          requiresRegistration: true,
          prefill: result.prefill,
          cardInfo: result.cardInfo,
        });
      }

      const { user, permissions } = result;
      const context = {
        ip: request.ip || request.connection?.remoteAddress,
        userAgent: request.headers["user-agent"],
      };

      const accessToken = await JwtHelper.generateToken(user, context);
      const refreshToken = await JwtHelper.generateRefreshToken(user, context);

      logSignin({ method: "card", result: SIGNIN_RESULT.OK, address: user.id });

      return response.status(200).json({
        requiresRegistration: false,
        user,
        permissions,
        accessToken,
        refreshToken,
        authType: "card",
        cardAppId: appId,
      });
    } catch (error) {
      if (error instanceof TooManyRequestsError) {
        return ApiResponse.fail(response, error);
      }
      logSigninFailure("card", error, cardRefusal, response);
      failRequestWith(response, error);
      response.status(error.status || 500).json({
        message: error.message || "Card authentication failed",
        reason: error.reason || undefined,
      });
    }
  }

  /**
   * Registration with a card. Wrong credentials count against the limits of
   * the sign-in with a card, past one it answers 429 as that does.
   */
  static async cardSignup(request, response) {
    try {
      const {
        appId,
        publicId,
        secret,
        email,
        firstName,
        lastName,
        company,
        vatId,
        nextUrl,
        verifyUrl,
        linkUrl,
        legalAcceptance,
      } = request.body;

      if (!appId || !publicId || !secret || !email) {
        return response.status(400).json({
          message: "appId, publicId, secret, and email are required",
        });
      }
      if (!namesCardAsText(request.body)) {
        return response.status(400).json({
          message: "appId and publicId must be strings",
        });
      }

      const result = await countCredentialsAttempt(
        cardLimits(request),
        checkCard(() =>
          CardAuthService.registerWithCard({
            appId,
            publicId,
            secret,
            email,
            firstName,
            lastName,
            company,
            vatId,
            nextUrl,
            verifyUrl,
            linkUrl,
            legalAcceptance,
          }),
        ),
      );

      if (result.status === "link_requested") {
        return response.status(202).json({
          success: true,
          status: "link_requested",
          message: result.message,
        });
      }

      return response.status(201).json({
        success: true,
        status: "registered",
        userId: result.userId,
        message:
          "Account created. Please verify your email to complete signup.",
      });
    } catch (error) {
      if (error instanceof TooManyRequestsError) {
        return ApiResponse.fail(response, error);
      }
      if (answeredAddressBlacklisted(response, error)) return;
      failRequestWith(response, error);
      response.status(error.status || 500).json({
        message: error.message || "Card registration failed",
        reason: error.reason || undefined,
      });
    }
  }

  static async confirmCardLink(request, response) {
    try {
      const { token, id } = request.query;
      if (!token) {
        return response.status(400).json({ message: "Token required" });
      }

      await CardAuthService.confirmCardLink(token, id);

      return response.redirect(
        `${process.env.FRONTEND_URL}/auth/card/link-success`,
      );
    } catch (error) {
      logger.error({ err: error }, "Card link confirmation failed");
      return response.redirect(
        `${process.env.FRONTEND_URL}/auth/card/link-failed?reason=${encodeURIComponent(
          error.reason || error.message || "unknown",
        )}`,
      );
    }
  }

  static async confirmCardLinkWithToken(request, response) {
    try {
      const { token, id } = request.body;

      if (!token) {
        return response.status(400).json({ message: "Token required" });
      }
      await CardAuthService.confirmCardLink(token, id);

      return response.status(200).json({ success: true });
    } catch (error) {
      failRequestWith(response, error);
      return response.status(error.status || 500).json({
        message: "Card link confirmation failed",
        reason: error.reason || error.message || "unknown",
      });
    }
  }
}

module.exports = AuthenticationController;

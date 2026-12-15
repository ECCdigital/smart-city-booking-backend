const passport = require("passport");
const { failRequestWith } = require("../../middleware/logger");
const passwordHash = require("password-hash");
const UserManager = require("../../commons/data-managers/user-manager");
const limits = require("../../commons/services/rate-limit/limits");
const { TooManyRequestsError } = require("../../errors/BaseError");
const LocalStrategy = require("passport-local").Strategy;
const { countSigninAttempt } = require("./signin-attempt");
const { SIGNIN_RESULT, logSignin } = require("./signin-log");

/**
 * The one refusal of an unknown account, a wrong password and an account
 * that signs in elsewhere (SSO), so the sign-in tells nobody whether an
 * address has an account (ECCdigital/tickets#259).
 */
const INVALID_CREDENTIALS = {
  message: "Invalid email or password",
  status: 401,
};

/**
 * Checked against when there is no local password to check, so the refusal
 * of an unknown or an SSO account costs the time of a wrong password.
 */
const NO_PASSWORD = passwordHash.generate("no account has this password");

/** Whether the password signs in the account; false for every other one. */
function passwordMatches(user, password) {
  if (user === null || user.authType !== "local") {
    passwordHash.verify(password, NO_PASSWORD);
    return false;
  }
  return user.verifyPassword(password);
}

/**
 * Why a password did not sign in, for the log alone: the client gets one
 * answer for all of these (`INVALID_CREDENTIALS`).
 */
function credentialsRefusal(user) {
  if (user === null) return "unknown_user";
  if (user.authType === "card") return "card_account";
  if (user.authType !== "local") return "sso_account";
  return "wrong_password";
}

/** Writes `auth.signin` refused with `reason`, for the account or the address entered. */
function refuseSignin(reason, user, id) {
  logSignin({
    method: "password",
    result: SIGNIN_RESULT.REJECTED,
    reason,
    address: user?.id ?? id,
  });
}

/**
 * Checks the password of an account. Only a password that does not match
 * counts against the limits of the sign-in.
 *
 * @param {string} id The address entered
 * @param {string} password
 * @param {() => void} keepCounted Keeps the attempt counted
 *   (`countSigninAttempt`)
 * @returns {Promise<{ user?: Object, refusal?: { message: string, status: number } }>}
 *   The account signed in, or the answer that refuses it
 */
async function checkPassword(id, password, keepCounted) {
  const user = await UserManager.getUser(id, true);
  if (!passwordMatches(user, password)) {
    keepCounted();
    refuseSignin(credentialsRefusal(user), user, id);
    return { refusal: INVALID_CREDENTIALS };
  }

  // Only who knows the password learns the state of the account.
  if (!user.isVerified) {
    refuseSignin("not_verified", user);
    return { refusal: { message: "User is not verified", status: 403 } };
  }
  if (user.isSuspended) {
    refuseSignin("suspended", user);
    return { refusal: { message: "User is suspended", status: 403 } };
  }
  return { user };
}

passport.use(
  "local-signin",
  new LocalStrategy(
    {
      usernameField: "id",
      passwordField: "password",
      passReqToCallback: true,
      session: false,
    },
    async (request, id, password, done) => {
      if (typeof id !== "string") {
        return done({ message: "Invalid user ID format", status: 400 }, false);
      }

      try {
        const { user, refusal } = await countSigninAttempt(
          {
            method: "password",
            address: id,
            perAccount: limits.signinPerAccount(id),
            perIp: limits.signinPerIp(request.ip),
          },
          (keepCounted) => checkPassword(id, password, keepCounted),
        );
        if (refusal) return done(refusal, false);

        done(null, user);
      } catch (error) {
        if (error instanceof TooManyRequestsError) return done(error, false);
        failRequestWith(request.res, error);
        done({ message: "Authentication failed", status: 500 }, false);
      }
    },
  ),
);

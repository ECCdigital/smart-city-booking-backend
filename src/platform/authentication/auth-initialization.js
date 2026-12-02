const passport = require("passport");
const { failRequestWith } = require("../../middleware/logger");
const passwordHash = require("password-hash");
const UserManager = require("../../commons/data-managers/user-manager");
const LocalStrategy = require("passport-local").Strategy;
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
        const user = await UserManager.getUser(id, true);
        if (!passwordMatches(user, password)) {
          refuseSignin(credentialsRefusal(user), user, id);
          return done(INVALID_CREDENTIALS, false);
        }

        // Only who knows the password learns the state of the account.
        if (!user.isVerified) {
          refuseSignin("not_verified", user);
          return done({ message: "User is not verified", status: 403 }, false);
        }
        if (user.isSuspended) {
          refuseSignin("suspended", user);
          return done({ message: "User is suspended", status: 403 }, false);
        }

        done(null, user);
      } catch (error) {
        // The request line names it, once.
        failRequestWith(request.res, error);
        done({ message: "Authentication failed", status: 500 }, false);
      }
    },
  ),
);

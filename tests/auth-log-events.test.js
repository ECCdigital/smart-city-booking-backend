/**
 * The log lines of sign-in and auth (ECCdigital/tickets#1452): `auth.signin`
 * for every sign-in with its `method`, `result`, `user_hash` and, refused,
 * the reason told apart, while the client gets the one answer it got before
 * (#259); `auth.token` on warn only for an invalid or revoked token, never
 * for an expired one; a refresh and the sign-out on debug at most;
 * `rate_limit.check` on warn with the name of the limit passed. No line
 * carries an IP, a hook id, a token or a password, on any level.
 *
 * Runs the real authentication router behind the request context and the
 * request logger, as `server.js` wires them, and catches every line written.
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const request = require("supertest");
const sinon = require("sinon");
const jwt = require("jsonwebtoken");

process.env.CRYPTO_SECRET =
  process.env.CRYPTO_SECRET || "0123456789abcdef0123456789abcdef";
process.env.JWT_SECRET = process.env.JWT_SECRET || "account-oracle-secret";
process.env.JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET || "account-oracle-refresh-secret";

const {
  setLogLevel,
  requestContext,
  requestLogger,
} = require("../src/middleware/logger");
const { errorHandler } = require("../src/middleware/error-handler");
const authenticationRouter = require("../src/platform/authentication/authentication-router");
const UserManager = require("../src/commons/data-managers/user-manager");
const SsoService = require("../src/commons/services/sso/sso-service");
const CardAuthService = require("../src/commons/services/card-auth/card-auth-service");
const { User } = require("../src/commons/entities/user/user");
const { USER_HOOK_TYPES } = require("../src/commons/entities/user/userHook");
const { personHash } = require("../src/middleware/log-hash");
const {
  EmailNotVerifiedError,
  NoLocalAccountError,
} = require("../src/errors/SsoAccountError");
const {
  TokenSessionModel,
} = require("../src/commons/schemas/tokenSessionSchema");
const { whenIdle } = require("../src/commons/services/user/after-answer");
const { captureLogLines } = require("./helpers/log-lines");
const {
  installInMemoryRateLimitEvents,
} = require("./helpers/in-memory-rate-limit-events");
const {
  account: storedAccount,
  installUserCollection,
} = require("./helpers/auth-user-collection");

const OWNER = "owner@example.test";
const UNVERIFIED = "pending@example.test";
const SUSPENDED = "gesperrt@example.test";
const SSO = "sso@example.test";
const UNKNOWN = "nobody@example.test";
const PASSWORD = "richtig-1234";
const WRONG = "falsch-1234";
const CLIENT_IP = "203.0.113.7";

/**
 * The app on a server of its own on the IPv4 loopback, without keep-alive:
 * supertest's server per request lets a pooled socket of another test reach
 * the wrong app on a loaded machine.
 */
function createApp() {
  const app = express();
  app.set("trust proxy", true);
  app.use((req, res, next) => res.set("Connection", "close") && next());
  app.use(requestContext);
  app.use(requestLogger);
  app.use(express.json());
  app.use("/auth", authenticationRouter);
  app.use(errorHandler);
  return app;
}

describe("auth: log lines of sign-in, tokens and rate limits (ECCdigital/tickets#1452)", function () {
  /** The server of the app. */
  let app;
  let log;
  let hashSecretBefore;
  /** The jti of each refresh token revoked, as the token sessions hold them. */
  let revoked;

  before(async function () {
    app = http.createServer(createApp());
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    hashSecretBefore = process.env.LOG_HASH_SECRET;
    process.env.LOG_HASH_SECRET = "auth-log-test-key";
  });

  after(async function () {
    await new Promise((resolve) => app.close(resolve));
    if (hashSecretBefore === undefined) delete process.env.LOG_HASH_SECRET;
    else process.env.LOG_HASH_SECRET = hashSecretBefore;
  });

  beforeEach(function () {
    // Both sign-ins count their attempts.
    installInMemoryRateLimitEvents();
    installUserCollection([
      storedAccount(OWNER, PASSWORD),
      storedAccount(UNVERIFIED, PASSWORD, { isVerified: false }),
      storedAccount(SUSPENDED, PASSWORD, { isSuspended: true }),
      storedAccount(SSO, PASSWORD, {
        authType: "keycloak",
        keycloakId: "kc-1",
      }),
    ]);
    sinon.stub(UserManager, "getUserPermissions").resolves({ tenants: [] });
    // The rights of the holder of a session, for `/auth/me` and `/signout`.
    sinon.stub(UserManager, "getMembershipPicture").resolves({
      instanceOwner: false,
      mayCreateTenant: false,
      memberships: [],
    });
    // The token sessions, below `TokenSessionService` at the model.
    revoked = new Set();
    sinon.stub(TokenSessionModel.prototype, "save").resolves();
    sinon.stub(TokenSessionModel, "findOne").callsFake(({ jti }) => ({
      lean: async () => (revoked.has(jti) ? { jti, status: "revoked" } : null),
    }));
    sinon.stub(TokenSessionModel, "updateOne").callsFake(async ({ jti }) => {
      revoked.add(jti);
      return { modifiedCount: 1 };
    });
    log = captureLogLines();
  });

  afterEach(function () {
    sinon.restore();
    log.stop();
  });

  const signin = (id, password) =>
    request(app)
      .post("/auth/signin")
      .set("X-Forwarded-For", CLIENT_IP)
      .send({ id, password });

  const linesOf = (logEvent) =>
    log.lines.filter((line) => line.log_event === logEvent);

  describe("auth.signin with a password", function () {
    it("names an unknown address unknown_user, by the hash of the address entered, and answers as for a wrong password", async function () {
      const unknown = await signin(" Nobody@Example.test ", PASSWORD);
      const wrong = await signin(OWNER, WRONG);

      assert.strictEqual(unknown.status, wrong.status);
      assert.deepStrictEqual(unknown.body, wrong.body);
      const [line] = linesOf("auth.signin");
      assert.strictEqual(line.level, 30);
      assert.strictEqual(line.method, "password");
      assert.strictEqual(line.result, "rejected");
      assert.strictEqual(line.reason, "unknown_user");
      assert.strictEqual(line.user_hash, personHash(UNKNOWN));
    });

    const refusals = [
      ["a wrong password", OWNER, WRONG, "wrong_password"],
      ["an SSO account with a password", SSO, PASSWORD, "sso_account"],
      ["an unverified account", UNVERIFIED, PASSWORD, "not_verified"],
      ["a suspended account", SUSPENDED, PASSWORD, "suspended"],
    ];
    for (const [name, address, password, reason] of refusals) {
      it(`names ${name} ${reason}, by the hash of the account`, async function () {
        await signin(address, password);

        const lines = linesOf("auth.signin");
        assert.strictEqual(lines.length, 1);
        assert.strictEqual(lines[0].level, 30);
        assert.strictEqual(lines[0].method, "password");
        assert.strictEqual(lines[0].result, "rejected");
        assert.strictEqual(lines[0].reason, reason);
        assert.strictEqual(lines[0].user_hash, personHash(address));
      });
    }

    it("answers each refusal as before", async function () {
      const unknown = await signin(UNKNOWN, PASSWORD);
      for (const [address, password] of [
        [OWNER, WRONG],
        [SSO, PASSWORD],
        [UNVERIFIED, WRONG],
        [SUSPENDED, WRONG],
      ]) {
        const res = await signin(address, password);
        assert.strictEqual(res.status, 401, address);
        assert.deepStrictEqual(res.body, unknown.body, address);
      }
      assert.deepStrictEqual(unknown.body, {
        message: "Invalid email or password",
      });
      const unverified = await signin(UNVERIFIED, PASSWORD);
      const suspended = await signin(SUSPENDED, PASSWORD);
      assert.strictEqual(unverified.status, 403);
      assert.deepStrictEqual(unverified.body, {
        message: "User is not verified",
      });
      assert.strictEqual(suspended.status, 403);
      assert.deepStrictEqual(suspended.body, { message: "User is suspended" });
    });

    it("writes ok with the hash of the account for a sign-in that succeeds", async function () {
      const res = await signin(" Owner@Example.TEST ", PASSWORD);

      assert.strictEqual(res.status, 200);
      const lines = linesOf("auth.signin");
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(lines[0].level, 30);
      assert.strictEqual(lines[0].method, "password");
      assert.strictEqual(lines[0].result, "ok");
      assert.strictEqual(lines[0].reason, undefined);
      assert.strictEqual(lines[0].user_hash, personHash(OWNER));
    });

    it("writes a store that fails in one error line, the request line, and no auth.signin", async function () {
      sinon.stub(UserManager, "getUser").rejects(new Error("store down"));

      const res = await signin(OWNER, PASSWORD);

      assert.strictEqual(res.status, 500);
      assert.deepStrictEqual(res.body, { message: "Authentication failed" });
      assert.deepStrictEqual(linesOf("auth.signin"), []);
      const errors = log.lines.filter((line) => line.level >= 50);
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(errors[0].log_event, "http.request");
      assert.strictEqual(errors[0].err_message, "store down");
    });
  });

  describe("auth.signin with SSO and a card", function () {
    const ssoSignin = () =>
      request(app).post("/auth/sso/signin").send({ token: "keycloak-token" });
    const cardSignin = () =>
      request(app).post("/auth/card/signin").send({
        appId: "city-card",
        publicId: "card-1",
        secret: "card-secret",
      });

    it("writes ok with method sso and the hash of the account", async function () {
      sinon
        .stub(SsoService, "handleLogin")
        .resolves({ id: SSO, permissions: {} });

      const res = await ssoSignin();

      assert.strictEqual(res.status, 200);
      const lines = linesOf("auth.signin");
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(lines[0].method, "sso");
      assert.strictEqual(lines[0].result, "ok");
      assert.strictEqual(lines[0].user_hash, personHash(SSO));
    });

    const ssoRefusals = [
      [
        "an account the API does not know",
        new NoLocalAccountError("neu@example.test"),
        "unknown_user",
        {
          status: 404,
          message: "User not found. Registration required.",
          code: "NO_LOCAL_ACCOUNT",
        },
      ],
      [
        "an account whose e-mail the token does not confirm",
        new EmailNotVerifiedError(),
        "not_verified",
        {
          status: 403,
          message: "Email address not verified by the identity provider",
          code: "EMAIL_NOT_VERIFIED",
        },
      ],
      [
        "a suspended account",
        { message: "User account is suspended", status: 403 },
        "suspended",
        { status: 403, message: "User account is suspended" },
      ],
      [
        "a session Keycloak no longer holds",
        { message: "User not active", status: 403 },
        "invalid_token",
        { status: 403, message: "User not active" },
      ],
    ];
    for (const [name, error, reason, answer] of ssoRefusals) {
      it(`writes rejected with ${reason} on info for ${name}, answered as before`, async function () {
        sinon.stub(SsoService, "handleLogin").rejects(error);

        const res = await ssoSignin();

        assert.strictEqual(res.status, answer.status);
        assert.deepStrictEqual(res.body, {
          success: false,
          message: answer.message,
          ...(answer.code ? { code: answer.code } : {}),
        });
        const lines = linesOf("auth.signin");
        assert.strictEqual(lines.length, 1);
        assert.strictEqual(lines[0].level, 30);
        assert.strictEqual(lines[0].method, "sso");
        assert.strictEqual(lines[0].result, "rejected");
        assert.strictEqual(lines[0].reason, reason);
        assert.ok(!log.lines.some((line) => line.level >= 50));
      });
    }

    it("writes ok with method card and the hash of the account", async function () {
      sinon.stub(CardAuthService, "verifyCardAndResolveUser").resolves({
        status: "authenticated",
        user: { id: OWNER },
        permissions: {},
      });

      const res = await cardSignin();

      assert.strictEqual(res.status, 200);
      const lines = linesOf("auth.signin");
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(lines[0].method, "card");
      assert.strictEqual(lines[0].result, "ok");
      assert.strictEqual(lines[0].user_hash, personHash(OWNER));
      assert.ok(!JSON.stringify(log.lines).includes("card-secret"));
    });

    const cardRefusals = [
      [
        "a card the provider refuses",
        {
          message: "Invalid card credentials",
          status: 401,
          reason: "secret_mismatch",
        },
        "card_secret_mismatch",
      ],
      [
        "an unverified account",
        {
          message: "Please verify your email before logging in",
          status: 403,
          reason: "email_not_verified",
        },
        "not_verified",
      ],
      [
        "a suspended account",
        { message: "User account is suspended", status: 403 },
        "suspended",
      ],
    ];
    for (const [name, error, reason] of cardRefusals) {
      it(`writes rejected with ${reason} on info for ${name}, answered as before`, async function () {
        sinon.stub(CardAuthService, "verifyCardAndResolveUser").rejects(error);

        const res = await cardSignin();

        assert.strictEqual(res.status, error.status);
        assert.deepStrictEqual(
          res.body,
          error.reason
            ? { message: error.message, reason: error.reason }
            : { message: error.message },
        );
        const lines = linesOf("auth.signin");
        assert.strictEqual(lines.length, 1);
        assert.strictEqual(lines[0].level, 30);
        assert.strictEqual(lines[0].method, "card");
        assert.strictEqual(lines[0].result, "rejected");
        assert.strictEqual(lines[0].reason, reason);
        assert.ok(!log.lines.some((line) => line.level >= 50));
      });
    }
  });

  describe("auth.token", function () {
    /** An access token of the API as `JwtHelper` signs it, `claims` on top. */
    const accessToken = (claims = {}, secret = process.env.JWT_SECRET) =>
      jwt.sign({ sub: OWNER, type: "access", v: 2, ...claims }, secret, {
        issuer: "smart-city-booking",
        audience: "smart-city-api",
      });
    const me = (token) =>
      request(app).get("/auth/me").set("Authorization", `Bearer ${token}`);

    it("writes nothing but the request line, 401 on info, for an expired token", async function () {
      const expired = accessToken({ exp: Math.floor(Date.now() / 1000) - 60 });

      const res = await me(expired);

      assert.strictEqual(res.status, 401);
      assert.deepStrictEqual(res.body, {
        success: false,
        message: "Token has expired",
      });
      assert.deepStrictEqual(
        log.lines.map((line) => [line.log_event, line.level, line.http_status]),
        [["http.request", 30, 401]],
      );
    });

    it("writes rejected with invalid_signature on warn for a forged signature", async function () {
      const res = await me(accessToken({}, "another-key"));

      assert.strictEqual(res.status, 401);
      assert.deepStrictEqual(res.body, {
        success: false,
        message: "Invalid token",
      });
      const lines = linesOf("auth.token");
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(lines[0].level, 40);
      assert.strictEqual(lines[0].result, "rejected");
      assert.strictEqual(lines[0].reason, "invalid_signature");
      assert.ok(!log.lines.some((line) => line.level >= 50));
    });

    it("writes a store that fails while a valid token is checked as failed on error, answered as before", async function () {
      sinon.stub(UserManager, "getUser").rejects(new Error("store down"));

      const res = await me(accessToken());

      assert.strictEqual(res.status, 401);
      assert.deepStrictEqual(res.body, {
        success: false,
        message: "Invalid or expired token",
      });
      const lines = linesOf("auth.token");
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(lines[0].level, 50);
      assert.strictEqual(lines[0].result, "failed");
      assert.strictEqual(lines[0].err_message, "store down");
    });

    it("writes rejected with invalid_token on warn for a header that holds no token", async function () {
      const res = await me("garbage");

      assert.strictEqual(res.status, 401);
      assert.deepStrictEqual(res.body, {
        success: false,
        message: "Invalid token",
      });
      const lines = linesOf("auth.token");
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(lines[0].level, 40);
      assert.strictEqual(lines[0].reason, "invalid_token");
    });
  });
  describe("refresh and sign-out", function () {
    /** Signs the owner in and forgets the lines of it. */
    async function signedIn() {
      const res = await signin(OWNER, PASSWORD);
      assert.strictEqual(res.status, 200);
      log.lines.length = 0;
      return res.body;
    }
    const refresh = (refreshToken) =>
      request(app).post("/auth/refresh").send({ refreshToken });

    it("writes no line on info for a refresh", async function () {
      const { refreshToken } = await signedIn();

      const res = await refresh(refreshToken);

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(
        log.lines.filter((line) => line.level >= 30),
        [],
      );
    });

    it("writes no line on info for a sign-out", async function () {
      const { accessToken, refreshToken } = await signedIn();

      const res = await request(app)
        .post("/auth/signout")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ refreshToken });

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(
        log.lines.filter((line) => line.level >= 30),
        [],
      );
    });

    it("writes auth.token rejected with revoked on warn for a refresh token used twice", async function () {
      const { refreshToken } = await signedIn();
      await refresh(refreshToken);

      const again = await refresh(refreshToken);

      assert.strictEqual(again.status, 401);
      assert.deepStrictEqual(again.body, {
        success: false,
        message: "Invalid refresh token",
      });
      const lines = linesOf("auth.token");
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(lines[0].level, 40);
      assert.strictEqual(lines[0].result, "rejected");
      assert.strictEqual(lines[0].reason, "revoked");
    });

    it("writes nothing but the request line for an expired refresh token", async function () {
      const expired = jwt.sign(
        { sub: OWNER, type: "refresh", v: 2, jti: "jti-old" },
        process.env.JWT_REFRESH_SECRET,
        {
          issuer: "smart-city-booking",
          audience: "smart-city-api",
          expiresIn: -60,
        },
      );

      const res = await refresh(expired);

      assert.strictEqual(res.status, 401);
      assert.deepStrictEqual(
        log.lines.map((line) => [line.log_event, line.level, line.http_status]),
        [["http.request", 30, 401]],
      );
    });
  });
  describe("releasing a hook", function () {
    let hook;
    let restoreLevel;

    beforeEach(function () {
      restoreLevel = setLogLevel("debug");
      const user = new User({ id: UNVERIFIED, isVerified: false, hooks: [] });
      hook = user.addHook(USER_HOOK_TYPES.VERIFY, {});
      sinon.stub(UserManager, "getUserByHookID").resolves(user);
      sinon.stub(UserManager, "updateUser").resolves();
    });

    afterEach(function () {
      restoreLevel();
    });

    const release = () => request(app).get(`/auth/verify/${hook.id}`);

    it("writes no line, not even on debug", async function () {
      const res = await release();

      assert.strictEqual(res.status, 302);
      assert.deepStrictEqual(log.lines, []);
    });

    it("writes no line for a link used before, and never the hook id", async function () {
      await release();

      const again = await release();

      assert.strictEqual(again.status, 302);
      assert.match(again.headers.location, /\/login$/);
      assert.deepStrictEqual(log.lines, []);
    });
  });
  describe("rate_limit.check", function () {
    let limitBefore;

    beforeEach(function () {
      limitBefore = process.env.RATE_LIMIT_FORGOT_PASSWORD_PER_IP;
      process.env.RATE_LIMIT_FORGOT_PASSWORD_PER_IP = "1";
    });

    afterEach(async function () {
      await whenIdle();
      if (limitBefore === undefined) {
        delete process.env.RATE_LIMIT_FORGOT_PASSWORD_PER_IP;
      } else {
        process.env.RATE_LIMIT_FORGOT_PASSWORD_PER_IP = limitBefore;
      }
    });

    const forgot = (id) =>
      request(app)
        .post("/auth/forgot-password")
        .set("X-Forwarded-For", CLIENT_IP)
        .send({ id, resetUrl: "https://store.example.test/reset" });

    it("writes nothing while the limit holds", async function () {
      const res = await forgot(UNKNOWN);

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(linesOf("rate_limit.check"), []);
    });

    it("writes rejected with the name of the limit on warn, without the IP, past the limit", async function () {
      await forgot(UNKNOWN);

      const res = await forgot("someone@example.test");

      assert.strictEqual(res.status, 429);
      const lines = linesOf("rate_limit.check");
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(lines[0].level, 40);
      assert.strictEqual(lines[0].result, "rejected");
      assert.strictEqual(lines[0].reason, "forgot_password_per_ip");
      assert.ok(!JSON.stringify(log.lines).includes(CLIENT_IP));
    });
  });
  describe("on debug", function () {
    let restoreLevel;

    beforeEach(function () {
      restoreLevel = setLogLevel("debug");
    });

    afterEach(function () {
      restoreLevel();
    });

    it("writes no IP, token or password in any line of sign-in, refresh, a refused token and sign-out", async function () {
      await signin(OWNER, WRONG);
      const { body } = await signin(OWNER, PASSWORD);
      const refreshed = await request(app)
        .post("/auth/refresh")
        .set("X-Forwarded-For", CLIENT_IP)
        .send({ refreshToken: body.refreshToken });
      await request(app)
        .get("/auth/me")
        .set("X-Forwarded-For", CLIENT_IP)
        .set("Authorization", `Bearer ${body.accessToken}x`);
      await request(app)
        .post("/auth/signout")
        .set("X-Forwarded-For", CLIENT_IP)
        .set("Authorization", `Bearer ${refreshed.body.accessToken}`)
        .send({ refreshToken: refreshed.body.refreshToken });

      assert.ok(log.lines.some((line) => line.level === 20));
      const written = JSON.stringify(log.lines);
      for (const secret of [
        CLIENT_IP,
        PASSWORD,
        WRONG,
        body.accessToken,
        body.refreshToken,
        refreshed.body.accessToken,
        refreshed.body.refreshToken,
        jwt.decode(body.refreshToken).jti,
      ]) {
        assert.ok(!written.includes(secret), `the log holds ${secret}`);
      }
    });
  });
});

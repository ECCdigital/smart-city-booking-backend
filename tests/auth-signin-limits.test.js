/**
 * The rate limits of the sign-in with a password and with a card
 * (ECCdigital/tickets#1510), and of the registration with a card: only wrong credentials count, per account (or
 * card) and per IP; past a limit the answer is 429 with `Retry-After` and
 * the credentials are not checked, right ones neither.
 *
 * Runs the real authentication router over the in-memory rate-limit events
 * and the in-memory user collection; the card app is a stand-in for its HTTP
 * endpoint (`axios.post`). Only the clock is faked.
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const request = require("supertest");
const sinon = require("sinon");
const axios = require("axios");

process.env.CRYPTO_SECRET =
  process.env.CRYPTO_SECRET || "0123456789abcdef0123456789abcdef";
process.env.JWT_SECRET = process.env.JWT_SECRET || "signin-limits-secret";

const { errorHandler } = require("../src/middleware/error-handler");
const authenticationRouter = require("../src/platform/authentication/authentication-router");
const InstanceManager = require("../src/commons/data-managers/instance-manager");
const RateLimitEventManager = require("../src/commons/data-managers/rate-limit-event-manager");
const UserManager = require("../src/commons/data-managers/user-manager");
const JwtHelper = require("../src/commons/utilities/jwt-helper");
const BlacklistService = require("../src/commons/services/blacklist/blacklist-service");
const UserService = require("../src/commons/services/user-service");
const { User } = require("../src/commons/entities/user/user");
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
const CARD_HOLDER = "karte@example.test";
const UNKNOWN = "nobody@example.test";
const PASSWORD = "richtig-1234";
const WRONG = "falsch-1234";
const IP_A = "203.0.113.7";
const IP_B = "203.0.113.8";

const MINUTE = 60 * 1000;

/**
 * The app on a server of its own, without keep-alive, as in
 * `auth-log-events.test.js`: no pooled socket of another test reaches it.
 */
function createApp() {
  const app = express();
  app.set("trust proxy", true);
  app.use((req, res, next) => res.set("Connection", "close") && next());
  app.use(express.json());
  app.use("/auth", authenticationRouter);
  app.use(errorHandler);
  return app;
}

/** A 429 in the form of the other limits, with the wait in its header. */
function assertTooManyRequests(res) {
  assert.strictEqual(res.status, 429);
  assert.strictEqual(res.body.code, "too_many_requests");
  assert.ok(Number(res.headers["retry-after"]) >= 1, "Retry-After");
  assert.strictEqual(
    res.body.params.retryAfterSeconds,
    Number(res.headers["retry-after"]),
  );
}

describe("sign-in: rate limits (ECCdigital/tickets#1510)", function () {
  this.timeout(20000);

  let app;
  let clock;
  let log;
  let savedEnv;

  before(async function () {
    app = http.createServer(createApp());
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  });

  after(async function () {
    await new Promise((resolve) => app.close(resolve));
  });

  beforeEach(function () {
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("RATE_LIMIT_")) delete process.env[key];
    }
    clock = sinon.useFakeTimers({
      now: new Date("2026-12-15T08:00:00.000Z"),
      toFake: ["Date"],
    });
    installInMemoryRateLimitEvents();
    installUserCollection([
      storedAccount(OWNER, PASSWORD),
      storedAccount(UNVERIFIED, PASSWORD, { isVerified: false }),
      storedAccount(SUSPENDED, PASSWORD, { isSuspended: true }),
      storedAccount(SSO, PASSWORD, { authType: "keycloak", keycloakId: "k1" }),
      storedAccount(CARD_HOLDER, PASSWORD, { authType: "card" }),
    ]);
    sinon.stub(UserManager, "getUserPermissions").resolves({ tenants: [] });
    sinon.stub(JwtHelper, "generateToken").resolves("access-token");
    sinon.stub(JwtHelper, "generateRefreshToken").resolves("refresh-token");
    log = captureLogLines();
  });

  afterEach(function () {
    sinon.restore();
    process.env = savedEnv;
    log.stop();
  });

  const signinLines = () =>
    log.lines.filter((line) => line.log_event === "auth.signin");

  describe("POST /auth/signin", function () {
    const signin = (id, password, ip = IP_A) =>
      request(app)
        .post("/auth/signin")
        .set("X-Forwarded-For", ip)
        .send({ id, password });

    /** `count` refusals of wrong credentials, each a 401. */
    async function fail(count, id = OWNER, password = WRONG, ip = IP_A) {
      for (let i = 0; i < count; i++) {
        const res = await signin(id, password, ip);
        assert.strictEqual(res.status, 401, `failure ${i + 1} of ${count}`);
      }
    }

    it("answers 429 after 10 wrong passwords and does not check the right one", async function () {
      await fail(10);
      const verify = sinon.spy(User.prototype, "verifyPassword");

      const res = await signin(OWNER, PASSWORD);

      assertTooManyRequests(res);
      assert.strictEqual(res.body.accessToken, undefined);
      assert.strictEqual(verify.callCount, 0);
    });

    it("does not count a sign-in that succeeds: after 9 wrong passwords and a right one, the next wrong one is the 10th", async function () {
      await fail(9);

      const right = await signin(OWNER, PASSWORD);
      const tenth = await signin(OWNER, WRONG);
      const eleventh = await signin(OWNER, WRONG);

      assert.strictEqual(right.status, 200);
      assert.strictEqual(right.body.accessToken, "access-token");
      assert.strictEqual(tenth.status, 401);
      assertTooManyRequests(eleventh);
    });

    for (const [address, message] of [
      [UNVERIFIED, "User is not verified"],
      [SUSPENDED, "User is suspended"],
    ]) {
      it(`does not count the right password answered „${message}“`, async function () {
        await fail(9, address);

        for (let i = 0; i < 3; i++) {
          const res = await signin(address, PASSWORD);
          assert.strictEqual(res.status, 403);
          assert.deepStrictEqual(res.body, { message });
        }

        await fail(1, address);
        assertTooManyRequests(await signin(address, WRONG));
      });
    }

    it("does not count an attempt that fails on the store", async function () {
      await fail(9);
      const getUser = sinon
        .stub(UserManager, "getUser")
        .rejects(new Error("store down"));

      const failed = [await signin(OWNER, WRONG), await signin(OWNER, WRONG)];

      getUser.restore();
      for (const res of failed) {
        assert.strictEqual(res.status, 500);
        assert.deepStrictEqual(res.body, { message: "Authentication failed" });
      }
      await fail(1);
      assertTooManyRequests(await signin(OWNER, WRONG));
    });

    it("signs in although the attempt cannot be given back, and logs that once", async function () {
      RateLimitEventManager.remove.restore();
      sinon
        .stub(RateLimitEventManager, "remove")
        .rejects(new Error("store down"));

      const res = await signin(OWNER, PASSWORD);

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.accessToken, "access-token");
      const errors = log.lines.filter((line) => line.level >= 50);
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(errors[0].err_message, "store down");
    });

    it("keeps the refusal of an unverified account when the attempt cannot be given back", async function () {
      RateLimitEventManager.remove.restore();
      sinon
        .stub(RateLimitEventManager, "remove")
        .rejects(new Error("store down"));

      const res = await signin(UNVERIFIED, PASSWORD);

      assert.strictEqual(res.status, 403);
      assert.deepStrictEqual(res.body, { message: "User is not verified" });
    });

    it("gives an attempt back once", async function () {
      await signin(OWNER, PASSWORD);

      const ids = RateLimitEventManager.remove.args.map(([id]) => id);
      assert.strictEqual(ids.length, 3, "one row per limit");
      assert.strictEqual(new Set(ids).size, 3);
    });

    // The same 429 for each, so it tells no account and no kind of account.
    for (const [name, address] of [
      ["an address without an account", UNKNOWN],
      ["an SSO account", SSO],
      ["a card account", CARD_HOLDER],
    ]) {
      it(`answers the 11th attempt on ${name} with 429, as on an account with a password`, async function () {
        await fail(10, OWNER);
        await fail(10, address);

        const own = await signin(OWNER, WRONG);
        const other = await signin(address, PASSWORD);

        assertTooManyRequests(other);
        assert.deepStrictEqual(other.body, own.body);
      });
    }

    it("counts every spelling that finds the account as one address", async function () {
      await fail(4, " Owner@Example.TEST ");
      await fail(3, OWNER);
      // The long s (U+017F): the lookup of MongoDB folds it to an s.
      await fail(3, "owner@example.te\u017Ft");

      assertTooManyRequests(await signin(OWNER, PASSWORD));
    });

    it("counts two accounts apart whose addresses differ by ß and ss", async function () {
      await fail(10, "straße@example.test");

      assertTooManyRequests(await signin("STRAßE@example.test", WRONG));
      await fail(1, "strasse@example.test");
    });

    it("keeps nothing counted when the store fails while the attempt is counted", async function () {
      await fail(9);
      // Of the three limits, the count of the second and of the third fails.
      for (const call of [1, 2]) {
        const stub = RateLimitEventManager.countSince;
        const before = stub.callCount;
        stub.onCall(before + call).rejects(new Error("store down"));
        assert.strictEqual((await signin(OWNER, WRONG)).status, 500);
      }

      await fail(1);
      assertTooManyRequests(await signin(OWNER, WRONG));
    });

    it("refuses an address or password that is no text before the limits", async function () {
      for (const body of [
        { id: { $ne: null }, password: WRONG },
        { id: [OWNER], password: WRONG },
        { id: 12, password: WRONG },
        { id: OWNER, password: { $ne: null } },
        { id: OWNER },
      ]) {
        const res = await request(app).post("/auth/signin").send(body);
        assert.ok([400, 403].includes(res.status), `status ${res.status}`);
      }
      assert.strictEqual(RateLimitEventManager.record.callCount, 0);
    });

    it("counts a password that is a number as a wrong one", async function () {
      await fail(10, OWNER, 1234);

      assertTooManyRequests(await signin(OWNER, PASSWORD));
    });

    it("checks no more passwords than the limit allows when they are tried in parallel", async function () {
      const verify = sinon.spy(User.prototype, "verifyPassword");

      const answers = await Promise.all(
        Array.from({ length: 30 }, () => signin(OWNER, WRONG)),
      );

      assert.ok(verify.callCount <= 10, `${verify.callCount} checked`);
      for (const res of answers) {
        assert.ok([401, 429].includes(res.status), `status ${res.status}`);
      }
    });

    it("names the wait of the long window once both are spent", async function () {
      for (let i = 0; i < 5; i++) {
        if (i > 0) clock.tick(15 * MINUTE);
        await fail(10);
      }

      const res = await signin(OWNER, PASSWORD);

      assertTooManyRequests(res);
      // The oldest failure is an hour old and leaves after 24.
      assert.strictEqual(Number(res.headers["retry-after"]), 23 * 60 * 60);
    });

    it("frees the account after the wait it names", async function () {
      await fail(10);
      const blocked = await signin(OWNER, PASSWORD);

      clock.tick(Number(blocked.headers["retry-after"]) * 1000);

      assert.strictEqual(blocked.headers["retry-after"], "900");
      assert.strictEqual((await signin(OWNER, PASSWORD)).status, 200);
    });

    it("answers the 51st attempt with 429 after 50 wrong passwords over 24 hours, never 10 in 15 minutes", async function () {
      for (let i = 0; i < 50; i++) {
        await fail(1);
        clock.tick(25 * MINUTE);
      }

      const res = await signin(OWNER, PASSWORD);

      assertTooManyRequests(res);
      // 50 × 25 minutes have passed; the first leaves the window after 24 h.
      assert.strictEqual(res.headers["retry-after"], String(190 * 60));
    });

    it("answers the 101st attempt of an IP with 429 after 100 wrong ones over many addresses, another IP not", async function () {
      for (let i = 0; i < 100; i++) await fail(1, `person-${i}@example.test`);

      const sameIp = await signin(OWNER, PASSWORD, IP_A);
      const otherIp = await signin(OWNER, PASSWORD, IP_B);

      assertTooManyRequests(sameIp);
      assert.strictEqual(otherIp.status, 200);
    });

    it("writes a hit as auth.signin with rate_limited and the limit, without an IP", async function () {
      process.env.RATE_LIMIT_SIGNIN_PER_IP = "11";
      await fail(10);
      await signin(OWNER, PASSWORD);
      await fail(1, UNKNOWN);
      await signin(UNKNOWN, PASSWORD);

      const hits = signinLines().filter((l) => l.reason === "rate_limited");
      assert.deepStrictEqual(
        hits.map((l) => [l.level, l.method, l.result, l.limit]),
        [
          [30, "password", "rejected", "account"],
          [30, "password", "rejected", "ip"],
        ],
      );
      assert.ok(!JSON.stringify(log.lines).includes(IP_A), "no IP in a line");
      assert.strictEqual(signinLines().length, 13, "one line per attempt");
    });
  });

  describe("POST /auth/card/signin", function () {
    const CARD = "card-1";
    const SECRET = "card-secret";

    /** What the card app answers for a card, `valid` for the right secret. */
    let verification;
    let cardApp;
    let cardUser;

    beforeEach(function () {
      verification = { valid: true };
      cardUser = { id: CARD_HOLDER, isVerified: true, isSuspended: false };
      sinon.stub(InstanceManager, "getInstance").resolves({
        applications: ["city-card", "city"].map((id) => ({
          id,
          type: "card-auth",
          enabled: true,
          serviceUrl: "https://cards.example.test",
          apiToken: "card-token",
        })),
      });
      cardApp = sinon
        .stub(axios, "post")
        .callsFake(async (url, { secret }) => ({
          data:
            secret === SECRET
              ? verification
              : { valid: false, reason: "secret_mismatch" },
        }));
      sinon.stub(UserManager, "getUserByCard").callsFake(async () => cardUser);
    });

    const send = (body, ip = IP_A) =>
      request(app)
        .post("/auth/card/signin")
        .set("X-Forwarded-For", ip)
        .send(body);
    const cardSignin = (secret, publicId = CARD, ip = IP_A) =>
      send({ appId: "city-card", publicId, secret }, ip);

    async function fail(count, publicId = CARD) {
      for (let i = 0; i < count; i++) {
        const res = await cardSignin(WRONG, publicId);
        assert.strictEqual(res.status, 401, `failure ${i + 1} of ${count}`);
      }
    }

    it("answers 429 after 10 wrong secrets and does not call the card app", async function () {
      await fail(10);
      cardApp.resetHistory();

      const res = await cardSignin(SECRET);

      assertTooManyRequests(res);
      assert.strictEqual(res.body.accessToken, undefined);
      assert.strictEqual(cardApp.callCount, 0);
    });

    it("counts a card the app does not know, and answers it as before", async function () {
      verification = { valid: false, reason: "not_found" };

      for (let i = 0; i < 10; i++) {
        const res = await cardSignin(SECRET);
        assert.strictEqual(res.status, 401);
        assert.deepStrictEqual(res.body, {
          message: "Card not found",
          reason: "not_found",
        });
      }

      assertTooManyRequests(await cardSignin(SECRET));
    });

    /** After 9 failures, `attempt` does not become the 10th. */
    async function assertNotCounted(attempt) {
      await fail(9);
      await attempt();
      await attempt();
      verification = { valid: true };
      await fail(1);
      assertTooManyRequests(await cardSignin(WRONG));
    }

    const uncounted = [
      ["a sign-in that succeeds", 200, () => {}],
      [
        "a card that needs a registration",
        200,
        () => {
          cardUser = null;
        },
      ],
      [
        "an unverified account",
        403,
        () => {
          cardUser.isVerified = false;
        },
      ],
      [
        "a suspended account",
        403,
        () => {
          cardUser.isSuspended = true;
        },
      ],
      [
        "an expired card",
        401,
        () => {
          verification = {
            valid: false,
            reason: "expired",
            expiredAt: "2026-01-01",
          };
        },
      ],
      [
        "an error of the account store",
        500,
        () => {
          UserManager.getUserByCard.rejects(new Error("store down"));
        },
      ],
    ];
    for (const [name, status, arrange] of uncounted) {
      it(`does not count ${name}`, async function () {
        await assertNotCounted(async () => {
          arrange();
          assert.strictEqual((await cardSignin(SECRET)).status, status);
        });
      });
    }

    it("does not count an error of the card app: a 5xx, or no answer", async function () {
      await assertNotCounted(async () => {
        cardApp.onCall(cardApp.callCount).rejects(
          Object.assign(new Error("Request failed with status code 500"), {
            response: { status: 500, data: {} },
          }),
        );
        assert.strictEqual((await cardSignin(SECRET)).status, 502);
        cardApp
          .onCall(cardApp.callCount)
          .rejects(new Error("connect ECONNREFUSED"));
        assert.strictEqual((await cardSignin(SECRET)).status, 503);
      });
    });

    it("signs in although the attempt cannot be given back", async function () {
      RateLimitEventManager.remove.restore();
      sinon
        .stub(RateLimitEventManager, "remove")
        .rejects(new Error("store down"));

      const res = await cardSignin(SECRET);

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.accessToken, "access-token");
    });

    it("counts per card: another card, and the same number in another app, are not held back", async function () {
      await fail(10, "1:2");

      const otherCard = await cardSignin(SECRET, "2");
      const otherApp = await send({
        appId: "city",
        publicId: "1:2",
        secret: SECRET,
      });

      assert.strictEqual(otherCard.status, 200);
      assert.strictEqual(otherApp.status, 200);
      assertTooManyRequests(await cardSignin(SECRET, "1:2"));
    });

    it("answers the 101st attempt of an IP with 429 over many cards, another IP not", async function () {
      for (let i = 0; i < 100; i++) await fail(1, `card-${i}`);

      assertTooManyRequests(await cardSignin(SECRET, "card-new", IP_A));
      const otherIp = await cardSignin(SECRET, "card-new", IP_B);
      assert.strictEqual(otherIp.status, 200);
    });

    it("answers the 51st attempt with 429 after 50 wrong secrets over 24 hours", async function () {
      for (let i = 0; i < 50; i++) {
        await fail(1);
        clock.tick(25 * MINUTE);
      }

      assertTooManyRequests(await cardSignin(SECRET));
    });

    it("writes a hit as one auth.signin with rate_limited and the limit, without an IP", async function () {
      process.env.RATE_LIMIT_CARD_SIGNIN_PER_IP = "11";
      await fail(10);
      await cardSignin(SECRET);
      await fail(1, "card-2");
      await cardSignin(SECRET, "card-2");

      const hits = signinLines().filter((l) => l.reason === "rate_limited");
      assert.deepStrictEqual(
        hits.map((l) => [l.level, l.method, l.result, l.limit]),
        [
          [30, "card", "rejected", "account"],
          [30, "card", "rejected", "ip"],
        ],
      );
      assert.strictEqual(signinLines().length, 13, "one line per attempt");
      assert.ok(!JSON.stringify(log.lines).includes(IP_A), "no IP in a line");
    });

    it("refuses an app or a card number that is no text, before the card app", async function () {
      for (const body of [
        { appId: "city-card", publicId: { $ne: null }, secret: WRONG },
        { appId: "city-card", publicId: { toString: 1 }, secret: WRONG },
        { appId: "city-card", publicId: [CARD], secret: WRONG },
        { appId: "city-card", publicId: 12, secret: WRONG },
        { appId: ["city-card"], publicId: CARD, secret: WRONG },
      ]) {
        const res = await send(body);
        assert.strictEqual(res.status, 400, JSON.stringify(body));
        assert.deepStrictEqual(res.body, {
          message: "appId and publicId must be strings",
        });
      }
      assert.strictEqual(cardApp.callCount, 0);
    });

    it("counts on a budget of its own, apart from the password", async function () {
      process.env.RATE_LIMIT_CARD_SIGNIN_PER_IP = "1";
      await fail(1);

      assertTooManyRequests(await cardSignin(SECRET));
      const password = await request(app)
        .post("/auth/signin")
        .set("X-Forwarded-For", IP_A)
        .send({ id: OWNER, password: PASSWORD });
      assert.strictEqual(password.status, 200);
    });

    // The registration checks the same secret (ECCdigital/tickets#1705).
    describe("POST /auth/card/signup", function () {
      const signup = (secret, ip = IP_A, body = {}) =>
        request(app)
          .post("/auth/card/signup")
          .set("X-Forwarded-For", ip)
          .send({
            appId: "city-card",
            publicId: CARD,
            secret,
            email: "neu@example.test",
            ...body,
          });

      async function failSignup(count) {
        for (let i = 0; i < count; i++) {
          const res = await signup(WRONG);
          assert.strictEqual(res.status, 401, `failure ${i + 1} of ${count}`);
          assert.strictEqual(res.body.reason, "secret_mismatch");
        }
      }

      beforeEach(function () {
        cardUser = null;
        sinon.stub(UserService, "singUpUser").resolves();
        sinon.stub(BlacklistService, "assertMayRegister").resolves();
      });

      it("answers 429 after 10 wrong secrets and does not call the card app", async function () {
        await failSignup(10);
        cardApp.resetHistory();

        const res = await signup(SECRET);

        assertTooManyRequests(res);
        assert.strictEqual(cardApp.callCount, 0);
      });

      it("shares the limit of the card with the sign-in", async function () {
        await fail(5);
        await failSignup(5);

        assertTooManyRequests(await signup(SECRET));
        assertTooManyRequests(await cardSignin(SECRET));
      });

      it("shares the limit of the IP with the sign-in", async function () {
        process.env.RATE_LIMIT_CARD_SIGNIN_PER_IP = "2";
        await fail(1, "card-2");
        await failSignup(1);

        assertTooManyRequests(await signup(SECRET));
        assert.strictEqual((await signup(SECRET, IP_B)).status, 201);
      });

      it("does not count a registration, a card linked already or an error of the card app", async function () {
        await failSignup(9);

        assert.strictEqual((await signup(SECRET)).status, 201);
        cardUser = { id: CARD_HOLDER };
        assert.strictEqual((await signup(SECRET)).status, 409);
        cardApp
          .onCall(cardApp.callCount)
          .rejects(
            Object.assign(new Error("500"), { response: { status: 500 } }),
          );
        assert.strictEqual((await signup(SECRET)).status, 502);

        await failSignup(1);
        assertTooManyRequests(await signup(SECRET));
      });

      it("writes no auth.signin: it is no sign-in", async function () {
        await failSignup(10);
        assertTooManyRequests(await signup(SECRET));

        assert.deepStrictEqual(signinLines(), []);
      });

      it("refuses a card number that is no text, before the card app", async function () {
        const res = await signup(WRONG, IP_A, { publicId: [CARD] });

        assert.strictEqual(res.status, 400);
        assert.strictEqual(cardApp.callCount, 0);
      });
    });
  });
});

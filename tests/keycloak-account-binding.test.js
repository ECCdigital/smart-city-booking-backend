/**
 * The account of a Keycloak token (ECCdigital/tickets#1478): one place
 * finds the account in Biletado and binds it, for the SSO sign-in, the SSO
 * signup and every API call with a Keycloak bearer token. In this order:
 * the account bound to the token's `sub` (`keycloakId`), whatever
 * `email_verified` says; else the account of the claim `email`, bound to
 * the `sub` only when the token carries `email_verified: true`, refused
 * with `EMAIL_NOT_VERIFIED` otherwise; else no account
 * (`NO_LOCAL_ACCOUNT`). `preferred_username` is no address.
 *
 * Runs the routers on the lifecycle harness with the user collection in
 * memory below `UserManager`; Keycloak is faked at its HTTP boundary: the
 * realm's signing key and the introspection, which answers a token active
 * with the claims the token carries.
 */

const crypto = require("crypto");
const { expect } = require("chai");
const sinon = require("sinon");
const axios = require("axios");
const jwt = require("jsonwebtoken");

const {
  installHarness,
  bookable,
  checkoutBody,
  TENANT,
  CUSTOMER,
} = require("./helpers/booking-lifecycle-harness");
const {
  account,
  installUserCollection,
} = require("./helpers/auth-user-collection");
const KeycloakVerifier = require("../src/commons/utilities/keycloak-verifier");
const UserManager = require("../src/commons/data-managers/user-manager");
const UserModel = require("../src/commons/data-managers/models/userModel");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const { Booking } = require("../src/commons/entities/booking/booking");
const CatalogService = require("../src/commons/services/catalog-service");
const {
  CHECKOUT_REASONS,
} = require("../src/commons/services/checkout/checkout-reasons");

const ISSUER = "https://idp.example.test/realms/city";
const INTROSPECTION = `${ISSUER}/protocol/openid-connect/token/introspect`;
const KEYCLOAK_APP = {
  type: "auth",
  id: "keycloak",
  active: true,
  title: "Keycloak",
  serverUrl: "https://idp.example.test",
  realm: "city",
  publicClient: "booking-client",
  privateClient: "backend",
  privateClientSecret: "secret",
  roleMapping: { active: false },
};

/** An account bound to Keycloak by its `sub`. */
const BOUND = "gebunden@example.test";
const BOUND_SUB = "kc-bound";
/** The `sub` of a Keycloak account Biletado does not know yet. */
const NEW_SUB = "kc-new";

/** A public route with optional sign-in: the pre-check of a login offer. */
const PRECHECK = `/api/v2/${TENANT}/checkout/permissions/login-room`;

/** The realm's signing key: what its JWKS endpoint would hand out. */
const realmKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

/** A Keycloak access token of the realm with the given claims. */
const keycloakToken = (claims) =>
  jwt.sign(
    {
      sid: `session-${crypto.randomUUID()}`,
      azp: "booking-client",
      aud: ["booking-client", "backend"],
      ...claims,
    },
    realmKey.privateKey,
    { algorithm: "RS256", issuer: ISSUER, expiresIn: 300, keyid: "k1" },
  );

const bearer = (claims) => ({
  Authorization: `Bearer ${keycloakToken(claims)}`,
});

describe("the account of a Keycloak token: bound by sub or by a confirmed e-mail", function () {
  this.timeout(20000);

  let h;
  /** The stored accounts. */
  let users;

  before(async function () {
    h = await installHarness({
      bookables: {
        "login-room": bookable({
          id: "login-room",
          title: "Raum nur mit Anmeldung",
          requiresLogin: true,
        }),
      },
    });
    h.instance.applications.push(KEYCLOAK_APP);
    sinon
      .stub(KeycloakVerifier, "getSigningKey")
      .resolves(realmKey.publicKey.export({ type: "spki", format: "pem" }));
    // Keycloak's introspection: the token is active and carries its claims.
    sinon.stub(axios, "post").callsFake(async (url, body) => {
      if (url !== INTROSPECTION) throw new Error(`unexpected POST ${url}`);
      const token = new URLSearchParams(String(body)).get("token");
      return { data: { active: true, ...jwt.decode(token) } };
    });
    // "My bookings", over the harness' store.
    sinon
      .stub(BookingManager, "getAssignedBookings")
      .callsFake(async (userId) =>
        [...h.store.values()]
          .filter((doc) => doc.assignedUserId === userId)
          .map((doc) => new Booking(JSON.parse(JSON.stringify(doc)))),
      );
    UserManager.getUser.restore();
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  beforeEach(function () {
    KeycloakVerifier.clearCache();
    users = installUserCollection([
      account(CUSTOMER, "geheim-1234"),
      account(BOUND, "geheim-1234", {
        authType: "keycloak",
        keycloakId: BOUND_SUB,
      }),
    ]);
  });

  afterEach(function () {
    for (const method of [
      "find",
      "findOne",
      "create",
      "findOneAndUpdate",
      "updateOne",
      "deleteOne",
    ]) {
      UserModel[method].restore();
    }
  });

  const stored = (id) => users.find((doc) => doc.id === id);

  describe("an API call with a bearer token", function () {
    it("without an account answers 401 NO_LOCAL_ACCOUNT, with the message as before", async function () {
      const res = await h
        .api()
        .get("/api/bookings/assigned")
        .set(
          bearer({
            sub: NEW_SUB,
            email: "neu@example.test",
            email_verified: true,
          }),
        );

      expect(res.status).to.equal(401);
      expect(res.body).to.deep.equal({
        success: false,
        message: "User not found in local system",
        code: "NO_LOCAL_ACCOUNT",
      });
    });

    it("finds the account bound to the sub, also with email_verified false", async function () {
      const res = await h
        .api()
        .get("/api/bookings/assigned")
        .set(bearer({ sub: BOUND_SUB, email: BOUND, email_verified: false }));

      expect(res.status, res.text).to.equal(200);
    });

    it("binds the account of a confirmed e-mail to the sub and answers its bookings from the portal", async function () {
      const checkout = await h
        .api()
        .post(`/api/v2/${TENANT}/checkout`)
        .set(h.as(CUSTOMER))
        .send(checkoutBody("login-room"));
      expect(checkout.status, checkout.text).to.equal(200);
      const bookingId = checkout.body.data.booking.id;

      const res = await h
        .api()
        .get("/api/bookings/assigned")
        .set(bearer({ sub: NEW_SUB, email: CUSTOMER, email_verified: true }));

      expect(res.status, res.text).to.equal(200);
      expect(res.body.map((booking) => booking.id)).to.deep.equal([bookingId]);
      expect(stored(CUSTOMER).keycloakId).to.equal(NEW_SUB);
    });

    it("finds a bound account by the sub alone afterwards", async function () {
      await h
        .api()
        .get("/api/bookings/assigned")
        .set(bearer({ sub: NEW_SUB, email: CUSTOMER, email_verified: true }));

      const res = await h
        .api()
        .get("/api/bookings/assigned")
        .set(bearer({ sub: NEW_SUB }));

      expect(res.status, res.text).to.equal(200);
    });

    for (const [name, claims] of [
      ["email_verified false", { email_verified: false }],
      ["without the claim email_verified", {}],
      ['email_verified the string "true"', { email_verified: "true" }],
    ]) {
      it(`refuses the account of the e-mail with 403 EMAIL_NOT_VERIFIED for ${name}, unbound`, async function () {
        const res = await h
          .api()
          .get("/api/bookings/assigned")
          .set(bearer({ sub: NEW_SUB, email: CUSTOMER, ...claims }));

        expect(res.status).to.equal(403);
        expect(res.body).to.include({
          success: false,
          code: "EMAIL_NOT_VERIFIED",
        });
        expect(res.body.message).to.be.a("string").that.is.not.empty;
        expect(stored(CUSTOMER).keycloakId ?? "").to.equal("");
      });
    }

    it("takes preferred_username for no address: 401 NO_LOCAL_ACCOUNT", async function () {
      const res = await h
        .api()
        .get("/api/bookings/assigned")
        .set(
          bearer({
            sub: NEW_SUB,
            preferred_username: CUSTOMER,
            email_verified: true,
          }),
        );

      expect(res.status).to.equal(401);
      expect(res.body).to.deep.equal({
        success: false,
        message: "User not found in local system",
        code: "NO_LOCAL_ACCOUNT",
      });
      expect(stored(CUSTOMER).keycloakId ?? "").to.equal("");
    });
  });

  describe("POST /auth/sso/signin", function () {
    const ssoSignin = (claims) =>
      h
        .api()
        .post("/auth/sso/signin")
        .send({ token: keycloakToken(claims) });

    it("signs in the account bound to the sub, also with email_verified false", async function () {
      const res = await ssoSignin({
        sub: BOUND_SUB,
        email: BOUND,
        email_verified: false,
      });

      expect(res.status, res.text).to.equal(200);
      expect(res.body.user.id).to.equal(BOUND);
    });

    it("binds the account of a confirmed e-mail to the sub", async function () {
      const res = await ssoSignin({
        sub: NEW_SUB,
        email: CUSTOMER,
        email_verified: true,
      });

      expect(res.status, res.text).to.equal(200);
      expect(res.body.user.id).to.equal(CUSTOMER);
      expect(stored(CUSTOMER).keycloakId).to.equal(NEW_SUB);
    });

    it("refuses the account of an unconfirmed e-mail with 403 EMAIL_NOT_VERIFIED, unbound", async function () {
      const res = await ssoSignin({
        sub: NEW_SUB,
        email: CUSTOMER,
        email_verified: false,
      });

      expect(res.status).to.equal(403);
      expect(res.body).to.include({
        success: false,
        code: "EMAIL_NOT_VERIFIED",
      });
      expect(res.body.message).to.be.a("string").that.is.not.empty;
      expect(stored(CUSTOMER).keycloakId ?? "").to.equal("");
    });

    it("answers a token with preferred_username alone 404 NO_LOCAL_ACCOUNT, with the message as before", async function () {
      const res = await ssoSignin({
        sub: NEW_SUB,
        preferred_username: CUSTOMER,
        email_verified: true,
      });

      expect(res.status).to.equal(404);
      expect(res.body).to.deep.equal({
        success: false,
        message: "User not found. Registration required.",
        code: "NO_LOCAL_ACCOUNT",
      });
    });

    it("refuses a sub of one account and the e-mail of another with 409", async function () {
      const res = await ssoSignin({
        sub: BOUND_SUB,
        email: CUSTOMER,
        email_verified: true,
      });

      expect(res.status).to.equal(409);
      expect(stored(CUSTOMER).keycloakId ?? "").to.equal("");
    });
  });

  describe("POST /auth/sso/signup", function () {
    const ssoSignup = (claims) =>
      h
        .api()
        .post("/auth/sso/signup")
        .send({
          token: keycloakToken({
            given_name: "Erika",
            family_name: "Muster",
            ...claims,
          }),
          legalAcceptance: { privacy: true, terms: true },
        });

    it("refuses the unconfirmed e-mail of an account with 403 EMAIL_NOT_VERIFIED, no new account", async function () {
      const before = users.length;

      const res = await ssoSignup({
        sub: NEW_SUB,
        email: CUSTOMER,
        email_verified: false,
      });

      expect(res.status).to.equal(403);
      expect(res.body).to.include({
        success: false,
        code: "EMAIL_NOT_VERIFIED",
      });
      expect(users).to.have.length(before);
      expect(stored(CUSTOMER).keycloakId ?? "").to.equal("");
    });

    it("creates the account of a new e-mail, confirmed or not", async function () {
      const res = await ssoSignup({
        sub: NEW_SUB,
        email: "neu@example.test",
        email_verified: false,
      });

      expect(res.status, res.text).to.equal(201);
      expect(stored("neu@example.test").keycloakId).to.equal(NEW_SUB);
    });

    it("refuses a token without the claim email with 400 sso_email_missing, no new account", async function () {
      const before = users.length;

      const res = await ssoSignup({
        sub: NEW_SUB,
        preferred_username: "neu@example.test",
        email_verified: true,
      });

      expect(res.status).to.equal(400);
      expect(res.body.code).to.equal("sso_email_missing");
      expect(users).to.have.length(before);
    });
  });

  describe("a public route with optional sign-in", function () {
    function expectAnonymous(res) {
      expect(res.status, res.text).to.equal(200);
      expect(res.body.success).to.equal(false);
      expect(res.body.error.reason).to.equal(CHECKOUT_REASONS.LOGIN_REQUIRED);
    }

    it("answers a token of an unconfirmed e-mail as without sign-in", async function () {
      expectAnonymous(
        await h
          .api()
          .get(PRECHECK)
          .set(
            bearer({ sub: NEW_SUB, email: CUSTOMER, email_verified: false }),
          ),
      );
      expect(stored(CUSTOMER).keycloakId ?? "").to.equal("");
    });

    it("answers a token without an account as without sign-in", async function () {
      expectAnonymous(
        await h
          .api()
          .get(PRECHECK)
          .set(bearer({ sub: NEW_SUB, email: "neu@example.test" })),
      );
    });

    describe("a private catalog", function () {
      beforeEach(function () {
        h.instance.publicOffersEnabled = true;
        sinon.stub(CatalogService, "getCatalog").resolves({
          slug: "intern",
          type: "multi",
          visibility: "private",
        });
      });

      afterEach(function () {
        CatalogService.getCatalog.restore();
        delete h.instance.publicOffersEnabled;
      });

      for (const [name, claims] of [
        [
          "an unconfirmed e-mail",
          { sub: NEW_SUB, email: CUSTOMER, email_verified: false },
        ],
        ["no account", { sub: NEW_SUB, email: "neu@example.test" }],
      ]) {
        it(`answers a token of ${name} as without sign-in`, async function () {
          const res = await h
            .api()
            .get("/api/catalog/intern")
            .set(bearer(claims));

          expect(res.status, res.text).to.equal(200);
          expect(res.body.slug).to.equal("intern");
        });
      }
    });

    it("signs in the account bound to the sub", async function () {
      const res = await h
        .api()
        .get(PRECHECK)
        .set(bearer({ sub: BOUND_SUB, email_verified: false }));

      expect(res.status, res.text).to.equal(200);
      expect(res.body).to.deep.equal({ success: true });
    });
  });
});

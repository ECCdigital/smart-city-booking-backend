/**
 * „Realm prüfen“, row 11, `kc_idp_hint` (ECCdigital/tickets#1481): with a
 * stored hint, the realm forwards the silent check (`prompt=none`) of the
 * Web-Client to the identity provider of that alias. Over the lifecycle
 * harness with Keycloak faked per method and URL at the HTTP client
 * (`helpers/fake-keycloak-http.js`), answering the way Keycloak 26.8 did in
 * the lab of ECCdigital/tickets#744: a `303` to the realm's own broker
 * endpoint when it forwards, `login_required` back to the `redirect_uri`
 * when the alias is unknown or the identity provider does not accept
 * `prompt=none` from the client.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  ADMIN,
} = require("./helpers/booking-lifecycle-harness");
const KeycloakVerifier = require("../src/commons/utilities/keycloak-verifier");
const {
  FakeKeycloakHttp,
  json,
  redirect,
  timeout,
  unreachable,
} = require("./helpers/fake-keycloak-http");
const { installRealm } = require("./helpers/fake-keycloak-realm");

const SERVER_URL = "https://idp.example.test";
const ISSUER = `${SERVER_URL}/realms/guben-sso`;
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const AUTHORIZE = `${ISSUER}/protocol/openid-connect/auth`;
const BROKER_LOGIN = `${ISSUER}/broker/Guben/login`;

const ADMIN_CALLBACK =
  "https://booking.example.test/admin/api/auth/sso/callback";

/** The stored Keycloak application of the instance. */
function keycloakApp(overrides = {}) {
  return {
    type: "auth",
    id: "keycloak",
    active: true,
    serverUrl: SERVER_URL,
    realm: "guben-sso",
    publicClient: "booking-client",
    privateClient: "backend",
    privateClientSecret: "secret",
    roleMapping: { active: false, roles: [] },
    ...overrides,
  };
}

/** A request body as the Admin UI sends it in BFF mode. */
function checkBody() {
  return {
    mode: "bff",
    apps: [
      {
        app: "adminUi",
        origin: "https://booking.example.test",
        redirectUris: [ADMIN_CALLBACK],
        postLogoutRedirectUris: ["https://booking.example.test/admin/login"],
      },
    ],
  };
}

/**
 * Keycloak's forward of a silent check to the identity provider: a `303` to
 * the realm's broker endpoint of the alias, as observed in the lab.
 */
function forwardToBroker() {
  return redirect(
    `${BROKER_LOGIN}?session_code=abc&client_id=booking-client&tab_id=t1&client_data=e30`,
    303,
  );
}

describe("POST /api/instances/keycloak/check, row 11, kc_idp_hint", function () {
  this.timeout(20000);

  let h;
  let fake;
  let realm;

  /** Installs the harness with the given stored hint. */
  async function setup(kcIdpHint) {
    h = await installHarness({
      instance: { applications: [keycloakApp({ kcIdpHint })] },
    });
    fake = new FakeKeycloakHttp().install();
    realm = installRealm(fake, ISSUER, { apps: checkBody().apps });
  }

  /** Answers the hint's probe with `answer`, every other one as the realm. */
  function onHintProbe(answer) {
    fake.on("GET", AUTHORIZE, (req) =>
      req.query.kc_idp_hint ? answer : realm.authorize(req),
    );
  }

  afterEach(async function () {
    sinon.restore();
    KeycloakVerifier.clearCache();
    await h.close();
    fake.verify();
  });

  /** The rows of a check. */
  async function checkRows() {
    const res = await h
      .api()
      .post("/api/instances/keycloak/check")
      .set(h.as(ADMIN))
      .send(checkBody());
    expect(res.status).to.equal(200);
    return res.body.rows;
  }

  /** Row 11 of a check. */
  async function hintRow() {
    return (await checkRows()).find((row) => row.id === 11);
  }

  /** The probes that carried a hint. */
  const hintProbes = () => fake.requests.filter((r) => r.query?.kc_idp_hint);

  it("has no row without a stored hint, and sends no hint", async function () {
    await setup("");

    const rows = await checkRows();

    expect(rows.map((row) => row.id)).not.to.include(11);
    expect(hintProbes()).to.deep.equal([]);
  });

  it("is met when the realm forwards the silent check to the broker endpoint of the alias", async function () {
    await setup("Guben");
    onHintProbe(forwardToBroker());

    expect(await hintRow()).to.deep.equal({
      id: 11,
      status: "ok",
      reason: "idp_hint_forwarded",
      details: { hint: "Guben" },
    });
  });

  it("asks the authorize endpoint with the Web-Client, the first accepted redirect URI, prompt=none, PKCE and the hint, without a cookie", async function () {
    await setup("Guben");
    onHintProbe(forwardToBroker());

    await hintRow();

    const probes = hintProbes();
    expect(probes).to.have.length(1);
    const [probe] = probes;
    expect(probe.method).to.equal("GET");
    expect(probe.path).to.equal(AUTHORIZE);
    expect(probe.query).to.include({
      client_id: "booking-client",
      redirect_uri: ADMIN_CALLBACK,
      response_type: "code",
      prompt: "none",
      code_challenge_method: "S256",
      kc_idp_hint: "Guben",
    });
    expect(probe.headers).not.to.have.property("cookie");
  });

  it("warns when the realm sends the silent check back with login_required: alias unknown or prompt=none not accepted", async function () {
    await setup("Guben");
    onHintProbe(
      redirect(
        `${ADMIN_CALLBACK}?error=login_required&state=s&iss=${encodeURIComponent(ISSUER)}`,
      ),
    );

    expect(await hintRow()).to.deep.equal({
      id: 11,
      status: "warn",
      reason: "idp_hint_not_forwarded",
      details: { hint: "Guben", error: "login_required" },
    });
  });

  it("is not checkable for a forward to the broker endpoint of another alias", async function () {
    await setup("Guben");
    onHintProbe(redirect(`${ISSUER}/broker/Other/login?session_code=abc`, 303));

    expect(await hintRow()).to.deep.equal({
      id: 11,
      status: "na",
      reason: "unexpected_response",
      details: { httpStatus: 303, location: `${ISSUER}/broker/Other/login` },
    });
  });

  it("is not checkable when the realm answers with an error page", async function () {
    await setup("Guben");
    onHintProbe(json(400, { error: "invalid_request" }));

    expect(await hintRow()).to.deep.equal({
      id: 11,
      status: "na",
      reason: "unexpected_response",
      details: { httpStatus: 400, error: "invalid_request" },
    });
  });

  describe("while the realm cannot be reached", function () {
    it("is not checkable while the realm is unavailable, and sends no hint", async function () {
      await setup("Guben");
      fake.on("GET", DISCOVERY, json(404, { error: "Realm does not exist" }));

      expect(await hintRow()).to.deep.equal({
        id: 11,
        status: "na",
        reason: "realm_unavailable",
      });
      expect(hintProbes()).to.deep.equal([]);
    });

    it("is not checkable when the probe gets no answer in time", async function () {
      await setup("Guben");
      onHintProbe(timeout());

      expect(await hintRow()).to.deep.equal({
        id: 11,
        status: "na",
        reason: "timeout",
        details: { url: AUTHORIZE },
      });
    });

    it("is not checkable when the probe cannot connect, with the error code", async function () {
      await setup("Guben");
      onHintProbe(unreachable("ECONNREFUSED"));

      expect(await hintRow()).to.deep.equal({
        id: 11,
        status: "na",
        reason: "unreachable",
        details: { url: AUTHORIZE, code: "ECONNREFUSED" },
      });
    });
  });

  describe("without a Web-Client to probe with", function () {
    it("is not checkable when Keycloak accepted no redirect URI, and sends no hint", async function () {
      await setup("Guben");
      fake.on("GET", AUTHORIZE, () => ({
        status: 400,
        headers: { "content-type": "text/html" },
        body: "<html></html>",
      }));

      expect(await hintRow()).to.deep.equal({
        id: 11,
        status: "na",
        reason: "no_redirect_uri_accepted",
      });
      expect(hintProbes()).to.deep.equal([]);
    });

    it("is not checkable when the Web-Client is unknown or disabled, and sends no hint", async function () {
      await setup("Guben");
      fake.on("POST", `${ISSUER}/protocol/openid-connect/token`, (req) =>
        req.form.client_id === "booking-client"
          ? json(401, { error: "invalid_client" })
          : realm.token(req),
      );

      expect(await hintRow()).to.deep.equal({
        id: 11,
        status: "na",
        reason: "web_client_invalid",
      });
      expect(hintProbes()).to.deep.equal([]);
    });
  });
});

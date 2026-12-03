/**
 * The `kc_idp_hint` of the instance (ECCdigital/tickets#1480): an optional
 * setting of the Keycloak application, the alias of an identity provider in
 * the realm. It is stored without blanks at the edges, empty means no hint,
 * and the public instance answers it, because the storefront and the BFF of
 * the admin send it with the silent check. The alias is no secret.
 *
 * The instance is saved and read through the real model, its hooks included;
 * only the collection behind it is faked.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const InstanceController = require("../src/platform/api/controllers/instance-controller");
const InstanceManager = require("../src/commons/data-managers/instance-manager");
const InstanceModel = require("../src/commons/data-managers/models/instanceModel");
const TenantManager = require("../src/commons/data-managers/tenant-manager");

/** A plain copy, as a document comes out of and goes into the database. */
function asStored(value) {
  return JSON.parse(JSON.stringify(value));
}

function keycloakApp(fields) {
  return {
    type: "auth",
    id: "keycloak",
    active: true,
    title: "Keycloak",
    serverUrl: "https://idp.example.test",
    realm: "guben-sso",
    publicClient: "booking-client",
    privateClient: "backend",
    privateClientSecret: null,
    roleMapping: { active: false },
    ...fields,
  };
}

function fakeResponse() {
  const res = {};
  res.status = sinon.stub().returns(res);
  res.send = sinon.stub().returns(res);
  return res;
}

describe("the kc_idp_hint of the instance", function () {
  let stored;

  beforeEach(function () {
    stored = { bookableCustomFields: [], applications: [] };

    sinon
      .stub(InstanceModel.collection, "findOne")
      .callsFake(async () => asStored(stored));
    sinon
      .stub(InstanceModel.collection, "findOneAndUpdate")
      .callsFake(async (filter, update) => {
        stored = { ...stored, ...asStored(update.$set) };
        return asStored(stored);
      });
    sinon.stub(InstanceModel.collection, "updateOne").resolves();
    sinon.stub(TenantManager, "hasTenantWithDigitalKeys").resolves(false);
  });

  afterEach(function () {
    sinon.restore();
  });

  function storedKeycloak() {
    return stored.applications.find((app) => app.id === "keycloak");
  }

  async function publicKeycloak() {
    const res = fakeResponse();
    await InstanceController.getPublicInstance({}, res);
    expect(res.status.firstCall.args[0]).to.equal(200);
    return res.send.firstCall.args[0].applications.find(
      (app) => app.id === "keycloak",
    );
  }

  it("is stored without the blanks at its edges", async function () {
    await InstanceManager.updateInstance({
      applications: [keycloakApp({ kcIdpHint: " Guben " })],
    });

    expect(storedKeycloak().kcIdpHint).to.equal("Guben");
  });

  it("is answered by the public instance", async function () {
    await InstanceManager.updateInstance({
      applications: [keycloakApp({ kcIdpHint: " Guben " })],
    });

    const keycloak = await publicKeycloak();

    expect(keycloak.kcIdpHint).to.equal("Guben");
    expect(keycloak).to.not.have.property("privateClientSecret");
  });

  for (const blank of [undefined, null, "", "   "]) {
    it(`means no hint when saved as ${JSON.stringify(blank)}`, async function () {
      await InstanceManager.updateInstance({
        applications: [keycloakApp({ kcIdpHint: blank })],
      });

      expect(storedKeycloak().kcIdpHint).to.equal("");
      expect((await publicKeycloak()).kcIdpHint || "").to.equal("");
    });
  }

  it("means no hint for an instance stored before the field existed", async function () {
    stored.applications = [keycloakApp({})];

    expect((await publicKeycloak()).kcIdpHint || "").to.equal("");
  });
});

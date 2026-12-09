/**
 * The right of withdrawal in the public tenant export
 * (`GET /api/tenants/public`): the storefront checkout links it for every
 * customer, signed in or not. Only its absolute address leaves - no other
 * legal document and nothing else of the tenant's internal fields.
 */

const { expect } = require("chai");

const Tenant = require("../src/commons/entities/tenant/tenant");

const TENANT = "tenant1";
const MEDIA_ID = "8f1c2a44-1f1c-4d1a-9c1b-2f3a4b5c6d7e";

function tenantWith(legalDocuments, overrides = {}) {
  return new Tenant({
    id: TENANT,
    name: "Stadt",
    legalDocuments,
    ...overrides,
  });
}

describe("Tenant.exportPublic right of withdrawal", function () {
  let backendUrl;

  beforeEach(function () {
    backendUrl = process.env.BACKEND_URL;
    process.env.BACKEND_URL = "https://api.stadt.de/";
  });

  afterEach(function () {
    if (backendUrl === undefined) {
      delete process.env.BACKEND_URL;
    } else {
      process.env.BACKEND_URL = backendUrl;
    }
  });

  it("carries the absolute address of an uploaded right of withdrawal", function () {
    const exported = tenantWith([
      {
        type: "rightOfWithdrawal",
        title: "",
        reference: { source: "media", mediaId: MEDIA_ID, url: null },
      },
    ]).exportPublic();

    expect(exported.rightOfWithdrawalUrl).to.equal(
      `https://api.stadt.de/api/v2/${TENANT}/media/${MEDIA_ID}/file`,
    );
  });

  it("carries the address of an external right of withdrawal as it is", function () {
    const exported = tenantWith([
      {
        type: "rightOfWithdrawal",
        title: "",
        reference: {
          source: "external",
          mediaId: null,
          url: "https://stadt.de/widerruf.pdf",
        },
      },
    ]).exportPublic();

    expect(exported.rightOfWithdrawalUrl).to.equal(
      "https://stadt.de/widerruf.pdf",
    );
  });

  it("is null for a stored external address without a scheme: no relative link leaves", function () {
    const exported = tenantWith([
      {
        type: "rightOfWithdrawal",
        title: "",
        reference: {
          source: "external",
          mediaId: null,
          url: "stadt.de/widerruf.pdf",
        },
      },
    ]).exportPublic();

    expect(exported.rightOfWithdrawalUrl).to.equal(null);
  });

  it("is null without a right of withdrawal or without its reference", function () {
    expect(tenantWith([]).exportPublic().rightOfWithdrawalUrl).to.equal(null);
    expect(tenantWith(undefined).exportPublic().rightOfWithdrawalUrl).to.equal(
      null,
    );
    expect(
      tenantWith([
        { type: "rightOfWithdrawal", title: "", reference: null },
      ]).exportPublic().rightOfWithdrawalUrl,
    ).to.equal(null);
  });

  it("carries no other legal document and no internal field", function () {
    const exported = tenantWith(
      [
        {
          type: "termsAndConditions",
          title: "",
          reference: {
            source: "external",
            mediaId: null,
            url: "https://stadt.de/agb.pdf",
          },
        },
        {
          type: "other",
          title: "Hausordnung",
          reference: { source: "media", mediaId: MEDIA_ID, url: null },
        },
      ],
      {
        supervisionReason: "Prüfung",
        noreplyPassword: { iv: "iv", data: "secret" },
      },
    ).exportPublic();

    expect(exported.rightOfWithdrawalUrl).to.equal(null);
    expect(exported).to.not.have.property("legalDocuments");
    expect(exported).to.not.have.property("supervisionReason");
    expect(exported).to.not.have.property("noreplyPassword");
    expect(JSON.stringify(exported)).to.not.include("agb.pdf");
    expect(JSON.stringify(exported)).to.not.include(MEDIA_ID);
  });
});

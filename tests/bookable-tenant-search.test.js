/**
 * The search for the tenant of a bookable (ECCdigital/tickets#1703):
 * `GET /api/bookables/public/:id/tenants?tenantIds=a,b` answers in one
 * request in which of the named tenants the caller reaches the bookable -
 * exactly where `GET /api/:tenant/bookables/public/:id` would deliver it.
 * A bookable out of reach is answered like an unknown id.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  TENANT,
  TENANT_B,
  ADMIN,
  CUSTOMER,
  OWNER,
  OWNER_B,
  READ_OWN_HOLDER,
  ROLE_HOLDER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld } = require("./helpers/route-world");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const BookableModel = require("../src/commons/data-managers/models/bookableModel");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const { DOMAIN } = require("../src/commons/services/authorization/reach");

const ROOM = "room-a";
const ROOM_B = "room-b";
const BOTH = `${TENANT},${TENANT_B}`;
const NOWHERE = { success: true, tenantIds: [] };

describe("GET /api/bookables/public/:id/tenants", function () {
  this.timeout(20000);

  let h;

  before(async function () {
    h = await installHarness({
      bookables: {
        [ROOM]: bookable({
          id: ROOM,
          title: "Raum",
          ownerUserId: ROLE_HOLDER,
          isPublic: false,
          isListedInCatalog: false,
        }),
      },
    });
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: ROLE_HOLDER,
      bookables: h.bookables,
      tenants: { [TENANT_B]: h.tenantB },
      owned: [{ id: ROOM_B, tenantId: TENANT_B, ownerUserId: OWNER_B }],
    });
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  afterEach(function () {
    h.tenant.supervisionLevel = "free";
  });

  const get = (path, userId) => {
    const req = h.api().get(`/api${path}`);
    return userId ? req.set(h.as(userId)) : req;
  };
  const search = (id, tenantIds, userId) =>
    get(`/bookables/public/${id}/tenants?tenantIds=${tenantIds}`, userId);

  it("names the tenant that holds the bookable, whatever its listing switches", async function () {
    const res = await search(ROOM, BOTH);

    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({ success: true, tenantIds: [TENANT] });
    expect((await search(ROOM_B, BOTH)).body).to.deep.equal({
      success: true,
      tenantIds: [TENANT_B],
    });
  });

  it("names no tenant for an unknown id, nor one the request did not ask for", async function () {
    const unknown = await search("gone", BOTH);

    expect(unknown.status).to.equal(200);
    expect(unknown.body).to.deep.equal(NOWHERE);
    expect((await search(ROOM, TENANT_B)).body).to.deep.equal(NOWHERE);
  });

  it("answers for a bookable the public cannot reach as for an unknown id", async function () {
    const unknown = await search("gone", BOTH);

    // `supervised`: the bookable has no approval; `pending` and `declined`:
    // the tenant has no public projection.
    for (const level of ["supervised", "pending", "declined"]) {
      h.tenant.supervisionLevel = level;
      for (const userId of [undefined, CUSTOMER, OWNER_B]) {
        const res = await search(ROOM, BOTH, userId);
        expect(res.status, level).to.equal(unknown.status);
        expect(res.text, level).to.equal(unknown.text);
      }
    }
  });

  it("names the tenant to the staff who read its bookables whole, not where their membership rests", async function () {
    h.tenant.supervisionLevel = "pending";
    for (const userId of [OWNER, ROLE_HOLDER, ADMIN]) {
      expect((await search(ROOM, BOTH, userId)).body.tenantIds).to.deep.equal([
        TENANT,
      ]);
    }
    expect(
      (await search(ROOM, BOTH, READ_OWN_HOLDER)).body.tenantIds,
    ).to.deep.equal([]);

    h.tenant.supervisionLevel = "declined";
    expect((await search(ROOM, BOTH, OWNER)).body).to.deep.equal(NOWHERE);
    expect((await search(ROOM, BOTH, ADMIN)).body.tenantIds).to.deep.equal([
      TENANT,
    ]);
  });

  it("reaches as far as the route of each tenant, for every principal and level", async function () {
    const wrong = [];
    for (const level of ["free", "supervised", "pending", "declined"]) {
      h.tenant.supervisionLevel = level;
      for (const userId of [
        undefined,
        CUSTOMER,
        READ_OWN_HOLDER,
        ROLE_HOLDER,
        OWNER,
        OWNER_B,
        ADMIN,
      ]) {
        for (const id of [ROOM, ROOM_B, "gone"]) {
          const delivering = [];
          for (const tenantId of [TENANT, TENANT_B]) {
            const res = await get(
              `/${tenantId}/bookables/public/${id}`,
              userId,
            );
            if (res.status === 200) delivering.push(tenantId);
          }
          const found = (await search(id, BOTH, userId)).body.tenantIds;
          if (String(found) !== String(delivering)) {
            wrong.push(
              `${id} as ${userId} (${level}): ${found} instead of ${delivering}`,
            );
          }
        }
      }
    }
    expect(wrong).to.deep.equal([]);
  });

  it("takes the tenants as a repeated parameter too, each once", async function () {
    const res = await get(
      `/bookables/public/${ROOM}/tenants?tenantIds=${TENANT}&tenantIds=${BOTH}`,
    );

    expect(res.body.tenantIds).to.deep.equal([TENANT]);
  });

  it("refuses a search that names no tenant", async function () {
    for (const query of ["", "?tenantIds=", "?tenantIds=,"]) {
      const res = await get(`/bookables/public/${ROOM}/tenants${query}`);

      expect(res.status, query).to.equal(400);
      expect(res.body.code, query).to.equal("tenant_ids_required");
    }
  });

  it("answers 500, not an empty list, when the tenant cannot be read", async function () {
    const getTenant = TenantManager.getTenant;
    TenantManager.getTenant = async () => {
      throw new Error("mongo down");
    };
    try {
      expect((await search(ROOM, BOTH)).status).to.equal(500);
    } finally {
      TenantManager.getTenant = getTenant;
    }
  });
});

describe("BookableManager.getHoldingTenantIds", function () {
  afterEach(function () {
    sinon.restore();
  });

  it("asks once for the named tenants that hold the bookable", async function () {
    const distinct = sinon.stub(BookableModel, "distinct").resolves(["b"]);

    expect(
      await BookableManager.getHoldingTenantIds("room", ["a", "b"], DOMAIN),
    ).to.deep.equal(["b"]);
    expect(distinct.args).to.deep.equal([
      ["tenantId", { id: "room", tenantId: { $in: ["a", "b"] } }],
    ]);
  });
});

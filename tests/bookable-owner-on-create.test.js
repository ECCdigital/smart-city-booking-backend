/**
 * Creating a bookable may name its owner (AD-09): a caller
 * who could hand the bookable on with a second request anyway
 * (`bookable.update` with the reach `any`) names an active member of the
 * tenant in `ownerUserId`. Anyone else, and any other value, creates as
 * before: the caller owns the bookable.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  TENANT,
  TENANT_B,
  ADMIN,
  OWNER,
  OWNER_B,
  ROLE_HOLDER,
  READ_OWN_HOLDER,
  ROLE_READ_OWN,
  CUSTOMER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld } = require("./helpers/route-world");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const MembershipManager = require("../src/commons/data-managers/membership-manager");
const { RoleManager } = require("../src/commons/data-managers/role-manager");
const { Role } = require("../src/commons/entities/role/role");
const {
  ROLE_GROUPS,
  ROLE_LEVELS,
} = require("../src/commons/services/authorization/table");
const { normalizeUserId } = require("../src/commons/utilities/user-id-utils");

/** A member whose membership is not active yet. */
const INVITED = "eingeladen@example.com";
/** An account without a membership in any tenant. */
const STRANGER = "fremd@example.com";

/**
 * The role of the creator without `updateAny`: `create` and the `own`
 * levels of every group.
 */
const roleCreateAndOwn = () =>
  new Role({
    id: ROLE_READ_OWN,
    name: "Anlegen und Eigenes",
    tenantId: TENANT,
    adminInterfaces: [],
    ...Object.fromEntries(
      ROLE_GROUPS.map((group) => [
        group,
        Object.fromEntries(
          ROLE_LEVELS.map((level) => [
            level,
            level === "create" || level.endsWith("Own"),
          ]),
        ),
      ]),
    ),
  });

describe("POST /:tenant/bookables may name the owner", function () {
  this.timeout(30000);

  let h;
  /** Every bookable write, as the manager got it. */
  let writtenBookables;

  before(async function () {
    h = await installHarness({ bookables: {} });
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: OWNER,
      bookables: h.bookables,
    });
    BookableManager.storeBookable.restore();
    sinon.stub(BookableManager, "storeBookable").callsFake(async (entity) => {
      writtenBookables.push({ ...entity });
      h.bookables[entity.id] = bookable({ ...entity });
      return entity;
    });

    // The read-own holder of the harness also creates here: a creator
    // without `updateAny`.
    const harnessRoles = RoleManager.getRolesByIds;
    harnessRoles.restore();
    sinon
      .stub(RoleManager, "getRolesByIds")
      .callsFake(async (ids, tenantId) =>
        (await harnessRoles(ids, tenantId)).map((role) =>
          role.id === ROLE_READ_OWN ? roleCreateAndOwn() : role,
        ),
      );

    // The memberships of the harness, read as the manager reads them (by
    // the normalized id), plus an invited account and a stranger.
    const harnessMembership = MembershipManager.getMembershipByTenantAndUserID;
    harnessMembership.restore();
    sinon
      .stub(MembershipManager, "getMembershipByTenantAndUserID")
      .callsFake(async (tenantId, userId) => {
        const id = normalizeUserId(userId);
        if (id === STRANGER) {
          return null;
        }
        const membership = await harnessMembership(tenantId, id);
        return membership && id === INVITED
          ? { ...membership, status: "pending" }
          : membership;
      });
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  beforeEach(function () {
    writtenBookables = [];
  });

  const create = (userId, body) =>
    h
      .api()
      .post(`/api/${TENANT}/bookables`)
      .timeout({ response: 5000 })
      .set(h.as(userId))
      .send({ title: "Neu", type: "room", ...body });

  /** The one bookable a request stored. */
  const stored = () => {
    expect(writtenBookables).to.have.length(1);
    return writtenBookables[0];
  };

  /** Callers that hold `bookable.update` with the reach `any`. */
  const MAY_NAME = {
    "member with updateAny": ROLE_HOLDER,
    "tenant owner": OWNER,
    "instance owner": ADMIN,
  };

  for (const [who, userId] of Object.entries(MAY_NAME)) {
    it(`stores the member a ${who} names as owner`, async function () {
      const res = await create(userId, { ownerUserId: READ_OWN_HOLDER });

      expect(res.status).to.equal(201);
      expect(res.body.ownerUserId).to.equal(READ_OWN_HOLDER);
      expect(stored()).to.include({
        tenantId: TENANT,
        ownerUserId: READ_OWN_HOLDER,
      });
    });
  }

  it("stores the owner as the membership spells the account", async function () {
    const res = await create(ROLE_HOLDER, {
      ownerUserId: `  ${READ_OWN_HOLDER.toUpperCase()} `,
    });

    expect(res.status).to.equal(201);
    expect(stored().ownerUserId).to.equal(READ_OWN_HOLDER);
  });

  it("shows the new bookable to the named owner as their own", async function () {
    const res = await create(ROLE_HOLDER, { ownerUserId: READ_OWN_HOLDER });
    expect(res.status).to.equal(201);

    const list = await h
      .api()
      .get(`/api/${TENANT}/bookables`)
      .timeout({ response: 5000 })
      .set(h.as(READ_OWN_HOLDER));
    expect(list.status).to.equal(200);
    expect(list.body.map((offer) => offer.id)).to.include(res.body.id);
  });

  it("keeps the caller as owner without updateAny, and still creates", async function () {
    const res = await create(READ_OWN_HOLDER, { ownerUserId: ROLE_HOLDER });

    expect(res.status).to.equal(201);
    expect(res.body.ownerUserId).to.equal(READ_OWN_HOLDER);
    expect(stored().ownerUserId).to.equal(READ_OWN_HOLDER);
  });

  /** Accounts that are no active member of the tenant. */
  const NO_MEMBER = {
    "an account without a membership": STRANGER,
    "a member of another tenant alone": OWNER_B,
    "a member whose membership is pending": INVITED,
  };

  for (const [whom, named] of Object.entries(NO_MEMBER)) {
    it(`keeps the caller as owner when the body names ${whom}`, async function () {
      const res = await create(ROLE_HOLDER, { ownerUserId: named });

      expect(res.status).to.equal(201);
      expect(res.body.ownerUserId).to.equal(ROLE_HOLDER);
      expect(stored().ownerUserId).to.equal(ROLE_HOLDER);
    });
  }

  /** Bodies that name no owner. */
  const NO_OWNER = {
    "leaves ownerUserId out": {},
    "sends ownerUserId null": { ownerUserId: null },
    'sends ownerUserId ""': { ownerUserId: "" },
    "sends a blank ownerUserId": { ownerUserId: "  " },
    "sends a number": { ownerUserId: 42 },
    "sends true": { ownerUserId: true },
    "sends an object": { ownerUserId: { $ne: "" } },
    "sends an array": { ownerUserId: [READ_OWN_HOLDER] },
  };

  for (const [who, userId] of Object.entries({
    ...MAY_NAME,
    "member without updateAny": READ_OWN_HOLDER,
  })) {
    for (const [how, owner] of Object.entries(NO_OWNER)) {
      it(`makes the ${who} the owner when the body ${how}`, async function () {
        const membershipReads =
          MembershipManager.getMembershipByTenantAndUserID.callCount;
        const res = await create(userId, owner);

        expect(res.status).to.equal(201);
        expect(res.body.ownerUserId).to.equal(userId);
        expect(stored()).to.include({ tenantId: TENANT, ownerUserId: userId });
        expect(
          MembershipManager.getMembershipByTenantAndUserID.callCount,
        ).to.equal(membershipReads);
      });
    }
  }

  it("makes a caller who names themselves the owner", async function () {
    const res = await create(ROLE_HOLDER, {
      ownerUserId: ROLE_HOLDER.toUpperCase(),
    });

    expect(res.status).to.equal(201);
    expect(stored().ownerUserId).to.equal(ROLE_HOLDER);
  });

  it("refuses a caller without the create right, whatever the body names", async function () {
    const res = await create(CUSTOMER, { ownerUserId: READ_OWN_HOLDER });

    expect(res.status).to.equal(403);
    expect(writtenBookables).to.have.length(0);
  });

  it("makes the caller the owner of a copy, whatever owner the original's fields name", async function () {
    const original = Object.keys(h.bookables)[0];

    const response = await h
      .api()
      .post(`/api/${TENANT}/bookables`)
      .query({ duplicateOf: original })
      .set(h.as(ADMIN))
      .send({ title: "Neu (Kopie)", type: "room", ownerUserId: CUSTOMER });

    expect(response.status).to.equal(201);
    expect(stored().ownerUserId).to.equal(ADMIN);
  });

  it("names no owner across the tenant border", async function () {
    const res = await h
      .api()
      .post(`/api/${TENANT_B}/bookables`)
      .timeout({ response: 5000 })
      .set(h.as(OWNER_B))
      .send({ title: "Neu", type: "room", ownerUserId: READ_OWN_HOLDER });

    expect(res.status).to.equal(201);
    expect(stored()).to.include({ tenantId: TENANT_B, ownerUserId: OWNER_B });
  });
});

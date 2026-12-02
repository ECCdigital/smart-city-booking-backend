/**
 * Table tests of the authorization policy: the
 * rights table is the test matrix. For every `(resource, action)` of the
 * table and each of the six kinds of principal - anonymous, signed in
 * without a membership, member without a role, holder of exactly one role
 * level, tenant owner, instance owner - the reach `decide` answers is
 * derived a second way from the table's levels, plus the hand cases the
 * spec names and the invariants of the table: the precedence of the
 * principal levels, the shape of its entries, and the owner key every
 * `own` names (ADR 0001).
 */

const { expect } = require("chai");

const {
  decide,
  entryOf,
  REACH,
  LEVEL_KEYWORDS,
} = require("../src/commons/services/authorization/policy");
const {
  TABLE,
  OWNER_KEY,
  ownerKeyOf,
  ROLE_GROUPS,
  ROLE_LEVELS,
} = require("../src/commons/services/authorization/table");

const ROLE_LEVEL = /^([a-zA-Z]+)\.([a-zA-Z]+)$/;

function principal(overrides = {}) {
  return {
    userId: "user-1",
    tenantId: "tenant-1",
    isInstanceOwner: false,
    isMember: false,
    isTenantOwner: false,
    grants: {},
    mayCreateTenant: false,
    ...overrides,
  };
}

const anonymous = () => principal({ userId: null });
const signedIn = () => principal();
const member = () => principal({ isMember: true });
const tenantOwner = () => principal({ isMember: true, isTenantOwner: true });
const instanceOwner = () => principal({ isInstanceOwner: true });

/** A member holding exactly the given levels, e.g. `manageBookings.readAny`. */
function roleHolder(...levels) {
  const grants = {};
  for (const level of levels) {
    const [, group, step] = level.match(ROLE_LEVEL);
    grants[group] = { ...(grants[group] || {}), [step]: true };
  }
  return principal({ isMember: true, grants });
}

/**
 * Which levels each kind of principal satisfies, written down independently
 * of `decide`: the order of the glossary ("Prinzipal"), instance owner
 * above tenant owner above role above member above the signed-in user.
 */
const MEMBER_LEVELS = ["signedIn", "tenantMember"];
const SATISFIES = {
  anonymous: () => false,
  signedIn: (level) => level === "signedIn",
  member: (level) => MEMBER_LEVELS.includes(level),
  roleHolder: (level, granted) =>
    MEMBER_LEVELS.includes(level) || level === granted,
  tenantOwner: (level) => !["instanceOwner", "mayCreateTenant"].includes(level),
  instanceOwner: () => true,
};

/**
 * The kind a principal counts as at an entry: at one flagged
 * `exceptInstanceOwner` (the customer uploads) the
 * instance owner of these cases - no member of the tenant - counts as a
 * signed-in user.
 */
const kindAt = (entry, kind) =>
  kind === "instanceOwner" && entry.exceptInstanceOwner === true
    ? "signedIn"
    : kind;

/** The precedence of the reaches: `any` before `own` before `self` before `public`. */
function expectedReach(entry, given, granted) {
  const kind = kindAt(entry, given);
  if (entry.any && SATISFIES[kind](entry.any, granted)) return REACH.ANY;
  if (entry.own && SATISFIES[kind](entry.own, granted)) return REACH.OWN;
  if (entry.self && SATISFIES[kind](entry.self, granted)) return REACH.SELF;
  if (entry.public === true) return REACH.PUBLIC;
  return null;
}

/** Every `(resource, action, entry)` of the table. */
function entries() {
  const rows = [];
  for (const [resource, actions] of Object.entries(TABLE)) {
    for (const [action, entry] of Object.entries(actions)) {
      rows.push({ resource, action, entry });
    }
  }
  return rows;
}

/** The levels an entry names. */
const levelsOf = (entry) => [entry.own, entry.self, entry.any].filter(Boolean);

/** The role levels an entry names. */
function roleLevelsOf(entry) {
  return levelsOf(entry).filter(
    (level) => typeof level === "string" && ROLE_LEVEL.test(level),
  );
}

const ORDER = [null, REACH.PUBLIC, REACH.SELF, REACH.OWN, REACH.ANY];
const rank = (reach) => ORDER.indexOf(reach);

describe("authorization policy: the table as the matrix", function () {
  it("has entries to test", function () {
    expect(entries().length).to.be.greaterThan(50);
  });

  for (const { resource, action, entry } of entries()) {
    describe(`${resource}.${action}`, function () {
      it("anonymous", function () {
        expect(decide(anonymous(), resource, action)).to.equal(
          expectedReach(entry, "anonymous"),
        );
      });

      it("signed in without a membership", function () {
        expect(decide(signedIn(), resource, action)).to.equal(
          expectedReach(entry, "signedIn"),
        );
      });

      it("member without a role", function () {
        expect(decide(member(), resource, action)).to.equal(
          expectedReach(entry, "member"),
        );
      });

      for (const level of roleLevelsOf(entry)) {
        it(`holder of exactly ${level}`, function () {
          expect(decide(roleHolder(level), resource, action)).to.equal(
            expectedReach(entry, "roleHolder", level),
          );
        });
      }

      it("tenant owner", function () {
        expect(decide(tenantOwner(), resource, action)).to.equal(
          expectedReach(entry, "tenantOwner"),
        );
      });

      it("instance owner", function () {
        expect(decide(instanceOwner(), resource, action)).to.equal(
          expectedReach(entry, "instanceOwner"),
        );
      });
    });
  }
});

describe("authorization policy: the instance owner and the customer uploads", function () {
  // The one exception to "the instance owner satisfies every level":
  // a proof of a customer is the tenant's, never
  // the instance's by the special position.
  const EXCEPTED = [
    ["media", "customerUpload"],
    ["booking", "readCustomerUploads"],
  ];

  for (const [resource, action] of EXCEPTED) {
    describe(`${resource}.${action}`, function () {
      it("is flagged in the table", function () {
        expect(entryOf(resource, action).exceptInstanceOwner).to.equal(true);
      });

      it("gives the instance owner no reach over the tenant's records by the special position", function () {
        expect(decide(instanceOwner(), resource, action)).to.equal(REACH.OWN);
      });

      it("gives the instance owner what they hold in the tenant like anyone else", function () {
        const asTenantOwner = principal({
          isInstanceOwner: true,
          isMember: true,
          isTenantOwner: true,
        });
        const asReader = principal({
          isInstanceOwner: true,
          isMember: true,
          grants: { manageBookings: { readAny: true } },
        });
        expect(decide(asTenantOwner, resource, action)).to.equal(REACH.ANY);
        expect(decide(asReader, resource, action)).to.equal(REACH.ANY);
      });

      it("gives the tenant owner and the reader of the bookings every record", function () {
        expect(decide(tenantOwner(), resource, action)).to.equal(REACH.ANY);
        expect(
          decide(roleHolder("manageBookings.readAny"), resource, action),
        ).to.equal(REACH.ANY);
      });

      it("gives a member without the right only the own bookings", function () {
        expect(decide(member(), resource, action)).to.equal(REACH.OWN);
        expect(
          decide(roleHolder("manageBookings.readOwn"), resource, action),
        ).to.equal(REACH.OWN);
      });
    });
  }

  it("keeps the instance owner above everyone at the booking documents of the platform", function () {
    expect(decide(instanceOwner(), "media", "bookingDocument")).to.equal(
      REACH.ANY,
    );
  });
});

describe("authorization policy: hand cases", function () {
  it("answers the widest reach a mixed role holds", function () {
    const holder = roleHolder(
      "manageBookables.readOwn",
      "manageBookables.updateAny",
    );
    expect(decide(holder, "bookable", "read")).to.equal(REACH.OWN);
    expect(decide(holder, "bookable", "update")).to.equal(REACH.ANY);
    expect(decide(holder, "bookable", "delete")).to.equal(null);
  });

  it("a grant of another level is not the one asked for", function () {
    expect(
      decide(roleHolder("manageBookings.readAny"), "booking", "update"),
    ).to.equal(null);
    expect(
      decide(roleHolder("manageBookings.readAny"), "coupon", "read"),
    ).to.equal(null);
  });

  it("a principal without a tenant has no grants and is no tenant owner", function () {
    const noTenant = principal({ tenantId: null });
    expect(decide(noTenant, "coupon", "read")).to.equal(null);
    expect(decide(noTenant, "bookable", "read")).to.equal(null);
    expect(decide(noTenant, "bookable", "readPublic")).to.equal(REACH.PUBLIC);
    expect(decide(noTenant, "booking", "read")).to.equal(REACH.OWN);
    expect(decide(noTenant, "user", "readSelf")).to.equal(REACH.SELF);
  });

  it("self is the principal themselves: the signed in reach it, the anonymous do not", function () {
    expect(decide(anonymous(), "user", "readSelf")).to.equal(null);
    expect(decide(signedIn(), "user", "readSelf")).to.equal(REACH.SELF);
    expect(decide(signedIn(), "role", "readMine")).to.equal(REACH.SELF);
    expect(decide(signedIn(), "booking", "readMine")).to.equal(REACH.SELF);
    expect(decide(signedIn(), "invitation", "respond")).to.equal(REACH.SELF);
    expect(decide(signedIn(), "tenant", "countCheck")).to.equal(REACH.SELF);
    expect(decide(signedIn(), "favorite", "readMine")).to.equal(REACH.SELF);
    expect(decide(signedIn(), "favorite", "write")).to.equal(REACH.SELF);
    expect(decide(instanceOwner(), "user", "readSelf")).to.equal(REACH.SELF);
    // The instance owner is a user like any other at the favorites: `self`,
    // never the favorites of anyone else.
    expect(decide(instanceOwner(), "favorite", "write")).to.equal(REACH.SELF);
  });

  it("tenantMember is the membership: a member reaches own, a signed-in stranger nothing", function () {
    expect(decide(signedIn(), "role", "list")).to.equal(null);
    expect(decide(member(), "role", "list")).to.equal(REACH.OWN);
    expect(
      decide(roleHolder("manageBookings.readAny"), "role", "list"),
    ).to.equal(REACH.OWN);
    expect(decide(roleHolder("manageRoles.readAny"), "role", "list")).to.equal(
      REACH.ANY,
    );
    expect(decide(tenantOwner(), "role", "list")).to.equal(REACH.ANY);
    // Without a tenant nobody is a member.
    expect(decide(principal({ tenantId: null }), "role", "list")).to.equal(
      null,
    );
    expect(decide(instanceOwner(), "role", "list")).to.equal(REACH.ANY);
  });

  it("the tags and counters are public aggregates, the staff's whole (ADR 0003)", function () {
    expect(decide(anonymous(), "bookable", "meta")).to.equal(REACH.PUBLIC);
    expect(decide(signedIn(), "bookable", "meta")).to.equal(REACH.PUBLIC);
    expect(decide(signedIn(), "event", "meta")).to.equal(REACH.PUBLIC);
    expect(
      decide(roleHolder("manageBookables.readOwn"), "event", "meta"),
    ).to.equal(REACH.PUBLIC);
    expect(
      decide(roleHolder("manageBookables.readAny"), "bookable", "meta"),
    ).to.equal(REACH.ANY);
    expect(decide(anonymous(), "calendar", "all")).to.equal(REACH.PUBLIC);
    expect(decide(tenantOwner(), "calendar", "all")).to.equal(REACH.ANY);
  });

  it("the seats of an event are the staff's, own or any (ticket 19/5)", function () {
    expect(decide(anonymous(), "event", "seatCount")).to.equal(null);
    expect(decide(signedIn(), "event", "seatCount")).to.equal(null);
    expect(
      decide(roleHolder("manageBookables.readOwn"), "event", "seatCount"),
    ).to.equal(REACH.OWN);
    expect(
      decide(roleHolder("manageBookables.readAny"), "event", "seatCount"),
    ).to.equal(REACH.ANY);
  });

  it("a projection for the signed in is any, the public beyond it where the entry says so", function () {
    expect(decide(anonymous(), "instanceMedia", "file")).to.equal(REACH.PUBLIC);
    expect(decide(signedIn(), "instanceMedia", "file")).to.equal(REACH.ANY);
  });

  it("mayCreateTenant follows the instance setting, not the tenant ownership", function () {
    expect(
      decide(principal({ mayCreateTenant: true }), "tenant", "create"),
    ).to.equal(REACH.ANY);
    expect(decide(tenantOwner(), "tenant", "create")).to.equal(null);
    expect(decide(instanceOwner(), "tenant", "create")).to.equal(REACH.ANY);
  });

  it("an anonymous principal reaches public entries only", function () {
    expect(decide(anonymous(), "event", "read")).to.equal(REACH.PUBLIC);
    expect(decide(anonymous(), "booking", "read")).to.equal(null);
    expect(decide(anonymous(), "booking", "list")).to.equal(REACH.PUBLIC);
    expect(decide(anonymous(), "booking", "document")).to.equal(null);
    expect(decide(anonymous(), "checkout", "all")).to.equal(REACH.PUBLIC);
  });

  it("a signed-in user without a role reaches own where the level is signedIn", function () {
    expect(decide(signedIn(), "booking", "read")).to.equal(REACH.OWN);
    expect(decide(signedIn(), "booking", "operate")).to.equal(REACH.OWN);
    expect(decide(signedIn(), "booking", "update")).to.equal(null);
    expect(decide(signedIn(), "bookable", "read")).to.equal(null);
    expect(decide(signedIn(), "bookable", "readPublic")).to.equal(REACH.PUBLIC);
  });

  it("the prices of a bookable are the public's, the staff with readAny read them whole - own means own, never own plus public (ADR 0003)", function () {
    expect(decide(anonymous(), "bookable", "prices")).to.equal(REACH.PUBLIC);
    expect(decide(signedIn(), "bookable", "prices")).to.equal(REACH.PUBLIC);
    expect(
      decide(roleHolder("manageBookables.readOwn"), "bookable", "prices"),
    ).to.equal(REACH.PUBLIC);
    expect(
      decide(roleHolder("manageBookables.readAny"), "bookable", "prices"),
    ).to.equal(REACH.ANY);
    expect(decide(tenantOwner(), "bookable", "prices")).to.equal(REACH.ANY);
  });

  it("a tenant owner reaches any of the tenant, but not the instance", function () {
    expect(decide(tenantOwner(), "accessPoint", "write")).to.equal(REACH.ANY);
    expect(decide(tenantOwner(), "instance", "update")).to.equal(null);
    expect(decide(tenantOwner(), "instanceMedia", "create")).to.equal(null);
  });

  it("an unknown resource or action is a programming error", function () {
    expect(() => decide(signedIn(), "unicorn", "read")).to.throw(/unicorn/);
    expect(() => decide(signedIn(), "booking", "fly")).to.throw(/booking\.fly/);
    expect(() => entryOf("booking", "fly")).to.throw(/booking\.fly/);
  });
});

describe("authorization policy: invariants of the table", function () {
  it("names only known levels in known slots", function () {
    for (const { resource, action, entry } of entries()) {
      const where = `${resource}.${action}`;
      expect(Object.keys(entry), where).to.satisfy((keys) =>
        keys.every((key) =>
          ["public", "own", "self", "any", "exceptInstanceOwner"].includes(key),
        ),
      );
      if ("exceptInstanceOwner" in entry) {
        expect(entry.exceptInstanceOwner, where).to.equal(true);
      }
      if ("public" in entry) {
        expect(entry.public, where).to.be.a("boolean");
      }
      for (const level of levelsOf(entry)) {
        const match = level.match(ROLE_LEVEL);
        if (match) {
          expect(ROLE_GROUPS, `${where}: ${level}`).to.include(match[1]);
          expect(ROLE_LEVELS, `${where}: ${level}`).to.include(match[2]);
        } else {
          expect(LEVEL_KEYWORDS, `${where}: ${level}`).to.include(level);
        }
      }
      expect(
        entry.public === true || entry.own || entry.self || entry.any,
        `${where} grants nothing`,
      ).to.be.ok;
    }
  });

  it("keeps the precedence: instance owner ⊇ tenant owner ⊇ role ⊇ member ⊇ signed in ⊇ anonymous", function () {
    for (const { resource, action, entry } of entries()) {
      const where = `${resource}.${action}`;
      const chain = [
        anonymous(),
        signedIn(),
        member(),
        ...roleLevelsOf(entry).map((level) => roleHolder(level)),
        tenantOwner(),
        // The instance owner stands above the tenant owner everywhere but
        // at an entry that excepts them.
        ...(entry.exceptInstanceOwner ? [] : [instanceOwner()]),
      ].map((who) => rank(decide(who, resource, action)));
      for (let i = 1; i < chain.length; i += 1) {
        expect(chain[i], where).to.be.at.least(chain[i - 1]);
      }
    }
  });

  it("every own names its owner key, and no owner key names an entry without own (ADR 0001)", function () {
    for (const { resource, action, entry } of entries()) {
      const where = `${resource}.${action}`;
      if (entry.own) {
        const key = ownerKeyOf(resource, action);
        expect(key, where).to.be.an("object");
        const { entry: asks, ...kind } = key;
        expect(
          Object.keys(kind),
          `${where}: a field key, the field of the requested bookables or a tenant set, one of the three`,
        ).to.have.lengthOf(1);
        expect(["key", "requestsFor", "tenantsOf"]).to.include(
          Object.keys(kind)[0],
        );
        // The set "reach" names the tenant entry it is asked with, and
        // nothing else does.
        if (kind.tenantsOf === "reach") {
          const [ofResource, ofAction] = String(asks).split(".");
          expect(
            TABLE[ofResource]?.[ofAction],
            `${where} asks ${asks}`,
          ).to.be.an("object");
        } else {
          expect(
            asks,
            `${where}: only the set "reach" names an entry`,
          ).to.equal(undefined);
        }
      } else {
        expect(() => ownerKeyOf(resource, action), where).to.throw(/no own/);
      }
    }
    for (const [resource, directory] of Object.entries(OWNER_KEY)) {
      expect(TABLE, resource).to.have.property(resource);
      const perAction = directory.byAction ?? {};
      for (const action of Object.keys(perAction)) {
        expect(TABLE[resource], `${resource}.${action}`).to.have.property(
          action,
        );
        expect(
          TABLE[resource][action].own,
          `${resource}.${action} has no own`,
        ).to.be.a("string");
      }
    }
  });

  it("self never shares an entry with own: the two mean different things", function () {
    for (const { resource, action, entry } of entries()) {
      expect(
        Boolean(entry.self && entry.own),
        `${resource}.${action} names self and own`,
      ).to.equal(false);
    }
  });

  it("never lets an instance owner reach less than a tenant owner, but where an entry excepts them", function () {
    for (const { resource, action, entry } of entries()) {
      if (entry.exceptInstanceOwner) continue;
      expect(
        rank(decide(instanceOwner(), resource, action)),
        `${resource}.${action}`,
      ).to.be.at.least(rank(decide(tenantOwner(), resource, action)));
    }
  });
});

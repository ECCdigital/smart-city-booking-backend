/**
 * The rights table: data, not code. For every
 * protected thing (`resource`) and action, the entry names the least level
 * of the principal that gets each reach (glossary "Reichweite"):
 *
 *   public: true                  anyone, anonymous included
 *   own:    "<level>"             the principal's own records, over the
 *                                 owner key of the resource (`OWNER_KEY`)
 *   self:   "<level>"             the principal themselves, no records
 *                                 (the own profile, the own invitation)
 *   any:    "<level>"             every record of the tenant (or instance)
 *
 * A missing slot means "nobody". The levels are:
 *
 *   "signedIn"                    any signed-in user
 *   "tenantMember"                a member of the tenant (glossary
 *                                 "Mitglied"); nobody without a tenant
 *   "<group>.<step>"              a role level, e.g. "manageBookings.readAny"
 *   "tenantOwner"                 the owner of the tenant
 *   "instanceOwner"               the owner of the instance
 *   "mayCreateTenant"             the instance setting that lets a user open
 *                                 a tenant
 *
 * with the fixed precedence instanceOwner ⊇ tenantOwner ⊇ role ⊇
 * tenantMember ⊇ signedIn: an instance owner satisfies every level, a
 * tenant owner every level but `instanceOwner` and `mayCreateTenant` (that
 * one follows the instance setting alone). The one exception is an entry
 * flagged `exceptInstanceOwner: true`: there the instance owner gets no
 * reach from the special position, only from what they hold in the tenant
 * (the customer uploads). Actions beyond create, read,
 * update and delete (`qr`, `operate`, `document`, `challenge`, ...) are
 * named entries here, never new role steps: the role steps stay the seven
 * of the role schema.
 *
 * A reach has one meaning (ADR 0001): `own` is always a query condition
 * over the owner key the directory `OWNER_KEY` names for the entry, "the
 * signed-in user for themselves" is `self`. The one door left -
 * `media.metadata`, signed in - names its questions on the marker
 * (`also: ["read", "bookingDocument"]`), and the media rights pick the
 * one that applies from the facts of the medium
 * (`services/media/media-rights.js`).
 *
 * Staff get their management view of a public delivery from the table
 * alone (ADR 0003): a public entry with `any` (`bookable.readPublic`,
 * `bookable.prices`, `calendar.all`, the tags and counters) answers
 * everyone the public projection and the role holders the tenant's
 * records whole; a public entry without `any` (`html`, `json`,
 * `checkout`, `ical.feed`) asks everyone as the public, staff included.
 */

// The groups and levels a role grants come from the role's catalogue
// (`entities/role/role-catalogue.js`); the table only checks against them.
const {
  ROLE_GROUPS,
  ROLE_LEVELS,
} = require("../../entities/role/role-catalogue");

/** The seven CRUD entries of a role group, shared by bookables, coupons, ... */
function crud(group, { publicRead = false } = {}) {
  return {
    read: {
      public: publicRead,
      own: `${group}.readOwn`,
      any: `${group}.readAny`,
    },
    create: { any: `${group}.create` },
    update: { own: `${group}.updateOwn`, any: `${group}.updateAny` },
    delete: { own: `${group}.deleteOwn`, any: `${group}.deleteAny` },
  };
}

const TABLE = {
  bookable: {
    ...crud("manageBookables"),
    readPublic: { public: true, any: "manageBookables.readAny" },
    prices: { public: true, any: "manageBookables.readAny" },
    template: { any: "manageBookables.create" },
    meta: { public: true, any: "manageBookables.readAny" },
    relatedBookings: {
      public: true,
      own: "signedIn",
      any: "manageBookings.readAny",
    },
    // The second question of the related bookings: a bookable assigned to
    // the principal (glossary "Zugewiesener User") is theirs, and its
    // bookings are read whole - by a member of the tenant, as its requests
    // are decided (`booking.commit`).
    assignedBookings: { own: "tenantMember" },
    reviewSubmit: { own: "tenantOwner", any: "instanceOwner" },
    reviewDecide: { any: "instanceOwner" },
  },

  event: {
    read: {
      public: true,
      own: "manageBookables.readOwn",
      any: "manageBookables.readAny",
    },
    create: { any: "manageBookables.create" },
    update: {
      own: "manageBookables.updateOwn",
      any: "manageBookables.updateAny",
    },
    delete: {
      own: "manageBookables.deleteOwn",
      any: "manageBookables.deleteAny",
    },
    seatCount: {
      own: "manageBookables.readOwn",
      any: "manageBookables.readAny",
    },
    // The bookings of the event, whole, for whoever may change it - the
    // levels of its attendee list (`exporter.export`).
    bookings: {
      own: "manageBookables.updateOwn",
      any: "manageBookables.updateAny",
    },
    // The tickets of the event, whole, at the same levels: whoever sees
    // its attendee list sees the tickets they booked (tickets#1312).
    tickets: {
      own: "manageBookables.updateOwn",
      any: "manageBookables.updateAny",
    },
    meta: { public: true, any: "manageBookables.readAny" },
    reviewSubmit: { own: "tenantOwner", any: "instanceOwner" },
    reviewDecide: { any: "instanceOwner" },
  },

  booking: {
    read: { own: "signedIn", any: "manageBookings.readAny" },
    // "My bookings": the signed-in user's own, read by the domain by the
    // user - no record of anyone else is in reach (ticket 22).
    readMine: { self: "signedIn" },
    list: { public: true, own: "signedIn", any: "manageBookings.readAny" },
    lookup: { public: true },
    document: { own: "signedIn", any: "manageBookings.readAny" },
    reprint: { own: "signedIn", any: "manageBookings.updateAny" },
    invoice: { any: "manageBookings.updateAny" },
    create: { any: "manageBookings.create" },
    update: { any: "manageBookings.updateAny" },
    // The decision of a request: the administration's over every booking,
    // and the assigned user's (glossary "Zugewiesener User") over the
    // requests for the bookables assigned to them (`OWNER_KEY`) - a member
    // of the tenant, so the assignment rests and ends with the membership.
    commit: { own: "tenantMember", any: "manageBookings.updateAny" },
    pay: { any: "manageBookings.updateAny" },
    reject: { own: "tenantMember", any: "manageBookings.updateAny" },
    acceptWithdrawal: { any: "manageBookings.updateAny" },
    delete: {
      own: "manageBookings.deleteOwn",
      any: "manageBookings.deleteAny",
    },
    cancel: { own: "signedIn", any: "manageBookings.updateAny" },
    operate: { own: "signedIn", any: "manageBookings.updateAny" },
    // Handing in, replacing and deleting a customer upload (glossary
    // "Kunden-Upload"): the booking person's own booking alone.
    customerUpload: { own: "signedIn" },
    // The same for a guest with the signed link of the booking:
    // public, the link is checked by the route.
    customerUploadByLink: { public: true },
    // Reading the customer uploads of a booking - the derived state in the
    // booking answers: the booking person, and
    // whoever reads the tenant's bookings. Not the instance owner by the
    // special position: a proof is no business of the instance.
    readCustomerUploads: {
      own: "signedIn",
      any: "manageBookings.readAny",
      exceptInstanceOwner: true,
    },
    // Checking a customer upload and „Erneut anfordern“ of a checked field:
    // whoever may edit the booking. It deletes
    // the file - not the instance owner by the special position.
    reviewCustomerUpload: {
      any: "manageBookings.updateAny",
      exceptInstanceOwner: true,
    },
  },

  groupBooking: {
    read: { own: "signedIn", any: "manageBookings.readAny" },
    update: { any: "manageBookings.updateAny" },
    // As of `booking.commit` and `booking.reject`: a group is the assigned
    // user's when every member is.
    commit: { own: "tenantMember", any: "manageBookings.updateAny" },
    pay: { any: "manageBookings.updateAny" },
    reject: { own: "tenantMember", any: "manageBookings.updateAny" },
    // The administration's alone, as `reject` was before it got its `own`:
    // the refund preview of a cancellation, the reinstatement, and accepting
    // and rejecting a withdrawal (as `booking.acceptWithdrawal`).
    refundPreview: { any: "manageBookings.updateAny" },
    reinstate: { any: "manageBookings.updateAny" },
    acceptWithdrawal: { any: "manageBookings.updateAny" },
    delete: { any: "manageBookings.deleteAny" },
    document: { own: "signedIn", any: "manageBookings.updateAny" },
    invoice: { any: "manageBookings.updateAny" },
  },

  coupon: {
    ...crud("manageCoupons"),
    lookup: { public: true },
  },

  role: {
    read: { any: "manageRoles.readAny" },
    list: { own: "tenantMember", any: "manageRoles.readAny" },
    create: { any: "manageRoles.create" },
    update: { any: "manageRoles.updateAny" },
    delete: { any: "manageRoles.deleteAny" },
    readMine: { self: "signedIn" },
  },

  media: {
    read: { own: "manageMedia.readOwn", any: "manageMedia.readAny" },
    metadata: { own: "signedIn" },
    file: {
      public: true,
      own: "manageMedia.readOwn",
      any: "manageMedia.readAny",
    },
    create: { any: "manageMedia.create" },
    update: { own: "manageMedia.updateOwn", any: "manageMedia.updateAny" },
    delete: { own: "manageMedia.deleteOwn", any: "manageMedia.deleteAny" },
    bookingDocument: { own: "signedIn", any: "manageBookings.readAny" },
    // The receipt rule of a customer upload: the
    // booking person until the check, whoever reads the tenant's bookings,
    // never the instance owner by the special position.
    customerUpload: {
      own: "signedIn",
      any: "manageBookings.readAny",
      exceptInstanceOwner: true,
    },
    updateBookingDocument: {
      own: "signedIn",
      any: "manageBookings.updateAny",
    },
    // Who reads an internal file beyond the library's `file`: a member.
    intern: { any: "tenantMember" },
  },

  accessPoint: {
    read: { any: "manageBookables.readAny" },
    bookings: { any: "manageBookings.readAny" },
    write: { any: "tenantOwner" },
  },

  accessApp: {
    read: { any: "manageBookables.readAny" },
    manage: { any: "tenantOwner" },
  },

  accessAudit: {
    export: { any: "manageBookings.readAny" },
  },

  dashboard: {
    read: { any: "manageBookings.readAny" },
  },

  // A favorite (glossary "Favorit") is the signed-in user's alone: `self`
  // at both entries, no owner key, no `any` - no other principal, the
  // instance owner included, reads or writes it over these routes. The
  // service reads for the user under `DOMAIN`, as "my bookings" does.
  favorite: {
    readMine: { self: "signedIn" },
    write: { self: "signedIn" },
  },

  // The geo services of the location input - search, reverse search, the
  // start view and the tiles of the map: every member.
  geo: {
    search: { any: "tenantMember" },
    reverse: { any: "tenantMember" },
    start: { any: "tenantMember" },
    tiles: { any: "tenantMember" },
  },

  accessScan: {
    resolve: { self: "signedIn" },
  },

  workflow: {
    read: { any: "manageBookings.readAny" },
    task: { any: "manageBookings.updateAny" },
    manage: { any: "tenantOwner" },
  },

  invitation: {
    manage: { any: "manageUsers.updateAny" },
    readMine: { self: "signedIn" },
    respond: { self: "signedIn" },
  },

  tenantUser: {
    read: { any: "manageUsers.readAny" },
    manage: { any: "manageUsers.updateAny" },
    owner: { any: "tenantOwner" },
    // Reporting a member or a booker to the instance (glossary „Meldung“);
    // a tenant owner only with `owner`.
    report: { any: "manageUsers.updateAny" },
  },

  tenant: {
    read: { any: "tenantOwner" },
    paymentApps: { public: true },
    update: { any: "tenantOwner" },
    delete: { any: "tenantOwner" },
    challenge: { any: "tenantOwner" },
    paymentTest: { any: "tenantOwner" },
    mailTemplates: { any: "tenantOwner" },
    pdfPreview: { any: "tenantOwner" },
    readiness: { own: "tenantOwner", any: "instanceOwner" },
    catalog: { any: "tenantOwner" },
    list: { own: "signedIn", any: "instanceOwner" },
    listPublic: { public: true },
    create: { any: "mayCreateTenant" },
    countCheck: { self: "signedIn" },
    supervise: { any: "instanceOwner" },

    supervisionHistory: { own: "tenantOwner", any: "instanceOwner" },
  },

  ical: {
    feed: { public: true },
    events: {
      public: true,
      own: "manageBookables.readOwn",
      any: "manageBookables.readAny",
    },
    bookings: { own: "signedIn", any: "manageBookings.readAny" },
  },

  checkout: { all: { public: true } },
  calendar: { all: { public: true, any: "manageBookables.readAny" } },
  holidays: { all: { public: true } },
  bookingStatus: { all: { public: true } },
  html: { all: { public: true } },
  json: { all: { public: true } },
  exporter: {
    export: {
      own: "manageBookables.updateOwn",
      any: "manageBookables.updateAny",
    },
  },

  instance: {
    readPublic: { public: true },
    read: { any: "instanceOwner" },
    update: { any: "instanceOwner" },
    supervisionHistory: { any: "instanceOwner" },
    reviewQueue: { any: "instanceOwner" },
    tenantApprovalQueue: { any: "instanceOwner" },
    supervisionNotifications: { any: "instanceOwner" },
    supervisionNotificationRetry: { any: "instanceOwner" },
    // „Realm prüfen“: the stored Keycloak realm checked from outside.
    checkRealm: { any: "instanceOwner" },
  },

  // The blacklist of the instance (glossary „Blacklist“):
  // tenant owners neither see nor keep it.
  blacklist: {
    read: { any: "instanceOwner" },
    write: { any: "instanceOwner" },
  },

  // The reports to the instance (glossary „Meldung“):
  // the instance owner reads and settles them.
  report: {
    read: { any: "instanceOwner" },
    resolve: { any: "instanceOwner" },
  },

  rule: {
    read: { any: "instanceOwner" },
    write: { any: "instanceOwner" },
    run: { any: "instanceOwner" },
  },

  user: {
    readSelf: { self: "signedIn" },
    updateSelf: { self: "signedIn" },
    read: { any: "instanceOwner" },
    create: { any: "instanceOwner" },
    update: { any: "instanceOwner" },
    delete: { any: "instanceOwner" },
    changeId: { any: "instanceOwner" },
    // Suspend, lift and preview a suspension (glossary „Sperre (eines
    // Users)“).
    suspend: { any: "instanceOwner" },
  },

  membership: {
    readMine: { self: "signedIn" },
    read: { any: "instanceOwner" },
  },

  instanceMedia: {
    read: { any: "instanceOwner" },
    file: { public: true, any: "signedIn" },
    // An internal instance file: any signed-in user, no membership narrows it.
    intern: { any: "signedIn" },
    create: { any: "instanceOwner" },
    update: { any: "instanceOwner" },
    delete: { any: "instanceOwner" },
  },

  instanceCatalog: {
    read: { any: "instanceOwner" },
    readPublic: { public: true },
    store: { any: "instanceOwner" },
    mode: { public: true },
    themes: { public: true },
    slugAvailability: { self: "signedIn" },
  },

  accessBookings: {
    read: { own: "signedIn", any: "instanceOwner" },
  },

  instanceDashboard: {
    read: { own: "signedIn", any: "instanceOwner" },
  },

  auth: { all: { public: true } },
};

/**
 * The owner key (glossary "Eigentümer-Schlüssel") of every entry with an
 * `own` slot: what "own" means for the resource, beside the table so the
 * table stays levels alone. Three kinds:
 *
 *   { key: "<field>" }        the field of the record that names its owner;
 *                             the manager turns `own` into `{ [key]: userId }`
 *                             (`ownCondition`)
 *   { tenantsOf: "<set>" }    on the instance level, the tenant set of the
 *                             principal (`principal.tenants`): "membership"
 *                             (the tenants they belong to), "ownership" (the
 *                             ones they own), "reach" (the ones they hold
 *                             `any` in for the tenant entry `entry` names -
 *                             the instance dashboard lists the tenants whose
 *                             own dashboard the user reads). `scopeOf` puts
 *                             the set on the scope as `tenantIds`, and the
 *                             manager turns `own` into `{ id: { $in } }`
 *
 *   { requestsFor: "<field>" } the record is a booking, or a group of
 *                             them, and `own` goes over its bookables: it
 *                             is the principal's when it is a request (not
 *                             decided yet) and every bookable it books
 *                             names the principal in that field. The
 *                             booking manager turns it into its condition
 *                             (`getBookingToDecide`), the group booking
 *                             manager asks it of every member
 *
 * A resource names one key for all its `own` entries, or `byAction` where
 * its entries own different things (a bookable's related bookings are the
 * booking's, a medium that is a booking document follows the booking).
 * `assertTable` in `policy.js` checks when the module loads that every
 * `own` has exactly one key and no key names an entry without `own`.
 */
const OWNER_KEY = {
  bookable: {
    key: "ownerUserId",
    byAction: {
      // The booking's `assignedUserId`: the booker's own bookings of the
      // bookable.
      relatedBookings: { key: "assignedUserId" },
      // The bookable's `assignedUserId`: the bookable itself is the
      // principal's, and its bookings are the domain's to read
      // (`BookingManager.getRelatedBookings`).
      assignedBookings: { key: "assignedUserId" },
      reviewSubmit: { tenantsOf: "ownership" },
    },
  },
  event: {
    key: "ownerUserId",
    byAction: { reviewSubmit: { tenantsOf: "ownership" } },
  },
  booking: {
    key: "assignedUserId",
    byAction: {
      // The bookable's `assignedUserId`, not the booking's: the booker
      // never decides their own request by being its booker.
      commit: { requestsFor: "assignedUserId" },
      reject: { requestsFor: "assignedUserId" },
    },
  },
  groupBooking: {
    key: "assignedUserId",
    byAction: {
      commit: { requestsFor: "assignedUserId" },
      reject: { requestsFor: "assignedUserId" },
    },
  },
  coupon: { key: "ownerUserId" },
  role: { tenantsOf: "membership" },
  media: {
    key: "uploadedBy",
    byAction: {
      bookingDocument: { key: "assignedUserId" },
      customerUpload: { key: "assignedUserId" },
      updateBookingDocument: { key: "assignedUserId" },
    },
  },
  tenant: { tenantsOf: "ownership" },
  ical: {
    byAction: {
      events: { key: "ownerUserId" },
      bookings: { key: "assignedUserId" },
    },
  },
  exporter: { key: "ownerUserId" },
  accessBookings: { key: "assignedUserId" },
  instanceDashboard: { tenantsOf: "reach", entry: "dashboard.read" },
};

/**
 * The owner key of an entry: what `own` means at `(resource, action)`.
 *
 * @param {string} resource
 * @param {string} action
 * @returns {{key: string}|{tenantsOf: "membership"|"ownership"|"reach"}|{requestsFor: string}}
 * @throws {Error} for an entry without `own`, or one whose key is missing
 */
function ownerKeyOf(resource, action) {
  const where = `${resource}.${action}`;
  if (!TABLE[resource]?.[action]?.own) {
    throw new Error(`authorization: no own at ${where}, so no owner key`);
  }
  const directory = OWNER_KEY[resource];
  const { byAction, ...shared } = directory ?? {};
  const key =
    byAction?.[action] ?? (Object.keys(shared).length ? shared : null);
  if (!key) {
    throw new Error(`authorization: no owner key for ${where}`);
  }
  return key;
}

module.exports = { TABLE, OWNER_KEY, ownerKeyOf, ROLE_GROUPS, ROLE_LEVELS };

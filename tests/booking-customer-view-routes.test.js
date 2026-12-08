/**
 * The booking-bound customer routes (tenant supervision spec §5.2, §6.1,
 * ticket 18): a customer with a booking has a contract with the tenant, so
 * `GET /api/bookings/assigned`, the booking status v1 and v2 and
 * `GET /api/access/bookings` carry a tenant snapshot - name and the
 * support/emergency contact - whatever the supervision level, and the core
 * data of the event of a ticket booking. The storefront renders its booking
 * pages from these answers and never from the public tenant or catalog
 * projection, which a non-public tenant does not have.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const BookingStatusControllerV2 = require("../src/platform/api/v2/controllers/booking-status.controller");
const {
  BookingController,
} = require("../src/platform/api/controllers/booking-controller");
const AccessService = require("../src/commons/services/access/access-service");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const EventManager = require("../src/commons/data-managers/event-manager");
const { Booking } = require("../src/commons/entities/booking/booking");
const Tenant = require("../src/commons/entities/tenant/tenant");
const { Event } = require("../src/commons/entities/event/event");
const {
  SUPERVISION_LEVELS,
} = require("../src/commons/services/supervision/supervision-constants");

const TENANT = "tenant-1";

const CUSTOMER_SERVICE = {
  name: "Stadtwerke Hotline",
  phone: "+49 123 456",
  email: "hilfe@stadt.de",
};

/** The snapshot every route answers for the fixture tenant. */
const TENANT_SNAPSHOT = {
  id: TENANT,
  name: "Stadt Musterhausen",
  contactName: "Erika Amt",
  mail: "amt@stadt.de",
  phone: "+49 555 1",
  accessApps: [
    {
      id: "ifbs",
      title: "iFBS Fahrradboxen",
      customerService: CUSTOMER_SERVICE,
    },
  ],
};

/** The core data every route answers for the event of the ticket. */
const EVENT_SNAPSHOT = {
  id: "E1",
  title: "Sommerkonzert",
  timeBegin: new Date("2027-06-21T19:00").getTime(),
  timeEnd: new Date("2027-06-21T22:00").getTime(),
  format: 0,
  participationLink: null,
};

/** A tenant awaiting approval (pending), with everything the snapshot leaves out. */
function tenant(overrides = {}) {
  return new Tenant({
    id: TENANT,
    name: "Stadt Musterhausen",
    contactName: "Erika Amt",
    mail: "amt@stadt.de",
    phone: "+49 555 1",
    website: "https://stadt.example",
    location: "Musterhausen",
    supervisionLevel: SUPERVISION_LEVELS.PENDING,
    supervisionChangedAt: new Date("2026-09-01"),
    applications: [
      {
        type: "access",
        id: "ifbs",
        active: true,
        title: "iFBS Fahrradboxen",
        apiKey: { iv: "iv", data: "secret" },
        customerService: CUSTOMER_SERVICE,
      },
      { type: "payment", id: "invoice", active: true },
    ],
    ...overrides,
  });
}

function event(overrides = {}) {
  return new Event({
    id: "E1",
    tenantId: TENANT,
    ...overrides,
    information: {
      name: "Sommerkonzert",
      description: "A long description that stays home",
      startDate: "2027-06-21",
      startTime: "19:00",
      endDate: "2027-06-21",
      endTime: "22:00",
    },
  });
}

/** An online event with registration: its link is its bookers' alone. */
function onlineEventWithRegistration() {
  return event({
    format: 2,
    attendees: { needsRegistration: true },
    eventLocation: { url: "https://meet.example.test/sommer" },
  });
}

function roomBooking(overrides = {}) {
  return new Booking({
    id: "B-1",
    tenantId: TENANT,
    assignedUserId: "erika",
    mail: "erika@example.test",
    priceEur: 40,
    status: "confirmed",
    timeBegin: 1000,
    timeEnd: 2000,
    bookableItems: [
      {
        bookableId: "room",
        amount: 1,
        _bookableUsed: { id: "room", type: "room", title: "Raum" },
      },
    ],
    ...overrides,
  });
}

function ticketBooking(overrides = {}) {
  return roomBooking({
    id: "B-2",
    bookableItems: [
      {
        bookableId: "ticket",
        amount: 2,
        _bookableUsed: {
          id: "ticket",
          type: "ticket",
          title: "Ticket",
          eventId: "E1",
        },
      },
    ],
    ...overrides,
  });
}

/** The world behind the managers: the tenants and events that exist. */
function installWorld({ tenants = [tenant()], events = [event()] } = {}) {
  const tenantsByIds = sinon
    .stub(TenantManager, "getTenantsByIds")
    .callsFake(async (ids) => tenants.filter((t) => ids.includes(t.id)));
  const eventsByIds = sinon
    .stub(EventManager, "getEventsByIds")
    .callsFake(async (refs) =>
      events.filter((e) =>
        refs.some((r) => r.tenantId === e.tenantId && r.id === e.id),
      ),
    );
  return { tenantsByIds, eventsByIds };
}

/** A response as the v1 controllers write it. */
function v1Response() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    sendStatus(code) {
      this.statusCode = code;
      return this;
    },
  };
}

describe("booking-bound customer routes: tenant snapshot and event core data", function () {
  afterEach(function () {
    sinon.restore();
  });

  describe("GET /api/bookings/assigned", function () {
    async function assignedOf(stored, query = {}) {
      sinon.stub(BookingManager, "getAssignedBookings").resolves(stored);
      const response = v1Response();
      await BookingController.getAssignedBookings(
        { params: {}, query, principal: { userId: "erika" } },
        response,
      );
      expect(response.statusCode).to.equal(200);
      return JSON.parse(JSON.stringify(response.body));
    }

    it("carries the tenant snapshot and the event core data with every booking, across a pending and a declined tenant", async function () {
      const other = tenant({
        id: "tenant-2",
        name: "Gemeinde Beispiel",
        supervisionLevel: SUPERVISION_LEVELS.DECLINED,
        applications: [],
      });
      installWorld({ tenants: [tenant(), other] });

      const [ticket, room, elsewhere] = await assignedOf([
        ticketBooking(),
        roomBooking(),
        roomBooking({ id: "B-3", tenantId: "tenant-2" }),
      ]);

      expect(ticket).to.include({ id: "B-2", status: "confirmed" });
      expect(ticket.bookableItems).to.have.length(1);
      expect(ticket.tenant).to.deep.equal(TENANT_SNAPSHOT);
      expect(ticket.event).to.deep.equal(EVENT_SNAPSHOT);
      expect(room.tenant).to.deep.equal(TENANT_SNAPSHOT);
      expect(room).to.not.have.property("event");
      expect(elsewhere.tenant).to.deep.equal({
        ...TENANT_SNAPSHOT,
        id: "tenant-2",
        name: "Gemeinde Beispiel",
        accessApps: [],
      });
    });

    // ECCdigital/tickets#180: the booker finds the participation link of an
    // online or hybrid event in their booking once it is confirmed - with
    // registration too, which the public projection hides it for.
    it("carries the participation link of an online event once the booking is confirmed", async function () {
      const link = "https://meet.example.test/sommer";
      installWorld({
        events: [
          event({
            format: 2,
            attendees: { needsRegistration: true },
            eventLocation: { url: link },
          }),
        ],
      });

      const [confirmed, due] = await assignedOf([
        ticketBooking(),
        ticketBooking({ id: "B-4", status: "payment_due" }),
      ]);

      expect(confirmed.event).to.include({
        format: 2,
        participationLink: link,
      });
      expect(due.event).to.include({ format: 2, participationLink: null });
    });

    it("answers tenant: null for a booking of a deleted tenant", async function () {
      installWorld({ tenants: [] });

      const [item] = await assignedOf([roomBooking()]);

      expect(item.tenant).to.equal(null);
      expect(item.withdrawalUrl).to.equal(null);
    });

    // The withdrawal of a private customer: the mail to the tenant, for a
    // booking without a company within 14 days of the booking.
    it("carries the withdrawal link of a private customer's booking within 14 days, else null", async function () {
      // Without a storefront: the mail (with one, the form).
      const storeFrontUrl = process.env.STORE_FRONT_URL;
      delete process.env.STORE_FRONT_URL;
      try {
        installWorld();
        const DAY = 24 * 60 * 60 * 1000;
        const now = Date.now();

        const [fresh, company, old] = await assignedOf([
          roomBooking({
            name: "Erika Musterfrau",
            company: "",
            timeCreated: now - DAY,
          }),
          roomBooking({
            id: "B-5",
            company: "Musterfirma GmbH",
            timeCreated: now,
          }),
          roomBooking({ id: "B-6", company: "", timeCreated: now - 15 * DAY }),
        ]);

        expect(fresh.withdrawalUrl).to.match(
          /^mailto:amt@stadt\.de\?subject=Widerruf%20der%20Buchung%20B-1&body=/,
        );
        expect(fresh.withdrawalUrl).to.include("Erika%20Musterfrau");
        expect(company.withdrawalUrl).to.equal(null);
        expect(old.withdrawalUrl).to.equal(null);
      } finally {
        if (storeFrontUrl !== undefined) {
          process.env.STORE_FRONT_URL = storeFrontUrl;
        }
      }
    });

    it("answers each booking without its internal fields (ECCdigital/tickets#255)", async function () {
      installWorld();
      const booking = roomBooking({
        comment: "Bitte Beamer bereitstellen",
        rejectionReason: "",
        internalComments: "Kunde zahlt immer spät",
        bookedVia: "user",
        _couponUsed: { id: "C-1", discount: 10, maxAmount: 5 },
        hooks: [{ id: "H-1", type: "REJECT", payload: { reason: "krank" } }],
      });
      booking._populated = { bookable: { id: "room" }, workflowStatus: "wf" };

      const [item] = await assignedOf([booking], { populate: "true" });

      expect(item).to.include({
        id: "B-1",
        tenantId: TENANT,
        mail: "erika@example.test",
        comment: "Bitte Beamer bereitstellen",
        status: "confirmed",
        priceEur: 40,
      });
      expect(item.hooks).to.have.length(1);
      expect(item.cancellationPolicy).to.be.an("object");
      expect(item).to.not.have.any.keys(
        "internalComments",
        "assignedUserId",
        "bookedVia",
        "_couponUsed",
        "_populated",
      );
      expect(
        BookingManager.getAssignedBookings.firstCall.args[3],
      ).to.deep.equal({ populate: false });
    });
  });

  describe("GET /api/access/bookings", function () {
    /** The doors: one on the room, one on the ticket, both remote. */
    async function accessBookingsOf(stored) {
      sinon.stub(BookingManager, "getUserBookingsFiltered").resolves(stored);
      sinon.stub(AccessService, "_getAccessTriggerMapsForTenants").resolves(
        new Map([
          [
            TENANT,
            new Map([
              ["room", new Map([["door-1", { mode: "remote", type: "door" }]])],
              [
                "ticket",
                new Map([["door-2", { mode: "remote", type: "door" }]]),
              ],
            ]),
          ],
        ]),
      );
      sinon.stub(BookableManager, "getBookablesByIds").resolves([]);
      return AccessService.getUserBookingsWithAccess("erika", {
        state: "all",
      });
    }

    it("carries the tenant snapshot and the event core data with every access booking", async function () {
      installWorld();

      const results = await accessBookingsOf([ticketBooking(), roomBooking()]);

      expect(results.map((r) => r.id)).to.have.members(["B-1", "B-2"]);
      const ticket = results.find((r) => r.id === "B-2");
      const room = results.find((r) => r.id === "B-1");
      expect(ticket.tenant).to.deep.equal(TENANT_SNAPSHOT);
      expect(ticket.event).to.deep.equal(EVENT_SNAPSHOT);
      expect(ticket.leadBookable).to.equal(null);
      expect(room.tenant).to.deep.equal(TENANT_SNAPSHOT);
      expect(room).to.not.have.property("event");
    });

    it("answers tenant: null for a booking of a deleted tenant", async function () {
      installWorld({ tenants: [] });

      const [item] = await accessBookingsOf([roomBooking()]);

      expect(item.tenant).to.equal(null);
    });
  });

  describe("GET /api/:tenant/bookings/:ids/status (v1)", function () {
    async function statusOf(ids, stored) {
      sinon.stub(BookingManager, "getBookings").resolves(stored);
      const response = v1Response();
      await BookingController.getBookingStatus(
        { params: { tenant: TENANT, ids } },
        response,
      );
      expect(response.statusCode).to.equal(200);
      return response.body;
    }

    it("carries the tenant snapshot and the event core data next to the status", async function () {
      installWorld();

      const [ticket, room] = await statusOf("B-2,B-1", [
        ticketBooking(),
        roomBooking(),
      ]);

      expect(ticket).to.deep.equal({
        ...ticketBooking().exportStatus(),
        tenant: TENANT_SNAPSHOT,
        event: EVENT_SNAPSHOT,
      });
      expect(room.tenant).to.deep.equal(TENANT_SNAPSHOT);
      expect(room).to.not.have.property("event");
    });

    it("names nothing of the supervision in the snapshot", async function () {
      installWorld();

      const [item] = await statusOf("B-1", [roomBooking()]);

      expect(Object.keys(item.tenant)).to.deep.equal([
        "id",
        "name",
        "contactName",
        "mail",
        "phone",
        "accessApps",
      ]);
      expect(JSON.stringify(item)).to.not.include("supervision");
    });

    it("answers tenant: null for a booking of a deleted tenant", async function () {
      installWorld({ tenants: [] });

      const [item] = await statusOf("B-1", [roomBooking()]);

      expect(item.tenant).to.equal(null);
    });

    // The lookup answers whoever knows a booking number, signed in or not:
    // the participation link stays with the booker's account and mails.
    it("hands out no participation link, even for a confirmed booking", async function () {
      installWorld({ events: [onlineEventWithRegistration()] });

      const [item] = await statusOf("B-2", [ticketBooking()]);

      expect(item.event).to.include({ format: 2, participationLink: null });
    });
  });

  describe("GET /api/v2/:tenant/bookings/:ids/status", function () {
    async function statusOf(ids, stored) {
      sinon.stub(BookingManager, "getBookings").resolves(stored);
      const response = {
        status: sinon.stub().returnsThis(),
        json: sinon.stub().returnsThis(),
      };
      await BookingStatusControllerV2.getBookingStatus(
        { params: { tenant: TENANT, ids } },
        response,
      );
      expect(response.status.firstCall.args).to.deep.equal([200]);
      return response.json.firstCall.args[0].data.bookings;
    }

    it("carries the tenant snapshot of a non-public tenant next to the status", async function () {
      installWorld();

      const [item] = await statusOf("B-1", [roomBooking()]);

      expect(item.status).to.equal("confirmed");
      expect(item.tenant).to.deep.equal(TENANT_SNAPSHOT);
    });

    it("carries the event core data of a ticket booking, and no event on a room booking", async function () {
      installWorld();

      const [ticket, room] = await statusOf("B-2,B-1", [
        ticketBooking(),
        roomBooking(),
      ]);

      expect(ticket.event).to.deep.equal(EVENT_SNAPSHOT);
      expect(Object.keys(ticket.event)).to.deep.equal([
        "id",
        "title",
        "timeBegin",
        "timeEnd",
        "format",
        "participationLink",
      ]);
      expect(room).to.not.have.property("event");
    });

    it("answers tenant: null for a booking of a deleted tenant", async function () {
      installWorld({ tenants: [] });

      const [item] = await statusOf("B-1", [roomBooking()]);

      expect(item.success).to.equal(true);
      expect(item.tenant).to.equal(null);
    });

    it("answers event: null for a ticket booking whose event is gone", async function () {
      installWorld({ events: [] });

      const [item] = await statusOf("B-2", [ticketBooking()]);

      expect(item.event).to.equal(null);
    });

    it("loads the tenants once for the whole answer, not per booking", async function () {
      const { tenantsByIds } = installWorld();

      await statusOf("B-1,B-2", [roomBooking(), ticketBooking()]);

      expect(tenantsByIds.callCount).to.equal(1);
      expect(tenantsByIds.firstCall.args[0]).to.deep.equal([TENANT]);
    });

    // The lookup answers whoever knows a booking number, signed in or not:
    // the participation link stays with the booker's account and mails.
    it("hands out no participation link, even for a confirmed booking", async function () {
      installWorld({ events: [onlineEventWithRegistration()] });

      const [item] = await statusOf("B-2", [ticketBooking()]);

      expect(item.event).to.include({ format: 2, participationLink: null });
    });
  });
});

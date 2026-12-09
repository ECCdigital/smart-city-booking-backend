/**
 * The tickets of an event on the authorization (ECCdigital/tickets#1312).
 *
 * The admin interface read the tickets of an event from the bookable list,
 * whose reach under `own` leaves out a ticket another user owns - and with
 * it every booking on that ticket from the event's attendee list.
 * `GET /api/:tenant/events/:id/tickets` carries the levels of the event's
 * bookings (`event.bookings`): the reach loads the event, its tickets the
 * domain reads whole.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  TENANT,
  OWNER,
  READ_OWN_HOLDER,
  CUSTOMER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld, FIXTURE_ID } = require("./helpers/route-world");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");

const FORBIDDEN = {
  error: "ForbiddenError",
  code: "forbidden",
  statusCode: 403,
  params: {},
};

/** A ticket of the fixture event that someone other than its owner owns. */
const FOREIGN_TICKET = "fremdes-ticket";
/** A bookable of another type that names the fixture event all the same. */
const ROOM_OF_EVENT = "raum-der-veranstaltung";
/** An event of the tenant that the read-own holder does not own. */
const FOREIGN_EVENT = "fremde-veranstaltung";

describe("authorization on the tickets of an event", function () {
  this.timeout(20000);

  let h;

  before(async function () {
    h = await installHarness({
      bookables: {
        [FOREIGN_TICKET]: bookable({
          id: FOREIGN_TICKET,
          type: "ticket",
          title: "Stehplatz",
          eventId: FIXTURE_ID,
          ownerUserId: OWNER,
          amount: 80,
          priceCategories: [
            { priceEur: 15, interval: { start: null, end: null } },
          ],
          permittedUsers: ["vip@example.test"],
          bookingDiscounts: {
            users: [{ id: "vip@example.test", discount: 50 }],
            roles: [],
          },
        }),
        [ROOM_OF_EVENT]: bookable({
          id: ROOM_OF_EVENT,
          type: "room",
          title: "Foyer",
          eventId: FIXTURE_ID,
          ownerUserId: READ_OWN_HOLDER,
        }),
      },
    });
    // The fixture event is the read-own holder's own; the further one is
    // not.
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: READ_OWN_HOLDER,
      bookables: h.bookables,
      owned: [{ id: FOREIGN_EVENT, tenantId: TENANT, ownerUserId: OWNER }],
    });
    // As the manager reads them: every bookable of the tenant that names
    // the event, whatever its type, under `own` only the user's own.
    BookableManager.getEventBookables.callsFake(
      async (tenantId, eventId, scope) =>
        Object.values(h.bookables).filter(
          (record) =>
            record.tenantId === tenantId &&
            record.eventId === eventId &&
            (scope.reach !== "own" || record.ownerUserId === scope.userId),
        ),
    );
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  const eventTickets = (userId, eventId = FIXTURE_ID) => {
    let req = h.api().get(`/api/${TENANT}/events/${eventId}/tickets`);
    if (userId) req = req.set(h.as(userId));
    return req.send();
  };

  it("answers the anonymous 401", async function () {
    const res = await eventTickets();

    expect(res.status).to.equal(401);
  });

  it("refuses a signed-in user without a bookable role, in the one form", async function () {
    const res = await eventTickets(CUSTOMER);

    expect(res.status).to.equal(403);
    expect(res.body).to.deep.equal(FORBIDDEN);
  });

  it("answers 404 for an event the reach does not cover", async function () {
    const res = await eventTickets(READ_OWN_HOLDER, FOREIGN_EVENT);

    expect(res.status).to.equal(404);
    expect(res.body).to.include({ code: "event_not_found" });
  });

  it("gives the owner of the event with updateOwn a ticket another user owns", async function () {
    const res = await eventTickets(READ_OWN_HOLDER);

    expect(res.status).to.equal(200);
    expect(res.body.map(({ id }) => id)).to.include(FOREIGN_TICKET);
  });

  it("returns the tickets alone, public fields and owner, without permitted users or discounts", async function () {
    const res = await eventTickets(READ_OWN_HOLDER);

    expect(res.status).to.equal(200);
    expect(res.body).to.have.length(1);
    const [ticket] = res.body;
    expect(ticket).to.include({
      id: FOREIGN_TICKET,
      type: "ticket",
      title: "Stehplatz",
      amount: 80,
      isBookable: true,
      ownerUserId: OWNER,
    });
    expect(ticket.priceCategories).to.deep.equal([
      { priceEur: 15, interval: { start: null, end: null } },
    ]);
    expect(ticket).to.not.have.any.keys(
      "permittedUsers",
      "permittedRoles",
      "bookingDiscounts",
      "externalProviders",
      "review",
    );
  });
});

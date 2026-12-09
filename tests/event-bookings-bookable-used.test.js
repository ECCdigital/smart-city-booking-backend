/**
 * The tickets the bookings of an event answer with.
 *
 * `GET /api/:tenant/events/:id/bookings` answers each booking with the
 * copy of its ticket at the time of booking (`bookableItems._bookableUsed`).
 * That copy is stored whole: the member who created the ticket, the
 * permitted persons and roles, the discounts and the configuration of the
 * providers. Whoever may change the event reads the route, also for
 * tickets of other members, so the route answers the copy as the public
 * bookable (`Bookable.exportPublic()`) and no more (ECCdigital/tickets#1308).
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  TENANT,
  ROLE_HOLDER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld, FIXTURE_ID } = require("./helpers/route-world");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const { Booking } = require("../src/commons/entities/booking/booking");

/** The ticket as a booking stores it: whole, with what names persons. */
const storedTicket = () => ({
  id: "ticket-1",
  tenantId: TENANT,
  type: "ticket",
  title: "Eintritt Sommerfest",
  description: "Ein Ticket",
  eventId: FIXTURE_ID,
  amount: 100,
  ownerUserId: "owner@example.org",
  permittedUsers: ["permitted@example.org"],
  permittedRoles: ["role-vip"],
  bookingDiscounts: {
    users: [{ userId: "discounted@example.org", percentage: 50 }],
    roles: [{ roleId: "role-vip", percentage: 20 }],
  },
  externalProviders: [
    { type: "some-provider", config: { apiKey: "secret-key" } },
  ],
  review: { status: "approved", reason: "intern" },
});

const bookingWithTicket = () =>
  new Booking({
    id: "booking-1",
    tenantId: TENANT,
    name: "Erika Mustermann",
    bookableItems: [
      { bookableId: "ticket-1", amount: 2, _bookableUsed: storedTicket() },
    ],
  });

describe("the tickets the bookings of an event answer with", function () {
  this.timeout(20000);

  let h;

  before(async function () {
    h = await installHarness();
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: ROLE_HOLDER,
      bookables: h.bookables,
    });
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  const eventBookings = () =>
    h
      .api()
      .get(`/api/${TENANT}/events/${FIXTURE_ID}/bookings`)
      .set(h.as(ROLE_HOLDER))
      .send();

  it("names no person, role, discount or provider configuration of the ticket", async function () {
    BookingManager.getEventBookings.resolves([bookingWithTicket()]);

    const res = await eventBookings();

    expect(res.status).to.equal(200);
    const used = res.body[0].bookableItems[0]._bookableUsed;
    expect(used).to.not.have.any.keys(
      "ownerUserId",
      "permittedUsers",
      "permittedRoles",
      "bookingDiscounts",
      "externalProviders",
      "review",
    );
  });

  it("keeps the title of the ticket and the item around it", async function () {
    BookingManager.getEventBookings.resolves([bookingWithTicket()]);

    const res = await eventBookings();

    expect(res.status).to.equal(200);
    const item = res.body[0].bookableItems[0];
    expect(item).to.include({ bookableId: "ticket-1", amount: 2 });
    expect(item._bookableUsed).to.include({
      id: "ticket-1",
      title: "Eintritt Sommerfest",
      eventId: FIXTURE_ID,
    });
  });
});

/**
 * `POST /api/:tenant/events` answers 201 with the event it created, so the
 * Admin UI knows its id (ECCdigital/tickets#1313): with its ticket
 * (`withTickets=true`) too.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  TENANT,
  OWNER,
  ROLE_HOLDER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld, FIXTURE_ID } = require("./helpers/route-world");
const EventManager = require("../src/commons/data-managers/event-manager");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const { Event } = require("../src/commons/entities/event/event");

const body = () => ({
  isPublic: false,
  information: {
    name: "Sommerkonzert",
    startDate: "2027-06-21",
    startTime: "19:00",
    endDate: "2027-06-21",
    endTime: "22:00",
    tags: [],
    flags: [],
  },
  eventLocation: { name: "Stadthalle" },
  eventOrganizer: { contactPersonEmailAddress: "orga@example.test" },
});

describe("POST /api/:tenant/events: the created event", function () {
  this.timeout(30000);

  let h;
  let events;
  let tickets;

  before(async function () {
    h = await installHarness({
      bookables: {
        [FIXTURE_ID]: bookable({
          id: FIXTURE_ID,
          title: "Fixture",
          ownerUserId: ROLE_HOLDER,
        }),
      },
    });
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: ROLE_HOLDER,
      bookables: h.bookables,
    });
    EventManager.storeEvent.restore();
    sinon.stub(EventManager, "storeEvent").callsFake(async (entity) => {
      events[entity.id] = new Event({ ...entity });
      return entity;
    });
    BookableManager.storeBookable.restore();
    // The ticket an event is created with lands in the harness's catalogue.
    sinon.stub(BookableManager, "storeBookable").callsFake(async (entity) => {
      h.bookables[entity.id] = bookable({ ...entity });
      tickets.push(entity);
      return entity;
    });
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  beforeEach(function () {
    events = {};
    tickets = [];
  });

  afterEach(function () {
    for (const ticket of tickets) delete h.bookables[ticket.id];
  });

  const create = (query = "") =>
    h
      .api()
      .post(`/api/${TENANT}/events${query}`)
      .timeout({ response: 5000 })
      .set(h.as(OWNER))
      .send(body());

  for (const query of ["", "?withTickets=true"]) {
    it(`answers 201 with the stored event and its id (${query || "no query"})`, async function () {
      const res = await create(query);

      expect(res.status).to.equal(201);
      const [stored] = Object.values(events);
      expect(stored).to.exist;
      expect(res.body.id).to.be.a("string").and.equal(stored.id);
      expect(res.body.tenantId).to.equal(TENANT);
      expect(res.body.information.name).to.equal("Sommerkonzert");
    });
  }

  it("names the event its ticket belongs to", async function () {
    const res = await create("?withTickets=true");

    expect(tickets).to.have.length(1);
    expect(tickets[0].eventId).to.equal(res.body.id);
  });

  it("gives two events of the same name each their own id", async function () {
    const first = await create();
    const second = await create();

    expect(first.body.id).to.not.equal(second.body.id);
    expect(Object.keys(events)).to.have.members([
      first.body.id,
      second.body.id,
    ]);
  });
});

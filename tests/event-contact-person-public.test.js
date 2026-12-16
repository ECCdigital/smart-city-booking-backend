/**
 * The removed contact person of an event over the public interfaces
 * (ECCdigital/tickets#1727): the Admin UI switches `addContactPerson` off
 * and keeps the details, and neither the REST API nor the JSON and HTML
 * interfaces hand them to the public. Those who manage the event still
 * read them, to bring the person back.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  TENANT,
  OWNER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld, offerReads } = require("./helpers/route-world");
const EventManager = require("../src/commons/data-managers/event-manager");
const { Event } = require("../src/commons/entities/event/event");

const EVENT_ID = "concert";
const NAME = "Erika Musterfrau";
const PHONE = "+49 431 123456";
const MAIL = "erika@example.test";
const PORTRAIT = "portrait-1";
const DETAILS = [NAME, PHONE, MAIL, PORTRAIT];

const concert = (addContactPerson) =>
  new Event({
    id: EVENT_ID,
    tenantId: TENANT,
    isPublic: true,
    information: {
      name: "Herbstkonzert",
      startDate: "2099-10-05",
      startTime: "19:30",
      endDate: "2099-10-05",
      endTime: "22:00",
      tags: [],
      flags: [],
    },
    eventLocation: { name: "Stadthalle" },
    eventOrganizer: {
      name: "Kulturamt",
      addContactPerson,
      contactPersonName: NAME,
      contactPersonPhoneNumber: PHONE,
      contactPersonEmailAddress: MAIL,
      contactPersonImage: { source: "media", mediaId: PORTRAIT },
      speakers: [],
    },
  });

describe("the contact person of an event over the public interfaces", function () {
  let h;
  let event;

  before(async function () {
    h = await installHarness();
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: OWNER,
      bookables: h.bookables,
    });
    const reads = offerReads(() => [event], "event");
    for (const [name, read] of [
      ["getEvent", reads.one],
      ["getEvents", reads.many],
    ]) {
      EventManager[name].restore();
      sinon.stub(EventManager, name).callsFake(read);
    }
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  const get = async (path, userId) => {
    const request = h.api().get(path);
    const res = await (userId ? request.set(h.as(userId)) : request);
    expect(res.status, path).to.equal(200);
    return res.text;
  };
  /** The details of the contact person an answer names. */
  const detailsIn = (text) => DETAILS.filter((detail) => text.includes(detail));

  // What each interface shows while the contact person is there. The HTML
  // list has no photo; the HTML detail page does not show the person today,
  // it looks for a misspelled field (`eventOrganzier` in html-engine.js).
  const INTERFACES = [
    { path: `/api/${TENANT}/events`, shows: DETAILS },
    { path: `/api/${TENANT}/events/${EVENT_ID}`, shows: DETAILS },
    { path: `/json/${TENANT}/events`, shows: DETAILS },
    { path: `/json/${TENANT}/events/${EVENT_ID}`, shows: DETAILS },
    { path: `/html/${TENANT}/events`, shows: [NAME, PHONE, MAIL] },
    { path: `/html/${TENANT}/events/${EVENT_ID}`, shows: [] },
  ];

  for (const { path, shows } of INTERFACES) {
    it(`${path} names the organizer without the removed contact person`, async function () {
      event = concert(false);
      const text = await get(path);
      expect(text).to.include("Kulturamt");
      expect(detailsIn(text)).to.deep.equal([]);
    });

    it(`${path} keeps what it shows of a contact person that is there`, async function () {
      event = concert(true);
      expect(detailsIn(await get(path))).to.deep.equal(shows);
    });
  }

  it("still hands the removed contact person to those who manage the event", async function () {
    event = concert(false);
    expect(
      detailsIn(await get(`/api/${TENANT}/events/${EVENT_ID}`, OWNER)),
    ).to.deep.equal(DETAILS);
  });
});

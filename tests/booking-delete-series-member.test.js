/**
 * Deleting one member of a series on its own takes it out of the series,
 * and the series goes once no member is left. A series whose member is
 * gone already (data from before) still goes as a whole. Members deleted
 * at the same time leave the series as they would one after the other.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  TENANT,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");
const GroupBookingManager = require("../src/commons/data-managers/group-booking-manager");

describe("deleting a member of a series on its own", function () {
  this.timeout(20000);
  let h;
  // Requests whose removal from the series waits until this many have
  // arrived, so each has read the series before any is taken out of it.
  let concurrentLeaves;
  let leaving;

  beforeEach(async function () {
    h = await installHarness();
    concurrentLeaves = 0;
    leaving = [];
    sinon
      .stub(GroupBookingManager, "removeBookingFromGroup")
      .callsFake(async (tenantId, groupBookingId, bookingId) => {
        if (concurrentLeaves > 0) {
          await new Promise((resolve) => {
            leaving.push(resolve);
            if (leaving.length === concurrentLeaves) {
              leaving.splice(0).forEach((release) => release());
            }
          });
        }
        const doc = h.groups.get(groupBookingId);
        if (doc) {
          doc.bookingIds = doc.bookingIds.filter((id) => id !== bookingId);
        }
      });
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();
  const deleteBooking = (id) =>
    api().delete(`/api/${TENANT}/bookings/${id}`).set(h.as(ADMIN));
  const deleteGroup = (id) =>
    api().delete(`/api/${TENANT}/group-bookings/${id}`).set(h.as(ADMIN));

  /** A requested series of `slots` slots, a day apart. */
  async function requestedGroup(slots = 2) {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout/group`)
      .set(h.as(CUSTOMER))
      .send({
        bookableItems: [{ bookableId: "room", amount: 1 }],
        bookingAttempts: Array.from({ length: slots }, (_, i) => ({
          timeBegin: TIME_BEGIN + i * DAY,
          timeEnd: TIME_END + i * DAY,
        })),
        name: "Erika Muster",
        mail: CUSTOMER,
        paymentProvider: "giroCockpit",
      });
    expect(res.status).to.equal(200);
    return res.body.data.groupBooking.id;
  }

  it("takes the booking out of its series", async function () {
    const id = await requestedGroup();
    const [first, second] = h.groups.get(id).bookingIds;

    const res = await deleteBooking(first);

    expect(res.status).to.equal(200);
    expect(h.stored(first)).to.not.be.ok;
    expect(h.groups.get(id).bookingIds).to.deep.equal([second]);
  });

  it("lets the series be deleted as a whole afterwards", async function () {
    const id = await requestedGroup();
    const [first, second] = h.groups.get(id).bookingIds;
    expect((await deleteBooking(first)).status).to.equal(200);

    const res = await deleteGroup(id);

    expect(res.status).to.equal(200);
    expect(h.stored(second)).to.not.be.ok;
    expect(h.groups.has(id)).to.equal(false);
  });

  it("removes the series with its last member", async function () {
    const id = await requestedGroup();
    const [first, second] = h.groups.get(id).bookingIds;

    expect((await deleteBooking(first)).status).to.equal(200);
    expect((await deleteBooking(second)).status).to.equal(200);

    expect(h.groups.has(id)).to.equal(false);
  });

  it("removes the series when its last members are deleted at the same time", async function () {
    const id = await requestedGroup();
    const [first, second] = h.groups.get(id).bookingIds;
    concurrentLeaves = 2;

    const results = await Promise.all([
      deleteBooking(first),
      deleteBooking(second),
    ]);

    expect(results.map((res) => res.status)).to.deep.equal([200, 200]);
    expect(h.groups.has(id)).to.equal(false);
  });

  it("keeps the series with the member not deleted when two go at the same time", async function () {
    const id = await requestedGroup(3);
    const [first, second, third] = h.groups.get(id).bookingIds;
    concurrentLeaves = 2;

    const results = await Promise.all([
      deleteBooking(first),
      deleteBooking(second),
    ]);

    expect(results.map((res) => res.status)).to.deep.equal([200, 200]);
    expect(h.groups.get(id).bookingIds).to.deep.equal([third]);
  });

  it("deletes a series whose member is gone already", async function () {
    const id = await requestedGroup();
    const [first, second] = h.groups.get(id).bookingIds;
    h.groups.get(id).bookingIds = ["missing-booking", first, second];

    const res = await deleteGroup(id);

    expect(res.status).to.equal(200);
    expect(h.stored(first)).to.not.be.ok;
    expect(h.stored(second)).to.not.be.ok;
    expect(h.groups.has(id)).to.equal(false);
  });
});

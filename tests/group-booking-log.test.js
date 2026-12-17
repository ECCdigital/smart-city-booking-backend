/**
 * The log lines of the three reads of group bookings (ECCdigital/tickets#1732):
 * who reads stands as `user_hash` in the line, never as the account's id,
 * which is a mail address. Without `LOG_HASH_SECRET` the line names nobody.
 */

const { createHmac } = require("node:crypto");
const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  TENANT,
  ADMIN,
} = require("./helpers/booking-lifecycle-harness");
const { captureLogLines } = require("./helpers/log-lines");
const GroupBookingManager = require("../src/commons/data-managers/group-booking-manager");

const SECRET = "group-booking-log-hash-secret";
const GROUP_ID = "G-LOG";

/** The hash of an address as the spec defines it, computed here on its own. */
const hashOf = (address) =>
  createHmac("sha256", SECRET)
    .update(address.trim().toLowerCase())
    .digest("hex");

describe("log lines of the group booking reads", function () {
  let h;
  let log;
  let bookingId;
  let secretBefore;

  beforeEach(async function () {
    secretBefore = process.env.LOG_HASH_SECRET;
    process.env.LOG_HASH_SECRET = SECRET;
    log = captureLogLines();
    h = await installHarness();
    ({ id: bookingId } = await h.manualBooking("room"));
    const group = await GroupBookingManager.storeGroupBooking({
      id: GROUP_ID,
      tenantId: TENANT,
      bookingIds: [bookingId],
      assignedUserId: ADMIN,
      mail: ADMIN,
    });
    sinon.stub(GroupBookingManager, "getGroupBookings").resolves([group]);
    log.lines.length = 0; // the booking made above, not the read under test
  });

  afterEach(async function () {
    if (secretBefore === undefined) delete process.env.LOG_HASH_SECRET;
    else process.env.LOG_HASH_SECRET = secretBefore;
    sinon.restore();
    await h.close();
    log.stop(); // fails on a mail address in any line
  });

  const ROUTES = [
    {
      route: "GET /group-bookings",
      path: () => "",
      msg: "Group bookings retrieved successfully",
      idOf: (body) => body[0].id,
    },
    {
      route: "GET /group-bookings/:id",
      path: () => `/${GROUP_ID}`,
      msg: "Group booking retrieved successfully",
      idOf: (body) => body.id,
    },
    {
      route: "GET /group-bookings/booking/:bookingId",
      path: () => `/booking/${bookingId}`,
      msg: "Group booking retrieved successfully",
      idOf: (body) => body.id,
    },
  ];

  for (const { route, path, msg, idOf } of ROUTES) {
    describe(route, function () {
      const read = () =>
        h.api().get(`/api/${TENANT}/group-bookings${path()}`).set(h.as(ADMIN));

      it("names who reads as user_hash, not by the address", async function () {
        const res = await read();

        expect(res.status).to.equal(200);
        expect(idOf(res.body)).to.equal(GROUP_ID);
        const lines = log.lines.filter((line) => line.msg === msg);
        expect(lines).to.have.length(1);
        expect(lines[0]).to.include({
          tenant_id: TENANT,
          user_hash: hashOf(ADMIN),
        });
        expect(JSON.stringify(log.lines)).not.to.include(ADMIN);
      });

      it("names nobody without LOG_HASH_SECRET, and answers", async function () {
        delete process.env.LOG_HASH_SECRET;

        const res = await read();

        expect(res.status).to.equal(200);
        expect(idOf(res.body)).to.equal(GROUP_ID);
        const lines = log.lines.filter((line) => line.msg === msg);
        expect(lines).to.have.length(1);
        expect(lines[0]).not.to.have.property("user_hash");
        expect(JSON.stringify(log.lines)).not.to.include(ADMIN);
      });
    });
  }
});

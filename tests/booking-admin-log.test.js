/**
 * The interventions of the administration in the log (ECCdigital/tickets#1449):
 * a transition it sets off names the staff member as `actor_hash`, beside it
 * `booking.delete`, `booking.refund_state` and `document.issue` stand in the
 * life of a booking. The controllers write no lines of their own before a
 * transition, and free text - the reason of a cancellation - stands in no
 * line. Runs on the lifecycle harness: the real routers, controllers and
 * lifecycle over an in-memory store.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  checkoutBody,
  TENANT,
  ADMIN,
  CUSTOMER,
} = require("./helpers/booking-lifecycle-harness");
const { personHash } = require("../src/middleware/log-hash");
const { captureLogLines } = require("./helpers/log-lines");

const REASON = "Der Saal wird renoviert, bitte entschuldigen Sie";

describe("the administration's interventions in the log", function () {
  let h;
  let log;
  let clock;
  let keyBefore;

  beforeEach(async function () {
    keyBefore = process.env.LOG_HASH_SECRET;
    process.env.LOG_HASH_SECRET = "admin-log-test-key";
    h = await installHarness();
    clock = sinon.useFakeTimers({
      now: Date.UTC(2027, 0, 15, 9),
      toFake: ["Date"],
    });
  });

  afterEach(async function () {
    clock.restore();
    sinon.restore();
    await h.close();
    if (keyBefore === undefined) delete process.env.LOG_HASH_SECRET;
    else process.env.LOG_HASH_SECRET = keyBefore;
    const caught = log;
    log = undefined;
    caught?.stop();
  });

  const api = () => h.api();
  const linesOf = (...events) =>
    log.lines.filter((line) => events.includes(line.log_event));

  async function checkout() {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody("auto-room"));
    expect(res.status).to.equal(200);
    return res.body.data.booking.id;
  }

  async function paidBooking() {
    const id = await checkout();
    const paid = await api()
      .post(`/api/${TENANT}/bookings/${id}/pay`)
      .set(h.as(ADMIN))
      .send({});
    expect(paid.status).to.equal(200);
    return id;
  }

  it("a rejection with a reason text names trigger admin and the staff member, never the text", async function () {
    const id = await paidBooking();
    log = captureLogLines();

    const res = await api()
      .post(`/api/${TENANT}/bookings/${id}/reject`)
      .set(h.as(ADMIN))
      .send({ reason: REASON });
    expect(res.status).to.equal(200);

    const [transition, ...rest] = linesOf("booking.transition");
    expect(rest).to.deep.equal([]);
    expect(transition).to.include({
      booking_id: id,
      transition: "cancel",
      trigger: "admin",
      actor_hash: personHash(ADMIN),
      state_from: "confirmed",
      state_to: "cancelled",
      result: "ok",
    });
    expect(transition).to.not.have.property("user_hash");
    expect(JSON.stringify(log.lines)).to.not.include("renoviert");
  });

  it("the controller writes no line of its own before a transition", async function () {
    const id = await checkout();
    log = captureLogLines();

    await api()
      .post(`/api/${TENANT}/bookings/${id}/reject`)
      .set(h.as(ADMIN))
      .send({ reason: REASON });

    expect(
      log.lines.filter((line) => line.component === "booking-controller.js"),
    ).to.deep.equal([]);
  });

  it("a deletion writes booking.delete with the staff member", async function () {
    const id = await checkout();
    log = captureLogLines();

    const res = await api()
      .delete(`/api/${TENANT}/bookings/${id}`)
      .set(h.as(ADMIN));
    expect(res.status).to.equal(200);

    expect(linesOf("booking.delete")).to.have.length(1);
    expect(linesOf("booking.delete")[0]).to.include({
      level: 30,
      tenant_id: TENANT,
      booking_id: id,
      actor_hash: personHash(ADMIN),
      result: "ok",
    });
  });

  it("setting the refund state writes booking.refund_state with the state and the staff member", async function () {
    const id = await paidBooking();
    await api()
      .post(`/api/${TENANT}/bookings/${id}/reject`)
      .set(h.as(ADMIN))
      .send({});
    log = captureLogLines();

    const res = await api()
      .put(`/api/${TENANT}/bookings/${id}/refund-state`)
      .set(h.as(ADMIN))
      .send({ refundState: "completed" });
    expect(res.status).to.equal(200);

    expect(linesOf("booking.refund_state")).to.have.length(1);
    expect(linesOf("booking.refund_state")[0]).to.include({
      booking_id: id,
      refund_state: "completed",
      actor_hash: personHash(ADMIN),
      result: "ok",
    });
  });

  it("a reprint of the receipt writes document.issue with its number and the staff member", async function () {
    const id = await paidBooking();
    log = captureLogLines();

    const res = await api()
      .post(`/api/${TENANT}/bookings/${id}/receipt`)
      .set(h.as(ADMIN))
      .send({});
    expect(res.status).to.equal(200);

    expect(linesOf("document.issue")).to.have.length(1);
    const [line] = linesOf("document.issue");
    expect(line).to.include({
      booking_id: id,
      actor_hash: personHash(ADMIN),
      result: "ok",
    });
    expect(line.document_number).to.be.a("string").and.match(/-2$/);
  });
});

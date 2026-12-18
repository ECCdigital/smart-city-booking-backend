/**
 * The actions of a workflow column (ECCdigital/tickets#1678): a booking
 * moved into it sets them off one after the other, and one that fails is a
 * log line, never an unhandled rejection - that ends the process for every
 * tenant of the instance. Driven through `WorkflowService.updateTask` with
 * the real booking lifecycle over the harness' in-memory store.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  checkoutBody,
  stateOf,
  TENANT,
  CUSTOMER,
} = require("./helpers/booking-lifecycle-harness");
const { captureLogLines } = require("./helpers/log-lines");
const WorkflowManager = require("../src/commons/data-managers/workflow-manager");
const WorkflowService = require("../src/commons/services/workflow/workflow-service");

const ERROR = 50;
const COLUMN = "column-1";

const status = (...bookingStatus) => ({ type: "bookingStatus", bookingStatus });

describe("workflow: the actions of a column", function () {
  let h;
  let log;
  let unhandled;
  let mochaListeners;

  const onUnhandled = (reason) => unhandled.push(reason);

  beforeEach(async function () {
    h = await installHarness();
    log = captureLogLines();
    unhandled = [];
    // Mocha ends the run on an unhandled rejection; here it is the finding.
    mochaListeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", onUnhandled);
  });

  afterEach(async function () {
    process.removeListener("unhandledRejection", onUnhandled);
    mochaListeners.forEach((l) => process.on("unhandledRejection", l));
    sinon.restore();
    await h.close();
    log.stop();
  });

  /** A customer's booking: `room` is requested, `auto-room` confirmed and unpaid. */
  async function book(bookableId) {
    const res = await h
      .api()
      .post(`/api/v2/${TENANT}/checkout`)
      .set(h.as(CUSTOMER))
      .send(checkoutBody(bookableId));
    expect(res.status).to.equal(200);
    h.clearEffects();
    return res.body.data.booking.id;
  }

  /** The tenant's workflow: a column with `actions` beside one without. */
  function columnWith(...actions) {
    const workflow = {
      id: "workflow-1",
      active: true,
      states: [
        { id: "column-0", name: "Neu", actions: [], tasks: [] },
        { id: COLUMN, name: "Zugesagt", actions, tasks: [] },
      ],
      archive: [],
      eventStateMapping: { onCommit: COLUMN },
    };
    WorkflowManager.getWorkflow.callsFake(async () => workflow);
    sinon.stub(WorkflowManager, "updateTasks").resolves();
    sinon.stub(WorkflowManager, "removeTaskFromArchive").resolves();
    return workflow;
  }

  /** Moves the booking into the column and lets open rejections surface. */
  async function moveIntoColumn(bookingId) {
    await WorkflowService.updateTask(TENANT, bookingId, COLUMN, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const failedActions = () =>
    log.lines.filter((line) => line.log_event === "workflow.action");

  it("paid for a requested booking is refused: the booking stays requested and the log names the refusal", async function () {
    columnWith(status("paid"));
    const id = await book("room");

    await moveIntoColumn(id);

    expect(unhandled).to.deep.equal([]);
    expect(stateOf(h.stored(id))).to.equal("requested");
    expect(failedActions()).to.have.length(1);
    expect(failedActions()[0]).to.include({
      level: ERROR,
      tenant_id: TENANT,
      booking_id: id,
      action_type: "bookingStatus",
      result: "failed",
      err_code: "invalid_transition",
    });
  });

  it("confirm, then paid: a requested booking with a price ends up confirmed and paid", async function () {
    columnWith(status("commit"), status("paid"));
    const id = await book("room");

    await moveIntoColumn(id);

    expect(unhandled).to.deep.equal([]);
    expect(stateOf(h.stored(id))).to.equal("confirmed");
    expect(failedActions()).to.deep.equal([]);
  });

  it("the actions run the same for a card that comes from another column", async function () {
    const workflow = columnWith(status("paid"), status("commit"));
    const id = await book("room");
    workflow.states[0].tasks.push({ id, added: null });

    await moveIntoColumn(id);

    expect(unhandled).to.deep.equal([]);
    expect(workflow.states[1].tasks.map((task) => task.id)).to.deep.equal([id]);
    expect(stateOf(h.stored(id))).to.equal("payment_due");
    expect(failedActions().map((line) => line.err_code)).to.deep.equal([
      "invalid_transition",
    ]);
  });

  it("confirm for a confirmed booking is refused: the state stays and nothing is sent", async function () {
    columnWith(status("commit"));
    const id = await book("auto-room");
    const before = stateOf(h.stored(id));

    await moveIntoColumn(id);

    expect(unhandled).to.deep.equal([]);
    expect(before).to.equal("payment_due");
    expect(stateOf(h.stored(id))).to.equal("payment_due");
    expect(h.takeEffects()).to.deep.equal([]);
    expect(failedActions().map((line) => line.err_code)).to.deep.equal([
      "invalid_transition",
    ]);
  });

  it("a mail that cannot be sent does not keep the confirmation after it from running", async function () {
    columnWith(
      { type: "email", receiverType: "user", sendTo: ["staff@example.test"] },
      status("commit"),
    );
    const id = await book("room");
    h.failing.add("mail.WORKFLOW_NOTIFICATION");

    await moveIntoColumn(id);

    expect(unhandled).to.deep.equal([]);
    expect(stateOf(h.stored(id))).to.equal("payment_due");
    expect(failedActions()).to.have.length(1);
    expect(failedActions()[0]).to.include({
      level: ERROR,
      tenant_id: TENANT,
      booking_id: id,
      action_type: "email",
      result: "failed",
    });
  });

  it("a workflow event of the lifecycle, whose mail cannot be sent, stays without an unhandled rejection", async function () {
    columnWith({
      type: "email",
      receiverType: "user",
      sendTo: ["staff@example.test"],
    });
    const id = await book("room");
    h.failing.add("mail.WORKFLOW_NOTIFICATION");
    WorkflowService.handleWorkflowEvent.restore();

    await WorkflowService.handleWorkflowEvent(TENANT, id, "onCommit", true);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(unhandled).to.deep.equal([]);
    expect(failedActions().map((line) => line.action_type)).to.deep.equal([
      "email",
    ]);
  });
});

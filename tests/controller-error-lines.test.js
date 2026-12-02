/**
 * A handler that answers an error itself hands it to the request line
 * (ECCdigital/tickets#1447): the problem stands in that one line, a 5xx on
 * error with the error's message and stack, a 4xx on info with its
 * `err_code`. The answer to the client stays as it was. The controllers
 * run for real behind the request logger, their managers stubbed.
 */

const { expect } = require("chai");
const express = require("express");
const sinon = require("sinon");
const supertest = require("supertest");

const { requestContext, requestLogger } = require("../src/middleware/logger");
const { errorHandler } = require("../src/middleware/error-handler");
const { NotFoundError } = require("../src/errors/BaseError");
const EventController = require("../src/platform/api/controllers/event-controller");
const UserController = require("../src/platform/api/controllers/user-controller");
const EventManager = require("../src/commons/data-managers/event-manager");
const EventService = require("../src/commons/services/event-service");
const MediaReferenceGuard = require("../src/commons/services/media/media-reference-guard");
const UserManager = require("../src/commons/data-managers/user-manager");
const { captureLogLines } = require("./helpers/log-lines");

const TENANT = "amt";
const STAFF = "erika@example.test";

/** An app wired like `server.js`, the signed-in staff member on `req.user`. */
function app(mount) {
  const a = express();
  a.use((req, res, next) => res.set("Connection", "close") && next());
  a.use(requestContext);
  a.use(requestLogger);
  a.use(express.json());
  a.use((req, res, next) => {
    req.user = { id: STAFF };
    next();
  });
  const tenantRouter = express.Router({ mergeParams: true });
  mount(tenantRouter);
  a.use("/api/:tenant", tenantRouter);
  a.use(errorHandler);
  return a;
}

describe("errors a controller answers itself", function () {
  let log;
  let savedEnv;

  beforeEach(function () {
    savedEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    log = captureLogLines();
  });

  afterEach(function () {
    sinon.restore();
    log.stop();
    if (savedEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedEnv;
  });

  const createEvent = () =>
    supertest(
      app((router) => router.post("/events", EventController.createEvent)),
    )
      .post(`/api/${TENANT}/events`)
      .send({ id: "ev-1", isPublic: false });

  it("writes a 500 in one line on error with the error, the answer unchanged", async function () {
    sinon.stub(EventManager, "checkPublicEventCount").resolves(true);
    sinon.stub(MediaReferenceGuard, "assertEventStorable").resolves();
    sinon
      .stub(EventService, "createEvent")
      .rejects(new TypeError("Cannot read properties of undefined"));

    const res = await createEvent();

    expect(res.status).to.equal(500);
    expect(res.text).to.equal("could not create event");
    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 50,
      log_event: "http.request",
      http_status: 500,
      tenant_id: TENANT,
      err_code: "internal_error",
      err_message: "Cannot read properties of undefined",
    });
    expect(log.lines[0].err_stack).to.match(/^TypeError: /);
  });

  it("writes a 4xx it answers by hand in the request line with its err_code", async function () {
    sinon.stub(EventManager, "checkPublicEventCount").resolves(true);
    sinon
      .stub(MediaReferenceGuard, "assertEventStorable")
      .rejects(new NotFoundError("media_not_found", { id: "m-1" }));

    const res = await createEvent();

    expect(res.status).to.equal(404);
    expect(res.body).to.deep.equal({
      error: "NotFoundError",
      code: "media_not_found",
      statusCode: 404,
      params: { id: "m-1" },
    });
    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 30,
      log_event: "http.request",
      http_status: 404,
      err_code: "media_not_found",
    });
  });

  it("writes the 500 of a read in its request line only", async function () {
    sinon.stub(UserManager, "getUsers").rejects(new Error("Lost the database"));

    const res = await supertest(
      app((router) => router.get("/users", UserController.getUsers)),
    ).get(`/api/${TENANT}/users`);

    expect(res.status).to.equal(500);
    expect(res.text).to.equal("Could not get Users");
    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 50,
      log_event: "http.request",
      err_message: "Lost the database",
    });
  });
});

const { EventEmitter } = require("events");
const { expect } = require("chai");
const sinon = require("sinon");
const bunyan = require("bunyan");

const express = require("express");
const { MongoServerError } = require("mongodb");
const mongoose = require("mongoose");
const { AxiosError } = require("axios");
const supertest = require("supertest");

const {
  fatalListener,
  requestContext,
  requestLogger,
  startHeartbeat,
} = require("../src/middleware/logger");
const { errorHandler } = require("../src/middleware/error-handler");
const { asyncRouter } = require("../src/middleware/async-router");
const { BadRequestError, NotFoundError } = require("../src/errors/BaseError");
const ApiResponse = require("../src/commons/utilities/api-response");
const { captureLogLines } = require("./helpers/log-lines");

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"];
const TENANT = "tenant-a";

/** A request the way express hands it to the middleware. */
function request({ method = "GET", url, body, headers = {} }) {
  const [path, search] = url.split("?");
  return {
    method,
    url,
    originalUrl: url,
    path,
    baseUrl: "",
    query: Object.fromEntries(new URLSearchParams(search || "")),
    params: {},
    headers: { host: "api.example.test", ...headers },
    ip: "203.0.113.7",
    body,
  };
}

/** A response that finishes with `status` when told to. */
function response() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.finish = (status) => {
    res.statusCode = status;
    res.emit("finish");
  };
  return res;
}

/** Every line any bunyan logger writes, with its fields and its `msg`. */
function captureLines() {
  const lines = [];
  for (const level of LEVELS) {
    sinon.stub(bunyan.prototype, level).callsFake(function (...args) {
      const [fields, msg] = typeof args[0] === "object" ? args : [{}, args[0]];
      lines.push({ level, ...this.fields, ...fields, msg });
    });
  }
  return lines;
}

/**
 * An app wired like `server.js`: request context, request logger, the
 * routes of a tenant under `/api/:tenant`, the error handler last. `routes`
 * adds the handlers to the tenant router.
 */
function appWith(routes) {
  const app = express();
  // No keep-alive: a pooled socket of a test before would reach its app.
  app.use((req, res, next) => res.set("Connection", "close") && next());
  app.use(requestContext);
  app.use(requestLogger);
  app.use(express.json());
  const tenantRouter = asyncRouter();
  routes(tenantRouter);
  app.use("/api/:tenant", tenantRouter);
  app.use(errorHandler);
  return app;
}

describe("request lines of the REST API", function () {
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

  it("writes no line for a successful GET of a list in 50 ms", async function () {
    const app = appWith((router) =>
      router.get("/bookings", (req, res) => res.status(200).json([])),
    );

    await supertest(app).get(`/api/${TENANT}/bookings`).expect(200);

    expect(log.lines).to.deep.equal([]);
  });

  it("writes one http.request line on info for a GET that takes 2.5 s", async function () {
    const clock = sinon.useFakeTimers({ toFake: ["performance"] });
    const app = appWith((router) =>
      router.get("/bookings/:id", (req, res) => {
        clock.tick(2500);
        res.status(200).json({});
      }),
    );

    await supertest(app).get(`/api/${TENANT}/bookings/b-17?x=1`).expect(200);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 30,
      log_event: "http.request",
      http_method: "GET",
      http_route: "/api/:tenant/bookings/:id",
      http_status: 200,
      duration_ms: 2500,
    });
    expect(log.lines[0]).not.to.have.property("err_code");
  });

  it("writes one http.request line on info without err_code for a POST with 201", async function () {
    const app = appWith((router) =>
      router.post("/bookings", (req, res) => res.status(201).json({})),
    );

    await supertest(app)
      .post(`/api/${TENANT}/bookings`)
      .send({ name: "Erika Mustermann", mail: "erika@example.test" })
      .expect(201);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 30,
      log_event: "http.request",
      http_method: "POST",
      http_route: "/api/:tenant/bookings",
      http_status: 201,
    });
    expect(log.lines[0]).not.to.have.property("err_code");
    expect(JSON.stringify(log.lines)).not.to.match(/Mustermann/);
  });

  it("writes only the request line on info with the code of a NotFoundError", async function () {
    const app = appWith((router) =>
      router.get("/bookings/:id", async () => {
        throw new NotFoundError("booking_not_found", { id: "b-404" });
      }),
    );

    const res = await supertest(app).get(`/api/${TENANT}/bookings/b-404`);

    expect(res.status).to.equal(404);
    expect(res.body).to.deep.equal({
      error: "NotFoundError",
      code: "booking_not_found",
      statusCode: 404,
      params: { id: "b-404" },
    });
    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 30,
      log_event: "http.request",
      http_route: "/api/:tenant/bookings/:id",
      http_status: 404,
      err_code: "booking_not_found",
    });
    expect(log.lines[0]).not.to.have.property("err_stack");
  });

  it("writes exactly one line on error with internal_error, route and stack for an unknown error", async function () {
    const app = appWith((router) =>
      router.post("/bookings/:id/confirm", async () => {
        throw new TypeError("Cannot read properties of undefined");
      }),
    );

    const res = await supertest(app).post(
      `/api/${TENANT}/bookings/b-17/confirm`,
    );

    expect(res.status).to.equal(500);
    expect(res.body).to.deep.equal({
      error: "InternalError",
      code: "internal_error",
      statusCode: 500,
    });
    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 50,
      log_event: "http.request",
      http_method: "POST",
      http_route: "/api/:tenant/bookings/:id/confirm",
      http_status: 500,
      err_code: "internal_error",
      err_message: "Cannot read properties of undefined",
    });
    expect(log.lines[0].err_stack).to.match(
      /^TypeError: Cannot read properties of undefined \| at /,
    );
  });

  it("names a save that fails with E11000 on a mail address by its own code, without the address", async function () {
    const app = appWith((router) =>
      router.post("/users", async () => {
        throw new MongoServerError({
          message:
            'E11000 duplicate key error collection: biletado.users index: mail_1 dup key: { mail: "erika@example.test" }',
          code: 11000,
          keyPattern: { mail: 1 },
          keyValue: { mail: "erika@example.test" },
        });
      }),
    );

    const res = await supertest(app).post(`/api/${TENANT}/users`);

    expect(res.status).to.equal(500);
    expect(res.body.code).to.equal("internal_error");
    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 50,
      http_route: "/api/:tenant/users",
      err_code: "duplicate_key",
      err_message: "Duplicate key on mail",
    });
    expect(log.lines[0].err_stack).to.match(/ \| at /);
    expect(JSON.stringify(log.lines)).not.to.match(/erika/);
  });

  it("names a Mongoose validation error by its own code, without the value", async function () {
    const Contact = mongoose.model(
      "RequestLineContact",
      new mongoose.Schema({ mail: { type: String, match: /^[^@]+$/ } }),
    );
    const app = appWith((router) =>
      router.post("/contacts", async () => {
        throw new Contact({ mail: "erika@example.test" }).validateSync();
      }),
    );

    await supertest(app).post(`/api/${TENANT}/contacts`).expect(500);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 50,
      err_code: "document_invalid",
      err_message: "Document invalid at mail",
    });
    expect(JSON.stringify(log.lines)).not.to.match(/erika/);
  });

  it("names a failed axios call by its own code, without its URL", async function () {
    const app = appWith((router) =>
      router.post("/payments", async () => {
        throw new AxiosError(
          "Request failed with status code 502",
          "ERR_BAD_RESPONSE",
          {
            method: "post",
            url: "https://pay.example.test/api/pay?mail=erika@example.test",
          },
          null,
          { status: 502 },
        );
      }),
    );

    await supertest(app).post(`/api/${TENANT}/payments`).expect(500);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 50,
      err_code: "upstream_request_failed",
      err_message: "POST pay.example.test failed with status 502",
    });
    expect(JSON.stringify(log.lines)).not.to.match(/erika|\/api\/pay/);
  });

  it("names the error a handler answers itself with ApiResponse.fail", async function () {
    const app = appWith((router) =>
      router.put("/bookings/:id", (req, res) =>
        ApiResponse.fail(res, new BadRequestError("booking_dates_invalid")),
      ),
    );

    await supertest(app).put(`/api/${TENANT}/bookings/b-17`).expect(400);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 30,
      http_status: 400,
      err_code: "booking_dates_invalid",
    });
  });

  it("names the params of nested routers in the route, never their values", async function () {
    const app = appWith((router) => {
      const uploads = asyncRouter();
      uploads.delete("/:uploadId", (req, res) => res.status(204).end());
      router.use("/bookings/:id/customer-uploads", uploads);
    });

    await supertest(app)
      .delete(`/api/${TENANT}/bookings/b-17/customer-uploads/u-3`)
      .expect(204);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0].http_route).to.equal(
      "/api/:tenant/bookings/:id/customer-uploads/:uploadId",
    );
    expect(JSON.stringify(log.lines)).not.to.match(/b-17|u-3/);
  });

  it("names the tenant of the route in tenant_id", async function () {
    const app = appWith((router) => {
      router.post("/bookings", (req, res) => res.status(201).json({}));
      router.get("/bookings/:id", (req, res) => res.sendStatus(404));
    });
    app.post("/api/instance/media", (req, res) => res.status(201).json({}));

    await supertest(app).post(`/api/${TENANT}/bookings`).expect(201);
    await supertest(app).get(`/api/${TENANT}/bookings/b-17`).expect(404);
    await supertest(app).post("/api/instance/media").expect(201);

    expect(log.lines.map((line) => line.tenant_id)).to.deep.equal([
      TENANT,
      TENANT,
      undefined,
    ]);
  });

  it("writes a request no route answers under the route unmatched", async function () {
    const app = appWith(() => {});

    await supertest(app).post(`/api/${TENANT}/nowhere/b-17`).expect(404);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      http_route: "unmatched",
      http_status: 404,
    });
  });

  it("writes a 500 a handler answers itself on error with internal_error", async function () {
    const app = appWith((router) =>
      router.get("/bookings", (req, res) => res.status(500).send("failed")),
    );

    await supertest(app).get(`/api/${TENANT}/bookings`).expect(500);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0]).to.include({
      level: 50,
      http_status: 500,
      err_code: "internal_error",
    });
  });

  for (const url of ["/healthz/ready", "/healthz/live"]) {
    it(`writes nothing for the healthcheck ${url}, even when it fails`, async function () {
      const app = appWith(() => {});
      app.get(url, (req, res) => res.status(503).json({}));

      await supertest(app).get(url).expect(503);

      expect(log.lines).to.deep.equal([]);
    });
  }

  it("writes a tile by the template of its route, not its coordinates", async function () {
    const app = appWith((router) =>
      router.get("/geo/tiles/:z/:x/:y", (req, res) => res.sendStatus(404)),
    );

    await supertest(app).get(`/api/${TENANT}/geo/tiles/12/2176/1420`);

    expect(log.lines).to.have.length(1);
    expect(log.lines[0].http_route).to.equal("/api/:tenant/geo/tiles/:z/:x/:y");
    expect(JSON.stringify(log.lines)).not.to.match(/2176|1420/);
  });

  it("writes a geo search without its query: the search text is nowhere", async function () {
    const app = appWith((router) =>
      router.get("/geo/search", (req, res) => res.sendStatus(502)),
    );

    await supertest(app).get(
      `/api/${TENANT}/geo/search?q=Geheimweg%207&lat=48.13719`,
    );

    expect(log.lines).to.have.length(1);
    expect(log.lines[0].http_route).to.equal("/api/:tenant/geo/search");
    expect(JSON.stringify(log.lines)).not.to.match(/Geheimweg|48\.13719/);
  });
});

describe("requestLogger in development", function () {
  let lines;
  let savedEnv;

  beforeEach(function () {
    savedEnv = process.env.NODE_ENV;
    lines = captureLines();
  });

  afterEach(function () {
    sinon.restore();
    if (savedEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedEnv;
  });

  for (const env of ["development", "dev"]) {
    it(`logs in full when the request comes in with NODE_ENV=${env}, without IP or user agent`, function () {
      process.env.NODE_ENV = env;

      requestLogger(
        request({
          method: "POST",
          url: `/api/${TENANT}/checkout?step=2`,
          body: { name: "Erika Mustermann", password: "hunter2" },
          headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64)" },
        }),
        response(),
        () => {},
      );

      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({ method: "POST" });
      expect(JSON.stringify(lines[0])).not.to.match(/203\.0\.113\.7|Mozilla/);
      expect(lines[0].query).to.deep.equal({ step: "2" });
      expect(lines[0].body).to.deep.equal({
        name: "Erika Mustermann",
        password: "[REDACTED]",
      });
      expect(lines[0].headers).to.include({ host: "api.example.test" });
    });
  }
});

describe("startHeartbeat", function () {
  const MINUTE = 60 * 1000;
  let lines;
  let clock;
  let heartbeat;

  beforeEach(function () {
    clock = sinon.useFakeTimers();
    lines = captureLines();
  });

  afterEach(function () {
    clearInterval(heartbeat);
    sinon.restore();
  });

  const beats = () =>
    lines.filter((l) => l.component === "Heartbeat" && l.msg === "heartbeat");

  it("logs one heartbeat line every 15 minutes", function () {
    heartbeat = startHeartbeat();

    clock.tick(15 * MINUTE - 1);
    expect(beats()).to.have.length(0);
    clock.tick(1);
    expect(beats()).to.have.length(1);
    expect(beats()[0].level).to.equal("info");
    clock.tick(15 * MINUTE);
    expect(beats()).to.have.length(2);
    expect(lines).to.have.length(2);
  });

  it("does not keep the process alive", function () {
    heartbeat = startHeartbeat();

    expect(heartbeat.hasRef()).to.equal(false);
  });
});

describe("fatalListener", function () {
  let log;

  beforeEach(function () {
    log = captureLogLines();
  });

  afterEach(function () {
    log.stop();
  });

  for (const event of ["uncaughtException", "unhandledRejection"]) {
    it(`writes one line on fatal for ${event}, then shuts down`, function () {
      const shutdown = sinon.spy();

      fatalListener(event, shutdown)(new Error("Lost the database"));

      expect(log.lines).to.have.length(1);
      expect(log.lines[0]).to.include({
        level: 60,
        log_event: "process.crash",
        err_code: "internal_error",
        err_message: "Lost the database",
      });
      expect(log.lines[0].err_stack).to.match(/^Error: Lost the database/);
      expect(shutdown.calledOnceWithExactly(event)).to.equal(true);
    });
  }
});

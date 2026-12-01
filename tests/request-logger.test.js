const { EventEmitter } = require("events");
const { expect } = require("chai");
const sinon = require("sinon");
const bunyan = require("bunyan");

const { requestLogger, startHeartbeat } = require("../src/middleware/logger");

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

describe("requestLogger", function () {
  let lines;
  let clock;
  let savedEnv;

  beforeEach(function () {
    savedEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    clock = sinon.useFakeTimers();
    lines = captureLines();
  });

  afterEach(function () {
    sinon.restore();
    if (savedEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedEnv;
  });

  /** Runs a request through the middleware and finishes it after `ms`. */
  function serve(req, { status = 200, ms = 42 } = {}) {
    const res = response();
    let passedOn = false;
    requestLogger(req, res, () => (passedOn = true));
    expect(passedOn).to.equal(true);
    clock.tick(ms);
    res.finish(status);
    return res;
  }

  describe("without NODE_ENV", function () {
    it("logs one short line: method, path without query, status and duration", function () {
      serve(request({ url: "/api/instances/public?x=1" }), { ms: 42 });

      expect(lines).to.have.length(1);
      const [line] = lines;
      expect(line).to.include({
        method: "GET",
        path: "/api/instances/public",
        status: 200,
        durationMs: 42,
      });
      expect(line).not.to.have.any.keys(
        "headers",
        "ip",
        "query",
        "params",
        "body",
        "url",
        "originalUrl",
      );
    });

    for (const url of ["/healthz/ready", "/healthz/live"]) {
      it(`logs nothing for the healthcheck ${url}`, function () {
        serve(request({ url }));

        expect(lines).to.deep.equal([]);
      });
    }

    it("logs a tile by the pattern of its route, not its coordinates", function () {
      serve(request({ url: `/api/v2/${TENANT}/geo/tiles/12/2176/1420` }));

      expect(lines).to.have.length(1);
      expect(lines[0].path).to.equal(`/api/v2/${TENANT}/geo/tiles/:z/:x/:y`);
      expect(JSON.stringify(lines)).not.to.match(/2176|1420/);
    });

    it("logs a geo search without its query: the search text is nowhere", function () {
      serve(
        request({
          url: `/api/v2/${TENANT}/geo/search?q=Geheimweg%207&lat=48.13719`,
        }),
      );

      expect(lines).to.have.length(1);
      expect(lines[0].path).to.equal(`/api/v2/${TENANT}/geo/search`);
      expect(JSON.stringify(lines)).not.to.match(/Geheimweg|48\.13719/);
    });

    it("logs the status 500 of a request that failed", function () {
      serve(request({ url: `/api/${TENANT}/bookings` }), { status: 500 });

      expect(lines).to.have.length(1);
      expect(lines[0].status).to.equal(500);
    });

    it("logs nothing before the response has finished", function () {
      requestLogger(
        request({ url: "/api/instances/public" }),
        response(),
        () => {},
      );

      expect(lines).to.deep.equal([]);
    });
  });

  describe("with NODE_ENV=production", function () {
    beforeEach(function () {
      process.env.NODE_ENV = "production";
    });

    it("logs a booking's POST in one line without its body", function () {
      serve(
        request({
          method: "POST",
          url: `/api/${TENANT}/checkout`,
          body: { name: "Erika Mustermann", mail: "erika@example.test" },
          headers: { authorization: "Bearer secret-token" },
        }),
        { status: 201, ms: 7 },
      );

      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({
        method: "POST",
        path: `/api/${TENANT}/checkout`,
        status: 201,
        durationMs: 7,
      });
      expect(JSON.stringify(lines)).not.to.match(
        /Mustermann|erika@|secret-token|203\.0\.113\.7/,
      );
    });
  });

  for (const env of ["development", "dev"]) {
    describe(`with NODE_ENV=${env}`, function () {
      beforeEach(function () {
        process.env.NODE_ENV = env;
      });

      it("logs in full when the request comes in, as before", function () {
        requestLogger(
          request({
            method: "POST",
            url: `/api/${TENANT}/checkout?step=2`,
            body: { name: "Erika Mustermann", password: "hunter2" },
          }),
          {},
          () => {},
        );

        expect(lines).to.have.length(1);
        expect(lines[0]).to.include({ method: "POST", ip: "203.0.113.7" });
        expect(lines[0].query).to.deep.equal({ step: "2" });
        expect(lines[0].body).to.deep.equal({
          name: "Erika Mustermann",
          password: "[REDACTED]",
        });
        expect(lines[0].headers).to.include({ host: "api.example.test" });
      });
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

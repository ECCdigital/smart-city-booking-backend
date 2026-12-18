/**
 * A bookable that is not there is no incident (ECCdigital/tickets#1703):
 * every route about one bookable answers 404 and leaves the request line on
 * info as the only line, no `warn` beside it.
 */

const http = require("node:http");
const express = require("express");
const { expect } = require("chai");
const sinon = require("sinon");
const supertest = require("supertest");

const {
  installHarness,
  TENANT,
  ADMIN,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld } = require("./helpers/route-world");
const { captureLogLines } = require("./helpers/log-lines");
const { requestContext, requestLogger } = require("../src/middleware/logger");

const INFO = 30;

describe("the log of a bookable that is not there", function () {
  this.timeout(20000);

  let h;
  let server;
  let log;

  before(async function () {
    h = await installHarness();
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: ADMIN,
      bookables: h.bookables,
    });
    // The harness' app behind the request line, as `server.js` wires it.
    const app = express();
    // No keep-alive: a pooled socket of this app would reach a later test's.
    app.use((req, res, next) => res.set("Connection", "close") && next());
    app.use(requestContext);
    app.use(requestLogger);
    app.use(h.app);
    // One server on the loopback address, as the harness binds its own.
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  after(async function () {
    sinon.restore();
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  });

  beforeEach(function () {
    log = captureLogLines();
  });

  afterEach(function () {
    log.stop();
  });

  const ROUTES = [
    ["get", "/bookables/public/gone"],
    ["get", "/bookables/gone", ADMIN],
    ["put", "/bookables", ADMIN, { id: "gone" }],
    ["delete", "/bookables/gone", ADMIN],
    ["get", "/bookables/gone/openingHours"],
    ["get", "/bookables/gone/occupancy"],
    ["get", "/bookables/gone/prices"],
  ];

  for (const [method, path, userId, body] of ROUTES) {
    it(`is the request line alone at ${method.toUpperCase()} ${path}`, async function () {
      let req = supertest(server)[method](`/api/${TENANT}${path}`);
      if (userId) req = req.set(h.as(userId));
      if (body) req = req.send(body);
      const res = await req;

      expect(res.status).to.equal(404);
      expect(
        log.lines.map((line) => [line.log_event, line.level, line.http_status]),
      ).to.deep.equal([["http.request", INFO, 404]]);
    });
  }
});

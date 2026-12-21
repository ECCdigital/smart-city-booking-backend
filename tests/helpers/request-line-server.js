/**
 * An app behind the request context and the request line, as `server.js`
 * wires them, on its own server on the loopback address: every line written
 * while a request is handled carries its `request_id`, and the request ends
 * with the line `http.request`.
 *
 * ```js
 * const served = await serveWithRequestLine(h.app);
 * await served.api().post("/api/...").set("x-request-id", "abc");
 * await served.close();
 * ```
 */
const http = require("node:http");
const express = require("express");
const supertest = require("supertest");

const {
  requestContext,
  requestLogger,
} = require("../../src/middleware/logger");

/**
 * @param {import("express").Express} app
 * @return {Promise<{ api: () => import("supertest").SuperTest, close: () => Promise<void> }>}
 */
async function serveWithRequestLine(app) {
  const outer = express();
  // No keep-alive: a pooled socket of this app would reach a later test's.
  outer.use((req, res, next) => res.set("Connection", "close") && next());
  outer.use(requestContext);
  outer.use(requestLogger);
  outer.use(app);
  const server = http.createServer(outer);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    api: () => supertest(server),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

module.exports = { serveWithRequestLine };

const express = require("express");
const request = require("supertest");
const { expect } = require("chai");

const { cors } = require("../src/middleware/cors");
const { createApp } = require("./helpers/booking-lifecycle-harness");
const { routesOf } = require("./helpers/route-inventory");

const ADMIN_UI = "https://admin.example.com";

/** The preflight a browser sends from the Admin UI on another origin. */
function preflight(path, method) {
  const app = express();
  app.use(cors);
  return request(app)
    .options(path)
    .set("Origin", ADMIN_UI)
    .set("Access-Control-Request-Method", method)
    .set("Access-Control-Request-Headers", "authorization,content-type");
}

const allowedMethods = (res) =>
  res.headers["access-control-allow-methods"].split(",").map((m) => m.trim());

describe("CORS: the Admin UI on another origin than the API", function () {
  it("may save a medium with PATCH", async function () {
    const res = await preflight("/api/v2/tenant-a/media/medium-1", "PATCH");

    expect(res.status).to.equal(200);
    expect(res.headers["access-control-allow-origin"]).to.equal(ADMIN_UI);
    expect(res.headers["access-control-allow-credentials"]).to.equal("true");
    expect(allowedMethods(res)).to.include("PATCH");
  });

  it("may send the signed link of a booking", async function () {
    const res = await preflight(
      "/api/v2/tenant-a/bookings/booking-1/customer-uploads-by-link",
      "GET",
    );

    expect(
      res.headers["access-control-allow-headers"].toLowerCase().split(", "),
    ).to.include("x-customer-upload-link");
  });

  it("may use the method of every route", async function () {
    const allowed = allowedMethods(await preflight("/api/v2/any", "GET"));

    const blocked = routesOf(createApp())
      .filter((route) => !allowed.includes(route.method))
      .map((route) => `${route.method} ${route.path}`);

    expect(blocked).to.deep.equal([]);
  });
});

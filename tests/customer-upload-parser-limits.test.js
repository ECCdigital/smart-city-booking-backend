/**
 * The limits of the multipart parsers of customer uploads: a group checkout
 * carries the files of all its bookings, up to a limit of its own, and a
 * file beyond it refuses the request instead of being dropped; text fields
 * are few, so no body fills the memory with fields.
 */

const assert = require("assert");
const express = require("express");
const request = require("supertest");
const sinon = require("sinon");

const {
  UPLOAD_TEXT_FIELDS,
  acceptCheckoutFiles,
  acceptSingleFile,
  acceptSubmissionFiles,
} = require("../src/middleware/file-upload");
const { errorHandler } = require("../src/middleware/error-handler");
const {
  installInMemoryRateLimitEvents,
} = require("./helpers/in-memory-rate-limit-events");

const PDF = Buffer.from("%PDF-1.4\n%fixture\n");
const ENV = [
  "CUSTOMER_UPLOAD_MAX_FILES_PER_BOOKING",
  "CUSTOMER_UPLOAD_MAX_FILES_PER_GROUP_CHECKOUT",
];

function app() {
  const app = express();
  const answer = (req, res) =>
    res.status(200).json({
      files: (req.customerUploadFiles || []).length,
      fields: Object.keys(req.body || {}),
    });
  app.post("/checkout", acceptCheckoutFiles(), answer);
  app.post("/checkout/group", acceptCheckoutFiles({ group: true }), answer);
  app.post("/submission", acceptSubmissionFiles(), answer);
  app.post(
    "/single",
    acceptSingleFile({ truncate: true, textFields: UPLOAD_TEXT_FIELDS }),
    (req, res) =>
      res.status(200).json({
        files: Object.keys(req.files || {}).length,
        fields: Object.keys(req.body || {}),
      }),
  );
  app.use(errorHandler);
  return app;
}

function checkout(path, count) {
  const req = request(app())
    .post(path)
    .field("checkout", JSON.stringify({ bookingAttempts: [] }));
  for (let i = 0; i < count; i += 1) {
    req.attach(`customerUpload:file-${i}`, PDF, `nachweis-${i}.pdf`);
  }
  return req;
}

describe("customer uploads: the limits of the multipart parsers", function () {
  const env = {};

  beforeEach(function () {
    for (const name of ENV) env[name] = process.env[name];
    process.env.CUSTOMER_UPLOAD_MAX_FILES_PER_BOOKING = "2";
    process.env.CUSTOMER_UPLOAD_MAX_FILES_PER_GROUP_CHECKOUT = "5";
    installInMemoryRateLimitEvents();
  });

  afterEach(function () {
    sinon.restore();
    for (const name of ENV) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  });

  it("hands a group checkout every file up to the limit of the group", async function () {
    const res = await checkout("/checkout/group", 5);

    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.body.files, 5);
  });

  it("refuses a group checkout with more files than the group takes", async function () {
    const res = await checkout("/checkout/group", 6);

    assert.strictEqual(res.status, 400, res.text);
    assert.strictEqual(res.body.code, "customer_upload_group_limit");
    assert.strictEqual(res.body.params.maxFiles, 5);
  });

  it("keeps a single checkout at one file above what a booking takes", async function () {
    const res = await checkout("/checkout", 5);

    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.body.files, 3);
  });

  it("takes only a few text fields beside a single customer upload", async function () {
    const req = request(app())
      .post("/single")
      .attach("file", PDF, "nachweis.pdf");
    for (let i = 0; i < 20; i += 1) req.field(`field-${i}`, "x");
    const res = await req;

    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.body.files, 1);
    assert.ok(res.body.fields.length <= 4, res.body.fields.join(", "));
  });

  it("takes only a few text fields beside the files", async function () {
    const req = request(app())
      .post("/submission")
      .attach("customerUpload:f", PDF, "nachweis.pdf");
    for (let i = 0; i < 20; i += 1) req.field(`field-${i}`, "x");
    const res = await req;

    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.body.files, 1);
    assert.ok(res.body.fields.length <= 4, res.body.fields.join(", "));
  });
});

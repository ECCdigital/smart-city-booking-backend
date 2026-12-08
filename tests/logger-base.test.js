const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const express = require("express");
const request = require("supertest");

const {
  createComponentLogger,
  requestContext,
} = require("../src/middleware/logger");
const { NotFoundError } = require("../src/errors/BaseError");
const { captureLogLines, logLineProblems } = require("./helpers/log-lines");

/** A service without `req`: what it logs must still name the request. */
const serviceLogger = createComponentLogger("logger-base-test-service");
async function bookingService(bookingId) {
  await new Promise((resolve) => setTimeout(resolve, 1));
  serviceLogger.info({ bookingId }, "Booking looked at");
  await Promise.resolve();
  serviceLogger.info({ bookingId }, "Booking looked at again");
}

/** An app wired like `server.js`: request context first, then the parsers. */
function app() {
  const a = express();
  a.use(requestContext);
  a.use(express.urlencoded({ extended: true }));
  a.use(express.json());
  a.post("/bookings/:id", async (req, res) => {
    await bookingService(req.params.id);
    res.status(204).end();
  });
  return a;
}

describe("logger base", function () {
  let log;

  beforeEach(function () {
    log = captureLogLines();
  });

  afterEach(function () {
    log.stop();
  });

  describe("request_id", function () {
    it("takes x-request-id into a line a service writes", async function () {
      await request(app())
        .post("/bookings/b-1")
        .set("x-request-id", "abc")
        .send({ note: "a body the parser reads first" })
        .expect(204);

      expect(log.lines).to.have.length(2);
      expect(log.lines[0]).to.include({ request_id: "abc" });
    });

    it("keeps it past a body the parser reads in many chunks", async function () {
      await request(app())
        .post("/bookings/b-1")
        .set("x-request-id", "abc")
        .send({ note: "x".repeat(90 * 1024) })
        .expect(204);

      expect(log.lines.map((l) => l.request_id)).to.deep.equal(["abc", "abc"]);
    });

    it("makes up one UUID without the header, the same in every line", async function () {
      await request(app()).post("/bookings/b-1").expect(204);

      expect(log.lines).to.have.length(2);
      const [first, second] = log.lines.map((l) => l.request_id);
      expect(first).to.match(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(second).to.equal(first);
    });

    it("gives each request its own id", async function () {
      await request(app()).post("/bookings/b-1").expect(204);
      await request(app()).post("/bookings/b-2").expect(204);

      expect(log.lines[0].request_id).not.to.equal(log.lines[2].request_id);
    });

    it("leaves it out of a line outside any request", function () {
      serviceLogger.info("Started");

      expect(log.lines[0]).not.to.have.property("request_id");
    });
  });

  describe("fields", function () {
    it("carries level as a number, log_event, msg and version", function () {
      serviceLogger.info("Started");

      expect(log.lines[0]).to.include({
        level: 30,
        log_event: "app.log",
        msg: "Started",
        version: require("../package.json").version,
      });
    });

    it("names a field of the code in snake_case: bookingId is booking_id", function () {
      serviceLogger.info(
        { bookingId: "b-1", logEvent: "booking.look", tenantId: "t-1" },
        "Booking looked at",
      );

      expect(log.lines[0]).to.include({
        booking_id: "b-1",
        log_event: "booking.look",
        tenant_id: "t-1",
      });
      expect(log.lines[0]).not.to.have.any.keys("bookingId", "logEvent");
    });

    it("flattens a nested object into snake_case fields", function () {
      serviceLogger.info({ booking: { id: "b-1", stateFrom: "free" } }, "x");

      expect(log.lines[0]).to.include({
        booking_id: "b-1",
        booking_state_from: "free",
      });
    });

    it("writes a value that refers to itself, and never throws", function () {
      const looped = new (class Response {})();
      looped.self = looped;
      const plain = { name: "a" };
      plain.self = plain;

      serviceLogger.info({ looped, plain }, "Odd values");

      expect(log.lines).to.have.length(1);
      expect(log.lines[0]).to.include({ msg: "Odd values", plain_name: "a" });
    });

    it("writes no value over more than one line", function () {
      serviceLogger.info({ note: "one\ntwo\r\nthree" }, "first\nsecond");

      expect(log.lines[0]).to.include({
        note: "one two three",
        msg: "first second",
      });
    });
  });

  describe("err", function () {
    /** An error whose stack spans lines and whose message is long. */
    function longError() {
      const err = new Error("y".repeat(600));
      err.stack = `Error: ${err.message}\n    at one (a.js:1:1)\n    at two (b.js:2:2)`;
      return err;
    }

    it("becomes err_code, err_message cut to 500 and err_stack on one line", function () {
      serviceLogger.error({ err: longError() }, "Booking failed");

      const [line] = log.lines;
      expect(line).to.include({
        level: 50,
        err_code: "internal_error",
        err_message: "y".repeat(500),
      });
      expect(line.err_stack).to.match(
        /^Error: y+ \| at one \(a\.js:1:1\) \| at two \(b\.js:2:2\)$/,
      );
      expect(line).not.to.have.property("err");
    });

    it("leaves err_stack out of a line below error", function () {
      serviceLogger.warn({ err: longError() }, "Booking effect recorded");
      serviceLogger.info({ err: longError() }, "Booking effect recorded");

      expect(log.lines).to.have.length(2);
      for (const line of log.lines) {
        expect(line).to.include({ err_code: "internal_error" });
        expect(line).not.to.have.property("err_stack");
      }
    });

    it("takes the code of an error class into err_code", function () {
      serviceLogger.warn({ err: new NotFoundError("booking_not_found") }, "x");

      expect(log.lines[0]).to.include({
        err_code: "booking_not_found",
        err_message: "booking_not_found",
      });
    });

    it("serializes an error logged alone, without fields", function () {
      serviceLogger.error(new NotFoundError("booking_not_found"));

      expect(log.lines[0]).to.include({
        err_code: "booking_not_found",
        msg: "booking_not_found",
      });
    });

    it("serializes an error under another field as err", function () {
      serviceLogger.error({ error: new Error("boom") }, "x");

      expect(log.lines[0]).to.include({
        err_code: "internal_error",
        err_message: "boom",
      });
      expect(log.lines[0]).not.to.have.any.keys("error", "error_message");
    });
  });

  describe("redact", function () {
    it("replaces the value of an Authorization header", function () {
      serviceLogger.info(
        { headers: { Authorization: "Bearer secret-token", host: "api" } },
        "Request",
      );

      expect(log.lines[0]).to.include({
        headers_authorization: "[REDACTED]",
        headers_host: "api",
      });
      expect(JSON.stringify(log.lines)).not.to.include("secret-token");
    });

    it("replaces cookies, passwords and tokens, nested or not", function () {
      serviceLogger.info(
        {
          cookie: "sid=s3cret",
          user: { password: "hunter2", refreshToken: "r-1" },
          accessToken: { value: "a-1" },
        },
        "x",
      );

      expect(log.lines[0]).to.include({
        cookie: "[REDACTED]",
        user_password: "[REDACTED]",
        user_refresh_token: "[REDACTED]",
        access_token: "[REDACTED]",
      });
      expect(JSON.stringify(log.lines)).not.to.match(/s3cret|hunter2|r-1|a-1/);
    });
  });

  describe("central logger", function () {
    /** Every `.js` file under `src/`. */
    function sourceFiles(dir = path.join(__dirname, "../src")) {
      return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return sourceFiles(full);
        return entry.name.endsWith(".js") ? [full] : [];
      });
    }

    /**
     * The text of every call of a logger under `src/`, from `logger.info(`
     * to its closing parenthesis, with the place it stands.
     */
    function loggerCalls() {
      const CALL = /\b\w*[lL]ogger\.(trace|debug|info|warn|error|fatal)\(/g;
      return sourceFiles().flatMap((file) => {
        const text = fs.readFileSync(file, "utf8");
        return [...text.matchAll(CALL)].map((match) => {
          let depth = 0;
          let end = match.index + match[0].length - 1;
          do {
            if (text[end] === "(") depth++;
            if (text[end] === ")") depth--;
            end++;
          } while (depth > 0 && end < text.length);
          const line = text.slice(0, match.index).split("\n").length;
          return {
            at: `${path.relative(path.join(__dirname, ".."), file)}:${line}`,
            call: text.slice(match.index, end),
          };
        });
      });
    }

    it("names no person in plain text: no user id or mail address in any call", function () {
      // A user id is the person's mail address. `personHash(…)` is the one
      // way to name them; `mailTo` the one address (`mail.send`).
      const PERSON =
        /\$\{[^}]*\b(user|principal)\??\.(id|mail)\b[^}]*\}|\$\{[^}]*\b(userId|targetUserId|mail|email|address)\b[^}]*\}|\b(userId|mail|email|address)\s*[:,}]/;
      const named = loggerCalls()
        .filter(({ call }) =>
          PERSON.test(call.replace(/personHash\([^)]*\)/g, "")),
        )
        .map(({ at }) => at);

      expect(named).to.deep.equal([]);
    });

    it("is the only bunyan logger under src", function () {
      const own = path.join(__dirname, "../src/middleware/logger.js");
      const others = sourceFiles()
        .filter((file) => file !== own)
        .filter((file) => /\bbunyan\b/.test(fs.readFileSync(file, "utf8")))
        .map((file) => path.relative(path.join(__dirname, ".."), file));

      expect(others).to.deep.equal([]);
    });

    it("writes no debug line without LOG_LEVEL: production runs on info", function () {
      if (process.env.LOG_LEVEL) this.skip();
      serviceLogger.debug("Hash computed");
      serviceLogger.info("Started");

      expect(log.lines.map((l) => l.msg)).to.deep.equal(["Started"]);
    });
  });

  describe("line check", function () {
    const good = {
      level: 30,
      log_event: "mail.send",
      msg: "Mail sent",
      version: "4.6.0",
      request_id: "abc",
      mail_to: "erika@example.test",
      result: "ok",
    };

    it("passes a line of the schema, the mail address in mail_to included", function () {
      expect(logLineProblems(good)).to.deep.equal([]);
    });

    it("fails a line with a mail address in msg", function () {
      expect(
        logLineProblems({ ...good, msg: "Mail sent to erika@example.test" }),
      ).to.deep.equal(["field msg holds a mail address"]);
    });

    it("fails a line without level as a number or without log_event", function () {
      // eslint-disable-next-line no-unused-vars
      const { log_event, ...withoutEvent } = good;

      expect(logLineProblems({ ...withoutEvent, level: "info" })).to.deep.equal(
        ["level is not a number", "log_event is missing"],
      );
    });

    it("fails a field not in snake_case, a nested one and one over two lines", function () {
      expect(
        logLineProblems({ ...good, bookingId: "b", err: {}, note: "a\nb" }),
      ).to.deep.equal([
        "field bookingId is not snake_case",
        "field err is not flat",
        "field note spans lines",
      ]);
    });

    it("fails a field for an IP or a user agent", function () {
      expect(
        logLineProblems({
          ...good,
          ip: "203.0.113.7",
          headers_user_agent: "x",
        }),
      ).to.deep.equal([
        "field ip names an IP or user agent",
        "field headers_user_agent names an IP or user agent",
      ]);
    });

    it("fails a token or a password, as a field or in a value", function () {
      expect(
        logLineProblems({
          ...good,
          password: "hunter2",
          msg: "Bearer abc.def",
          note: "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl",
        }),
      ).to.deep.equal([
        "field msg holds a token",
        "field password is not redacted",
        "field note holds a token",
      ]);
    });

    it("runs with every capture: stop fails on a line that breaks it", function () {
      const inner = captureLogLines();
      serviceLogger.info("Mail sent to erika@example.test");

      expect(() => inner.stop()).to.throw(/field msg holds a mail address/);
    });
  });
});

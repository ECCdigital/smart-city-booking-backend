const { expect } = require("chai");

const {
  personHash,
  reportIfHashSecretMissing,
} = require("../src/middleware/log-hash");
const { createComponentLogger } = require("../src/middleware/logger");
const { captureLogLines, logLineProblems } = require("./helpers/log-lines");

const logger = createComponentLogger("log-hash-test");

/** A line of an event that names a person, as later tickets write it. */
function logSignin(address) {
  logger.info(
    { logEvent: "auth.signin", result: "ok", userHash: personHash(address) },
    "Signed in",
  );
}

/**
 * Fixed vectors (key, address, hash), computed outside the code with
 * `printf '%s' '<address>' | openssl dgst -sha256 -hmac '<key>'` on the
 * normalized address. `hash.mjs` of the infrastructure repo holds the same
 * ones, so both find the same person (ECCdigital/tickets#1448).
 */
const VECTORS = [
  {
    key: "k",
    address: "max@example.org",
    hash: "f3c89598e99538059a9698eaa72806b325e2cc9c06d3faea788bfacfb70c27bb",
  },
  {
    key: "k",
    address: " Max@Example.org ",
    hash: "f3c89598e99538059a9698eaa72806b325e2cc9c06d3faea788bfacfb70c27bb",
  },
  {
    key: "demo-instanz-schluessel",
    address: "\tAnna.Schmidt@Stadt-Ulm.DE  ",
    hash: "95b76189b54cec8d4ba3eacbcbcac0eacfcd35ad22b54569356bd89594541272",
  },
];

describe("log hash of a person", function () {
  let secretBefore;

  beforeEach(function () {
    secretBefore = process.env.LOG_HASH_SECRET;
  });

  afterEach(function () {
    if (secretBefore === undefined) delete process.env.LOG_HASH_SECRET;
    else process.env.LOG_HASH_SECRET = secretBefore;
  });

  describe("with LOG_HASH_SECRET", function () {
    for (const { key, address, hash } of VECTORS) {
      it(`hashes ${JSON.stringify(address)} with key ${JSON.stringify(key)} to the vector`, function () {
        process.env.LOG_HASH_SECRET = key;

        expect(personHash(address)).to.equal(hash);
      });
    }
  });

  describe("in a log line", function () {
    let log;

    beforeEach(function () {
      log = captureLogLines();
    });

    afterEach(function () {
      log.stop();
    });

    it("carries user_hash with 64 characters", function () {
      process.env.LOG_HASH_SECRET = "k";

      logSignin("max@example.org");

      expect(log.lines).to.have.length(1);
      expect(log.lines[0].user_hash).to.match(/^[0-9a-f]{64}$/);
    });

    it("carries neither user_hash nor the address without LOG_HASH_SECRET", function () {
      delete process.env.LOG_HASH_SECRET;

      logSignin("max@example.org");

      expect(log.lines).to.have.length(1);
      expect(log.lines[0]).not.to.have.property("user_hash");
      expect(JSON.stringify(log.lines[0])).not.to.include("example.org");
    });
  });

  describe("without LOG_HASH_SECRET", function () {
    for (const secret of [undefined, "", "   "]) {
      it(`gives no hash for the key ${JSON.stringify(secret)}`, function () {
        if (secret === undefined) delete process.env.LOG_HASH_SECRET;
        else process.env.LOG_HASH_SECRET = secret;

        expect(personHash("max@example.org")).to.equal(undefined);
      });
    }
  });

  it("gives no hash without an address", function () {
    process.env.LOG_HASH_SECRET = "k";

    expect(personHash(undefined)).to.equal(undefined);
    expect(personHash("  ")).to.equal(undefined);
  });

  describe("check at start", function () {
    let log;

    beforeEach(function () {
      log = captureLogLines();
    });

    afterEach(function () {
      log.stop();
    });

    it("writes one error line with its own err_code without LOG_HASH_SECRET", function () {
      delete process.env.LOG_HASH_SECRET;

      reportIfHashSecretMissing();

      expect(log.lines).to.have.length(1);
      expect(log.lines[0]).to.include({
        level: 50,
        err_code: "log_hash_secret_missing",
      });
    });

    it("writes nothing with LOG_HASH_SECRET", function () {
      process.env.LOG_HASH_SECRET = "k";

      reportIfHashSecretMissing();

      expect(log.lines).to.have.length(0);
    });
  });

  describe("line check", function () {
    const hash =
      "f3c89598e99538059a9698eaa72806b325e2cc9c06d3faea788bfacfb70c27bb";
    const line = (fields) => ({ level: 30, msg: "m", ...fields });

    it("passes user_hash where the person is the subject", function () {
      expect(
        logLineProblems(line({ log_event: "auth.signin", user_hash: hash })),
      ).to.deep.equal([]);
    });

    it("passes actor_hash on booking.* and payment.*", function () {
      expect(
        logLineProblems(
          line({ log_event: "booking.delete", actor_hash: hash }),
        ),
      ).to.deep.equal([]);
    });

    for (const logEvent of ["booking.transition", "payment.notification"]) {
      it(`fails user_hash on ${logEvent}`, function () {
        expect(
          logLineProblems(line({ log_event: logEvent, user_hash: hash })),
        ).to.deep.equal([`field user_hash is not allowed on ${logEvent}`]);
      });
    }

    it("fails a hash that is not 64 lower-case hex characters", function () {
      expect(
        logLineProblems(
          line({
            log_event: "auth.signin",
            user_hash: hash.slice(0, 16),
            actor_hash: hash.toUpperCase(),
          }),
        ),
      ).to.deep.equal([
        "field user_hash is not 64 lower-case hex characters",
        "field actor_hash is not 64 lower-case hex characters",
      ]);
    });
  });
});

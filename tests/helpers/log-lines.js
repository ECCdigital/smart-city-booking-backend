/**
 * Catches the log lines of the REST API as objects and holds each against the
 * field schema of the log standard (ECCdigital/tickets#1419).
 *
 * ```js
 * const { captureLogLines } = require("./helpers/log-lines");
 *
 * let log;
 * beforeEach(() => (log = captureLogLines()));
 * afterEach(() => log.stop()); // fails on a line that breaks the schema
 *
 * // … drive the code, then look at `log.lines`
 * ```
 *
 * Every logger of `src/` writes through the central logger, so `lines` holds
 * every line any of them wrote, as it would stand on stdout, parsed. While
 * capturing, nothing reaches stdout. Lines below the level of the logger
 * (`LOG_LEVEL`, info by default) are not written, so not caught.
 */
const { setLogWriter } = require("../../src/middleware/logger");

const SNAKE_CASE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const MAIL = /[^\s@"'<>()[\],;:]+@[^\s@"'<>()[\],;:]+\.[a-z]{2,}/i;
const IP_OR_USER_AGENT = /(^|_)(ip|ips|ip_address|remote_address|user_agent)$/;
const SECRET_FIELD = /authorization|cookie|password|passwd|token/;
const REDACTED = "[REDACTED]";
const JWT = /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/;
const BEARER = /bearer\s+(?!\[REDACTED\])\S+/i;
const PERSON_HASH_FIELD = /^(user|actor)_hash$/;
const PERSON_HASH = /^[0-9a-f]{64}$/;
/** The events that never name the person as subject, only an actor. */
const NO_USER_HASH_EVENT = /^(booking|payment)\./;

/**
 * The problems of one line against the field schema, empty if it holds: it
 * has `level` as a number and `log_event`, its field names are snake_case,
 * no value spans lines, no mail address stands outside `mail_to`, no field
 * names an IP or user agent, and no token or password is left unredacted.
 * `user_hash` and `actor_hash` are 64 lower-case hex characters, and
 * `booking.*` and `payment.*` carry no `user_hash`.
 *
 * @param {Object} line One log line as an object
 * @return {string[]}
 */
function logLineProblems(line) {
  const problems = [];
  if (typeof line.level !== "number") problems.push("level is not a number");
  if (!line.log_event) problems.push("log_event is missing");
  if ("user_hash" in line && NO_USER_HASH_EVENT.test(line.log_event)) {
    problems.push(`field user_hash is not allowed on ${line.log_event}`);
  }
  for (const [field, value] of Object.entries(line)) {
    if (!SNAKE_CASE.test(field)) {
      problems.push(`field ${field} is not snake_case`);
    }
    if (PERSON_HASH_FIELD.test(field) && !PERSON_HASH.test(value)) {
      problems.push(`field ${field} is not 64 lower-case hex characters`);
    }
    if (IP_OR_USER_AGENT.test(field)) {
      problems.push(`field ${field} names an IP or user agent`);
    }
    if (SECRET_FIELD.test(field) && value !== REDACTED) {
      problems.push(`field ${field} is not redacted`);
    }
    if (value !== null && typeof value === "object") {
      problems.push(`field ${field} is not flat`);
    }
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (/[\r\n]/.test(text)) problems.push(`field ${field} spans lines`);
    if (field !== "mail_to" && MAIL.test(text)) {
      problems.push(`field ${field} holds a mail address`);
    }
    if (JWT.test(text) || BEARER.test(text)) {
      problems.push(`field ${field} holds a token`);
    }
  }
  return problems;
}

/**
 * Starts catching every log line. `stop()` ends it and throws if a caught
 * line breaks the field schema, naming each problem.
 *
 * @return {{ lines: Object[], stop: () => void }}
 */
function captureLogLines() {
  const lines = [];
  const restore = setLogWriter((line) => lines.push(JSON.parse(line)));
  return {
    lines,
    stop() {
      restore();
      const problems = lines.flatMap((line) =>
        logLineProblems(line).map((p) => `${p}: ${JSON.stringify(line)}`),
      );
      if (problems.length > 0) {
        throw new Error(`Log lines break the schema:\n${problems.join("\n")}`);
      }
    },
  };
}

module.exports = { captureLogLines, logLineProblems };

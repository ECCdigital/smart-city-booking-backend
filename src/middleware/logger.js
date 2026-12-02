const { AsyncLocalStorage } = require("node:async_hooks");
const { randomUUID } = require("node:crypto");
const bunyan = require("bunyan");

/** The request a line belongs to, across every `await` of its handling. */
const requestStore = new AsyncLocalStorage();

/** Where each finished line goes: stdout, unless a test catches it. */
let writeLine = (line) => process.stdout.write(`${line}\n`);

const { version } = require("../../package.json");
const { asLoggableError } = require("../errors/LibraryErrors");

/** The event of a line that names none yet. */
const DEFAULT_LOG_EVENT = "app.log";

/** `bookingId` → `booking_id`, `user-agent` → `user_agent`. */
function snakeCase(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

/** A value on one line: line breaks and the blanks around them become one blank. */
function oneLine(text) {
  return text.replace(/\s*[\r\n]+\s*/g, " ");
}

/** Field names whose value never reaches the log (`redact`). */
const SECRET_FIELD = /authorization|cookie|password|passwd|token/;
const REDACTED = "[REDACTED]";

/** The longest `err_message`. */
const MAX_ERR_MESSAGE = 500;

/** The `err_code` of an error without a code of its class. */
const INTERNAL_ERROR = "internal_error";

/**
 * The one serializer for `err`: its code (`internal_error` where the error
 * has none, a library error by its class from `LibraryErrors`), its message
 * cut to 500 characters and its stack on one line, frames parted by ` | `
 * (kept by `toLogLine` only from error up). Nothing else of the error:
 * provider errors carry their whole request, auth header included.
 */
function errFields(error) {
  const err = asLoggableError(error);
  const message = oneLine(String(err?.message ?? err ?? ""));
  const fields = {
    err_code:
      typeof err?.code === "string" && err.code ? err.code : INTERNAL_ERROR,
    err_message: message.slice(0, MAX_ERR_MESSAGE),
  };
  if (typeof err?.stack === "string") {
    fields.err_stack = err.stack.split(/\s*[\r\n]+\s*/).join(" | ");
  }
  return fields;
}

const isPlainObject = (value) => {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** JSON on one line that writes a value met before as `[Circular]`. */
function safeJson(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, (key, inner) => {
    if (inner !== null && typeof inner === "object") {
      if (seen.has(inner)) return "[Circular]";
      seen.add(inner);
    }
    return inner;
  });
}

/**
 * Writes `value` into `line` under `field`: a plain object as one field per
 * key (`booking: { id }` → `booking_id`), anything else as one value.
 */
function putField(line, field, value, seen = new WeakSet()) {
  if (value === undefined || typeof value === "function") return;
  if (SECRET_FIELD.test(field)) {
    line[field] = REDACTED;
    return;
  }
  if (field === "err" || value instanceof Error) {
    if (!("err_code" in line)) Object.assign(line, errFields(value));
    return;
  }
  if (value && typeof value.toJSON === "function" && !(value instanceof Date)) {
    value = value.toJSON();
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      line[field] = "[Circular]";
      return;
    }
    seen.add(value);
    for (const [key, inner] of Object.entries(value)) {
      putField(line, `${field}_${snakeCase(key)}`, inner, seen);
    }
  } else if (typeof value === "string") {
    line[field] = oneLine(value);
  } else if (value instanceof Date) {
    line[field] = value.toISOString();
  } else if (typeof value === "object" && value !== null) {
    line[field] = oneLine(safeJson(value) ?? String(value));
  } else {
    line[field] = value;
  }
}

/**
 * Turns a bunyan record into the line of the field schema
 * (ECCdigital/tickets#1419): one flat JSON object, field names in snake_case,
 * no value over more than one line. Every line carries `level`, `log_event`,
 * `msg`, `version` and, within a request, its `request_id`; `err_stack` only
 * a line on error or fatal.
 *
 * @param {Object} record The record bunyan hands a raw stream
 * @return {Object}
 */
function toLogLine(record) {
  // eslint-disable-next-line no-unused-vars
  const { name, hostname, pid, v, level, msg, time, ...fields } = record;
  const line = {
    level,
    log_event: DEFAULT_LOG_EVENT,
    msg: oneLine(msg ?? ""),
    version,
    time: time instanceof Date ? time.toISOString() : time,
  };
  const context = requestStore.getStore();
  if (context) line.request_id = context.requestId;
  for (const [key, value] of Object.entries(fields)) {
    putField(line, snakeCase(key), value);
  }
  if (level < bunyan.ERROR) delete line.err_stack;
  return line;
}

/**
 * The text of one line. Logging never throws: a record that cannot be written
 * keeps its common fields and says so in `err_code`.
 */
function lineText(record) {
  try {
    return JSON.stringify(toLogLine(record));
  } catch (err) {
    return JSON.stringify({
      level: record.level,
      log_event: DEFAULT_LOG_EVENT,
      msg: "Log line could not be written",
      version,
      err_code: "log_line_unwritable",
      err_message: oneLine(String(err?.message)).slice(0, MAX_ERR_MESSAGE),
    });
  }
}

const baseLogger = bunyan.createLogger({
  name: "app",
  level: process.env.LOG_LEVEL || "info",
  streams: [
    {
      type: "raw",
      stream: { write: (record) => writeLine(lineText(record)) },
    },
  ],
});

/**
 * Sends every line to `write` instead of stdout, as the JSON text that would
 * stand there. For the test helper `tests/helpers/log-lines.js`.
 *
 * @param {(line: string) => void} write
 * @return {() => void} Puts the writer before back.
 */
function setLogWriter(write) {
  const before = writeLine;
  writeLine = write;
  return () => {
    writeLine = before;
  };
}

/**
 * Express middleware, first in the chain: the request's id for every line
 * written while it is handled, also by services without `req`. It is the
 * header `x-request-id` the BFF sends, or a new UUID where it is missing.
 */
function requestContext(req, res, next) {
  const requestId = req.headers["x-request-id"] || randomUUID();
  requestStore.run({ requestId }, next);
}

/**
 * Creates a logger instance specifically for a given component.
 *
 * @param {string} componentName - The name of the component to associate with the logger.
 * @return {Object} A child logger instance scoped to the specified component.
 */
function createComponentLogger(componentName) {
  const logger = baseLogger.child({ component: componentName });
  componentLoggers.add(logger);
  return logger;
}

/** Every logger of a component: a child keeps its level apart from the base. */
const componentLoggers = new Set();

/**
 * Sets the level of every logger at once, the base and each of a component,
 * so a test sees what `LOG_LEVEL=debug` writes.
 *
 * @param {string} level A level of bunyan, e.g. `debug`
 * @return {() => void} Puts the level before back.
 */
function setLogLevel(level) {
  const before = baseLogger.level();
  for (const logger of [baseLogger, ...componentLoggers]) logger.level(level);
  return () => setLogLevel(before);
}

/**
 * The routes whose query names what a person searched for or where (search
 * text, focus, point): never logged (map ECCdigital/tickets#372).
 */
const UNLOGGED_QUERY = /\/geo(\/|$)/;

/**
 * The tiles of the map name in their path where a person looked
 * (`/geo/tiles/:z/:x/:y`): logged as the pattern of the route alone.
 */
const TILE_PATH = /(\/geo\/tiles)(\/[^?]*)?/;

/**
 * Whether `NODE_ENV` asks for the full request log of development. A missing
 * `NODE_ENV` counts as production.
 */
function isDevelopment() {
  return (
    process.env.NODE_ENV === "development" || process.env.NODE_ENV === "dev"
  );
}

const withoutQuery = (url) => (url || "").split("?")[0];

const requestLineLogger = createComponentLogger("RequestLogger");

/** The healthchecks of the platform: polled every few seconds, never logged. */
const HEALTHCHECK = /^\/healthz\/(live|ready)\/?$/;

/**
 * Request logging middleware: the line `http.request` of each request that
 * says something (see `logRequestLine`), never one for the healthchecks. In
 * development it also logs method, URL, query parameters, body, and headers
 * when the request comes in; the URL of a geo route without its query, and
 * that of a tile without its coordinates.
 */
function requestLogger(req, res, next) {
  if (isDevelopment()) logInFull(req);
  logRequestLine(req, res);

  next();
}

/** The methods that change something: their requests always write a line. */
const WRITING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** A request slower than this writes a line whatever its method and status. */
const SLOW_MS = 2000;

/** The `http_route` of a request no route answered. */
const UNMATCHED_ROUTE = "unmatched";

/**
 * Keeps the template of the route that answers `req` once express has found
 * it: the mount path of its routers, their params named instead of their
 * values (`/api/:tenant`), and the path of the route (`/bookings/:id`).
 * Express sets `req.route` when it hands the request to a route, at a moment
 * `req.baseUrl` still holds the mount path; on `finish` it no longer does.
 * The tenant the route names in `:tenant` is kept with it.
 *
 * @return {() => { httpRoute: string, tenantId?: string }} The template,
 *   `unmatched` if no route was found, and the tenant of the route.
 */
function watchRoute(req) {
  let route;
  let httpRoute = UNMATCHED_ROUTE;
  let tenantId;
  Object.defineProperty(req, "route", {
    configurable: true,
    enumerable: true,
    get: () => route,
    set: (value) => {
      route = value;
      if (typeof value?.path === "string") {
        httpRoute = mountTemplate(req, value.path) + value.path;
        tenantId = req.params?.tenant;
      }
    },
  });
  return () => ({ httpRoute, tenantId });
}

/** `req.baseUrl` with the value of each param of a router named as `:param`. */
function mountTemplate(req, routePath) {
  const mountParams = Object.entries(req.params || {}).filter(
    ([name]) => !routePath.includes(`:${name}`),
  );
  return (req.baseUrl || "")
    .split("/")
    .map((segment) => {
      const param = mountParams.find(
        ([, value]) => segment !== "" && safeDecode(segment) === String(value),
      );
      return param ? `:${param[0]}` : segment;
    })
    .join("/");
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The line `http.request` of a request, once its response has finished:
 * method, route template, status, duration and the tenant of the route. Only where it says something:
 * for a writing request (POST, PUT, PATCH, DELETE), a status of 400 and more
 * and a request slower than 2 s. A successful GET writes nothing.
 */
function logRequestLine(req, res) {
  if (HEALTHCHECK.test(withoutQuery(req.originalUrl))) return;
  const started = performance.now();
  const routeOf = watchRoute(req);
  res.on("finish", () => {
    const status = res.statusCode;
    const durationMs = Math.round(performance.now() - started);
    if (
      (!WRITING_METHODS.has(req.method) || routineResponses.has(res)) &&
      status < 400 &&
      durationMs <= SLOW_MS
    ) {
      return;
    }
    const { httpRoute, tenantId } = routeOf();
    const line = {
      logEvent: "http.request",
      tenantId,
      httpMethod: req.method,
      httpRoute,
      httpStatus: status,
      durationMs,
    };
    const err = requestErrors.get(res);
    if (status >= 500) {
      // `err` becomes err_code, err_message and err_stack.
      line.err = err ?? { code: INTERNAL_ERROR, message: "" };
      requestLineLogger.error(line, `${req.method} ${httpRoute} ${status}`);
      return;
    }
    // A 4xx answered without `failRequestWith` has no code to name.
    if (status >= 400 && err) line.errCode = errFields(err).err_code;
    requestLineLogger.info(line, `${req.method} ${httpRoute} ${status}`);
  });
}

/** The responses of writing requests whose success says nothing. */
const routineResponses = new WeakSet();

/**
 * Marks a writing request as routine: when it succeeds, quickly, it writes
 * no request line, as a successful GET does. Its failures and slow answers
 * still do. For the refresh of a token and the sign-out, which every
 * session sends and which say nothing (ECCdigital/tickets#1425).
 *
 * @param {import("express").Response} res The response of the request
 */
function routineRequest(res) {
  routineResponses.add(res);
}

/** The error each response failed with, for its request line. */
const requestErrors = new WeakMap();

/**
 * Hands the error a response fails with to its request line, which then
 * names it: on info with `err_code` for a status below 500, on error with
 * `err_code`, `err_message` and `err_stack` from 500. Whoever answers with an
 * error calls it (the error handler, `ApiResponse.fail`) instead of logging
 * the error itself, so the error stands in exactly one line.
 *
 * @param {import("express").Response} res The response that fails
 * @param {Error} err What it fails with
 */
function failRequestWith(res, err) {
  requestErrors.set(res, err);
}

function logInFull(req) {
  const requestLogger = baseLogger.child({ component: "RequestLogger" });
  const unlogged = UNLOGGED_QUERY.test(withoutQuery(req.originalUrl));
  const tile = TILE_PATH.test(withoutQuery(req.originalUrl));
  const shown = (url) => {
    if (!unlogged) return url;
    const path = withoutQuery(url);
    return tile ? path.replace(TILE_PATH, "$1/:z/:x/:y") : path;
  };
  const tilePart = (url) => (tile ? "[REDACTED]" : url);

  const logData = {
    method: req.method,
    url: tilePart(shown(req.url)),
    path: tilePart(req.path),
    baseUrl: shown(req.baseUrl),
    originalUrl: shown(req.originalUrl),
    query: unlogged ? "[REDACTED]" : req.query,
    params: tile ? "[REDACTED]" : req.params,
    headers: {
      host: req.headers.host,
      "user-agent": req.headers["user-agent"],
      "content-type": req.headers["content-type"],
      authorization: req.headers.authorization ? "[PRESENT]" : undefined,
    },
    ip: req.ip,
    timestamp: new Date().toISOString(),
  };

  // Log body only for POST, PUT, PATCH requests and if it exists
  if (["POST", "PUT", "PATCH"].includes(req.method) && req.body) {
    // Sanitize sensitive data in body
    const sanitizedBody = { ...req.body };
    if (sanitizedBody.password) sanitizedBody.password = "[REDACTED]";
    if (sanitizedBody.token) sanitizedBody.token = "[REDACTED]";
    logData.body = sanitizedBody;
  }

  requestLogger.info(logData, `${req.method} ${shown(req.originalUrl)}`);
}

/** How often the heartbeat says the instance is still running. */
const HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Starts the heartbeat: every 15 minutes one line `heartbeat` of the component
 * `Heartbeat`, so the central log system notices an instance that went
 * silent. Its alert filters on both, so they stay as they are. The timer does
 * not keep the process alive.
 *
 * @return {NodeJS.Timeout} The timer, for `clearInterval`.
 */
function startHeartbeat() {
  const logger = createComponentLogger("Heartbeat");
  const timer = setInterval(
    () => logger.info("heartbeat"),
    HEARTBEAT_INTERVAL_MS,
  );
  timer.unref();
  return timer;
}

const processLogger = createComponentLogger("Process");

/**
 * The listener for `uncaughtException` or `unhandledRejection`: one line on
 * fatal (60) with the error, then `shutdown(event)`.
 *
 * @param {"uncaughtException"|"unhandledRejection"} event
 * @param {(event: string) => void} shutdown Shuts the process down.
 * @return {(err: *) => void} What `process.on(event, …)` takes.
 */
function fatalListener(event, shutdown) {
  return (err) => {
    processLogger.fatal(
      { logEvent: "process.crash", err },
      `${event}, shutting down`,
    );
    shutdown(event);
  };
}

module.exports = createComponentLogger;
module.exports.createComponentLogger = createComponentLogger;
module.exports.baseLogger = baseLogger;
module.exports.requestContext = requestContext;
module.exports.setLogWriter = setLogWriter;
module.exports.setLogLevel = setLogLevel;
module.exports.requestLogger = requestLogger;
module.exports.failRequestWith = failRequestWith;
module.exports.routineRequest = routineRequest;
module.exports.startHeartbeat = startHeartbeat;
module.exports.fatalListener = fatalListener;

const bunyan = require("bunyan");

const baseLogger = bunyan.createLogger({
  name: "app",
  level: process.env.LOG_LEVEL || "info",
});

/**
 * Creates a logger instance specifically for a given component.
 *
 * @param {string} componentName - The name of the component to associate with the logger.
 * @return {Object} A child logger instance scoped to the specified component.
 */
function createComponentLogger(componentName) {
  return baseLogger.child({ component: componentName });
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
 * `NODE_ENV` counts as production (ECCdigital/tickets#1412).
 */
function isDevelopment() {
  return (
    process.env.NODE_ENV === "development" || process.env.NODE_ENV === "dev"
  );
}

const withoutQuery = (url) => (url || "").split("?")[0];

/** The healthchecks of the platform: polled every few seconds, never logged. */
const HEALTHCHECK = /^\/healthz\/(live|ready)\/?$/;

/**
 * Request logging middleware. In development it logs method, URL, query
 * parameters, body, and headers; the URL of a geo route without its query,
 * and that of a tile without its coordinates. Otherwise it logs one short
 * line per request once the response has finished: method, path without
 * query (a tile's coordinates replaced by `:z/:x/:y`), status and duration.
 */
function requestLogger(req, res, next) {
  if (isDevelopment()) {
    logInFull(req);
  } else {
    logShort(req, res);
  }

  next();
}

function logShort(req, res) {
  if (HEALTHCHECK.test(withoutQuery(req.originalUrl))) return;
  const started = performance.now();
  const path = withoutQuery(req.originalUrl).replace(TILE_PATH, "$1/:z/:x/:y");
  res.on("finish", () => {
    const status = res.statusCode;
    const durationMs = Math.round(performance.now() - started);
    baseLogger
      .child({ component: "RequestLogger" })
      .info(
        { method: req.method, path, status, durationMs },
        `${req.method} ${path} ${status} ${durationMs}ms`,
      );
  });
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

module.exports = createComponentLogger;
module.exports.requestLogger = requestLogger;
module.exports.startHeartbeat = startHeartbeat;

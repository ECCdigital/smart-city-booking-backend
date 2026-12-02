require("dotenv").config();

const express = require("express");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const swaggerUi = require("swagger-ui-express");

const DatabaseManager = require("./commons/utilities/database-manager.js");
const { runMigrations } = require("../migrations/migrationsManager");
const {
  migrationState,
  MIGRATION_STATES,
} = require("./commons/utilities/migration-state");
const seed = require("../seeder/seeder");
const RuleEngine = require("./rule-engine/ruleEngine");
const {
  createComponentLogger,
  requestContext,
  requestLogger,
  startHeartbeat,
} = require("./middleware/logger.js");
const lazyBrowser = require("./commons/pdf-service/LazyBrowser");
const { errorHandler } = require("./middleware/error-handler");
const { assertStorageConfig } = require("./commons/services/storage");
const { rejectMultipart } = require("./middleware/file-upload");
const {
  applySharpConcurrency,
} = require("./commons/services/media/image-variants");
const {
  warnIfImportPending,
} = require("./commons/services/media/media-import-status");
const { applyTrustedProxies } = require("./commons/utilities/trusted-proxies");
const { warnIfContactMissing } = require("./commons/services/geo/user-agent");
const { reportIfHashSecretMissing } = require("./middleware/log-hash");
const {
  CustomerUploadJobs,
} = require("./commons/services/customer-upload/customer-upload-jobs");

// Fail fast when the explicitly chosen storage provider is misconfigured.
assertStorageConfig();

// The geo services work without a contact mail, but say so once.
warnIfContactMissing();

// Without its key the API logs no person (no user_hash, no actor_hash), but
// says so once with an error line.
reportIfHashSecretMissing();

// Size the libvips thread pool to the container, not to the detected cores.
applySharpConcurrency();

const dbm = DatabaseManager.getInstance();

const logger = createComponentLogger("server.js");

const app = express();

// First: every line written while a request is handled carries its id.
app.use(requestContext);

const swaggerSpec = require("./docs/swagger-config");

if (process.env.NODE_ENV !== "production") {
  app.use(
    "/api-docs",
    swaggerUi.serve,
    swaggerUi.setup(swaggerSpec, {
      customSiteTitle: "Access API Docs",
      customCss: ".swagger-ui .topbar { display: none }",
    }),
  );
}

// Files are only parsed on the upload routes, after the authorization there
// (see `acceptSingleFile`); every other route turns multipart bodies away.
app.use(rejectMultipart);

app.use(helmet({ crossOriginResourcePolicy: false }));

app.use(function (req, res, next) {
  res.header("Access-Control-Allow-Credentials", true);
  res.header("Access-Control-Allow-Origin", req.headers.origin);
  res.header("Access-Control-Allow-Methods", "GET,PUT,POST,DELETE,OPTIONS");
  res.header(
    "Access-Control-Allow-Headers",
    // `X-Customer-Upload-Link`: the signed link of a booking, which the
    // Admin UI's page „Nachweise einreichen“ sends from the browser.
    "X-Requested-With, X-HTTP-Method-Override, Content-Type, Accept, Authorization, X-Customer-Upload-Link",
  );
  if ("OPTIONS" === req.method) {
    res.sendStatus(200);
  } else {
    next();
  }
});

app.use(requestLogger);
app.use(cookieParser());
applyTrustedProxies(app);
app.use(express.urlencoded({ limit: "1mb", extended: true }));
app.use(express.json({ limit: "1mb" }));

app.get("/healthz/live", (req, res) => {
  res.status(200).json({ status: "ok" });
});

async function pingMongoWithTimeout(client, ms = 800) {
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("mongo ping timeout")), ms),
  );

  const ping = (async () => {
    const mongoClient = dbm.dbClient.connection.getClient();
    await mongoClient.db().admin().ping();
  })();

  return Promise.race([ping, timeout]);
}

// HTTP listens before the migrations have run (the liveness probe must answer
// during a long or waiting run), so readiness - not the listen order - is what
// keeps traffic closed until the migrations of this process have succeeded.
app.get("/healthz/ready", migrationState.readinessGate, async (req, res) => {
  try {
    await pingMongoWithTimeout(dbm.dbClient, 800);

    if (process.env.RULE_ENGINE_ENABLED === "true") {
      if (!RuleEngine.isInitialized?.()) {
        return res.status(503).json({
          status: "degraded",
          details: { ruleEngine: "not-initialized" },
        });
      }
    }

    res.status(200).json({ status: "ok" });
  } catch {
    res.status(503).json({
      status: "unavailable",
    });
  }
});

const userManagementRouter = require("./platform/authentication/authentication-router");
app.use("/auth", userManagementRouter);

const apiRouter = require("./platform/api/api-router");
app.use("/api", apiRouter);

const apiV2Router = require("./platform/api/v2/routes");
app.use("/api/v2", apiV2Router);

const apiRouterTenantRelated = require("./platform/api/api-router-tenant-related");
app.use("/api/:tenant", apiRouterTenantRelated);

const htmlRouterTenantRelated = require("./platform/html-engine/html-router-tenant-related");
app.use("/html/:tenant", htmlRouterTenantRelated);

const jsonRouterTenantRelated = require("./platform/json-engine/json-router-tenant-related");
app.use("/json/:tenant", jsonRouterTenantRelated);

const exportersRouterTenantRelated = require("./platform/exporters/exporters-router-tenant-related");
app.use("/csv/:tenant", exportersRouterTenantRelated);

app.use(errorHandler);

require("./commons/services/checkout/providers/register");
require("./commons/services/access/providers/register-access-providers");

let server;

dbm.connect().then(() => {
  const port = process.env.PORT;
  server = app.listen(port, async () => {
    logger.info(`App listening at ${port}`);
    startHeartbeat();
    app.emit("app_started");
    try {
      await seed(dbm.dbClient.connection);
      await migrationState.track(() => runMigrations(dbm.dbClient.connection));
      // Not migrating is not an error: the legacy resolver route keeps serving
      // the old tree until the media CLI has run (§4.10).
      await warnIfImportPending();
      // Reminders, overdue notices and the deletion deadline of customer
      // uploads, every hour; idempotent, so every instance may run it.
      CustomerUploadJobs.schedule();
      if (process.env.RULE_ENGINE_ENABLED === "true") {
        await RuleEngine.initEngine();
      }
    } catch (err) {
      logger.error("Error during application initialization steps", err);
      if (migrationState.get() !== MIGRATION_STATES.SUCCEEDED) {
        logger.error(
          "Migrations have not completed - /healthz/ready stays 503 and traffic stays closed. See docs/tenant-supervision-cutover.md.",
        );
      }
    }
  });
});

async function gracefulShutdown(signal) {
  logger.info(`${signal} received, starting graceful shutdown...`);

  const forceShutdownTimeout = setTimeout(() => {
    logger.error("Forced shutdown after timeout");
    process.exit(1);
  }, 30000);

  try {
    if (server) {
      await new Promise((resolve) => {
        server.close(() => {
          logger.info("HTTP server closed");
          resolve();
        });
      });
    }

    logger.info("Closing browser instance...");
    await lazyBrowser.cleanup();
    logger.info("Browser closed successfully");

    if (dbm?.dbClient?.connection) {
      logger.info("Closing database connection...");
      await dbm.dbClient.connection.close();
      logger.info("Database closed successfully");
    }

    clearTimeout(forceShutdownTimeout);
    logger.info("Graceful shutdown completed");

    await new Promise((resolve) => setTimeout(resolve, 100));
    process.exit(0);
  } catch (err) {
    logger.error("Error during graceful shutdown", err);
    clearTimeout(forceShutdownTimeout);
    process.exit(1);
  }
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

process.on("uncaughtException", (err) => {
  logger.error("Uncaught Exception", err);
  gracefulShutdown("uncaughtException");
});

process.on("unhandledRejection", (reason, promise) => {
  logger.error("Unhandled Rejection at:", promise, "reason:", reason);
  gracefulShutdown("unhandledRejection");
});

module.exports = app;

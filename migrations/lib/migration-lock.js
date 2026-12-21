/**
 * The lock of the migration runner (tenant supervision spec §11): a single
 * document in MongoDB that names the runner at work and the end of its lease.
 *
 * - Acquiring is one atomic upsert on the fixed `_id`: it matches only a
 *   lease that has run out, so it either takes that one over, inserts the
 *   first lock, or fails with a duplicate key because another runner holds
 *   it. The `_id` index always exists, so there is no index to wait for.
 * - The holder renews its lease while it runs (heartbeat), so a lease only
 *   runs out when its runner died.
 * - Renewing and releasing are bound to the owner: a runner that lost its
 *   lease never touches the lock of the one that took it over.
 *
 * The lease is compared with the clock of the runner that asks, so the
 * servers' clocks must not drift by more than a fraction of the lease.
 */

const crypto = require("crypto");
const os = require("os");

const createComponentLogger = require("../../src/middleware/logger");

const defaultLogger = createComponentLogger("migration-lock");

const LOCK_KEY = "migrations";

const DEFAULTS = Object.freeze({
  leaseMs: 60 * 1000,
  pollMs: 2 * 1000,
  waitTimeoutMs: 10 * 60 * 1000,
});

class MigrationLockTimeoutError extends Error {
  constructor(waitTimeoutMs, holder, key = LOCK_KEY) {
    super(
      key === LOCK_KEY
        ? `Migration lock still held by "${holder ?? "unknown"}" after ${waitTimeoutMs} ms - ` +
            "no migration was run by this process. Another runner is still migrating or died " +
            "less than a lease ago; check it before starting again."
        : `Lock "${key}" still held by "${holder ?? "unknown"}" after ${waitTimeoutMs} ms - ` +
            "nothing was run by this process. Another run is still at work or died " +
            "less than a lease ago; check it before starting again.",
    );
    this.name = "MigrationLockTimeoutError";
  }
}

class MigrationLockLostError extends Error {
  constructor(owner) {
    super(
      `Migration runner "${owner}" lost its lock while running - stopping before the next migration.`,
    );
    this.name = "MigrationLockLostError";
  }
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The lock timing: explicit options first, then the environment, then the
 * defaults.
 *
 * @param {Object} [options]
 * @param {Object} [env=process.env]
 * @returns {{leaseMs: number, pollMs: number, waitTimeoutMs: number}}
 */
function lockTiming(options = {}, env = process.env) {
  return {
    leaseMs: positiveInt(
      options.leaseMs ?? env.MIGRATION_LOCK_LEASE_MS,
      DEFAULTS.leaseMs,
    ),
    pollMs: positiveInt(
      options.pollMs ?? env.MIGRATION_LOCK_POLL_MS,
      DEFAULTS.pollMs,
    ),
    waitTimeoutMs: positiveInt(
      options.waitTimeoutMs ?? env.MIGRATION_LOCK_WAIT_TIMEOUT_MS,
      DEFAULTS.waitTimeoutMs,
    ),
  };
}

function defaultOwnerId() {
  return `${os.hostname()}:${process.pid}:${crypto.randomUUID()}`;
}

const isDuplicateKey = (error) => error?.code === 11000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function tryAcquire(lockModel, key, owner, leaseMs) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs);
  try {
    const lock = await lockModel.findOneAndUpdate(
      { _id: key, expiresAt: { $lte: now } },
      { $set: { owner, acquiredAt: now, heartbeatAt: now, expiresAt } },
      { upsert: true, new: true },
    );
    return lock?.owner === owner ? expiresAt.getTime() : null;
  } catch (error) {
    // The duplicate `_id`: a lease that has not run out is in the way.
    if (isDuplicateKey(error)) return null;
    throw error;
  }
}

async function renew(lockModel, key, owner, leaseMs) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs);
  const lock = await lockModel.findOneAndUpdate(
    { _id: key, owner },
    { $set: { heartbeatAt: now, expiresAt } },
    { new: true },
  );
  return lock ? expiresAt.getTime() : null;
}

async function currentHolder(lockModel, key) {
  const lock = await lockModel.findOne({ _id: key }).lean();
  return lock?.owner;
}

/**
 * Run `work` while holding the migration lock.
 *
 * Waits (polling) while another runner holds the lock and fails with a
 * {@link MigrationLockTimeoutError} when it is still held after
 * `waitTimeoutMs`. `work` gets `{ assertHeld }`: `assertHeld()` throws once
 * the lease was lost - taken over, or run out without a renewal. The lock is released whether `work` succeeds or throws.
 *
 * `key` names the lock document, `migrations` by default: another job that
 * must run alone (a media relocation) holds a lock of its own in the same
 * collection, so it never holds up the migration runner.
 *
 * @param {Object} lockModel The mongoose model of the lock collection
 * @param {Object} options `key`, `ownerId`, `leaseMs`, `pollMs`, `waitTimeoutMs`, `logger`
 * @param {function({assertHeld: function(): void}): Promise<*>} work
 * @returns {Promise<*>} What `work` returns
 */
async function withMigrationLock(lockModel, options, work) {
  const key = options.key ?? LOCK_KEY;
  const owner = options.ownerId ?? defaultOwnerId();
  const logger = options.logger ?? defaultLogger;
  const { leaseMs, pollMs, waitTimeoutMs } = lockTiming(options);

  const waitingSince = Date.now();
  let announced = false;
  let leaseUntil = await tryAcquire(lockModel, key, owner, leaseMs);
  while (leaseUntil === null) {
    if (Date.now() - waitingSince >= waitTimeoutMs) {
      throw new MigrationLockTimeoutError(
        waitTimeoutMs,
        await currentHolder(lockModel, key),
        key,
      );
    }
    if (!announced) {
      logger.info(
        key === LOCK_KEY
          ? "Migration lock is held by another runner, waiting ..."
          : `Lock "${key}" is held by another run, waiting ...`,
      );
      announced = true;
    }
    await sleep(pollMs);
    leaseUntil = await tryAcquire(lockModel, key, owner, leaseMs);
  }

  let lost = false;
  let renewing = Promise.resolve();
  const heartbeat = setInterval(
    () => {
      renewing = renew(lockModel, key, owner, leaseMs).then(
        (renewedUntil) => {
          if (renewedUntil === null) lost = true;
          else leaseUntil = renewedUntil;
        },
        (error) => {
          // The next beat tries again; `leaseUntil` stays, so a lease that
          // could not be renewed in time counts as lost.
          logger.error({ err: error }, "Could not renew the migration lock");
        },
      );
    },
    Math.max(1, Math.floor(leaseMs / 3)),
  );
  heartbeat.unref?.();

  // Lost: another runner holds the lock, or the lease ran out unrenewed and
  // another runner may take it any moment.
  const assertHeld = () => {
    if (lost || Date.now() >= leaseUntil) {
      throw new MigrationLockLostError(owner);
    }
  };

  try {
    return await work({ assertHeld });
  } finally {
    clearInterval(heartbeat);
    await renewing;
    try {
      await lockModel.deleteOne({ _id: key, owner });
    } catch (error) {
      // The lease runs out by itself; never hide the outcome of `work`.
      logger.error({ err: error }, "Could not release the migration lock");
    }
  }
}

module.exports = {
  LOCK_KEY,
  MigrationLockTimeoutError,
  MigrationLockLostError,
  lockTiming,
  withMigrationLock,
};

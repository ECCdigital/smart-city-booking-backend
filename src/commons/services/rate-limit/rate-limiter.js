const RateLimitEventManager = require("../../data-managers/rate-limit-event-manager");
const { TooManyRequestsError } = require("../../../errors/BaseError");
const createComponentLogger = require("../../../middleware/logger");

const logger = createComponentLogger("rate-limiter");

/**
 * A sliding-window rate limiter over the `RateLimitEvent` collection, safe
 * across parallel requests and server processes: an attempt is inserted
 * before it is counted, so two racing attempts both see each other and the
 * limit holds without a lock. A denied attempt is taken back at once and
 * does not extend anyone's wait; an allowed one can be given back with
 * `release()` when the guarded action failed after all.
 */
class RateLimiter {
  /**
   * Counts one attempt of `key` against `limit` per `windowMs`, or `cost`
   * attempts at once: allowed only when all of them fit, denied as a whole.
   *
   * @param {Object} params
   * @param {string} params.key The limited subject, e.g. `signup:ip:203.0.113.7`
   * @param {string} [params.name] The name of the limit for the log, e.g.
   *   `signup_per_ip`; never the subject
   * @param {number} params.limit Attempts allowed per window (≥ 1)
   * @param {number} params.windowMs Length of the sliding window (> 0)
   * @param {number} [params.cost=1] How many attempts this one counts as (≥ 1)
   * @param {Date} [params.now] The clock, for tests
   * @returns {Promise<{ allowed: boolean, retryAfterSeconds: number, deniedBy?: string, release: () => Promise<void> }>}
   *   `retryAfterSeconds` is 0 when allowed, otherwise the seconds until a
   *   slot frees (at least 1); `deniedBy` the `name` of the limit passed.
   */
  static async consume({
    key,
    name,
    limit,
    windowMs,
    cost = 1,
    now = new Date(),
  }) {
    if (typeof key !== "string" || key.length === 0) {
      throw new Error("RateLimiter.consume: key must be a non-empty string");
    }
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("RateLimiter.consume: limit must be an integer >= 1");
    }
    if (!(windowMs > 0)) {
      throw new Error("RateLimiter.consume: windowMs must be > 0");
    }
    if (!Number.isInteger(cost) || cost < 1) {
      throw new Error("RateLimiter.consume: cost must be an integer >= 1");
    }

    const since = new Date(now.getTime() - windowMs);
    // All rows of the attempt go in before the count, in one round trip.
    const takeBack = await RateLimiter._record(key, now, cost);
    let count;
    try {
      count = await RateLimitEventManager.countSince(key, since);
    } catch (error) {
      await RateLimiter._tryTakeBack([takeBack]);
      throw error;
    }

    if (count <= limit) {
      return { allowed: true, retryAfterSeconds: 0, release: takeBack };
    }

    await takeBack();
    // The name only: the key holds the subject, an IP or an address.
    logger.warn(
      {
        logEvent: "rate_limit.check",
        result: "rejected",
        reason: name ?? "unnamed",
      },
      "Rate limit exceeded",
    );

    // Without our rows there are `count - cost` attempts in the window; all
    // of ours fit once `count - limit` of the oldest have left it.
    const freesAt = await RateLimitEventManager.oldestAtWithin(
      key,
      since,
      count - limit - 1,
    );
    const waitMs = freesAt
      ? freesAt.getTime() + windowMs - now.getTime()
      : windowMs;

    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
      deniedBy: name,
      release: async () => {},
    };
  }

  /**
   * `consume`, refusing a denied attempt instead of answering it.
   *
   * @param {Object} params As of `consume`
   * @returns {Promise<{ allowed: true, retryAfterSeconds: 0, release: () => Promise<void> }>}
   * @throws {TooManyRequestsError} Past the limit, with `retryAfterSeconds`
   *   for the `Retry-After` header
   */
  static async enforce(params) {
    const result = await RateLimiter.consume(params);
    if (!result.allowed) {
      throw new TooManyRequestsError("too_many_requests", {
        retryAfterSeconds: result.retryAfterSeconds,
      });
    }
    return result;
  }

  /**
   * Takes the rows of an attempt back that the store failed to count. It may
   * fail at this as well: the first error is the one to answer.
   */
  static async _tryTakeBack(takeBacks) {
    await Promise.allSettled(takeBacks.map((takeBack) => takeBack()));
  }

  /**
   * Inserts the `cost` rows of one attempt.
   *
   * @returns {Promise<() => Promise<void>>} Removes them again
   */
  static async _record(key, now, cost) {
    if (cost === 1) {
      const id = await RateLimitEventManager.record(key, now);
      return () => RateLimitEventManager.remove(id);
    }
    const ids = await RateLimitEventManager.recordMany(key, now, cost);
    return () => RateLimitEventManager.removeMany(ids);
  }

  /**
   * Counts one attempt against several limits at once: allowed only when
   * every limit allows it; a denial takes the reservations of the limits
   * before it back, so a denied attempt spends nothing.
   *
   * @param {Array<{ key: string, name?: string, limit: number, windowMs: number }>} limits
   * @param {Object} [options]
   * @param {Date} [options.now]
   * @returns {Promise<{ allowed: boolean, retryAfterSeconds: number, deniedBy?: string, release: () => Promise<void> }>}
   */
  static async consumeAll(limits, { now = new Date() } = {}) {
    const taken = [];
    for (const limit of limits) {
      let result;
      try {
        result = await RateLimiter.consume({ ...limit, now });
      } catch (error) {
        await RateLimiter._tryTakeBack(taken.map((t) => t.release));
        throw error;
      }
      if (!result.allowed) {
        await Promise.all(taken.map((t) => t.release()));
        return { ...result, release: async () => {} };
      }
      taken.push(result);
    }
    return {
      allowed: true,
      retryAfterSeconds: 0,
      release: async () => {
        await Promise.all(taken.map((t) => t.release()));
      },
    };
  }
}

module.exports = RateLimiter;

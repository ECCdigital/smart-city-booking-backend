/**
 * The delivery of domain events to the webhooks of a tenant (glossary
 * "Fachereignis", "Webhook"). It knows no resource: it reads recorded
 * announcements, asks which of the tenant's active webhooks subscribe to
 * the type, and posts the same envelope to each -
 *
 *   { id, type, occurredAt, tenantId, resource: { type, id }, related }
 *
 * - ids only, no personal data; the receiver reads the details with its
 * own rights.
 *
 * Delivery guarantee: at least once, in no guaranteed order. An attempt
 * claims its row (the manager's lease), which normally keeps two
 * processes from posting the same one; an attempt that stalls past its
 * lease may still post after another took over. Every webhook that
 * answered 2xx is kept on the row, so a retry posts only to those still
 * missing. Whom an event is for is fixed
 * at its first attempt, right after the announcement: a webhook added,
 * switched on or widened while the event is being retried for another does
 * not get it. A webhook that does not answer
 * 2xx in time is tried again after `RETRY_DELAYS_MS`, about a day in all,
 * then the event is `abandoned` for it - also where the process went away
 * during the last attempt, which is not made up for. The id of the event
 * is fixed, so a receiver recognises a repeated delivery.
 *
 * Nothing here runs inside a request: an announcement is delivered right
 * after it was recorded, detached from the operation that announced it,
 * and the sweep picks up what is due - retries, and what a process that
 * went away left behind.
 */

const createComponentLogger = require("../../../middleware/logger");

const DomainEventManager = require("../../data-managers/domain-event-manager");
const TenantManager = require("../../data-managers/tenant-manager");
const { domainEventPublisher } = require("./domain-event-publisher");
const { patternCovers } = require("./domain-event-catalogue");
const WebhookClient = require("./webhook-client");

const logger = createComponentLogger("webhook-delivery-service");

/**
 * The wait before each further attempt: seven attempts within about a
 * day (23 h 36 min).
 */
const RETRY_DELAYS_MS = Object.freeze(
  [1, 5, 30, 2 * 60, 6 * 60, 15 * 60].map((minutes) => minutes * 60 * 1000),
);
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/**
 * How long an attempt holds its row: well above the client's timeout. A
 * claim older than this belongs to a process that is gone.
 */
const CLAIM_LEASE_MS = 2 * 60 * 1000;

/** How often the sweep looks for due rows. */
const SWEEP_INTERVAL_MS = 60 * 1000;

/** The most rows one sweep delivers, so a backlog never starves the rest. */
const SWEEP_BATCH = 100;

const MAX_ERROR_LENGTH = 500;

/** The deliveries under way; `whenIdle` waits for them. */
const inFlight = new Set();

let sweeping = false;
let sweepTimer = null;
let stopListening = null;
/** Set by `shutdown`: a sweep under way takes no further row. */
let shuttingDown = false;

/** The envelope every webhook receives, whatever the resource. */
function envelopeOf(row) {
  return {
    id: row.id,
    type: row.type,
    occurredAt: new Date(row.occurredAt).toISOString(),
    tenantId: row.tenantId,
    resource: { type: row.resource.type, id: row.resource.id },
    related: row.related ?? {},
  };
}

/** Whether a webhook application of the tenant subscribes to the type. */
function subscribes(application, type) {
  return (
    application?.active === true &&
    Array.isArray(application.events) &&
    application.events.some((pattern) => patternCovers(pattern, type))
  );
}

class WebhookDeliveryService {
  /**
   * The ids of the webhooks a claimed row is for: as kept by its first
   * attempt, else those that subscribe now. Kept before anything is posted,
   * at a retry the same once more: the write names the claim, so an attempt
   * that outlived it posts nothing.
   *
   * @param {Object} row The claimed row
   * @param {Object[]} applications The webhook applications of its tenant
   * @returns {Promise<Set<string>|null>} null where the claim is lost
   */
  static async recipientsOf(row, applications) {
    const { recipients, claimedUntil } = row.webhook;
    const ids = Array.isArray(recipients)
      ? recipients
      : applications
          .filter((application) => subscribes(application, row.type))
          .map((application) => application.id);
    const held = await DomainEventManager.fixRecipients(row.tenantId, row.id, {
      recipients: ids,
      claimedUntil,
    });
    return held ? new Set(ids) : null;
  }

  /**
   * One delivery attempt of a claimed row: posts the envelope to every
   * webhook the event is for that still subscribes and does not have it
   * yet, and settles the row - `done`, due again, or `abandoned`.
   *
   * @param {Object} row The claimed row
   * @returns {Promise<void>}
   */
  static async attempt(row) {
    const { id, tenantId } = row;
    try {
      const applications = await TenantManager.getTenantAppByType(
        tenantId,
        "webhook",
      );
      const recipients = await WebhookDeliveryService.recipientsOf(
        row,
        applications,
      );
      if (recipients === null) {
        // Another attempt has the row: it delivers.
        return;
      }
      const delivered = new Set(
        (row.webhook.deliveries ?? []).map((entry) => entry.applicationId),
      );
      const missing = applications.filter(
        (application) =>
          recipients.has(application.id) &&
          subscribes(application, row.type) &&
          !delivered.has(application.id),
      );
      if (missing.length > 0 && row.webhook.attempts > MAX_ATTEMPTS) {
        // The last attempt was claimed and never settled.
        await WebhookDeliveryService.fail(
          row,
          missing
            .map(({ id: to }) => `${to}: the last attempt was interrupted`)
            .join("; "),
        );
        return;
      }
      const body = JSON.stringify(envelopeOf(row));

      const failures = [];
      await Promise.all(
        missing.map(async (application) => {
          // Caught here, so the attempt ends only once every webhook is
          // through: one whose answer cannot be kept leaves none behind.
          try {
            const answer = await WebhookClient.post({
              url: application.url,
              secret: application.secret,
              eventId: id,
              body,
            });
            if (answer.ok) {
              await DomainEventManager.markDelivered(tenantId, id, {
                applicationId: application.id,
                deliveredAt: new Date(),
              });
            } else {
              failures.push(`${application.id}: ${answer.reason}`);
            }
          } catch (err) {
            failures.push(`${application.id}: ${err.message}`);
          }
        }),
      );

      if (failures.length === 0) {
        await DomainEventManager.markDone(tenantId, id, {
          claimedUntil: row.webhook.claimedUntil,
        });
        return;
      }
      await WebhookDeliveryService.fail(row, failures.join("; "));
    } catch (err) {
      // Reading the tenant or keeping the outcome failed: the row stays
      // pending and is tried again like a failed delivery.
      await WebhookDeliveryService.fail(row, err.message).catch((error) => {
        logger.error(
          {
            logEvent: "webhook.delivery",
            result: "failed",
            err: error,
            eventId: id,
            tenantId,
          },
          `Domain event ${id}: the failed attempt could not be kept`,
        );
      });
    }
  }

  /** Settles a failed attempt: due again, or abandoned after the last. */
  static async fail(row, reason) {
    const { id, tenantId } = row;
    const lastError = String(reason).slice(0, MAX_ERROR_LENGTH);
    const { attempts, claimedUntil } = row.webhook;

    if (attempts >= MAX_ATTEMPTS) {
      logger.warn(
        {
          logEvent: "webhook.delivery",
          result: "abandoned",
          eventId: id,
          tenantId,
          type: row.type,
          attempts,
          reason: lastError,
        },
        `Domain event ${id} abandoned after ${attempts} attempts`,
      );
      await DomainEventManager.markAbandoned(tenantId, id, {
        lastError,
        claimedUntil,
      });
      return;
    }
    logger.info(
      {
        logEvent: "webhook.delivery",
        result: "retry",
        eventId: id,
        tenantId,
        type: row.type,
        attempts,
        reason: lastError,
      },
      `Domain event ${id} not delivered, to be tried again`,
    );
    await DomainEventManager.markForRetry(tenantId, id, {
      nextAttemptAt: new Date(Date.now() + RETRY_DELAYS_MS[attempts - 1]),
      lastError,
      claimedUntil,
    });
  }

  /**
   * Delivers one recorded announcement now, if it is due and nobody else
   * is at it.
   *
   * @param {string} eventId
   * @returns {Promise<boolean>} Whether this call made the attempt
   */
  static async deliver(eventId) {
    const row = await DomainEventManager.claimDue({
      id: eventId,
      now: new Date(),
      leaseMs: CLAIM_LEASE_MS,
    });
    if (!row) {
      return false;
    }
    await WebhookDeliveryService.attempt(row);
    return true;
  }

  /**
   * Delivers the rows that are due, oldest first, one after the other, up
   * to `SWEEP_BATCH`. A sweep that is still running is not started twice.
   *
   * @returns {Promise<number>} How many rows this sweep attempted
   */
  static async sweep() {
    if (sweeping) {
      return 0;
    }
    sweeping = true;
    return WebhookDeliveryService.underWay(WebhookDeliveryService.sweepDue());
  }

  /** The rows of one sweep; `sweep` guards it. */
  static async sweepDue() {
    let attempted = 0;
    try {
      while (attempted < SWEEP_BATCH && !shuttingDown) {
        const row = await DomainEventManager.claimDue({
          now: new Date(),
          leaseMs: CLAIM_LEASE_MS,
        });
        if (!row) {
          break;
        }
        await WebhookDeliveryService.attempt(row);
        attempted += 1;
      }
    } finally {
      sweeping = false;
    }
    return attempted;
  }

  /** Runs a delivery detached from its caller; it never throws into it. */
  static detached(run) {
    const running = Promise.resolve()
      .then(run)
      .catch((err) => {
        logger.error(
          { logEvent: "webhook.delivery", result: "failed", err },
          "Webhook delivery failed",
        );
      });
    WebhookDeliveryService.underWay(running);
  }

  /** Keeps a run in `inFlight` until it has settled, and hands it back. */
  static underWay(run) {
    const settled = () => inFlight.delete(run);
    inFlight.add(run);
    run.then(settled, settled);
    return run;
  }

  /** Resolves once every detached delivery under way has settled. */
  static async whenIdle() {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  }

  /**
   * Starts the delivery in this process: every announcement recorded here
   * is delivered right away, and the sweep runs every `SWEEP_INTERVAL_MS`.
   * The timer does not keep the process alive. There is no job
   * infrastructure in the backend to hang this on; several processes may
   * run it side by side, the claim keeps them apart.
   *
   * @param {{ publisher?: Object }} [options] Default: the product's publisher
   * @returns {function(): void} Stops it
   */
  static start({ publisher = domainEventPublisher } = {}) {
    WebhookDeliveryService.stop();
    shuttingDown = false;
    stopListening = publisher.onPublished((event) =>
      WebhookDeliveryService.detached(() =>
        WebhookDeliveryService.deliver(event.id),
      ),
    );
    sweepTimer = setInterval(
      () => WebhookDeliveryService.detached(WebhookDeliveryService.sweep),
      SWEEP_INTERVAL_MS,
    );
    sweepTimer.unref();
    return WebhookDeliveryService.stop;
  }

  /** Stops what `start` started. */
  static stop() {
    stopListening?.();
    stopListening = null;
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  /**
   * Ends the delivery of a process that is about to exit: no new attempt
   * begins, and those under way settle their rows - to be awaited before
   * the database is closed. An attempt is bounded by the client's timeout.
   * What is announced from here on stays pending; the sweep of another
   * process, or of this one once it is back, picks it up.
   *
   * @returns {Promise<void>}
   */
  static async shutdown() {
    shuttingDown = true;
    WebhookDeliveryService.stop();
    await WebhookDeliveryService.whenIdle();
  }
}

module.exports = WebhookDeliveryService;
module.exports.RETRY_DELAYS_MS = RETRY_DELAYS_MS;
module.exports.MAX_ATTEMPTS = MAX_ATTEMPTS;
module.exports.envelopeOf = envelopeOf;

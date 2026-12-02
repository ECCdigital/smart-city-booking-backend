/**
 * The publisher of domain events (glossary "Fachereignis"): the one
 * function any part of the backend calls to announce that something
 * happened to a resource of a tenant.
 *
 *   await publish({
 *     type: "booking.committed",
 *     tenantId,
 *     resource: { type: "booking", id },
 *     related: { bookableIds },
 *   });
 *
 * `publish` records the announcement and returns; who learns of it, and
 * how, is not its business (`webhook-delivery-service.js` delivers to the
 * tenant's webhooks). It never fails the operation that announces: an
 * announcement that cannot be recorded is logged and answered with `null`.
 *
 * An announcement the catalogue does not allow - an undeclared type, a
 * resource of another kind, a `related` key the type does not name, a
 * value that is not an id - is a programming error: tests fail on it,
 * production logs it and announces nothing (as a write to a derived
 * booking flag, `booking.js`).
 */

const createComponentLogger = require("../../../middleware/logger");
const { v4: uuidv4 } = require("uuid");

const {
  domainEventCatalogue,
  resourceOf,
} = require("./domain-event-catalogue");

const logger = createComponentLogger("domain-event-publisher");

/** How long an announcement is kept, delivered or not. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** No id of the platform comes near this length. */
const MAX_ID_LENGTH = 200;

function isId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH
  );
}

/**
 * The `related` of an announcement as it is recorded: the keys the type
 * names, each an id or a list of ids; a key without a value is left out.
 *
 * @returns {Object} The related ids
 * @throws {Error} For a key the type does not name or a value that is no id
 */
function relatedOf(entry, related = {}) {
  const result = {};
  for (const [key, value] of Object.entries(related || {})) {
    if (!entry.related.includes(key)) {
      throw new Error(`${entry.type} does not relate ${key}`);
    }
    if (value === null || value === undefined) {
      continue;
    }
    const ids = Array.isArray(value) ? value : [value];
    if (!ids.every(isId)) {
      throw new Error(
        `${entry.type}: related.${key} holds a value that is no id`,
      );
    }
    result[key] = Array.isArray(value) ? [...value] : value;
  }
  return result;
}

/**
 * @param {Object} [parts]
 * @param {Object} [parts.catalogue] Default: the product's catalogue
 * @param {{ record: Function }} [parts.store] Default: `DomainEventManager`
 * @param {function(): number} [parts.clock]
 * @returns {{ publish: Function, onPublished: Function }}
 */
function createDomainEventPublisher({
  catalogue = domainEventCatalogue,
  store = require("../../data-managers/domain-event-manager"),
  clock = () => Date.now(),
} = {}) {
  const listeners = new Set();

  /** The announcement as it is recorded, or the catalogue's refusal. */
  function recordOf({ type, tenantId, resource, related } = {}) {
    const entry = catalogue.entryOf(type);
    if (!entry) {
      throw new Error(`${type} is not declared in the catalogue`);
    }
    if (!isId(tenantId)) {
      throw new Error(`${type} names no tenant`);
    }
    if (resource?.type !== resourceOf(type) || !isId(resource?.id)) {
      throw new Error(
        `${type} needs a resource { type: "${resourceOf(type)}", id }`,
      );
    }
    const occurredAt = new Date(clock());
    return {
      id: `evt_${uuidv4()}`,
      type,
      tenantId,
      resource: { type: resource.type, id: resource.id },
      related: relatedOf(entry, related),
      occurredAt,
      expiresAt: new Date(occurredAt.getTime() + RETENTION_MS),
    };
  }

  /**
   * Announces a domain event: records it and returns.
   *
   * @param {Object} event
   * @param {string} event.type A type of the catalogue, `<resource>.<action>`
   * @param {string} event.tenantId
   * @param {{ type: string, id: string }} event.resource
   * @param {Object<string, string|string[]>} [event.related] Ids the type
   *   names in the catalogue
   * @returns {Promise<Object|null>} The recorded announcement; null where
   *   it could not be recorded
   * @throws {Error} In tests only, for an announcement the catalogue does
   *   not allow
   */
  async function publish(event) {
    let record;
    try {
      record = recordOf(event);
    } catch (err) {
      const message = `domain event refused: ${err.message}`;
      if (process.env.NODE_ENV === "test") {
        throw new Error(message);
      }
      logger.error(
        {
          logEvent: "domain_event.publish",
          result: "refused",
          type: event?.type,
          tenantId: event?.tenantId,
        },
        message,
      );
      return null;
    }

    let stored;
    try {
      stored = await store.record(record);
    } catch (err) {
      logger.error(
        {
          logEvent: "domain_event.publish",
          result: "failed",
          err,
          type: record.type,
          tenantId: record.tenantId,
        },
        `Domain event ${record.type} could not be recorded`,
      );
      return null;
    }

    for (const listener of listeners) {
      // A listener is told, never waited for, and never heard from.
      Promise.resolve()
        .then(() => listener(stored))
        .catch((err) => {
          logger.error(
            {
              logEvent: "domain_event.listener",
              result: "failed",
              err,
              eventId: stored.id,
              tenantId: stored.tenantId,
            },
            `A listener of domain event ${stored.id} failed`,
          );
        });
    }
    return stored;
  }

  /**
   * Tells a listener of every announcement recorded in this process, right
   * after the record - a hint to start early, not a guarantee: a consumer
   * that must not miss an announcement reads the recorded rows.
   *
   * @param {function(Object): *} listener
   * @returns {function(): void} Stops telling the listener
   */
  function onPublished(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { publish, onPublished };
}

/** The publisher of the product. */
const domainEventPublisher = createDomainEventPublisher();

module.exports = {
  createDomainEventPublisher,
  domainEventPublisher,
  publish: domainEventPublisher.publish,
  RETENTION_MS,
};

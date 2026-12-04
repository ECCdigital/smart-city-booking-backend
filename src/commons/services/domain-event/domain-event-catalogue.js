/**
 * The catalogue of domain events (glossary "Fachereignis"): every type a
 * part of the backend may announce, the way the rights table names every
 * right. A type reads `<resource>.<action>`; its entry names the keys of
 * `related` the announcement may carry. `related` holds ids only, never a
 * name, an address or free text, so an announcement stays free of personal
 * data whatever resource it is about.
 *
 * A new announcement needs one entry here and one call of `publish`
 * (`domain-event-publisher.js`); subscriptions and delivery read the
 * catalogue and know no resource.
 *
 * A subscription names patterns over the catalogue: `*` (every type),
 * `<resource>.*` (every type of a resource) or a declared type.
 */

/** `<resource>.<action>`, both camelCase words. */
const TYPE_FORMAT = /^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/;

/** A key of `related`: an id or a list of ids. */
const RELATED_KEY_FORMAT = /^[a-z][a-zA-Z0-9]*Ids?$/;

const EVERY_TYPE = "*";

/**
 * The declared types. `related` lists the keys an announcement of the type
 * may carry.
 */
const DOMAIN_EVENTS = Object.freeze([
  { type: "booking.requested", related: ["groupBookingId", "bookableIds"] },
  { type: "booking.committed", related: ["groupBookingId", "bookableIds"] },
  { type: "booking.rejected", related: ["groupBookingId", "bookableIds"] },
  { type: "booking.cancelled", related: ["groupBookingId", "bookableIds"] },
]);

/** The resource a type is about: `booking.committed` → `booking`. */
function resourceOf(type) {
  return String(type).split(".")[0];
}

/**
 * A catalogue over the given declarations. The default instance below is
 * the product's; a test builds its own to declare a type of another
 * resource.
 *
 * @param {{ type: string, related?: string[] }[]} declarations
 * @returns {Object} The catalogue
 * @throws {Error} For a type or a related key out of format, or a type
 *   declared twice
 */
function createDomainEventCatalogue(declarations) {
  const entries = new Map();
  for (const { type, related = [] } of declarations) {
    if (!TYPE_FORMAT.test(type)) {
      throw new Error(
        `domain-event-catalogue: ${type} is not <resource>.<action>`,
      );
    }
    if (entries.has(type)) {
      throw new Error(`domain-event-catalogue: ${type} is declared twice`);
    }
    for (const key of related) {
      if (!RELATED_KEY_FORMAT.test(key)) {
        throw new Error(
          `domain-event-catalogue: ${type} relates ${key}, which names no id`,
        );
      }
    }
    entries.set(
      type,
      Object.freeze({ type, related: Object.freeze([...related]) }),
    );
  }
  const resources = new Set([...entries.keys()].map(resourceOf));

  return Object.freeze({
    /** @returns {string[]} Every declared type */
    types: () => [...entries.keys()],

    /** @returns {{ type: string, related: string[] }[]} Every entry */
    entries: () => [...entries.values()],

    /**
     * The patterns beyond the types: `*` and `<resource>.*` of every
     * resource with a declared type.
     *
     * @returns {string[]}
     */
    patterns: () => [EVERY_TYPE, ...[...resources].map((r) => `${r}.*`)],

    /**
     * @param {string} type
     * @returns {{ type: string, related: string[] }|null} The entry, null
     *   for an undeclared type
     */
    entryOf: (type) => entries.get(type) ?? null,

    /**
     * Whether a subscription may name the pattern: `*`, `<resource>.*` of a
     * resource with a declared type, or a declared type.
     *
     * @param {*} pattern
     * @returns {boolean}
     */
    isPattern(pattern) {
      if (typeof pattern !== "string") return false;
      if (pattern === EVERY_TYPE) return true;
      if (pattern.endsWith(".*")) {
        return resources.has(pattern.slice(0, -2));
      }
      return entries.has(pattern);
    },
  });
}

/**
 * Whether a pattern covers a type. Reads the two strings alone, so the
 * delivery needs no catalogue.
 *
 * @param {string} pattern `*`, `<resource>.*` or a type
 * @param {string} type
 * @returns {boolean}
 */
function patternCovers(pattern, type) {
  if (pattern === EVERY_TYPE) return true;
  if (typeof pattern !== "string" || typeof type !== "string") return false;
  if (pattern.endsWith(".*")) {
    return type.startsWith(pattern.slice(0, -1));
  }
  return pattern === type;
}

/** The catalogue of the product. */
const domainEventCatalogue = createDomainEventCatalogue(DOMAIN_EVENTS);

module.exports = {
  DOMAIN_EVENTS,
  createDomainEventCatalogue,
  domainEventCatalogue,
  patternCovers,
  resourceOf,
};

/**
 * The offer gate (tenant supervision spec §5.1): the pure decisions over a
 * tenant and one of its offers (glossary "Angebot"). The rule layer under
 * the public projection (`public-projection.js`, ADR 0003), which the
 * managers apply under the reach `public` - no handler, engine or
 * checkout asks here; the media access asks for what holds a medium
 * (ticket 04). Two questions:
 *
 *   isOfferListable    list, catalog, feed, aggregate - the offer asks to be
 *                      listed in the channel (`isPublic` on websites,
 *                      `isListedInCatalog` in the catalog) and the tenant
 *                      lets it out
 *   isOfferReachable   direct link and a new self-booking - the tenant lets
 *                      it out, no listing switch is a requirement
 *
 * The channel: the catalog of the storefront -
 * its bundle, its counters, the instance and the collective catalog - and
 * the websites, every other list (HTML and JSON engine, feeds, iCal,
 * calendar and occupancy aggregates, the public API lists). A list that
 * names no channel is a websites list.
 *
 * Both start at the tenant (glossary "Aufsichtsstufe"): only a tenant at a
 * public level (`PUBLIC_SUPERVISION_LEVELS`: free, supervised) shows
 * anything - a pending (glossary "Freigabe ausstehend") and a declined
 * (glossary "abgewiesen") tenant are, to the public, the same absence. A
 * tenant without a stored level counts as free. The review dimension of a
 * supervised tenant (§5.1, rows 3-5) is `offerPassesReview`.
 */

const {
  SUPERVISION_LEVELS,
  PUBLIC_SUPERVISION_LEVELS,
  REVIEW_STATUS,
  effectiveLevelOf,
} = require("./supervision-constants");

/** The channels an offer is listed in, each by its own switch. */
const LISTING_CHANNELS = Object.freeze({
  WEBSITES: "websites",
  CATALOG: "catalog",
});

const CHANNEL_SWITCHES = Object.freeze({
  [LISTING_CHANNELS.WEBSITES]: "isPublic",
  [LISTING_CHANNELS.CATALOG]: "isListedInCatalog",
});

const SWITCH_FIELDS = Object.freeze(Object.values(CHANNEL_SWITCHES));

/**
 * The channel a value names; anything but the catalog is the websites,
 * as every list was before the catalog had a switch of its own.
 *
 * @param {*} value
 * @returns {string} One of `LISTING_CHANNELS`
 */
function listingChannelOf(value) {
  return value === LISTING_CHANNELS.CATALOG
    ? LISTING_CHANNELS.CATALOG
    : LISTING_CHANNELS.WEBSITES;
}

/**
 * Whether a tenant appears in public tenant lists and lets any offer out.
 *
 * @param {Object|null} tenant
 * @returns {boolean} false for an unknown tenant and for one at a level
 *   that is not public
 */
function isTenantPubliclyVisible(tenant) {
  if (!tenant) {
    return false;
  }
  return PUBLIC_SUPERVISION_LEVELS.includes(effectiveLevelOf(tenant));
}

/**
 * The review dimension of the gate (§5.1, rows 3-5): a free tenant needs
 * no review, whatever status is stored; under `supervised` an offer
 * passes only with an approved review status (glossary "Prüfstatus") -
 * none, pending and rejected do not, for list and direct link alike.
 *
 * @param {Object} tenant - A tenant that is publicly visible.
 * @param {Object} offer - A bookable or an event.
 * @returns {boolean}
 */
function offerPassesReview(tenant, offer) {
  if (effectiveLevelOf(tenant) !== SUPERVISION_LEVELS.SUPERVISED) {
    return true;
  }
  return offer?.review?.status === REVIEW_STATUS.APPROVED;
}

/**
 * Whether an offer asks to be listed in a channel: its switch for that
 * channel, before the tenant and the review have their say. An offer that
 * asks in no channel is reached by a direct link alone.
 *
 * @param {Object} offer - A bookable or an event.
 * @param {string} [channel] One of `LISTING_CHANNELS`, the websites if none
 * @returns {boolean}
 */
function asksToBeListed(offer, channel) {
  return offer?.[CHANNEL_SWITCHES[listingChannelOf(channel)]] === true;
}

/**
 * The offer's wish to be published (glossary "Veröffentlichungswunsch"):
 * listed in at least one channel. The first submission for review, the
 * readiness, the review queue and the rule on public media read it.
 *
 * @param {Object} offer - A bookable or an event.
 * @returns {boolean}
 */
function wantsPublication(offer) {
  return SWITCH_FIELDS.some((field) => offer?.[field] === true);
}

/**
 * `wantsPublication` as a MongoDB query filter. A fresh object each call,
 * as the driver may cast a filter in place.
 *
 * @returns {Object} `{ $or: [{ isPublic: true }, { isListedInCatalog: true }] }`
 */
function wantsPublicationQuery() {
  return { $or: SWITCH_FIELDS.map((field) => ({ [field]: true })) };
}

/**
 * `wantsPublication` as an aggregation expression, e.g. inside a `$cond`.
 *
 * @returns {Object} `{ $or: ["$isPublic", "$isListedInCatalog"] }`
 */
function wantsPublicationExpression() {
  return { $or: SWITCH_FIELDS.map((field) => `$${field}`) };
}

/**
 * Whether an offer goes out on list-type delivery in a channel: public
 * lists, catalog bundles, feeds, calendar and occupancy aggregates, tag
 * and counter aggregates.
 *
 * @param {{tenant: Object|null, offer: Object, channel?: string}} params
 * @returns {boolean}
 */
function isOfferListable({ tenant, offer, channel }) {
  return (
    isTenantPubliclyVisible(tenant) &&
    asksToBeListed(offer, channel) &&
    offerPassesReview(tenant, offer)
  );
}

/**
 * Whether an offer is reachable by a known direct link and bookable in a
 * new self-booking: its detail, prices, opening hours, availability, block
 * periods, occupancy and the media it needs. A ticket hangs on its event:
 * whoever holds the event passes it, and both have to pass.
 *
 * @param {Object} params
 * @param {Object|null} params.tenant
 * @param {Object} params.offer
 * @param {Object|null} [params.event] The event of a ticket, if it has one
 * @returns {boolean}
 */
function isOfferReachable({ tenant, offer, event = null }) {
  return (
    isTenantPubliclyVisible(tenant) &&
    offerPassesReview(tenant, offer) &&
    (!event || offerPassesReview(tenant, event))
  );
}

module.exports = {
  LISTING_CHANNELS,
  listingChannelOf,
  isTenantPubliclyVisible,
  asksToBeListed,
  wantsPublication,
  wantsPublicationQuery,
  wantsPublicationExpression,
  isOfferListable,
  isOfferReachable,
};

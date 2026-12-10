/**
 * The location a copy of an offer is compared with, shared by the bookable
 * and the event controllers (ECCdigital/tickets#1610). Duplicating in the
 * Admin UI names the original with `?duplicateOf=<id>` on the create route;
 * the copy's location then passes the location guard as on an update: the
 * original's location, as stored, stays as it is, also an old one without
 * a point.
 */

const { scopeOf } = require("../../../commons/services/authorization");

/**
 * @param {import("express").Request} request
 * @param {function(string, string, Object): Promise<?Object>} readOffer The
 *   manager's read of one offer by id, tenant and scope
 * @returns {Promise<*>} The original's stored location; `null` without
 *   `duplicateOf`, for one that is no single id, or for an original the
 *   tenant of the route does not have, so the copy is checked as new
 */
async function originalLocation(request, readOffer) {
  const id = request.query?.duplicateOf;
  if (typeof id !== "string" || id.trim() === "") {
    return null;
  }
  const original = await readOffer(id, request.params.tenant, scopeOf(request));
  return original?.location ?? null;
}

module.exports = { originalLocation };

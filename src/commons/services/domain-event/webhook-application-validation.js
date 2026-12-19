/**
 * What a tenant's webhook applications (glossary "Webhook") must be before
 * they are stored: an id of their own, an address a webhook may point to
 * (`webhook-target.js`), a secret long enough to sign with, and patterns
 * over the catalogue of domain events.
 */

const { BadRequestError } = require("../../../errors/BaseError");
const { domainEventCatalogue } = require("./domain-event-catalogue");
const { targetRefusal } = require("./webhook-target");
const { STORED_SECRET } = require("../stored-secret-service");

const ID_FORMAT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MIN_SECRET_LENGTH = 16;
const MAX_SECRET_LENGTH = 256;
const MAX_URL_LENGTH = 2000;
const MAX_PATTERNS = 50;

/** Why one webhook application cannot be stored, or null. */
function refusalOf(application, applications, catalogue) {
  const { id, url, secret, events } = application;

  if (typeof id !== "string" || !ID_FORMAT.test(id)) {
    return { field: "id", reason: "invalid_id" };
  }
  // The tenant's applications are looked up by id alone in places.
  if (applications.filter((other) => other?.id === id).length > 1) {
    return { field: "id", reason: "id_not_unique" };
  }
  if (typeof url !== "string" || url.length > MAX_URL_LENGTH) {
    return { field: "url", reason: "invalid_url" };
  }
  const target = targetRefusal(url);
  if (target) {
    return { field: "url", reason: target };
  }
  // A marker that is still here stands for no stored secret.
  if (secret === STORED_SECRET) {
    return { field: "secret", reason: "secret_required" };
  }
  if (
    typeof secret !== "string" ||
    secret.length < MIN_SECRET_LENGTH ||
    secret.length > MAX_SECRET_LENGTH
  ) {
    return { field: "secret", reason: "secret_length" };
  }
  if (
    !Array.isArray(events) ||
    events.length === 0 ||
    events.length > MAX_PATTERNS
  ) {
    return { field: "events", reason: "events_required" };
  }
  const unknown = events.find((pattern) => !catalogue.isPattern(pattern));
  if (unknown !== undefined) {
    return { field: "events", reason: "unknown_pattern", pattern: unknown };
  }
  return null;
}

/**
 * Checks the webhook applications among a tenant's applications, with the
 * secrets as they are about to be stored (after
 * `StoredSecretService.restore`). Applications of other types are not
 * looked at.
 *
 * @param {Object[]} applications The tenant's applications
 * @param {Object} [catalogue] Default: the product's catalogue
 * @throws {BadRequestError} `invalid_webhook_application`; `params` names
 *   the application's `id`, the `field`, the `reason` and, for
 *   `unknown_pattern`, the `pattern`
 */
function assertWebhookApplications(
  applications,
  catalogue = domainEventCatalogue,
) {
  const all = Array.isArray(applications) ? applications : [];
  for (const application of all) {
    if (application?.type !== "webhook") continue;
    const refusal = refusalOf(application, all, catalogue);
    if (refusal) {
      throw new BadRequestError("invalid_webhook_application", {
        id: typeof application.id === "string" ? application.id : null,
        ...refusal,
      });
    }
  }
}

module.exports = { assertWebhookApplications, MIN_SECRET_LENGTH };

/**
 * What a tenant's webhook applications (glossary "Webhook") must be before
 * they are stored: an id of their own that names no application the
 * platform looks up by it, an address a webhook may point to
 * (`webhook-target.js`), a secret long enough to sign with, and patterns
 * over the catalogue of domain events.
 */

const { BadRequestError } = require("../../../errors/BaseError");
const { domainEventCatalogue } = require("./domain-event-catalogue");
const { targetRefusal } = require("./webhook-target");
const { STORED_SECRET } = require("../stored-secret-service");
const {
  PAYMENT_CLASS_MAP,
} = require("../../entities/application/applicationFactory");
const {
  accessAppTypes,
} = require("../../entities/application/accessApplication");

const ID_FORMAT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** The single sign-on of a tenant, looked up by this id (`keycloak-verifier.js`). */
const SSO_ID = "keycloak";
const MIN_SECRET_LENGTH = 16;
const MAX_SECRET_LENGTH = 256;
const MAX_URL_LENGTH = 2000;
const MAX_PATTERNS = 50;

/**
 * Whether an id is that of a payment, access or sign-on application. The
 * platform finds these by id alone, and a new tenant gets its `invoice`
 * after the check: a webhook of that id would stand in for it.
 */
function isReservedId(id) {
  return (
    id === SSO_ID ||
    Object.hasOwn(PAYMENT_CLASS_MAP, id) ||
    Object.hasOwn(accessAppTypes, id)
  );
}

/** Why one webhook application cannot be stored, or null. */
function refusalOf(application, applications, catalogue) {
  const { id, url, secret, events } = application;

  if (typeof id !== "string" || !ID_FORMAT.test(id)) {
    return { field: "id", reason: "invalid_id" };
  }
  if (isReservedId(id)) {
    return { field: "id", reason: "id_reserved" };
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

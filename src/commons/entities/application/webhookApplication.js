const TenantApplication = require("./tenantApplication");
const SecurityUtils = require("../../utilities/security-utils");

/**
 * A webhook of a tenant (glossary "Webhook"): the address domain events
 * are posted to, the secret their signature is made with, and the patterns
 * of the types it subscribes to (`*`, `booking.*`, `booking.committed`). A
 * tenant may have several, told apart by `id`. Only an active one receives.
 */
class WebhookApplication extends TenantApplication {
  constructor(params = {}) {
    super({ type: "webhook", ...params });
    this.url = params.url || "";
    this.secret = params.secret || null;
    this.events = Array.isArray(params.events) ? [...params.events] : [];
  }

  /**
   * The secret signs what goes to one address: with another address it has
   * to be typed again, so a changed address never gets signed with it.
   */
  static get secrets() {
    return { secret: ["url"] };
  }

  decrypt() {
    if (SecurityUtils.isEncrypted(this.secret)) {
      this.secret = SecurityUtils.decrypt(this.secret);
    }
  }

  encrypt() {
    if (this.secret && typeof this.secret === "string") {
      this.secret = SecurityUtils.encrypt(this.secret);
    }
  }

  static get Schema() {
    return {
      ...super.Schema,
      url: { type: String, default: "" },
      secret: { type: Object, default: null },
      events: { type: Array, default: [] },
    };
  }
}

module.exports = WebhookApplication;

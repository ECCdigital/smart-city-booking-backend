const tenantSchemaDefinition = require("../../schemas/tenantSchema");
const SchemaUtils = require("../../utilities/schemaUtils");
const { exportTenantMedia } = require("../../services/media/tenant-media");
const {
  MEDIA_REFERENCE_SOURCE,
  absoluteMediaReferenceUrl,
  toMediaReference,
} = require("../../services/media/media-reference");
const { isAddressableUrl } = require("../../schemas/mediaSchema");
const { LEGAL_DOCUMENT_TYPE } = require("../../utilities/legal-documents");
/**
 * Represents a tenant in the system.
 * A tenant is an organization or entity that uses the platform.
 */
class Tenant {
  constructor(params = {}) {
    const defaults = SchemaUtils.createDefaults(tenantSchemaDefinition);
    Object.assign(this, defaults);

    Object.keys(tenantSchemaDefinition).forEach((key) => {
      if (params[key] !== undefined) {
        this[key] = params[key];
      }
    });
  }

  exportPublic() {
    const publicFields = [
      "id",
      "name",
      "contactName",
      "location",
      "mail",
      "phone",
      "website",
      "bookableDetailLink",
      "eventDetailLink",
      "defaultEventCreationMode",
      "enablePublicStatusView",
    ];

    const exported = publicFields.reduce((result, field) => {
      if (this[field] !== undefined) {
        result[field] = this[field];
      }
      return result;
    }, {});
    exported.accessApps = this._exportPublicAccessApps();
    exported.usesDigitalKeys = this.usesDigitalKeys();
    exported.rightOfWithdrawalUrl = this.rightOfWithdrawalUrl();
    // Whether customer uploads are on and which formats a field may take:
    // what the bookable form and the storefront need, none of the
    // retention or mail settings.
    exported.customerUploads = {
      enabled: this.customerUploads?.enabled === true,
      formats: [...(this.customerUploads?.formats || [])],
    };
    return exported;
  }

  /**
   * The absolute address of the tenant's right of withdrawal, the one
   * legal document the public export carries: the storefront checkout links
   * it for every customer, signed in or not. Absolute, since the link leaves
   * the platform. Only the address goes out, nothing else of
   * `legalDocuments`. An external address stored without a scheme
   * (`stadt.de/widerruf.pdf`, from before the save refused it) stays home:
   * the storefront would read it relative to its own page.
   *
   * @returns {string|null} The address, or null without such a document.
   */
  rightOfWithdrawalUrl() {
    const document = (this.legalDocuments || []).find(
      (legalDocument) =>
        legalDocument?.type === LEGAL_DOCUMENT_TYPE.RIGHT_OF_WITHDRAWAL,
    );
    const reference = toMediaReference(document?.reference);
    if (
      reference?.source === MEDIA_REFERENCE_SOURCE.EXTERNAL &&
      !isAddressableUrl(reference.url)
    ) {
      return null;
    }
    return absoluteMediaReferenceUrl(reference, this.id);
  }

  /**
   * Whether the tenant uses digital keys: at least
   * one active access application, lockers included. Unlike `accessApps`
   * it does not ask for a customer service, and it says yes or no only,
   * never which kind of system.
   *
   * @returns {boolean}
   */
  usesDigitalKeys() {
    return (this.applications || []).some(
      (app) => app?.type === "access" && app.active === true,
    );
  }

  /**
   * The tenant as a customer's booking carries it (tenant supervision spec
   * §5.2, glossary "Mandanten-Aufsicht"): the name and the support and
   * emergency contact, the same fields `exportPublic` names them by, and
   * nothing of the supervision - a booking is a contract with the tenant,
   * whatever its level.
   *
   * @returns {{ id, name, contactName, mail, phone, accessApps }}
   */
  exportBookingSnapshot() {
    return {
      id: this.id,
      name: this.name,
      contactName: this.contactName,
      mail: this.mail,
      phone: this.phone,
      accessApps: this._exportPublicAccessApps(),
    };
  }

  /**
   * The customer-service contact of every access application that has one
   * (glossary "Notfallhilfe"), for the storefront's emergency help. Each
   * entry is built key by key - an application carries its provider's
   * credentials, and nothing of it leaves but what is named here.
   *
   * The title names the provider to the customer; it is `null` when the
   * application has none.
   *
   * @returns {Array<{ id: string, title: string|null, customerService: { name, phone, email } }>}
   */
  _exportPublicAccessApps() {
    return (this.applications || [])
      .filter(
        (app) =>
          app.type === "access" && app.active === true && app.customerService,
      )
      .map((app) => ({
        id: app.id,
        title: app.title || null,
        customerService: {
          name: app.customerService.name,
          phone: app.customerService.phone,
          email: app.customerService.email,
        },
      }));
  }

  /**
   * The tenant as it goes out to whoever may see all of it: every media
   * reference of its legal documents enriched with the URL it resolves to
   * (spec §6.1). What is stored stays untouched — the derivation happens on the
   * way out only.
   *
   * `exportPublic` is the other export and deliberately unaffected: legal
   * documents are filed and maintained here, not delivered.
   *
   * @returns {Object} The tenant as it goes out.
   */
  exportWithMedia() {
    return exportTenantMedia(this);
  }

  validate() {
    return SchemaUtils.validate(this, tenantSchemaDefinition);
  }

  static create(params) {
    const tenant = new Tenant(params);
    tenant.validate();
    return tenant;
  }
}

module.exports = Tenant;

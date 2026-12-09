const TenantApplication = require("./tenantApplication");
const SecurityUtils = require("../../utilities/security-utils");

class AuthApplication extends TenantApplication {
  constructor(params) {
    super({ type: "auth", ...params });
    // Without a trailing slash: the URL is joined with `/realms/…` for the
    // issuer and every endpoint. The model rebuilds the application on read
    // and on save, so a URL stored with the slash loses it without migration.
    this.serverUrl = (params.serverUrl || "").replace(/\/+$/, "");
    this.realm = params.realm || "";
    this.publicClient = params.publicClient || "";
    this.privateClient = params.privateClient || "";
    // The alias of an identity provider in the realm, sent as `kc_idp_hint`
    // with the silent check only (storefront and BFF). Empty: no hint.
    this.kcIdpHint =
      typeof params.kcIdpHint === "string" ? params.kcIdpHint.trim() : "";
    this.privateClientSecret = params.privateClientSecret || null;
    this.roleMapping = params.roleMapping || {};
  }

  static get secrets() {
    return { privateClientSecret: ["serverUrl", "realm", "privateClient"] };
  }

  /**
   * Decrypts the private client secret if it exists.
   */
  decrypt() {
    if (this.privateClientSecret) {
      this.privateClientSecret = SecurityUtils.decrypt(
        this.privateClientSecret,
      );
    }
  }

  /**
   * Encrypts the private client secret if it exists.
   */
  encrypt() {
    if (this.privateClientSecret) {
      this.privateClientSecret = SecurityUtils.encrypt(
        this.privateClientSecret,
      );
    }
  }

  removePrivateData() {
    delete this.privateClientSecret;
    delete this.roleMapping;
    delete this.privateClient;
  }

  static get Schema() {
    return {
      ...super.Schema,
      serverUrl: { type: String, default: "" },
      realm: { type: String, default: "" },
      publicClient: { type: String, default: "" },
      privateClient: { type: String, default: "" },
      kcIdpHint: { type: String, default: "" },
      privateClientSecret: { type: Object, default: null },
      roleMapping: { type: Object, default: {} },
    };
  }
}

module.exports = AuthApplication;

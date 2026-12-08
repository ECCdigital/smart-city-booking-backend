const { failRequestWith } = require("../../../middleware/logger");
const InstanceManger = require("../../../commons/data-managers/instance-manager");
const TenantManager = require("../../../commons/data-managers/tenant-manager");
const MediaReferenceGuard = require("../../../commons/services/media/media-reference-guard");
const {
  customerUploadCeilings,
  virusScanMode,
  customerUploadLimits,
} = require("../../../commons/services/customer-upload/customer-upload-rules");
const {
  PUBLIC,
  reachesOf,
} = require("../../../commons/services/authorization");
const KeycloakCheckService = require("../../../commons/services/keycloak-check/keycloak-check-service");
const StoredSecretService = require("../../../commons/services/stored-secret-service");
const JwtHelper = require("../../../commons/utilities/jwt-helper");
const { BaseError, BadRequestError } = require("../../../errors/BaseError");

/**
 * Web Controller for the instance. The right is the router's
 * (`instance.read`, `instance.update`: the instance owner).
 */
class InstanceController {
  static async getInstance(request, response) {
    try {
      const instance = await InstanceManger.getInstance();
      response
        .status(200)
        .send(
          StoredSecretService.mask(instance?.exportWithMedia() ?? instance),
        );
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send({ message: error.message });
    }
  }

  static async getPublicInstance(request, response) {
    try {
      const instance = await InstanceManger.getInstance();
      instance.removePrivateData();

      const usesDigitalKeys =
        await TenantManager.hasTenantWithDigitalKeys(PUBLIC);
      response.status(200).send({
        ...instance.exportWithMedia(),
        usesDigitalKeys,
        // The instance's limits, held under the ceilings of the environment;
        // the admin shows them on the upload fields, the storefront checks
        // files against them before sending.
        customerUploadLimits: customerUploadLimits(instance.customerUploads),
        // The ceilings themselves: how high the admin may set the limits.
        customerUploadCeilings: customerUploadCeilings(),
        // Whether customer uploads are scanned for viruses, as the operator
        // set it: `required` or `off`.
        customerUploadVirusScan: virusScanMode(),
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send({ message: error.message });
    }
  }

  static async storeInstance(request, response) {
    try {
      const { body } = request;

      // The body is stored as the whole instance: one without owners would
      // leave the instance without an instance owner.
      // Empty or blank ids name nobody, so a list of only those counts as none.
      const namesAnOwner =
        Array.isArray(body?.ownerUserIds) &&
        body.ownerUserIds.some(
          (id) => typeof id === "string" && id.trim() !== "",
        );
      if (!namesAnOwner) {
        throw new BadRequestError("instance_owners_required", {
          field: "ownerUserIds",
        });
      }

      await MediaReferenceGuard.assertInstanceStorable(
        body,
        reachesOf(request),
      );

      // A secret the answer masked comes back as the marker: it stays.
      StoredSecretService.restore(await InstanceManger.getInstance(), body);

      // The person of the session confirms the licence of a new font.
      const updatedInstance = await InstanceManger.updateInstance(body, {
        userId: request.user?.id ?? null,
      });
      response
        .status(200)
        .send(
          StoredSecretService.mask(
            updatedInstance?.exportWithMedia() ?? updatedInstance,
          ),
        );
    } catch (error) {
      // A refused body (no owners, a rejected media reference) has to reach
      // the admin UI with its code — the blanket 500 below would hide why the
      // save was refused.
      if (error instanceof BaseError) {
        failRequestWith(response, error);
        return response.status(error.statusCode).send(error.toJSON());
      }

      failRequestWith(response, error);
      response.status(500).send({ message: error.message });
    }
  }

  /**
   * „Realm prüfen“: checks the stored Keycloak realm from outside and
   * answers one row per requirement (`instance.checkRealm`, the instance
   * owner). Nothing is stored. A refused body or missing stored values reach
   * the error handler as `400`.
   *
   * @param {import("express").Request} request Body `{ mode, apps }`
   * @param {import("express").Response} response `{ checkedAt, rows }`
   */
  static async checkKeycloakRealm(request, response) {
    const result = await KeycloakCheckService.check(request.body, {
      authType: request.user?.authType ?? null,
      accessToken: JwtHelper.extractToken(request.headers.authorization),
    });
    response.status(200).send(result);
  }

  static async getBookableCustomFields(request, response) {
    const bookableCustomFields = await InstanceManger.getBookableCustomFields();

    response.status(200).send(bookableCustomFields);
  }
}

module.exports = InstanceController;

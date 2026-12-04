const TenantManager = require("../../../commons/data-managers/tenant-manager");
const Tenant = require("../../../commons/entities/tenant/tenant");
const UserManager = require("../../../commons/data-managers/user-manager");
const MembershipManager = require("../../../commons/data-managers/membership-manager");
const createComponentLogger = require("../../../middleware/logger");
const { failRequestWith } = require("../../../middleware/logger");
const { personHash } = require("../../../middleware/log-hash");
const { v4: uuidv4 } = require("uuid");
const { RoleManager } = require("../../../commons/data-managers/role-manager");
const Membership = require("../../../commons/entities/tenant/membership");
const InvitationService = require("../../../commons/services/invitation-service");
const ChallengeManager = require("../../../commons/data-managers/challenge-manager");
const PaymentUtils = require("../../../commons/utilities/payment-utils");
const MembershipService = require("../../../commons/services/membership/membership-service");
const AccessAppLifecycleService = require("../../../commons/services/access/access-app-lifecycle-service");
const StoredSecretService = require("../../../commons/services/stored-secret-service");
const {
  assertWebhookApplications,
} = require("../../../commons/services/domain-event/webhook-application-validation");
const {
  domainEventCatalogue,
} = require("../../../commons/services/domain-event/domain-event-catalogue");
const {
  validateMailSnippets,
  validateMailSubjects,
} = require("../../../commons/mail-service/templates/mail-snippet-overrides");
const {
  normalizeUserId,
  userIdsMatch,
} = require("../../../commons/utilities/user-id-utils");
const PdfService = require("../../../commons/pdf-service/pdf-service");
const {
  isValidVatId,
} = require("../../../commons/entities/application/payment/invoiceApplication");
const {
  isValidBookingLayout,
} = require("../../../commons/pdf-service/pdf-booking-layout");
const {
  validatePdfBookingTableMeta,
} = require("../../../commons/pdf-service/pdf-booking-table-meta");
const {
  getCancellationRefundTiersError,
  getRefundPercentageWithoutTimeSpanError,
} = require("../../../commons/utilities/cancellation-refund-tiers");
const {
  getLegalDocumentAddressError,
  getLegalDocumentsError,
} = require("../../../commons/utilities/legal-documents");
const MediaReferenceGuard = require("../../../commons/services/media/media-reference-guard");
const {
  getCustomerUploadSettingsError,
  normalizeCustomerUploadSettings,
} = require("../../../commons/services/customer-upload/customer-upload-rules");
const {
  BaseError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} = require("../../../errors/BaseError");
const membershipSchemaDefinition = require("../../../commons/schemas/membershipSchema");
const {
  PUBLIC,
  tenantsOf,
  scopeOf,
  reachesOf,
} = require("../../../commons/services/authorization");
const ApiResponse = require("../../../commons/utilities/api-response");
const {
  computeReadiness,
} = require("../../../commons/services/supervision/readiness-service");
const Formatters = require("../../../commons/utilities/formatters");
const TenantCreationService = require("../../../commons/services/tenant/tenant-creation-service");
const {
  assertSupervisionLevel,
} = require("../../../commons/services/supervision/supervision-constants");

const PDF_TEMPLATE_FIELDS = {
  receiptTemplate: "receipt",
  invoiceTemplate: "invoice",
  cancellationTemplate: "cancellation",
  withdrawalTemplate: "withdrawal",
};

/**
 * Validates all PDF templates contained in a request body. Returns an error
 * message or null when all provided templates are valid. Empty templates are
 * allowed (the default template is used in that case).
 *
 * A template the tenant already stores unchanged is checked only for its
 * frame, not for the content its type requires, so a tenant with an older
 * template can still be saved.
 */
function validatePdfTemplates(body, storedTenant = null) {
  for (const [field, templateType] of Object.entries(PDF_TEMPLATE_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const template = body[field];
    if (!template) continue;

    const unchanged = !!storedTenant && storedTenant[field] === template;
    const errors = PdfService.validateTemplate(
      template,
      unchanged ? null : templateType,
    );
    if (errors.length) {
      return `Invalid PDF template "${field}": ${errors.join("; ")}`;
    }
  }
  return null;
}

function validatePdfBookingLayout(body) {
  if (!Object.prototype.hasOwnProperty.call(body, "pdfBookingLayout")) {
    return null;
  }
  if (!body.pdfBookingLayout || isValidBookingLayout(body.pdfBookingLayout)) {
    return null;
  }
  return `Invalid pdfBookingLayout "${body.pdfBookingLayout}". Allowed values: summary, compact, detailed`;
}

function validateMailBookingPeriodFormat(body) {
  if (!Object.prototype.hasOwnProperty.call(body, "mailBookingPeriodFormat")) {
    return null;
  }
  if (
    Formatters.MAIL_BOOKING_PERIOD_FORMATS.includes(
      body.mailBookingPeriodFormat,
    )
  ) {
    return null;
  }
  return `Invalid mailBookingPeriodFormat "${body.mailBookingPeriodFormat}". Allowed values: ${Formatters.MAIL_BOOKING_PERIOD_FORMATS.join(", ")}`;
}

function validatePdfBookingTableMetaField(body) {
  if (!Object.prototype.hasOwnProperty.call(body, "pdfBookingTableMeta")) {
    return null;
  }
  return validatePdfBookingTableMeta(body.pdfBookingTableMeta);
}

function validateCancellationRefundTiersField(body) {
  if (!Object.prototype.hasOwnProperty.call(body, "cancellationRefundTiers")) {
    return null;
  }
  return getCancellationRefundTiersError(body.cancellationRefundTiers);
}

function validateRefundPercentageWithoutTimeSpanField(body) {
  if (
    !Object.prototype.hasOwnProperty.call(
      body,
      "cancellationRefundPercentageWithoutTimeSpan",
    )
  ) {
    return null;
  }
  return getRefundPercentageWithoutTimeSpanError(
    body.cancellationRefundPercentageWithoutTimeSpan,
  );
}

const TENANT_DESCRIPTION_MAX_LENGTH = 300;

function validateDescriptionField(body) {
  if (!Object.prototype.hasOwnProperty.call(body, "description")) {
    return null;
  }
  if (typeof body.description !== "string") {
    return "Invalid description. Must be plain text";
  }
  if (body.description.length > TENANT_DESCRIPTION_MAX_LENGTH) {
    return `Invalid description. At most ${TENANT_DESCRIPTION_MAX_LENGTH} characters`;
  }
  return null;
}

function validateLegalDocumentsField(body) {
  if (!Object.prototype.hasOwnProperty.call(body, "legalDocuments")) {
    return null;
  }
  return (
    getLegalDocumentsError(body.legalDocuments) ||
    getLegalDocumentAddressError(body.legalDocuments)
  );
}

/**
 * The tenant's VAT ID on the invoice application, if the request sends one:
 * two letters of country code, then digits and letters (ECCdigital/tickets#1600).
 */
function validateTenantVatIdField(body) {
  if (!Array.isArray(body.applications)) {
    return null;
  }
  const invoice = body.applications.find((app) => app?.id === "invoice");
  if (!invoice || isValidVatId(invoice.tenantVatId)) {
    return null;
  }
  return "Invalid tenantVatId. Two letters of country code, then digits and letters, e.g. DE123456789";
}

const logger = createComponentLogger("tenant-controller");

/**
 * Writes a change of a membership or its roles by the tenant's user
 * management (`membership.roles`): the tenant, the member as `user_hash`
 * and the one who acts as `actor_hash`. What changed is the message.
 *
 * @param {import("express").Request} request The request that changed it
 * @param {string} userId The member
 * @param {string} msg What changed, without any person
 */
function logMembership(request, userId, msg) {
  logger.info(
    {
      logEvent: "membership.roles",
      result: "ok",
      tenantId: request.params.tenant,
      userHash: personHash(userId),
      actorHash: personHash(request.user?.id),
    },
    msg,
  );
}

/**
 * Web Controller for the tenants. The right is the router's (`tenant.*`
 * for the tenant the route names, `tenantUser.*` for its members); a
 * handler hands `scopeOf(req)` on and never branches over rights. Left to
 * the adapter: the creation over the obsolete PUT (`also: ["create"]`, ADR 0001) and
 * the protection of an owner against removal by a user manager.
 */
class TenantController {
  /** The 404 of a tenant the manager did not find. */
  static _notFound(response, id) {
    return ApiResponse.fail(
      response,
      new NotFoundError("tenant_not_found", { id }),
    );
  }

  /**
   * The tenants within the reach: in full the ones the user owns (every
   * one under `any`; the scope carries the owned set, ADR 0002), with
   * `?publicTenants=true` the public projection of the ones the user
   * belongs to. A declined tenant goes out to its owner as to any member:
   * the membership rests (glossary "Ruhende Mitgliedschaft") and the
   * tenant stays theirs to see.
   */
  static async getTenants(request, response) {
    try {
      const publicTenants = request.query.publicTenants === "true";
      const supervisionLevel = request.query.supervisionLevel || undefined;
      if (supervisionLevel !== undefined) {
        assertSupervisionLevel(supervisionLevel);
      }

      const scope = scopeOf(request);
      // The public projection lists the tenants of the memberships, not the
      // owned ones the route's owner key names.
      const tenants = await TenantManager.getTenants(
        publicTenants
          ? {
              ...scope,
              tenantIds: tenantsOf(request.principal, {
                tenantsOf: "membership",
              }),
            }
          : scope,
        { ...(supervisionLevel !== undefined && { supervisionLevel }) },
      );

      response
        .status(200)
        .send(
          tenants.map((tenant) =>
            publicTenants
              ? tenant.exportPublic()
              : StoredSecretService.mask(
                  AccessAppLifecycleService.redactBackendState(
                    tenant.exportWithMedia(),
                  ),
                ),
          ),
        );
    } catch (error) {
      if (error instanceof BaseError) {
        return ApiResponse.fail(response, error);
      }
      failRequestWith(response, error);
      response.sendStatus(500);
    }
  }

  static async getPublicTenants(request, response) {
    try {
      const tenants = await TenantManager.getTenants(PUBLIC);
      const publicTenants = tenants.map((tenant) => tenant.exportPublic());
      response.status(200).send(publicTenants);
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not get public tenants");
    }
  }

  static async getTenant(request, response) {
    try {
      const id = request.params.tenant;

      const tenant = await TenantManager.getTenant(id, scopeOf(request));
      if (!tenant) {
        return TenantController._notFound(response, id);
      }

      response
        .status(200)
        .send(
          StoredSecretService.mask(
            AccessAppLifecycleService.redactBackendState(
              tenant.exportWithMedia(),
            ),
          ),
        );
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("could not get tenant");
    }
  }

  /**
   * The readiness check (glossary "Bereitschafts-Check") of the tenant of
   * the path: computed on every call, the same answer for the tenant owner
   * and the instance owner. The route's marker decides who reads it.
   */
  static async getReadiness(request, response) {
    try {
      const readiness = await computeReadiness(request.params.tenant);
      response.status(200).json(readiness);
    } catch (err) {
      if (err instanceof BaseError) {
        return ApiResponse.fail(response, err);
      }
      failRequestWith(response, err);
      response.status(500).send("could not compute readiness");
    }
  }

  /**
   * What a webhook of the tenant may subscribe to: the types of the
   * catalogue of domain events and the patterns over them (`*`,
   * `<resource>.*`). The same for every tenant; it lets an editor offer
   * exactly what `PUT /api/tenants` accepts.
   */
  static getDomainEventTypes(request, response) {
    response.status(200).json({
      types: domainEventCatalogue.entries(),
      patterns: domainEventCatalogue.patterns(),
    });
  }

  /**
   * @deprecated Use createTenant or updateTenant instead.
   *
   * The route carries `tenant.update` for the tenant of the body; an
   * unknown id creates, which the marker names as its second question
   * (`tenant.create`, ADR 0001).
   */
  static async storeTenant(request, response, next) {
    const tenant = new Tenant(request.body);
    let isUpdate;

    try {
      const existingTenant = await TenantManager.getTenant(
        tenant.id,
        scopeOf(request),
      );
      isUpdate = !!(existingTenant && existingTenant.id);
    } catch (error) {
      logger.error(error);
      isUpdate = false;
    }

    if (isUpdate) {
      await TenantController.updateTenant(request, response);
    } else if (request.reaches?.create !== "any") {
      return next(new ForbiddenError());
    } else {
      await TenantController.createTenant(request, response);
    }
  }

  static async createTenant(request, response) {
    try {
      const user = request.user;

      if (Object.prototype.hasOwnProperty.call(request.body, "mailSnippets")) {
        try {
          validateMailSnippets(request.body.mailSnippets);
        } catch (error) {
          failRequestWith(response, error);
          return response.status(400).send(error.message);
        }
      }

      if (Object.prototype.hasOwnProperty.call(request.body, "mailSubjects")) {
        try {
          validateMailSubjects(request.body.mailSubjects);
        } catch (error) {
          failRequestWith(response, error);
          return response.status(400).send(error.message);
        }
      }

      const templateError = validatePdfTemplates(request.body);
      if (templateError) {
        return response.status(400).send(templateError);
      }

      const layoutError = validatePdfBookingLayout(request.body);
      if (layoutError) {
        return response.status(400).send(layoutError);
      }

      const tableMetaError = validatePdfBookingTableMetaField(request.body);
      if (tableMetaError) {
        return response.status(400).send(tableMetaError);
      }

      const mailBookingPeriodFormatError = validateMailBookingPeriodFormat(
        request.body,
      );
      if (mailBookingPeriodFormatError) {
        return response.status(400).send(mailBookingPeriodFormatError);
      }

      const cancellationRefundTiersError = validateCancellationRefundTiersField(
        request.body,
      );
      if (cancellationRefundTiersError) {
        return response.status(400).send(cancellationRefundTiersError);
      }

      const refundPercentageWithoutTimeSpanError =
        validateRefundPercentageWithoutTimeSpanField(request.body);
      if (refundPercentageWithoutTimeSpanError) {
        return response.status(400).send(refundPercentageWithoutTimeSpanError);
      }

      const legalDocumentsError = validateLegalDocumentsField(request.body);
      if (legalDocumentsError) {
        return response.status(400).send(legalDocumentsError);
      }

      const descriptionError = validateDescriptionField(request.body);
      if (descriptionError) {
        return response.status(400).send(descriptionError);
      }

      const tenantVatIdError = validateTenantVatIdField(request.body);
      if (tenantVatIdError) {
        return response.status(400).send(tenantVatIdError);
      }

      // The settings of customer uploads, checked as at a change: with the
      // defaults for what the request leaves out.
      if (
        Object.prototype.hasOwnProperty.call(request.body, "customerUploads")
      ) {
        request.body.customerUploads = normalizeCustomerUploadSettings(
          request.body.customerUploads,
        );
        const customerUploadsError = getCustomerUploadSettingsError(
          request.body.customerUploads,
        );
        if (customerUploadsError) {
          failRequestWith(response, customerUploadsError);
          return response
            .status(customerUploadsError.statusCode)
            .send(customerUploadsError.toJSON());
        }
      }

      // A new tenant has no stored secret a marker could stand for.
      StoredSecretService.restore(null, request.body);
      assertWebhookApplications(request.body.applications);

      // `storeTenant` routes an unknown id here too: both creation paths
      // share the one contract of the creation service.
      const tenant = await TenantCreationService.create({
        body: request.body,
        creatorUserId: user.id,
        creatorIsInstanceOwner: request.principal?.isInstanceOwner === true,
        reaches: reachesOf(request),
      });
      logger.info({ tenantId: tenant.id }, "Tenant created");

      response.sendStatus(201);
    } catch (err) {
      // With the code and, for a hit limit, the `Retry-After` header.
      if (err instanceof BaseError) {
        return ApiResponse.fail(response, err);
      }

      failRequestWith(response, err);
      response.status(500).send("could not create tenant");
    }
  }

  static async updateTenant(request, response) {
    try {
      const tenant = await TenantManager.getTenant(
        request.body.id,
        scopeOf(request),
      );
      if (!tenant) {
        return TenantController._notFound(response, request.body.id);
      }

      const fields = [
        "name",
        "description",
        "contactName",
        "location",
        "mail",
        "phone",
        "website",
        "bookableDetailLink",
        "eventDetailLink",
        "genericMailTemplate",
        "mailSnippets",
        "mailSubjects",
        "mailShowSupportFooter",
        "mailBookingPeriodFormat",
        "useInstanceMail",
        "noreplyMail",
        "noreplyDisplayName",
        "noreplyHost",
        "noreplyPort",
        "noreplyUser",
        "noreplyPassword",
        "noreplyStarttls",
        "noreplyUseGraphApi",
        "noreplyGraphTenantId",
        "noreplyGraphClientId",
        "noreplyGraphClientSecret",
        "receiptTemplate",
        "receiptNumberPrefix",
        "receiptEnableBCC",
        "invoiceTemplate",
        "invoiceNumberPrefix",
        "paymentPurposeSuffix",
        "applications",
        "maxBookingAdvanceInMonths",
        "defaultEventCreationMode",
        "enablePublicStatusView",
        "notifyOnNewBooking",
        "notifySupervisorsOnBooking",
        "notifyOwnersOnInvitationAccepted",
        "customerUploads",
        "catalogParticipation",
        "bookableCustomFields",
        "cancellationTemplate",
        "cancellationNumberPrefix",
        "withdrawalTemplate",
        "withdrawalNumberPrefix",
        "cancellationRefundTiers",
        "cancellationRefundPercentageWithoutTimeSpan",
        "pdfBookingLayout",
        "pdfBookingTableMeta",
        "legalDocuments",
      ];

      if (Object.prototype.hasOwnProperty.call(request.body, "mailSnippets")) {
        try {
          validateMailSnippets(request.body.mailSnippets);
        } catch (error) {
          failRequestWith(response, error);
          return response.status(400).send(error.message);
        }
      }

      if (Object.prototype.hasOwnProperty.call(request.body, "mailSubjects")) {
        try {
          validateMailSubjects(request.body.mailSubjects);
        } catch (error) {
          failRequestWith(response, error);
          return response.status(400).send(error.message);
        }
      }

      const templateError = validatePdfTemplates(request.body, tenant);
      if (templateError) {
        return response.status(400).send(templateError);
      }

      const layoutError = validatePdfBookingLayout(request.body);
      if (layoutError) {
        return response.status(400).send(layoutError);
      }

      const tableMetaError = validatePdfBookingTableMetaField(request.body);
      if (tableMetaError) {
        return response.status(400).send(tableMetaError);
      }

      const mailBookingPeriodFormatError = validateMailBookingPeriodFormat(
        request.body,
      );
      if (mailBookingPeriodFormatError) {
        return response.status(400).send(mailBookingPeriodFormatError);
      }

      const cancellationRefundTiersError = validateCancellationRefundTiersField(
        request.body,
      );
      if (cancellationRefundTiersError) {
        return response.status(400).send(cancellationRefundTiersError);
      }

      const refundPercentageWithoutTimeSpanError =
        validateRefundPercentageWithoutTimeSpanField(request.body);
      if (refundPercentageWithoutTimeSpanError) {
        return response.status(400).send(refundPercentageWithoutTimeSpanError);
      }

      const legalDocumentsError = validateLegalDocumentsField(request.body);
      if (legalDocumentsError) {
        return response.status(400).send(legalDocumentsError);
      }

      const descriptionError = validateDescriptionField(request.body);
      if (descriptionError) {
        return response.status(400).send(descriptionError);
      }

      const tenantVatIdError = validateTenantVatIdField(request.body);
      if (tenantVatIdError) {
        return response.status(400).send(tenantVatIdError);
      }

      if (
        Object.prototype.hasOwnProperty.call(request.body, "customerUploads")
      ) {
        // What the request leaves out keeps its stored value.
        request.body.customerUploads = normalizeCustomerUploadSettings({
          ...tenant.customerUploads,
          ...request.body.customerUploads,
        });
        const customerUploadsError = getCustomerUploadSettingsError(
          request.body.customerUploads,
        );
        if (customerUploadsError) {
          failRequestWith(response, customerUploadsError);
          return response
            .status(customerUploadsError.statusCode)
            .send(customerUploadsError.toJSON());
        }
      }

      // Checked is what the request brings, not what is already stored: a
      // medium that turned `intern` after it was picked must not block the
      // next change to an unrelated field. The scope, on the other hand, is
      // the tenant that was just resolved and checked, never one the payload
      // names.
      await MediaReferenceGuard.assertTenantStorable(
        request.body,
        tenant.id,
        reachesOf(request),
      );

      fields.forEach((field) => {
        if (Object.prototype.hasOwnProperty.call(request.body, field)) {
          tenant[field] = request.body[field];
        }
      });

      const previousTenant = await TenantManager.getTenant(
        request.body.id,
        scopeOf(request),
      );
      // Backend-owned access-app state (e.g. Salto IQ activations) is
      // neither written by a tenant update nor sent back in the answer.
      AccessAppLifecycleService.preserveBackendState(previousTenant, tenant);
      // A secret the answer masked comes back as the marker, or is left out:
      // it stays, for its own server and account only.
      StoredSecretService.markOmitted(tenant, request.body);
      StoredSecretService.restore(previousTenant, tenant);
      // Checked is what the request brings, with the secrets it stands for.
      if (Object.prototype.hasOwnProperty.call(request.body, "applications")) {
        assertWebhookApplications(tenant.applications);
      }

      const updatedTenant = await TenantManager.storeTenant(tenant);
      logger.info({ tenantId: tenant.id }, "Tenant updated");
      response
        .status(200)
        .send(
          StoredSecretService.mask(
            AccessAppLifecycleService.redactBackendState(
              updatedTenant.exportWithMedia(),
            ),
          ),
        );
    } catch (err) {
      // A refused media reference has to reach the admin UI with its code — the
      // blanket 500 below would hide why the save was rejected.
      if (err instanceof BaseError) {
        failRequestWith(response, err);
        return response.status(err.statusCode).send(err.toJSON());
      }

      failRequestWith(response, err);
      response.status(500).send("could not update tenant");
    }
  }

  static async removeTenant(request, response) {
    try {
      const id = request.params.tenant;

      const tenant = await TenantManager.getTenant(id, scopeOf(request));
      if (!tenant) {
        return TenantController._notFound(response, id);
      }

      await TenantManager.removeTenant(id);
      logger.info({ tenantId: id }, "Tenant removed");
      response.sendStatus(200);
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("could not remove tenant");
    }
  }

  /**
   * Renders a preview PDF for a template with generated sample data
   * (including enough line items to span multiple pages). The template can be
   * passed in the request body to preview unsaved changes; otherwise the
   * template stored on the tenant (or the default template) is used.
   */
  static async previewPdfTemplate(request, response) {
    try {
      const tenantId = request.params.tenant;
      const { templateType, template, pdfBookingLayout, pdfBookingTableMeta } =
        request.body;

      const layoutError = validatePdfBookingLayout(request.body);
      if (layoutError) {
        return response.status(400).send(layoutError);
      }

      const tableMetaError = validatePdfBookingTableMetaField(request.body);
      if (tableMetaError) {
        return response.status(400).send(tableMetaError);
      }

      if (
        !["receipt", "invoice", "cancellation", "withdrawal"].includes(
          templateType,
        )
      ) {
        return response
          .status(400)
          .send(
            "templateType must be one of: receipt, invoice, cancellation, withdrawal",
          );
      }

      if (template) {
        const errors = PdfService.validateTemplate(template);
        if (errors.length) {
          return response
            .status(400)
            .send(`Invalid PDF template: ${errors.join("; ")}`);
        }
      }

      const pdfData = await PdfService.generatePreview(
        tenantId,
        templateType,
        template || null,
        pdfBookingLayout || null,
        pdfBookingTableMeta || null,
      );

      response.setHeader("Content-Type", "application/pdf");
      response.setHeader(
        "Content-Disposition",
        `inline; filename="${pdfData.name}"`,
      );
      response.status(200).send(pdfData.buffer);
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not generate PDF preview");
    }
  }

  static async getActivePaymentApps(request, response) {
    try {
      const {
        params: { tenant: tenantId },
        user,
      } = request;

      // The payment apps of a tenant the public sees (`tenant.paymentApps`,
      // ADR 0003): none of a tenant without a public projection.
      if (!(await TenantManager.getTenant(tenantId, scopeOf(request)))) {
        return response.status(404).send("tenant not found");
      }

      const paymentApps = await TenantManager.getTenantAppByType(
        tenantId,
        "payment",
      );
      const activeApps = paymentApps.filter((app) => app.active);

      const filteredPaymentApps = [];
      for (const app of activeApps) {
        if (app.id === "invoice") {
          const isPermitted = await PaymentUtils.checkInvoicePermission(
            tenantId,
            user?.id,
          );
          if (!isPermitted) continue;
        }
        filteredPaymentApps.push({ id: app.id, title: app.title });
      }

      response.status(200).send(filteredPaymentApps);
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("could not get payment apps");
    }
  }
  static async countCheck(request, response) {
    try {
      const isCreateAllowed = await TenantManager.checkTenantCount();
      response.status(200).send(isCreateAllowed);
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("Could not check if creation is possible");
    }
  }

  static async getUsers(request, response) {
    try {
      const tenantId = request.params.tenant;

      const memberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        memberships.map((m) => m.userId),
      );

      response.status(200).send({
        users: memberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not get users");
    }
  }

  static async addUser(request, response) {
    try {
      const tenantId = request.params.tenant;
      const body = request.body;

      const roles = body.roles;
      const challenges = body.challenges || [];
      const userId = normalizeUserId(body.userId);
      const type = body.type || "manually";

      if (!userId) {
        return response.status(400).send("User ID is required");
      }

      const membership =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userAlreadyInTenant = membership.find((m) =>
        userIdsMatch(m.userId, userId),
      );
      if (userAlreadyInTenant) {
        return response.status(400).send("User already in tenant");
      }

      if (type === "manually") {
        const existingUser = await UserManager.getUser(userId);

        if (!existingUser) {
          return response.status(404).send("User does not exist");
        }

        const newMembership = new Membership({
          tenantId,
          userId,
          status: "active",
          source: "manually",
          roles: roles || [],
          invitations: [],
        });

        await MembershipManager.addMembership(tenantId, newMembership);
      } else {
        const invitation = await InvitationService.createInvitation({
          tenantId,
          intendedUserId: userId,
          roles,
          challenges: challenges,
          type: "single",
          expiresAt: null,
          maxUses: 1,
        });

        const newMembership = new Membership({
          tenantId,
          userId,
          status: "pending",
          source: type,
          invitations: [{ token: invitation.token, status: "pending" }],
        });

        await MembershipManager.addMembership(tenantId, newMembership);

        await InvitationService.sendInvitationMail(
          tenantId,
          invitation.token,
          userId,
        );
      }
      logMembership(
        request,
        userId,
        type === "manually" ? "Member added" : "Member invited",
      );

      const memberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        memberships.map((m) => m.userId),
      );

      response.status(201).send({
        users: memberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response
        .status(error.code || 500)
        .send(error.message || "Could not add user to tenant");
    }
  }

  static async removeUser(request, response, next) {
    try {
      const tenantId = request.params.tenant;
      const { userId } = request.body;

      const targetMembership =
        await MembershipManager.getMembershipByTenantAndUserID(
          tenantId,
          userId,
        );

      // Only an owner removes an owner: the route's `tenantUser.manage` is
      // the user manager's, the target's ownership is the marker's second
      // decision (`tenantUser.owner`, as at `remove-owner`).
      if (targetMembership?.owner && request.reaches?.owner !== "any") {
        return next(new ForbiddenError());
      }

      await MembershipService.endMembership(tenantId, userId);
      logMembership(request, userId, "Membership ended");

      const updatedMemberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        updatedMemberships.map((m) => m.userId),
      );

      response.status(200).send({
        users: updatedMemberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not remove user from tenant");
    }
  }

  static async removeUserRole(request, response) {
    try {
      const tenantId = request.params.tenant;
      const { userId, roleId } = request.body;

      await MembershipManager.removeRoleFromMembership(
        tenantId,
        userId,
        roleId,
      );

      const updatedMemberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        updatedMemberships.map((m) => m.userId),
      );

      logMembership(request, userId, "Role removed");

      response.status(200).send({
        users: updatedMemberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not remove user role from tenant");
    }
  }

  static async editUserRole(request, response) {
    try {
      const tenantId = request.params.tenant;
      const { userId, roles } = request.body;

      const tenantRoles = await RoleManager.getTenantRoles(tenantId);
      const mappedRoles = tenantRoles.map((role) => role.id);

      const verifiedRoles = roles.filter((role) => mappedRoles.includes(role));

      await MembershipManager.setRolesForMembership(
        tenantId,
        userId,
        verifiedRoles,
      );

      const updatedMemberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        updatedMemberships.map((m) => m.userId),
      );

      logMembership(request, userId, "Roles set");

      response.status(200).send({
        users: updatedMemberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not remove user from tenant");
    }
  }

  static async addOwner(request, response) {
    try {
      const tenantId = request.params.tenant;
      const userId = normalizeUserId(request.body.userId);

      if (!userId) {
        return response.status(400).send("User ID is required");
      }

      const existingMembership =
        await MembershipManager.getMembershipByTenantAndUserID(
          tenantId,
          userId,
        );

      if (!existingMembership) {
        const newMembership = new Membership({
          tenantId,
          userId,
          roles: [],
          status: "active",
          source: "manually",
          owner: true,
        });

        await MembershipManager.addMembership(tenantId, newMembership);
      } else if (!existingMembership.owner) {
        await MembershipManager.updateMembership(tenantId, userId, {
          owner: true,
        });
      }
      logMembership(request, userId, "Owner added");

      const updatedMemberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        updatedMemberships.map((m) => m.userId),
      );

      response.status(200).send({
        users: updatedMemberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not add owner to tenant");
    }
  }

  static async removeOwner(request, response) {
    try {
      const tenantId = request.params.tenant;
      const { userId } = request.body;

      const existingMembership =
        await MembershipManager.getMembershipByTenantAndUserID(
          tenantId,
          userId,
        );

      if (!existingMembership || !existingMembership.owner) {
        return response.status(400).send("User is not an owner of the tenant");
      }

      const allMemberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const ownerMemberships = allMemberships.filter((m) => m.owner);

      if (ownerMemberships.length <= 1) {
        return response
          .status(400)
          .send("Cannot remove the last owner of the tenant");
      }

      await MembershipManager.updateMembership(tenantId, userId, {
        owner: false,
      });
      logMembership(request, userId, "Owner removed");

      const updatedMemberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        updatedMemberships.map((m) => m.userId),
      );

      response.status(200).send({
        users: updatedMemberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not remove owner from tenant");
    }
  }

  static async updateUserStatus(request, response, next) {
    try {
      const tenantId = request.params.tenant;
      const { userId, status } = request.body;

      // The update of the manager writes without the schema's validation;
      // a status the membership does not know (`suspended` is gone)
      // is refused here.
      if (!membershipSchemaDefinition.status.enum.includes(status)) {
        return next(
          new BadRequestError("membership_status_invalid", { status }),
        );
      }

      await MembershipManager.updateMembership(tenantId, userId, {
        status,
      });

      const updatedMemberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        updatedMemberships.map((m) => m.userId),
      );

      logMembership(request, userId, "Membership status set");

      response.status(200).send({
        users: updatedMemberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not update user status in tenant");
    }
  }

  static async updateUserBookingNotificationRecipients(request, response) {
    try {
      const tenantId = request.params.tenant;
      const { userId, bookingNotificationRecipients } = request.body;

      if (!userId) {
        return response.status(400).send("User ID is required");
      }

      const membership = await MembershipManager.getMembershipByTenantAndUserID(
        tenantId,
        userId,
      );

      if (!membership) {
        return response.status(404).send("Membership not found");
      }

      let recipients;
      try {
        recipients =
          await MembershipService.prepareBookingNotificationRecipients(
            tenantId,
            bookingNotificationRecipients,
          );
      } catch (error) {
        failRequestWith(response, error);
        return response.status(400).send(error.message);
      }

      await MembershipManager.updateMembership(tenantId, userId, {
        bookingNotificationRecipients: recipients,
      });

      const updatedMemberships =
        await MembershipManager.getMembershipsByTenantID(tenantId);

      const userDetails = await UserManager.getUsersById(
        updatedMemberships.map((m) => m.userId),
      );

      response.status(200).send({
        users: updatedMemberships,
        userDetails: userDetails,
      });
    } catch (error) {
      failRequestWith(response, error);
      response
        .status(500)
        .send("Could not update booking notification recipients");
    }
  }

  // The challenges: the right is the router's (`tenant.challenge`).
  static async getChallenges(request, response) {
    try {
      const tenantId = request.params.tenant;

      const challenges =
        await ChallengeManager.getChallengesByTenantID(tenantId);
      response.status(200).send(challenges);
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not get challenges for tenant");
    }
  }

  static async createChallenge(request, response) {
    try {
      const tenantId = request.params.tenant;
      const body = request.body;

      body.id = uuidv4();

      const challenge = await ChallengeManager.createChallenge(tenantId, body);
      response.status(201).send(challenge);
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not create challenge for tenant");
    }
  }

  static async updateChallenge(request, response) {
    try {
      const tenantId = request.params.tenant;
      const body = request.body;

      const challenge = await ChallengeManager.updateChallenge(
        tenantId,
        body.id,
        body,
      );
      response.status(200).send(challenge);
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not update challenge for tenant");
    }
  }

  static async deleteChallenge(request, response) {
    try {
      const tenantId = request.params.tenant;
      const challengeID = request.params.id;

      await ChallengeManager.deleteChallenge(tenantId, challengeID);
      response.sendStatus(200);
    } catch (error) {
      failRequestWith(response, error);
      response.status(500).send("Could not delete challenge for tenant");
    }
  }
}

module.exports = { TenantController };

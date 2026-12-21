const {
  BookableManager,
} = require("../../../commons/data-managers/bookable-manager");
const EventManager = require("../../../commons/data-managers/event-manager");
const TenantManager = require("../../../commons/data-managers/tenant-manager");
const { Bookable } = require("../../../commons/entities/bookable/bookable");
const { v4: uuidv4 } = require("uuid");
const AccessPointManager = require("../../../commons/data-managers/access-point-manager");
const MembershipManager = require("../../../commons/data-managers/membership-manager");
const { userIdsMatch } = require("../../../commons/utilities/user-id-utils");
const { ValidationError } = require("../../../errors/ValidationError");
const { BaseError, BadRequestError } = require("../../../errors/BaseError");
const { answerMetaValues } = require("./meta-values-answer");
const {
  scopeOf,
  reachesOf,
  anyReachIn,
} = require("../../../commons/services/authorization");
const {
  assertUploadFieldsStorable,
} = require("../../../commons/services/customer-upload/upload-field-guard");
const {
  CustomerUploadService,
} = require("../../../commons/services/customer-upload/customer-upload-service");
const {
  getRelatedOpeningHours,
} = require("../../../commons/utilities/opening-hours-manager");
const BookableService = require("../../../commons/services/bookable-service");
const MediaReferenceGuard = require("../../../commons/services/media/media-reference-guard");
const LocationGuard = require("../../../commons/services/location/location-guard");
const { originalLocation } = require("./original-location");
const {
  withLockerDetails,
} = require("../../../commons/services/access/bookable-locker-details");
const ReviewService = require("../../../commons/services/supervision/review-service");
const {
  wantsPublication,
  settledCatalogSwitch,
  listingChannelOf,
} = require("../../../commons/services/supervision/offer-gate");
const {
  OFFER_TYPES,
} = require("../../../commons/services/supervision/supervision-constants");
const {
  emptyReview,
} = require("../../../commons/services/supervision/review-transitions");
const ApiResponse = require("../../../commons/utilities/api-response");
const { toList } = require("../../../commons/utilities/parser");
const createComponentLogger = require("../../../middleware/logger");
const { failRequestWith } = require("../../../middleware/logger");

const logger = createComponentLogger("bookable-controller");

/** How many bookables `POST /bookables/occupancy` takes in one request. */
const MAX_PERIOD_OCCUPANCY_IDS = 100;

/**
 * Web Controller for Bookables.
 */
class BookableController {
  /**
   * `GET /bookables/public`: the bookables within the reach of the request
   * - the public's list, which the manager projects (ADR 0003), or for
   * the staff the tenant's whole (`bookable.readPublic`, `any`). A tenant
   * without a public projection has none: the public's 404. While
   * customer uploads are off, no bookable names its upload fields.
   */
  static async getPublicBookables(request, response, next) {
    try {
      const tenant = request.params.tenant;
      const bookables = await BookableManager.getBookables(
        tenant,
        scopeOf(request),
      );
      const uploads = CustomerUploadService.publicUploadFields(tenant);

      if (request.query.populate === "true") {
        for (const bookable of bookables) {
          bookable._populated = await BookableController._publicPopulation(
            bookable,
            scopeOf(request),
            uploads,
          );
        }
      }

      response
        .status(200)
        .send(
          await withLockerDetails(
            tenant,
            await Promise.all(
              bookables.map((bookable) =>
                uploads.withoutDefinitionsWhileOff(
                  bookable.withResolvedMediaUrls(),
                ),
              ),
            ),
          ),
        );
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send(`Could not get bookables`);
    }
  }
  /**
   * This method is used to get all bookable objects for a specific tenant.
   * It first fetches all bookables from the database.
   * The reach of the request is the query's condition (glossary "Reichweite").
   * If the 'populate' query parameter is set to 'true', it populates each bookable with related data.
   * Finally, it sends the bookables back with a 200 status code.
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @throws {Error} If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   */
  static async getBookables(request, response) {
    try {
      const tenant = request.params.tenant;

      const allowedBookables = await BookableManager.getBookables(
        tenant,
        scopeOf(request),
        { populate: request.query.populate === "true" },
      );

      response
        .status(200)
        .send(await withLockerDetails(tenant, allowedBookables));
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send(`Could not get bookables`);
    }
  }

  /**
   * `GET /bookables/public/:id`: the bookable within the reach of the
   * request - what the public reaches by a direct link (ADR 0003), the
   * staff's whole - or a 404 that names no reason (spec §5.2). It carries
   * the tenant's refund scale as `cancellationRefundTiers`, as the JSON
   * interface does, so the checkout can show the cancellation terms.
   */
  static async getPublicBookable(request, response, next) {
    const tenant = request.params.tenant;
    try {
      const id = request.params.id;

      if (!id) {
        logger.warn(`${tenant} -- Could not get bookable. No id provided.`);
        return response.status(400).send(`${tenant} -- No id provided`);
      }

      const bookable = await BookableManager.getBookable(
        id,
        tenant,
        scopeOf(request),
      );
      if (!bookable) {
        return response.status(404).send(`Bookable with id ${id} not found`);
      }
      const uploads = CustomerUploadService.publicUploadFields(
        bookable.tenantId,
      );

      if (request.query.populate === "true") {
        // The related bookables are a list: in the channel the query
        // names, the websites if none (`?channel=catalog`).
        bookable._populated = await BookableController._publicPopulation(
          bookable,
          {
            ...scopeOf(request),
            channel: listingChannelOf(request.query.channel),
          },
          uploads,
        );
      }

      const [withDetails] = await withLockerDetails(tenant, [
        bookable.withResolvedMediaUrls(),
      ]);
      const owner = await TenantManager.getTenant(tenant, scopeOf(request));
      response.status(200).send({
        ...(await uploads.withoutDefinitionsWhileOff(withDetails)),
        // What the checkout asks for, and what the status page names
        // before the release.
        checkoutUploadFields: await uploads.checkoutFieldsOf(bookable),
        releaseUploadFields: await uploads.releaseFieldsOf(bookable),
        cancellationRefundTiers: owner?.cancellationRefundTiers || [],
      });
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send(`Could not get bookable`);
    }
  }

  /**
   * `GET /api/bookables/public/:id/tenants?tenantIds=a,b`: in which of the
   * named tenants `getPublicBookable` delivers the bookable to this caller,
   * asked once instead of per tenant (ECCdigital/tickets#1703). It names no
   * tenant for a bookable out of reach, as for an unknown id.
   */
  static async getTenantsOfPublicBookable(request, response, next) {
    try {
      const tenantIds = toList(request.query.tenantIds);
      if (tenantIds.length === 0) {
        throw new BadRequestError("tenant_ids_required");
      }

      ApiResponse.ok(response, {
        tenantIds: await BookableService.getReachingTenantIds({
          bookableId: request.params.id,
          tenantIds,
          readsWholeIn: anyReachIn(request.user?.id, "bookable", "readPublic"),
        }),
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * What a public bookable carries as `_populated`: its event and the
   * related bookables within the same reach - under `public` what the
   * projection lists of the related bookables and reaches of the event
   * (ADR 0003, spec §5.2: no leak over embedded objects) - in the public
   * DTOs, without a review, and without upload fields while customer
   * uploads are off.
   *
   * @param {Bookable} bookable
   * @param {{reach: string, userId?: string|null, channel?: string}} scope
   *   The reach of the request; the related bookables list in its channel
   * @param {ReturnType<typeof CustomerUploadService.publicUploadFields>} uploads
   *   The upload fields of the tenant in a public answer
   * @returns {Promise<{event: Object|null, relatedBookables: Object[]}>}
   */
  static async _publicPopulation(bookable, scope, uploads) {
    const related = await BookableManager.getRelatedBookables(
      bookable.id,
      bookable.tenantId,
      scope,
    );
    const event = bookable.eventId
      ? await EventManager.getEvent(bookable.eventId, bookable.tenantId, scope)
      : null;
    return {
      event: event ? BookableController._publicEvent(event) : null,
      relatedBookables: await Promise.all(
        related.map((relatedBookable) =>
          uploads.withoutDefinitionsWhileOff(
            relatedBookable.withResolvedMediaUrls(),
          ),
        ),
      ),
    };
  }

  /**
   * The event embedded in a public bookable: without its review and
   * without the mail address of the member who created it
   * (ECCdigital/tickets#260).
   *
   * @param {import("../../../commons/entities/event/event").Event} event
   * @returns {Object}
   */
  static _publicEvent(event) {
    // eslint-disable-next-line no-unused-vars
    const { ownerUserId, ...fields } = event.withoutReview();
    return fields;
  }

  /**
   * This method is used to get a specific bookable object.
   * It first checks if the bookable id is provided in the request.
   * If not, it sends a 400 status code with an error message.
   * If the id is provided, it tries to fetch the bookable within the reach of the request.
   * If the bookable is not found there, it sends a 404 status code with an error message.
   * If the bookable is found, it populates the bookable with related data if requested,
   * and sends the bookable back with a 200 status code.
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @throws {Error} If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   */
  static async getBookable(request, response) {
    const tenant = request.params.tenant;
    try {
      const id = request.params.id;

      if (!id) {
        logger.warn(`${tenant} -- Could not get bookable. No id provided.`);
        return response.status(400).send(`${tenant} -- No id provided`);
      }

      const bookable = await BookableManager.getBookable(
        id,
        tenant,
        scopeOf(request),
        { populate: request.query.populate === "true" },
      );
      if (!bookable) {
        return response.status(404).send(`Bookable with id ${id} not found`);
      }

      const [withDetails] = await withLockerDetails(tenant, [bookable]);
      response.status(200).send(withDetails);
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send(`Could not get bookable`);
    }
  }

  /**
   * This method is used to create a new bookable object.
   * It first creates a new bookable object from the request body and assigns a unique id and the user id to it.
   * Then it checks if the maximum number of public bookables has been reached, if the bookable is public.
   * If the maximum number has been reached, it throws an error.
   * If the maximum number has not been reached, it stores the bookable in the database and sends a 201 status code.
   * If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   *
   * The route carries the create marker (`POST /:tenant/bookables`); the
   * picker right of the media references is its second question, the right
   * to name the owner (`_ownerOnCreate`) its third.
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @throws {Error} If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   */
  static async createBookable(request, response, next) {
    try {
      const tenant = request.params.tenant;

      const bookable = new Bookable(request.body);
      bookable.id = uuidv4();
      // The rights were asked of the tenant of the route, not of the body.
      bookable.tenantId = tenant;
      bookable.ownerUserId = await BookableController._ownerOnCreate(request);
      // The review is the review service's alone (supervision spec §3).
      bookable.review = emptyReview();
      bookable.isListedInCatalog = settledCatalogSwitch(request.body);

      if (
        (await BookableManager.checkPublicBookableCount(bookable.tenantId)) ===
          false &&
        wantsPublication(bookable)
      ) {
        throw new Error(`Maximum number of public bookables reached.`);
      }

      // A copy is compared with its original's location (`duplicateOf`).
      // `getBookable` reads `this`, so it is not handed over bare.
      bookable.location = LocationGuard.storable(
        bookable.location,
        await originalLocation(request, (id, tenantId, scope) =>
          BookableManager.getBookable(id, tenantId, scope),
        ),
      );
      await BookableController._validateAccessPointIds(bookable, tenant);
      BookableController._dropAccessPointAmounts(bookable);
      BookableController._validateAccessBuffers(bookable);
      await assertUploadFieldsStorable(bookable, tenant);
      await MediaReferenceGuard.assertBookableStorable(
        bookable,
        reachesOf(request),
      );
      await BookableManager.storeBookable(bookable);
      await BookableController._submitPublicationWish(request, bookable);
      logger.info(`${tenant} -- Bookable ${bookable.id} created`);
      response.status(201).send(bookable);
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      if (err.statusCode) {
        return response.status(err.statusCode).send(err.message);
      }
      response.status(500).send("Could not create bookable");
    }
  }

  /**
   * The owner of a bookable that is being created: the caller, unless the
   * body names another account and both hold:
   *
   *   - the caller could hand the bookable on with a second request anyway:
   *     `bookable.update` with the reach `any`, the route's second decision
   *     (`also: ["update"]`);
   *   - the named account is an active member of the tenant of the route.
   *
   * A copy (`?duplicateOf=<id>`) belongs to whoever makes it: the Admin UI
   * posts it with all fields of the original, its owner included.
   *
   * A named owner that is not taken over is no error: the request is
   * answered as before, with the caller as owner, and the answer shows it.
   * The owner is stored as the membership spells the account, since `own`
   * compares the owner key exactly.
   *
   * @param {Object} request
   * @returns {Promise<string>} The `ownerUserId` to store
   */
  static async _ownerOnCreate(request) {
    const tenant = request.params.tenant;
    const callerId = request.user.id;
    const namedOwner = request.body.ownerUserId;

    if (
      request.query?.duplicateOf !== undefined ||
      typeof namedOwner !== "string" ||
      namedOwner.trim() === "" ||
      userIdsMatch(namedOwner, callerId)
    ) {
      return callerId;
    }
    if (request.reaches?.update !== "any") {
      logger.warn(
        `${tenant} -- Owner named for a new bookable not taken over: the caller may not update any bookable.`,
      );
      return callerId;
    }
    const membership = await MembershipManager.getMembershipByTenantAndUserID(
      tenant,
      namedOwner,
    );
    if (membership?.status !== "active") {
      logger.warn(
        `${tenant} -- Owner named for a new bookable not taken over: no active member of the tenant.`,
      );
      return callerId;
    }
    return membership.userId;
  }

  /**
   * This method is used to update an existing bookable object.
   * It first fetches the existing bookable within the reach of the request; none there is a 404.
   * If the existing bookable is private and the updated bookable is public, it checks if the maximum number of public bookables has been reached.
   * If the maximum number has been reached, it throws an error.
   * If the maximum number has not been reached, it updates the bookable in the database and sends a 201 status code.
   * If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @throws {Error} If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   */
  static async updateBookable(request, response, next) {
    try {
      const tenant = request.params.tenant;

      const bookable = new Bookable(request.body);
      // An edit never moves the bookable out of the tenant of the route.
      bookable.tenantId = tenant;

      const existingBookable = await BookableManager.getBookable(
        bookable.id,
        tenant,
        scopeOf(request),
      );
      if (!existingBookable) {
        return response
          .status(404)
          .send(`Bookable with id ${bookable.id} not found`);
      }

      // The review is the review service's alone (supervision spec §3):
      // an edit keeps the stored one, whatever the body carries.
      bookable.review = existingBookable.review ?? emptyReview();

      // A client that names no owner (field left out, null, empty or blank)
      // keeps the stored one, so the owner does not lose the bookable.
      const namedOwner = request.body.ownerUserId;
      if (typeof namedOwner !== "string" || namedOwner.trim() === "") {
        bookable.ownerUserId = existingBookable.ownerUserId;
      }

      bookable.isListedInCatalog = settledCatalogSwitch(
        request.body,
        existingBookable,
      );

      if (!wantsPublication(existingBookable) && wantsPublication(bookable)) {
        if (
          (await BookableManager.checkPublicBookableCount(
            bookable.tenantId,
          )) === false
        ) {
          throw new Error(`Maximum number of public bookables reached.`);
        }
      }

      bookable.location = LocationGuard.storable(
        bookable.location,
        existingBookable.location,
      );
      await BookableController._validateAccessPointIds(bookable, tenant);
      BookableController._dropAccessPointAmounts(bookable);
      BookableController._validateAccessBuffers(bookable);
      await assertUploadFieldsStorable(bookable, tenant);
      await MediaReferenceGuard.assertBookableStorable(
        bookable,
        reachesOf(request),
      );
      await BookableManager.storeBookable(bookable);
      await BookableController._submitPublicationWish(request, bookable);
      logger.info(`${tenant} -- Bookable ${bookable.id} updated`);
      response.status(201).send(bookable);
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      if (err.statusCode) {
        return response.status(err.statusCode).send(err.message);
      }
      response.status(500).send("Could not update bookable");
    }
  }

  /**
   * Hands a stored bookable's publication wish to the review (tenant
   * supervision spec §4, §6.1) and carries the resulting review.
   *
   * @param {Object} request
   * @param {Bookable} bookable The stored bookable, its review updated in place
   */
  static async _submitPublicationWish(request, bookable) {
    const review = await ReviewService.submitOnPublicationWish({
      offerType: OFFER_TYPES.BOOKABLE,
      tenantId: request.params.tenant,
      offer: bookable,
      actorUserId: request.principal?.userId ?? request.user?.id ?? null,
    });
    if (review) {
      bookable.review = review;
    }
  }

  /**
   * Validates that every referenced access point exists for the tenant. A
   * bookable may only point at access points of its own tenant, and a dangling
   * reference would silently be a door that never opens.
   *
   * @param {Bookable} bookable The bookable to be stored
   * @param {string} tenant The tenant of the request
   * @throws {ValidationError} If the tenant has no access point for an id
   */
  static async _validateAccessPointIds(bookable, tenant) {
    const accessPointIds = bookable.accessPointDetails?.accessPointIds || [];

    if (accessPointIds.length === 0) {
      return;
    }

    const accessPoints = await AccessPointManager.getAccessPointsByIds(
      tenant,
      accessPointIds,
    );
    const knownIds = new Set(
      accessPoints.map((accessPoint) => String(accessPoint.id)),
    );

    const errors = accessPointIds
      .filter((accessPointId) => !knownIds.has(String(accessPointId)))
      .map((accessPointId) => ({
        field: "accessPointDetails.accessPointIds",
        code: "unknown_access_point",
        params: { accessPointId: accessPointId },
      }));

    if (errors.length > 0) {
      throw new ValidationError(errors);
    }
  }

  /**
   * Drops `accessPointDetails.accessPointAmounts`, the distribution of a
   * bookable's `amount` over its locker systems that is gone: a booking gets
   * one compartment per booked unit at each of them, there is no number per
   * system. A client that still sends the field is not refused, the field is
   * simply not stored - `accessPointDetails` is a plain object to the
   * schema, so nothing else would drop it.
   *
   * @param {Bookable} bookable The bookable to be stored, changed in place
   */
  static _dropAccessPointAmounts(bookable) {
    if (bookable.accessPointDetails) {
      delete bookable.accessPointDetails.accessPointAmounts;
    }
  }

  /**
   * Validates the access buffer configuration (lead/lag time around a booking
   * during which an access point can still be operated). The buffer is
   * configured once per bookable (`accessPointDetails.accessBuffer`) and applies
   * to all of its access points. Values must be non-negative integers (minutes)
   * and must not exceed the configurable maximum
   * (`ACCESS_MAX_BUFFER_MINUTES`, default 1440).
   */
  static _validateAccessBuffers(bookable) {
    const details = bookable.accessPointDetails;

    if (!details?.active) {
      return;
    }

    const maxMinutes = Number(process.env.ACCESS_MAX_BUFFER_MINUTES) || 1440;

    const validate = (buffer, context) => {
      if (buffer === undefined || buffer === null) {
        return;
      }

      for (const key of ["before", "after"]) {
        const rawValue = buffer[key];

        if (rawValue === undefined || rawValue === null || rawValue === "") {
          continue;
        }

        const value = Number(rawValue);

        if (!Number.isInteger(value) || value < 0 || value > maxMinutes) {
          const err = new Error(
            `Invalid access buffer '${key}' (${rawValue}) for ${context}. ` +
              `Expected an integer between 0 and ${maxMinutes} minutes.`,
          );
          err.statusCode = 400;
          throw err;
        }

        // Normalize to a number so downstream logic never deals with strings.
        buffer[key] = value;
      }
    };

    validate(details.accessBuffer, "bookable default");
  }

  /**
   * This method removes a bookable. It fetches the bookable within the reach of the request;
   * none there is a 404. Then it removes the bookable and sends a 200 status code.
   * If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @throws {Error} If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   */
  static async removeBookable(request, response) {
    try {
      const tenant = request.params.tenant;
      const id = request.params.id;

      if (id) {
        const bookable = await BookableManager.getBookable(
          id,
          tenant,
          scopeOf(request),
        );
        if (!bookable) {
          return response.status(404).send(`Bookable with id ${id} not found`);
        }

        await BookableManager.removeBookable(id, tenant);
        logger.info(`${tenant} -- Bookable ${id} removed`);
        response.sendStatus(200);
      } else {
        logger.warn(`${tenant} -- Could not remove bookable. No id provided.`);
        response.sendStatus(400);
      }
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("Could not remove bookable");
    }
  }

  /**
   * `GET /bookables/_meta/tags`: each tag of the bookables within the reach
   * once (`bookable.meta`): those of the public's list, or of the tenant's
   * whole for the staff.
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @param {Function} next - Hands an expected error to the error handler.
   */
  static async getTags(request, response, next) {
    return answerMetaValues(request, response, next, {
      name: "tags",
      offersOf: (tenant, scope) => BookableManager.getBookables(tenant, scope),
      valuesOf: (b) => b.tags,
    });
  }

  /**
   * `GET /bookables/_meta/flags`: each flag of the bookables within the
   * reach once, as `getTags` (ECCdigital/tickets#1114).
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @param {Function} next - Hands an expected error to the error handler.
   */
  static async getFlags(request, response, next) {
    return answerMetaValues(request, response, next, {
      name: "flags",
      offersOf: (tenant, scope) => BookableManager.getBookables(tenant, scope),
      valuesOf: (b) => b.flags || [],
    });
  }

  /**
   * This method is used to get the opening hours of a specific bookable object.
   * It first checks if the bookable id is provided in the request.
   * If not, it sends a 400 status code with an error message.
   * If the id is provided, it fetches the bookable from the database.
   * Then it fetches the related opening hours for the bookable.
   * Finally, it sends the opening hours back with a 200 status code.
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @throws {Error} If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   */
  static async getOpeningHours(request, response, next) {
    try {
      const tenant = request.params.tenant;
      const id = request.params.id;

      if (id) {
        // The bookable within the reach of the request; none there is a 404.
        const bookable = await BookableManager.getBookable(
          id,
          tenant,
          scopeOf(request),
        );
        if (!bookable) {
          return response.status(404).send(`Bookable with id ${id} not found`);
        }
        const openingHours = await getRelatedOpeningHours(bookable.id, tenant);

        response.status(200).send(openingHours);
      } else {
        logger.warn(
          `${tenant} -- Could not get opening hours. No id provided.`,
        );
        response.sendStatus(400);
      }
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send("Could not get opening hours");
    }
  }

  static async getBookableOccupancy(request, response, next) {
    try {
      const { tenant: tenantId, id: bookableId } = request.params;
      const {
        timeBegin,
        timeEnd,
        ignoreRelatedEntities: rawIgnoreRelatedEntities,
      } = request.query;
      const user = request.user;
      const ignoreRelatedEntities = rawIgnoreRelatedEntities === "true";

      if (!bookableId) {
        logger.warn(
          `${tenantId} -- Could not get bookable occupancy. No id provided.`,
        );
        return response.status(400).send(`${tenantId} -- No id provided`);
      }

      // The bookable within the reach of the request, read once and whole
      // for the checkout, as the batch occupancy reads its own; none there
      // is a 404.
      const [bookable] = await BookableManager.getWholeBookablesByIds(
        tenantId,
        [bookableId],
        scopeOf(request),
      );
      if (!bookable) {
        return response
          .status(404)
          .send(`Bookable with id ${bookableId} not found`);
      }

      const occupancy = await BookableService.getOccupancy({
        bookable,
        tenantId,
        timeBegin,
        timeEnd,
        userId: user?.id,
        ignoreRelatedEntities,
      });

      response.status(200).send(occupancy);
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send("Could not get bookable occupancy");
    }
  }

  /**
   * `POST /bookables/occupancy`: the occupancy of many bookables in one
   * period, each with the price of that period where it is available.
   * Ids outside the reach of the request are left out of the answer, as
   * `GET /bookables/:id/occupancy` answers them 404.
   *
   * The answer is the bare array, as the single occupancy and
   * `/calendar/occupancy` answer theirs (`ApiResponse.ok` would spread the
   * array into an object). Every error goes to the central error handler,
   * so a client sees one error shape.
   *
   * Past the limit per IP, counted in bookables (ECCdigital/tickets#1254),
   * it answers 429 with `Retry-After`.
   */
  static async getPeriodOccupancies(request, response, next) {
    try {
      const tenantId = request.params.tenant;
      const { bookableIds, timeBegin, timeEnd } = request.body ?? {};

      // Numbers only, as the OpenAPI says: `Number()` would read `null`,
      // `""`, `false` and `[]` as 0 and check from 1970 on.
      if (
        !Array.isArray(bookableIds) ||
        bookableIds.length === 0 ||
        bookableIds.length > MAX_PERIOD_OCCUPANCY_IDS ||
        !bookableIds.every((id) => typeof id === "string" && id) ||
        typeof timeBegin !== "number" ||
        typeof timeEnd !== "number" ||
        !Number.isFinite(timeBegin) ||
        !Number.isFinite(timeEnd) ||
        timeEnd <= timeBegin
      ) {
        throw new BadRequestError("invalid_period_occupancy_request", {
          maxBookableIds: MAX_PERIOD_OCCUPANCY_IDS,
        });
      }

      // Ids outside the reach of the request are left out (`scope`).
      const occupancies = await BookableService.getPeriodOccupancies({
        bookableIds,
        ip: request.ip,
        tenantId,
        scope: scopeOf(request),
        timeBegin,
        timeEnd,
        userId: request.user?.id,
      });

      response.status(200).json(occupancies);
    } catch (err) {
      next(err);
    }
  }

  static async getBookablePriceCategories(request, response, next) {
    try {
      const { tenant: tenantId, id: bookableId } = request.params;

      if (!bookableId) {
        logger.warn(
          `${tenantId} -- Could not get bookable price categories. No id provided.`,
        );
        return response.status(400).send(`${tenantId} -- No id provided`);
      }

      // The bookable within the reach of the request: what the public
      // reaches by a direct link (ADR 0003, no `isPublic` requirement),
      // the staff's whole (`bookable.prices`, `any`); none there is a 404
      // that names no reason (spec §5.2).
      const bookable = await BookableManager.getBookable(
        bookableId,
        tenantId,
        scopeOf(request),
      );
      if (!bookable) {
        return response
          .status(404)
          .send(`Bookable with id ${bookableId} not found`);
      }

      const priceCategories =
        await BookableService.getPriceCategoriesForBookable(
          bookableId,
          tenantId,
        );

      response.status(200).send(priceCategories);
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send("Could not get bookable price categories");
    }
  }

  static async getBookableTemplate(request, response) {
    try {
      const tenant = request.params.tenant;

      const defs = await BookableManager.getCustomFieldDefinitions(tenant);

      const template = new Bookable({ tenantId: tenant });

      template.enrichCustomFields(defs);

      response.status(200).send(template);
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("Could not get bookable template");
    }
  }

  /**
   * This method is used to check if the creation of a new bookable object is allowed.
   * It first gets the tenant from the request parameters.
   * Then it checks if the maximum number of public bookables for the tenant has been reached using the BookableManager.
   * If the maximum number has not been reached, it sends a 200 status code with the response 'true'.
   * If the maximum number has been reached, it sends a 200 status code with the response 'false'.
   * If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   *
   * @param {Object} request - The HTTP request object, containing the parameters and body.
   * @param {Object} response - The HTTP response object, used to send the response back to the client.
   * @throws {Error} If an error occurs during the process, it logs the error and sends a 500 status code with an error message.
   */
  static async countCheck(request, response) {
    try {
      const tenant = request.params.tenant;
      const isCreateAllowed =
        await BookableManager.checkPublicBookableCount(tenant);
      response.status(200).send(isCreateAllowed);
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("Could not check if creation is possible");
    }
  }
}

module.exports = BookableController;

const ApiResponse = require("../../../commons/utilities/api-response");
const { failRequestWith } = require("../../../middleware/logger");
const EventManager = require("../../../commons/data-managers/event-manager");
const { Event } = require("../../../commons/entities/event/event");
const createComponentLogger = require("../../../middleware/logger");
const EventService = require("../../../commons/services/event-service");
const BookingService = require("../../../commons/services/checkout/booking-service");
const MediaReferenceGuard = require("../../../commons/services/media/media-reference-guard");
const LocationGuard = require("../../../commons/services/location/location-guard");
const { originalLocation } = require("./original-location");
const { BaseError, NotFoundError } = require("../../../errors/BaseError");
const { answerMetaValues } = require("./meta-values-answer");
const {
  wantsPublication,
  settledCatalogSwitch,
} = require("../../../commons/services/supervision/offer-gate");
const {
  scopeOf,
  reachesOf,
} = require("../../../commons/services/authorization");

const logger = createComponentLogger("event-controller");

/**
 * Web Controller for Events.
 */
class EventController {
  /**
   * `GET /events`: the events within the reach of the request (`event.read`):
   * the tenant's whole under `any`, the own ones under `own` - a
   * management list, never own plus public (ADR 0001) - and for everyone
   * else the public's list, which the manager projects (ADR 0003): what
   * asks to be listed and passes the tenant's supervision, without its
   * review. A tenant without a public projection has none: the public's
   * 404.
   */
  static async getEvents(request, response, next) {
    try {
      const tenant = request.params.tenant;
      const events = await EventManager.getEvents(tenant, scopeOf(request));

      response.status(200).send(events);
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send("could not get events");
    }
  }

  /**
   * `GET /events/:id`: the event within the reach of the request - for
   * the public what it reaches by a direct link (ADR 0003, no `isPublic`
   * requirement) - or a 404 that names no reason (spec §5.2): an event
   * the public cannot reach and one that is not there are the same
   * absence.
   */
  static async getEvent(request, response, next) {
    try {
      const tenant = request.params.tenant;
      const id = request.params.id;
      if (id) {
        const event = await EventManager.getEvent(id, tenant, scopeOf(request));
        if (!event) {
          throw new NotFoundError("offer_not_found", { id });
        }
        response.status(200).send(event);
      } else {
        logger.warn(`Could not get event. Missing ID.`);
        response.sendStatus(400);
      }
    } catch (err) {
      if (err instanceof BaseError) {
        return next(err);
      }
      failRequestWith(response, err);
      response.status(500).send("could not get event");
    }
  }

  /**
   * The booked seats of an event within the reach of the request: the
   * event has to be within reach (404 otherwise), its seats are counted
   * whole (ADR 0002).
   */
  static async getBookedSeatsCount(request, response) {
    try {
      const tenant = request.params.tenant;
      const id = request.params.id;

      if (!id) {
        logger.warn(`Could not get booked seats count. Missing ID.`);
        return response.sendStatus(400);
      }

      const count = await BookingService.getBookedSeatsCount(
        tenant,
        id,
        scopeOf(request),
      );
      response.status(200).send({ bookedSeats: count });
    } catch (err) {
      if (err instanceof BaseError) {
        return ApiResponse.fail(response, err);
      }
      failRequestWith(response, err);
      response.status(500).send("could not get booked seats count");
    }
  }

  static async createEvent(request, response) {
    try {
      const {
        params: { tenant },
        user,
        body: event,
        query: { withTickets = "false" },
      } = request;

      const withTicketsBoolean = withTickets === "true";
      event.isListedInCatalog = settledCatalogSwitch(event);

      if (
        (await EventManager.checkPublicEventCount(tenant)) === false &&
        wantsPublication(event)
      ) {
        throw new Error(`Maximum number of  public  events reached.`);
      }

      // A new event has no stored location to compare with, a copy its
      // original's (`duplicateOf`).
      event.location = LocationGuard.storable(
        event.location,
        await originalLocation(request, (id, tenantId, scope) =>
          EventManager.getEvent(id, tenantId, scope),
        ),
      );
      await MediaReferenceGuard.assertEventStorable(
        event,
        tenant,
        reachesOf(request),
      );
      const created = await EventService.createEvent(
        tenant,
        event,
        user,
        withTicketsBoolean,
      );

      logger.info(`${tenant} -- created event ${created.id}`);
      response.status(201).send(created);
    } catch (err) {
      if (err instanceof BaseError) {
        return ApiResponse.fail(response, err);
      }
      failRequestWith(response, err);
      response.status(500).send("could not create event");
    }
  }

  static async updateEvent(request, response) {
    try {
      const tenant = request.params.tenant;
      const user = request.user;
      const event = new Event(request.body);

      // The event within the reach of the request; none there is a 404.
      const existingEvent = await EventManager.getEvent(
        event.id,
        tenant,
        scopeOf(request),
      );
      if (!existingEvent) {
        throw new NotFoundError("event_not_found", { eventId: event.id });
      }

      // A client that names no owner (field left out, null, empty or blank)
      // keeps the stored one, so the owner does not lose the event.
      const namedOwner = request.body.ownerUserId;
      if (typeof namedOwner !== "string" || namedOwner.trim() === "") {
        event.ownerUserId = existingEvent.ownerUserId;
      }

      event.isListedInCatalog = settledCatalogSwitch(
        request.body,
        existingEvent,
      );

      if (!wantsPublication(existingEvent) && wantsPublication(event)) {
        if ((await EventManager.checkPublicEventCount(tenant)) === false) {
          throw new Error(`Maximum number of public events reached.`);
        }
      }

      event.location = LocationGuard.storable(
        event.location,
        existingEvent.location,
      );
      await MediaReferenceGuard.assertEventStorable(
        event,
        tenant,
        reachesOf(request),
      );
      await EventService.updateEvent(
        tenant,
        event,
        existingEvent,
        request.principal?.userId ?? user?.id ?? null,
      );
      logger.info(`${tenant} -- updated event ${event.id}`);
      response.sendStatus(201);
    } catch (err) {
      if (err instanceof BaseError) {
        return ApiResponse.fail(response, err);
      }
      failRequestWith(response, err);
      response.status(500).send("could not update event");
    }
  }

  static async removeEvent(request, response) {
    try {
      const tenant = request.params.tenant;

      const id = request.params.id;
      if (id) {
        const event = await EventManager.getEvent(id, tenant, scopeOf(request));
        if (!event) {
          return response.sendStatus(404);
        }

        await EventManager.removeEvent(id, tenant);
        logger.info(`${tenant} -- removed event ${id}`);
        response.sendStatus(200);
      } else {
        response.sendStatus(400);
      }
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("could not remove event");
    }
  }

  /**
   * `GET /events/_meta/tags`: each tag of the events within the reach once
   * (`event.meta`): those of the public's list, or of the tenant's whole for
   * the staff.
   */
  static async getTags(request, response, next) {
    return answerMetaValues(request, response, next, {
      name: "tags",
      offersOf: (tenant, scope) => EventManager.getEvents(tenant, scope),
      valuesOf: (e) => e.information?.tags || [],
    });
  }

  /**
   * `GET /events/_meta/flags`: each flag of the events within the reach once,
   * as `getTags` (ECCdigital/tickets#1114).
   */
  static async getFlags(request, response, next) {
    return answerMetaValues(request, response, next, {
      name: "flags",
      offersOf: (tenant, scope) => EventManager.getEvents(tenant, scope),
      valuesOf: (e) => e.information?.flags || [],
    });
  }

  static async countCheck(request, response) {
    try {
      const tenant = request.params.tenant;
      const isCreateAllowed = await EventManager.checkPublicEventCount(tenant);
      response.status(200).send(isCreateAllowed);
    } catch (err) {
      failRequestWith(response, err);
      response.status(500).send("Could not check if creation is possible");
    }
  }
}

module.exports = EventController;

const {
  ItemCheckoutService,
  CheckoutPermissions,
} = require("../../../commons/services/checkout/item-checkout-service");
const { failRequestWith } = require("../../../middleware/logger");
const { BaseError } = require("../../../errors/BaseError");
const BookingCheckout = require("../../../commons/services/checkout/booking-checkout");
const {
  BookableManager,
} = require("../../../commons/data-managers/bookable-manager");
const MembershipManager = require("../../../commons/data-managers/membership-manager");
const {
  GroupBookingPermissions,
} = require("../../../commons/utilities/group-booking-permissions");
const {
  resolveCheckoutId,
} = require("../../../commons/utilities/checkout-utils");
const { scopeOf } = require("../../../commons/services/authorization");
const {
  CHECKOUT_REASONS,
} = require("../../../commons/services/checkout/checkout-reasons");
const {
  checkoutContext,
  checkoutErrorOf,
  logCheckoutRefused,
  logCheckoutValidate,
} = require("../../../commons/services/checkout/checkout-log");

/** The refusals of the customer uploads of a checkout. */
const CUSTOMER_UPLOAD_REFUSALS = [
  CHECKOUT_REASONS.CUSTOMER_UPLOAD_REQUIRED,
  CHECKOUT_REASONS.CUSTOMER_UPLOAD_REFUSED,
];

/**
 * The status of a refused checkout: an offer the checkout cannot reach is
 * the public's 404 (ADR 0003), an offer behind a login without a signed-in
 * customer 401 (ECCdigital/tickets#123), a bad request its 400 - a begin in
 * the past and a body without bookables (ECCdigital/tickets#1767) among
 * them -, a refused customer upload
 * the status of its reason, everything else the
 * legacy 409.
 */
const statusOf = (err) => {
  if (CUSTOMER_UPLOAD_REFUSALS.includes(err?.reason)) return err.statusCode;
  if (err?.statusCode === 404) return 404;
  if (err?.reason === CHECKOUT_REASONS.LOGIN_REQUIRED) return 401;
  if (err?.cause?.code === 400) return 400;
  if (err?.reason === CHECKOUT_REASONS.TIME_IN_PAST) return 400;
  if (err?.reason === CHECKOUT_REASONS.INVALID_BOOKABLE_ITEMS) return 400;
  return 409;
};

/**
 * The body of a refused checkout: the reason as text, as before - except an
 * address on the blacklist, whose answer is JSON
 * with the instance's `mailAddress`, so the legacy checkout can name whom
 * to write to, and a refused customer upload, whose answer is JSON with the
 * code of the refusal and its field.
 */
const bodyOf = (err) =>
  err?.reason === CHECKOUT_REASONS.ADDRESS_BLACKLISTED ||
  CUSTOMER_UPLOAD_REFUSALS.includes(err?.reason)
    ? { error: err.reason, params: err.params }
    : err.message;

class CheckoutController {
  static async validateItem(request, response) {
    const tenantId = request.params.tenant;
    const user = request.user;
    const {
      checkoutId: requestCheckoutId,
      bookableId,
      timeBegin,
      timeEnd,
      amount,
      couponCode,
      bookWithoutDiscount,
      excludeBookingIds,
    } = request.body;

    const { checkoutId, generated } = await resolveCheckoutId(
      requestCheckoutId,
      user?.id,
      tenantId,
    );
    const validation = checkoutContext({
      tenantId,
      checkoutId,
      bookableId,
      user,
    });

    if (!bookableId || !amount) {
      logCheckoutValidate(validation, CHECKOUT_REASONS.MISSING_PARAMETERS);
      failRequestWith(
        response,
        checkoutErrorOf(CHECKOUT_REASONS.MISSING_PARAMETERS),
      );
      return response.status(400).send("Missing parameters");
    }

    //TODO: Move this to a service

    let itemCheckoutService = null;

    try {
      itemCheckoutService = new ItemCheckoutService({
        user: user?.id,
        tenantId,
        timeBegin,
        timeEnd,
        bookableId,
        amount: parseInt(amount),
        couponCode,
        bookWithoutDiscount,
        checkoutId,
        excludeBookingIds,
      });

      await itemCheckoutService.init();
      await itemCheckoutService.checkAll();

      let multiplier = parseInt(amount);
      try {
        if (itemCheckoutService.ignoreAmount) {
          multiplier = 1;
        }
      } catch (err) {
        throw new Error("Es konnte kein Preis ermittelt werden");
      }

      const payload = {
        checkoutId,
        checkoutIdGenerated: generated,
        ...(await itemCheckoutService.priceFields(multiplier)),
      };

      return response.status(200).json(payload);
    } catch (err) {
      logCheckoutValidate(validation, err);
      failRequestWith(response, checkoutErrorOf(err));
      return response.status(statusOf(err)).json({
        error: err.message,
        checkoutId,
        checkoutIdGenerated: generated,
      });
    } finally {
      if (itemCheckoutService) {
        itemCheckoutService.cleanup();
        itemCheckoutService = null;
      }
    }
  }

  static async checkout(request, response) {
    const tenantId = request.params.tenant;
    const user = request.user;
    const simulate = request.query.simulate === "true";

    const { checkoutId: requestCheckoutId } = request.body;

    const { checkoutId } = await resolveCheckoutId(
      requestCheckoutId,
      user?.id,
      tenantId,
    );

    try {
      return response.status(200).send(
        await BookingCheckout.createSingleBooking({
          tenantId,
          user,
          bookingAttempt: request.body,
          simulate,
          checkoutId,
          // A multipart checkout's files.
          customerUploadFiles: request.customerUploadFiles ?? [],
        }),
      );
    } catch (err) {
      // The checkout wrote its line.
      failRequestWith(response, checkoutErrorOf(err));
      response.status(statusOf(err)).send(bodyOf(err));
    }
  }

  static async groupCheckout(req, res) {
    const tenantId = req.params.tenant;
    const user = req.user;
    const simulate = req.query.simulate === "true";

    const bookingAttempts = Array.isArray(req.body.bookingAttempts)
      ? req.body.bookingAttempts
      : [];
    const lead = bookingAttempts[0];
    const bookableItem = lead?.bookableItems?.[0]?.bookable;

    const { checkoutId } = await resolveCheckoutId(
      req.body.checkoutId,
      user?.id,
      tenantId,
    );
    const checkout = checkoutContext({
      tenantId,
      checkoutId,
      simulate,
      bookableId: bookableItem?.id,
      user,
      mail: req.body.contactData?.mail,
    });
    /** A refusal before the checkout, logged as the checkout would. */
    const refuse = (status, text, reasonOrErr) => {
      logCheckoutRefused(checkout, reasonOrErr);
      failRequestWith(res, checkoutErrorOf(reasonOrErr));
      return res.status(status).send(text);
    };

    if (bookingAttempts.length === 0) {
      return refuse(
        400,
        "bookingAttempts missing or empty",
        CHECKOUT_REASONS.BOOKING_ATTEMPTS_MISSING,
      );
    }

    if (!bookableItem?.id) {
      return refuse(
        400,
        "Invalid bookableItems",
        CHECKOUT_REASONS.INVALID_BOOKABLE_ITEMS,
      );
    }

    let bookable;
    try {
      bookable = await BookableManager.getBookable(
        bookableItem.id,
        tenantId,
        scopeOf(req),
      );
    } catch (err) {
      return refuse(
        404,
        "Bookable not found",
        err instanceof BaseError && err.statusCode === 404
          ? CHECKOUT_REASONS.BOOKABLE_NOT_FOUND
          : err,
      );
    }

    const gb = bookable.groupBooking;
    if (!gb?.enabled) {
      return refuse(
        403,
        "Group booking not enabled for this bookable",
        CHECKOUT_REASONS.GROUP_BOOKING_DISABLED,
      );
    }

    const permitted = Array.isArray(gb.permittedRoles) ? gb.permittedRoles : [];
    if (permitted.length > 0 && !user) {
      return refuse(401, "Unauthorized", CHECKOUT_REASONS.UNAUTHORIZED);
    }

    let userRoles = [];
    if (user) {
      try {
        const membership =
          await MembershipManager.getMembershipByTenantAndUserID(
            tenantId,
            user.id,
          );
        userRoles = membership ? membership.roles : [];
      } catch (err) {
        return refuse(500, "Error while loading user roles", err);
      }
    }

    if (!GroupBookingPermissions.isAllowed(bookable, user, userRoles)) {
      return refuse(
        403,
        "User not allowed to create group booking",
        CHECKOUT_REASONS.GROUP_BOOKING_ROLE_REQUIRED,
      );
    }

    try {
      const groupBooking = await BookingCheckout.createGroupBooking({
        tenantId,
        user,
        contactData: req.body.contactData,
        bookingAttempts,
        paymentProvider: req.body.paymentProvider,
        simulate,
        checkoutId,
        // A multipart checkout's files, each for the bookings and fields
        // its key names.
        customerUploadFiles: (req.customerUploadFiles ?? []).map(
          ({ key, file }) => ({ key, file }),
        ),
        customerUploadTargets: req.body.customerUploadTargets ?? {},
      });
      return res.status(200).json(groupBooking);
    } catch (err) {
      // The checkout wrote its line.
      failRequestWith(res, checkoutErrorOf(err));
      return res.status(statusOf(err)).send(bodyOf(err));
    }
  }

  static async checkoutPermissions(request, response) {
    try {
      const tenantId = request.params.tenant;
      const user = request.user;
      const id = request.params.id;

      const bookable = await BookableManager.getBookable(
        id,
        tenantId,
        scopeOf(request),
      );

      if (!bookable) {
        return response.status(404).send("Bookable not found");
      }

      if (
        bookable.permittedUsers.length > 0 ||
        bookable.permittedRoles.length > 0 ||
        bookable.requiresLogin
      ) {
        if (!user) {
          return response.status(401).send("Unauthorized");
        }
        if (
          !(await CheckoutPermissions._allowCheckout(
            bookable,
            user.id,
            tenantId,
          ))
        ) {
          return response.status(403).send("Forbidden");
        }
      }

      return response.status(200).send("OK");
    } catch (err) {
      if (err instanceof BaseError) {
        failRequestWith(response, err);
        return response.status(err.statusCode).send(err.message);
      }
      failRequestWith(response, err);
      response.status(500).send("Internal server error");
    }
  }
}

module.exports = CheckoutController;

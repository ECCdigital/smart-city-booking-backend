const {
  ItemCheckoutService,
  CheckoutPermissions,
} = require("../../../../commons/services/checkout/item-checkout-service");
const BookingCheckout = require("../../../../commons/services/checkout/booking-checkout");
const {
  BookableManager,
} = require("../../../../commons/data-managers/bookable-manager");
const MembershipManager = require("../../../../commons/data-managers/membership-manager");
const {
  GroupBookingPermissions,
} = require("../../../../commons/utilities/group-booking-permissions");
const {
  generateCheckoutId,
  resolveCheckoutId,
  resolveCheckoutItems,
} = require("../../../../commons/utilities/checkout-utils");
const {
  normalizeCheckError,
} = require("../../../../commons/services/checkout/normalize-check-error");
const {
  CHECKOUT_REASONS,
  REASON_BY_ERROR_CODE,
} = require("../../../../commons/services/checkout/checkout-reasons");
const {
  BundleCheckoutService,
} = require("../../../../commons/services/checkout/bundle-checkout-service");
const { scopeOf } = require("../../../../commons/services/authorization");
const { CheckoutError } = require("../../../../errors/CheckoutError");
const { BaseError } = require("../../../../errors/BaseError");
const PaymentUtils = require("../../../../commons/utilities/payment-utils");
const AccessService = require("../../../../commons/services/access/access-service");
const {
  PAYMENT_RESULT,
  logPaymentStart,
} = require("../../../../commons/services/payment/payment-log");
const {
  checkoutContext,
  logCheckoutRefused,
  logCheckoutValidate,
} = require("../../../../commons/services/checkout/checkout-log");
const createComponentLogger = require("../../../../middleware/logger");
const { failRequestWith } = require("../../../../middleware/logger");

const logger = createComponentLogger("checkout-controller-v2");

class CheckoutControllerV2 {
  /**
   * Validate a single item.
   * Always responds with HTTP 200.
   * Body shape:
   *   success: true  -> { success, checkoutId, checkoutIdGenerated, data }
   *   success: false -> { success, checkoutId, checkoutIdGenerated, error }
   *
   * Stop-on-first-error: returns as soon as any check fails.
   */
  static async validateItem(req, res) {
    const tenantId = req.params.tenant;
    const bookableId = req.params.id;
    const user = req.user;
    const {
      checkoutId: requestCheckoutId,
      start,
      end,
      amount,
      couponCode,
      bookWithoutDiscount,
      excludeBookingIds,
    } = req.body;

    let checkoutId = requestCheckoutId;
    let generated = false;
    let service = null;

    const validation = checkoutContext({
      tenantId,
      checkoutId,
      bookableId,
      user,
    });

    try {
      ({ checkoutId, generated } = await resolveCheckoutId(
        requestCheckoutId,
        user?.id,
        tenantId,
      ));
      validation.checkoutId = checkoutId;

      if (!bookableId || !amount) {
        logCheckoutValidate(validation, CHECKOUT_REASONS.MISSING_PARAMETERS);
        return res.status(200).json({
          success: false,
          checkoutId,
          checkoutIdGenerated: generated,
          error: {
            reason: CHECKOUT_REASONS.MISSING_PARAMETERS,
            params: {
              missing: {
                bookableId: !bookableId,
                amount: !amount,
              },
            },
          },
        });
      }

      service = new ItemCheckoutService({
        user: user?.id,
        tenantId,
        timeBegin: start,
        timeEnd: end,
        bookableId,
        amount: parseInt(amount),
        couponCode,
        bookWithoutDiscount,
        checkoutId,
        excludeBookingIds,
      });

      await service.init();

      // stop-on-first-error: checkAll(true) uses Promise.all and rejects fast
      try {
        await service.checkAll(true);
      } catch (checkErr) {
        const normalized = normalizeCheckError(checkErr);
        logCheckoutValidate(validation, checkErr);

        return res.status(200).json({
          success: false,
          checkoutId,
          checkoutIdGenerated: generated,
          error: {
            reason: normalized.reason,
            checkType: normalized.checkType,
            params: normalized.params,
          },
        });
      }

      // pricing
      let multiplier = parseInt(amount);
      if (service.ignoreAmount) multiplier = 1;

      const data = await service.priceFields(multiplier);

      return res.status(200).json({
        success: true,
        checkoutId,
        checkoutIdGenerated: generated,
        data,
      });
    } catch (err) {
      // A bookable the public cannot reach is the checkout's own refusal
      // (`bookable_not_found`, thrown by `init`); everything else is
      // unexpected (DB/network/etc.) and surfaces as a graceful failure
      // too, because we promised "always 200" for this endpoint. A checkout
      // id that could not be resolved is replaced by a new one, which the
      // answer and the line share.
      if (!checkoutId) {
        checkoutId = generateCheckoutId();
        generated = true;
        validation.checkoutId = checkoutId;
      }
      const refusal = err instanceof CheckoutError ? err : null;
      logCheckoutValidate(validation, err);

      return res.status(200).json({
        success: false,
        checkoutId,
        checkoutIdGenerated: generated,
        error: {
          reason: refusal?.reason ?? CHECKOUT_REASONS.UNKNOWN,
          checkType: refusal?.checkType ?? null,
          params: refusal?.params ?? {},
        },
      });
    } finally {
      service?.cleanup();
    }
  }

  /**
   * Single checkout. Creates the booking and — when the booking is already
   * committed, still unpaid and has a price > 0 — directly triggers the
   * payment provider. The response always contains the booking and, if
   * applicable, the payment data the frontend needs to redirect/handle.
   *
   * Throws CheckoutError on business failures → handled by the global
   * errorHandler middleware.
   */
  static async checkout(req, res) {
    const tenantId = req.params.tenant;
    const user = req.user;
    const simulate = req.query.simulate === "true";

    const checkout = checkoutContext({
      tenantId,
      simulate,
      checkoutId: req.body.checkoutId,
      bookableId: req.body.bookableItems?.[0]?.bookableId,
      user,
      mail: req.body.mail,
    });

    let booking;
    try {
      const { checkoutId } = await resolveCheckoutId(
        req.body.checkoutId,
        user?.id,
        tenantId,
      );
      checkout.checkoutId = checkoutId;

      booking = await BookingCheckout.createSingleBooking({
        tenantId,
        user,
        bookingAttempt: req.body,
        simulate,
        checkoutId,
        // A multipart checkout's files.
        customerUploadFiles: req.customerUploadFiles ?? [],
      });
    } catch (err) {
      checkout.checkoutId ??= generateCheckoutId();
      // The checkout wrote its line; what failed before it, writes it here.
      logCheckoutRefused(checkout, err);
      return CheckoutControllerV2._respondWithError(res, err, {
        checkoutId: checkout.checkoutId,
        loginRefusalAs401: true,
      });
    }

    if (simulate || !CheckoutControllerV2._needsPayment(booking)) {
      return res.status(200).json({
        success: true,
        data: { booking, payment: null },
      });
    }

    // A payment that cannot start is `payment.start` `failed`; the
    // checkout went through, so the answer names the booking made.
    try {
      const payment = await CheckoutControllerV2._initiatePayment({
        tenantId,
        booking,
      });

      return res.status(200).json({
        success: true,
        data: { booking, payment },
      });
    } catch (err) {
      return CheckoutControllerV2._respondWithError(res, err, {
        checkoutId: checkout.checkoutId,
        params: { bookingId: booking.id },
      });
    }
  }

  /**
   * Batch-validate a series / group booking without creating bookings.
   * Always responds with HTTP 200.
   *
   * Request-level failures (missing params, group booking disabled, …)
   * → `{ success: false, error }`.
   *
   * Otherwise `{ success: true, data: { attempts, allValid, totals } }`
   * with one result per booking attempt (Ampel / per-slot UX).
   */
  static async validateGroup(req, res) {
    const tenantId = req.params.tenant;
    const user = req.user;
    const {
      checkoutId: requestCheckoutId,
      bookableItems: rawBookableItems,
      bookingAttempts: rawBookingAttempts,
      couponCode,
      bookWithoutDiscount,
    } = req.body;

    let checkoutId = requestCheckoutId;
    let generated = false;

    const validation = checkoutContext({
      tenantId,
      checkoutId,
      bookableId: Array.isArray(rawBookableItems)
        ? rawBookableItems[0]?.bookableId
        : undefined,
      user,
    });

    try {
      ({ checkoutId, generated } = await resolveCheckoutId(
        requestCheckoutId,
        user?.id,
        tenantId,
      ));
      validation.checkoutId = checkoutId;

      const resolved = await CheckoutControllerV2._resolveGroupCheckoutRequest({
        scope: scopeOf(req),
        tenantId,
        user,
        rawBookableItems,
        rawBookingAttempts,
      });

      if (resolved.error) {
        logCheckoutValidate(validation, resolved.error.reason);
        return res.status(200).json({
          success: false,
          checkoutId,
          checkoutIdGenerated: generated,
          error: {
            reason: resolved.error.reason,
            checkType: resolved.error.checkType,
            params: resolved.error.params,
          },
        });
      }

      const { bookableItems, bookingAttempts: rawAttempts } = resolved;

      const resolvedItems = await resolveCheckoutItems(bookableItems, tenantId);

      const attempts = await Promise.all(
        rawAttempts.map(async (attempt, index) => {
          const timeBegin = attempt?.timeBegin;
          const timeEnd = attempt?.timeEnd;
          const base = { index, timeBegin, timeEnd };

          const service = new BundleCheckoutService({
            user: user?.id,
            tenant: tenantId,
            timeBegin,
            timeEnd,
            bookableItems: resolvedItems.map((item) => ({ ...item })),
            couponCode,
            bookWithoutDiscount,
            checkoutId,
          });

          try {
            const prices = await service.validateAndGetPrices();
            return {
              ...base,
              success: true,
              data: prices,
            };
          } catch (checkErr) {
            const normalized = normalizeCheckError(checkErr);
            logCheckoutValidate(
              { ...validation, attemptIndex: index },
              checkErr,
            );
            return {
              ...base,
              success: false,
              error: {
                reason: normalized.reason,
                checkType: normalized.checkType,
                params: normalized.params,
              },
            };
          }
        }),
      );

      const allValid = attempts.every((attempt) => attempt.success);
      const totals = allValid
        ? CheckoutControllerV2._sumAttemptTotals(attempts)
        : null;

      return res.status(200).json({
        success: true,
        checkoutId,
        checkoutIdGenerated: generated,
        data: {
          attempts,
          allValid,
          totals,
        },
      });
    } catch (err) {
      if (!checkoutId) {
        checkoutId = generateCheckoutId();
        generated = true;
        validation.checkoutId = checkoutId;
      }
      logCheckoutValidate(validation, err);

      return res.status(200).json({
        success: false,
        checkoutId,
        checkoutIdGenerated: generated,
        error: {
          reason: CHECKOUT_REASONS.UNKNOWN,
          checkType: null,
          params: {},
        },
      });
    }
  }

  static async groupCheckout(req, res) {
    const tenantId = req.params.tenant;
    const user = req.user;
    const simulate = req.query.simulate === "true";

    const {
      checkoutId: requestCheckoutId,
      bookableItems: rawBookableItems,
      bookingAttempts: rawBookingAttempts,
      bookWithoutDiscount,
      paymentProvider,
      customFieldValues,
      couponCode,
      name,
      mail,
      phone,
      company,
      isBusiness,
      street,
      zipCode,
      location,
      comment,
      customerUploadTargets,
    } = req.body;

    const checkout = checkoutContext({
      tenantId,
      simulate,
      checkoutId: requestCheckoutId,
      bookableId: Array.isArray(rawBookableItems)
        ? rawBookableItems[0]?.bookableId
        : undefined,
      user,
      mail,
    });

    let groupBooking;
    try {
      const { checkoutId } = await resolveCheckoutId(
        requestCheckoutId,
        user?.id,
        tenantId,
      );
      checkout.checkoutId = checkoutId;

      const resolved = await CheckoutControllerV2._resolveGroupCheckoutRequest({
        scope: scopeOf(req),
        tenantId,
        user,
        rawBookableItems,
        rawBookingAttempts,
      });

      if (resolved.error) {
        throw new CheckoutError({
          reason: resolved.error.reason,
          statusCode: resolved.error.statusCode,
          params: resolved.error.params,
          checkType: resolved.error.checkType,
        });
      }

      const { bookableItems, bookingAttempts: rawAttempts } = resolved;

      const bookingAttempts = rawAttempts.map((attempt) => ({
        timeBegin: attempt?.timeBegin,
        timeEnd: attempt?.timeEnd,
        bookableItems,
        bookWithoutDiscount,
        customFieldValues,
        couponCode,
      }));

      const contactData = {
        name,
        mail,
        phone,
        company,
        isBusiness,
        street,
        zipCode,
        location,
        comment,
      };

      groupBooking = await BookingCheckout.createGroupBooking({
        tenantId,
        user,
        contactData,
        bookingAttempts,
        paymentProvider,
        simulate,
        checkoutId,
        // A multipart checkout's files, each for the bookings and fields
        // its key names.
        customerUploadFiles: (req.customerUploadFiles ?? []).map(
          ({ key, file }) => ({ key, file }),
        ),
        customerUploadTargets: customerUploadTargets ?? {},
      });
    } catch (err) {
      checkout.checkoutId ??= generateCheckoutId();
      // The checkout wrote its line; what failed before it, writes it here.
      logCheckoutRefused(checkout, err);
      return CheckoutControllerV2._respondWithError(res, err, {
        checkoutId: checkout.checkoutId,
        loginRefusalAs401: true,
      });
    }

    if (simulate || !CheckoutControllerV2._needsGroupPayment(groupBooking)) {
      return res.status(200).json({
        success: true,
        data: { groupBooking, payment: null },
      });
    }

    // A payment that cannot start is `payment.start` `failed`; the
    // checkout went through, so the answer names the bookings made.
    try {
      const payment = await CheckoutControllerV2._initiateGroupPayment({
        tenantId,
        groupBooking,
        paymentProvider,
      });

      return res.status(200).json({
        success: true,
        data: { groupBooking, payment },
      });
    } catch (err) {
      return CheckoutControllerV2._respondWithError(res, err, {
        checkoutId: checkout.checkoutId,
        params: { bookingIds: [...(groupBooking.bookingIds ?? [])] },
      });
    }
  }

  static async checkoutPermissions(req, res) {
    try {
      const tenantId = req.params.tenant;
      const user = req.user;
      const id = req.params.id;

      const bookable = await BookableManager.getBookable(
        id,
        tenantId,
        scopeOf(req),
      );

      if (!bookable) {
        throw new CheckoutError({
          reason: CHECKOUT_REASONS.BOOKABLE_NOT_FOUND,
          statusCode: 404,
          params: { bookableId: id },
          checkType: "permissions",
        });
      }

      if (bookable.requiresLogin && !user) {
        throw new CheckoutError({
          reason: CHECKOUT_REASONS.LOGIN_REQUIRED,
          statusCode: 401,
          checkType: "permissions",
        });
      }

      const requiresPermissionCheck =
        bookable.permittedUsers.length > 0 ||
        bookable.permittedRoles.length > 0;

      if (requiresPermissionCheck) {
        if (!user) {
          throw new CheckoutError({
            reason: CHECKOUT_REASONS.UNAUTHORIZED,
            statusCode: 401,
            checkType: "permissions",
          });
        }
        const allowed = await CheckoutPermissions._allowCheckout(
          bookable,
          user.id,
          tenantId,
        );
        if (!allowed) {
          throw new CheckoutError({
            reason: CHECKOUT_REASONS.PERMISSION_DENIED,
            statusCode: 403,
            checkType: "permissions",
          });
        }
      }

      return res.status(200).json({ success: true });
    } catch (err) {
      // A bookable the public cannot reach and one that is not there are
      // the same absence (ADR 0003, spec §5.2): the pre-check answers the
      // 404 itself, in the checkout's error shape.
      if (err instanceof BaseError && err.statusCode === 404) {
        return res.status(404).json(
          new CheckoutError({
            reason: CHECKOUT_REASONS.BOOKABLE_NOT_FOUND,
            statusCode: 404,
            params: { bookableId: req.params.id },
            checkType: "permissions",
          }).toJSON(),
        );
      }
      // A permission check that could not be made answers 200 like a
      // refusal, so its request line names nothing: the error stands here.
      if (!(err instanceof BaseError)) {
        logger.error(
          { err, tenantId: req.params.tenant, bookableId: req.params.id },
          "Checkout permissions could not be checked",
        );
      }
      return CheckoutControllerV2._respondWithError(res, err);
    }
  }

  // --- helpers ---

  /**
   * Shared request + permission gate for group checkout / validate-group.
   * Returns either `{ bookableItems, bookingAttempts, bookable, userRoles }`
   * or `{ error: { reason, statusCode, checkType, params } }`.
   */
  static async _resolveGroupCheckoutRequest({
    tenantId,
    user,
    scope,
    rawBookableItems,
    rawBookingAttempts,
  }) {
    const bookableItems = Array.isArray(rawBookableItems)
      ? rawBookableItems.filter((item) => item && item.bookableId)
      : [];

    if (bookableItems.length === 0) {
      return {
        error: {
          reason: CHECKOUT_REASONS.INVALID_BOOKABLE_ITEMS,
          statusCode: 400,
          checkType: null,
          params: {},
        },
      };
    }

    const bookingAttempts = Array.isArray(rawBookingAttempts)
      ? rawBookingAttempts
      : [];

    if (bookingAttempts.length === 0) {
      return {
        error: {
          reason: CHECKOUT_REASONS.BOOKING_ATTEMPTS_MISSING,
          statusCode: 400,
          checkType: null,
          params: {},
        },
      };
    }

    const leadBookableId = bookableItems[0].bookableId;
    // The lead bookable as the public reaches it (ADR 0003): of a tenant
    // without a public projection nothing - the same absence as an
    // unknown bookable.
    const bookable = await BookableManager.getBookable(
      leadBookableId,
      tenantId,
      scope,
    ).catch((err) => {
      if (err instanceof BaseError && err.code === "tenant_not_found") {
        return null;
      }
      throw err;
    });
    if (!bookable) {
      return {
        error: {
          reason: CHECKOUT_REASONS.BOOKABLE_NOT_FOUND,
          statusCode: 404,
          checkType: null,
          params: { bookableId: leadBookableId },
        },
      };
    }
    const gb = bookable?.groupBooking;
    if (!gb?.enabled) {
      return {
        error: {
          reason: CHECKOUT_REASONS.GROUP_BOOKING_DISABLED,
          statusCode: 403,
          checkType: null,
          params: { bookableId: leadBookableId },
        },
      };
    }

    const permitted = Array.isArray(gb.permittedRoles) ? gb.permittedRoles : [];
    if (permitted.length > 0 && !user) {
      return {
        error: {
          reason: CHECKOUT_REASONS.UNAUTHORIZED,
          statusCode: 401,
          checkType: null,
          params: {},
        },
      };
    }

    let userRoles = [];
    if (user) {
      const membership = await MembershipManager.getMembershipByTenantAndUserID(
        tenantId,
        user.id,
      );
      userRoles = membership?.roles || [];
    }

    if (!GroupBookingPermissions.isAllowed(bookable, user, userRoles)) {
      return {
        error: {
          reason: CHECKOUT_REASONS.GROUP_BOOKING_ROLE_REQUIRED,
          statusCode: 403,
          checkType: null,
          params: { requiredRoles: permitted },
        },
      };
    }

    return { bookableItems, bookingAttempts, bookable, userRoles };
  }

  /**
   * Sum price fields across successful validate-group attempts.
   */
  static _sumAttemptTotals(attempts) {
    const totals = {
      regularPriceEur: 0,
      userPriceEur: 0,
      regularGrossPriceEur: 0,
      userGrossPriceEur: 0,
    };

    for (const attempt of attempts) {
      if (!attempt.success || !attempt.data) continue;
      totals.regularPriceEur += attempt.data.regularPriceEur || 0;
      totals.userPriceEur += attempt.data.userPriceEur || 0;
      totals.regularGrossPriceEur += attempt.data.regularGrossPriceEur || 0;
      totals.userGrossPriceEur += attempt.data.userGrossPriceEur || 0;
    }

    return {
      regularPriceEur: Math.round(totals.regularPriceEur * 100) / 100,
      userPriceEur: Math.round(totals.userPriceEur * 100) / 100,
      regularGrossPriceEur: Math.round(totals.regularGrossPriceEur * 100) / 100,
      userGrossPriceEur: Math.round(totals.userGrossPriceEur * 100) / 100,
    };
  }

  /**
   * Determines whether the booking still needs to go through the payment
   * provider. Mirrors the pre-checks the frontend used to perform before
   * calling `PaymentController.createPayment`.
   */
  static _needsPayment(booking) {
    if (!booking) return false;
    if (!booking.isCommitted) return false;
    if (booking.isPayed) return false;
    if (!booking.priceEur || booking.priceEur === 0) return false;
    return true;
  }

  /**
   * Group-booking variant of `_needsPayment`. Only triggers the payment
   * provider when every booking inside the group is committed, none of
   * them are already paid and the aggregated price is greater than 0.
   */
  static _needsGroupPayment(groupBooking) {
    if (!groupBooking) return false;
    if (
      !Array.isArray(groupBooking.bookings) ||
      groupBooking.bookings.length === 0
    ) {
      return false;
    }
    if (typeof groupBooking.areAllBookingsCommitted === "function") {
      if (!groupBooking.areAllBookingsCommitted()) return false;
    } else if (!groupBooking.bookings.every((b) => b.isCommitted)) {
      return false;
    }
    if (typeof groupBooking.areSomeBookingsPaid === "function") {
      if (groupBooking.areSomeBookingsPaid()) return false;
    } else if (groupBooking.bookings.some((b) => b.isPayed)) {
      return false;
    }
    const totalPrice =
      typeof groupBooking.getTotalPrice === "function"
        ? groupBooking.getTotalPrice()
        : groupBooking.bookings.reduce(
            (sum, b) => sum + (b.priceEur || 0) + (b.vatIncludedEur || 0),
            0,
          );
    if (!totalPrice || totalPrice === 0) return false;
    return true;
  }

  /**
   * Triggers the payment provider for a single booking. Replicates the
   * relevant parts of `PaymentController.createPayment` so the frontend
   * no longer has to make a second request after checkout.
   */
  static async _initiatePayment({ tenantId, booking }) {
    const bookingIds = [booking.id];
    const payment = {
      tenantId,
      paymentProvider: booking.paymentProvider,
      bookingIds,
    };

    try {
      await AccessService.refreshHolds(tenantId, bookingIds);
    } catch (err) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "locker_unavailable",
        err,
      });
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.LOCKER_UNAVAILABLE,
        statusCode: 409,
        params: { message: err.message },
      });
    }

    let paymentService;
    try {
      paymentService = await PaymentUtils.getPaymentService(
        tenantId,
        bookingIds,
        booking.paymentProvider,
        { aggregated: false, groupBookingId: null },
      );
    } catch (err) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "payment_provider_unavailable",
        err,
      });
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.PAYMENT_PROVIDER_UNAVAILABLE,
        statusCode: 409,
        params: {
          paymentProvider: booking.paymentProvider,
          message: err.message,
        },
      });
    }

    if (!paymentService) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "payment_provider_unavailable",
      });
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.PAYMENT_PROVIDER_UNAVAILABLE,
        statusCode: 409,
        params: { paymentProvider: booking.paymentProvider },
      });
    }

    try {
      const data = await paymentService.createPayment();
      logPaymentStart(payment, { result: PAYMENT_RESULT.OK });
      return {
        provider: booking.paymentProvider,
        data,
      };
    } catch (err) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "payment_failed",
        err,
      });
      // The provider's own message stands in the line above, never in
      // the answer.
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.PAYMENT_FAILED,
        statusCode: 502,
        params: { paymentProvider: booking.paymentProvider },
      });
    }
  }

  /**
   * Triggers the payment provider for a group booking in aggregated mode
   * so the frontend no longer has to call `PaymentController.createPayment`
   * after a successful group checkout.
   */
  static async _initiateGroupPayment({
    tenantId,
    groupBooking,
    paymentProvider,
  }) {
    const bookingIds = Array.isArray(groupBooking?.bookingIds)
      ? groupBooking.bookingIds
      : [];

    const effectiveProvider =
      groupBooking?.bookings?.[0]?.paymentProvider || paymentProvider;
    const payment = {
      tenantId,
      paymentProvider: effectiveProvider,
      bookingIds,
      groupId: groupBooking?.id,
    };

    if (!effectiveProvider) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "payment_provider_unavailable",
      });
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.PAYMENT_PROVIDER_UNAVAILABLE,
        statusCode: 409,
        params: { paymentProvider: effectiveProvider || null },
      });
    }

    try {
      await AccessService.refreshHolds(tenantId, bookingIds);
    } catch (err) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "locker_unavailable",
        err,
      });
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.LOCKER_UNAVAILABLE,
        statusCode: 409,
        params: { message: err.message },
      });
    }

    let paymentService;
    try {
      paymentService = await PaymentUtils.getPaymentService(
        tenantId,
        bookingIds,
        effectiveProvider,
        { aggregated: true, groupBookingId: groupBooking.id },
      );
    } catch (err) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "payment_provider_unavailable",
        err,
      });
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.PAYMENT_PROVIDER_UNAVAILABLE,
        statusCode: 409,
        params: {
          paymentProvider: effectiveProvider,
          message: err.message,
        },
      });
    }

    if (!paymentService) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "payment_provider_unavailable",
      });
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.PAYMENT_PROVIDER_UNAVAILABLE,
        statusCode: 409,
        params: { paymentProvider: effectiveProvider },
      });
    }

    try {
      const data = await paymentService.createPayment();
      logPaymentStart(payment, { result: PAYMENT_RESULT.OK });
      return {
        provider: effectiveProvider,
        data,
      };
    } catch (err) {
      logPaymentStart(payment, {
        result: PAYMENT_RESULT.FAILED,
        reason: "payment_failed",
        err,
      });
      // The provider's own message stands in the line above, never in
      // the answer.
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.PAYMENT_FAILED,
        statusCode: 502,
        params: { paymentProvider: effectiveProvider },
      });
    }
  }

  /**
   * Converts anything a checkout throws into the `CheckoutError` it is
   * answered with:
   *
   * - a refusal with a reason of its own (`CheckoutError`, a check's
   *   refusal, a `BaseError` naming a `reason`) as that reason,
   * - a refusal raised as a plain `BaseError` by the code of the checkout
   *   its `code` maps to (`REASON_BY_ERROR_CODE`) - the compartment
   *   shortage of the access hold at the admission, paying by invoice
   *   without the permission, a booking whose data its schema refuses, …,
   * - everything else - a `BaseError` of no known refusal included - as
   *   `checkout.unknown`, with no params: what failed is the log's
   *   (`err`), not the answer's.
   *
   * @param {*} err
   * @returns {CheckoutError|BaseError} A `BaseError` only where it names a
   *   `reason` itself
   */
  static _toCheckoutError(err) {
    if (err instanceof CheckoutError) return err;

    if (err instanceof BaseError && REASON_BY_ERROR_CODE[err.code]) {
      return new CheckoutError({
        reason: REASON_BY_ERROR_CODE[err.code],
        statusCode: 409,
        params: {
          ...err.params,
          // The fields a schema refused, of a `ValidationError`.
          ...(Array.isArray(err.errors) && { errors: err.errors }),
        },
      });
    }

    if (
      err instanceof BaseError &&
      typeof err.reason === "string" &&
      err.reason
    ) {
      return err;
    }

    // Plain { checkType, message, ... } from ItemCheckoutService
    if (err && typeof err === "object" && err.checkType) {
      const normalized = normalizeCheckError(err);
      return new CheckoutError({
        reason: normalized.reason,
        checkType: normalized.checkType,
        params: normalized.params,
        statusCode: 409,
      });
    }

    // Legacy `{ cause: { code: 400 } }` style
    if (err?.cause?.code === 400) {
      return new CheckoutError({
        reason: CHECKOUT_REASONS.BAD_REQUEST,
        statusCode: 400,
        params: { message: err.message },
      });
    }

    return new CheckoutError({
      reason: CHECKOUT_REASONS.UNKNOWN,
      statusCode: 500,
    });
  }

  /**
   * Answers a failed checkout request with HTTP 200 and the reason. The
   * one exception is the completion (`loginRefusalAs401`, single and
   * group): it refuses a customer who is not signed in to an offer behind
   * a login with 401 (ECCdigital/tickets#123), so a client offers the
   * sign-in; the pre-check answers the same reason with 200.
   *
   * The answer names the `checkoutId` the support finds the checkout by in
   * the log (`checkout.complete`), beside `error` as the validations name
   * it; `params` adds to the refusal's own, as the booking a payment
   * failed for (`bookingId`, a group's `bookingIds`). The request line
   * names the refusal from 400 up, an unexpected error as itself.
   *
   * @param {import("express").Response} res
   * @param {*} err
   * @param {{ checkoutId?: string, params?: Object, loginRefusalAs401?: boolean }} [options]
   */
  static _respondWithError(
    res,
    err,
    { checkoutId, params: extraParams = {}, loginRefusalAs401 = false } = {},
  ) {
    const normalized = CheckoutControllerV2._toCheckoutError(err);
    const reason = normalized.reason || CHECKOUT_REASONS.UNKNOWN;
    const checkType = normalized.checkType || null;
    const params = { ...normalized.params, ...extraParams };
    failRequestWith(
      res,
      reason === CHECKOUT_REASONS.UNKNOWN ? err : normalized,
    );

    const status =
      loginRefusalAs401 && reason === CHECKOUT_REASONS.LOGIN_REQUIRED
        ? 401
        : 200;

    return res.status(status).json({
      success: false,
      ...(checkoutId && { checkoutId }),
      error: {
        reason,
        checkType,
        params,
      },
    });
  }
}

module.exports = CheckoutControllerV2;

const { BookableManager } = require("../../data-managers/bookable-manager");
const MembershipManager = require("../../data-managers/membership-manager");
const OpeningHoursManager = require("../../utilities/opening-hours-manager");
const createComponentLogger = require("../../../middleware/logger");
const TenantManager = require("../../data-managers/tenant-manager");
const AccessPointManager = require("../../data-managers/access-point-manager");
const AccessProvider = require("../access/providers/access-provider");
const HolidaysService = require("../holiday/holidays-service");
const { formatISO } = require("date-fns");
const {
  BOOKABLE_TYPES,
  Bookable,
  PRICE_TYPES,
} = require("../../entities/bookable/bookable");
const CouponService = require("../coupon-service");
const providerRegistry = require("./providers/checkout-provider-registry");
const { createClient } = require("../access/clients/access-client-registry");
require("../access/clients");
const { CHECK_TYPES } = require("../../availability/checkout-check-types");
const { CheckoutDataProvider } = require("../../availability/providers");
const {
  getBookedAmountForBookableWindow,
  runPermissionCheck,
  runAvailabilityCheck,
  runParentAvailabilityCheck,
  runChildBookingsCheck,
  runEventSeatsCheck,
  runBookingDurationCheck,
  runBlockPeriodCheck,
  runTimePeriodCheck,
  runEventDateCheck,
  runMaxBookingDateCheck,
  runMinBookingLeadTimeCheck,
  runTimeInPastCheck,
} = require("../../availability/checkout-availability-checks");
const {
  isTimeRelatedBookable,
  shouldSkipOpeningHoursCheck,
} = require("../../availability/availability-rules");
const { CheckoutPermissions } = require("./checkout-permissions");
const { CHECKOUT_REASONS } = require("./checkout-reasons");
const { CheckoutError } = require("../../../errors/CheckoutError");
const checkoutPolicy = require("./checkout-policy");
const { CheckoutPolicy } = checkoutPolicy;
const { BadRequestError, NotFoundError } = require("../../../errors/BaseError");
const { DOMAIN, PUBLIC } = require("../authorization/reach");

const logger = createComponentLogger("item-checkout-service");

const PAREVA = "pareva";

// The unit of a time Preisart in milliseconds.
const TIME_UNIT_MS = Object.freeze({
  "per-hour": 3600000,
  "per-day": 86400000,
});
const ACCESS_APP_TYPE = "access";

class ItemCheckoutService {
  /**
   * Creates an instance of CheckoutManager.
   *
   * @param {Object} user The user object
   * @param {string} tenantId The tenant ID
   * @param {number} timeBegin The timestamp of the beginning of the booking
   * @param {number} timeEnd The timestamp of the end of the booking
   * @param {string} bookableId The ID of the bookable
   * @param {number} amount The amount of the booking
   * @param {string || null} couponCode The coupon code
   * @param {boolean} bookWithoutDiscount When true, booking discounts are ignored and the full price applies.
   * @param {string} checkoutId The ID of the checkout process, used for correlating logs and operations. Optional.
   * @param {string|string[]|null} [excludeBookingIds] Booking IDs to ignore in capacity checks (e.g. the booking being edited).
   * @param {Map} externalCache An optional Map instance for caching data across multiple service instances, particularly useful for external provider data. If not provided, a new Map will be created for each instance.
   *                                Defaults to `false` (discounts are applied when configured).
   * @param {Map} [requestCache] An optional Map shared by the checkouts of
   *   one request: the membership, the tenant and the tenant apps they read
   *   are read once for all of them. If not provided, a new Map is created
   *   for each instance.
   * @param {number} [amountInBooking] Units of this bookable the whole booking
   *   counts against the bookable's maximum per booking: the sum over the
   *   booking's chosen positions of it, 0 for a mandatory addon. Defaults to
   *   `amount`, the item alone.
   * @param {number|null} [manualPriceEur] Explicit net price per unit entered by
   *   the admin. Honored only under ADMIN_MANUAL, where it replaces the
   *   category/provider price; VAT, amount and coupons apply as usual.
   * @param {string} [policy] The checkout policy (see checkout-policy.js).
   *   Under ADMIN_MANUAL no checks run and discounts are always suppressed.
   */
  constructor(
    {
      user,
      tenantId,
      timeBegin,
      timeEnd,
      bookableId,
      amount,
      couponCode,
      bookWithoutDiscount,
      checkoutId,
      excludeBookingIds,
      externalCache,
      requestCache,
      amountInBooking,
      manualPriceEur,
    },
    policy = CheckoutPolicy.SELF_SERVICE,
  ) {
    this.policy = checkoutPolicy.assertCheckoutPolicy(policy);
    // The reach the checkout reads its offer under (ADR 0003): a
    // self-booking is the public's, whoever is signed in - nobody books an
    // offer the public could not reach, and a ticket only with its event
    // reachable - the administration's manual booking the domain's.
    this.scope = checkoutPolicy.runsChecks(this.policy) ? PUBLIC : DOMAIN;
    this.manualPriceEur = ItemCheckoutService._normalizeManualPrice(
      this.policy,
      manualPriceEur,
    );
    this.user = user;
    this.tenantId = tenantId;
    this.timeBegin = timeBegin;
    this.timeEnd = timeEnd;
    this.bookableId = bookableId;
    this.amount = Number(amount);
    this.amountInBooking =
      amountInBooking === undefined ? this.amount : Number(amountInBooking);
    this.couponCode = couponCode;
    this.originBookable = null;
    this.bookWithoutDiscount = checkoutPolicy.bookWithoutDiscount(
      this.policy,
      bookWithoutDiscount,
    );
    this.checkoutId = checkoutId;
    this.excludeBookingIds = Array.isArray(excludeBookingIds)
      ? excludeBookingIds.filter(Boolean)
      : excludeBookingIds
        ? [excludeBookingIds]
        : [];
    this.externalCache = externalCache || new Map();
    this.requestCache = requestCache || new Map();
    this._cache = new Map();
    this._availabilityProvider = null;
  }

  /**
   * A manual price is only meaningful under ADMIN_MANUAL; elsewhere it is
   * dropped. Under ADMIN_MANUAL a present value has to be a finite, non-negative
   * number — `null`/`undefined` means "no manual price, use the categories".
   */
  static _normalizeManualPrice(policy, manualPriceEur) {
    if (!checkoutPolicy.acceptsManualPrice(policy)) {
      return null;
    }
    if (manualPriceEur === null || manualPriceEur === undefined) {
      return null;
    }
    const value = Number(manualPriceEur);
    if (!Number.isFinite(value) || value < 0) {
      throw new BadRequestError("invalid_manual_price", {
        message: "Der manuelle Preis muss eine Zahl größer oder gleich 0 sein.",
        manualPriceEur,
      });
    }
    return Math.round(value * 100) / 100;
  }

  _cached(key, fn) {
    if (!this._cache.has(key)) {
      this._cache.set(key, fn());
    }
    return this._cache.get(key);
  }

  /**
   * What `load` answers, read once per `requestCache` under `key`: the
   * checkouts of one request that ask the same share one read. A failed
   * read is not kept - whoever shared it reads again on their own, as
   * they would without the cache, and later ones start a new read - so
   * the cache never changes an answer, it only saves reads.
   *
   * @param {string} key Names everything the answer depends on.
   * @param {function(): Promise<*>} load
   * @returns {Promise<*>}
   */
  async _readOncePerRequest(key, load) {
    const shared = this.requestCache.get(key);
    if (shared) {
      try {
        return await shared;
      } catch {
        return load();
      }
    }
    const read = load();
    this.requestCache.set(key, read);
    try {
      return await read;
    } catch (error) {
      if (this.requestCache.get(key) === read) {
        this.requestCache.delete(key);
      }
      throw error;
    }
  }

  /**
   * Asynchronously initializes the instance.
   *
   * When a bookable snapshot is provided it drives pricing and checks instead
   * of the stored bookable — e.g. admin-edited price categories, or callers
   * that already hold the bookable and want to skip the read. Without one the
   * bookable is loaded from the database.
   *
   * @async
   * @function init
   * @param {Object} [bookableSnapshot] - Optional bookable to use as-is.
   * @returns {Promise<void>} - A promise that resolves when the initialization is complete.
   */
  async init(bookableSnapshot = null) {
    if (bookableSnapshot) {
      this.originBookable =
        bookableSnapshot instanceof Bookable
          ? bookableSnapshot
          : new Bookable(bookableSnapshot);
    } else {
      this.originBookable = await this.getBookable();
    }
    if (!this.originBookable) {
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.BOOKABLE_NOT_FOUND,
        statusCode: 404,
        params: { bookableId: this.bookableId },
      });
    }
    this.externalProviders = await this._resolveExternalProviders();
  }

  /**
   * Resolves the external providers of the checkout: the ones the bookable
   * declares in `externalProviders`, with the tenant's application of each,
   * and - undeclared - the Pareva provider of a bookable with a Pareva
   * Anlage, since its Produkt-ID reaches the checkout through the access
   * point assignment, not through a declaration.
   * @returns {Promise<BaseCheckoutProvider[]>}
   */
  async _resolveExternalProviders() {
    const providers = await this._resolveDeclaredProviders();
    const pareva = await this._resolveParevaProvider();

    return pareva ? [...providers, pareva] : providers;
  }

  /**
   * The providers the bookable declares in `externalProviders`.
   * @returns {Promise<BaseCheckoutProvider[]>}
   */
  async _resolveDeclaredProviders() {
    const declarations = this.originBookable.externalProviders || [];

    if (!declarations.length) return [];

    const providers = [];

    for (const decl of declarations) {
      if (!providerRegistry.has(decl.provider)) {
        logger.warn(
          `Unknown external provider "${decl.provider}" on bookable ${this.bookableId}`,
        );
        continue;
      }

      if (decl.active === false) {
        continue;
      }

      const app = await this._readOncePerRequest(
        `tenantApp:${this.tenantId}:${decl.provider}`,
        () => TenantManager.getTenantAppById(this.tenantId, decl.provider),
      );

      if (!app || !app.active) {
        throw new Error(
          `Tenant ${this.tenantId} has no active app for provider "${decl.provider}"`,
        );
      }

      const client = createClient(app);

      providers.push(
        providerRegistry.resolve(decl.provider, client, {
          userID: this.checkoutId,
          bookable: this.originBookable,
          unit: decl.config,
          timeBegin: this.timeBegin,
          timeEnd: this.timeEnd,
          amount: this.amount,
          tenantId: this.tenantId,
          externalCache: this.externalCache,
        }),
      );
    }

    return providers;
  }

  /**
   * One `ParevaCheckoutProvider` over the bookable's Pareva Anlagen, when it
   * has any and the tenant's Pareva app is active - read the way the access
   * service reads the bookable's locker systems: `accessPointDetails` only
   * while `active`, the rows by id, the Pareva ones by `provider`. Without
   * an active app there is nothing to ask; the grant fails on its own then.
   * @returns {Promise<BaseCheckoutProvider|null>}
   */
  async _resolveParevaProvider() {
    const details = this.originBookable.accessPointDetails;
    const accessPointIds =
      details?.active === true ? details.accessPointIds || [] : [];

    if (!accessPointIds.length) return null;

    const rows = await AccessPointManager.getAccessPointsByIds(
      this.tenantId,
      accessPointIds.map(String),
    );
    const parevaRows = rows.filter((row) => row.provider === PAREVA);

    if (!parevaRows.length) return null;

    const app = AccessProvider.findActiveApplication(
      await this.domainTenant(),
      PAREVA,
      [ACCESS_APP_TYPE],
    );

    if (!app) return null;

    return providerRegistry.resolve(PAREVA, createClient(app), {
      userID: this.checkoutId,
      bookable: this.originBookable,
      unit: { accessPoints: parevaRows },
      timeBegin: this.timeBegin,
      timeEnd: this.timeEnd,
      amount: this.amount,
      tenantId: this.tenantId,
      externalCache: this.externalCache,
    });
  }

  /**
   * The tenant as the domain reads it, once per request.
   * @returns {Promise<Tenant|null>}
   */
  domainTenant() {
    return this._readOncePerRequest(`tenant:${this.tenantId}:domain`, () =>
      TenantManager.getTenant(this.tenantId, DOMAIN),
    );
  }

  cleanup() {
    this.user = null;
    this.tenantId = null;
    this.timeBegin = null;
    this.timeEnd = null;
    this.bookableId = null;
    this.amount = null;
    this.couponCode = null;
    this.originBookable = null;
    this.bookWithoutDiscount = null;
    this.excludeBookingIds = [];
    this._availabilityProvider = null;
    this._cache.clear();
  }

  async _getAvailabilityProvider() {
    if (!this._availabilityProvider) {
      this._availabilityProvider =
        await CheckoutDataProvider.fromCheckoutService(this);
    }

    return this._availabilityProvider;
  }

  async _availabilityParams() {
    return {
      provider: await this._getAvailabilityProvider(),
      originBookable: this.originBookable,
      amount: this.amount,
      timeBegin: this.timeBegin,
      timeEnd: this.timeEnd,
      userId: this.user,
      excludeBookingIds: this.excludeBookingIds,
    };
  }

  /**
   * The bookable as the booking snapshots it (`_bookableUsed`): without
   * its review (glossary "Prüfstatus") - a booking is read by the booker,
   * and no public DTO carries a status or a private reason.
   */
  get bookableUsed() {
    const origin = this.originBookable;
    if (!origin) {
      return origin;
    }
    const snapshot = Object.assign(
      Object.create(Object.getPrototypeOf(origin)),
      origin,
    );
    delete snapshot.review;
    return snapshot;
  }

  get hasEvent() {
    return (
      this.originBookable.type === BOOKABLE_TYPES.TICKET &&
      !!this.originBookable.eventId
    );
  }

  get ignoreAmount() {
    return (
      (this.originBookable.priceType === "per-item" &&
        this.getPriceCategory()?.fixedPrice) ||
      (this.originBookable.priceType === "per-square-meter" &&
        this.getPriceCategory()?.fixedPrice)
    );
  }

  /**
   * Whether any external provider controls pricing.
   */
  get hasExternalPricing() {
    return this.originBookable.hasExternalPricing;
  }

  /**
   * Whether any external provider controls availability.
   */
  get hasExternalAvailability() {
    return this.originBookable.hasExternalAvailability;
  }

  /**
   * Whether any external provider controls max-amount validation.
   */
  get hasExternalMaxAmount() {
    return this.originBookable.hasExternalMaxAmount;
  }

  /**
   * Whether any external provider controls booking duration.
   */
  get hasExternalBookingDuration() {
    return this.originBookable.hasExternalBookingDuration;
  }

  async bookingDiscountPercent() {
    return this._cached("bookingDiscountPercent", async () => {
      if (!this.user || this.originBookable.tenantId !== this.tenantId) {
        return 0;
      }

      const membership = await this._readOncePerRequest(
        `membership:${this.tenantId}:${this.user}`,
        () =>
          MembershipManager.getMembershipByTenantAndUserID(
            this.tenantId,
            this.user,
          ),
      );
      const userRoles = membership?.roles || [];

      return this.originBookable.getUserDiscountPercent(this.user, userRoles);
    });
  }

  async freeBookingAllowed() {
    return (await this.bookingDiscountPercent()) >= 100;
  }

  async calculateAmountBooked(bookable) {
    const provider = await this._getAvailabilityProvider();
    const { amountBooked, bookings } = await getBookedAmountForBookableWindow(
      provider,
      this.originBookable,
      bookable,
      this.timeBegin,
      this.timeEnd,
      this.excludeBookingIds,
    );

    return {
      amountBooked,
      bookings: bookings.map((booking) => ({
        id: booking.id,
        timeBegin: booking.timeBegin,
        timeEnd: booking.timeEnd,
      })),
    };
  }

  async calculateAmountBookedTicketsByParent(parentBookable) {
    const provider = await this._getAvailabilityProvider();
    const childBookables = await provider.getRelatedBookablesFor(
      parentBookable.id,
    );

    let amountBooked = 0;
    for (const childBookable of childBookables) {
      const result = await getBookedAmountForBookableWindow(
        provider,
        this.originBookable,
        childBookable,
        this.timeBegin,
        this.timeEnd,
        this.excludeBookingIds,
      );
      amountBooked += result.amountBooked;
    }

    return amountBooked;
  }

  /**
   * The origin bookable within the reach of the checkout, or null: for a
   * self-booking what the public reaches - of a tenant without a public
   * projection nothing, the same absence as an unknown bookable.
   */
  async getBookable() {
    try {
      return await BookableManager.getBookable(
        this.bookableId,
        this.tenantId,
        this.scope,
      );
    } catch (err) {
      if (err instanceof NotFoundError && err.code === "tenant_not_found") {
        return null;
      }
      throw err;
    }
  }

  /**
   * This method returns the booking duration in minutes.
   * @returns {number}
   */
  getBookingDuration(segmentStart, segmentEnd) {
    const start = segmentStart || this.timeBegin;
    const end = segmentEnd || this.timeEnd;

    if (!start || !end) {
      return 0;
    }
    return Math.round((end - start) / 60000);
  }

  /**
   * Whether a Tarif counts every started unit of its Preisart in full
   * instead of by the minute, each unit from the booking's begin: an hour
   * price with `priceCountStartedHours` counts started hours (not a
   * Tagespauschale, which holds once per booking), a day price with
   * `fixedPrice` („Angefangene Tage zählen voll“) started 24 hours.
   */
  _countsStartedUnits(priceCategory) {
    switch (this.originBookable.priceType) {
      case "per-hour":
        return (
          !!this.originBookable.priceCountStartedHours &&
          !priceCategory?.fixedPrice
        );
      case "per-day":
        return !!priceCategory?.fixedPrice;
      default:
        return false;
    }
  }

  /**
   * The booking's duration in units of its time Preisart (hours or days) as
   * a Tarif bills it: started units in full, counted by the millisecond,
   * otherwise by the minute. `null` for a Preisart without time.
   */
  getBilledUnits(priceCategory) {
    const unitMs = TIME_UNIT_MS[this.originBookable.priceType];
    if (!unitMs) {
      return null;
    }
    if (!this.timeBegin || !this.timeEnd) {
      return 0;
    }
    if (this._countsStartedUnits(priceCategory)) {
      const begin = new Date(this.timeBegin).getTime();
      const end = new Date(this.timeEnd).getTime();
      return Math.ceil((end - begin) / unitMs);
    }
    return (this.getBookingDuration() * 60000) / unitMs;
  }

  /**
   * The units a Tarif bills for one day of the booking: by the minute the
   * day's share of the booking; counting started units, those of the
   * booking that begin on that day, each in full at that day's Tarif. A
   * started unit across midnight belongs to the day it begins on.
   */
  _billedUnitsOfSegment(segment, priceCategory) {
    const unitMs = TIME_UNIT_MS[this.originBookable.priceType];
    if (!this._countsStartedUnits(priceCategory)) {
      return (
        (this.getBookingDuration(segment.start, segment.end) * 60000) / unitMs
      );
    }
    if (!this.timeBegin || !this.timeEnd) {
      return 0;
    }
    // Started unit k begins at begin + k * unitMs; count those in the day.
    const begin = new Date(this.timeBegin).getTime();
    const first = Math.max(0, Math.ceil((segment.start - begin) / unitMs));
    const last = Math.min(
      this.getBilledUnits(priceCategory),
      Math.ceil((segment.end - begin) / unitMs),
    );
    return Math.max(0, last - first);
  }

  async isTimeRelated() {
    return isTimeRelatedBookable(this.originBookable);
  }

  async _isLongRange() {
    return this.originBookable.isLongRange === true;
  }

  async priceValueAddedTax() {
    return this._cached("priceValueAddedTax", async () => {
      return (this.originBookable.priceValueAddedTax || 0) / 100;
    });
  }

  async regularPriceEur() {
    return this._cached("regularPriceEur", async () => {
      if (this.manualPriceEur !== null) {
        return this.manualPriceEur;
      }
      if (this.hasExternalPricing) {
        return await this._externalRegularPriceEur();
      }
      return await this._internalRegularPriceEur();
    });
  }

  async _externalRegularPriceEur() {
    if (this.hasExternalPricing) {
      let total = 0;
      for (const provider of this.externalProviders) {
        if (provider.handlesPricing) {
          total += await provider.getPriceEur();
        }
      }
      return Math.round(total * 100) / 100;
    }
  }

  async _internalRegularPriceEur() {
    const segments = this._splitIntoDailySegments();

    const prices = [];
    // A flat-rate category is the price of the whole booking, not of a day:
    // the segments only pick the category of each day, so one that covers
    // several days is charged once (ECCdigital/smart-city-booking-issues#37).
    const chargedFlatRateCategories = new Set();

    for (const segment of segments) {
      // Every day of the booking needs a Tarif, also one on which no started
      // unit begins and which bills nothing: a booking Fri 23:30 to Sat 00:10
      // counting started hours fails without a Tarif for Saturday, as it
      // does by the minute.
      const priceCategory = this.getPriceCategory(segment.start, segment.end);

      if (!priceCategory) {
        throw {
          checkType: CHECK_TYPES.PRICE_CATEGORY,
          available: false,
          message: `Es konnte keine passende Preiskategorie für das Objekt ${this.originBookable.title} gefunden werden.`,
        };
      }

      // A fixed price that counts no started units is a flat rate.
      const isFlatRate =
        !!priceCategory.fixedPrice && !this._countsStartedUnits(priceCategory);

      const multiplier =
        !isFlatRate && TIME_UNIT_MS[this.originBookable.priceType]
          ? this._billedUnitsOfSegment(segment, priceCategory)
          : 1;

      if (isFlatRate) {
        if (chargedFlatRateCategories.has(priceCategory)) {
          continue;
        }
        chargedFlatRateCategories.add(priceCategory);
      }

      prices.push((Number(priceCategory.priceEur) || 0) * multiplier);
    }

    let total;
    if (
      this.originBookable.priceType === "per-square-meter" ||
      this.originBookable.priceType === "per-item"
    ) {
      total = Math.max(...prices);
    } else {
      total = prices.reduce((acc, price) => acc + price, 0);
    }

    return Math.round(total * 100) / 100;
  }

  getPriceCategory(segmentStart, segmentEnd) {
    const { priceCategories, priceType } = this.originBookable;

    const start = segmentStart || this.timeBegin;
    const end = segmentEnd || this.timeEnd;

    if (priceCategories.length === 1 || (!start && !end)) {
      return priceCategories[0];
    }

    const dayBegin = new Date(start).getDay();
    const dayEnd = new Date(end).getDay();

    const bookingYear = new Date(start).getFullYear();
    const bookingDate = formatISO(new Date(start)).split("T")[0];

    const holidaysPriceCategories = priceCategories.filter(
      (pc) => pc.holidays.length > 0,
    );

    const filterdHolidayPriceCategories = [];
    const holidaysServiceCache = new Map();
    for (const pc of holidaysPriceCategories) {
      for (const holiday of pc.holidays) {
        const cacheKey = `${holiday.countryCode}-${holiday.stateCode}`;
        let hs = holidaysServiceCache.get(cacheKey);
        if (!hs) {
          hs = new HolidaysService({
            countryCode: holiday.countryCode,
            stateCode: holiday.stateCode,
          });
          holidaysServiceCache.set(cacheKey, hs);
        }
        const holidays = hs.getHolidays(bookingYear);
        const holidayDate = holidays.find((h) => h.name === holiday.name);
        if (
          holidayDate &&
          formatISO(new Date(holidayDate.date)).split("T")[0] === bookingDate
        ) {
          filterdHolidayPriceCategories.push(pc);
        }
      }
    }

    const filteredWeekdaysPriceCategories = priceCategories.filter((pc) => {
      if (dayBegin !== dayEnd) {
        return pc.weekdays.includes(dayBegin) || pc.weekdays.includes(dayEnd);
      } else {
        return pc.weekdays.includes(dayBegin);
      }
    });

    let priceCategoriesToCheck;

    if (filterdHolidayPriceCategories.length > 0) {
      priceCategoriesToCheck = filterdHolidayPriceCategories;
    } else if (filteredWeekdaysPriceCategories.length > 0) {
      priceCategoriesToCheck = filteredWeekdaysPriceCategories;
    } else {
      priceCategoriesToCheck = priceCategories.filter(
        (pc) => pc.weekdays.length === 0 && pc.holidays.length === 0,
      );
    }

    // The value a Tarif's bounds are checked against.
    let valueToCheck;
    let exactValue;
    switch (priceType) {
      case "per-hour":
      case "per-day":
        // Started units count for the Tarif that counts them.
        valueToCheck = (pc) => this.getBilledUnits(pc);
        exactValue =
          (this.getBookingDuration() * 60000) / TIME_UNIT_MS[priceType];
        break;
      case "per-item":
        valueToCheck = () => this.amount;
        break;
      case "per-square-meter":
        valueToCheck = () => this.amount;
        break;
      default:
        return null;
    }

    const noBound = (bound) => bound === null || bound === "";
    const fits = ({ interval: { start, end } }, value) =>
      (noBound(start) || start <= value) && (noBound(end) || end >= value);
    const endsOn = ({ interval: { end } }, value) =>
      !noBound(end) && end == value;
    const startsOn = ({ interval: { start } }, value) =>
      !noBound(start) && start == value;
    // A value on the bound of two Tarifs, as 2 hours between 0 to 2 and
    // 2 to 3 hours, belongs to the Tarif it ends, and a Tarif for exactly
    // that value, as 5 to 5 items, comes first. Where no Tarif ends on the
    // value, the first Tarif that takes it wins, as 1 item of 1 to 5 items
    // before a Tarif without bounds.
    const pick = (value) => {
      const fitting = priceCategoriesToCheck.filter((pc) =>
        fits(pc, value(pc)),
      );
      return (
        fitting.find(
          (pc) => endsOn(pc, value(pc)) && startsOn(pc, value(pc)),
        ) ??
        fitting.find((pc) => endsOn(pc, value(pc))) ??
        fitting[0]
      );
    };

    let category = pick(valueToCheck);
    // Counting started units must not leave a booking without the Tarif it
    // has by the minute: bounds that are no whole unit, as 0 to 2.5 hours,
    // fall between the exact and the counted duration. Then the exact one
    // picks the Tarif.
    if (!category && exactValue !== undefined) {
      category = pick(() => exactValue);
    }

    return category ?? null;
  }

  async regularGrossPriceEur() {
    return this._cached("regularGrossPriceEur", async () => {
      if (this.manualPriceEur !== null) {
        return await this._internalRegularGrossPriceEur();
      }
      if (this.hasExternalPricing) {
        return await this._externalRegularGrossPriceEur();
      }
      return await this._internalRegularGrossPriceEur();
    });
  }

  async _externalRegularGrossPriceEur() {
    let total = 0;
    for (const provider of this.externalProviders) {
      if (provider.handlesPricing) {
        total += await provider.getGrossPriceEur();
      }
    }
    return Math.round(total * 100) / 100;
  }

  async _internalRegularGrossPriceEur() {
    const price =
      (await this.regularPriceEur()) * (1 + (await this.priceValueAddedTax()));
    return Math.round(price * 100) / 100;
  }

  async _userPricesAfterCoupons() {
    return this._cached("userPricesAfterCoupons", async () => {
      let netPrice = await this.regularPriceEur();

      const discountPercent = await this.bookingDiscountPercent();
      if (discountPercent > 0 && !this.bookWithoutDiscount) {
        netPrice = Math.max(
          0,
          Math.round(netPrice * (1 - discountPercent / 100) * 100) / 100,
        );
      }

      return CouponService.applyCouponToCheckoutPrices(
        this.originBookable.enableCoupons ? this.couponCode : null,
        this.tenantId,
        netPrice,
        await this.priceValueAddedTax(),
      );
    });
  }

  async userPriceEur() {
    const { netPrice } = await this._userPricesAfterCoupons();
    return netPrice;
  }

  async userGrossPriceEur() {
    const { grossPrice } = await this._userPricesAfterCoupons();
    return grossPrice;
  }

  /**
   * The price fields of the checkout as `validateItem` (v1 and v2) and the
   * batch occupancy answer them, the prices times `multiplier`.
   *
   * @param {number} [multiplier=1] The units the price is for: the amount,
   *   or 1 where the price category ignores it (`ignoreAmount`).
   * @returns {Promise<Object>}
   */
  async priceFields(multiplier = 1) {
    return {
      regularPriceEur: (await this.regularPriceEur()) * multiplier,
      userPriceEur: (await this.userPriceEur()) * multiplier,
      regularGrossPriceEur: (await this.regularGrossPriceEur()) * multiplier,
      userGrossPriceEur: (await this.userGrossPriceEur()) * multiplier,
      freeBookingAllowed: await this.freeBookingAllowed(),
      bookingDiscountPercent: await this.bookingDiscountPercent(),
    };
  }

  async checkPermissions() {
    const provider = await this._getAvailabilityProvider();
    return runPermissionCheck({
      provider,
      originBookable: this.originBookable,
      userId: this.user,
    });
  }

  /**
   * The one availability seam: the platform's own count, unless the
   * bookable declares an external provider that replaces it (iFBS, with
   * `availability` among its `handles`), and then every narrowing provider
   * (Pareva), each of which can only refuse further. The answer is the
   * count's; a narrowing provider that refuses throws in the same shape,
   * one that cannot answer (`unknown: true`) passes.
   */
  async checkAvailability() {
    const result = this.hasExternalAvailability
      ? await this._checkExternalAvailability()
      : await runAvailabilityCheck(await this._availabilityParams());

    await this._checkNarrowingAvailability();

    return result;
  }

  /**
   * The platform's own count alone, no provider asked: what a second
   * booking of the platform changes. Passes where an external provider
   * replaces the count - there is nothing of the platform's to count.
   */
  async checkOwnAvailability() {
    if (this.hasExternalAvailability) {
      return { checkType: CHECK_TYPES.AVAILABILITY, available: true };
    }
    return runAvailabilityCheck(await this._availabilityParams());
  }

  async _checkNarrowingAvailability() {
    for (const provider of this.externalProviders) {
      if (!provider.handlesAvailability || !provider.narrowsAvailability) {
        continue;
      }

      const result = await provider.checkAvailability();

      if (result.unknown === true) continue;

      if (!result.available) {
        throw this._externalAvailabilityRefusal(result);
      }
    }
  }

  async _checkExternalAvailability() {
    for (const provider of this.externalProviders) {
      if (!provider.handlesAvailability || provider.narrowsAvailability) {
        continue;
      }

      const result = await provider.checkAvailability();

      if (!result.available) {
        throw this._externalAvailabilityRefusal(result);
      }
    }

    return {
      checkType: CHECK_TYPES.AVAILABILITY,
      available: true,
      externalSource: true,
    };
  }

  /** The `CHECK_TYPES.AVAILABILITY` refusal an external provider's answer becomes. */
  _externalAvailabilityRefusal(result) {
    return {
      checkType: CHECK_TYPES.AVAILABILITY,
      available: false,
      message:
        result.message ||
        `${this.originBookable.title} ist für den gewählten Zeitraum nicht verfügbar.`,
      externalSource: true,
      ...result,
    };
  }

  async checkParentAvailability() {
    return runParentAvailabilityCheck(await this._availabilityParams());
  }

  async checkChildBookings() {
    return runChildBookingsCheck(await this._availabilityParams());
  }

  async checkEventSeats() {
    const provider = await this._getAvailabilityProvider();
    return runEventSeatsCheck({
      provider,
      originBookable: this.originBookable,
      amount: this.amount,
    });
  }

  async checkBookingDuration() {
    const durationMinutes = this.getBookingDuration();

    if (this.hasExternalBookingDuration) {
      for (const provider of this.externalProviders) {
        if (!provider.handlesBookingDuration) continue;

        const result = await provider.checkBookingDuration(durationMinutes);

        if (!result.available) {
          throw {
            checkType: CHECK_TYPES.BOOKING_DURATION,
            bookableId: this.originBookable.id,
            title: this.originBookable.title,
            available: false,
            externalSource: true,
            message: result.message,
            ...result,
          };
        }
      }
    }

    return runBookingDurationCheck({
      originBookable: this.originBookable,
      timeBegin: this.timeBegin,
      timeEnd: this.timeEnd,
    });
  }

  async checkBlockPeriod() {
    return runBlockPeriodCheck({
      originBookable: this.originBookable,
      timeBegin: this.timeBegin,
      timeEnd: this.timeEnd,
    });
  }

  async checkTimePeriod() {
    return runTimePeriodCheck({
      originBookable: this.originBookable,
      timeBegin: this.timeBegin,
      timeEnd: this.timeEnd,
    });
  }

  async checkOpeningHours() {
    if (!(await this.isTimeRelated())) {
      return { checkType: CHECK_TYPES.OPENING_HOURS, available: true };
    }

    if (shouldSkipOpeningHoursCheck(this.originBookable)) {
      return { checkType: CHECK_TYPES.OPENING_HOURS, available: true };
    }

    const parentBookables = await BookableManager.getAncestorBookables(
      this.originBookable.id,
      this.originBookable.tenantId,
      DOMAIN,
    );

    for (const b of [this.originBookable, ...parentBookables]) {
      if (
        await OpeningHoursManager.hasOpeningHoursConflict(
          b,
          Number(this.timeBegin),
          Number(this.timeEnd),
        )
      ) {
        throw {
          checkType: CHECK_TYPES.OPENING_HOURS,
          available: false,
          message: `Die gewählte Buchungszeit liegt außerhalb der Öffnungszeiten von ${b.title}.`,
          bookings: [],
        };
      }
    }

    return { checkType: CHECK_TYPES.OPENING_HOURS, available: true };
  }

  async checkMaxBookingDate() {
    return runMaxBookingDateCheck(await this._availabilityParams());
  }

  async checkMinBookingLeadTime() {
    return runMinBookingLeadTimeCheck(await this._availabilityParams());
  }

  async checkTimeInPast() {
    return runTimeInPastCheck({
      originBookable: this.originBookable,
      timeBegin: this.timeBegin,
    });
  }

  async checkEventDate() {
    const provider = await this._getAvailabilityProvider();
    return runEventDateCheck({
      provider,
      originBookable: this.originBookable,
    });
  }

  async checkMaxAmount() {
    // The bookable's own maximum per booking and an external provider's
    // maximum both apply; the capacity itself is the availability check's.
    this._checkMaxAmountPerBooking();
    if (this.hasExternalMaxAmount) {
      return await this._checkExternalMaxAmount();
    }
    return {
      checkType: CHECK_TYPES.MAX_AMOUNT,
      available: true,
    };
  }

  _checkMaxAmountPerBooking() {
    const max = this.originBookable.maxAmountPerBooking;
    if (!max || this.amountInBooking <= max) return;

    const unit =
      this.originBookable.priceType === PRICE_TYPES.PER_SQUARE_METER
        ? "m²"
        : "Stück";
    throw {
      checkType: CHECK_TYPES.MAX_AMOUNT,
      reason: CHECKOUT_REASONS.MAX_AMOUNT_PER_BOOKING_EXCEEDED,
      available: false,
      message: `Von ${this.originBookable.title} können höchstens ${max} ${unit} je Buchung gebucht werden.`,
      maxAmountPerBooking: max,
      bookableId: this.originBookable.id,
      title: this.originBookable.title,
    };
  }

  async _checkExternalMaxAmount() {
    for (const provider of this.externalProviders) {
      if (!provider.handlesMaxAmount) continue;

      const result = await provider.checkMaxAmount(this.amount);

      if (!result.available) {
        throw {
          checkType: CHECK_TYPES.MAX_AMOUNT,
          available: false,
          message:
            result.message ||
            `Die gewünschte Stückzahl (${this.amount}) ist für ${this.originBookable.title} nicht zulässig.`,
          externalSource: true,
          ...result,
        };
      }
    }

    return {
      checkType: CHECK_TYPES.MAX_AMOUNT,
      available: true,
      externalSource: true,
    };
  }

  async checkAll(stopOnFirstError = true) {
    // Under ADMIN_MANUAL nothing is checked (capacity/overlap included) —
    // saves never hard-fail; the validate endpoints give informational
    // availability.
    if (!checkoutPolicy.runsChecks(this.policy)) {
      return true;
    }

    if (stopOnFirstError) {
      const results = await Promise.all([
        this.checkPermissions(),
        this.checkOpeningHours(),
        this.checkMaxAmount(),
        this.checkBlockPeriod(),
        this.checkTimePeriod(),
        this.checkBookingDuration(),
        this.checkAvailability(),
        this.checkEventDate(),
        this.checkEventSeats(),
        this.checkParentAvailability(),
        this.checkChildBookings(),
        this.checkMaxBookingDate(),
        this.checkMinBookingLeadTime(),
      ]);
      // Last, so a validation names a conflict first: the staff's booking
      // form validates a backwards booking over this validation, for
      // information only (ECCdigital/tickets#188).
      results.push(await this.checkTimeInPast());
      return results;
    }

    return await Promise.allSettled([
      this.checkPermissions(),
      this.checkMaxAmount(),
      this.checkOpeningHours(),
      this.checkBlockPeriod(),
      this.checkTimePeriod(),
      this.checkBookingDuration(),
      this.checkAvailability(),
      this.checkEventDate(),
      this.checkEventSeats(),
      this.checkParentAvailability(),
      this.checkChildBookings(),
      this.checkMaxBookingDate(),
      this.checkMinBookingLeadTime(),
      this.checkTimeInPast(),
    ]);
  }

  _splitIntoDailySegments() {
    const segments = [];
    let cursor = new Date(this.timeBegin);

    while (cursor < this.timeEnd) {
      const nextMidnight = new Date(cursor);
      nextMidnight.setHours(24, 0, 0, 0);

      segments.push({
        start: new Date(cursor).getTime(),
        end:
          this.timeEnd < nextMidnight
            ? new Date(this.timeEnd).getTime()
            : nextMidnight.getTime(),
      });

      cursor = nextMidnight;
    }

    return segments.length > 0
      ? segments
      : [{ start: this.timeBegin, end: this.timeEnd }];
  }

  _weekdayNumber(date) {
    const d = date.getDay();
    return d === 0 ? 7 : d;
  }
}

module.exports = {
  ItemCheckoutService,
  CheckoutPermissions,
  CHECK_TYPES,
};

/**
 * The checkout's hand-over to the booking lifecycle (spec part 1, section
 * 5 and 6; glossary "Aufnahme", "Änderung"): the checkout prepares a
 * booking under its policy, validates it, decides the state it starts in
 * and stores it - then the lifecycle takes over. A new booking is admitted
 * (`bookingLifecycle.admit`, the group `groupBookingLifecycle.admit`);
 * where the admission aborts, the booking is deleted and the coupon given
 * back, so the booking never existed for the customer. An updated booking
 * runs the plan of `update-plan.js`: the amendment, then the transitions
 * the flags of the form ask for, each atomic for itself.
 */

const { randomInt } = require("crypto");
const createComponentLogger = require("../../../middleware/logger");
const { v4: uuidV4 } = require("uuid");
const BookingManager = require("../../data-managers/booking-manager");
const GroupBookingManager = require("../../data-managers/group-booking-manager");
const CouponService = require("../coupon-service");
const PaymentUtils = require("../../utilities/payment-utils");
const {
  needsPayment,
  needsGroupPayment,
} = require("../payment/immediate-payment");
const { BookableManager } = require("../../data-managers/bookable-manager");
const { Booking } = require("../../entities/booking/booking");
const { GroupBooking } = require("../../entities/groupBooking/groupBooking");
const { BundleCheckoutService } = require("./bundle-checkout-service");
const checkoutPolicy = require("./checkout-policy");
const { CheckoutPolicy } = checkoutPolicy;
const { BookedVia, bookedViaOf } = require("./booked-via");
const { isBusinessOf } = require("./business-booking");
const {
  keepBookedUploadFields,
} = require("../customer-upload/customer-upload-state");
const { CustomFieldService } = require("../custom-field/custom-field-service");
const BlacklistService = require("../blacklist/blacklist-service");
const InstanceManager = require("../../data-managers/instance-manager");
const { parseEmails } = require("../../utilities/mail-utils");
const { CheckoutError } = require("../../../errors/CheckoutError");
const {
  CUSTOMER_UPLOAD_REVIEW,
} = require("../../schemas/customerUploadReferenceSchema");
const { CHECKOUT_REASONS } = require("./checkout-reasons");
const { findReinstatementConflicts } = require("./reinstatement-conflicts");
const { CHECK_TYPES } = require("../../availability/checkout-check-types");
const {
  checkoutContext,
  logCheckoutCompleted,
  logCheckoutRefused,
} = require("./checkout-log");
const {
  BadRequestError,
  BaseError,
  ForbiddenError,
  NotFoundError,
} = require("../../../errors/BaseError");
const {
  primaryEmailFromMail,
  resolveCheckoutId,
  resolveCheckoutItems,
} = require("../../utilities/checkout-utils");
const {
  bookingLifecycle,
  groupBookingLifecycle,
  LifecycleError,
  TRANSITION,
  TRIGGER,
} = require("../booking-lifecycle");
const {
  carriesFlags,
  normalizeFlags,
} = require("../booking-lifecycle/booking-state");
const { planUpdate } = require("../booking-lifecycle/update-plan");
const BookingService = require("./booking-service");
const { DOMAIN, PUBLIC } = require("../authorization/reach");
const {
  CustomerUploadService,
  CUSTOMER_UPLOAD_REASONS,
} = require("../customer-upload/customer-upload-service");

const logger = createComponentLogger("booking-checkout");

/** Who admits a booking: the administration under its policy, else the customer. */
function triggerOf(policy) {
  return checkoutPolicy.acceptsAdminOverrides(policy)
    ? TRIGGER.ADMIN
    : TRIGGER.CUSTOMER;
}

/** What made an admission abort: the cause of the lifecycle's error. */
function causeOf(err) {
  return err instanceof LifecycleError ? err.cause : err;
}

async function resolveCheckoutCustomFieldValues({
  tenantId,
  bookableItems,
  customFieldValues,
}) {
  const values = Array.isArray(customFieldValues) ? customFieldValues : [];

  const { instanceFields, tenantFields } =
    await BookableManager.getCustomFieldDefinitions(tenantId);

  const bookableIds = [
    ...new Set(bookableItems.map((item) => item.bookableId)),
  ];
  const bookables = await Promise.all(
    bookableIds.map((id) => BookableManager.getBookable(id, tenantId, DOMAIN)),
  );

  const bookableFields = bookables.flatMap(
    (bookable) => bookable?.customFieldDefinitions || [],
  );

  const mergedDefinitions = CustomFieldService.mergeDefinitions({
    instanceFields,
    tenantFields,
    bookableFields,
  });

  const checkoutDefinitions =
    CustomFieldService.filterCheckoutDefinitions(mergedDefinitions);

  if (checkoutDefinitions.length === 0 && values.length === 0) {
    return [];
  }

  const { valid, errors } = CustomFieldService.validateValues(
    checkoutDefinitions,
    values,
  );

  if (!valid) {
    throw new CheckoutError({
      reason: CHECKOUT_REASONS.CUSTOM_FIELDS_INVALID,
      statusCode: 400,
      params: { errors },
    });
  }

  return values;
}

async function assertInvoicePermission(
  tenantId,
  user,
  paymentProvider,
  policy,
) {
  if (
    paymentProvider?.toLowerCase() === "invoice" &&
    checkoutPolicy.requiresInvoicePermission(policy)
  ) {
    const isPermitted = await PaymentUtils.checkInvoicePermission(
      tenantId,
      user?.id,
    );
    if (!isPermitted) {
      throw new ForbiddenError("invoice_payment_not_permitted", {
        message: "Sie sind nicht berechtigt, per Rechnung zu bezahlen.",
      });
    }
  }
}

/**
 * Whether a booking to be paid at once can be paid with the provider: one
 * the backend knows, active at the tenant. The administration's manual
 * booking is not asked, it starts no payment.
 *
 * @param {{ tenantId: string, paymentProvider?: string, policy: string }} params
 * @returns {Promise<boolean>}
 */
async function isPaymentProviderUsable({ tenantId, paymentProvider, policy }) {
  return (
    !checkoutPolicy.requiresAvailablePaymentProvider(policy) ||
    (await PaymentUtils.isPaymentProviderAvailable(tenantId, paymentProvider))
  );
}

/**
 * The refusal of a checkout to be paid at once whose provider is not
 * available (ECCdigital/tickets#1731), raised before anything is stored:
 * stored, the booking would occupy the period unpaid, and the customer
 * could not book it with another provider. A series found to be paid at
 * once only after its members are stored takes them back first
 * (ECCdigital/tickets#1779); `bookingIds` names those that stay stored,
 * as a removal failed.
 *
 * @param {string} [paymentProvider]
 * @param {string[]} [remainingBookingIds] - Members the rollback could not
 *   remove.
 */
function paymentProviderUnavailable(paymentProvider, remainingBookingIds = []) {
  return new CheckoutError({
    reason: CHECKOUT_REASONS.PAYMENT_PROVIDER_UNAVAILABLE,
    params: {
      paymentProvider: paymentProvider || null,
      ...(remainingBookingIds.length > 0 && {
        bookingIds: remainingBookingIds,
      }),
    },
  });
}

/**
 * A self-booking of an offer behind a login (`requiresLogin`) needs a
 * signed-in customer (ECCdigital/tickets#123): without one the checkout
 * refuses with 401 and `checkout.login_required`, as the pre-check names
 * it, before anything is stored - whether or not the offer names permitted
 * users or roles, and for a mandatory add-on behind a login too. The offers are read as the public, as the checks read
 * them: one the public cannot reach is left to the checks, which refuse it
 * as not there. The administration's manual booking is not asked.
 *
 * @param {{ tenantId: string, user?: Object, bookableItems: Object[], policy: string }} params
 * @returns {Promise<void>}
 * @throws {CheckoutError} `checkout.login_required` with status 401
 */
async function assertSignedInWhereRequired({
  tenantId,
  user,
  bookableItems,
  policy,
}) {
  if (!checkoutPolicy.runsChecks(policy) || user?.id) {
    return;
  }

  const requested = (bookableItems || []).filter((item) => item?.bookableId);
  if (requested.length === 0) {
    return;
  }
  // The cart as the checkout books it: with the mandatory add-ons.
  const items = await resolveCheckoutItems(requested, tenantId);
  const ids = [...new Set(items.map((item) => item.bookableId))];

  // A tenant without a public projection reaches nothing either.
  const bookables = await BookableManager.getBookablesByIds(
    tenantId,
    ids,
    PUBLIC,
  ).catch((err) => {
    if (err instanceof BaseError && err.code === "tenant_not_found") {
      return [];
    }
    throw err;
  });
  if (bookables.some((bookable) => bookable.requiresLogin)) {
    throw new CheckoutError({
      reason: CHECKOUT_REASONS.LOGIN_REQUIRED,
      statusCode: 401,
      checkType: "permissions",
    });
  }
}

/**
 * A checkout names at least one bookable (ECCdigital/tickets#1767): a
 * body without a list of them, or with none that names its `bookableId`,
 * is refused before anything else is asked - as the group checkout does.
 *
 * @param {*} bookableItems The `bookableItems` of the request
 * @throws {CheckoutError} `checkout.invalid_bookable_items` with status 400
 */
function assertBookableItemsNamed(bookableItems) {
  if (
    Array.isArray(bookableItems) &&
    bookableItems.some((item) => item?.bookableId)
  ) {
    return;
  }
  throw new CheckoutError({
    reason: CHECKOUT_REASONS.INVALID_BOOKABLE_ITEMS,
    statusCode: 400,
  });
}

/**
 * A self-booking refuses an address on the blacklist (glossary
 * „Blacklist“): each address of `mail` is asked
 * for itself, and one hit refuses the whole booking - before anything is
 * stored and before any payment. The answer names no entry and no reason,
 * only the instance's `mailAddress` to write to with questions (empty
 * where the instance has none). The administration's manual booking is
 * not asked.
 *
 * @param {{ mail?: string, policy: string }} params
 * @returns {Promise<void>}
 * @throws {CheckoutError} `checkout.address_blacklisted`
 */
async function assertNoAddressBlacklisted({ mail, policy }) {
  if (!checkoutPolicy.runsChecks(policy)) {
    return;
  }

  for (const address of parseEmails(mail)) {
    if (await BlacklistService.match(address)) {
      const instance = await InstanceManager.getInstance();
      throw new CheckoutError({
        reason: CHECKOUT_REASONS.ADDRESS_BLACKLISTED,
        params: { mailAddress: instance?.mailAddress || "" },
      });
    }
  }
}

/**
 * The booking of an attempt as the checkout stores it (`createBooking`):
 * prepared under the policy, with its price and the state it starts in, not
 * validated yet. Nothing is stored here.
 *
 * @param {{ tenantId: string, user?: Object, bookingAttempt: Object, policy?: string, checkoutId?: string }} params
 * @returns {Promise<Booking>} The booking as prepared
 */
async function prepareBooking({
  tenantId,
  user,
  bookingAttempt,
  policy = CheckoutPolicy.SELF_SERVICE,
  checkoutId: providedCheckoutId,
}) {
  checkoutPolicy.assertCheckoutPolicy(policy);

  const {
    timeBegin,
    timeEnd,
    bookableItems,
    couponCode,
    name,
    company,
    isBusiness,
    street,
    zipCode,
    location,
    mail,
    phone,
    comment,
    attachmentStatus,
    paymentProvider,
    status,
    isCommitted,
    isPayed,
    isRejected,
    paymentMethod,
    timePaid,
    bookWithoutDiscount,
    customFieldValues: rawCustomFieldValues,
    cancellationPolicy,
  } = bookingAttempt;

  await assertNoAddressBlacklisted({ mail, policy });

  const customFieldValues = await resolveCheckoutCustomFieldValues({
    tenantId,
    bookableItems,
    customFieldValues: rawCustomFieldValues,
  });

  const checkoutItems = checkoutPolicy.resolvesMandatoryAddons(policy)
    ? await resolveCheckoutItems(bookableItems, tenantId)
    : bookableItems;

  // The administration names the state the booking starts in as `status`
  // (booking strand ticket 1), or in the older form of the three flags;
  // `initialStatus` reads them. The payment of a booking born confirmed
  // is what the form says.
  const manual = checkoutPolicy.acceptsAdminOverrides(policy);
  const adminOverrides = manual
    ? {
        internalComments: bookingAttempt.internalComments || "",
        rejectionReason: bookingAttempt.rejectionReason || "",
        status,
        isCommitted: Boolean(isCommitted),
        isPayed: Boolean(isPayed),
        isRejected: Boolean(isRejected),
        paymentMethod,
        cancellationPolicy,
      }
    : undefined;

  const bundleCheckoutService = new BundleCheckoutService(
    {
      user: user?.id,
      tenant: tenantId,
      timeBegin,
      timeEnd,
      timePaid: manual ? timePaid : undefined,
      bookableItems: checkoutItems,
      couponCode,
      name,
      company,
      street,
      zipCode,
      location,
      email: mail,
      phone,
      comment,
      attachmentStatus,
      paymentProvider,
      bookWithoutDiscount,
      checkoutId: providedCheckoutId,
      customFieldValues,
    },
    policy,
    adminOverrides,
  );

  let booking = await bundleCheckoutService.prepareBooking();

  if (!(booking instanceof Booking)) {
    booking = new Booking(booking);
  }

  // The Buchungsweg is set here and nowhere else (GLOSSARY.md), from the
  // policy and the sign-in; a value the client sends is never read.
  booking.bookedVia = bookedViaOf(policy, user);
  // Private or business: the booker's answer, else read off the company.
  booking.isBusiness = isBusinessOf(isBusiness, company);

  return booking;
}

/**
 * The checkout up to the store write (spec part 1, 5.1): the booking is
 * prepared under the policy, validated, stored in its initial state and
 * the coupon consumed. No effect of the lifecycle runs here; the caller
 * admits the booking. With `simulate`, nothing is stored.
 *
 * With `customerUploadFiles` the booking person's own checkout hands in the
 * files of the upload fields "in the checkout":
 * they pass every check before anything is stored, their references go
 * into the booking with its store write, and where that write fails the
 * files go again - booking and customer uploads come about together or
 * not at all.
 *
 * A manual booking carries the files the staff hands in instead
 * (`staffUploadFiles`), for any of its upload fields, none required.
 *
 * Where the booking is to be paid at once, its payment provider has to be
 * available. A member of a group is paid with the group (`paidWithGroup`),
 * which asks for all its members before the first is stored.
 *
 * @param {{ tenantId: string, user?: Object, bookingAttempt: Object, simulate: boolean, policy?: string, checkoutId?: string, customerUploadFiles?: Array<{fieldId: string, file: Object}>|null, staffUploadFiles?: Array<{fieldId: string, file: Object}>|null, paidWithGroup?: boolean }} params
 * @returns {Promise<Booking>} The booking as prepared
 */
async function createBooking({
  tenantId,
  user,
  bookingAttempt,
  simulate,
  policy = CheckoutPolicy.SELF_SERVICE,
  checkoutId,
  customerUploadFiles = null,
  staffUploadFiles = null,
  paidWithGroup = false,
}) {
  const booking = await prepareBooking({
    tenantId,
    user,
    bookingAttempt,
    policy,
    checkoutId,
  });
  const { paymentProvider } = booking;

  if (
    simulate === false &&
    !paidWithGroup &&
    needsPayment(booking) &&
    !(await isPaymentProviderUsable({ tenantId, paymentProvider, policy }))
  ) {
    throw paymentProviderUnavailable(paymentProvider);
  }
  booking.validate();
  await assertInvoicePermission(tenantId, user, paymentProvider, policy);

  if (simulate === false) {
    const references =
      customerUploadFiles !== null
        ? await acceptCustomerUploads(booking, customerUploadFiles, user)
        : staffUploadFiles?.length
          ? await asCheckoutRefusal(() =>
              CustomerUploadService.acceptByStaff({
                booking,
                files: staffUploadFiles,
                uploadedBy: user?.id ?? null,
              }),
            )
          : [];
    booking.customerUploads = references;
    try {
      await BookingManager.storeBooking(booking);
    } catch (err) {
      await CustomerUploadService.releaseAll(tenantId, booking.id, references);
      throw err;
    }
    if (checkoutPolicy.runsChecks(policy)) {
      await assertStoredWithoutCollision(tenantId, booking);
    }
    await CouponService.incrementCouponUsage(booking.couponCode, tenantId);
  }
  return booking;
}

/**
 * The capacity checks once more, for the booking as stored
 * (AD-12). The checks and the write of a checkout are two
 * steps: two checkouts that both read a slot as free before either wrote
 * would both book it. Written first and counted second, each of the two
 * sees the other - the one that stored later at the least - and a booking
 * that now shares its room with one too many is taken back and refused as
 * unavailable. Where both stored before either counted, both are refused:
 * a slot is never booked twice, and at most one of the two holds it.
 *
 * The same reading as before a reinstatement
 * (`findReinstatementConflicts`): the booking itself left out of the
 * counts, its bookable, parents and dependents asked. No external provider
 * is asked a second time: only the platform's own count can have changed
 * by a booking of the platform.
 *
 * Several positions of one bookable are counted as one with their amounts
 * together: the booking is left out as a whole, so each position on its
 * own would leave out the amount of the others.
 *
 * Where the count itself fails, whether the slot is shared is unknown: the
 * checkout fails, so the booking is taken back as well and holds no slot.
 *
 * @param {string} tenantId
 * @param {Booking} booking The booking as stored; its coupon not counted yet
 * @throws {CheckoutError} `checkout.bookable_unavailable`, the booking
 *   removed and its customer uploads released
 * @throws {Error} What made the count fail, the booking taken back likewise
 */
async function assertStoredWithoutCollision(tenantId, booking) {
  let conflicts;
  try {
    conflicts = await findReinstatementConflicts(
      {
        id: booking.id,
        tenantId,
        timeBegin: booking.timeBegin,
        timeEnd: booking.timeEnd,
        bookableItems: amountsPerBookable(booking.bookableItems),
      },
      { askProviders: false },
    );
  } catch (err) {
    await takeBackUncounted(
      tenantId,
      booking,
      "its slot could not be counted again",
    );
    throw err;
  }
  if (conflicts.length === 0) {
    return;
  }

  await takeBackUncounted(
    tenantId,
    booking,
    "its slot was booked at the same time",
  );

  const [{ bookableId, title }] = conflicts;
  throw new CheckoutError({
    reason: CHECKOUT_REASONS.BOOKABLE_UNAVAILABLE,
    checkType: CHECK_TYPES.AVAILABILITY,
    params: { bookableId, title, bookedAtTheSameTime: true },
  });
}

/**
 * The positions of a booking with one entry per bookable, the amounts of
 * several positions of the same bookable together.
 *
 * @param {Array<{ bookableId: string, amount: number }>} [items]
 * @returns {Array<{ bookableId: string, amount: number }>}
 */
function amountsPerBookable(items = []) {
  const amounts = new Map();
  for (const { bookableId, amount } of items) {
    amounts.set(
      bookableId,
      (amounts.get(bookableId) || 0) + (Number(amount) || 1),
    );
  }
  return [...amounts].map(([bookableId, amount]) => ({ bookableId, amount }));
}

/**
 * Takes a stored booking back whose coupon is not counted yet: the booking
 * is removed, then its customer uploads are released; the coupon stays as it
 * is. Where the booking cannot be removed it still names its uploads, so
 * they stay with it. A step that fails writes the error line
 * `booking.rollback`; the booking is logged as taken back only where it was
 * removed.
 *
 * @param {string} tenantId
 * @param {Booking} booking
 * @param {string} why For the log line
 */
async function takeBackUncounted(tenantId, booking, why) {
  const attempt = async (what, step) => {
    try {
      await step();
      return true;
    } catch (err) {
      logger.error(
        {
          err,
          logEvent: "booking.rollback",
          tenantId,
          bookingId: booking.id,
          rollbackStep: what,
        },
        `${tenantId} -- taking back the ${what} failed for booking ${booking.id}: ${err.message}`,
      );
      return false;
    }
  };

  const removed = await attempt("booking", () =>
    BookingManager.removeBooking(booking.id, tenantId),
  );
  if (!removed) return;
  await attempt("customer uploads", () =>
    CustomerUploadService.releaseAll(
      tenantId,
      booking.id,
      booking.customerUploads,
    ),
  );
  logger.info(`${tenantId} -- booking ${booking.id} taken back: ${why}`);
}

/**
 * The files the staff handed in with a manual booking, accepted in their
 * name as a check would: a sensitive one loses its file at once. Accepting
 * sends no mail. Only whoever may check proofs (`reviewCustomerUpload`)
 * accepts them so; for anyone else they wait for their check as a
 * customer's would.
 */
async function acceptStaffUploads(tenantId, booking, user) {
  // Late: the check reaches back into the services of the checkout.
  const {
    CustomerUploadReview,
  } = require("../customer-upload/customer-upload-review");
  const references = booking.customerUploads || [];
  if (references.length === 0) {
    return;
  }
  const { loadPrincipal, decide, REACH } = require("../authorization");
  const principal = await loadPrincipal(user?.id, tenantId);
  if (decide(principal, "booking", "reviewCustomerUpload") !== REACH.ANY) {
    return;
  }
  for (const reference of references) {
    await CustomerUploadReview.review({
      tenantId,
      bookingId: booking.id,
      fieldId: reference.fieldId,
      mediaId: reference.mediaId,
      result: CUSTOMER_UPLOAD_REVIEW.ACCEPTED,
      reason: "",
      alsoFor: [],
      user,
    });
  }
}

/**
 * The customer uploads of a checkout, a refusal as the checkout's own
 * reason: a missing required field, or a refused file with the code of the
 * one place of acceptance and its field in `params`.
 *
 * @returns {Promise<Object[]>} The references for the booking
 */
async function acceptCustomerUploads(booking, files, user) {
  return asCheckoutRefusal(() =>
    CustomerUploadService.acceptAtCheckout({
      booking,
      files,
      uploadedBy: user?.id ?? null,
    }),
  );
}

/**
 * A refusal of the customer uploads of a checkout as the checkout's own
 * reason; any other error as it is.
 */
async function asCheckoutRefusal(accept) {
  try {
    return await accept();
  } catch (err) {
    if (!(err instanceof BaseError) || !isCustomerUploadCode(err.code)) {
      throw err;
    }
    throw new CheckoutError({
      reason:
        err.code === CUSTOMER_UPLOAD_REASONS.REQUIRED_MISSING
          ? CHECKOUT_REASONS.CUSTOMER_UPLOAD_REQUIRED
          : CHECKOUT_REASONS.CUSTOMER_UPLOAD_REFUSED,
      statusCode: err.statusCode,
      params: { code: err.code, ...err.params },
    });
  }
}

const isCustomerUploadCode = (code) =>
  Object.values(CUSTOMER_UPLOAD_REASONS).includes(code);

/**
 * Takes a stored booking back after an admission that aborted: the
 * booking is removed, its coupon given back, the customer uploads of its
 * checkout deleted. A step that fails writes the error line
 * `booking.rollback` with the step; the admission's error is the one the
 * caller sees.
 *
 * @returns {Promise<boolean>} Whether the booking itself is gone - false
 *   where it stays stored and still occupies its period.
 */
async function rollback(tenantId, booking) {
  // Each step on its own: a coupon that cannot be given back keeps no
  // proof of a booking that is gone.
  const steps = [
    ["booking", () => BookingManager.removeBooking(booking.id, tenantId)],
    [
      "coupon",
      () => CouponService.decrementCouponUsage(booking.couponCode, tenantId),
    ],
    [
      "customer uploads",
      () =>
        CustomerUploadService.releaseAll(
          tenantId,
          booking.id,
          booking.customerUploads,
        ),
    ],
  ];
  let removed = true;
  for (const [what, step] of steps) {
    try {
      await step();
    } catch (rollbackErr) {
      if (what === "booking") removed = false;
      logger.error(
        {
          err: rollbackErr,
          logEvent: "booking.rollback",
          tenantId,
          bookingId: booking.id,
          rollbackStep: what,
        },
        `${tenantId} -- rollback of the ${what} failed for booking ${booking.id}: ${rollbackErr.message}`,
      );
    }
  }
  logger.info(
    `${tenantId} -- booking ${booking.id} rolled back after its admission aborted`,
  );
  return removed;
}

/**
 * The checkout of a single booking (spec part 1, 5.1): stored, then
 * admitted to the lifecycle with the effects of its initial state. Where
 * the admission aborts - the compartments could not be held - the booking
 * is deleted, the coupon given back and what caused the abort thrown.
 *
 * The booking person's own checkout (self-service) carries the files of
 * the upload fields "in the checkout"; without
 * them a required one of those fields refuses the checkout. A booking the
 * staff makes asks for none: the files the staff hands in with it count as
 * checked by them - accepted once the booking is admitted, after its mails,
 * which so name them as handed in, not as missing.
 *
 * @param {{ tenantId: string, user?: Object, bookingAttempt: Object, simulate: boolean, policy?: string, checkoutId?: string, customerUploadFiles?: Array<{fieldId: string, file: Object}> }} params
 * @returns {Promise<Booking>} The booking as stored after the admission
 */
async function createSingleBooking({
  tenantId,
  user,
  bookingAttempt,
  simulate,
  policy = CheckoutPolicy.SELF_SERVICE,
  checkoutId,
  customerUploadFiles = [],
}) {
  const checkout = checkoutContext({
    tenantId,
    checkoutId,
    simulate: Boolean(simulate),
    bookableId: bookingAttempt?.bookableItems?.[0]?.bookableId,
    user,
    mail: bookingAttempt?.mail,
    policy,
  });

  let booking;
  try {
    assertBookableItemsNamed(bookingAttempt?.bookableItems);

    await assertSignedInWhereRequired({
      tenantId,
      user,
      bookableItems: bookingAttempt?.bookableItems,
      policy,
    });

    booking = await createBooking({
      tenantId,
      user,
      bookingAttempt,
      simulate,
      policy,
      checkoutId,
      customerUploadFiles: checkoutPolicy.runsChecks(policy)
        ? customerUploadFiles
        : null,
      staffUploadFiles: checkoutPolicy.runsChecks(policy)
        ? null
        : customerUploadFiles,
    });

    if (!simulate) {
      await admitSingleBooking(tenantId, booking, policy, user);
    }
  } catch (err) {
    logCheckoutRefused(checkout, err);
    throw err;
  }

  // What fails after the admission is no refusal of the checkout.
  logCheckoutCompleted(checkout, [booking]);

  if (simulate) {
    return booking;
  }

  if (!checkoutPolicy.runsChecks(policy)) {
    await acceptStaffUploads(tenantId, booking, user);
  }

  return await BookingManager.getBooking(booking.id, tenantId, DOMAIN);
}

/**
 * Admits a stored booking to the lifecycle; where the admission aborts,
 * the booking is rolled back and what caused the abort thrown.
 */
async function admitSingleBooking(tenantId, booking, policy, user) {
  try {
    await bookingLifecycle.admit(tenantId, booking.id, {
      trigger: triggerOf(policy),
      actorId: user?.id,
    });
  } catch (err) {
    await rollback(tenantId, booking);
    throw causeOf(err);
  }
}

async function generateGroupBookingReference(
  tenantId,
  length = 8,
  chunkLength = 4,
  possible = "ABCDEFGHJKMNPQRSTUXY",
  ensureUnique = true,
  retryCount = 10,
) {
  if (ensureUnique && retryCount <= 0) {
    throw new BaseError("booking_reference_generation_failed", {
      message:
        "Failed to generate unique booking reference after multiple attempts",
    });
  }

  let text = "";
  for (let i = 0; i < length; i++) {
    text += possible.charAt(randomInt(possible.length));
  }

  for (let i = chunkLength; i < text.length; i += chunkLength + 1) {
    text = text.slice(0, i) + "-" + text.slice(i);
  }

  text = `G-${text}`;

  if (ensureUnique) {
    const existingGroupBooking = await GroupBookingManager.getGroupBooking(
      tenantId,
      text,
      false,
      DOMAIN,
    );
    if (existingGroupBooking?.id) {
      return await generateGroupBookingReference(
        tenantId,
        length,
        chunkLength,
        possible,
        ensureUnique,
        retryCount - 1,
      );
    }
  }

  return text;
}

/**
 * The checkout of a group booking (spec part 1, 5.1 and 7): the members
 * are stored one by one in the state the checkout chose, the group over
 * them, then the group is admitted with the effects of that state. Where
 * the admission aborts - a hold failed, or the members start in different
 * states, which the group's guard refuses - every member and the group are
 * deleted, the coupons given back and what caused the abort thrown.
 *
 * The booking person's own checkout (self-service) carries the files of
 * the upload fields "in the checkout", each for
 * the bookings of the group and the field of each the customer chose
 * (`customerUploadTargets` by the key of the file, see
 * `CustomerUploadService.checkAtGroupCheckout`). Every file passes every
 * check before the first member is stored, and a required field of a
 * member without a file refuses the checkout. Once the members are stored
 * each file becomes one medium for all its bookings, before the group is
 * admitted; where that fails, the members go again. A booking the staff
 * makes asks for none.
 *
 * One line `checkout.complete` stands for the checkout (`checkout-log.js`):
 * `ok` for every member, or the refusal, a refused window with its index
 * among `bookingAttempts`.
 *
 * @param {{ tenantId: string, user?: Object, contactData: Object, bookingAttempts: Object[], paymentProvider: string, simulate: boolean, policy?: string, checkoutId?: string, customerUploadFiles?: Array<{key: string, file: Object}>, customerUploadTargets?: Object }} params
 * @returns {Promise<GroupBooking>} The group with its members as stored after the admission; under `simulate` the group it would book, unstored, with the computed members
 */
async function createGroupBooking(params) {
  const {
    tenantId,
    user,
    contactData,
    bookingAttempts,
    simulate,
    policy = CheckoutPolicy.SELF_SERVICE,
    checkoutId = uuidV4(),
  } = params;
  const checkout = checkoutContext({
    tenantId,
    checkoutId,
    simulate: Boolean(simulate),
    bookableId: Array.isArray(bookingAttempts)
      ? bookingAttempts[0]?.bookableItems?.[0]?.bookableId
      : undefined,
    user,
    mail: contactData?.mail,
    policy,
  });

  let group;
  try {
    group = await bookGroup({ ...params, policy }, checkout);
  } catch (err) {
    logCheckoutRefused(checkout, err);
    throw err;
  }

  // What fails after the admission is no refusal of the checkout.
  logCheckoutCompleted(
    checkout,
    group.bookings,
    simulate ? undefined : group.groupBooking.id,
  );

  if (simulate) {
    return group.groupBooking;
  }
  return await GroupBookingManager.getGroupBooking(
    tenantId,
    group.groupBooking.id,
    true,
    DOMAIN,
  );
}

/**
 * The group checkout up to the admission: answers the group and its
 * members, the group stored and admitted - under `simulate` unstored, with
 * the computed members. A refused window is logged with its index here.
 */
async function bookGroup(
  {
    tenantId,
    user,
    contactData,
    bookingAttempts,
    paymentProvider,
    simulate,
    policy,
    customerUploadFiles = [],
    customerUploadTargets = {},
  },
  checkout,
) {
  if (!Array.isArray(bookingAttempts) || bookingAttempts.length === 0) {
    throw new BadRequestError("missing_booking_attempts");
  }

  const sortedBookingAttempts = [...bookingAttempts].sort(
    (a, b) => Number(a.timeBegin) - Number(b.timeBegin),
  );

  // Every attempt before the first is stored: a later one refused here
  // would leave the earlier ones behind.
  await assertSignedInWhereRequired({
    tenantId,
    user,
    bookableItems: sortedBookingAttempts.flatMap(
      (attempt) => attempt?.bookableItems || [],
    ),
    policy,
  });

  for (const bookingAttempt of sortedBookingAttempts) {
    bookingAttempt.mail = contactData.mail;
    bookingAttempt.name = contactData.name;
    bookingAttempt.company = contactData.company;
    bookingAttempt.isBusiness = contactData.isBusiness;
    bookingAttempt.street = contactData.street;
    bookingAttempt.zipCode = contactData.zipCode;
    bookingAttempt.location = contactData.location;
    bookingAttempt.phone = contactData.phone;
    bookingAttempt.paymentProvider = paymentProvider;
    bookingAttempt.comment = contactData.comment || "";
  }

  /** One attempt after the other; a refused one is logged with its index. */
  const forEachAttempt = async (book) => {
    for (const bookingAttempt of sortedBookingAttempts) {
      try {
        await book(bookingAttempt);
      } catch (err) {
        logCheckoutRefused(
          {
            ...checkout,
            attemptIndex: bookingAttempts.indexOf(bookingAttempt),
          },
          err,
        );
        throw err;
      }
    }
  };

  // Whether the group is to be paid at once, only all its members say, and
  // below each is stored before the next is prepared. So where the provider
  // is not available, they are all prepared once ahead.
  const providerUsable =
    simulate ||
    (await isPaymentProviderUsable({ tenantId, paymentProvider, policy }));
  if (!providerUsable) {
    const prepared = [];
    await forEachAttempt(async (bookingAttempt) => {
      prepared.push(
        await prepareBooking({ tenantId, user, bookingAttempt, policy }),
      );
    });
    if (needsGroupPayment(prepared)) {
      throw paymentProviderUnavailable(paymentProvider);
    }
  }

  await assertInvoicePermission(tenantId, user, paymentProvider, policy);

  // The files of the group, every one checked before a member is stored,
  // against the fields of every offer a member books - its mandatory
  // add-ons too, as each member's checkout adds them.
  const uploads =
    !simulate && checkoutPolicy.runsChecks(policy)
      ? await asCheckoutRefusal(async () =>
          CustomerUploadService.checkAtGroupCheckout({
            tenantId,
            attempts: checkoutPolicy.resolvesMandatoryAddons(policy)
              ? await Promise.all(
                  bookingAttempts.map(async (attempt) => ({
                    ...attempt,
                    bookableItems: await resolveCheckoutItems(
                      attempt?.bookableItems || [],
                      tenantId,
                    ),
                  })),
                )
              : bookingAttempts,
            files: customerUploadFiles ?? [],
            targets: customerUploadTargets ?? {},
          }),
        )
      : [];

  const allBookings = [];
  const bookingOfAttempt = new Map();

  await forEachAttempt(async (bookingAttempt) => {
    const booking = await createBooking({
      tenantId,
      user,
      bookingAttempt,
      simulate,
      policy,
      paidWithGroup: true,
    });
    allBookings.push(booking);
    bookingOfAttempt.set(bookingAttempt, booking);
  });

  /**
   * Every member and its files back, where the group does not come about.
   * Answers the ids of the members that stay stored.
   */
  const rollbackMembers = async () => {
    if (simulate) return [];
    const remaining = [];
    for (const booking of allBookings) {
      if (!(await rollback(tenantId, booking))) remaining.push(booking.id);
    }
    return remaining;
  };

  // The pre-check's decision again, on the members as stored: whether they
  // are to be paid at once may have changed since, as a bookable switched
  // to automatic confirmation (ECCdigital/tickets#1779). A member that
  // could not be taken back still occupies its period: the refusal names
  // it, so the customer is not left without its number.
  if (!providerUsable && needsGroupPayment(allBookings)) {
    throw paymentProviderUnavailable(paymentProvider, await rollbackMembers());
  }

  if (uploads.length > 0) {
    try {
      const references = await CustomerUploadService.storeAtGroupCheckout({
        tenantId,
        accepted: uploads,
        bookings: bookingAttempts.map((attempt) =>
          bookingOfAttempt.get(attempt),
        ),
        uploadedBy: user?.id ?? null,
      });
      // What a rollback after an aborted admission takes back.
      for (const booking of allBookings) {
        booking.customerUploads = references.get(booking.id) ?? [];
      }
    } catch (err) {
      for (const booking of allBookings) {
        await rollback(tenantId, booking);
      }
      throw err;
    }
  }

  let uniqueId;
  try {
    uniqueId = await generateGroupBookingReference(tenantId);
  } catch (err) {
    await rollbackMembers();
    throw err;
  }

  const groupBooking = new GroupBooking({
    id: uniqueId,
    tenantId,
    bookingIds: allBookings.map((booking) => booking.id),
    assignedUserId: user?.id,
    mail: contactData.mail,
  });

  // A simulation stores no member, so it stores no group either: it
  // answers the group it would book, with the members it computed.
  if (simulate) {
    groupBooking.bookings = allBookings;
    return { groupBooking, bookings: allBookings };
  }

  try {
    await GroupBookingManager.storeGroupBooking(groupBooking);
  } catch (err) {
    await rollbackMembers();
    throw err;
  }

  try {
    await groupBookingLifecycle.admit(tenantId, uniqueId, {
      trigger: triggerOf(policy),
      actorId: user?.id,
    });
  } catch (err) {
    for (const booking of allBookings) {
      await rollback(tenantId, booking);
    }
    await GroupBookingManager.deleteGroupBooking(tenantId, uniqueId);
    throw causeOf(err);
  }

  return { groupBooking, bookings: allBookings };
}

/**
 * One transition of an update plan, as the administration (glossary
 * "Auslöser"). The confirmation keeps its consistency check in front,
 * whose refusal is the 400 of before; the cancellation of a flipped flag
 * refunds in full, the form carrying no percentage, and names the user
 * who flipped it.
 */
async function runUpdateTransition(tenantId, transition, { booking, userId }) {
  const trigger = TRIGGER.ADMIN;
  const actorId = userId;
  switch (transition) {
    case TRANSITION.AMEND:
      await bookingLifecycle.amend(tenantId, booking, { trigger, actorId });
      return;
    case TRANSITION.CONFIRM: {
      const errors = BookingService.transitionErrors(transition, [booking]);
      if (errors.length > 0) {
        throw new BadRequestError(errors[0].code, { errors });
      }
      await bookingLifecycle.confirm(tenantId, booking.id, {
        trigger,
        actorId,
      });
      return;
    }
    case TRANSITION.PAY:
      await bookingLifecycle.pay(tenantId, booking.id, {
        trigger,
        actorId,
        paymentMethod: booking.paymentMethod,
        timePaid: booking.timePaid,
      });
      return;
    case TRANSITION.CANCEL:
      await bookingLifecycle.cancel(tenantId, booking.id, {
        trigger,
        actorId,
        reason: booking.rejectionReason,
        refundPercentage: 100,
        cancelledByUserId: userId,
      });
      return;
    case TRANSITION.REINSTATE:
      await bookingLifecycle.reinstate(tenantId, booking.id, {
        trigger,
        actorId,
      });
      return;
    default:
      throw new Error(`updateBooking: no way to run ${transition}`);
  }
}

/**
 * Whom a booking belongs to after an admin edit. An edit keeps the owner the
 * booking was created with, with one exception: a booking of the Buchungsweg
 * Admin belongs to its first mail, so when the admin corrects that mail, the
 * booking moves to the corrected address. A booking of an account, a guest
 * booking and one without a Buchungsweg keep their owner.
 *
 * The correction never hands the booking to the user who edits it where
 * they may delete their own bookings only: with `deleteOwn` alone, entering
 * one's own mail would make a foreign booking one's own to delete. Who may
 * delete every booking, or none, takes it over as before.
 *
 * @param {Booking} oldBooking The booking as it is stored
 * @param {string} [mail] The mail of the form
 * @param {{ editorId?: string|null, deletesOwnOnly?: boolean }} [editor] Who
 *   edits, and whether they may delete their own bookings, not every one
 * @returns {string} The owner (`assignedUserId`)
 */
function ownerAfterEdit(
  oldBooking,
  mail,
  { editorId = null, deletesOwnOnly = false } = {},
) {
  const primary = primaryEmailFromMail(mail);
  const corrected =
    oldBooking.bookedVia === BookedVia.ADMIN &&
    primary &&
    primary !== primaryEmailFromMail(oldBooking.mail);
  if (!corrected) {
    return oldBooking.assignedUserId;
  }
  const toEditor = primary === primaryEmailFromMail(editorId);
  return toEditor && deletesOwnOnly ? oldBooking.assignedUserId : primary;
}

/**
 * The admin PUT as the plan of spec part 1, section 6: the checkout
 * prepares the booking as it is to be (a manual booking, see GLOSSARY.md),
 * `planUpdate` reads the three flags of the form against the state the
 * booking is in and answers the transitions the update needs - `amend`
 * first, the content change, then what the flags ask for - and each runs
 * for itself, atomic, in order. A form that carries none of the flags is
 * the content change alone, whatever the state. There is no rollback across transitions:
 * where transition k fails, 1..k-1 stand and the error of k is the
 * answer. Flags no sequence of transitions reaches are refused with
 * `BadRequestError invalid_status_change` before anything is written.
 *
 * The plan runs here, next to the preparation, because it reads the
 * price the booking has after the update, which the checkout decides.
 *
 * @param {string} tenantId
 * @param {Object} updatedBooking The booking as the form sends it
 * @param {{ requestBody?: Object, userId?: string|null, deletesOwnOnly?: boolean }} [options] The
 *   form as it was sent, whose three flags the plan reads (the entity
 *   derives its flags from the state it read off them, so "paid but not
 *   confirmed" is not visible on it any more; a caller without a body hands
 *   the entity, which always carries the three, so it speaks in flags),
 *   the user updating, named at the cancellation the plan runs, and
 *   whether they may delete their own bookings only (`ownerAfterEdit`)
 * @returns {Promise<Booking>} The booking as it is stored afterwards
 * @throws {NotFoundError} `booking_not_found`
 * @throws {BadRequestError} `invalid_status_change`, or the code of a
 *   consistency check that refused a confirmation
 */
async function updateBooking(
  tenantId,
  updatedBooking,
  { requestBody = updatedBooking, userId = null, deletesOwnOnly = false } = {},
) {
  const oldBooking = await BookingManager.getBooking(
    updatedBooking.id,
    tenantId,
    DOMAIN,
  );

  if (!oldBooking) {
    throw new NotFoundError("booking_not_found", {
      bookingId: updatedBooking.id,
    });
  }

  // A form without any of the three flags is a content change alone
  // (booking strand ticket 1): the plan is `[amend]`, and nothing of the
  // reinstatement below applies.
  const speaksInFlags = carriesFlags(requestBody);
  const flags = speaksInFlags ? normalizeFlags(requestBody) : {};
  const onUnreject =
    speaksInFlags && oldBooking.isRejected && !flags.isRejected;

  const { checkoutId } = await resolveCheckoutId(
    undefined,
    oldBooking.assignedUserId,
    tenantId,
  );

  // Every booking update is a manual booking (see GLOSSARY.md,
  // "Manuelle Buchung"): the entered values are authoritative, no checks
  // run and no automatic discounts apply. The flags of the form are the
  // plan's, not the checkout's: the content write goes in the state the
  // booking is in, so the checkout prepares it without them.
  const bundleCheckoutService = new BundleCheckoutService(
    {
      user: ownerAfterEdit(oldBooking, updatedBooking.mail, {
        editorId: userId,
        deletesOwnOnly,
      }),
      tenant: tenantId,
      timeBegin: updatedBooking.timeBegin,
      timeEnd: updatedBooking.timeEnd,
      timeCreated: oldBooking.timeCreated,
      timePaid: updatedBooking.timePaid
        ? updatedBooking.timePaid
        : oldBooking.timePaid,
      bookableItems: updatedBooking.bookableItems,
      couponCode: updatedBooking.couponCode,
      name: updatedBooking.name,
      company: updatedBooking.company,
      street: updatedBooking.street,
      zipCode: updatedBooking.zipCode,
      location: updatedBooking.location,
      email: updatedBooking.mail,
      phone: updatedBooking.phone,
      comment: updatedBooking.comment,
      attachmentStatus: updatedBooking.attachmentStatus,
      paymentProvider: updatedBooking.paymentProvider,
      attachments: oldBooking.attachments,
      checkoutId,
      customFieldValues: updatedBooking.customFieldValues,
      amendedBookingId: oldBooking.id,
    },
    CheckoutPolicy.ADMIN_MANUAL,
    {
      internalComments:
        updatedBooking.internalComments || oldBooking.internalComments || "",
      rejectionReason:
        updatedBooking.rejectionReason || oldBooking.rejectionReason || "",
      paymentMethod: updatedBooking.paymentMethod,
      accessInfo: oldBooking.accessInfo,
      cancellationPolicy: updatedBooking.cancellationPolicy,
    },
  );

  let booking = await bundleCheckoutService.prepareBooking({
    keepExistingId: true,
    existingId: oldBooking.id,
  });

  if (!(booking instanceof Booking)) {
    booking = new Booking(booking);
  }

  // An edit keeps the Buchungsweg the booking was created with, and one
  // without stays without; the form's value is never read.
  if (oldBooking.bookedVia) {
    booking.bookedVia = oldBooking.bookedVia;
  }
  // The private-or-business answer stays what the booker gave, unless the
  // form names one; a booking without it stays without.
  if (typeof updatedBooking.isBusiness === "boolean") {
    booking.isBusiness = updatedBooking.isBusiness;
  } else if (typeof oldBooking.isBusiness === "boolean") {
    booking.isBusiness = oldBooking.isBusiness;
  }
  // The proofs asked of the booking stay those of the time it was booked.
  keepBookedUploadFields(oldBooking, booking);

  if (onUnreject) {
    // The reinstatement keeps price, positions and coupon of before the
    // cancellation (spec part 1, 4.2): the content write carries them,
    // `reinstate` clears the reason and takes the refund audit away.
    booking.priceEur = oldBooking.priceEur;
    booking.vatIncludedEur = oldBooking.vatIncludedEur;
    booking.bookableItems = oldBooking.bookableItems;
    booking.couponCode = oldBooking.couponCode;
    booking._couponUsed = oldBooking._couponUsed;
    booking.rejectionReason = oldBooking.rejectionReason || "";
  }

  // The content write goes in the state the plan is made for.
  booking.status = oldBooking.status;
  booking.validate();

  const plan = planUpdate(oldBooking.status, flags, booking.priceEur, {
    cancelledFrom: oldBooking.cancellationRefund?.cancelledFrom,
  });

  for (const transition of plan) {
    await runUpdateTransition(tenantId, transition, { booking, userId });
  }

  const onlyAmended = plan.length === 1;
  return onlyAmended
    ? booking
    : await BookingManager.getBooking(booking.id, tenantId, DOMAIN);
}

module.exports = {
  createBooking,
  createSingleBooking,
  createGroupBooking,
  updateBooking,
};

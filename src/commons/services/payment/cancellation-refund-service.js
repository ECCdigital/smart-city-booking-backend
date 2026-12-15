const { BadRequestError } = require("../../../errors/BaseError");
const {
  normalizeCancellationRefundTiers,
} = require("../../utilities/cancellation-refund-tiers");
const { STATUS } = require("../booking-lifecycle/booking-state");

const CANCELLATION_ORIGINS = Object.freeze({
  USER: "user",
  ADMIN: "admin",
  SYSTEM: "system",
});

const MS_PER_HOUR = 60 * 60 * 1000;
const HOURS_PER_DAY = 24;

/**
 * The refund state of a cancelled booking (glossary "Erstattungsstand"):
 * whether the administration has paid the refund out. Kept at the booking's
 * refund audit, set by hand; the platform pays nothing out itself.
 */
const REFUND_STATE = Object.freeze({
  OPEN: "open",
  COMPLETED: "completed",
});

class CancellationRefundService {
  /**
   * The refund of a cancellation. A rejection - a request the
   * administration or the system turns down - costs the customer nothing:
   * it refunds in full, outside the tiers and any admin override.
   */
  static calculate({
    tenant,
    booking,
    cancelledAt = Date.now(),
    origin,
    refundPercentage,
    cancelledByUserId = null,
    rejection = false,
  }) {
    if (!Object.values(CANCELLATION_ORIGINS).includes(origin)) {
      throw new BadRequestError("invalid_cancellation_origin", { origin });
    }

    if (!booking || !Number.isFinite(booking.priceEur)) {
      throw new BadRequestError("invalid_cancellation_booking");
    }

    if (!Number.isFinite(cancelledAt)) {
      throw new BadRequestError("invalid_cancellation_time");
    }

    const { hoursBeforeStart, appliedTierHours, suggestedRefundPercentage } =
      rejection
        ? {
            hoursBeforeStart: this.calculateHoursBeforeStart(
              booking.timeBegin,
              cancelledAt,
            ),
            appliedTierHours: null,
            suggestedRefundPercentage: 100,
          }
        : this.resolvePolicy({
            tiers: tenant?.cancellationRefundTiers || [],
            withoutTimeSpanPercentage:
              tenant?.cancellationRefundPercentageWithoutTimeSpan,
            timeBegin: booking.timeBegin,
            cancelledAt,
          });

    let appliedRefundPercentage = suggestedRefundPercentage;
    if (rejection || origin === CANCELLATION_ORIGINS.SYSTEM) {
      appliedRefundPercentage = 100;
    } else if (
      origin === CANCELLATION_ORIGINS.ADMIN &&
      refundPercentage !== undefined
    ) {
      this.validateRefundPercentage(refundPercentage);
      appliedRefundPercentage = refundPercentage;
    }

    const originalAmountCents = Math.round(booking.priceEur * 100);
    const refundAmountCents = Math.round(
      (originalAmountCents * appliedRefundPercentage) / 100,
    );
    const cancellationFeeCents = originalAmountCents - refundAmountCents;

    return {
      cancelledAt,
      hoursBeforeStart,
      originalAmountEur: originalAmountCents / 100,
      suggestedRefundPercentage,
      appliedRefundPercentage,
      refundAmountEur: refundAmountCents / 100,
      cancellationFeeEur: cancellationFeeCents / 100,
      appliedTierHours,
      origin,
      rejection,
      adminOverride:
        origin === CANCELLATION_ORIGINS.ADMIN &&
        appliedRefundPercentage !== suggestedRefundPercentage,
      cancelledByUserId: cancelledByUserId || null,
    };
  }

  /**
   * Whether a cancellation leaves a refund to pay out (glossary
   * "Erstattungsstand"): the booking was confirmed - so a priced one was
   * paid - and the calculation refunds an amount.
   *
   * @param {Object} calculation What `calculate` answered
   * @param {string} cancelledFrom The state the booking is cancelled from
   * @returns {boolean}
   */
  static isRefundDue(calculation, cancelledFrom) {
    return (
      cancelledFrom === STATUS.CONFIRMED &&
      (Number(calculation?.refundAmountEur) || 0) > 0
    );
  }

  /**
   * Whether the customer still owes the share kept: a booking cancelled
   * before it was paid, with a fee above zero.
   *
   * @param {Object} calculation What `calculate` answered
   * @param {string} cancelledFrom The state the booking is cancelled from
   * @returns {boolean}
   */
  static isPaymentDue(calculation, cancelledFrom) {
    return (
      !!cancelledFrom &&
      cancelledFrom !== STATUS.CONFIRMED &&
      (Number(calculation?.cancellationFeeEur) || 0) > 0
    );
  }

  /**
   * The refund audit a booking carries from its cancellation on: the
   * calculation, the state it was cancelled from where it is cancelled
   * (glossary "Wiederherstellung" returns to it; a rejected request has
   * none) or withdrawn, the open refund state where a refund is due and
   * the open payment state where the fee of an unpaid booking is owed -
   * also of a request the customer cancelled (`rejected`) under the tiers;
   * a request the administration rejects keeps nothing.
   *
   * @param {Object} calculation What `calculate` answered
   * @param {{ status: string, cancelledFrom: string }} transition The state
   *   the cancellation lands on and the one it comes from
   * @returns {Object} The audit to store as `booking.cancellationRefund`
   */
  static toBookingAudit(calculation, { status, cancelledFrom }) {
    return {
      ...calculation,
      ...((status === STATUS.CANCELLED || status === STATUS.WITHDRAWN) && {
        cancelledFrom,
      }),
      ...(this.isRefundDue(calculation, cancelledFrom) && {
        refundState: REFUND_STATE.OPEN,
      }),
      ...((status === STATUS.CANCELLED || status === STATUS.REJECTED) &&
        this.isPaymentDue(calculation, cancelledFrom) && {
          paymentState: REFUND_STATE.OPEN,
        }),
    };
  }

  /**
   * @param {*} refundState The value a request names as refund state
   * @throws {BadRequestError} `invalid_refund_state` unless it is one
   */
  static validateRefundState(refundState) {
    this._validateSettlementState("refund", refundState);
  }

  /**
   * The payment state takes the refund state's values: `open` while the
   * fee is owed, `completed` once the administration marks it paid.
   *
   * @param {*} paymentState The value a request names as payment state
   * @throws {BadRequestError} `invalid_payment_state` unless it is one
   */
  static validatePaymentState(paymentState) {
    this._validateSettlementState("payment", paymentState);
  }

  /**
   * The one check of `validateRefundState` and `validatePaymentState`: a
   * value of `REFUND_STATE`, or `invalid_<kind>_state`.
   *
   * @param {"refund"|"payment"} kind
   * @param {*} state The value a request names
   */
  static _validateSettlementState(kind, state) {
    if (!Object.values(REFUND_STATE).includes(state)) {
      throw new BadRequestError(`invalid_${kind}_state`, {
        [`${kind}State`]: state,
      });
    }
  }

  /**
   * The tier that applies to the cancellation and its refund. A booking
   * without a time span falls under no tier: it gets the tenant's
   * `withoutTimeSpanPercentage`, 100 where the tenant names none.
   */
  static resolvePolicy({
    tiers,
    withoutTimeSpanPercentage,
    timeBegin,
    cancelledAt,
  }) {
    const normalizedTiers = normalizeCancellationRefundTiers(tiers || []);
    const hoursBeforeStart = this.calculateHoursBeforeStart(
      timeBegin,
      cancelledAt,
    );

    if (hoursBeforeStart === null) {
      return {
        hoursBeforeStart,
        appliedTierHours: null,
        suggestedRefundPercentage: withoutTimeSpanPercentage ?? 100,
      };
    }

    if (normalizedTiers.length === 0) {
      return {
        hoursBeforeStart,
        appliedTierHours: null,
        suggestedRefundPercentage: 100,
      };
    }

    const appliedTier =
      normalizedTiers.find(
        (tier) => hoursBeforeStart >= tier.hoursBeforeStart,
      ) || normalizedTiers[normalizedTiers.length - 1];

    return {
      hoursBeforeStart,
      appliedTierHours: appliedTier.hoursBeforeStart,
      suggestedRefundPercentage: appliedTier.refundPercentage,
    };
  }

  /**
   * The whole hours that pass from the cancellation to the start of the
   * booking, rounded down; negative once it has begun. Counted on the elapsed
   * time, so a change to or from summer time shifts nothing. `null` for a
   * booking without a time span (`Number(null)` would read it as 01.01.1970).
   */
  static calculateHoursBeforeStart(timeBegin, cancelledAt) {
    if (timeBegin === null || timeBegin === undefined || timeBegin === "") {
      return null;
    }
    const beginMs = Number(timeBegin);
    const cancelledMs = Number(cancelledAt);
    if (!Number.isFinite(beginMs) || !Number.isFinite(cancelledMs)) {
      return null;
    }

    return Math.floor((beginMs - cancelledMs) / MS_PER_HOUR);
  }

  /**
   * The time from the cancellation to the start of a calculation as it is
   * read: whole days of 24 hours from one day on, hours below. An audit
   * stored before 4.5 counted calendar days (`daysBeforeStart`) and keeps
   * them. Once the booking has begun there is no time before the start: the
   * numbers are 0 and the labels `null`.
   *
   * @param {Object} calculation A calculation, preview or stored audit
   * @returns {{ hoursBeforeStart: number|null, daysBeforeStart: number|null, label: string|null, detailedLabel: string|null }}
   *   `daysBeforeStart` in whole days of 24 hours; `label` such as
   *   "13 Stunden" or "2 Tage"; `detailedLabel` as the booker reads it,
   *   below three days in days and hours ("1 Tag und 22 Stunden"); both
   *   `null` without a time span
   */
  /**
   * The time before the start as numbers, by the rule of `detailedLabel`:
   * whole days from one day on, the hours beside them only below three
   * days (else 0), below one day hours. For a client that words it in its
   * own language. `null` without a time span or once the booking has begun.
   *
   * @param {Object} calculation A calculation, preview or stored audit
   * @returns {{ days: number, hours: number }|null}
   */
  static timeBeforeStartParts(calculation) {
    const hours = calculation?.hoursBeforeStart;
    if (Number.isFinite(hours)) {
      return hours < 0 ? null : detailedTimeBeforeStart(hours);
    }
    const legacyDays = calculation?.daysBeforeStart;
    return Number.isFinite(legacyDays) && legacyDays >= 0
      ? { days: legacyDays, hours: 0 }
      : null;
  }

  static describeTimeBeforeStart(calculation) {
    const hours = calculation?.hoursBeforeStart;
    if (Number.isFinite(hours)) {
      if (hours < 0) {
        return {
          hoursBeforeStart: 0,
          daysBeforeStart: 0,
          label: null,
          detailedLabel: null,
        };
      }
      const days = Math.floor(hours / HOURS_PER_DAY);
      const label =
        hours >= HOURS_PER_DAY ? formatDays(days) : formatHours(hours);
      const detailed = detailedTimeBeforeStart(hours);
      return {
        hoursBeforeStart: hours,
        daysBeforeStart: days,
        label,
        detailedLabel:
          detailed.days > 0 && detailed.hours > 0
            ? `${formatDays(detailed.days)} und ${formatHours(detailed.hours)}`
            : label,
      };
    }

    const legacyDays = calculation?.daysBeforeStart;
    if (Number.isFinite(legacyDays)) {
      const label = legacyDays < 0 ? null : formatDays(legacyDays);
      return {
        hoursBeforeStart: null,
        daysBeforeStart: Math.max(legacyDays, 0),
        label,
        detailedLabel: label,
      };
    }

    return {
      hoursBeforeStart: null,
      daysBeforeStart: null,
      label: null,
      detailedLabel: null,
    };
  }

  /**
   * The tier a calculation applied: its deadline in hours and in whole days
   * of 24 hours, and as the booker reads it. The label reads "bis 36 Stunden
   * vor Beginn", in days where the deadline divides by 24, "bis zum Beginn"
   * at 0 hours. Below the lowest deadline that tier still applies: "unter
   * 12 Stunden vor Beginn", or "nach Beginn" for a tier of 0 hours. An audit
   * stored before 4.5 named the tier in calendar days (`appliedTierDays`).
   * The label is `null` where no tier applied or the tier did not set the
   * refund: a cancellation by the system or an override by the
   * administration.
   *
   * @param {Object} calculation A calculation, preview or stored audit
   * @returns {{ appliedTierHours: number|null, appliedTierDays: number|null, label: string|null }}
   */
  static describeAppliedTier(calculation) {
    const tierHours = calculation?.appliedTierHours;
    const tierDays = calculation?.appliedTierDays;
    let tier = { appliedTierHours: null, appliedTierDays: null, label: null };
    // "bis" takes the accusative ("bis 2 Tage"), "unter" the dative
    // ("unter 2 Tagen"); hours read alike in both.
    let deadline = null;
    let atStart = false;
    let belowLowestDeadline = false;

    if (Number.isFinite(tierHours)) {
      tier = {
        appliedTierHours: tierHours,
        appliedTierDays: Math.floor(tierHours / HOURS_PER_DAY),
        label: null,
      };
      deadline = (dative) =>
        tierHours % HOURS_PER_DAY === 0
          ? formatDays(tierHours / HOURS_PER_DAY, dative)
          : formatHours(tierHours);
      atStart = tierHours === 0;
      belowLowestDeadline = calculation.hoursBeforeStart < tierHours;
    } else if (Number.isFinite(tierDays)) {
      tier = { appliedTierHours: null, appliedTierDays: tierDays, label: null };
      deadline = (dative) => formatDays(tierDays, dative);
      atStart = tierDays === 0;
      belowLowestDeadline = calculation.daysBeforeStart < tierDays;
    } else {
      return tier;
    }

    if (
      calculation.origin === CANCELLATION_ORIGINS.SYSTEM ||
      calculation.adminOverride
    ) {
      return tier;
    }

    if (belowLowestDeadline) {
      tier.label = atStart
        ? "nach Beginn"
        : `unter ${deadline(true)} vor Beginn`;
    } else {
      tier.label = atStart
        ? "bis zum Beginn"
        : `bis ${deadline(false)} vor Beginn`;
    }
    return tier;
  }

  static validateRefundPercentage(refundPercentage) {
    if (
      !Number.isInteger(refundPercentage) ||
      refundPercentage < 0 ||
      refundPercentage > 100
    ) {
      throw new BadRequestError("invalid_refund_percentage", {
        refundPercentage,
      });
    }
  }

  /**
   * The refund calculation as the customer sees it (the preview endpoints,
   * the verification mail of a cancellation request): the amounts and the
   * percentages, none of the audit fields.
   *
   * @param {Object} calculation What `calculate` answered
   * @param {string} bookingId
   * @returns {Object} The customer's preview
   */
  static toCustomerPreview(calculation, bookingId) {
    return {
      bookingId,
      originalAmountEur: calculation.originalAmountEur,
      refundAmountEur: calculation.refundAmountEur,
      cancellationFeeEur: calculation.cancellationFeeEur,
      suggestedRefundPercentage: calculation.suggestedRefundPercentage,
      appliedRefundPercentage: calculation.appliedRefundPercentage,
      hoursBeforeStart: calculation.hoursBeforeStart,
      appliedTierHours: calculation.appliedTierHours,
    };
  }

  /**
   * The amounts of several cancellations added up, in cents.
   *
   * @param {Object[]} calculations What `calculate` answered, or previews
   * @returns {{ originalAmountEur: number, refundAmountEur: number, cancellationFeeEur: number }}
   */
  static sumOf(calculations) {
    const sum = (field) =>
      calculations.reduce(
        (total, calculation) => total + Math.round(calculation[field] * 100),
        0,
      ) / 100;
    return {
      originalAmountEur: sum("originalAmountEur"),
      refundAmountEur: sum("refundAmountEur"),
      cancellationFeeEur: sum("cancellationFeeEur"),
    };
  }

  /**
   * Build Handlebars-friendly refund fields for cancellation mails.
   * Accepts a full calculation or a customer preview object.
   */
  static toMailTemplateData(calculation) {
    if (!calculation || typeof calculation !== "object") {
      return {
        hasRefundPreview: false,
        originalAmountEur: 0,
        refundAmountEur: 0,
        cancellationFeeEur: 0,
        refundPercentage: 0,
        hoursBeforeStart: null,
        daysBeforeStart: null,
        timeBeforeStartLabel: null,
        appliedTierLabel: null,
        hasCancellationFee: false,
      };
    }

    const originalAmountEur = Number(calculation.originalAmountEur) || 0;
    const refundAmountEur = Number(calculation.refundAmountEur) || 0;
    const cancellationFeeEur = Number(calculation.cancellationFeeEur) || 0;
    const refundPercentage = Number(
      calculation.appliedRefundPercentage ??
        calculation.suggestedRefundPercentage ??
        0,
    );
    const timeBeforeStart = this.describeTimeBeforeStart(calculation);

    return {
      hasRefundPreview: originalAmountEur > 0,
      originalAmountEur,
      refundAmountEur,
      cancellationFeeEur,
      refundPercentage,
      hoursBeforeStart: timeBeforeStart.hoursBeforeStart,
      daysBeforeStart: timeBeforeStart.daysBeforeStart,
      timeBeforeStartLabel: timeBeforeStart.label,
      appliedTierLabel: this.describeAppliedTier(calculation).label,
      hasCancellationFee: cancellationFeeEur > 0,
    };
  }
}

/** Days from one day on, the hours beside them only below three days. */
function detailedTimeBeforeStart(hours) {
  if (hours < HOURS_PER_DAY) return { days: 0, hours };
  return {
    days: Math.floor(hours / HOURS_PER_DAY),
    hours: hours < 3 * HOURS_PER_DAY ? hours % HOURS_PER_DAY : 0,
  };
}

function formatDays(days, dative = false) {
  if (days === 1) return "1 Tag";
  return `${days} ${dative ? "Tagen" : "Tage"}`;
}

function formatHours(hours) {
  return `${hours} ${hours === 1 ? "Stunde" : "Stunden"}`;
}

/**
 * The bank details of a refund as they are stored and printed: trimmed,
 * IBAN and BIC without spaces and upper-cased; `null` where nothing is
 * given.
 *
 * @param {Object} [bankDetails]
 * @returns {{ accountHolder: string, bankName: string, iban: string, bic: string }|null}
 */
function sanitizeBankDetails(bankDetails) {
  if (!bankDetails || typeof bankDetails !== "object") {
    return null;
  }

  const toTrimmedString = (value) =>
    typeof value === "string" ? value.trim() : "";

  const accountHolder = toTrimmedString(bankDetails.accountHolder);
  const bankName = toTrimmedString(bankDetails.bankName);
  const iban = toTrimmedString(bankDetails.iban)
    .replace(/\s+/g, "")
    .toUpperCase();
  const bic = toTrimmedString(bankDetails.bic)
    .replace(/\s+/g, "")
    .toUpperCase();

  if (!accountHolder && !bankName && !iban && !bic) {
    return null;
  }

  return { accountHolder, bankName, iban, bic };
}

/**
 * The bank details a cancellation keeps (glossary "Storno"): sanitized for
 * a paid booking - one cancelled from, or asked to be cancelled in,
 * `confirmed` - and `null` for an unpaid one, whatever was sent. The one
 * rule of the direct cancellation, the cancellation request and the
 * rejection, of a single booking and a group.
 *
 * @param {Object|null} [bankDetails]
 * @param {string} status The state the booking is cancelled from
 * @returns {{ accountHolder: string, bankName: string, iban: string, bic: string }|null}
 */
function refundBankDetails(bankDetails, status) {
  return status === STATUS.CONFIRMED ? sanitizeBankDetails(bankDetails) : null;
}

module.exports = {
  CancellationRefundService,
  CANCELLATION_ORIGINS,
  REFUND_STATE,
  refundBankDetails,
};

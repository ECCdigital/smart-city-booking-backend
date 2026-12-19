const { getValidityPeriodBounds } = require("../../utilities/validity-period");

/**
 * @param {unknown} time
 * @returns {boolean}
 */
function isGiven(time) {
  return time !== null && time !== undefined && time !== "";
}

/**
 * A booking lies within the validity period of its bookable when it does
 * not begin before `validFrom` and does not end after `validUntil`; it may
 * end at midnight after the last day, but not begin there. A bookable without the dates is
 * unbounded, and a booking without a time has nothing to compare.
 *
 * @param {import("../../entities/bookable/bookable").Bookable} bookable
 * @param {number|null|undefined} timeBegin
 * @param {number|null|undefined} timeEnd
 * @returns {boolean}
 */
function isWithinValidityPeriod(bookable, timeBegin, timeEnd) {
  const { start, end } = getValidityPeriodBounds(bookable);

  if (start === null && end === null) {
    return true;
  }

  const times = [timeBegin, timeEnd].filter(isGiven).map(Number);
  if (times.some((time) => !Number.isFinite(time))) {
    return false;
  }

  if (end !== null && isGiven(timeBegin) && Number(timeBegin) >= end) {
    return false;
  }

  return times.every(
    (time) =>
      (start === null || time >= start) && (end === null || time <= end),
  );
}

/**
 * Bounds the periods of an availability calendar by the validity period of
 * the bookable: the part of an available period outside it becomes
 * unavailable. Without the dates the periods are returned as they are.
 *
 * @template {{ start: number, end: number, available: boolean }} Period
 * @param {Period[]} periods
 * @param {import("../../entities/bookable/bookable").Bookable} bookable
 * @returns {Period[]}
 */
function restrictPeriodsToValidityPeriod(periods, bookable) {
  const bounds = getValidityPeriodBounds(bookable);

  if (bounds.start === null && bounds.end === null) {
    return periods;
  }

  const start = bounds.start ?? -Infinity;
  const end = bounds.end ?? Infinity;

  return periods.flatMap((period) => {
    if (!period.available) {
      return [period];
    }

    const parts = [];
    if (period.start < start) {
      parts.push({
        ...period,
        end: Math.min(period.end, start),
        available: false,
      });
    }
    if (period.end > start && period.start < end) {
      parts.push({
        ...period,
        start: Math.max(period.start, start),
        end: Math.min(period.end, end),
      });
    }
    if (period.end > end) {
      parts.push({
        ...period,
        start: Math.max(period.start, end),
        available: false,
      });
    }
    return parts;
  });
}

module.exports = {
  isWithinValidityPeriod,
  restrictPeriodsToValidityPeriod,
};

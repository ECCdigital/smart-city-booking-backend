const VALIDITY_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * @param {unknown} value
 * @returns {boolean} True for a bound that is not set.
 */
function isUnbounded(value) {
  return value === undefined || value === null || value === "";
}

/**
 * Midnight of a calendar date in the server's time zone, as the special
 * opening hours read their `date`; `dayOffset` moves by calendar days, so a
 * day of 23 or 25 hours (daylight saving) stays one day.
 *
 * @param {string} date "YYYY-MM-DD"
 * @param {number} [dayOffset]
 * @returns {Date|null} Null where the text is not a date of the calendar.
 */
function parseValidityDate(date, dayOffset = 0) {
  const match =
    typeof date === "string" ? VALIDITY_DATE_PATTERN.exec(date) : null;
  if (!match) {
    return null;
  }

  const [year, month, day] = match.slice(1).map(Number);
  const parsed = new Date(year, month - 1, day, 0, 0, 0, 0);

  // `new Date(2027, 1, 30)` rolls over into March: not a date.
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }

  // From the calendar date again, not from `parsed`: where the clocks go
  // forward at midnight, that day begins at 01:00 and the next does not.
  return new Date(year, month - 1, day + dayOffset, 0, 0, 0, 0);
}

/**
 * Schema validator of `validFrom` and `validUntil`: not set, or a date of
 * the calendar without a time.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidityDate(value) {
  return isUnbounded(value) || parseValidityDate(value) !== null;
}

/**
 * The validity period of a bookable as instants: `start` is the first
 * moment of `validFrom`, `end` the first moment after `validUntil` (both
 * days are inclusive). A side without a date is `null`, unbounded.
 *
 * @param {{ validFrom?: string|null, validUntil?: string|null }|null|undefined} bookable
 * @returns {{ start: number|null, end: number|null }}
 */
function getValidityPeriodBounds(bookable) {
  const start = isUnbounded(bookable?.validFrom)
    ? null
    : parseValidityDate(bookable.validFrom);
  const end = isUnbounded(bookable?.validUntil)
    ? null
    : parseValidityDate(bookable.validUntil, 1);

  return {
    start: start ? start.getTime() : null,
    end: end ? end.getTime() : null,
  };
}

module.exports = {
  isValidityDate,
  getValidityPeriodBounds,
};

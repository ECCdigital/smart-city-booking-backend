/**
 * The sort priority of a bookable (glossary "Sortierpriorität",
 * ECCdigital/tickets#1519, ADR 0005): a whole number from 0 to 100, higher
 * stands further ahead, 50 by default. This module is the one place that
 * knows the rule; the bookable entity applies it on every construction, so
 * creating, changing and loading a bookable all store and read the same.
 */

const DEFAULT_SORT_PRIORITY = 50;
const MIN_SORT_PRIORITY = 0;
const MAX_SORT_PRIORITY = 100;

/**
 * The sort priority to store for a given value. Lenient, never an error: a
 * number is rounded to a whole number first, then held to 0..100; a numeric
 * string counts as its number; anything else - missing, `null`, blank,
 * non-numeric, not finite - is the default.
 *
 * @param {*} value The value as a client or the database handed it
 * @returns {number} A whole number from 0 to 100
 */
function normalizeSortPriority(value) {
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN;

  if (!Number.isFinite(number)) {
    return DEFAULT_SORT_PRIORITY;
  }

  return Math.min(
    MAX_SORT_PRIORITY,
    Math.max(MIN_SORT_PRIORITY, Math.round(number)),
  );
}

module.exports = {
  DEFAULT_SORT_PRIORITY,
  MIN_SORT_PRIORITY,
  MAX_SORT_PRIORITY,
  normalizeSortPriority,
};

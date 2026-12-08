const { normalizeSortPriority } = require("../entities/bookable/sort-priority");

/**
 * The order of a list of bookables in the embed engines (`/html/:tenant/
 * bookables`, `/json/:tenant/bookables`, ECCdigital/tickets#1520, glossary
 * „Sortierpriorität“, ADR 0005). The one place that knows the rule; the
 * controllers filter (projection, access, `type`, the selection by `ids`)
 * and hand the list here, none of them sorts itself.
 */

/** Sort priority descending, the newest first on a tie. */
function byPriority(a, b) {
  return (
    normalizeSortPriority(b.sortPriority) -
      normalizeSortPriority(a.sortPriority) || byNewest(a, b)
  );
}

/** `timeCreated` descending; a bookable without it counts as the oldest. */
function byNewest(a, b) {
  return createdAt(b) - createdAt(a);
}

function createdAt(bookable) {
  const time = Number(bookable.timeCreated);
  return Number.isFinite(time) ? time : -Infinity;
}

// German order, without a difference between upper and lower case: „Apfel“
// and „apfel“ are the same title, „äpfel“ follows them.
const titleCollator = new Intl.Collator("de", { sensitivity: "accent" });

/** Title ascending, the newest first on the same title. */
function byTitle(a, b) {
  return (
    titleCollator.compare(String(a.title ?? ""), String(b.title ?? "")) ||
    byNewest(a, b)
  );
}

/** The comparison for each value of `sort=` but `ids`. */
const RULES = {
  priority: byPriority,
  newest: byNewest,
  title: byTitle,
};

/**
 * The bookables in the order asked for. Returns a new list.
 *
 * @param {object[]} bookables The list as the controller filtered it
 * @param {object} options
 * @param {string[]} [options.ids] The ids asked for, as `parseBookableIds` gives them
 * @param {string} [options.sort] The value of `sort=`
 * @returns {object[]}
 */
function orderBookables(bookables, { ids = [], sort } = {}) {
  return [...bookables].sort(comparisonFor(ids, sort));
}

/**
 * The rule asked for by `sort=`. Without one, an unknown value or `ids`
 * without ids: the order of the ids where there are any, else `priority`.
 */
function comparisonFor(ids, sort) {
  if (Object.hasOwn(RULES, sort)) {
    return RULES[sort];
  }
  if (ids.length > 0) {
    return (a, b) => ids.indexOf(a.id) - ids.indexOf(b.id);
  }
  return byPriority;
}

/**
 * The ids of `ids=`, alike in both engines: split at commas, blanks
 * removed, empty entries dropped.
 *
 * @param {string} [raw] The value of `ids=`
 * @returns {string[]} The ids in the order asked for; empty without any
 */
function parseBookableIds(raw) {
  if (typeof raw !== "string") {
    return [];
  }
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

module.exports = { orderBookables, parseBookableIds };

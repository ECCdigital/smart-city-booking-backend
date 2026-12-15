const { v4: uuidv4 } = require("uuid");
const UserManager = require("../data-managers/user-manager");
const { BookableManager } = require("../data-managers/bookable-manager");
const { DOMAIN } = require("../services/authorization/reach");

function primaryEmailFromMail(mail) {
  if (!mail) {
    return "";
  }

  const primary = mail
    .split(/[,\n]+/)
    .map((email) => email.trim())
    .filter(Boolean)[0];

  return primary ? primary.toLowerCase() : "";
}

/**
 * A new checkout id, as a checkout without one gets it: also the id of a
 * failed checkout whose own could not be resolved, so its answer and its
 * log line still share one.
 * @returns {string}
 */
function generateCheckoutId() {
  return "01" + uuidv4();
}

async function resolveCheckoutId(checkoutId, userID, tenantId) {
  if (checkoutId) {
    return { checkoutId, generated: false };
  }

  if (userID) {
    const rawUser = await UserManager.getRawUser(userID, tenantId);
    if (rawUser) {
      const id =
        typeof rawUser._id === "string" ? rawUser._id : rawUser._id.toString();

      return { checkoutId: "01" + id, generated: false };
    }
  }
  return { checkoutId: generateCheckoutId(), generated: true };
}

/** The mandatory addons of a bookable, as its `checkoutBookableIds` name them. */
function mandatoryAddonsOf(bookable) {
  const entries = bookable?.checkoutBookableIds;
  return Array.isArray(entries)
    ? entries.filter((entry) => entry?.mandatory)
    : [];
}

/** The largest amount of these, null where none holds a unit. */
function largestAmount(amounts) {
  const units = amounts.map(Number).filter((amount) => amount > 0);
  return units.length > 0 ? Math.max(...units) : null;
}

/**
 * The mandatory addons of a cart, those of an added addon included: per
 * required id the ids whose amount it follows, none where every position
 * that requires it leaves its amount free.
 * @param {string[]} cartIds
 * @param {string} tenantId
 * @returns {Promise<Map<string, Set<string>>>}
 */
async function requiredAddons(cartIds, tenantId) {
  const required = new Map();
  const seen = new Set(cartIds);
  let unread = [...seen];

  while (unread.length > 0) {
    const bookables = await Promise.all(
      unread.map((id) => BookableManager.getBookable(id, tenantId, DOMAIN)),
    );
    const requiring = unread;
    unread = [];
    for (const [i, id] of requiring.entries()) {
      for (const { bookableId, freeAmount } of mandatoryAddonsOf(
        bookables[i],
      )) {
        if (!required.has(bookableId)) required.set(bookableId, new Set());
        // One that requires itself keeps its own amount.
        if (freeAmount !== true && bookableId !== id) {
          required.get(bookableId).add(id);
        }
        if (!seen.has(bookableId)) {
          seen.add(bookableId);
          unread.push(bookableId);
        }
      }
    }
  }
  return required;
}

/**
 * Resolve the effective checkout items: copies of the given items with every
 * mandatory addon present, those of an addon too (glossary „Menge eines
 * Pflicht-Addons“). The one addon rule for the validate and checkout paths —
 * pure, complete list, no caller mutation; a resolved list resolves to
 * itself.
 *
 * A synchronous addon is one position with the amount of the position that
 * requires it, the largest of several; of two that require each other, the
 * larger amount chosen. One set free (`freeAmount`) keeps the amount chosen
 * and is added once where the cart holds none of it.
 * @param {Array<{bookableId: string, amount: number}>} bookableItems
 * @param {string} tenantId
 * @returns {Promise<Array<{bookableId: string, amount: number}>>}
 */
async function resolveCheckoutItems(bookableItems, tenantId) {
  const required = await requiredAddons(
    bookableItems.map((item) => item.bookableId),
    tenantId,
  );

  const chosenAmount = (id) =>
    largestAmount(
      bookableItems
        .filter((item) => item.bookableId === id)
        .map((item) => item.amount),
    );

  /**
   * Every id the amount of `id` follows, directly or through another; `id`
   * too where it and another require each other.
   */
  const leadersOf = (id, found = new Set()) => {
    for (const leader of required.get(id) ?? []) {
      if (!found.has(leader)) {
        found.add(leader);
        leadersOf(leader, found);
      }
    }
    return found;
  };
  // The amount sent for an addon that only follows does not count.
  const isOwnAmount = (id) => {
    const leaders = leadersOf(id);
    return leaders.size === 0 || leaders.has(id);
  };
  // 1 where neither it nor one it mutually requires was chosen.
  const ownAmount = (id) => {
    const mutual = [...leadersOf(id)].filter((other) =>
      leadersOf(other).has(id),
    );
    const isUnchosen = [id, ...mutual].every(
      (other) => chosenAmount(other) === null,
    );
    return isUnchosen ? 1 : chosenAmount(id);
  };
  const amountOf = (id) =>
    largestAmount([id, ...leadersOf(id)].filter(isOwnAmount).map(ownAmount)) ??
    1;

  const items = [];
  const settled = new Set();
  for (const item of bookableItems) {
    const id = item.bookableId;
    const isChosen = required.get(id)?.size === 0 && chosenAmount(id) !== null;
    if (!required.has(id)) {
      items.push({ ...item });
    } else if (isChosen) {
      // One without a unit beside it would lower its amount and price.
      if (Number(item.amount) > 0) items.push({ ...item });
    } else if (!settled.has(id)) {
      items.push({ ...item, amount: amountOf(id) });
    }
    settled.add(id);
  }
  for (const bookableId of required.keys()) {
    if (!settled.has(bookableId)) {
      items.push({ bookableId, amount: amountOf(bookableId) });
    }
  }
  return items;
}

/**
 * Count the units of each bookable a booking holds against the bookable's
 * maximum per booking: the sum over the booking's positions of it, mandatory
 * addons included.
 * @param {Array<{bookableId: string, amount: number}>} bookableItems
 * @returns {Map<string, number>} bookableId -> counted units
 */
function countAmountsInBooking(bookableItems) {
  const counted = new Map();
  for (const { bookableId, amount } of bookableItems) {
    counted.set(bookableId, (counted.get(bookableId) || 0) + Number(amount));
  }
  return counted;
}

module.exports = {
  generateCheckoutId,
  resolveCheckoutId,
  primaryEmailFromMail,
  resolveCheckoutItems,
  countAmountsInBooking,
};

/**
 * When a booking is over - the one rule behind everything that ends with
 * it: the end of its event for a ticket, else the end of the booking. A
 * booking without either has no end. Read off the booking and its event
 * each time, never stored, so a booking moved later ends later.
 */

const EventManager = require("../../data-managers/event-manager");
const { DOMAIN } = require("../authorization/reach");

const timeOf = (value) => {
  if (value === null || value === undefined) return null;
  const time = Number(value);
  return Number.isFinite(time) ? time : null;
};

/** The events the tickets of a booking are for, each once. */
function eventIdsOf(booking) {
  const ids = (booking.bookableItems || [])
    .map((item) => item?._bookableUsed?.eventId)
    .filter((id) => typeof id === "string" && id !== "");
  return [...new Set(ids)];
}

/** A date and time of an event as a time; null without a date. */
function eventTimeOf(day, time) {
  if (!day) return null;
  return timeOf(new Date(`${day}T${time}`).getTime());
}

/** The begin of an event as a time; null for an event without dates. */
function eventBeginOf(event) {
  const info = event?.information;
  return eventTimeOf(info?.startDate, info?.startTime || "00:00");
}

/**
 * The end of an event as a time: its end date and time, the start date
 * without an end date, the end of that day without a time. Null for an
 * event without dates.
 */
function eventEndOf(event) {
  const info = event?.information;
  return eventTimeOf(
    info?.endDate || info?.startDate,
    info?.endTime || "23:59",
  );
}

/**
 * The rule itself, over what was read.
 *
 * @param {Object} booking
 * @param {?number} eventEnd The end of the ticket's event
 * @returns {?number}
 */
function endOfBooking(booking, eventEnd) {
  return timeOf(eventEnd) ?? timeOf(booking.timeEnd);
}

/**
 * A booking's events, read by the domain; one that is gone is left out.
 *
 * @param {Object} booking
 * @returns {Promise<Object[]>}
 */
async function eventsOf(booking) {
  const events = await Promise.all(
    eventIdsOf(booking).map((id) =>
      EventManager.getEvent(id, booking.tenantId, DOMAIN),
    ),
  );
  return events.filter(Boolean);
}

/**
 * Whether a booking is over. With tickets of several events it is once the
 * last of them is.
 *
 * @param {Object} booking
 * @param {Object[]} events Its events (`eventsOf`)
 * @param {number} [now]
 * @returns {boolean}
 */
function isOver(booking, events, now = Date.now()) {
  const ends = events.map(eventEndOf).filter((end) => end !== null);
  const end = endOfBooking(booking, ends.length ? Math.max(...ends) : null);
  return end !== null && end <= now;
}

module.exports = {
  timeOf,
  eventIdsOf,
  eventBeginOf,
  eventEndOf,
  endOfBooking,
  eventsOf,
  isOver,
};

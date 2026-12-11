const MAIL_BOOKING_PERIOD_FORMATS = [
  "default",
  "fromTo",
  "timeFirst",
  "long",
  "compact",
];

const TIME_ZONE = "Europe/Berlin";

/** The id of the invoice payment app, and the `paymentProvider` it sets. */
const INVOICE_APP_ID = "invoice";

const dateTimeFormatter = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: TIME_ZONE,
});

const compactDateTimeFormatter = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: TIME_ZONE,
});

const dateFormatter = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: TIME_ZONE,
});

const timeFormatter = new Intl.DateTimeFormat("de-DE", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: TIME_ZONE,
});

const longDateFormatter = new Intl.DateTimeFormat("de-DE", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: TIME_ZONE,
});

class Formatters {
  static formatDateTime(value) {
    if (!value) return "-";
    return dateTimeFormatter.format(new Date(value));
  }

  static formatDate(value) {
    if (!value) return "-";

    const formatter = new Intl.DateTimeFormat("de-DE", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    return formatter.format(new Date(value));
  }

  /** A user's first and last name as one string; null without either. */
  static formatUserName(user) {
    return [user?.firstName, user?.lastName].filter(Boolean).join(" ") || null;
  }

  static formatCurrency(value) {
    if (!value) return "-";
    const formatter = new Intl.NumberFormat("de-DE", {
      style: "currency",
      currency: "EUR",
    });
    return formatter.format(value);
  }

  /**
   * Format a booking period for email templates using a tenant preset.
   * @param {number|string|Date} timeBegin
   * @param {number|string|Date} timeEnd
   * @param {string} [format="default"]
   * @returns {string}
   */
  static formatBookingPeriod(timeBegin, timeEnd, format = "default") {
    if (!timeBegin || !timeEnd) {
      return "";
    }

    const begin = new Date(timeBegin);
    const end = new Date(timeEnd);
    const preset = MAIL_BOOKING_PERIOD_FORMATS.includes(format)
      ? format
      : "default";

    switch (preset) {
      case "fromTo":
        return `von ${timeFormatter.format(begin)} Uhr am ${dateFormatter.format(begin)} bis ${timeFormatter.format(end)} Uhr am ${dateFormatter.format(end)}`;
      case "timeFirst":
        return `${timeFormatter.format(begin)} Uhr, ${dateFormatter.format(begin)} - ${timeFormatter.format(end)} Uhr, ${dateFormatter.format(end)}`;
      case "long":
        return `${longDateFormatter.format(begin)}, ${timeFormatter.format(begin)} Uhr - ${longDateFormatter.format(end)}, ${timeFormatter.format(end)} Uhr`;
      case "compact":
        return `${compactDateTimeFormatter.format(begin)} - ${compactDateTimeFormatter.format(end)}`;
      case "default":
      default:
        return `${dateTimeFormatter.format(begin)} - ${dateTimeFormatter.format(end)}`;
    }
  }

  /**
   * The payment method of a booking paid by invoice (`paymentProvider`
   * `invoice`) that the administration marked as paid without naming one:
   * „Rechnung“. `null` where a method is given or the provider is another.
   * The provider counts in any case, as checkout keeps „Invoice“ as given.
   */
  static invoicePayMethod(value, paymentProvider) {
    return !value && paymentProvider?.toLowerCase() === INVOICE_APP_ID
      ? "Rechnung"
      : null;
  }

  static translatePayMethod(value, paymentProvider) {
    const invoice = Formatters.invoicePayMethod(value, paymentProvider);
    if (invoice) return invoice;
    switch (value) {
      case "CASH":
        return "Bar";
      case "TRANSFER":
        return "Überweisung";
      case "CREDIT_CARD":
        return "Kreditkarte";
      case "DEBIT_CARD":
        return "EC-Karte";
      case "PAYPAL":
        return "PayPal";
      case "OTHER":
        return "Sonstiges";
      case "GIROPAY":
        return "Giropay";
      case "APPLE_PAY":
        return "Apple Pay";
      case "GOOGLE_PAY":
        return "Google Pay";
      case "EPS":
        return "EPS";
      case "IDEAL":
        return "iDEAL";
      case "MAESTRO":
        return "Maestro";
      case "PAYDIRECT":
        return "paydirekt";
      case "SOFORT":
        return "SOFORT-Überweisung";
      case "BLUECODE":
        return "Bluecode";
      default:
        return "Unbekannt";
    }
  }

  /** The Buchungsweg of a booking in words; a booking without one is "Unbekannt". */
  static translateBookedVia(value) {
    switch (value) {
      case "user":
        return "Benutzer";
      case "guest":
        return "Gast";
      case "admin":
        return "Admin";
      default:
        return "Unbekannt";
    }
  }
}

Formatters.MAIL_BOOKING_PERIOD_FORMATS = MAIL_BOOKING_PERIOD_FORMATS;

module.exports = Formatters;

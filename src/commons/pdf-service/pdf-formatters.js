/**
 * Shared formatting functions for PDF documents. Used by the PdfService
 * generators as well as the Handlebars helpers that are available inside
 * PDF templates.
 */

const Formatters = require("../utilities/formatters");

function formatDateTime(value) {
  if (value == null) return "-";
  const date = new Date(value);
  // Bereits formatierte Strings (z. B. "15.07.2026, 10:24") unverändert
  // durchreichen statt mit "Invalid time value" zu werfen.
  if (isNaN(date.getTime())) return String(value);
  const formatter = new Intl.DateTimeFormat("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Berlin",
  });
  return formatter.format(date);
}

function formatDate(value) {
  if (value == null) return "-";
  const date = new Date(value);
  if (isNaN(date.getTime())) return String(value);
  const formatter = new Intl.DateTimeFormat("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Berlin",
  });
  return formatter.format(date);
}

function formatCurrency(value) {
  if (value == null || isNaN(value)) return "-";
  const formatter = new Intl.NumberFormat("de-DE", {
    style: "currency",
    currency: "EUR",
  });
  return formatter.format(value);
}

function formatNegativeCurrency(value) {
  if (value == null || isNaN(value)) return "-";
  let amount = Math.abs(value) * -1;
  if (Object.is(amount, -0)) {
    amount = 0;
  }
  const formatter = new Intl.NumberFormat("de-DE", {
    style: "currency",
    currency: "EUR",
  });
  return formatter.format(amount);
}

function formatAmount(value) {
  if (value == null || isNaN(value)) return "-";
  return new Intl.NumberFormat("de-DE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

const PAY_METHOD_LABELS = {
  CASH: "Bar",
  TRANSFER: "Überweisung",
  CREDIT_CARD: "Kreditkarte",
  DEBIT_CARD: "EC-Karte",
  PAYPAL: "PayPal",
  OTHER: "Sonstiges",
  GIROPAY: "Giropay",
  APPLE_PAY: "Apple Pay",
  GOOGLE_PAY: "Google Pay",
  EPS: "EPS",
  IDEAL: "iDEAL",
  MAESTRO: "Maestro",
  PAYDIRECT: "paydirekt",
  SOFORT: "SOFORT-Überweisung",
  BLUECODE: "Bluecode",
};

/**
 * The payment method in words. Without one, a booking paid by invoice names
 * the invoice (`Formatters.invoicePayMethod`): the administration marks it as
 * paid and may leave the method out.
 */
function translatePayMethod(value, paymentProvider) {
  return (
    Formatters.invoicePayMethod(value, paymentProvider) ||
    PAY_METHOD_LABELS[value] ||
    "Unbekannt"
  );
}

module.exports = {
  formatDateTime,
  formatDate,
  formatCurrency,
  formatNegativeCurrency,
  formatAmount,
  translatePayMethod,
};

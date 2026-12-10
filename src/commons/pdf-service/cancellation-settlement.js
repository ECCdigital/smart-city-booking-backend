const formatters = require("./pdf-formatters");

/**
 * The settlement table of a cancellation receipt (glossary "Stornobeleg"):
 * the original invoice is reversed in full, the share kept is charged anew
 * with its VAT and what was paid is set against it. The last row is
 * what is left: a refund where it is negative, a payment still due where it
 * is positive.
 *
 * Amounts are kept in cents, so the rows add up to the last one exactly.
 *
 * @param {Object} amounts
 * @param {number} amounts.originalBruttoEur The invoiced gross amount
 * @param {number} amounts.originalVatEur The VAT in it
 * @param {number} amounts.refundBruttoEur The gross amount refunded
 * @param {number} amounts.refundVatEur The VAT in the refund
 * @param {number} amounts.paidBruttoEur The gross amount actually paid of
 *   the invoice: all of it, none, or - for a series paid in part - the
 *   members paid
 * @param {number} amounts.paidVatEur The VAT in it
 * @param {string} amounts.retainedLabel The label of the share kept
 * @returns {{ rows: Object[], remaining: Object }}
 */
function buildCancellationSettlement({
  originalBruttoEur,
  originalVatEur,
  refundBruttoEur,
  refundVatEur,
  paidBruttoEur,
  paidVatEur,
  retainedLabel,
}) {
  const original = amount(cents(originalBruttoEur), cents(originalVatEur));
  const retained = amount(
    original.brutto - cents(refundBruttoEur),
    original.vat - cents(refundVatEur),
  );
  const paid = amount(cents(paidBruttoEur), cents(paidVatEur));
  const remaining = amount(
    retained.brutto - paid.brutto,
    retained.vat - paid.vat,
  );

  return {
    rows: [
      row("Ursprünglicher Rechnungsbetrag", original),
      row("Stornierung", negate(original)),
      row(retainedLabel, retained),
      row("Bezahlter Betrag", negate(paid)),
    ],
    remaining: row(remainingLabel(remaining.brutto), remaining),
  };
}

/**
 * The settlement table of a withdrawal receipt (glossary "Widerrufbeleg"),
 * laid out like the cancellation receipt's: the original invoice is reversed
 * in full and what was paid is set against it. A withdrawal costs nothing,
 * so nothing is kept and there is no row for it. The last row is what is
 * left: the refund of what was paid, nothing where nothing was paid.
 *
 * @param {Object} amounts
 * @param {number} amounts.originalBruttoEur The invoiced gross amount
 * @param {number} amounts.originalVatEur The VAT in it
 * @param {boolean} amounts.alreadyPaid Whether the invoice was paid
 * @returns {{ rows: Object[], remaining: Object }}
 */
function buildWithdrawalSettlement({
  originalBruttoEur,
  originalVatEur,
  alreadyPaid,
}) {
  const original = amount(cents(originalBruttoEur), cents(originalVatEur));
  const paid = alreadyPaid ? original : amount(0, 0);
  const remaining = negate(paid);

  return {
    rows: [
      row("Ursprünglicher Rechnungsbetrag", original),
      row("Widerruf", negate(original)),
      row("Bezahlter Betrag", negate(paid)),
    ],
    remaining: row(remainingLabel(remaining.brutto), remaining),
  };
}

/**
 * The label of the share kept: "Einbehalt nach Erstattungsstufe" where a
 * tier of the tenant decided it, "Einbehalt" otherwise, with the share in
 * percent where all calculations keep the same.
 *
 * @param {Array<{ appliedRefundPercentage: number }>} calculations
 * @param {boolean} byTier Whether every calculation followed a tier
 * @returns {string}
 */
function retainedLabelOf(calculations, byTier) {
  const shares = [
    ...new Set(
      calculations.map(
        (calculation) => 100 - Number(calculation.appliedRefundPercentage),
      ),
    ),
  ];
  const label = byTier ? "Einbehalt nach Erstattungsstufe" : "Einbehalt";
  return shares.length === 1 && Number.isFinite(shares[0])
    ? `${label} (${shares[0]} %)`
    : label;
}

function remainingLabel(bruttoCents) {
  if (bruttoCents < 0) return "Verbleibende Erstattung";
  if (bruttoCents > 0) return "Verbleibende Zahlung";
  return "Verbleibender Betrag";
}

function cents(value) {
  return Math.round((Number(value) || 0) * 100);
}

function amount(brutto, vat) {
  return { brutto, vat, netto: brutto - vat };
}

function negate({ brutto, vat }) {
  return amount(-brutto, -vat);
}

function row(label, { netto, vat, brutto }) {
  const format = (value) => formatters.formatCurrency(value / 100 || 0);
  return {
    label,
    nettoEur: netto / 100,
    vatEur: vat / 100,
    bruttoEur: brutto / 100,
    netto: format(netto),
    vat: format(vat),
    brutto: format(brutto),
  };
}

module.exports = {
  buildCancellationSettlement,
  buildWithdrawalSettlement,
  retainedLabelOf,
};

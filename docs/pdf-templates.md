# PDF Templates

Tenant PDF templates use Handlebars. Cancellation templates receive the existing booking, item, total, address, and document-number values plus the following refund fields:

- `cancellationDate` — exact cancellation date and time
- `timeBeforeStartLabel` — time before the booking starts, such as „2 Tage“ (whole 24-hour spans from one day on) or „13 Stunden“ (below one day); „nicht verfügbar“ without a time span or once the booking has begun
- `timeBeforeStartText` — the same as the booker reads it, below three days in days and hours („1 Tag und 22 Stunden“); empty without a time span or once the booking has begun
- `appliedTierLabel` — the tier that applied, such as „bis 36 Stunden vor Beginn“ or „bis zum Beginn“, below the lowest deadline „unter 12 Stunden vor Beginn“ or „nach Beginn“; empty without a tier and where the tier did not set the refund (cancellation by the system, override by the administration)
- `hoursBeforeStart` — whole hours before the booking starts
- `daysBeforeStart` / `daysBeforeStartLabel` — whole 24-hour spans before the booking starts; calendar days until 4.4
- `appliedTierHours` / `appliedTierDays` — deadline of the applied tier in hours, and in whole days of 24 hours
- `suggestedRefundPercentage` — tenant-policy proposal
- `refundPercentage` — applied percentage
- `originalAmount` — formatted gross amount of the original invoice (for a series the sum of its members)
- `refundAmount` — formatted refund amount
- `cancellationFee` — formatted retained amount
- `calculationMode` — policy/admin/system explanation
- `adminOverride` — whether an administrator changed the proposal
- `isFullRefund` / `hasNoRefund` / `hasCancellationFee` — template conditions: 100 % refunded, 0 % refunded (for a series: every member), something kept
- `paidInPart` / `paidAmount` / `remainingAmount` — a series of which only some members were paid (then `alreadyPaid` is false): the amount paid and the rest of the settlement, a refund or a payment as `settlement.remaining.label` says
- `refundCalculations` — per-booking values for group cancellations
- `mainContent` — the settlement table (partial `pdfCancellationSettlementTable`): original invoice, its reversal, the share kept with its VAT, the amount paid and the rest, „Verbleibende Erstattung“ where negative, „Verbleibende Zahlung“ where positive
- `settlement` — its rows: `rows[]` and `remaining`, each with `label`, `netto`, `vat`, `brutto` (formatted) and `nettoEur`, `vatEur`, `bruttoEur`

Custom cancellation templates are not rewritten automatically; only a copy still equal to a previous default is brought up to the current one by a migration (`10-12-2026-cancellation-template-partial-refund`). Tenants using a custom `cancellationTemplate` must update wording that promises a full refund or complete invoice reversal before enabling partial refunds.

## Invoice („Rechnung“)

`invoiceTemplate` replaces the default `default-invoice-template.temp.html`. Beside the booking, item, total and address values it receives `daysUntilPaymentDue`, `purposeOfPayment`, `bank`, `iban`, `bic` and `location`, each possibly empty, and:

- `hasBankDetails` — whether the invoice app names a bank, an IBAN or a BIC

The default leaves out what is empty: the payment period, each line of the bank account, the box „Bankverbindung“ without any of them, and the location before the date. The migration `10-12-2026-update-unchanged-invoice-template` gives the current default to tenants whose stored copy still equals the default of v4.4.1 to v4.5.1; changed copies stay as they are.

## Withdrawal receipt („Widerrufbeleg“)

`withdrawalTemplate` replaces the default `default-withdrawal-receipt.temp.html`; `withdrawalNumberPrefix` prefixes the number (`WB` where empty). A withdrawal costs nothing, so the template has no fee or tier values. It receives the booking, item, total and address values plus:

- `title` — „Widerrufbeleg“
- `withdrawalNumber` — the full document number
- `bookingId` — the withdrawn booking
- `withdrawalDate` — date and time the withdrawal was accepted
- `hasOriginalDocument` — whether the booking had an invoice or receipt; then `originalInvoiceNumber` and `originalInvoiceDate`; for a series the numbers of every date's invoice or receipt, each once, separated by commas, and the date of the first
- `originalInvoices[]` — those invoices or receipts one by one, for a sentence on each: `number`, `date`, `amount` (formatted, of the withdrawn dates it was the latest for), and
  - `coversOtherDates` — whether it also covers dates of the series that are not on this receipt: it is then reduced by `amount`, not annulled in full
  - `remainsForOtherDates` — whether it stays in force for one of those dates; false once they are all cancelled, withdrawn or invoiced anew
- `uninvoicedAmount` — formatted amount of the withdrawn dates without an invoice, where others have one; empty otherwise. Together with the `amount` of every invoice it gives `refundAmount`
- `alreadyPaid` — whether the booking was paid: the amount is refunded in full, otherwise the invoiced amount lapses
- `originalAmount` — formatted gross amount of the original invoice, as the withdrawal recorded it: a price changed afterwards does not count, and items and totals are scaled to it
- `refundAmount` / `totalAmount` — formatted amount credited (`totalAmount` negative)
- `totals` — the totals of the table, negative, for a series the sum of its dates
- `mainContent` — the settlement table, laid out like the cancellation receipt's (partial `pdfCancellationSettlementTable`): original invoice, its reversal („Widerruf“), the amount paid and the rest, „Verbleibende Erstattung“ where something was paid, „Verbleibender Betrag“ of 0 otherwise; no row for a share kept, a withdrawal costs nothing
- `settlement` — its rows: `rows[]` and `remaining`, as for the cancellation receipt

The migration `17-12-2026-update-unchanged-withdrawal-template` gives the current default to tenants whose stored copy still equals the default of v4.4.0 to v4.6.0; changed copies stay as they are. A tenant with a template of its own adds the wording for a reduced invoice itself, with `{{#each originalInvoices}}` and `{{#if coversOtherDates}}` in it, followed by `{{#if uninvoicedAmount}}`.

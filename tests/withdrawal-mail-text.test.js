const assert = require("assert");

// Registers the mail helpers.
require("../src/commons/mail-service/mail-service");
const {
  renderSnippet,
} = require("../src/commons/mail-service/templates/template-loader");

/** The text of a snippet, tags dropped and whitespace normalised. */
function text(snippet, data) {
  return renderSnippet(snippet, data)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The customer's note and the staff's reason are plain text: a „<“ in them
 * stays, escaped, instead of cutting the rest of the text off.
 */
describe("the plain text of the withdrawal mails", function () {
  it("keeps the customer's whole note in the tenant's notice", function () {
    const html = renderSnippet("withdrawal-request-notice", {
      withdrawalMessage: "Preis < 50 EUR, bitte <b>prüfen</b>",
    });
    assert.ok(html.includes("Preis &lt; 50 EUR, bitte &lt;b&gt;prüfen"));
  });

  it("keeps the staff's whole reason in the rejection", function () {
    assert.match(
      text("withdrawal-request-rejected", {
        withdrawalRejectionReason: "Termin < 14 Tage, Leistung erbracht",
      }),
      /Termin &lt; 14 Tage, Leistung erbracht/,
    );
  });
});

/**
 * The confirmation of a series' withdrawal reads every date: a free date
 * first does not hide the refund of a paid one after it.
 */
describe("the withdrawal confirmation of a series", function () {
  const { MailType } = require("../src/commons/mail-service/mail-types");
  const withdrawn = (id, audit) => ({ id, cancellationRefund: audit });
  const free = {
    originalAmountEur: 0,
    refundAmountEur: 0,
    cancellationFeeEur: 0,
    appliedRefundPercentage: 100,
    cancelledFrom: "confirmed",
  };
  const paid = {
    originalAmountEur: 40,
    refundAmountEur: 40,
    cancellationFeeEur: 0,
    appliedRefundPercentage: 100,
    cancelledFrom: "confirmed",
    refundState: "open",
  };

  it("refunds the paid date, whatever the order of the dates", function () {
    for (const bookings of [
      [withdrawn("B-1", free), withdrawn("B-2", paid)],
      [withdrawn("B-2", paid), withdrawn("B-1", free)],
    ]) {
      const data = MailType.BOOKING_WITHDRAWAL.templateData({}, { bookings });
      assert.strictEqual(data.refundDue, true);
      assert.strictEqual(data.hasRefundPreview, true);
      assert.strictEqual(data.refundAmountEur, 40);
    }
  });
});

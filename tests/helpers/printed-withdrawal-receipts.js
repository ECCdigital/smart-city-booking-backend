const sinon = require("sinon");
const {
  BookableManager,
} = require("../../src/commons/data-managers/bookable-manager");
const PdfService = require("../../src/commons/pdf-service/pdf-service");
const WithdrawalService = require("../../src/commons/services/payment/withdrawal-service");

/**
 * Lets the withdrawal receipts of an installed lifecycle harness render for
 * real, up to the browser that prints them. `sinon.restore()` ends it.
 *
 * @returns {string[]} The text of every receipt printed from now on, without
 *   markup, whitespace normalised
 */
function printWithdrawalReceipts() {
  const printed = [];
  WithdrawalService.render.restore();
  sinon
    .stub(BookableManager, "getBookables")
    .resolves([{ id: "auto-room", title: "Raum (sofort)" }]);
  sinon.stub(PdfService, "convertToPdf").callsFake(async (html, name) => {
    const body = html.slice(html.indexOf("<body"));
    printed.push(body.replace(/<[^>]+>/g, "").replace(/\s+/g, " "));
    return { buffer: Buffer.from(html), name };
  });
  return printed;
}

module.exports = { printWithdrawalReceipts };

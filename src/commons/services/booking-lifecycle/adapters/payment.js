/**
 * The payment adapter of the booking lifecycle seam: the payment request
 * (glossary "Zahlungsaufforderung") of the tenant's payment provider behind
 * one operation (spec part 2, section 7; mail-stack spec, section 4). The
 * provider answers the form of the request as a value - `{ form: "link" |
 * "invoice" | "pending", paymentUrl?, files? }` - and the lifecycle sends
 * the notice of that form; the issuing of an invoice stays with the
 * provider. A booking without a payment provider answers the step as
 * skipped with `no_payment_provider`, a tenant without a payment service
 * for it with `no_payment_service`.
 */

const PaymentUtils = require("../../../utilities/payment-utils");
const { skip } = require("../pipeline");

const payment = {
  /**
   * @param {{ tenantId: string, bookingIds: string[], paymentProvider: string, groupBookingId?: string|null }} params
   * @returns {Promise<{ form: string, paymentUrl?: string, files?: Object[] }|symbol>}
   *   The provider's answer, or `skip(reason)`
   */
  async requestPayment({
    tenantId,
    bookingIds,
    paymentProvider,
    groupBookingId = null,
  }) {
    if (!paymentProvider) {
      return skip("no_payment_provider");
    }
    const aggregated = Boolean(groupBookingId);
    const paymentService = await PaymentUtils.getPaymentService(
      tenantId,
      aggregated ? bookingIds : bookingIds[0],
      paymentProvider,
      { aggregated, groupBookingId },
    );
    if (!paymentService) {
      return skip("no_payment_service");
    }
    return await paymentService.paymentRequest();
  },
};

module.exports = payment;

const PaymentService = require("./payment-service");
const { PaymentNotificationRejected } = PaymentService;
const { getTenantApp } = require("../../../data-managers/tenant-manager");
const BookingManager = require("../../../data-managers/booking-manager");
const axios = require("axios");
const qs = require("qs");
const crypto = require("crypto");
const createComponentLogger = require("../../../../middleware/logger");
const { PAYMENT_RESULT } = require("../payment-log");
const { DOMAIN } = require("../../authorization/reach");

const logger = createComponentLogger("giro-cockpit-payment-service");

/**
 * GiroCheckout 2.0's endpoint for a payment page, without the old sub-path
 * `/api`; the old address `payment.girosolution.de` takes no transactions
 * from 01.02.2027.
 */
const GIRO_CHECKOUT_URL =
  "https://payment.girocheckout.de/girocheckout/v2/paypage/init";

/**
 * GiroCheckout's `test`: 1 shows the payment methods in test mode, 0 those in
 * live mode. Only a tenant set to `paymentMode: "test"` asks for test mode;
 * a live project in Girocockpit 2.0 has no test methods, and a page asked
 * for with 1 offers none (ECCdigital/tickets#796).
 */
function paypageTestFlag(paymentApp) {
  return paymentApp.paymentMode === "test" ? 1 : 0;
}

class GiroCockpitPaymentService extends PaymentService {
  static GIRO_SUCCESS_CODE = "4000";

  async createPayment() {
    if (this.aggregated) {
      return this.aggregatedPaymentUrl();
    } else {
      return this.createSeparatePaymentUrl();
    }
  }

  async createSeparatePaymentUrl() {
    const paymentUrls = [];
    for (const bookingId of this.bookingIds) {
      const booking = await BookingManager.getBooking(
        bookingId,
        this.tenantId,
        DOMAIN,
      );
      const paymentApp = await getTenantApp(this.tenantId, "giroCockpit");
      const type = "SALE";
      const test = paypageTestFlag(paymentApp);
      const currency = "EUR";

      const merchantTxId = booking.id;
      const amount = Math.round(booking.priceEur * 100 || 0).toString();
      const purpose = `${booking.id} ${paymentApp.paymentPurposeSuffix || ""}`;

      const MERCHANT_ID = paymentApp.paymentMerchantId;
      const PROJECT_ID = paymentApp.paymentProjectId;
      const PROJECT_SECRET = paymentApp.paymentSecret;

      const notifyUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/notify?ids=${merchantTxId}&aggregated=false`;
      const successUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/response?ids=${merchantTxId}&tenant=${this.tenantId}&status=success&paymentMethod=${paymentApp.id}&aggregated=false`;
      const failUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/response?ids=${merchantTxId}&tenant=${this.tenantId}&status=fail&paymentMethod=${paymentApp.id}&aggregated=false`;
      const backUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/response?ids=${merchantTxId}&tenant=${this.tenantId}&status=back&paymentMethod=${paymentApp.id}&aggregated=false`;
      const hash = crypto
        .createHmac("md5", PROJECT_SECRET)
        .update(
          `${MERCHANT_ID}${PROJECT_ID}${merchantTxId}${amount}${currency}${purpose}${type}${test}${successUrl}${backUrl}${failUrl}${notifyUrl}`,
        )
        .digest("hex");

      const data = qs.stringify({
        merchantId: MERCHANT_ID,
        projectId: PROJECT_ID,
        merchantTxId: merchantTxId,
        amount: amount,
        currency: currency,
        purpose: purpose,
        type: type,
        test: test,
        successUrl: successUrl,
        backUrl: backUrl,
        failUrl: failUrl,
        notifyUrl: notifyUrl,
        hash: hash,
      });

      const config = {
        method: "post",
        url: GIRO_CHECKOUT_URL,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        data: data,
      };

      const response = await axios(config);

      if (response.data?.url) {
        logger.debug({ bookingId }, "Payment URL requested");
        paymentUrls.push({ bookingId, url: response.data?.url });
      } else {
        logger.debug(
          { providerStatus: response.data?.rc },
          "could not get payment url.",
        );
        throw new Error("could not get payment url.");
      }
    }
    return paymentUrls;
  }

  async aggregatedPaymentUrl() {
    const bookings = await BookingManager.getBookings(
      this.tenantId,
      this.bookingIds,
      DOMAIN,
    );
    const paymentApp = await getTenantApp(this.tenantId, "giroCockpit");
    const type = "SALE";
    const test = paypageTestFlag(paymentApp);
    const currency = "EUR";

    const merchantTxId = this.groupBookingId
      ? `${this.groupBookingId}`
      : `${this.bookingIds.join(",")}`;
    const amount = Math.round(
      bookings.reduce((acc, booking) => acc + booking.priceEur * 100, 0),
    ).toString();

    const purpose = this.groupBookingId
      ? `${this.groupBookingId} ${paymentApp.paymentPurposeSuffix || ""}`
      : `${this.bookingIds.join(",")} ${paymentApp.paymentPurposeSuffix || ""}`;

    const MERCHANT_ID = paymentApp.paymentMerchantId;
    const PROJECT_ID = paymentApp.paymentProjectId;
    const PROJECT_SECRET = paymentApp.paymentSecret;

    const notifyUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/notify?ids=${merchantTxId}&aggregated=true`;
    const successUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/response?ids=${merchantTxId}&tenant=${this.tenantId}&status=success&paymentMethod=${paymentApp.id}&aggregated=true`;
    const failUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/response?ids=${merchantTxId}&tenant=${this.tenantId}&status=fail&paymentMethod=${paymentApp.id}&aggregated=true`;
    const backUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/response?ids=${merchantTxId}&tenant=${this.tenantId}&status=back&paymentMethod=${paymentApp.id}&aggregated=true`;
    const hash = crypto
      .createHmac("md5", PROJECT_SECRET)
      .update(
        `${MERCHANT_ID}${PROJECT_ID}${merchantTxId}${amount}${currency}${purpose}${type}${test}${successUrl}${backUrl}${failUrl}${notifyUrl}`,
      )
      .digest("hex");

    const data = qs.stringify({
      merchantId: MERCHANT_ID,
      projectId: PROJECT_ID,
      merchantTxId: merchantTxId,
      amount: amount,
      currency: currency,
      purpose: purpose,
      type: type,
      test: test,
      successUrl: successUrl,
      backUrl: backUrl,
      failUrl: failUrl,
      notifyUrl: notifyUrl,
      hash: hash,
    });

    const config = {
      method: "post",
      url: GIRO_CHECKOUT_URL,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      data: data,
    };

    const response = await axios(config);

    if (response.data?.url) {
      logger.debug({ merchantTxId }, "Payment URL requested");
      return [{ bookingIds: this.bookingIds, url: response.data?.url }];
    } else {
      logger.debug(
        { providerStatus: response.data?.rc },
        "could not get payment url.",
      );
      throw new Error("could not get payment url.");
    }
  }

  async paymentNotification(query) {
    const {
      gcMerchantTxId,
      gcResultPayment,
      gcPaymethod,
      gcType,
      gcProjectId,
      gcReference,
      gcBackendTxId,
      gcAmount,
      gcCurrency,
      gcHash,
    } = query;

    try {
      if (!this.bookingIds || !this.tenantId) {
        throw new PaymentNotificationRejected(
          "missing_parameters",
          "Missing parameters",
        );
      }
      const paymentApp = await getTenantApp(this.tenantId, "giroCockpit");
      const PROJECT_SECRET = paymentApp.paymentSecret;

      // Without the hash or the result there is nothing to check: such a
      // notification never matched.
      if (!gcHash || !gcResultPayment) {
        throw new PaymentNotificationRejected(
          "missing_parameters",
          "Hash mismatch",
          gcResultPayment,
        );
      }

      const hashString =
        gcPaymethod +
        gcType +
        gcProjectId +
        gcReference +
        gcMerchantTxId +
        gcBackendTxId +
        gcAmount +
        gcCurrency +
        gcResultPayment;

      const hash = crypto
        .createHmac("md5", PROJECT_SECRET)
        .update(hashString)
        .digest("hex");

      if (gcHash !== hash) {
        logger.debug(
          { hashStringLength: hashString.length },
          "giroCockpit notification hash mismatch",
        );
        throw new PaymentNotificationRejected(
          "hash_mismatch",
          "Hash mismatch",
          gcResultPayment,
        );
      }

      if (gcResultPayment === GiroCockpitPaymentService.GIRO_SUCCESS_CODE) {
        const paymentMapping = {
          1: "GIROPAY",
          17: "GIROPAY",
          18: "GIROPAY",
          2: "EPS",
          12: "IDEAL",
          11: "CREDIT_CARD",
          6: "TRANSFER",
          7: "TRANSFER",
          26: "BLUECODE",
          33: "MAESTRO",
          14: "PAYPAL",
          23: "PAYDIRECT",
          27: "SOFORT",
        };

        await this.handleSuccessfulPayment({
          bookingIds: this.bookingIds,
          tenantId: this.tenantId,
          paymentMethod: paymentMapping[gcPaymethod] || "OTHER",
        });

        return { result: PAYMENT_RESULT.OK, providerStatus: gcResultPayment };
      } else {
        // TODO: remove booking?
        return {
          result: PAYMENT_RESULT.NOT_PAID,
          providerStatus: gcResultPayment,
        };
      }
    } catch (error) {
      throw error;
    }
  }

  async handleSuccessfulPayment({ bookingIds, tenantId, paymentMethod }) {
    await super.handleSuccessfulPayment({
      bookingIds,
      tenantId,
      paymentMethod,
    });
  }

  async testConnection() {
    return { success: false, message: "" };
  }
}

module.exports = GiroCockpitPaymentService;

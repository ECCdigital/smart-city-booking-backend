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

const logger = createComponentLogger("pm-payment-service");

const PM_CHECKOUT_URL_PROD = "https://www.payment.govconnect.de/payment/secure";

const PM_CHECKOUT_URL_TEST =
  "https://payment-test.govconnect.de/payment/secure";

const PM_STATUS_URL_PROD = "https://www.payment.govconnect.de/payment/status";

const PM_STATUS_URL_TEST = "https://payment-test.govconnect.de/payment/status";

class PmPaymentService extends PaymentService {
  static PM_SUCCESS_CODE = 1;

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
      const paymentApp = await getTenantApp(this.tenantId, "pmPayment");
      let PM_CHECKOUT_URL;
      if (paymentApp.paymentMode === "prod") {
        PM_CHECKOUT_URL = PM_CHECKOUT_URL_PROD;
      } else {
        PM_CHECKOUT_URL = PM_CHECKOUT_URL_TEST;
      }

      const amount = Math.round(booking.priceEur * 100 || 0).toString();
      const desc = `${bookingId} ${paymentApp.paymentPurposeSuffix || ""}`;
      const AGS = paymentApp.paymentMerchantId;
      const PROCEDURE = paymentApp.paymentProjectId;
      const PAYMENT_SALT = paymentApp.paymentSecret;

      const notifyUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/notify?ids=${bookingId}`;
      const redirectUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/response?ids=${bookingId}&tenant=${this.tenantId}&paymentMethod=${paymentApp.id}`;

      const hash = crypto
        .createHmac("sha256", PAYMENT_SALT)
        .update(
          `${AGS}|${amount}|${PROCEDURE}|${desc}|${notifyUrl}|${redirectUrl}`,
        )
        .digest("hex");

      const data = qs.stringify({
        ags: AGS,
        amount: amount,
        procedure: PROCEDURE,
        desc: desc,
        notifyURL: notifyUrl,
        redirectURL: redirectUrl,
        hash: hash,
      });

      const config = {
        method: "post",
        url: PM_CHECKOUT_URL,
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

    const paymentApp = await getTenantApp(this.tenantId, "pmPayment");
    let PM_CHECKOUT_URL;
    if (paymentApp.paymentMode === "prod") {
      PM_CHECKOUT_URL = PM_CHECKOUT_URL_PROD;
    } else {
      PM_CHECKOUT_URL = PM_CHECKOUT_URL_TEST;
    }

    const amount = Math.round(
      bookings.reduce((acc, booking) => acc + booking.priceEur * 100, 0),
    );

    const desc = this.groupBookingId
      ? `${this.groupBookingId} ${paymentApp.paymentPurposeSuffix || ""}`
      : `${this.bookingIds.join(",")} ${paymentApp.paymentPurposeSuffix || ""}`;
    const AGS = paymentApp.paymentMerchantId;
    const PROCEDURE = paymentApp.paymentProjectId;
    const PAYMENT_SALT = paymentApp.paymentSecret;

    const notifyUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/notify?ids=${this.bookingIds.join(",")}&aggregated=true`;
    const redirectUrl = `${process.env.BACKEND_URL}/api/${this.tenantId}/payments/response?ids=${this.bookingIds.join(",")}&tenant=${this.tenantId}&paymentMethod=${paymentApp.id}&aggregated=true`;

    const hash = crypto
      .createHmac("sha256", PAYMENT_SALT)
      .update(
        `${AGS}|${amount}|${PROCEDURE}|${desc}|${notifyUrl}|${redirectUrl}`,
      )
      .digest("hex");

    const data = qs.stringify({
      ags: AGS,
      amount: amount,
      procedure: PROCEDURE,
      desc: desc,
      notifyURL: notifyUrl,
      redirectURL: redirectUrl,
      hash: hash,
    });

    const config = {
      method: "post",
      url: PM_CHECKOUT_URL,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      data: data,
    };

    const response = await axios(config);

    if (response.data?.url) {
      logger.debug({ bookingIds: this.bookingIds }, "Payment URL requested");
      return [{ bookingIds: this.bookingIds, url: response.data?.url }];
    } else {
      logger.debug(
        { providerStatus: response.data?.rc },
        "could not get payment url.",
      );
      throw new Error("could not get payment url.");
    }
  }

  async paymentNotification(body) {
    const { ags, txid, payment_method: paymentProvider } = body;

    try {
      if (!this.bookingIds || !this.tenantId) {
        throw new PaymentNotificationRejected(
          "missing_parameters",
          "Missing parameters",
        );
      }

      const paymentApp = await getTenantApp(this.tenantId, "pmPayment");
      let PM_STATUS_URL;
      if (paymentApp.paymentMode === "prod") {
        PM_STATUS_URL = PM_STATUS_URL_PROD;
      } else {
        PM_STATUS_URL = PM_STATUS_URL_TEST;
      }

      const config = {
        method: "get",
        url: `${PM_STATUS_URL}/${ags}/${txid}`,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
      };

      const response = await axios(config);

      const paymentStatus = Number(response.data?.status);

      if (paymentStatus === PmPaymentService.PM_SUCCESS_CODE) {
        const paymentMapping = {
          giropay: "GIROPAY",
          sepa: "TRANSFER",
          creditcard: "CREDIT_CARD",
          paypal: "PAYPAL",
          applepay: "APPLE_PAY",
          googlepay: "GOOGLE_PAY",
        };

        await this.handleSuccessfulPayment({
          bookingIds: this.bookingIds,
          tenantId: this.tenantId,
          paymentMethod:
            paymentMapping[String(paymentProvider || "").toLowerCase()] ||
            "OTHER",
        });

        return {
          result: PAYMENT_RESULT.OK,
          providerStatus: response.data?.status,
        };
      } else {
        // TODO: remove booking?
        logger.debug(
          { providerStatus: response.data?.status },
          "pmPayment status API: not paid",
        );
        return {
          result: PAYMENT_RESULT.NOT_PAID,
          providerStatus: response.data?.status,
        };
      }
    } catch (error) {
      // Without the transaction the status API has nothing to answer.
      if (!(error instanceof PaymentNotificationRejected) && (!ags || !txid)) {
        throw new PaymentNotificationRejected(
          "missing_parameters",
          error.message,
        );
      }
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

module.exports = PmPaymentService;

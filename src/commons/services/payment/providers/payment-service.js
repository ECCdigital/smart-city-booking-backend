const createComponentLogger = require("../../../../middleware/logger");
const { PAYMENT_RESULT } = require("../payment-log");

const logger = createComponentLogger("payment-service");

/**
 * A notification of a provider the provider refuses to take: forged, or
 * without what it needs to check it. `reason` is the code of the log line
 * `payment.notification` (`hash_mismatch`, `missing_parameters`, ...),
 * `providerStatus` the provider's raw status code where it sent one. The
 * controller answers it as any other error of a notification.
 */
class PaymentNotificationRejected extends Error {
  /**
   * @param {string} reason
   * @param {string} message
   * @param {string|number} [providerStatus]
   */
  constructor(reason, message, providerStatus) {
    super(message);
    this.name = "PaymentNotificationRejected";
    this.reason = reason;
    this.providerStatus = providerStatus;
  }

  /** The result of the notification, as `paymentNotification` answers one. */
  get outcome() {
    return {
      result: PAYMENT_RESULT.REJECTED,
      reason: this.reason,
      providerStatus: this.providerStatus,
    };
  }
}

class PaymentService {
  /**
   * @param {string} tenantId
   * @param {string|string[]} bookingIds
   * @param {object} [options]
   */
  constructor(tenantId, bookingIds, options = {}) {
    this.tenantId = tenantId;
    this.bookingIds = Array.isArray(bookingIds) ? bookingIds : [bookingIds];
    this.aggregated = !!options.aggregated;
    this.groupBookingId = options.groupBookingId || null;
  }

  createPayment() {
    throw new Error("createPayment not implemented");
  }

  createSeparateInvoices() {
    throw new Error("createSeparateInvoices not implemented");
  }

  createAggregatedInvoice() {
    throw new Error("createAggregatedInvoice not implemented");
  }

  /**
   * Takes a provider's notification about the payment of the bookings.
   * Every provider answers the same result: `ok` with the transition `pay`
   * done, `not_paid`, or `skipped` with its `reason`, each with the
   * provider's raw status code in `providerStatus`. A notification it
   * refuses throws `PaymentNotificationRejected`.
   *
   * @param {Object} notification The query or body the provider sent
   * @returns {Promise<{ result: PAYMENT_RESULT.OK | "not_paid" | "skipped", reason?: string, providerStatus?: string|number }>}
   */
  // eslint-disable-next-line no-unused-vars
  paymentNotification(notification) {
    throw new Error("paymentNotification not implemented");
  }

  async paymentResponse() {
    const InstanceManager = require("../../../data-managers/instance-manager");
    const instance = await InstanceManager.getInstance();

    let checkoutUrl;

    if (
      instance &&
      !instance.checkout.useLegacyCheckout &&
      instance.checkout.checkoutUrl
    ) {
      checkoutUrl = `${instance.checkout.checkoutUrl}/checkout/status?bookingId=${this.bookingIds.join(",")}&tenantId=${this.tenantId}`;
    } else {
      checkoutUrl =
        `${process.env.FRONTEND_URL}/checkout/status` +
        `?ids=${this.bookingIds.join(",")}&tenant=${this.tenantId}`;
    }

    return checkoutUrl;
  }

  /**
   * The payment request (glossary "Zahlungsaufforderung") as a value, for
   * the notify step of the booking lifecycle to send (mail-stack spec,
   * section 4): a provider that takes the customer to a payment page
   * answers the link to the storefront's redirection, which starts the
   * payment of the bookings when it is opened. The invoice provider
   * answers the invoice it issues, or the announcement of one to follow.
   * No provider mails.
   *
   * @returns {Promise<{ form: "link" | "invoice" | "pending", paymentUrl?: string, files?: Array<{ name: string, buffer: Buffer }> }>}
   */
  async paymentRequest() {
    return { form: "link", paymentUrl: this.paymentRedirectionUrl() };
  }

  /** The storefront's page that starts the payment of the bookings. */
  paymentRedirectionUrl() {
    return `${process.env.FRONTEND_URL}/payment/redirection?ids=${this.bookingIds.join(",")}&tenant=${this.tenantId}&aggregated=${this.aggregated ? "true" : "false"}`;
  }

  /**
   * A successful payment is the transition `pay` of the lifecycle, set off
   * by the payment (glossary "Auslöser"): of the group the webhook names
   * or the first booking belongs to where the payment was aggregated, of
   * every booking named otherwise. The lifecycle's guard - a booking paid
   * already, a group whose members differ in state - and a missing
   * booking or group throw as the 409 and 404 they are.
   */
  async handleSuccessfulPayment({ bookingIds, tenantId, paymentMethod }) {
    const {
      bookingLifecycle,
      groupBookingLifecycle,
      TRIGGER,
    } = require("../../booking-lifecycle");
    if (this.aggregated) {
      const { groupBookingIdOf } = require("../../documents/document-issuance");
      const groupBookingId = await groupBookingIdOf({
        tenantId,
        bookingIds,
        groupBookingId: this.groupBookingId,
      });
      await groupBookingLifecycle.pay(tenantId, groupBookingId, {
        trigger: TRIGGER.PAYMENT,
        paymentMethod,
      });
    } else {
      for (const bookingId of bookingIds) {
        await bookingLifecycle.pay(tenantId, bookingId, {
          trigger: TRIGGER.PAYMENT,
          paymentMethod,
        });
      }
    }
  }

  async testConnection() {
    return { success: true, message: "Connection successful" };
  }
}

module.exports = PaymentService;
module.exports.PaymentNotificationRejected = PaymentNotificationRejected;

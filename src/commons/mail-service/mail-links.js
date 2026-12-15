/**
 * The addresses a booking notice links to, built from `STORE_FRONT_URL`
 * (the storefront) and `FRONTEND_URL` (the Admin UI). Pure URL
 * construction: whether a link applies (the public status view enabled, the
 * booking cancellable and live) is decided by the caller, `render.js`. The
 * variable catalog of `mail-snippet-overrides.js` builds its sample links
 * from the same functions.
 */

const {
  isGuestBooking,
  linkHolds,
  signCustomerUploadGroupLink,
  signCustomerUploadLink,
} = require("../services/customer-upload/customer-upload-link");
const {
  signCancellationToken,
} = require("../services/booking/cancellation-link");

/** The public status page of a booking - the QR code's address. */
function bookingStatusUrl(booking, tenantId) {
  return `${process.env.FRONTEND_URL}/booking/status/${tenantId}?id=${booking.id}&name=${encodeURIComponent(booking.name)}`;
}

/**
 * The page where the customer requests the cancellation of a booking: the
 * storefront's, or the Admin UI's without `STORE_FRONT_URL`, with the
 * booking's signed token. Whoever has the link may send the request.
 *
 * @param {Object} booking
 * @param {string} tenantId
 * @param {string} [token] In place of the signed one: a sample names none
 *   that holds
 * @returns {string}
 */
function cancellationUrl(
  booking,
  tenantId,
  token = signCancellationToken({ tenantId, bookingId: booking.id }),
) {
  const tenantPart = encodeURIComponent(tenantId);
  const bookingPart = encodeURIComponent(booking.id);
  const tokenPart = encodeURIComponent(token);
  return hasStoreFront()
    ? `${storeFrontBase()}/cancellation/${tenantPart}/${bookingPart}?token=${tokenPart}`
    : `${process.env.FRONTEND_URL}/booking/request-reject/${tenantPart}?id=${bookingPart}&token=${tokenPart}`;
}

/**
 * The page where the customer confirms a cancellation request: the
 * storefront's, or the Admin UI's without `STORE_FRONT_URL`. The id of the
 * request is the secret of the link.
 *
 * @param {Object} booking
 * @param {string} tenantId
 * @param {string} hookId The id of the request
 * @returns {string}
 */
function cancellationConfirmationUrl(booking, tenantId, hookId) {
  const tenantPart = encodeURIComponent(tenantId);
  const bookingPart = encodeURIComponent(booking.id);
  const hookPart = encodeURIComponent(hookId);
  return hasStoreFront()
    ? `${storeFrontBase()}/cancellation/${tenantPart}/${bookingPart}/confirm?hookId=${hookPart}`
    : `${process.env.FRONTEND_URL}/booking/verify-reject/${tenantPart}?id=${bookingPart}&hookId=${hookPart}`;
}

/**
 * The customer's withdrawal of a booking: a mail to the tenant's address,
 * subject and body naming the booking and signed with the name of the
 * booking, which the tenant's staff then checks. A withdrawal is not a
 * cancellation: nothing changes on the booking by itself.
 */
function withdrawalUrl(tenantMail, bookingRef, customerName = "") {
  const subject = `Widerruf der Buchung ${bookingRef}`;
  const body = [
    "Sehr geehrte Damen und Herren,",
    "",
    `hiermit widerrufe ich den von mir abgeschlossenen Vertrag für die Buchung ${bookingRef}.`,
    "Bitte bestätigen Sie den erfolgreichen Widerruf.",
    "",
    "Mit freundlichen Grüßen",
    customerName,
  ]
    .join("\r\n")
    .trimEnd();
  return `mailto:${tenantMail}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/**
 * The admin links of the supervision notices (glossary
 * "Aufsichtsmitteilung"): `FRONTEND_URL` is the Admin UI. The tenant owner
 * lands on the overview of their tenants, the instance owner on the
 * instance's tenant list.
 */
function adminDashboardUrl() {
  return `${process.env.FRONTEND_URL}/dashboard`;
}

function adminInstanceTenantsUrl() {
  return `${process.env.FRONTEND_URL}/instance/mandanten`;
}

/**
 * The open reports in the review queue of the instance (glossary
 * „Meldung“), for the instance owner.
 */
function adminInstanceReportsUrl() {
  return `${process.env.FRONTEND_URL}/instance/review-queue?tab=reports`;
}

/**
 * The members of a tenant in the Admin UI (`FRONTEND_URL`), the tenant
 * named by `?tenant=` so the owner lands in the right one.
 */
function adminTenantMembersUrl(tenantId) {
  return `${process.env.FRONTEND_URL}/tenant/members?tenant=${encodeURIComponent(tenantId)}`;
}

const storeFrontBase = () =>
  (process.env.STORE_FRONT_URL || "").replace(/\/+$/, "");

/** Whether the instance runs a storefront (`STORE_FRONT_URL`). */
function hasStoreFront() {
  return storeFrontBase() !== "";
}

/**
 * Whether the customer of a booking hands proofs in with the booking's
 * signed link: a guest always, everyone where the instance runs no
 * storefront (no `STORE_FRONT_URL`) - there is no account page then, and
 * the link opens the page of the Admin UI.
 */
function usesSignedLink(booking) {
  return isGuestBooking(booking) || !hasStoreFront();
}

/**
 * The storefront's page „Nachweise einreichen“,
 * under the customer's account, opened at the upload field of the booking
 * where both are named; none without `STORE_FRONT_URL`.
 */
function customerUploadProofsUrl(bookingId = null, fieldId = null) {
  const base = storeFrontBase();
  if (!base) return "";
  const url = `${base}/account/proofs`;
  if (!bookingId) return url;
  const query = new URLSearchParams({ booking: bookingId });
  if (fieldId) query.set("field", fieldId);
  return `${url}?${query}`;
}

/**
 * The page „Nachweise einreichen“ of a guest: the
 * storefront's page without account and menu, with the booking's signed
 * link, opened at the upload field where one is named. None without
 * `STORE_FRONT_URL`, nor for a booking whose link no longer holds.
 */
function customerUploadGuestUrl(booking, fieldId = null) {
  return signedProofsUrl(storeFrontBase(), "/proofs", booking, fieldId);
}

/**
 * The page „Nachweise einreichen“ of the Admin UI (`FRONTEND_URL`), for an
 * instance without a storefront: as the storefront's page of a guest, with
 * the booking's signed link, without a sign-in - like the cancellation
 * request. None without `FRONTEND_URL`, nor for a booking whose link no
 * longer holds.
 */
function customerUploadAdminUrl(booking, fieldId = null) {
  const base = (process.env.FRONTEND_URL || "").replace(/\/+$/, "");
  return signedProofsUrl(base, "/booking/proofs", booking, fieldId);
}

function signedProofsUrl(base, path, booking, fieldId) {
  if (!base || !booking || !linkHolds(booking)) return "";
  return proofsPageUrl(base, path, signCustomerUploadLink(booking), fieldId);
}

function proofsPageUrl(base, path, link, fieldId) {
  const query = new URLSearchParams({ link });
  if (fieldId) query.set("field", fieldId);
  return `${base}${path}?${query}`;
}

/**
 * The page „Nachweise einreichen“ for all bookings of a series, with the
 * link of the group: the button of a series' mail where the customer hands
 * proofs in with a signed link - the storefront's page of a guest, or the
 * Admin UI's page where the instance runs no storefront. None for a
 * booking person with a storefront (the page under the account), without
 * the address of the page, nor once no booking of the series' link still
 * holds.
 *
 * @param {string} tenantId
 * @param {string} groupBookingId
 * @param {Object[]} bookings The bookings of the group
 * @returns {string}
 */
function customerUploadSeriesUrl(tenantId, groupBookingId, bookings) {
  if (!groupBookingId || !bookings.some((booking) => linkHolds(booking))) {
    return "";
  }
  const [base, path] = hasStoreFront()
    ? [isGuestBooking(bookings[0]) ? storeFrontBase() : "", "/proofs"]
    : [(process.env.FRONTEND_URL || "").replace(/\/+$/, ""), "/booking/proofs"];
  if (!base) return "";
  return proofsPageUrl(
    base,
    path,
    signCustomerUploadGroupLink(tenantId, groupBookingId),
    null,
  );
}

/**
 * The way of a booking's customer to hand proofs in: a guest's signed link,
 * the page under the account for everyone else. Without a storefront every
 * customer gets the signed link to the page of the Admin UI.
 */
function customerUploadUrlOf(booking, fieldId = null) {
  if (!hasStoreFront()) return customerUploadAdminUrl(booking, fieldId);
  return isGuestBooking(booking)
    ? customerUploadGuestUrl(booking, fieldId)
    : customerUploadProofsUrl(booking?.id, fieldId);
}

/**
 * A booking in the Admin UI (`FRONTEND_URL`), the tenant named by
 * `?tenant=` so the staff lands in the right one - where they check its
 * customer uploads.
 */
function adminBookingUrl(tenantId, bookingId) {
  return `${process.env.FRONTEND_URL}/bookings/${encodeURIComponent(bookingId)}?tenant=${encodeURIComponent(tenantId)}`;
}

/**
 * A group booking in the Admin UI (its Serienbuchungsseite), the tenant
 * named as for a booking - where the staff checks an upload handed in for
 * several bookings of the group.
 */
function adminGroupBookingUrl(tenantId, groupBookingId) {
  return `${process.env.FRONTEND_URL}/group-bookings/${encodeURIComponent(groupBookingId)}?tenant=${encodeURIComponent(tenantId)}`;
}

module.exports = {
  bookingStatusUrl,
  customerUploadProofsUrl,
  customerUploadGuestUrl,
  customerUploadUrlOf,
  customerUploadSeriesUrl,
  hasStoreFront,
  usesSignedLink,
  cancellationUrl,
  cancellationConfirmationUrl,
  withdrawalUrl,
  adminDashboardUrl,
  adminInstanceTenantsUrl,
  adminInstanceReportsUrl,
  adminTenantMembersUrl,
  adminBookingUrl,
  adminGroupBookingUrl,
};

/**
 * The withdrawal request (glossary "Widerrufsanfrage"):
 * a private customer's withdrawal sent through the storefront's form, kept
 * as a hook `WITHDRAWAL_REQUEST` at the booking until the tenant's staff
 * accept or reject it. The booking keeps its state and stays booked
 * meanwhile.
 *
 * This module holds what the lifecycle, the controllers and the mails share:
 * the check of the form's fields, the hook of a booking, the signed token of
 * the mail link and the link itself.
 */

const crypto = require("crypto");
const { BadRequestError, ConflictError } = require("../../../errors/BaseError");
const { BOOKING_HOOK_TYPES } = require("../../entities/booking/bookingHook");
const { LIVE_STATUSES } = require("../booking-lifecycle/booking-state");
const { decryptBankDetails } = require("../../utilities/bank-details");

/** How a paid booking's refund reaches the customer. */
const REFUND_METHOD = Object.freeze({
  /** A note for the staff: refund the way it was paid. */
  ORIGINAL: "ORIGINAL_PAYMENT",
  /** A transfer to the account the customer names. */
  BANK: "BANK_TRANSFER",
});

/** The longest message to the tenant the form takes. */
const MESSAGE_MAX_LENGTH = 2000;

/**
 * The customer's optional message to the tenant, trimmed and cut to
 * `MESSAGE_MAX_LENGTH`; "" without one.
 */
function withdrawalMessageOf(value) {
  return typeof value === "string"
    ? value.trim().slice(0, MESSAGE_MAX_LENGTH)
    : "";
}

const IBAN_SHAPE = /^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/;
const BIC_SHAPE = /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

function compact(value) {
  return String(value ?? "")
    .replace(/\s+/g, "")
    .toUpperCase();
}

/**
 * A field of the form as text: itself where it is a string, "" where it is
 * missing, `null` where it is anything else - an object, an array, a
 * number - which the check refuses.
 */
function textOf(value) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : null;
}

/** ISO 13616: the shape, then the mod-97 remainder of 1. */
function isValidIban(value) {
  const iban = compact(value);
  if (!IBAN_SHAPE.test(iban)) return false;
  const numeric = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) =>
    String(c.charCodeAt(0) - 55),
  );
  let remainder = 0;
  for (let i = 0; i < numeric.length; i += 7) {
    remainder = Number(String(remainder) + numeric.slice(i, i + 7)) % 97;
  }
  return remainder === 1;
}

/** ISO 9362: 8 or 11 characters. */
function isValidBic(value) {
  return BIC_SHAPE.test(compact(value));
}

/**
 * The fields of a withdrawal request as the backend keeps them, checked:
 * nothing for an unpaid booking; for a paid one the refund, and with the
 * transfer the account holder, a valid IBAN, a valid BIC where one is given
 * and the customer's consent. A bank field that is no text is refused with
 * its code.
 *
 * @param {{ refundMethod?: string, bankDetails?: Object, consent?: boolean }} input
 * @param {{ paid: boolean }} options
 * @returns {{ refundMethod: string|null, bankDetails: Object|null }}
 * @throws {BadRequestError} `refund_method_required`,
 *   `account_holder_required`, `iban_invalid`, `bic_invalid`,
 *   `consent_required`
 */
function checkWithdrawalRequest(input = {}, { paid }) {
  if (!paid) {
    return { refundMethod: null, bankDetails: null };
  }
  const { refundMethod } = input;
  if (!Object.values(REFUND_METHOD).includes(refundMethod)) {
    throw new BadRequestError("refund_method_required");
  }
  if (refundMethod === REFUND_METHOD.ORIGINAL) {
    return { refundMethod, bankDetails: null };
  }

  const details = input.bankDetails || {};
  // A field that is no text is wrong as it is, not turned into one.
  const accountHolder = textOf(details.accountHolder)?.trim();
  if (!accountHolder) {
    throw new BadRequestError("account_holder_required");
  }
  const ibanText = textOf(details.iban);
  if (ibanText === null || !isValidIban(ibanText)) {
    throw new BadRequestError("iban_invalid");
  }
  const iban = compact(ibanText);
  const bicText = textOf(details.bic);
  if (bicText === null) {
    throw new BadRequestError("bic_invalid");
  }
  const bic = compact(bicText);
  if (bic && !isValidBic(bic)) {
    throw new BadRequestError("bic_invalid");
  }
  if (input.consent !== true) {
    throw new BadRequestError("consent_required");
  }
  return {
    refundMethod,
    bankDetails: { accountHolder, iban, ...(bic ? { bic } : {}) },
  };
}

/**
 * The open withdrawal request of a booking, its hook; `null` without one or
 * on a booking that is no longer live.
 */
function openWithdrawalRequestOf(booking) {
  if (!booking || !LIVE_STATUSES.includes(booking.status)) return null;
  return (
    (booking.hooks || []).find(
      (hook) => hook?.type === BOOKING_HOOK_TYPES.WITHDRAWAL_REQUEST,
    ) || null
  );
}

/** The conflict of an acceptance whose request is no longer the one seen. */
const REQUEST_CHANGED = "withdrawal_request_changed";

/**
 * The id of the request the staff saw when they accepted (ticket 1559): a
 * hook id, or `null` where they saw none - a withdrawal by mail. It must be
 * named (`BadRequestError withdrawal_request_id_required`), and it must be
 * the request open now (`ConflictError withdrawal_request_changed`): one
 * rejected and sent again meanwhile is another request, with other bank
 * details.
 *
 * @param {Object} booking The booking as read
 * @param {string|null|undefined} requestId The id the staff saw
 * @returns {string|null} The id
 */
function seenWithdrawalRequestIdOf(booking, requestId) {
  if (requestId === undefined) {
    throw new BadRequestError("withdrawal_request_id_required", {
      bookingId: booking.id,
    });
  }
  if ((openWithdrawalRequestOf(booking)?.id ?? null) !== requestId) {
    throw new ConflictError(REQUEST_CHANGED, { bookingId: booking.id });
  }
  return requestId;
}

/**
 * The condition the acceptance writes under (`store.save` with
 * `expectHook`): the booking still carries the request seen - its hook by
 * id - or, where none was seen, none at all. So a request that replaced it
 * between the read and the write is not taken over as accepted.
 *
 * @param {string|null} requestId The id the staff saw
 * @returns {{ type: string, id: string|null, conflict: string }}
 */
function seenWithdrawalRequestCondition(requestId) {
  return {
    type: BOOKING_HOOK_TYPES.WITHDRAWAL_REQUEST,
    id: requestId,
    conflict: REQUEST_CHANGED,
  };
}

/**
 * The bank details of a booking's withdrawal request, decrypted, open or -
 * on a withdrawn booking - kept as its history; `null` without. The
 * withdrawal receipt issued again names them.
 */
function withdrawalRequestBankDetailsOf(booking) {
  const hook = (booking?.hooks || []).find(
    (entry) => entry?.type === BOOKING_HOOK_TYPES.WITHDRAWAL_REQUEST,
  );
  return hook?.payload?.bankDetails
    ? decryptBankDetails(hook.payload.bankDetails)
    : null;
}

/** The hooks of a booking without its withdrawal request. */
function withoutWithdrawalRequest(hooks = []) {
  return hooks.filter(
    (hook) => hook?.type !== BOOKING_HOOK_TYPES.WITHDRAWAL_REQUEST,
  );
}

const TOKEN_KIND = Object.freeze({ BOOKING: "b", GROUP: "g" });

function tokenSecret() {
  const secret = process.env.CRYPTO_SECRET;
  if (!secret) {
    throw new Error("CRYPTO_SECRET is missing");
  }
  return secret;
}

function signatureOf(tenantId, kind, id) {
  return crypto
    .createHmac("sha256", tokenSecret())
    .update(`withdrawal-request:${tenantId}:${kind}:${id}`)
    .digest("base64url");
}

/**
 * The token of the withdrawal link in the booking mails: bound to one
 * booking or one group of a tenant, signed with `CRYPTO_SECRET`. It
 * carries no expiry; whether the withdrawal is still offered decides the
 * backend when the form is sent (14 days from the booking).
 *
 * @param {{ tenantId: string, bookingId?: string, groupBookingId?: string }} subject
 * @returns {string}
 */
function signWithdrawalToken({ tenantId, bookingId, groupBookingId }) {
  const kind = groupBookingId ? TOKEN_KIND.GROUP : TOKEN_KIND.BOOKING;
  const id = groupBookingId || bookingId;
  const head = Buffer.from(`${kind}:${id}`).toString("base64url");
  return `${head}.${signatureOf(tenantId, kind, id)}`;
}

/**
 * What a token is valid for: `{ bookingId }` or `{ groupBookingId }`, or
 * `null` for a token that is malformed or not signed for this tenant.
 *
 * @param {string} token
 * @param {string} tenantId
 * @returns {{ bookingId?: string, groupBookingId?: string }|null}
 */
function readWithdrawalToken(token, tenantId) {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const [head, signature] = token.split(".", 2);
  let kind;
  let id;
  try {
    [kind, id] = Buffer.from(head, "base64url").toString("utf8").split(":");
  } catch {
    return null;
  }
  if (!id || !Object.values(TOKEN_KIND).includes(kind)) return null;
  const expected = Buffer.from(signatureOf(tenantId, kind, id));
  const given = Buffer.from(String(signature));
  if (
    expected.length !== given.length ||
    !crypto.timingSafeEqual(expected, given)
  ) {
    return null;
  }
  return kind === TOKEN_KIND.GROUP ? { groupBookingId: id } : { bookingId: id };
}

/**
 * The storefront's withdrawal form of a booking, with the token for a
 * group where the mail is the group's; `null` without `STORE_FRONT_URL`.
 * The form is addressed by a booking, the first of a group.
 */
function withdrawalFormUrl({ tenantId, bookingId, groupBookingId }) {
  const base = (process.env.STORE_FRONT_URL || "").replace(/\/+$/, "");
  if (!base || !bookingId) return null;
  const token = signWithdrawalToken({ tenantId, bookingId, groupBookingId });
  return `${base}/withdrawal/${encodeURIComponent(tenantId)}/${encodeURIComponent(
    bookingId,
  )}?token=${encodeURIComponent(token)}`;
}

/**
 * The reason of a rejection, trimmed: mandatory (`BadRequestError
 * reason_required`).
 */
function requiredReasonOf(reason) {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (!trimmed) throw new BadRequestError("reason_required");
  return trimmed;
}

module.exports = {
  REFUND_METHOD,
  withdrawalMessageOf,
  checkWithdrawalRequest,
  requiredReasonOf,
  openWithdrawalRequestOf,
  REQUEST_CHANGED,
  seenWithdrawalRequestIdOf,
  seenWithdrawalRequestCondition,
  withdrawalRequestBankDetailsOf,
  withoutWithdrawalRequest,
  signWithdrawalToken,
  readWithdrawalToken,
  withdrawalFormUrl,
};

/**
 * The check of an IBAN and a BIC a customer enters, the one of the
 * withdrawal request and of the cancellation request. Both are read without
 * spaces and upper-cased.
 */

const { BadRequestError } = require("../../errors/BaseError");

const IBAN_SHAPE = /^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/;
const BIC_SHAPE = /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

/** ISO 13616: the shape, then the mod-97 remainder of 1. */
function isValidIban(iban) {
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
const isValidBic = (bic) => BIC_SHAPE.test(bic);

/**
 * A field as it is kept, checked where it is given: "" for a field missing
 * or blank, the code for one that is wrong - or no text at all.
 */
function checked(value, isValid, code) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new BadRequestError(code);
  const compact = value.replace(/\s+/g, "").toUpperCase();
  if (compact && !isValid(compact)) throw new BadRequestError(code);
  return compact;
}

/**
 * @param {*} value The IBAN as a request sends it
 * @returns {string} Without spaces and upper-cased; "" where none is given
 * @throws {BadRequestError} `iban_invalid`
 */
const checkedIban = (value) => checked(value, isValidIban, "iban_invalid");

/**
 * @param {*} value The BIC as a request sends it
 * @returns {string} Without spaces and upper-cased; "" where none is given
 * @throws {BadRequestError} `bic_invalid`
 */
const checkedBic = (value) => checked(value, isValidBic, "bic_invalid");

module.exports = { checkedIban, checkedBic };

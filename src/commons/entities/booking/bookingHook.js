const { v4: uuidv4 } = require("uuid");
const { bookingHookSchemaDefinition } = require("../../schemas/bookingSchema");
const SchemaUtils = require("../../utilities/schemaUtils");
const { maskBankDetails } = require("../../utilities/bank-details");

const BOOKING_HOOK_TYPES = Object.freeze({
  REJECT: "REJECT",
  // The withdrawal request of the storefront's form:
  // the refund chosen and the bank details, encrypted, until the staff decide.
  WITHDRAWAL_REQUEST: "WITHDRAWAL_REQUEST",
});

class BookingHook {
  constructor(params = {}) {
    const defaults = SchemaUtils.createDefaults(bookingHookSchemaDefinition);
    Object.assign(this, defaults, params);

    // Generate ID if not provided
    if (!this.id) {
      this.id = uuidv4();
    }
  }

  validate() {
    SchemaUtils.validate(this, bookingHookSchemaDefinition);

    if (!Object.values(BOOKING_HOOK_TYPES).includes(this.type)) {
      throw new Error(`Invalid hook type: ${this.type}`);
    }

    return true;
  }

  /**
   * The hook as the API answers it: the bank details of a cancellation
   * or withdrawal request only masked. Mongoose stores the
   * hook's own fields and never calls this.
   */
  toJSON() {
    if (!this.payload?.bankDetails) {
      return { ...this };
    }
    return {
      ...this,
      payload: {
        ...this.payload,
        bankDetails: maskBankDetails(this.payload.bankDetails),
      },
    };
  }

  static create(params) {
    const hook = new BookingHook(params);
    hook.validate();
    return hook;
  }
}

module.exports = {
  BookingHook,
  BOOKING_HOOK_TYPES,
};

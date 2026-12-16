const { Double } = require("mongodb");
const { Schema } = require("mongoose");
const { mediaReferenceSchema } = require("./mediaSchema");
const {
  customerUploadReferenceSchema,
  customerUploadRequestSchema,
  customerUploadNoticeSchema,
} = require("./customerUploadReferenceSchema");
const {
  STATUSES,
  CANCELLED_FROM_STATUSES,
  WITHDRAWN_FROM_STATUSES,
} = require("../services/booking-lifecycle/booking-state");
const {
  REFUND_STATE,
} = require("../services/payment/cancellation-refund-service");
const { BOOKED_VIA } = require("../services/checkout/booked-via");

const bookingHookSchemaDefinition = {
  id: { type: String, required: true },
  type: { type: String, required: true },
  timeCreated: { type: Double, default: () => Date.now() },
  payload: { type: Object, default: {} },
};

const customFieldValueSchema = new Schema(
  {
    fieldId: { type: String, required: true },
    value: { type: Schema.Types.Mixed, default: null },
  },
  { _id: false },
);

const originalCancellationDocumentSchema = new Schema(
  {
    number: { type: String, default: "" },
    timeCreated: { type: Double, default: null },
  },
  { _id: false },
);

const cancellationAuditSchema = new Schema(
  {
    cancelledAt: { type: Double, required: true },
    hoursBeforeStart: { type: Number, default: null },
    // Calendar days of an audit stored before 4.5, with `appliedTierDays`.
    daysBeforeStart: { type: Number, default: null },
    originalAmountEur: { type: Number, required: true, min: 0 },
    suggestedRefundPercentage: {
      type: Number,
      required: true,
      min: 0,
      max: 100,
    },
    appliedRefundPercentage: {
      type: Number,
      required: true,
      min: 0,
      max: 100,
    },
    refundAmountEur: { type: Number, required: true, min: 0 },
    cancellationFeeEur: { type: Number, required: true, min: 0 },
    appliedTierHours: { type: Number, default: null, min: 0 },
    appliedTierDays: { type: Number, default: null, min: 0 },
    origin: {
      type: String,
      required: true,
      enum: ["user", "admin", "system"],
    },
    adminOverride: { type: Boolean, required: true },
    // A request the administration or the system turned down: refunded in
    // full, outside the tiers. Absent on audits written before.
    rejection: { type: Boolean, default: undefined },
    cancelledByUserId: { type: String, default: null },
    // The state the booking was cancelled or withdrawn from; `reinstate`
    // returns a cancelled one to it and the entity derives `isPayed` of
    // either from it. A withdrawal can also come from `requested`.
    cancelledFrom: {
      type: String,
      enum: [
        ...new Set([...CANCELLED_FROM_STATUSES, ...WITHDRAWN_FROM_STATUSES]),
      ],
      default: undefined,
    },
    originalDocumentRef: {
      type: originalCancellationDocumentSchema,
      default: undefined,
    },
  },
  { _id: false },
);

// The refund audit as the booking carries it: with the refund state
// (glossary "Erstattungsstand"), present only where a refund is due. The
// audit a cancellation document carries has none.
const cancellationRefundSchema = cancellationAuditSchema.clone().add({
  // The run of a series' cancellation that is not through with all its dates
  // yet: until it is, the cancellation may still be taken back.
  pendingRun: { type: String, default: undefined },
  // The cancellation requests that ended meanwhile, for the booking should
  // the cancellation be taken back: whether each stands or failed.
  endedRequests: {
    type: [{ _id: false, id: String, settled: Boolean }],
    default: undefined,
  },
  refundState: {
    type: String,
    enum: Object.values(REFUND_STATE),
    default: undefined,
  },
  refundCompletedAt: { type: Double, default: undefined },
  refundCompletedByUserId: { type: String, default: undefined },
  // The fee an unpaid booking still owes after its cancellation: `open`
  // until the administration marks it paid, present only where one is owed.
  paymentState: {
    type: String,
    enum: Object.values(REFUND_STATE),
    default: undefined,
  },
  paymentCompletedAt: { type: Double, default: undefined },
  paymentCompletedByUserId: { type: String, default: undefined },
});

const attachmentSchemaDefinition = {
  type: {
    type: String,
    required: true,
  },
  title: { type: String },
  name: { type: String },
  bookableId: { type: String },
  // The checkout copies the reference of the bookable attachment through, so
  // the mail path can load the file from the media library instead of calling
  // the platform's own public URL (§4.8). `url` stays the legacy address.
  reference: { type: mediaReferenceSchema, default: undefined },
  url: { type: String },
  accepted: { type: Boolean },
  invoiceId: { type: String },
  receiptId: { type: String },
  cancellationId: { type: String },
  withdrawalId: { type: String },
  revision: { type: Number },
  timeCreated: { type: Double },
  mailAttach: { type: Boolean },
  cancellation: { type: cancellationAuditSchema, default: undefined },
};

const bookingSchemaDefinition = {
  id: { type: String, required: true, unique: true },
  tenantId: { type: String, required: true, ref: "Tenant" },
  assignedUserId: { type: String, ref: "User", default: "" },
  // The Buchungsweg (booked-via.js), set once when the checkout creates the
  // booking. No default: a booking from before it has none.
  bookedVia: { type: String, enum: BOOKED_VIA },
  attachments: {
    type: [new Schema(attachmentSchemaDefinition, { _id: false })],
    default: [],
  },
  bookableItems: {
    type: [Object],
    required: true,
    default: [],
    minItems: 1,
  },
  comment: { type: String, default: "" },
  internalComments: { type: String, default: "" },
  rejectionReason: { type: String, default: "" },
  company: { type: String, default: "" },
  // Private or business booking, as the booker answers it at the checkout
  // (business-booking.js). No default: a booking from before has none and
  // reads off `company`.
  isBusiness: { type: Boolean },
  couponCode: { type: String, default: "" },
  // The booking state, the one source of truth (booking-state.js). The
  // three flags below are derived from it by the entity on every write and
  // stay for the readers that query them.
  status: { type: String, enum: STATUSES, required: true },
  isCommitted: { type: Boolean, default: false },
  isPayed: { type: Boolean, default: false },
  isRejected: { type: Boolean, default: false },
  location: { type: String, default: "" },
  accessInfo: { type: [Object], default: [] },
  mail: {
    type: String,
    required: true,
    format: "multiEmail",
  },
  name: { type: String, default: "" },
  paymentProvider: {
    type: String,
    default: "",
    // Required only of an unpaid booking with a price: it says how the
    // tenant asks for the money. A paid booking does without, e.g. one from
    // before the field became required that is marked paid by transfer
    // (ECCdigital/tickets#187), as the confirmation's consistency rule does.
    validate: (value, obj) => {
      if (obj.priceEur > 0 && !obj.isPayed && (!value || value.trim() === "")) {
        return "required";
      }
      return true;
    },
  },
  paymentMethod: { type: String, default: "" },
  phone: { type: String, default: "" },
  priceEur: {
    type: Number,
    default: 0,
    min: 0,
  },
  street: { type: String, default: "" },
  timeBegin: { type: Double, required: false },
  timeCreated: { type: Double, default: () => Date.now() },
  timeEnd: {
    type: Double,
    required: false,
    greaterEqualThan: "timeBegin",
  },
  timePaid: { type: Double, default: 0 },
  vatIncludedEur: { type: Number, default: 0 },
  zipCode: { type: String, default: "" },
  _couponUsed: { type: Object, default: {} },
  hooks: { type: [bookingHookSchemaDefinition], default: [] },
  customFieldValues: {
    type: [customFieldValueSchema],
    default: [],
  },
  cancellationPolicy: {
    type: Object,
    default: { userCancellable: true, contactHint: "" },
  },
  cancellationRefund: { type: cancellationRefundSchema, default: undefined },
  // The customer uploads handed in for the upload fields of the booked
  // offers. Written by the customer upload service
  // alone; the state of each field is derived, never stored.
  customerUploads: { type: [customerUploadReferenceSchema], default: [] },
  // „Erneut anfordern“ of checked upload fields.
  customerUploadRequests: { type: [customerUploadRequestSchema], default: [] },
  // What the job of customer uploads sent for the booking, so a second run
  // sends nothing twice.
  customerUploadNotices: { type: [customerUploadNoticeSchema], default: [] },
  // When the job first found the booking cancelled, withdrawn or rejected:
  // its end for the deletion deadline of its customer uploads. Taken off
  // again when the booking is live once more.
  customerUploadEndedAt: { type: Double, default: null },
  // When an admin edit last changed `timeBegin`, `timeEnd` or `priceEur`,
  // and when an admin last answered „Keine neue Rechnung“ to the notice
  // that the invoice no longer fits. Written by the
  // amendment and the dismiss routes alone, never by a form. No default:
  // a booking never edited or never dismissed has none.
  invoiceRelevantChangedAt: { type: Double },
  invoiceNoticeDismissedAt: { type: Double },
  // The same for the payment link of a booking awaiting payment: when an
  // admin edit last changed `priceEur`, when the payment link last went to
  // the booker (the approval's notice or „Geänderten Link versenden“), and
  // when an admin last answered „Nicht versenden“.
  priceChangedAt: { type: Double },
  paymentLinkSentAt: { type: Double },
  paymentLinkNoticeDismissedAt: { type: Double },
};

module.exports = {
  bookingSchemaDefinition,
  bookingHookSchemaDefinition,
  cancellationAuditSchema,
};

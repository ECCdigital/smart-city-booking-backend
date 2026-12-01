const { customFieldDefinitionSchema } = require("./customFieldDefinition");
const { customerUploadSettingsSchema } = require("./uploadFieldDefinition");
const {
  defaultCustomerUploadSettings,
} = require("../services/customer-upload/customer-upload-rules");
const { Schema } = require("mongoose");
const {
  getCancellationRefundTiersError,
  getRefundPercentageWithoutTimeSpanError,
} = require("../utilities/cancellation-refund-tiers");
const {
  LEGAL_DOCUMENT_TYPES,
  getLegalDocumentsError,
} = require("../utilities/legal-documents");
const { mediaReferenceSchema } = require("./mediaSchema");
const {
  SUPERVISION_LEVELS,
  SUPERVISION_LEVEL_VALUES,
} = require("../services/supervision/supervision-constants");

const cancellationRefundTierSchema = new Schema(
  {
    hoursBeforeStart: { type: Number, required: true, min: 0 },
    refundPercentage: { type: Number, required: true, min: 0, max: 100 },
  },
  { _id: false },
);

/**
 * A legal document of the tenant (spec §2.1). Unlike the instance documents,
 * this is a typed subdocument: the tenant carries no legacy stock that an
 * `init` cast could make unreadable, so the warning in `instanceSchema.js` does
 * not apply here (§3).
 */
const legalDocumentSchema = new Schema(
  {
    type: { type: String, enum: LEGAL_DOCUMENT_TYPES, required: true },
    title: { type: String, default: "" },
    reference: { type: mediaReferenceSchema },
  },
  { _id: false },
);

const tenantSchemaDefinition = {
  id: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  // The short description the storefront shows next to the name: plain
  // text, one language, at most 300 characters (checked by the controller).
  description: { type: String, default: "" },
  contactName: { type: String, default: "" },
  location: { type: String, default: "" },
  mail: { type: String, default: "" },
  phone: { type: String, default: "" },
  website: { type: String, default: "" },
  bookableDetailLink: { type: String, default: "" },
  eventDetailLink: { type: String, default: "" },
  genericMailTemplate: { type: String, default: "" },
  mailSnippets: { type: Object, default: {} },
  mailSubjects: { type: Object, default: {} },
  mailShowSupportFooter: { type: Boolean, default: true },
  mailBookingPeriodFormat: {
    type: String,
    enum: ["default", "fromTo", "timeFirst", "long", "compact"],
    default: "default",
  },
  useInstanceMail: { type: Boolean, default: true },
  noreplyMail: { type: String, default: "" },
  noreplyDisplayName: { type: String, default: "" },
  noreplyHost: { type: String, default: "" },
  noreplyPort: { type: Number, default: "" },
  noreplyUser: { type: String, default: "" },
  noreplyPassword: { type: Object, default: null },
  noreplyStarttls: { type: Boolean, default: false },
  noreplyUseGraphApi: { type: Boolean, default: false },
  noreplyGraphTenantId: { type: String, default: "" },
  noreplyGraphClientId: { type: String, default: "" },
  noreplyGraphClientSecret: { type: Object, default: null },
  receiptTemplate: { type: String, default: "" },
  receiptNumberPrefix: { type: String, default: "" },
  receiptCount: { type: Object, default: {} },
  receiptEnableBCC: { type: Boolean, default: false },
  invoiceTemplate: { type: String, default: "" },
  invoiceNumberPrefix: { type: String, default: "" },
  invoiceCount: { type: Object, default: {} },
  cancellationCount: { type: Object, default: {} },
  cancellationTemplate: { type: String, default: "" },
  cancellationNumberPrefix: { type: String, default: "" },
  withdrawalCount: { type: Object, default: {} },
  withdrawalTemplate: { type: String, default: "" },
  withdrawalNumberPrefix: { type: String, default: "" },
  cancellationRefundTiers: {
    type: [cancellationRefundTierSchema],
    default: [],
    validate: (tiers) => !getCancellationRefundTiersError(tiers),
  },
  cancellationRefundPercentageWithoutTimeSpan: {
    type: Number,
    default: 100,
    validate: (percentage) =>
      !getRefundPercentageWithoutTimeSpanError(percentage),
  },
  pdfBookingLayout: {
    type: String,
    enum: ["summary", "compact", "detailed"],
    default: "detailed",
  },
  pdfBookingTableMeta: {
    type: Object,
    default: () => ({
      showBookingId: true,
      showBookingPeriod: true,
      showPaymentDate: true,
      showPaymentMethod: true,
    }),
  },
  paymentPurposeSuffix: { type: String, default: "" },
  applications: { type: Array, default: [] },
  maxBookingAdvanceInMonths: { type: Number, default: null },
  defaultEventCreationMode: { type: String, default: "" },
  enablePublicStatusView: { type: Boolean, default: false },
  notifyOnNewBooking: { type: Boolean, default: true },
  notifySupervisorsOnBooking: { type: Boolean, default: false },
  notifyOwnersOnInvitationAccepted: { type: Boolean, default: true },
  // Customer uploads (glossary "Kunden-Upload"): off until the tenant
  // enables them; the controller checks them via `customer-upload-rules.js`.
  customerUploads: {
    type: customerUploadSettingsSchema,
    default: defaultCustomerUploadSettings,
  },
  catalogParticipation: {
    type: Object,
    default: {
      visible: true,
      restricted: false,
    },
  },

  // The supervision level (glossary "Aufsichtsstufe"), when it last
  // changed and the reason of that latest change (glossary "Begründung des
  // jüngsten Stufenwechsels"). Set server-side on creation, changed only by
  // the supervision service - never taken from a tenant write's body.
  supervisionLevel: {
    type: String,
    enum: SUPERVISION_LEVEL_VALUES,
    default: SUPERVISION_LEVELS.FREE,
  },
  supervisionChangedAt: { type: Date, default: null },
  supervisionReason: { type: String, default: null },

  bookableCustomFields: {
    type: [customFieldDefinitionSchema],
    default: [],
  },

  legalDocuments: {
    type: [legalDocumentSchema],
    default: [],
    validate: (documents) => !getLegalDocumentsError(documents),
  },
};

module.exports = tenantSchemaDefinition;

/**
 * The pure rendering of a notice (mail-stack spec, section 2.4): from
 * what the loader read to the mail values, without a store. A booking
 * notice (`render`): the snippet with the tenant's override and
 * after-text, the subject with its override, the booking details with
 * their mail visibility, the QR code, the cancellation link, the wrapper
 * of a single or an aggregated notice (glossary "Sammelmitteilung") and
 * the tenant's shell template. A tenant or instance notice
 * (`renderShellNotice`): the snippet with the type's template data in the
 * shell template of the tenant or the instance. Media images are embedded
 * by `compose` afterwards, on the finished body.
 *
 * An internal seam of the mail module, not part of its interface.
 */

const Handlebars = require("handlebars");
const QRCode = require("qrcode");
const MailerService = require("./mail-service");
const { renderSnippet } = require("./templates/template-loader");
const {
  bookingStatusUrl,
  cancellationUrl,
  customerUploadUrlOf,
  customerUploadSeriesUrl,
  hasStoreFront,
  usesSignedLink,
} = require("./mail-links");
const {
  getSnippetOverride,
  getSubjectOverride,
  renderSubjectOverride,
  afterSnippetKey,
} = require("./templates/mail-snippet-overrides");
const {
  CustomFieldService,
} = require("../services/custom-field/custom-field-service");
const Formatters = require("../utilities/formatters");
const { withdrawalUrlOf } = require("../services/booking/booking-withdrawal");
const {
  LIVE_STATUSES,
  STATUS,
} = require("../services/booking-lifecycle/booking-state");
const {
  EVENT_FORMAT,
  formatOf,
  formatLabel,
  participationLinkForBooking,
} = require("../entities/event/event-format");
const {
  UPLOAD_FIELD_TIMINGS,
  customerUploadLimits,
  effectiveCustomerUploadSettings,
} = require("../services/customer-upload/customer-upload-rules");
const {
  deriveCustomerUploadState,
  missingRequiredFieldsOf,
  openOptionalFieldsOf,
  uploadFieldsOf,
} = require("../services/customer-upload/customer-upload-state");

const overrideDateFormatter = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

function resolve(valueOrFn, ctx) {
  return typeof valueOrFn === "function" ? valueOrFn(ctx) : valueOrFn;
}

function escapeHtml(value) {
  if (value === null || value === undefined || value === "") return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function customerContactHtml(booking) {
  if (!booking) return "";

  const lines = [];
  if (booking.name) {
    lines.push(`<strong>Name:</strong> ${escapeHtml(booking.name)}`);
  }
  if (booking.company) {
    lines.push(`<strong>Firma:</strong> ${escapeHtml(booking.company)}`);
  }
  if (booking.mail) {
    lines.push(`<strong>E-Mail:</strong> ${escapeHtml(booking.mail)}`);
  }
  if (booking.phone) {
    lines.push(`<strong>Telefon:</strong> ${escapeHtml(booking.phone)}`);
  }

  const cityLine = [booking.zipCode, booking.location]
    .filter(Boolean)
    .map(escapeHtml)
    .join(" ");
  const addressParts = [];
  if (booking.street) addressParts.push(escapeHtml(booking.street));
  if (cityLine) addressParts.push(cityLine);
  if (addressParts.length) {
    lines.push(`<strong>Adresse:</strong> ${addressParts.join(", ")}`);
  }

  return lines.join("<br />");
}

/**
 * The variables a tenant's override may use (the variable catalog,
 * glossary "Mail-Variable"). The booking-bound ones follow the booking
 * state, not the mail type: a conditional variable without its
 * precondition is empty, and an aggregated notice (glossary
 * "Sammelmitteilung") carries the group's id instead of a booking's.
 */
function overrideVariables({
  tenant,
  tenantId,
  booking,
  aggregated = false,
  groupBookingId = null,
  paymentUrl = null,
  extra = {},
}) {
  const contact = customerContactHtml(booking);
  const single = !aggregated && booking ? booking : null;
  const statusView = Boolean(single && tenant?.enablePublicStatusView);
  const cancellable = Boolean(
    single &&
      single.cancellationPolicy?.userCancellable === true &&
      LIVE_STATUSES.includes(single.status),
  );
  const bookingRef = aggregated ? groupBookingId : single?.id;
  // The form of the storefront or the mail to the tenant (withdrawalUrlOf).
  const withdrawalLink = bookingRef
    ? withdrawalUrlOf(
        tenant,
        booking && { ...booking, tenantId: booking.tenantId ?? tenantId },
        Date.now(),
        { groupBookingId: aggregated ? groupBookingId : null },
      )
    : null;
  return {
    tenantName: tenant?.name ?? "",
    supportEmail: tenant?.mail ?? "",
    customerName: booking?.name ?? "",
    customerContact: contact ? new Handlebars.SafeString(contact) : "",
    currentDate: overrideDateFormatter.format(new Date()),
    bookingId: single ? single.id : "",
    groupBookingId: aggregated ? groupBookingId ?? "" : "",
    isAggregated: Boolean(aggregated),
    tenantId: tenantId ?? "",
    bookingStatusUrl: statusView ? bookingStatusUrl(single, tenantId) : "",
    cancellationUrl: cancellable ? cancellationUrl(single, tenantId) : "",
    paymentUrl: paymentUrl ?? "",
    withdrawalUrl: withdrawalLink ?? "",
    withdrawalIsForm: Boolean(
      withdrawalLink && !withdrawalLink.startsWith("mailto:"),
    ),
    ...extra,
  };
}

/**
 * The cancellation link of a booking the customer may cancel, else the
 * tenant's hint on how to cancel.
 */
function cancellationContext(booking, tenantId, addRejectionLink) {
  if (!addRejectionLink || !booking) {
    return { rejectionUrl: null, cancellationContactHint: null };
  }

  if (booking.cancellationPolicy?.userCancellable === true) {
    return {
      rejectionUrl: cancellationUrl(booking, tenantId),
      cancellationContactHint: null,
    };
  }

  const contactHint = booking.cancellationPolicy?.contactHint?.trim();
  return { rejectionUrl: null, cancellationContactHint: contactHint || null };
}

/**
 * The address line of an event: its venue and address without empty parts,
 * none for an online event.
 */
function eventAddress(event) {
  if (formatOf(event) === EVENT_FORMAT.ONLINE) return "";
  const address = event.location?.address ?? {};
  return [
    event.eventLocation?.name,
    [address.street, address.house_number].filter(Boolean).join(" "),
    [address.postcode, address.city].filter(Boolean).join(" "),
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The ticket's event as the booking details print it. The participation
 * link only where the notice names it (`withParticipationLink`, the
 * confirmations) and the booking is confirmed (ECCdigital/tickets#180).
 */
function eventDetails(event, booking, withParticipationLink) {
  return {
    name: event.information.name,
    startDate: event.information.startDate,
    startTime: event.information.startTime,
    endDate: event.information.endDate,
    endTime: event.information.endTime,
    format: formatLabel(event),
    address: eventAddress(event),
    participationLink: withParticipationLink
      ? participationLinkForBooking(event, booking)
      : null,
  };
}

function ticketEventOf(item, bookables, events) {
  const bookable = bookables.find((b) => b.id === item.bookableId);
  const event =
    bookable?.type === "ticket" && bookable.eventId
      ? events.get(bookable.eventId)
      : null;
  return { bookable, event };
}

function bookingItems(booking, bookables, events, withParticipationLink) {
  return (booking.bookableItems || []).map((item) => {
    const { bookable, event } = ticketEventOf(item, bookables, events);

    return {
      amount: item.amount,
      isTicket: Boolean(event),
      bookableTitle: bookable?.title,
      bookingNotes: bookable?.bookingNotes,
      event: event ? eventDetails(event, booking, withParticipationLink) : null,
    };
  });
}

function couponInfo(booking) {
  if (!booking.coupon) return null;
  const { type, description, value } = booking.coupon;
  if (type === "fixed" || type === "percentage") {
    return { description, value, isFixed: type === "fixed" };
  }
  return null;
}

/**
 * The details of one booking, as a single notice prints them: contact,
 * comment, the custom fields flagged for the mail, the period, the
 * positions with their events and notes, the coupon.
 *
 * @param {Object} params
 * @param {Object} params.booking
 * @param {Object} params.tenant
 * @param {Object[]} params.bookables The bookables of the booking's positions
 * @param {Map<string, Object>} [params.events] The events of the tickets, by id
 * @param {boolean} [params.withParticipationLink] The notice names the
 *   participation link of a confirmed booking's events
 * @returns {string} HTML
 */
function renderBookingDetails({
  booking,
  tenant,
  bookables,
  events,
  withParticipationLink = false,
}) {
  const bookingPeriod = Formatters.formatBookingPeriod(
    booking.timeBegin,
    booking.timeEnd,
    tenant.mailBookingPeriodFormat,
  );

  // Order follows the merge order of the definitions (instance → tenant →
  // bookable); a null displayValue renders as "nicht angegeben".
  const mailCustomFields = (booking.customFields || [])
    .filter((field) => field.usageOptions?.showInMail === true)
    .map((field) => ({
      caption: field.caption,
      displayValue: CustomFieldService.formatValueForDisplay(
        field,
        field.value,
      ),
    }));

  return renderSnippet("booking-details", {
    booking,
    bookingItems: bookingItems(
      booking,
      bookables,
      events ?? new Map(),
      withParticipationLink,
    ),
    coupon: couponInfo(booking),
    bookingPeriod,
    mailCustomFields,
  });
}

/** The details of one member of a group, in short form. */
function renderShortBookingDetails({
  booking,
  tenant,
  tenantId,
  bookables,
  events,
  addRejectionLink,
  withParticipationLink,
}) {
  const items = (booking.bookableItems || []).map((item) => {
    const { bookable, event } = ticketEventOf(item, bookables, events);
    return {
      amount: item.amount,
      bookableTitle: bookable?.title,
      format: event ? formatLabel(event) : null,
      participationLink:
        event && withParticipationLink
          ? participationLinkForBooking(event, booking)
          : null,
    };
  });
  const bookingPeriod = Formatters.formatBookingPeriod(
    booking.timeBegin,
    booking.timeEnd,
    tenant.mailBookingPeriodFormat,
  );

  return renderSnippet("short-booking-details", {
    booking,
    bookingItems: items,
    ...cancellationContext(booking, tenantId, addRejectionLink),
    bookingPeriod,
  });
}

/**
 * The proofs the customer still has to hand in:
 * the required upload fields of the bookings that are open, rejected or
 * overdue, each with its deadline, and the button to the storefront's page
 * „Nachweise einreichen“. Read off the same derived state the booking
 * answers carry; never a file, never a file name. Empty where nothing is
 * missing or the tenant has customer uploads off.
 *
 * Without a storefront the optional ones that still take a file stand
 * there too, after the required ones and marked „(optional)“; where no
 * required proof is missing, they stand alone, with the button to the page
 * of the Admin UI: a booker without an account has no other way to that
 * page - the proofs before the release of a request, those of the
 * checkout left out, those still open after the release.
 *
 * @param {Object} params
 * @param {Object} params.tenant
 * @param {Object[]} params.bookings
 * @param {Object[]} params.bookables The bookables of every position
 * @param {boolean} params.aggregated Each line names its booking
 * @param {?string} [params.groupBookingId] The group of an aggregated
 *   notice: without a storefront its button leads to the page of the series
 * @param {?Object} [params.customerUploads] The instance's settings of
 *   customer uploads; none: off
 * @param {number} [params.now]
 * @returns {string} HTML
 */
function renderMissingProofs({
  tenant,
  bookings,
  bookables,
  aggregated,
  groupBookingId = null,
  customerUploads = null,
  now = Date.now(),
}) {
  const settings = effectiveCustomerUploadSettings(
    tenant.customerUploads,
    customerUploads,
  );
  if (!settings.enabled) return "";
  const bookablesById = new Map(
    bookables.map((bookable) => [bookable.id, bookable]),
  );
  const limits = customerUploadLimits(customerUploads);

  const states = bookings.map((booking) => ({
    booking,
    state: deriveCustomerUploadState({
      booking,
      fields: uploadFieldsOf(booking, bookablesById),
      settings,
      limits,
      now,
    }),
  }));
  const fieldsOf = (pick) =>
    states.flatMap(({ booking, state }) =>
      pick(state).map((field) => ({ booking, field })),
    );
  const missing = fieldsOf(missingRequiredFieldsOf);
  const optional = hasStoreFront() ? [] : fieldsOf(openOptionalFieldsOf);
  // A series of a guest, or any without a storefront, has one page for all
  // its bookings.
  const seriesUrl = aggregated
    ? customerUploadSeriesUrl(bookings[0].tenantId, groupBookingId, bookings)
    : "";
  if (missing.length === 0) {
    return renderOpenProofs({ optional, aggregated, seriesUrl });
  }

  const first = missing[0];
  // A signed link of a booking holds for that one: in a group of a guest
  // each line carries the link of its own, unless the series has its page.
  const linkPerBooking =
    aggregated && !seriesUrl && usesSignedLink(first.booking);
  // The required proofs a request still needs before the tenant releases it.
  const forRelease = missing.filter(
    ({ booking, field }) =>
      booking.status === STATUS.REQUESTED &&
      field.timing === UPLOAD_FIELD_TIMINGS.BEFORE_RELEASE,
  ).length;
  return renderSnippet("missing-proofs", {
    forRelease,
    forReleaseOne: forRelease === 1,
    missingProofs: [...missing, ...optional].map(({ booking, field }) => ({
      label: field.label,
      // A proof before the release has no deadline: it is due with the
      // release. An optional one names none: nothing is due.
      deadline:
        field.deadline === null || !field.required
          ? ""
          : Formatters.formatDateTime(field.deadline),
      bookingId: aggregated ? booking.id : "",
      optional: !field.required,
      url: linkPerBooking ? customerUploadUrlOf(booking, field.fieldId) : "",
    })),
    // One booking: the page opens at its most pressing field; a group:
    // the page of the series, or at the first booking with a proof missing.
    proofsUrl:
      seriesUrl ||
      customerUploadUrlOf(
        first.booking,
        aggregated ? null : first.field.fieldId,
      ),
  });
}

/**
 * The optional proofs that still take a file, with the button to the page
 * „Nachweise einreichen“ of the Admin UI: for an instance without a
 * storefront. Empty where none is open or no link holds.
 *
 * @param {Object} params
 * @param {{booking: Object, field: Object}[]} params.optional
 * @param {boolean} params.aggregated Each line names its booking
 * @param {string} [params.seriesUrl] The page of the series, if any
 * @returns {string} HTML
 */
function renderOpenProofs({ optional, aggregated, seriesUrl = "" }) {
  if (optional.length === 0) return "";
  // A series has the button to its page; one booking the button to its
  // own; otherwise each line of a group carries the link of its booking.
  const linkPerBooking = aggregated && !seriesUrl;
  const openProofs = optional.map(({ booking, field }) => ({
    label: field.label,
    bookingId: aggregated ? booking.id : "",
    url: linkPerBooking ? customerUploadUrlOf(booking, field.fieldId) : "",
  }));
  const proofsUrl = aggregated
    ? seriesUrl
    : customerUploadUrlOf(optional[0].booking, optional[0].field.fieldId);
  if (!proofsUrl && !openProofs.some((line) => line.url)) return "";
  return renderSnippet("open-proofs", { openProofs, proofsUrl });
}

/**
 * The upload fields the customer handed proofs in for with the checkout,
 * in the tenant's notice of a new booking: one
 * line per field and booking, by the label the field had when the proof
 * came in. Never a file, never a file name. Empty without a proof.
 *
 * @param {Object} params
 * @param {Object[]} params.bookings
 * @param {boolean} params.aggregated Each line names its booking
 * @returns {string} HTML
 */
function renderSubmittedProofs({ bookings, aggregated }) {
  const submittedProofs = bookings.flatMap((booking) => {
    const labels = new Map();
    for (const reference of booking.customerUploads || []) {
      if (!labels.has(reference.fieldId)) {
        labels.set(reference.fieldId, reference.fieldLabel);
      }
    }
    return [...labels.values()].map((label) => ({
      label,
      bookingId: aggregated ? booking.id : "",
    }));
  });
  if (submittedProofs.length === 0) return "";
  return renderSnippet("submitted-proofs", { submittedProofs });
}

/** The QR code of the public status view: its paragraph and its image. */
async function qrCode(booking, tenantId) {
  const qrUrl = bookingStatusUrl(booking, tenantId);
  return {
    content: renderSnippet("qr-code", { qrUrl }),
    attachment: {
      filename: "qrcode.png",
      content: await QRCode.toBuffer(qrUrl),
      cid: "qrcode_cid",
    },
  };
}

/**
 * Renders a booking notice into its mail values, one per recipient.
 *
 * The shell template is rendered here (`processTemplate`), the media
 * images are embedded by `compose` - the two halves of
 * `MailerService.renderHtml`, split so that this stays store-free.
 *
 * @param {string} type The registry key
 * @param {Object} loaded What `compose` loaded and resolved
 * @param {Object} loaded.mailType The registry entry
 * @param {string} loaded.tenantId
 * @param {Object} loaded.tenant
 * @param {Object[]} loaded.bookings In the order of the context's ids
 * @param {Object[]} loaded.bookables The bookables of every position
 * @param {Map<string, Object>} loaded.events The events of the tickets, by id
 * @param {?Object} [loaded.customerUploads] The instance's settings of customer uploads
 * @param {boolean} loaded.aggregated One notice for a group
 * @param {string|null} [loaded.groupBookingId] The group's id of an aggregated notice
 * @param {string[]} loaded.recipients
 * @param {Object[]} loaded.attachments Nodemailer attachments, loaded, before the QR code
 * @param {Object} [loaded.templateData] The type's own template variables
 * @returns {Promise<Object[]>} The mail values (spec 2.1), html without media
 *   embedded, each naming the bookings it is about (`bookingIds`,
 *   `groupBookingId`) for its line `mail.send`
 */
async function render(
  type,
  {
    mailType,
    tenantId,
    tenant,
    bookings,
    bookables,
    events,
    customerUploads = null,
    aggregated,
    groupBookingId = null,
    recipients,
    attachments,
    templateData = {},
  },
) {
  if (recipients.length === 0) {
    return [];
  }
  const booking = bookings[0];
  const ctx = { tenant, hasAttachments: attachments.length > 0, bookings };
  const includeQRCode = !aggregated && resolve(mailType.includeQRCode, ctx);
  const sendBCC = resolve(mailType.sendBCC, ctx);
  const addRejectionLink = resolve(mailType.addRejectionLink, ctx);
  const withParticipationLink = Boolean(mailType.showsParticipationLink);
  // The payment link is the wrapper's and, on top, a variable of the overrides.
  // The settlement is the wrapper's alone, not a variable of the overrides.
  const {
    paymentUrl = null,
    cancellationSettlement = null,
    ...extra
  } = templateData;
  const { cancelReason = null, rejectionReason = null } = extra;

  const variables = overrideVariables({
    tenant,
    tenantId,
    booking,
    aggregated,
    groupBookingId,
    paymentUrl,
    extra,
  });
  const message = renderSnippet(mailType.templateName, variables, {
    overrideSource: getSnippetOverride(tenant, mailType.templateName),
  });
  const afterOverrideSource = getSnippetOverride(
    tenant,
    afterSnippetKey(mailType.templateName),
  );
  const messageAfter = afterOverrideSource
    ? renderSnippet(afterSnippetKey(mailType.templateName), variables, {
        overrideSource: afterOverrideSource,
      })
    : "";
  const subjectOverrideSource = getSubjectOverride(
    tenant,
    mailType.templateName,
  );
  const subject = subjectOverrideSource
    ? renderSubjectOverride(subjectOverrideSource, variables)
    : resolve(mailType.subject, ctx);

  const shell = {
    message,
    withdrawalUrl: mailType.showsWithdrawalHint ? variables.withdrawalUrl : "",
    withdrawalIsForm:
      mailType.showsWithdrawalHint && variables.withdrawalIsForm,
    paymentUrl,
    cancelReason,
    rejectionReason,
    cancellationSettlement,
    showFooter: tenant.mailShowSupportFooter !== false,
    supportEmail: tenant.mail,
    messageAfter,
    missingProofs: mailType.showsMissingProofs
      ? renderMissingProofs({
          tenant,
          bookings,
          bookables,
          aggregated,
          groupBookingId,
          customerUploads,
        })
      : "",
    submittedProofs: mailType.showsSubmittedProofs
      ? renderSubmittedProofs({ bookings, aggregated })
      : "",
  };
  let content;
  let allAttachments = attachments;
  if (aggregated) {
    const subBookings = bookings.map((member) =>
      renderShortBookingDetails({
        booking: member,
        tenant,
        tenantId,
        bookables,
        events,
        addRejectionLink,
        withParticipationLink,
      }),
    );
    content = renderSnippet("aggregated-booking-wrapper", {
      ...shell,
      bookingDetails: renderSnippet("aggregated-booking-details", {
        totalPrice: bookings.reduce((sum, member) => sum + member.priceEur, 0),
        subBookings,
        booking,
      }),
    });
  } else {
    const qr = includeQRCode ? await qrCode(booking, tenantId) : null;
    if (qr) {
      allAttachments = [...attachments, qr.attachment];
    }
    content = renderSnippet("single-booking-wrapper", {
      ...shell,
      bookingDetails: renderBookingDetails({
        booking,
        tenant,
        bookables,
        events,
        withParticipationLink,
      }),
      ...cancellationContext(booking, tenantId, addRejectionLink),
      qrContent: qr ? qr.content : "",
    });
  }

  const html = await MailerService.processTemplate(tenant.genericMailTemplate, {
    content,
  });

  return recipients.map((to) => ({
    type,
    tenantId,
    bookingIds: bookings.map((member) => member.id),
    groupBookingId: aggregated ? groupBookingId : null,
    to,
    bcc: sendBCC ? tenant.mail : undefined,
    subject,
    html,
    attachments: allAttachments,
  }));
}

/**
 * Renders a tenant or instance notice - verification, password, user
 * created, card link, invitation, workflow - into its mail values, one per
 * recipient: the
 * snippet with the type's template data, in the shell template of the
 * tenant (`genericMailTemplate`) or the instance (`mailTemplate`), the
 * subject as its title. No override, no booking details, no attachments.
 *
 * @param {string} type The registry key
 * @param {Object} loaded What `compose` loaded and resolved
 * @param {Object} loaded.mailType The registry entry
 * @param {string|null} loaded.tenantId Null for an instance notice
 * @param {Object|null} loaded.tenant
 * @param {Object|null} loaded.instance
 * @param {string[]} loaded.recipients
 * @param {Object} [loaded.templateData] The type's own template variables
 * @param {string[]} [loaded.bookingIds] The bookings the notice is about,
 *   for the log
 * @param {string|null} [loaded.groupBookingId] Their group, for the log
 * @returns {Promise<Object[]>} The mail values (spec 2.1), html without media embedded
 */
async function renderShellNotice(
  type,
  {
    mailType,
    tenantId,
    tenant,
    instance,
    recipients,
    templateData = {},
    bookingIds = [],
    groupBookingId = null,
  },
) {
  const subject = resolve(mailType.subject, { tenant, ...templateData });
  const content = renderSnippet(mailType.templateName, templateData);
  const shellTemplate =
    mailType.family === "tenant"
      ? tenant.genericMailTemplate
      : instance.mailTemplate;
  const html = await MailerService.processTemplate(shellTemplate, {
    title: subject,
    content,
  });

  return recipients.map((to) => ({
    type,
    tenantId,
    bookingIds,
    groupBookingId,
    to,
    subject,
    html,
    attachments: [],
  }));
}

module.exports = {
  render,
  renderShellNotice,
  renderBookingDetails,
};

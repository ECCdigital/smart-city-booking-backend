/**
 * The recipients of a notice (glossary "Empfängerkreis"; mail-stack spec,
 * section 2.5), resolved from what the loader read: the booker, the
 * tenant, the supervisors named at the booker's membership, the organizers
 * of the events the tickets belong to, the instance's address, the
 * instance's or a tenant's owners, or the address the caller named - each
 * behind the type's gate where it has one. An empty circle is a valid
 * answer - no mail, no error.
 */

const createComponentLogger = require("../../middleware/logger");
const { isEmail } = require("validator");
const MembershipManager = require("../data-managers/membership-manager");
const UserManager = require("../data-managers/user-manager");
const { normalizeUserId } = require("../utilities/user-id-utils");
const {
  BOOKING_NOTIFICATION_RECIPIENT_TYPES,
  isValidBookingNotificationRecipient,
} = require("../utilities/booking-notification-utils");
const {
  normalizeCustomerUploadSettings,
} = require("../services/customer-upload/customer-upload-rules");

const logger = createComponentLogger("mail-recipients");

/**
 * The type of a recipient entry for the log, none where it is not a known
 * one. The entry's value and label name a person and never stand there.
 */
function knownType(entry) {
  return BOOKING_NOTIFICATION_RECIPIENT_TYPES.find(
    (type) => type === entry?.type,
  );
}

/**
 * Resolves the recipient entries of a membership
 * (`bookingNotificationRecipients`) into a deduplicated list of e-mail
 * addresses. Invalid or dangling references (deleted users or roles) are
 * skipped with a warning and never block the remaining resolution.
 *
 * @param {string} tenantId
 * @param {Array} recipients Recipient entries from a membership
 * @param {Object} [options]
 * @param {string[]} [options.excludeEmails] Addresses to leave out (the booker)
 * @returns {Promise<string[]>} Deduplicated, valid e-mail addresses
 */
async function resolveRecipientEmails(
  tenantId,
  recipients,
  { excludeEmails = [] } = {},
) {
  const excluded = new Set(
    excludeEmails.filter(Boolean).map((email) => normalizeUserId(email)),
  );
  const resolved = new Set();

  const addEmail = (value) => {
    const email = normalizeUserId(value);
    if (email && isEmail(email) && !excluded.has(email)) {
      resolved.add(email);
    }
  };

  for (const entry of recipients || []) {
    try {
      if (!isValidBookingNotificationRecipient(entry)) {
        logger.warn(
          { tenantId, recipientType: knownType(entry) },
          "Skipping invalid booking notification recipient",
        );
        continue;
      }

      if (entry.type === "email") {
        addEmail(entry.value);
      } else if (entry.type === "user") {
        const existingUser = await UserManager.getUser(entry.value);
        if (!existingUser) {
          logger.warn(
            `${tenantId} -- Skipping booking notification recipient, user not found`,
          );
          continue;
        }
        addEmail(entry.value);
      } else if (entry.type === "role") {
        const memberships =
          await MembershipManager.getMembershipsByTenantAndRoles(tenantId, [
            entry.value,
          ]);
        const activeMemberships = (memberships || []).filter(
          (membership) => membership.status === "active",
        );
        if (activeMemberships.length === 0) {
          logger.warn(
            `${tenantId} -- Booking notification role recipient resolved to no active members: ${entry.value}`,
          );
          continue;
        }
        activeMemberships.forEach((membership) => addEmail(membership.userId));
      }
    } catch (err) {
      // The class and code of the error alone: its text may name the address.
      logger.warn(
        {
          tenantId,
          recipientType: knownType(entry),
          err: { code: err?.code, message: err?.name },
        },
        "Error resolving booking notification recipient",
      );
    }
  }

  return [...resolved];
}

/**
 * The supervisors of a booking: the recipients named at the booker's
 * membership, where the tenant wants supervisors told; none for a guest
 * booking, and never the booker.
 */
async function supervisorEmails({ tenantId, tenant, bookings }) {
  const userId = bookings[0].assignedUserId;
  if (!userId || !tenant.notifySupervisorsOnBooking) {
    return [];
  }
  const membership = await MembershipManager.getMembershipByTenantAndUserID(
    tenantId,
    userId,
  );
  const recipients = membership?.bookingNotificationRecipients || [];
  if (recipients.length === 0) {
    return [];
  }
  return resolveRecipientEmails(tenantId, recipients, {
    excludeEmails: [userId, bookings[0].mail],
  });
}

/**
 * The organizers of the events the ticket positions of the bookings belong
 * to, once each; an event whose contact person was removed has none to tell.
 */
function organizerEmails({ bookables, events }) {
  const addresses = bookables
    .filter((bookable) => bookable.type === "ticket" && bookable.eventId)
    .map((bookable) => events.get(bookable.eventId))
    .filter((event) => event && !event.contactPersonIsRemoved)
    .map((event) => event.eventOrganizer?.contactPersonEmailAddress)
    .filter((email) => isEmail(email ?? ""));
  return [...new Set(addresses)];
}

/**
 * The addresses of the accounts the ids name - a user's id is their
 * address - once each; an id without an account is left out.
 */
async function accountAddresses(userIds) {
  const ids = [...new Set((userIds || []).map(normalizeUserId))].filter(
    Boolean,
  );
  if (ids.length === 0) {
    return [];
  }
  const known = new Set(
    (await UserManager.getUsersById(ids)).map((user) =>
      normalizeUserId(user.id),
    ),
  );
  return ids.filter((id) => known.has(id) && isEmail(id));
}

/**
 * The staff who check customer uploads: the
 * active members of the roles the tenant named in its settings of customer
 * uploads, once each - never the tenant's address. None without a role.
 */
async function customerUploadReviewerAddresses({ tenantId, tenant }) {
  const roleIds = normalizeCustomerUploadSettings(
    tenant.customerUploads,
  ).notifyRoleIds;
  if (!Array.isArray(roleIds) || roleIds.length === 0) {
    return [];
  }
  return resolveRecipientEmails(
    tenantId,
    roleIds.map((roleId) => ({ type: "role", value: roleId })),
  );
}

/** The owners of a tenant: the memberships with `owner: true`. */
async function tenantOwnerAddresses(tenantId) {
  const memberships =
    await MembershipManager.getOwnerMembershipsByTenantID(tenantId);
  return accountAddresses(memberships.map((membership) => membership.userId));
}

/**
 * The recipients of a notice of the given type over what the loader read.
 *
 * @param {Object} mailType The registry entry
 * @param {Object} loaded What the loader read (`tenantId`, `tenant`,
 *   `bookings`, `bookables`, `events` of a booking notice; `instance` of
 *   an instance notice) and the caller's context as `ctx`
 * @returns {Promise<string[]>} The addresses, none where the circle is empty
 */
async function resolveRecipients(mailType, loaded) {
  if (mailType.gate && !mailType.gate({ tenant: loaded.tenant })) {
    return [];
  }
  switch (mailType.audience) {
    case "instanceAdmin":
      return [loaded.instance?.mailAddress].filter(Boolean);
    case "instanceOwners":
      return accountAddresses(loaded.instance?.ownerUserIds);
    case "tenantOwners":
      return tenantOwnerAddresses(loaded.ctx.tenantId);
    case "booker":
      return [loaded.bookings[0].mail].filter(Boolean);
    case "tenant":
      return [loaded.tenant.mail].filter(Boolean);
    case "customerUploadReviewers":
      return customerUploadReviewerAddresses(loaded);
    case "supervisors":
      return supervisorEmails(loaded);
    case "organizers":
      return organizerEmails(loaded);
    case "named":
      return [loaded.ctx.to].filter(Boolean);
    default:
      throw new Error(
        `mail-service: unknown audience ${mailType.audience} of ${mailType.templateName}`,
      );
  }
}

module.exports = { resolveRecipients, resolveRecipientEmails };

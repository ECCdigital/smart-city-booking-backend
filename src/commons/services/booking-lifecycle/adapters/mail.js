/**
 * The mail adapter of the booking lifecycle seam (spec part 2, section
 * 10; mail-stack spec, section 4): one operation, `send(type, ctx)`, which
 * composes the notice (glossary "Mitteilung") of the type over the
 * bookings the lifecycle names and sends every mail of it. The lifecycle
 * names the type, the bookings and the documents it issued; recipients,
 * templates and attachments are the mail module's.
 *
 * A notice nobody gets - the tenant that wants no notice of new bookings,
 * a booker without supervisors - answers skipped with `no_recipient`, a
 * notice the transport skipped as a whole with the transport's reason:
 * `mail_disabled` where mail is off at the instance (spec 5.4). A mail that
 * fails - the mail service writes its line `mail.send` - leaves the
 * remaining mails to go, and the first error is thrown afterwards, for the
 * lifecycle to record.
 */

const mailService = require("../../../mail-service");
const { skip } = require("../pipeline");

/** Why a notice was not sent: nobody to tell. */
const NO_RECIPIENT = "no_recipient";

const mail = {
  /**
   * @param {string} type A key of the registry (`mail-service/mail-types.js`)
   * @param {Object} ctx The context of `compose`: `{ tenantId, bookingIds,
   *   groupBookingId?, attachments?, ... }`
   * @returns {Promise<Object[]|Object>} The send outcomes, or `skip(reason)`
   *   where the notice has no recipient (`no_recipient`) or the transport
   *   skipped every mail (its reason, `mail_disabled`)
   */
  async send(type, ctx) {
    const mails = await mailService.compose(type, ctx);
    if (mails.length === 0) {
      return skip(NO_RECIPIENT);
    }

    const outcomes = [];
    let failure = null;
    for (const value of mails) {
      try {
        outcomes.push(await mailService.send(value));
      } catch (err) {
        failure = failure ?? err;
      }
    }
    if (failure) {
      throw failure;
    }
    if (outcomes.every((outcome) => outcome.status === "skipped")) {
      return skip(outcomes[0].reason || NO_RECIPIENT);
    }
    return outcomes;
  },
};

module.exports = mail;

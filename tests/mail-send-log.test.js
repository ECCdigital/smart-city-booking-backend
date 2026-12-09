/**
 * The line `mail.send` of the log standard (ECCdigital/tickets#1449): the
 * mail service writes one line per mail and booking, inside and outside the
 * lifecycle, with the notice type (`mail_type`), the recipient (`mail_to`,
 * the one address in plain text the log knows), the booking, the person as
 * `user_hash` and the result. Driven at `MailerService.send` over the
 * in-memory transport; the mail values come as `compose` renders them.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const MailerService = require("../src/commons/mail-service/mail-service");
const InstanceManager = require("../src/commons/data-managers/instance-manager");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const { personHash } = require("../src/middleware/log-hash");
const {
  installInMemoryMailTransport,
} = require("./helpers/in-memory-mail-transport");
const { captureLogLines } = require("./helpers/log-lines");

const TENANT = "tenant-1";
const TO = "erika@example.test";
const INFO = 30;
const ERROR = 50;

const INSTANCE = {
  mailEnabled: true,
  noreplyMail: "noreply@instanz.example.test",
  noreplyDisplayName: "Instanz",
  noreplyHost: "smtp.instanz.example.test",
  noreplyPort: 465,
  noreplyUser: "instanz",
  noreplyPassword: "instanz-geheim",
  noreplyUseGraphApi: false,
};

function mail(overrides = {}) {
  return {
    type: "BOOKING_CONFIRMATION",
    tenantId: TENANT,
    to: TO,
    subject: "Ihre Buchung",
    html: "<p>Bestätigt</p>",
    attachments: [],
    bookingIds: ["B-1"],
    groupBookingId: null,
    ...overrides,
  };
}

describe("mail.send: one line per mail and booking", function () {
  let log;
  let keyBefore;

  beforeEach(function () {
    keyBefore = process.env.LOG_HASH_SECRET;
    process.env.LOG_HASH_SECRET = "mail-log-test-key";
    installInMemoryMailTransport();
    sinon.stub(TenantManager, "getTenant").resolves({ id: TENANT });
    log = captureLogLines();
  });

  afterEach(function () {
    sinon.restore();
    if (keyBefore === undefined) delete process.env.LOG_HASH_SECRET;
    else process.env.LOG_HASH_SECRET = keyBefore;
    log.stop();
  });

  const sendLines = () =>
    log.lines.filter((line) => line.log_event === "mail.send");

  it("a confirmation to a group of two bookings writes two lines, each with its booking and the group", async function () {
    sinon.stub(InstanceManager, "getInstance").resolves(INSTANCE);

    await MailerService.send(
      mail({ bookingIds: ["B-1", "B-2"], groupBookingId: "G-1" }),
    );

    expect(
      sendLines().map((line) => [line.booking_id, line.group_id]),
    ).to.deep.equal([
      ["B-1", "G-1"],
      ["B-2", "G-1"],
    ]);
    for (const line of sendLines()) {
      expect(line).to.include({
        level: INFO,
        tenant_id: TENANT,
        mail_type: "BOOKING_CONFIRMATION",
        mail_to: TO,
        user_hash: personHash(TO),
        result: "ok",
      });
    }
  });

  it("the mail is the only line of the send: no other line names the recipient", async function () {
    sinon.stub(InstanceManager, "getInstance").resolves(INSTANCE);

    await MailerService.send(mail());

    expect(log.lines.map((line) => line.log_event)).to.deep.equal([
      "mail.send",
    ]);
  });

  it("a mail of an account, outside any booking, writes one line without a booking", async function () {
    sinon.stub(InstanceManager, "getInstance").resolves(INSTANCE);

    await MailerService.send(
      mail({
        type: "PASSWORD_RESET",
        tenantId: null,
        bookingIds: undefined,
        groupBookingId: undefined,
      }),
    );

    expect(sendLines()).to.have.length(1);
    expect(sendLines()[0]).to.include({
      mail_type: "PASSWORD_RESET",
      mail_to: TO,
      result: "ok",
    });
    expect(sendLines()[0]).to.not.have.property("booking_id");
  });

  it("a mail the instance does not send is skipped as mail_disabled, one without recipient as no_recipient", async function () {
    const getInstance = sinon
      .stub(InstanceManager, "getInstance")
      .resolves({ ...INSTANCE, mailEnabled: false });

    await MailerService.send(mail());
    getInstance.resolves(INSTANCE);
    await MailerService.send(mail({ to: "" }));

    expect(
      sendLines().map((line) => [line.level, line.result, line.reason]),
    ).to.deep.equal([
      [INFO, "skipped", "mail_disabled"],
      [INFO, "skipped", "no_recipient"],
    ]);
  });

  it("a mail the transport refuses writes failed on error with err_code, per booking", async function () {
    sinon
      .stub(InstanceManager, "getInstance")
      .resolves({ ...INSTANCE, noreplyHost: "broken.example.test" });

    // The transport tries three times, waiting 1 s and 2 s in between.
    const clock = sinon.useFakeTimers({ toFake: ["setTimeout"] });
    const sending = MailerService.send(
      mail({ bookingIds: ["B-1", "B-2"], groupBookingId: "G-1" }),
    ).catch((err) => err);
    await clock.tickAsync(1000);
    await clock.tickAsync(2000);
    const error = await sending;

    expect(error).to.be.instanceOf(Error);
    expect(
      sendLines().map((line) => [line.level, line.booking_id, line.result]),
    ).to.deep.equal([
      [ERROR, "B-1", "failed"],
      [ERROR, "B-2", "failed"],
    ]);
    expect(sendLines()[0].err_code).to.be.a("string");
    expect(log.lines.filter((line) => line.level >= ERROR)).to.have.length(2);
  });
});

/**
 * The confirmation of a cancellation request (ECCdigital/tickets#1710,
 * glossary "Stornoanfrage"): the link of the second mail leads to the page
 * „Stornierung bestätigen“, which reads the request by its id, shows what
 * the confirmation would cancel and refund now, and cancels. Seen through
 * the HTTP form, over the lifecycle harness; the link comes from the mail.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  checkoutBody,
  TENANT,
  TENANT_B,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");
const MailerService = require("../src/commons/mail-service/mail-service");
const CancellationService = require("../src/commons/services/payment/cancellation-service");

const STORE_FRONT_URL = "https://store.example.test";
const FRONTEND_URL = "https://admin.example.test";
const EVENT_BEGIN = new Date("2027-06-21T19:00").getTime();
const EVENT_END = new Date("2027-06-21T22:00").getTime();

const BANK_DETAILS = {
  accountHolder: "Erika Muster",
  bankName: "Sparkasse",
  iban: "DE89370400440532013000",
  bic: "COBADEFFXXX",
};

/** The links of a mail as a client reads them, its entities decoded. */
const linksOf = (html) =>
  [...html.matchAll(/href="([^"]*)"/g)].map(
    ([, href]) => new URL(href.replace(/&#x3D;/g, "=").replace(/&amp;/g, "&")),
  );

describe("the confirmation of a cancellation request", function () {
  let h;
  let env;

  beforeEach(async function () {
    env = {
      STORE_FRONT_URL: process.env.STORE_FRONT_URL,
      FRONTEND_URL: process.env.FRONTEND_URL,
    };
    process.env.STORE_FRONT_URL = STORE_FRONT_URL;
    process.env.FRONTEND_URL = FRONTEND_URL;
    h = await installHarness();
  });

  afterEach(async function () {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    sinon.restore();
    await h.close();
  });

  const api = () => h.api();
  const at = (time) => sinon.useFakeTimers({ now: time, toFake: ["Date"] });

  /** A checkout through the storefront, as a guest. */
  async function checkout(bookableId) {
    const res = await api()
      .post(`/api/v2/${TENANT}/checkout`)
      .send(checkoutBody(bookableId));
    expect(res.status).to.equal(200);
    return res.body.data.booking.id;
  }

  /** A booking paid, so confirmed: 40 €. */
  async function paidBooking() {
    const id = await checkout("auto-room");
    await api().post(`/api/${TENANT}/bookings/${id}/pay`).set(h.as(ADMIN));
    expect(h.stored(id).status).to.equal("confirmed");
    return id;
  }

  /** A requested ticket of an event, entered by hand. */
  const ticketBooking = async () => (await h.manualBooking("ticket")).id;

  /** The one link of the last mail of a type that a pattern matches. */
  function linkFromMail(type, pathname) {
    const mail = MailerService.send
      .getCalls()
      .map((call) => call.args[0])
      .findLast((sent) => sent.type === type);
    const links = linksOf(mail.html).filter((url) =>
      pathname.test(url.pathname),
    );
    expect(links).to.have.length(1);
    return links[0];
  }

  const CONFIRMATION_PAGE =
    /^\/(cancellation\/.*\/confirm|booking\/verify-reject\/.*)$/;

  /** Sends a cancellation request and answers the id its link carries. */
  async function requestCancel(id, body = {}, token = h.cancellationToken(id)) {
    const res = await api()
      .post(`/api/${TENANT}/bookings/${id}/request-reject`)
      .send({ token, reason: "Krank", ...body });
    expect(res.status).to.equal(201);
    h.clearEffects();
    return linkFromMail(
      "VERIFY_BOOKING_REJECTION",
      CONFIRMATION_PAGE,
    ).searchParams.get("hookId");
  }

  const preview = (id, hookId, tenantId = TENANT) =>
    api().get(
      `/api/${tenantId}/bookings/${id}/hooks/${hookId}/cancellation-refund-preview`,
    );
  const release = (id, hookId, tenantId = TENANT) =>
    api().get(`/api/${tenantId}/bookings/${id}/hooks/${hookId}/release`);

  /** What the cancellation document was rendered with. */
  const documentOptions = () =>
    CancellationService.render.lastCall.args[0].options;

  /** The confirmation is refused; the booking stands, nothing goes out. */
  async function expectRefused(id, hookId, status, code) {
    h.clearEffects();
    const before = JSON.stringify([...h.store]);
    const res = await release(id, hookId);
    expect(res.status).to.equal(status);
    expect(res.body.code).to.equal(code);
    expect(JSON.stringify([...h.store])).to.equal(before);
    expect(h.takeEffects()).to.deep.equal([]);
  }

  /** The link no longer counts: the same 404 at both routes. */
  async function expectGone(id, hookId, tenantId = TENANT) {
    for (const res of [
      await preview(id, hookId, tenantId),
      await release(id, hookId, tenantId),
    ]) {
      expect(res.status).to.equal(404);
      expect(res.body.code).to.equal("booking_hook_not_found");
    }
  }

  // -----------------------------------------------------------------------

  describe("the whole way, from the booking mail to the cancellation", function () {
    const PAGES = {
      "with a storefront": {
        storeFrontUrl: STORE_FRONT_URL,
        link: (id, hookId) =>
          `${STORE_FRONT_URL}/cancellation/${TENANT}/${id}/confirm?hookId=${hookId}`,
      },
      "without a storefront": {
        storeFrontUrl: "",
        link: (id, hookId) =>
          `${FRONTEND_URL}/booking/verify-reject/${TENANT}?id=${id}&hookId=${hookId}`,
      },
    };

    for (const [where, { storeFrontUrl, link }] of Object.entries(PAGES)) {
      it(where, async function () {
        process.env.STORE_FRONT_URL = storeFrontUrl;
        const id = await paidBooking();
        const token = linkFromMail(
          "BOOKING_CONFIRMATION",
          /^\/(cancellation|booking\/request-reject)\//,
        ).searchParams.get("token");

        const hookId = await requestCancel(
          id,
          { bankDetails: BANK_DETAILS },
          token,
        );
        expect(
          linkFromMail("VERIFY_BOOKING_REJECTION", CONFIRMATION_PAGE).href,
        ).to.equal(link(id, hookId));

        const shown = await preview(id, hookId);
        expect(shown.status).to.equal(200);
        expect(shown.body.cancellable).to.equal(true);
        expect(h.stored(id).status).to.equal("confirmed");

        const released = await release(id, hookId);
        expect(released.status).to.equal(200);
        expect(released.body).to.deep.equal({
          bookings: [
            {
              id,
              tenantId: TENANT,
              title: "Raum (sofort)",
              bookableTitles: ["Raum (sofort)"],
              timeBegin: TIME_BEGIN,
              timeEnd: TIME_END,
              outcome: "cancelled",
              blockedReason: null,
            },
          ],
        });
        expect(h.stored(id).status).to.equal("cancelled");
        expect(h.stored(id).rejectionReason).to.equal("Krank");
        expect(documentOptions().bankDetails).to.deep.equal(BANK_DETAILS);
        expect(h.takeEffects()).to.include.members([
          "documents.cancellation B1",
          `mail.BOOKING_CANCEL ${CUSTOMER} [ST-1.pdf]`,
        ]);

        await expectGone(id, hookId);
      });
    }
  });

  describe("the preview", function () {
    it("names the booking with its state, the tenant, whether it is paid and the refund of now", async function () {
      const id = await paidBooking();
      const hookId = await requestCancel(id);

      const res = await preview(id, hookId);

      expect(res.status).to.equal(200);
      const {
        bookings,
        tenantName,
        paid,
        cancellable,
        unpaidRefundPreview,
        ...refund
      } = res.body;
      expect(unpaidRefundPreview).to.equal(null);
      const { hoursBeforeStart, timeBeforeStart, ...amounts } = refund;
      expect(hoursBeforeStart).to.be.a("number");
      expect(timeBeforeStart).to.have.all.keys("days", "hours");
      expect(amounts).to.deep.equal({
        bookingId: id,
        originalAmountEur: 40,
        refundAmountEur: 40,
        cancellationFeeEur: 0,
        suggestedRefundPercentage: 100,
        appliedRefundPercentage: 100,
        appliedTierHours: null,
      });
      expect({ tenantName, paid, cancellable }).to.deep.equal({
        tenantName: "Stadt Musterhausen",
        paid: true,
        cancellable: true,
      });
      expect(bookings).to.deep.equal([
        {
          id,
          tenantId: TENANT,
          title: "Raum (sofort)",
          bookableTitles: ["Raum (sofort)"],
          timeBegin: TIME_BEGIN,
          timeEnd: TIME_END,
          status: "confirmed",
          paid: true,
          cancellable: true,
          blockedReason: null,
          contactHint: null,
          refundPreview: refund,
        },
      ]);
    });

    it("names nothing of the booker nor of what the request carries", async function () {
      const id = await paidBooking();
      const hookId = await requestCancel(id, {
        reason: "Krankheitsfall",
        bankDetails: BANK_DETAILS,
      });

      const res = await preview(id, hookId);

      for (const personal of [
        "Erika",
        CUSTOMER,
        "Krankheitsfall",
        "bankDetails",
        hookId,
      ]) {
        expect(res.text).not.to.include(personal);
      }
    });

    it("says of a request that nothing is paid, and what stays due", async function () {
      h.tenant.cancellationRefundTiers = [
        { hoursBeforeStart: 0, refundPercentage: 25 },
      ];
      const id = await checkout("room");
      const hookId = await requestCancel(id);

      const res = await preview(id, hookId);

      expect(res.body).to.include({ paid: false, cancellationFeeEur: 30 });
      expect(res.body.bookings[0]).to.include({
        status: "requested",
        paid: false,
      });
    });

    it("shows the period of the event for a ticket without times of its own", async function () {
      const id = await ticketBooking();
      Object.assign(h.stored(id), { timeBegin: null, timeEnd: null });
      const hookId = await requestCancel(id);
      const period = { timeBegin: EVENT_BEGIN, timeEnd: EVENT_END };

      const shown = await preview(id, hookId);
      const released = await release(id, hookId);

      expect(shown.body.bookings[0]).to.include(period);
      expect(released.body.bookings[0]).to.include(period);
    });
  });

  it("refunds by the tiers of now, in the preview as on the document", async function () {
    h.tenant.cancellationRefundTiers = [
      { hoursBeforeStart: 48, refundPercentage: 100 },
      { hoursBeforeStart: 0, refundPercentage: 25 },
    ];
    // The lifecycle holds the real clock: the booking draws nearer instead.
    const beginsIn = (time) =>
      Object.assign(h.stored(id), {
        timeBegin: Date.now() + time,
        timeEnd: Date.now() + time + DAY,
      });
    const id = await paidBooking();
    beginsIn(3 * DAY);
    const hookId = await requestCancel(id);
    expect((await preview(id, hookId)).body.refundAmountEur).to.equal(40);

    beginsIn(DAY);

    const now = {
      refundAmountEur: 10,
      cancellationFeeEur: 30,
      appliedRefundPercentage: 25,
    };
    expect((await preview(id, hookId)).body).to.include(now);
    expect((await release(id, hookId)).status).to.equal(200);
    expect(documentOptions().refundCalculation).to.include(now);
    expect(h.stored(id).cancellationRefund).to.include(now);
  });

  describe("the end of the booking", function () {
    const NO_REFUND = {
      originalAmountEur: null,
      refundAmountEur: null,
      cancellationFeeEur: null,
      suggestedRefundPercentage: null,
      appliedRefundPercentage: null,
      hoursBeforeStart: null,
      appliedTierHours: null,
      timeBeforeStart: null,
    };

    it("between request and confirmation: the preview says so, the confirmation is refused as the request", async function () {
      const id = await paidBooking();
      const hookId = await requestCancel(id);
      at(TIME_END);

      const res = await preview(id, hookId);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({
        bookingId: id,
        ...NO_REFUND,
        unpaidRefundPreview: null,
        tenantName: "Stadt Musterhausen",
        paid: true,
        cancellable: false,
        bookings: [
          {
            id,
            tenantId: TENANT,
            title: "Raum (sofort)",
            bookableTitles: ["Raum (sofort)"],
            timeBegin: TIME_BEGIN,
            timeEnd: TIME_END,
            status: "confirmed",
            paid: true,
            cancellable: false,
            blockedReason: "ended",
            contactHint: null,
            refundPreview: null,
          },
        ],
      });
      await expectRefused(id, hookId, 409, "booking_ended");
    });

    async function expectConfirmed(id, hookId) {
      const shown = await preview(id, hookId);
      expect(shown.body.bookings[0]).to.include({
        cancellable: true,
        blockedReason: null,
      });
      const released = await release(id, hookId);
      expect(released.status).to.equal(200);
      expect(h.stored(id).hooks).to.deep.equal([]);
    }

    it("is the event's where it lasts longer than the booking", async function () {
      const id = await ticketBooking();
      h.stored(id).timeEnd = EVENT_END - 60 * 60 * 1000;
      const hookId = await requestCancel(id);
      at(EVENT_END - 1);

      await expectConfirmed(id, hookId);
    });

    it("never comes for a booking without one", async function () {
      const id = await paidBooking();
      Object.assign(h.stored(id), { timeBegin: null, timeEnd: null });
      const hookId = await requestCancel(id);
      at(TIME_END + 1000 * DAY);

      await expectConfirmed(id, hookId);
    });
  });

  describe("a booking that can no longer be cancelled otherwise", function () {
    it("its cancellation policy changed after the request", async function () {
      const id = await paidBooking();
      const hookId = await requestCancel(id);
      h.stored(id).cancellationPolicy = { userCancellable: false };

      const res = await preview(id, hookId);

      expect(res.status).to.equal(200);
      expect(res.body.cancellable).to.equal(false);
      expect(res.body.bookings[0].blockedReason).to.equal("policy");
      expect(res.body.bookings[0].contactHint).to.equal(null);
      await expectRefused(
        id,
        hookId,
        403,
        "booking_user_cancellation_disabled",
      );
    });

    it("names the tenant's hint beside the policy alone", async function () {
      const id = await paidBooking();
      const hookId = await requestCancel(id);
      const hint = "Bitte rufen Sie uns an: 0123 456789";
      const hintNow = async () =>
        (await preview(id, hookId)).body.bookings[0].contactHint;

      h.stored(id).cancellationPolicy = {
        userCancellable: true,
        contactHint: hint,
      };
      expect(await hintNow()).to.equal(null);

      h.stored(id).cancellationPolicy.userCancellable = false;
      expect(await hintNow()).to.equal(hint);
    });

    it("cancelled before 4.7, its request left behind", async function () {
      const id = await paidBooking();
      const hookId = await requestCancel(id);
      h.stored(id).status = "cancelled";

      const res = await preview(id, hookId);

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ cancellable: false, paid: false });
      expect(res.body.bookings[0]).to.include({
        status: "cancelled",
        blockedReason: "cancelled",
      });
      await expectRefused(id, hookId, 409, "invalid_transition");
    });
  });

  it("cancels by the link of a request from before 4.7", async function () {
    const id = await paidBooking();
    h.stored(id).hooks = [
      { id: "old-request", type: "REJECT", payload: { reason: "Krank" } },
    ];

    expect((await preview(id, "old-request")).body.cancellable).to.equal(true);
    expect((await release(id, "old-request")).status).to.equal(200);
    expect(h.stored(id).status).to.equal("cancelled");
    expect(h.stored(id).rejectionReason).to.equal("Krank");
  });

  describe("a link that does not count: always the same 404", function () {
    it("the request was replaced", async function () {
      const id = await paidBooking();
      const first = await requestCancel(id);
      const second = await requestCancel(id);

      await expectGone(id, first);
      expect(h.stored(id).status).to.equal("confirmed");
      expect((await preview(id, second)).status).to.equal(200);
    });

    it("no such request, booking or tenant, and the id of a withdrawal request", async function () {
      const id = await paidBooking();
      const other = await paidBooking();
      const hookId = await requestCancel(id);
      h.stored(other).hooks = [
        { id: "withdrawal", type: "WITHDRAWAL_REQUEST", payload: {} },
      ];

      await expectGone(id, "no-such-request");
      await expectGone(other, hookId);
      await expectGone(other, "withdrawal");
      await expectGone("ZZZZ-ZZZZ", hookId);
      await expectGone(id, hookId, TENANT_B);
    });
  });
});

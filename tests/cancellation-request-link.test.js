/**
 * The cancellation request with the signed link (ECCdigital/tickets#1707,
 * glossary "Stornoanfrage"): the link of the booking mails carries a token
 * bound to tenant and booking; with it alone the cancellation page reads the
 * booking and sends the request, for a guest as for a customer with an
 * account. Seen through the HTTP form, over the lifecycle harness; the link
 * comes from the mail.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  checkoutBody,
  adminForm,
  TENANT,
  TENANT_B,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");
const { setDate } = require("./helpers/frozen-date");
const MailerService = require("../src/commons/mail-service/mail-service");
const {
  signCancellationToken,
} = require("../src/commons/services/booking/cancellation-link");
const {
  signWithdrawalToken,
} = require("../src/commons/services/booking/withdrawal-request");
const {
  signCustomerUploadGroupLink,
  signCustomerUploadLink,
} = require("../src/commons/services/customer-upload/customer-upload-link");
const EventManager = require("../src/commons/data-managers/event-manager");
const { DOMAIN } = require("../src/commons/services/authorization/reach");
const { decryptBankDetails } = require("../src/commons/utilities/bank-details");

const STORE_FRONT_URL = "https://store.example.test";
const FRONTEND_URL = "https://admin.example.test";
// 19:00 and 22:00 in Berlin.
const EVENT_BEGIN = Date.UTC(2027, 5, 21, 17);
const EVENT_END = Date.UTC(2027, 5, 21, 20);

/** The links of a mail as a client reads them, its entities decoded. */
const linksOf = (html) =>
  [...html.matchAll(/href="([^"]*)"/g)].map(
    ([, href]) => new URL(href.replace(/&#x3D;/g, "=").replace(/&amp;/g, "&")),
  );

/** The path of the cancellation page, at the storefront or the Admin UI. */
const CANCELLATION_PAGE = /^\/(cancellation|booking\/request-reject)\//;

describe("cancellation request with the signed link", function () {
  let h;
  let env;

  beforeEach(async function () {
    env = {
      STORE_FRONT_URL: process.env.STORE_FRONT_URL,
      FRONTEND_URL: process.env.FRONTEND_URL,
    };
    process.env.STORE_FRONT_URL = STORE_FRONT_URL;
    process.env.FRONTEND_URL = FRONTEND_URL;
    setDate();
    h = await installHarness({
      tenant: {
        customerUploads: { enabled: true, formats: ["pdf"], retentionDays: 30 },
      },
    });
  });

  afterEach(async function () {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    sinon.restore();
    await h.close();
  });

  // --- the requests ------------------------------------------------------

  const api = () => h.api();

  /** A checkout through the storefront, as a guest unless `userId` is given. */
  async function checkout(bookableId, { userId = null, ...overrides } = {}) {
    const req = api().post(`/api/v2/${TENANT}/checkout`);
    if (userId) req.set(h.as(userId));
    const res = await req.send(checkoutBody(bookableId, overrides));
    expect(res.status).to.equal(200);
    return res.body.data.booking.id;
  }

  const pay = (id) =>
    api().post(`/api/${TENANT}/bookings/${id}/pay`).set(h.as(ADMIN)).send({});

  /** A booking paid, so confirmed: its confirmation is the last mail. */
  async function paidBooking(options) {
    const id = await checkout("auto-room", options);
    await pay(id);
    expect(h.stored(id).status).to.equal("confirmed");
    return id;
  }

  /** A requested ticket, entered by hand: its receipt is the last mail. */
  const ticketBooking = async () => (await h.manualBooking("ticket")).id;

  /** Adds the ticket of a second event, as the first but for `information`. */
  async function addTicketOf(id, information) {
    const { getEvent } = EventManager;
    const first = await getEvent("E1", TENANT, DOMAIN);
    getEvent.withArgs("E2").resolves({
      ...first,
      id: "E2",
      information: { ...first.information, ...information },
    });
    const [item] = h.stored(id).bookableItems;
    h.stored(id).bookableItems.push({
      ...item,
      _bookableUsed: { ...item._bookableUsed, eventId: "E2" },
    });
  }

  /** The last mail of a type that went out. */
  const mailOf = (type) =>
    MailerService.send
      .getCalls()
      .map((call) => call.args[0])
      .findLast((mail) => mail.type === type);

  /** The links to the cancellation page in a mail. */
  const cancellationLinksOf = (mail) =>
    linksOf(mail.html).filter((url) => CANCELLATION_PAGE.test(url.pathname));

  /** The token of the one cancellation link in the last mail of a type. */
  function tokenFromMail(type = "BOOKING_CONFIRMATION") {
    const links = cancellationLinksOf(mailOf(type));
    expect(links).to.have.length(1);
    return links[0].searchParams.get("token");
  }

  const readForm = (id, token, tenantId = TENANT) => {
    const req = api().get(`/api/${tenantId}/bookings/${id}/request-reject`);
    return token === undefined ? req : req.query({ token });
  };
  const requestCancellation = (id, body, tenantId = TENANT) =>
    api().post(`/api/${tenantId}/bookings/${id}/request-reject`).send(body);

  // -----------------------------------------------------------------------

  describe("the whole way, from the booking mail to the cancellation", function () {
    const PAGES = {
      "with a storefront": {
        storeFrontUrl: STORE_FRONT_URL,
        page: (id) => `${STORE_FRONT_URL}/cancellation/${TENANT}/${id}`,
        query: () => ["token"],
      },
      "without a storefront": {
        storeFrontUrl: "",
        page: () => `${FRONTEND_URL}/booking/request-reject/${TENANT}`,
        query: () => ["id", "token"],
      },
    };
    const BOOKERS = { "a guest": null, "a customer with an account": CUSTOMER };

    for (const [where, { storeFrontUrl, page, query }] of Object.entries(
      PAGES,
    )) {
      for (const [who, userId] of Object.entries(BOOKERS)) {
        it(`${where}, for ${who}`, async function () {
          process.env.STORE_FRONT_URL = storeFrontUrl;
          const id = await paidBooking({ userId });
          const [link, ...more] = cancellationLinksOf(
            mailOf("BOOKING_CONFIRMATION"),
          );
          expect(more).to.deep.equal([]);
          expect(`${link.origin}${link.pathname}`).to.equal(page(id));
          expect([...link.searchParams.keys()]).to.deep.equal(query());
          const token = link.searchParams.get("token");
          h.clearEffects();

          const form = await readForm(id, token);
          expect(form.status).to.equal(200);
          expect(form.body.booking.id).to.equal(id);

          const requested = await requestCancellation(id, {
            token,
            reason: "Krank",
          });
          expect(requested.status).to.equal(201);
          expect(h.stored(id).status).to.equal("confirmed");
          expect(h.takeEffects()).to.deep.equal([
            "store.save B1 confirmed [receipt]",
            `mail.VERIFY_BOOKING_REJECTION ${CUSTOMER}`,
          ]);

          const hookId = linksOf(mailOf("VERIFY_BOOKING_REJECTION").html)
            .map((url) => url.searchParams.get("hookId"))
            .find(Boolean);
          const released = await api().get(
            `/api/${TENANT}/bookings/${id}/hooks/${hookId}/release`,
          );
          expect(released.status).to.equal(200);
          expect(h.stored(id).status).to.equal("cancelled");
          expect(h.stored(id).rejectionReason).to.equal("Krank");
        });
      }
    }
  });

  describe("the view for the cancellation page", function () {
    it("names the booking, the tenant, whether it is paid and the refund as the cancellation dialog previews it", async function () {
      const id = await paidBooking();

      const res = await readForm(id, tokenFromMail());

      expect(res.status).to.equal(200);
      const { hoursBeforeStart, timeBeforeStart, ...refundPreview } =
        res.body.refundPreview;
      expect(hoursBeforeStart).to.be.a("number");
      expect(timeBeforeStart).to.have.all.keys("days", "hours");
      expect({ ...res.body, refundPreview }).to.deep.equal({
        booking: {
          id,
          tenantId: TENANT,
          title: "Raum (sofort)",
          bookableTitles: ["Raum (sofort)"],
          timeBegin: TIME_BEGIN,
          timeEnd: TIME_END,
        },
        tenantName: "Stadt Musterhausen",
        paid: true,
        cancellable: true,
        blockedReason: null,
        contactHint: null,
        refundPreview: {
          bookingId: id,
          originalAmountEur: 40,
          refundAmountEur: 40,
          cancellationFeeEur: 0,
          suggestedRefundPercentage: 100,
          appliedRefundPercentage: 100,
          appliedTierHours: null,
        },
        openRequest: false,
        series: null,
      });
    });

    it("names nothing else of the booker", async function () {
      const id = await paidBooking({ userId: CUSTOMER });

      const res = await readForm(id, tokenFromMail());

      for (const personal of ["Erika", CUSTOMER, "mail", "assignedUserId"]) {
        expect(res.text).not.to.include(personal);
      }
    });

    it("previews the fee of an unpaid booking by the tiers", async function () {
      h.tenant.cancellationRefundTiers = [
        { hoursBeforeStart: 0, refundPercentage: 25 },
      ];
      const id = await checkout("room");
      await api().get(`/api/${TENANT}/bookings/${id}/commit`).set(h.as(ADMIN));
      expect(h.stored(id).status).to.equal("payment_due");

      const res = await readForm(
        id,
        tokenFromMail("PAYMENT_LINK_AFTER_APPROVAL"),
      );

      expect(res.body).to.include({ paid: false, cancellable: true });
      expect(res.body.refundPreview).to.include({
        originalAmountEur: 40,
        refundAmountEur: 10,
        cancellationFeeEur: 30,
        appliedRefundPercentage: 25,
        appliedTierHours: 0,
      });
    });

    it("reads a free booking as not paid", async function () {
      const id = await checkout("free-room");

      const res = await readForm(
        id,
        tokenFromMail("FREE_BOOKING_CONFIRMATION"),
      );

      expect(res.body).to.include({ paid: false, cancellable: true });
      expect(res.body.refundPreview).to.include({ originalAmountEur: 0 });
    });

    it("shows the period of the event for a ticket without times of its own", async function () {
      const id = await ticketBooking();
      Object.assign(h.stored(id), { timeBegin: null, timeEnd: null });

      const res = await readForm(
        id,
        tokenFromMail("BOOKING_REQUEST_CONFIRMATION"),
      );

      expect(res.body.booking).to.include({
        title: "Ticket",
        timeBegin: EVENT_BEGIN,
        timeEnd: EVENT_END,
      });
    });

    it("shows the period from the first event to the last for tickets of several", async function () {
      const id = await ticketBooking();
      const token = tokenFromMail("BOOKING_REQUEST_CONFIRMATION");
      Object.assign(h.stored(id), { timeBegin: null, timeEnd: null });
      await addTicketOf(id, { startDate: "2027-06-20", endDate: "2027-06-23" });

      for (const turned of [false, true]) {
        if (turned) h.stored(id).bookableItems.reverse();
        expect((await readForm(id, token)).body.booking).to.include({
          timeBegin: EVENT_BEGIN - DAY,
          timeEnd: EVENT_END + 2 * DAY,
        });
      }
    });

    it("says that a request is open, never its id", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      await requestCancellation(id, { token, reason: "Krank" });
      const [{ id: hookId }] = h.stored(id).hooks;

      const res = await readForm(id, token);

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ openRequest: true, cancellable: true });
      expect(res.text).not.to.include(hookId);
      expect(res.text).not.to.include("Krank");
    });
  });

  describe("a booking the booker cannot cancel: the view is a 200 with the reason", function () {
    const BLOCKED = {
      cancellable: false,
      contactHint: null,
      refundPreview: null,
      openRequest: false,
    };

    const reject = (id) =>
      api()
        .post(`/api/${TENANT}/bookings/${id}/reject`)
        .set(h.as(ADMIN))
        .send({ reason: "Ausfall" });

    async function expectBlocked(id, token, expected) {
      const res = await readForm(id, token);
      expect(res.status).to.equal(200);
      expect(res.body.booking.id).to.equal(id);
      expect(res.body).to.deep.include({ ...BLOCKED, ...expected });
    }

    /** Nothing is stored and nothing goes out. */
    async function expectRefused(id, token, status, code) {
      h.clearEffects();
      const hooks = h.stored(id).hooks;
      const res = await requestCancellation(id, { token, reason: "Krank" });
      expect(res.status).to.equal(status);
      expect(res.body).to.deep.equal({ code, message: code });
      expect(h.stored(id).hooks).to.deep.equal(hooks);
      expect(h.takeEffects()).to.deep.equal([]);
    }

    it("cancelled", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      await reject(id);

      await expectBlocked(id, token, { blockedReason: "cancelled" });
      await expectRefused(id, token, 409, "invalid_transition");
    });

    it("rejected by the administration", async function () {
      const id = await checkout("room");
      const token = tokenFromMail("BOOKING_REQUEST_CONFIRMATION");
      await reject(id);
      expect(h.stored(id).status).to.equal("rejected");

      await expectBlocked(id, token, { blockedReason: "rejected" });
      await expectRefused(id, token, 409, "invalid_transition");
    });

    it("a request its booker cancelled reads as cancelled, not as rejected", async function () {
      const id = await checkout("room", { userId: CUSTOMER });
      const token = tokenFromMail("BOOKING_REQUEST_CONFIRMATION");
      await api()
        .post(`/api/${TENANT}/bookings/${id}/cancel`)
        .set(h.as(CUSTOMER))
        .send({ reason: "Krank" });
      expect(h.stored(id).status).to.equal("rejected");

      await expectBlocked(id, token, { blockedReason: "cancelled" });
    });

    it("withdrawn", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      const accepted = await api()
        .post(`/api/${TENANT}/bookings/${id}/accept-withdrawal`)
        .set(h.as(ADMIN))
        .send({ withdrawalRequestId: null });
      expect(accepted.status).to.equal(200);

      await expectBlocked(id, token, { blockedReason: "withdrawn" });
      await expectRefused(id, token, 409, "invalid_transition");
    });

    it("over", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      setDate(TIME_END);

      await expectBlocked(id, token, { blockedReason: "ended" });
      await expectRefused(id, token, 409, "booking_ended");
    });

    it("by its cancellation policy, with the tenant's hint", async function () {
      // Its mails carry no link: the policy changed after the mail.
      const id = await paidBooking();
      const token = tokenFromMail();
      h.stored(id).cancellationPolicy = {
        userCancellable: false,
        contactHint: " Rufen Sie uns an: 0123 456 ",
      };

      await expectBlocked(id, token, {
        blockedReason: "policy",
        contactHint: "Rufen Sie uns an: 0123 456",
      });
      await expectRefused(id, token, 403, "booking_user_cancellation_disabled");
    });

    it("the policy without a hint", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      h.stored(id).cancellationPolicy = {
        userCancellable: false,
        contactHint: "",
      };

      await expectBlocked(id, token, { blockedReason: "policy" });
    });
  });

  describe("the end of a booking", function () {
    async function expectCancellable(id, token) {
      const form = await readForm(id, token);
      expect(form.body).to.include({ cancellable: true, blockedReason: null });
      const res = await requestCancellation(id, { token, reason: "Krank" });
      expect(res.status).to.equal(201);
      expect(h.stored(id).hooks).to.have.length(1);
    }

    async function expectEnded(id, token) {
      const form = await readForm(id, token);
      expect(form.status).to.equal(200);
      expect(form.body).to.include({ blockedReason: "ended" });
      const res = await requestCancellation(id, { token, reason: "Krank" });
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("booking_ended");
      expect(h.stored(id).hooks).to.deep.equal([]);
    }

    it("is open until the moment before the booking ends", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      setDate(TIME_END - 1);

      await expectCancellable(id, token);
    });

    it("is the end of the event where it lasts longer than the booking", async function () {
      const id = await ticketBooking();
      const token = tokenFromMail("BOOKING_REQUEST_CONFIRMATION");
      h.stored(id).timeEnd = EVENT_END - 60 * 60 * 1000;
      setDate(EVENT_END - 1);

      await expectCancellable(id, token);
    });

    it("is over once event and booking are", async function () {
      const id = await ticketBooking();
      const token = tokenFromMail("BOOKING_REQUEST_CONFIRMATION");
      setDate(Math.max(EVENT_END, TIME_END));

      await expectEnded(id, token);
    });

    it("is the last event's with tickets of several", async function () {
      const id = await ticketBooking();
      const token = tokenFromMail("BOOKING_REQUEST_CONFIRMATION");
      await addTicketOf(id, { endDate: "2027-06-23" });
      setDate(EVENT_END + DAY);

      await expectCancellable(id, token);
    });

    it("never comes for a booking without one", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      Object.assign(h.stored(id), { timeBegin: null, timeEnd: null });
      setDate(TIME_END + 1000 * DAY);

      await expectCancellable(id, token);
    });

    it("moves with the booking: the link of the old mail still holds", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      const moved = await api()
        .put(`/api/${TENANT}/bookings`)
        .set(h.as(ADMIN))
        .send(
          adminForm(h.stored(id), {
            timeBegin: TIME_BEGIN + 7 * DAY,
            timeEnd: TIME_END + 7 * DAY,
          }),
        );
      expect(moved.status).to.equal(201);
      setDate(TIME_END + DAY);

      await expectCancellable(id, token);
    });
  });

  describe("without the token of this booking: always the same 404", function () {
    const NOT_FOUND = {
      code: "booking_not_found",
      message: "booking_not_found",
    };

    /** Both routes answer the one 404; nothing is stored, nothing goes out. */
    async function expectNotFound(id, token, tenantId = TENANT) {
      h.clearEffects();
      const before = JSON.stringify([...h.store]);
      const form = await readForm(id, token, tenantId);
      const requested = await requestCancellation(
        id,
        { token, reason: "Krank" },
        tenantId,
      );
      for (const res of [form, requested]) {
        expect(res.status).to.equal(404);
        expect(res.body).to.deep.equal(NOT_FOUND);
      }
      expect(JSON.stringify([...h.store])).to.equal(before);
      expect(h.takeEffects()).to.deep.equal([]);
    }

    it("no token, also for the signed-in booker", async function () {
      const id = await paidBooking({ userId: CUSTOMER });

      await expectNotFound(id, undefined);
      await expectNotFound(id, "");
      const own = await api()
        .post(`/api/${TENANT}/bookings/${id}/request-reject`)
        .set(h.as(CUSTOMER))
        .send({ reason: "Krank" });
      expect(own.status).to.equal(404);
      expect(own.body).to.deep.equal(NOT_FOUND);
    });

    it("the booking's fields are not asked for before the token", async function () {
      const id = await paidBooking();

      const res = await requestCancellation(id, {});

      expect(res.status).to.equal(404);
      expect(res.body).to.deep.equal(NOT_FOUND);
    });

    it("a token changed at any place", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      const [payload, signature] = token.split(".");
      // The last character of the signature carries two unused bits: its
      // neighbour reads as the same bytes.
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const last = alphabet.indexOf(signature.at(-1));
      for (const changed of [
        payload,
        `${payload}.`,
        `.${signature}`,
        `${token}.x`,
        `${token}=`,
        `${payload}.${signature.slice(0, -1)}${alphabet[last + 1]}`,
        `${payload}.${signature[0] === "x" ? "y" : "x"}${signature.slice(1)}`,
        `x${token}`,
      ]) {
        await expectNotFound(id, changed);
      }
    });

    it("a token that is no text", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();

      for (const value of [[token], { token }, 1, true, null]) {
        const res = await requestCancellation(id, {
          token: value,
          reason: "Krank",
        });
        expect(res.status).to.equal(404);
        expect(res.body).to.deep.equal(NOT_FOUND);
      }
      const twice = await api().get(
        `/api/${TENANT}/bookings/${id}/request-reject?token=${token}&token=${token}`,
      );
      expect(twice.status).to.equal(404);
      expect(h.stored(id).hooks).to.deep.equal([]);
    });

    it("the token of another booking", async function () {
      const other = await paidBooking();
      const otherToken = tokenFromMail();
      const id = await paidBooking();

      expect((await readForm(other, otherToken)).status).to.equal(200);
      await expectNotFound(id, otherToken);
    });

    it("the token of another tenant, and this token there", async function () {
      const id = await paidBooking();

      await expectNotFound(
        id,
        signCancellationToken({ tenantId: TENANT_B, bookingId: id }),
      );
      await expectNotFound(id, tokenFromMail(), TENANT_B);
    });

    it("a token for the withdrawal or for proofs", async function () {
      const id = await paidBooking();

      for (const token of [
        signWithdrawalToken({ tenantId: TENANT, bookingId: id }),
        signWithdrawalToken({ tenantId: TENANT, groupBookingId: id }),
        signCustomerUploadLink({ tenantId: TENANT, id }),
        signCustomerUploadGroupLink(TENANT, id),
      ]) {
        await expectNotFound(id, token);
      }
    });

    it("a booking that is not there, under a token signed for it", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      h.store.delete(id);

      await expectNotFound(id, token);
      await expectNotFound("ZZZZ-ZZZZ", token);
    });
  });

  describe("the token opens nothing else", function () {
    it("is refused by the withdrawal form and its request", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      const path = `/api/${TENANT}/bookings/${id}/withdrawal-request`;
      const own = signWithdrawalToken({ tenantId: TENANT, bookingId: id });
      expect((await api().get(path).query({ token: own })).status).to.equal(
        200,
      );

      const form = await api().get(path).query({ token });
      const request = await api()
        .post(path)
        .send({ token, refundMethod: "ORIGINAL_PAYMENT" });

      expect(form.status).to.equal(404);
      expect(request.status).to.equal(404);
      expect(h.stored(id).hooks).to.deep.equal([]);
    });

    it("is refused by the proofs of the booking", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();
      const readProofs = (link) =>
        api()
          .get(`/api/v2/${TENANT}/bookings/${id}/customer-uploads-by-link`)
          .set("X-Customer-Upload-Link", link);
      const own = signCustomerUploadLink({ tenantId: TENANT, id });
      expect((await readProofs(own)).status).to.equal(200);

      const res = await readProofs(token);

      // The answer of the proofs to any link that is not theirs.
      expect(res.status).to.equal(403);
    });
  });

  describe("the fields of the request", function () {
    const BANK_DETAILS = {
      accountHolder: "Erika Muster",
      bankName: "Sparkasse",
      iban: "DE89370400440532013000",
      bic: "COBADEFFXXX",
    };

    /** The request is refused; nothing is stored, nothing goes out. */
    async function expectRefused(id, body, code) {
      h.clearEffects();
      const res = await requestCancellation(id, body);
      expect(res.status).to.equal(400);
      expect(res.body).to.deep.equal({ code, message: code });
      expect(h.stored(id).hooks).to.deep.equal([]);
      expect(h.takeEffects()).to.deep.equal([]);
    }

    const storedPayload = (id) => {
      const { bankDetails, ...payload } = h.stored(id).hooks[0].payload;
      return bankDetails
        ? { ...payload, bankDetails: decryptBankDetails(bankDetails) }
        : payload;
    };

    it("needs a reason: 400 reason_required", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();

      for (const reason of [undefined, null, "", "  \n ", 5, ["Krank"]]) {
        await expectRefused(id, { token, reason }, "reason_required");
      }
    });

    it("keeps the reason trimmed, without bank details where none are given", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();

      for (const bankDetails of [
        undefined,
        null,
        {},
        { accountHolder: " ", iban: " ", bic: "", bankName: "" },
      ]) {
        h.stored(id).hooks = [];
        const res = await requestCancellation(id, {
          token,
          reason: " Krank ",
          bankDetails,
        });
        expect(res.status).to.equal(201);
        expect(storedPayload(id)).to.deep.equal({ reason: "Krank" });
      }
    });

    it("checks an IBAN given: 400 iban_invalid", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();

      for (const iban of ["DE88370400440532013000", "DE12 3456", 89, {}]) {
        await expectRefused(
          id,
          { token, reason: "Krank", bankDetails: { ...BANK_DETAILS, iban } },
          "iban_invalid",
        );
      }
    });

    it("checks a BIC given: 400 bic_invalid", async function () {
      const id = await paidBooking();
      const token = tokenFromMail();

      for (const bic of ["ABC", "COBADEFFXX", 5]) {
        await expectRefused(
          id,
          { token, reason: "Krank", bankDetails: { ...BANK_DETAILS, bic } },
          "bic_invalid",
        );
      }
    });

    it("keeps valid bank details of a paid booking, as typed in groups", async function () {
      const id = await paidBooking();

      const res = await requestCancellation(id, {
        token: tokenFromMail(),
        reason: "Krank",
        bankDetails: {
          ...BANK_DETAILS,
          iban: "de89 3704 0044 0532 0130 00",
          bic: "cobadeffxxx",
        },
      });

      expect(res.status).to.equal(201);
      expect(storedPayload(id)).to.deep.equal({
        reason: "Krank",
        bankDetails: BANK_DETAILS,
      });
    });

    it("drops the bank details of an unpaid or free booking, unchecked", async function () {
      const requested = await checkout("room");
      const requestedToken = tokenFromMail("BOOKING_REQUEST_CONFIRMATION");
      const free = await checkout("free-room");
      const freeToken = tokenFromMail("FREE_BOOKING_CONFIRMATION");

      for (const [id, token] of [
        [requested, requestedToken],
        [free, freeToken],
      ]) {
        const res = await requestCancellation(id, {
          token,
          reason: "Krank",
          bankDetails: { ...BANK_DETAILS, iban: "DE00" },
        });
        expect(res.status).to.equal(201);
        expect(storedPayload(id)).to.deep.equal({ reason: "Krank" });
      }
    });
  });

  describe("the mail of a series", function () {
    it("keeps one link per date, each with the token of its date", async function () {
      const res = await api()
        .post(`/api/v2/${TENANT}/checkout/group`)
        .send({
          bookableItems: [{ bookableId: "room", amount: 1 }],
          bookingAttempts: [
            { timeBegin: TIME_BEGIN, timeEnd: TIME_END },
            { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_END + DAY },
          ],
          name: "Erika Muster",
          mail: CUSTOMER,
          paymentProvider: "giroCockpit",
        });
      const ids = h
        .members(res.body.data.groupBooking.id)
        .map((booking) => booking.id);

      const links = cancellationLinksOf(mailOf("BOOKING_REQUEST_CONFIRMATION"));

      expect(links.map((url) => url.pathname)).to.deep.equal(
        ids.map((id) => `/cancellation/${TENANT}/${id}`),
      );
      const [first, second] = links.map((url) => url.searchParams.get("token"));
      expect((await readForm(ids[0], first)).status).to.equal(200);
      expect((await readForm(ids[1], second)).status).to.equal(200);
      expect((await readForm(ids[1], first)).status).to.equal(404);
    });
  });

  describe("the routes gone with the check of the name", function () {
    for (const path of [
      "verify-ownership",
      "cancellation-refund-preview/public",
    ]) {
      it(`GET /bookings/:id/${path} answers 404`, async function () {
        const id = await paidBooking();

        const res = await api()
          .get(`/api/${TENANT}/bookings/${id}/${path}`)
          .query({ name: "Erika Muster" });

        expect(res.status).to.equal(404);
      });
    }
  });
});

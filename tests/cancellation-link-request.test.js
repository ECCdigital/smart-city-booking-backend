/**
 * „Neuen Link anfordern“ (ECCdigital/tickets#1711): whoever names a booking
 * number gets the same answer, whatever there is behind it; the link itself
 * goes to the address of the booking alone. Seen through the HTTP form, over
 * the lifecycle harness and the in-memory rate limits.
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
  TIME_END,
} = require("./helpers/booking-lifecycle-harness");
const { setDate } = require("./helpers/frozen-date");
const {
  installInMemoryRateLimitEvents,
} = require("./helpers/in-memory-rate-limit-events");
const { captureLogLines } = require("./helpers/log-lines");
const { whenIdle } = require("../src/commons/services/user/after-answer");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const MailerService = require("../src/commons/mail-service/mail-service");

const STORE_FRONT_URL = "https://store.example.test";
const FRONTEND_URL = "https://admin.example.test";
const MAIL_TYPE = "CANCELLATION_LINK";
const MINUTE = 60 * 1000;

const ENV_KEYS = [
  "STORE_FRONT_URL",
  "FRONTEND_URL",
  "RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_SHORT",
  "RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_LONG",
  "RATE_LIMIT_CANCELLATION_LINK_PER_IP",
];

/** The links of a mail as a client reads them, its entities decoded. */
const linksOf = (html) =>
  [...html.matchAll(/href="([^"]*)"/g)].map(
    ([, href]) => new URL(href.replace(/&#x3D;/g, "=").replace(/&amp;/g, "&")),
  );

describe("a new cancellation link asked for with the booking number", function () {
  let h;
  let env;

  beforeEach(async function () {
    env = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.STORE_FRONT_URL = STORE_FRONT_URL;
    process.env.FRONTEND_URL = FRONTEND_URL;
    setDate();
    h = await installHarness();
    installInMemoryRateLimitEvents();
  });

  afterEach(async function () {
    await whenIdle();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    sinon.restore();
    await h.close();
  });

  // --- the requests ------------------------------------------------------

  /** A checkout through the storefront, as a guest unless `userId` is given. */
  async function checkout(bookableId, { userId = null, ...overrides } = {}) {
    const req = h.api().post(`/api/v2/${TENANT}/checkout`);
    if (userId) req.set(h.as(userId));
    const res = await req.send(checkoutBody(bookableId, overrides));
    expect(res.status).to.equal(200);
    return res.body.data.booking.id;
  }

  /** A booking paid, so confirmed; its mails so far are forgotten. */
  async function paidBooking(options) {
    const id = await checkout("auto-room", options);
    await h
      .api()
      .post(`/api/${TENANT}/bookings/${id}/pay`)
      .set(h.as(ADMIN))
      .send({});
    expect(h.stored(id).status).to.equal("confirmed");
    h.clearEffects();
    return id;
  }

  const reject = (id) =>
    h
      .api()
      .post(`/api/${TENANT}/bookings/${id}/reject`)
      .set(h.as(ADMIN))
      .send({ reason: "Ausfall" });

  const ask = (id, tenantId = TENANT) =>
    h.api().post(`/api/${tenantId}/bookings/${id}/cancellation-link`);

  /** Asks for a link and waits for what runs after the answer. */
  async function askAndSettle(id, tenantId) {
    const res = await ask(id, tenantId);
    await whenIdle();
    return res;
  }

  /** The one answer, whatever there is behind the booking number. */
  function expectTheAnswer(res) {
    expect(res.status).to.equal(202);
    expect(res.text).to.equal("Accepted");
  }

  const mailsWithLink = () =>
    MailerService.send
      .getCalls()
      .map((call) => call.args[0])
      .filter((mail) => mail.type === MAIL_TYPE);

  const LINK_MAIL = `mail.${MAIL_TYPE} ${CUSTOMER}`;

  // -----------------------------------------------------------------------

  describe("the mail", function () {
    const PAGES = {
      "with a storefront": {
        storeFrontUrl: STORE_FRONT_URL,
        page: (id) => `${STORE_FRONT_URL}/cancellation/${TENANT}/${id}`,
      },
      "without a storefront": {
        storeFrontUrl: "",
        page: () => `${FRONTEND_URL}/booking/request-reject/${TENANT}`,
      },
    };

    for (const [where, { storeFrontUrl, page }] of Object.entries(PAGES)) {
      it(`carries one link that opens the cancellation page, ${where}`, async function () {
        process.env.STORE_FRONT_URL = storeFrontUrl;
        const id = await paidBooking();

        expectTheAnswer(await askAndSettle(id));

        expect(h.takeEffects()).to.deep.equal([LINK_MAIL]);
        const links = linksOf(mailsWithLink()[0].html).filter((url) =>
          url.searchParams.has("token"),
        );
        expect(links).to.have.length(1);
        expect(`${links[0].origin}${links[0].pathname}`).to.equal(page(id));
        const view = await h
          .api()
          .get(`/api/${TENANT}/bookings/${id}/request-reject`)
          .query({ token: links[0].searchParams.get("token") });
        expect(view.status).to.equal(200);
        expect(view.body).to.deep.include({ cancellable: true });
        expect(view.body.booking.id).to.equal(id);
      });
    }

    it("goes to the address of the booking, not to that of the account", async function () {
      const id = await paidBooking({ userId: CUSTOMER });
      h.stored(id).mail = "verein@example.test";

      expectTheAnswer(await askAndSettle(id));

      expect(h.stored(id).assignedUserId).to.equal(CUSTOMER);
      expect(h.takeEffects()).to.deep.equal([
        `mail.${MAIL_TYPE} verein@example.test`,
      ]);
    });

    it("keeps its text, whatever the tenant stored under its name", async function () {
      h.tenant.mailSnippets = { "cancellation-link": "Eigener Text" };
      h.tenant.mailSubjects = { "cancellation-link": "Eigener Betreff" };
      const id = await paidBooking();

      await askAndSettle(id);

      const [mail] = mailsWithLink();
      expect(mail.subject).to.equal(
        "Ihr neuer Link zum Stornieren Ihrer Buchung im Stadt Musterhausen",
      );
      expect(mail.html).to.include("Sie haben einen neuen Link");
      expect(mail.html).not.to.include("Eigener");
    });
  });

  describe("the same answer and no mail", function () {
    async function expectNoMail(id, tenantId) {
      h.clearEffects();
      expectTheAnswer(await askAndSettle(id, tenantId));
      expect(h.takeEffects()).to.deep.equal([]);
    }

    it("for a booking number nobody has, also at a tenant that is not there", async function () {
      await paidBooking();

      await expectNoMail("ZZZZ-ZZZZ");
      await expectNoMail("ZZZZ-ZZZZ", "no-tenant");
      await expectNoMail("erika%40example.test");
    });

    it("for a booking of another tenant", async function () {
      const id = await paidBooking();

      await expectNoMail(id, TENANT_B);
      await expectNoMail(id, "no-tenant");
    });

    it("for a booking cancelled, rejected or withdrawn", async function () {
      const cancelled = await paidBooking();
      await reject(cancelled);
      const rejected = await checkout("room");
      await reject(rejected);
      const withdrawn = await paidBooking();
      await h
        .api()
        .post(`/api/${TENANT}/bookings/${withdrawn}/accept-withdrawal`)
        .set(h.as(ADMIN))
        .send({ withdrawalRequestId: null });

      for (const [id, status] of [
        [cancelled, "cancelled"],
        [rejected, "rejected"],
        [withdrawn, "withdrawn"],
      ]) {
        expect(h.stored(id).status).to.equal(status);
        await expectNoMail(id);
      }
    });

    it("for a booking that is over", async function () {
      const id = await paidBooking();
      setDate(TIME_END);

      await expectNoMail(id);
    });

    it("for a booking its policy does not let the booker cancel", async function () {
      const id = await paidBooking();
      h.stored(id).cancellationPolicy = {
        userCancellable: false,
        contactHint: "Rufen Sie uns an",
      };

      await expectNoMail(id);
    });

    it("where the mail fails: the next request goes out at once", async function () {
      const id = await paidBooking();
      h.failing.add(`mail.${MAIL_TYPE}`);

      expectTheAnswer(await askAndSettle(id));
      expect(h.takeEffects()).to.deep.equal([`${LINK_MAIL} FAILED`]);

      h.failing.clear();
      expectTheAnswer(await askAndSettle(id));
      expect(h.takeEffects()).to.deep.equal([LINK_MAIL]);
    });

    it("where mail is off at the instance: that counts nothing either", async function () {
      const id = await paidBooking();
      MailerService.send.resolves({
        status: "skipped",
        reason: "mail_disabled",
      });

      expectTheAnswer(await askAndSettle(id));
      expectTheAnswer(await askAndSettle(id));

      expect(mailsWithLink()).to.have.length(2);
    });
  });

  it("answers before the booking is read", async function () {
    const id = await paidBooking();
    let read;
    const gate = new Promise((resolve) => {
      read = resolve;
    });
    let reading = false;
    const { getBooking } = BookingManager;
    BookingManager.getBooking = async (...args) => {
      reading = true;
      await gate;
      return getBooking(...args);
    };

    try {
      expectTheAnswer(await ask(id));
      expect(h.takeEffects()).to.deep.equal([]);

      read();
      await whenIdle();
    } finally {
      BookingManager.getBooking = getBooking;
    }
    expect(reading).to.equal(true);
    expect(h.takeEffects()).to.deep.equal([LINK_MAIL]);
  });

  describe("the limits per booking: the same answer, no mail", function () {
    const START = TIME_END - 10 * 24 * 60 * MINUTE;

    it("one mail a minute", async function () {
      const id = await paidBooking();
      const other = await paidBooking();
      const clock = setDate(START);
      await askAndSettle(id);
      h.clearEffects();

      clock.tick(MINUTE - 1);
      expectTheAnswer(await askAndSettle(id));
      expect(h.takeEffects()).to.deep.equal([]);

      // Another booking has a limit of its own.
      await askAndSettle(other);
      expect(h.takeEffects()).to.deep.equal([LINK_MAIL]);

      clock.tick(1);
      expectTheAnswer(await askAndSettle(id));
      expect(h.takeEffects()).to.deep.equal([LINK_MAIL]);
    });

    it("five mails an hour", async function () {
      const id = await paidBooking();
      const clock = setDate(START);
      for (let i = 0; i < 5; i += 1) {
        await askAndSettle(id);
        clock.tick(2 * MINUTE);
      }
      expect(h.takeEffects()).to.deep.equal(Array(5).fill(LINK_MAIL));

      expectTheAnswer(await askAndSettle(id));
      expect(h.takeEffects()).to.deep.equal([]);

      clock.tick(50 * MINUTE);
      expectTheAnswer(await askAndSettle(id));
      expect(h.takeEffects()).to.deep.equal([LINK_MAIL]);
    });
  });

  describe("the limit per IP address", function () {
    it("30 requests an hour, the 31st is a 429 with Retry-After, whether there is such a booking or not", async function () {
      const id = await paidBooking();
      const clock = setDate(TIME_END - 10 * 24 * 60 * MINUTE);
      for (let i = 0; i < 30; i += 1) {
        expectTheAnswer(await askAndSettle(i % 2 ? id : "ZZZZ-ZZZZ"));
      }
      h.clearEffects();
      clock.tick(20 * MINUTE);

      for (const asked of [id, "ZZZZ-ZZZZ"]) {
        const res = await askAndSettle(asked);
        expect(res.status).to.equal(429);
        expect(res.headers["retry-after"]).to.equal("2400");
        expect(res.body).to.deep.equal({
          error: "TooManyRequestsError",
          code: "too_many_requests",
          statusCode: 429,
          params: { retryAfterSeconds: 2400 },
        });
      }
      expect(h.takeEffects()).to.deep.equal([]);

      clock.tick(40 * MINUTE);
      expectTheAnswer(await askAndSettle(id));
      expect(h.takeEffects()).to.deep.equal([LINK_MAIL]);
    });

    it("reads its limits from the environment", async function () {
      process.env.RATE_LIMIT_CANCELLATION_LINK_PER_IP = "2";
      process.env.RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_SHORT = "2";
      const id = await paidBooking();

      expectTheAnswer(await askAndSettle(id));
      expectTheAnswer(await askAndSettle(id));
      expect(h.takeEffects()).to.deep.equal([LINK_MAIL, LINK_MAIL]);
      expect((await askAndSettle(id)).status).to.equal(429);
    });
  });

  describe("the log", function () {
    it("says what became of a request, without an address or an unknown number", async function () {
      const id = await paidBooking();
      const log = captureLogLines();
      try {
        await askAndSettle(id);
        await askAndSettle(id);
        await askAndSettle("erika%40example.test");
        h.stored(id).cancellationPolicy = { userCancellable: false };
        await askAndSettle(id);

        const lines = log.lines.filter(
          (line) => line.log_event === "booking.cancellation_link",
        );
        expect(
          lines.map(({ tenant_id, booking_id, result, reason }) => ({
            tenant_id,
            booking_id,
            result,
            reason,
          })),
        ).to.deep.equal(
          [
            { booking_id: id, result: "ok", reason: undefined },
            { booking_id: id, result: "rejected", reason: "rate_limited" },
            {
              booking_id: undefined,
              result: "rejected",
              reason: "unknown_booking",
            },
            { booking_id: id, result: "rejected", reason: "policy" },
          ].map((line) => ({ tenant_id: TENANT, ...line })),
        );
      } finally {
        log.stop();
      }
    });
  });
});

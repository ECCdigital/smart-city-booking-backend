/**
 * The withdrawal request (glossary "Widerrufsanfrage"):
 * the customer's withdrawal through the storefront's form, kept as a hook at
 * the booking until the staff accept or reject it. Run over the in-memory
 * adapters: the stored booking and its hooks, the documents and the mails.
 * Besides: the token of the mail link, the link itself and who may send.
 */

const { expect } = require("chai");

const {
  createBookingLifecycle,
} = require("../src/commons/services/booking-lifecycle/booking-lifecycle");
const {
  createGroupBookingLifecycle,
} = require("../src/commons/services/booking-lifecycle/group-booking-lifecycle");
const {
  TRIGGER,
} = require("../src/commons/services/booking-lifecycle/booking-state");
const {
  checkWithdrawalRequest,
  openWithdrawalRequestOf,
  readWithdrawalToken,
  signWithdrawalToken,
  withdrawalFormUrl,
} = require("../src/commons/services/booking/withdrawal-request");
const {
  withdrawalUrlOf,
} = require("../src/commons/services/booking/booking-withdrawal");
const {
  mayWithdraw,
  formView,
} = require("../src/commons/services/booking/withdrawal-request-service");
const { decryptBankDetails } = require("../src/commons/utilities/bank-details");
const SecurityUtils = require("../src/commons/utilities/security-utils");
const {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} = require("../src/errors/BaseError");
const {
  inMemoryAdapters,
  effectTable,
} = require("./helpers/in-memory-lifecycle-adapters");

const TENANT = "tenant-1";
const GROUP = "G-1";
const NOW = 1_756_800_000_000;
const DAY = 24 * 60 * 60 * 1000;
const SECRET = "0123456789abcdef0123456789abcdef";
const IBAN = "DE89 3704 0044 0532 0130 00";

const TENANT_ROW = Object.freeze({
  id: TENANT,
  name: "Stadt",
  mail: "amt@stadt.de",
  cancellationRefundTiers: [],
});

function booking(overrides = {}) {
  return {
    id: "B-1",
    tenantId: TENANT,
    assignedUserId: "erika",
    status: "confirmed",
    priceEur: 40,
    timeCreated: NOW - DAY,
    timeBegin: NOW + 10 * DAY,
    timeEnd: NOW + 10 * DAY + 2 * 60 * 60 * 1000,
    paymentProvider: "giroCockpit",
    mail: "erika@example.test",
    name: "Erika Muster",
    company: "",
    attachments: [],
    hooks: [],
    bookableItems: [
      {
        bookableId: "room",
        amount: 1,
        _bookableUsed: { type: "room", title: "Sporthalle" },
      },
    ],
    ...overrides,
  };
}

const BANK_REQUEST = Object.freeze({
  refundMethod: "BANK_TRANSFER",
  bankDetails: { accountHolder: " Erika Muster ", iban: IBAN, bic: "" },
  consent: true,
});

function lifecycleOver(bookings, groups = []) {
  const adapters = inMemoryAdapters({ bookings, groups, tenant: TENANT_ROW });
  return {
    adapters,
    single: createBookingLifecycle(adapters),
    group: createGroupBookingLifecycle(adapters),
  };
}

async function failing(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

function mails(adapters) {
  return adapters.mail.calls.map(({ args: [type, ctx] }) => ({ type, ctx }));
}

function requestHookOf(row) {
  return row.hooks.find((hook) => hook.type === "WITHDRAWAL_REQUEST");
}

/** The ids of the requests open at the stored rows, as the staff see them. */
function openRequestIds(adapters) {
  return [...adapters.store.rows.values()]
    .map((row) => openWithdrawalRequestOf(row)?.id)
    .filter(Boolean);
}

describe("withdrawal request", function () {
  let secret;
  let storeFrontUrl;

  beforeEach(function () {
    secret = process.env.CRYPTO_SECRET;
    storeFrontUrl = process.env.STORE_FRONT_URL;
    process.env.CRYPTO_SECRET = SECRET;
  });

  afterEach(function () {
    if (secret === undefined) {
      delete process.env.CRYPTO_SECRET;
    } else {
      process.env.CRYPTO_SECRET = secret;
    }
    if (storeFrontUrl === undefined) {
      delete process.env.STORE_FRONT_URL;
    } else {
      process.env.STORE_FRONT_URL = storeFrontUrl;
    }
  });

  describe("checkWithdrawalRequest", function () {
    it("asks nothing of an unpaid booking", function () {
      expect(checkWithdrawalRequest({}, { paid: false })).to.deep.equal({
        refundMethod: null,
        bankDetails: null,
      });
    });

    it("takes the original payment as a note, without bank details", function () {
      expect(
        checkWithdrawalRequest(
          { refundMethod: "ORIGINAL_PAYMENT", bankDetails: { iban: IBAN } },
          { paid: true },
        ),
      ).to.deep.equal({ refundMethod: "ORIGINAL_PAYMENT", bankDetails: null });
    });

    it("takes the transfer with the account compacted, the BIC optional", function () {
      expect(
        checkWithdrawalRequest(BANK_REQUEST, { paid: true }),
      ).to.deep.equal({
        refundMethod: "BANK_TRANSFER",
        bankDetails: {
          accountHolder: "Erika Muster",
          iban: "DE89370400440532013000",
        },
      });
    });

    it("refuses each missing or wrong field with its code", function () {
      const codeOf = (input) => {
        try {
          checkWithdrawalRequest(input, { paid: true });
        } catch (err) {
          expect(err).to.be.instanceOf(BadRequestError);
          return err.code;
        }
        return null;
      };
      const bank = (details, extra = {}) => ({
        ...BANK_REQUEST,
        bankDetails: { ...BANK_REQUEST.bankDetails, ...details },
        ...extra,
      });
      expect(codeOf({})).to.equal("refund_method_required");
      expect(codeOf(bank({ accountHolder: " " }))).to.equal(
        "account_holder_required",
      );
      expect(codeOf(bank({ iban: "DE89 3704 0044 0532 0130 01" }))).to.equal(
        "iban_invalid",
      );
      expect(codeOf(bank({ bic: "COBA" }))).to.equal("bic_invalid");
      expect(codeOf(bank({}, { consent: false }))).to.equal("consent_required");
    });
  });

  describe("checkWithdrawalRequest: fields that are no text", function () {
    const codeOf = (details) => {
      try {
        checkWithdrawalRequest(
          {
            ...BANK_REQUEST,
            bankDetails: { ...BANK_REQUEST.bankDetails, ...details },
          },
          { paid: true },
        );
      } catch (err) {
        expect(err).to.be.instanceOf(BadRequestError);
        return err.code;
      }
      return null;
    };

    it("refuses an account holder that is an object, with or without toString", function () {
      expect(codeOf({ accountHolder: {} })).to.equal("account_holder_required");
      expect(codeOf({ accountHolder: Object.create(null) })).to.equal(
        "account_holder_required",
      );
      expect(codeOf({ accountHolder: ["Erika"] })).to.equal(
        "account_holder_required",
      );
      expect(codeOf({ accountHolder: 42 })).to.equal("account_holder_required");
    });

    it("refuses an IBAN or a BIC that is no text", function () {
      expect(codeOf({ iban: Object.create(null) })).to.equal("iban_invalid");
      expect(codeOf({ iban: ["DE89370400440532013000"] })).to.equal(
        "iban_invalid",
      );
      expect(codeOf({ bic: Object.create(null) })).to.equal("bic_invalid");
      expect(codeOf({ bic: ["COBADEFFXXX"] })).to.equal("bic_invalid");
    });
  });

  describe("the token of the mail link", function () {
    it("is valid for the booking or the group it was signed for, at its tenant", function () {
      const forBooking = signWithdrawalToken({
        tenantId: TENANT,
        bookingId: "B-1",
      });
      const forGroup = signWithdrawalToken({
        tenantId: TENANT,
        bookingId: "B-1",
        groupBookingId: GROUP,
      });
      expect(readWithdrawalToken(forBooking, TENANT)).to.deep.equal({
        bookingId: "B-1",
      });
      expect(readWithdrawalToken(forGroup, TENANT)).to.deep.equal({
        groupBookingId: GROUP,
      });
      expect(readWithdrawalToken(forBooking, "tenant-2")).to.equal(null);
    });

    it("is refused when changed, made up or empty", function () {
      const token = signWithdrawalToken({ tenantId: TENANT, bookingId: "B-1" });
      const [, signature] = token.split(".");
      const forged = `${Buffer.from("b:B-2").toString("base64url")}.${signature}`;
      expect(readWithdrawalToken(forged, TENANT)).to.equal(null);
      expect(readWithdrawalToken("abc", TENANT)).to.equal(null);
      expect(readWithdrawalToken("", TENANT)).to.equal(null);
      expect(readWithdrawalToken(undefined, TENANT)).to.equal(null);
    });
  });

  describe("the withdrawal link", function () {
    it("leads to the storefront's form with a token where the instance has one", function () {
      process.env.STORE_FRONT_URL = "https://store.example.test/";
      const url = withdrawalUrlOf(TENANT_ROW, booking(), NOW);
      const { pathname, searchParams } = new URL(url);
      expect(pathname).to.equal("/withdrawal/tenant-1/B-1");
      expect(
        readWithdrawalToken(searchParams.get("token"), TENANT),
      ).to.deep.equal({ bookingId: "B-1" });
    });

    it("carries the group's token for a group's mail", function () {
      process.env.STORE_FRONT_URL = "https://store.example.test";
      const url = withdrawalUrlOf(TENANT_ROW, booking(), NOW, {
        groupBookingId: GROUP,
      });
      expect(
        readWithdrawalToken(new URL(url).searchParams.get("token"), TENANT),
      ).to.deep.equal({ groupBookingId: GROUP });
    });

    it("stays the mail to the tenant without a storefront, and null where not offered", function () {
      delete process.env.STORE_FRONT_URL;
      expect(withdrawalUrlOf(TENANT_ROW, booking(), NOW)).to.match(/^mailto:/);
      expect(
        withdrawalFormUrl({ tenantId: TENANT, bookingId: "B-1" }),
      ).to.equal(null);
      process.env.STORE_FRONT_URL = "https://store.example.test";
      expect(
        withdrawalUrlOf(TENANT_ROW, booking({ company: "GmbH" }), NOW),
      ).to.equal(null);
      expect(
        withdrawalUrlOf(
          TENANT_ROW,
          booking({ timeCreated: NOW - 15 * DAY }),
          NOW,
        ),
      ).to.equal(null);
    });
  });

  describe("who may send it", function () {
    const bookings = [booking(), booking({ id: "B-2" })];

    it("the holder of a token for the group or one of its bookings", function () {
      const group = signWithdrawalToken({
        tenantId: TENANT,
        bookingId: "B-1",
        groupBookingId: GROUP,
      });
      const single = signWithdrawalToken({
        tenantId: TENANT,
        bookingId: "B-2",
      });
      expect(
        mayWithdraw({
          tenantId: TENANT,
          token: group,
          bookings,
          groupBookingId: GROUP,
        }),
      ).to.equal(true);
      expect(
        mayWithdraw({
          tenantId: TENANT,
          token: single,
          bookings,
          groupBookingId: GROUP,
        }),
      ).to.equal(true);
      expect(
        mayWithdraw({
          tenantId: TENANT,
          token: group,
          bookings,
          groupBookingId: "G-2",
        }),
      ).to.equal(false);
    });

    it("the signed-in owner of every booking, nobody else", function () {
      expect(
        mayWithdraw({ tenantId: TENANT, userId: "erika", bookings }),
      ).to.equal(true);
      expect(
        mayWithdraw({ tenantId: TENANT, userId: "max", bookings }),
      ).to.equal(false);
      expect(mayWithdraw({ tenantId: TENANT, bookings })).to.equal(false);
      expect(
        mayWithdraw({ tenantId: TENANT, token: "forged.token", bookings }),
      ).to.equal(false);
    });
  });

  describe("the form's view", function () {
    it("names the booking, the group, the full refund and an open request masked", function () {
      const encrypted = SecurityUtils.encrypt("DE89370400440532013000");
      const withRequest = booking({
        hooks: [
          {
            id: "h-1",
            type: "WITHDRAWAL_REQUEST",
            timeCreated: NOW,
            payload: {
              refundMethod: "BANK_TRANSFER",
              bankDetails: { iban: encrypted },
            },
          },
        ],
      });
      const view = formView(
        {
          booking: withRequest,
          group: { id: GROUP },
          bookings: [withRequest, booking({ id: "B-2" })],
        },
        TENANT_ROW,
        NOW,
      );
      expect(view).to.deep.include({
        tenantName: "Stadt",
        // The booking's own figures; the series' for the dates still open.
        group: {
          id: GROUP,
          bookingCount: 2,
          withdrawableCount: 1,
          paid: true,
          paidCount: 1,
          amountEur: 40,
          priceEur: 40,
        },
        paid: true,
        amountEur: 40,
        withdrawalOffered: true,
        openRequest: {
          timeCreated: NOW,
          refundMethod: "BANK_TRANSFER",
          ibanMasked: "****3000",
        },
      });
      expect(view.booking).to.deep.include({
        id: "B-1",
        title: "Sporthalle",
        bookableTitles: ["Sporthalle"],
      });
    });

    it("asks no refund of an unpaid booking", function () {
      const view = formView(
        {
          booking: booking({ status: "payment_due" }),
          group: null,
          bookings: [booking({ status: "payment_due" })],
        },
        TENANT_ROW,
        NOW,
      );
      expect(view).to.include({ paid: false, amountEur: null });
      expect(view.booking.priceEur).to.equal(40);
    });

    it("names the price of a free booking and of its series' open dates, so the form can tell free from unpaid", function () {
      const free = booking({ status: "payment_due", priceEur: 0 });
      const view = formView(
        {
          booking: free,
          group: { id: GROUP },
          bookings: [free, booking({ id: "B-2", priceEur: 0 })],
        },
        TENANT_ROW,
        NOW,
      );
      expect(view).to.include({ paid: false, amountEur: null });
      expect(view.booking.priceEur).to.equal(0);
      expect(view.group).to.include({ paid: false, priceEur: 0 });
    });

    it("leaves a price it does not know unknown", function () {
      const unknown = booking({ status: "payment_due", priceEur: null });
      const view = formView(
        {
          booking: unknown,
          group: { id: GROUP },
          bookings: [unknown, booking({ id: "B-2", priceEur: 0 })],
        },
        TENANT_ROW,
        NOW,
      );
      expect(view.booking.priceEur).to.equal(null);
      expect(view.group.priceEur).to.equal(null);
    });
  });

  describe("lifecycle: requestWithdrawal", function () {
    it("keeps the state, stores the request with the bank details encrypted and mails the customer and the tenant", async function () {
      const { adapters, single } = lifecycleOver([booking()]);

      const outcome = await single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });

      expect(effectTable(outcome)).to.deep.equal([
        "persist store.save ok",
        "notify mail.WITHDRAWAL_REQUEST_RECEIVED ok",
        "notify mail.WITHDRAWAL_REQUEST_NOTICE ok",
      ]);
      const row = adapters.store.rows.get("B-1");
      expect(row.status).to.equal("confirmed");
      const hook = requestHookOf(row);
      expect(hook.payload.refundMethod).to.equal("BANK_TRANSFER");
      expect(SecurityUtils.isEncrypted(hook.payload.bankDetails.iban)).to.equal(
        true,
      );
      expect(decryptBankDetails(hook.payload.bankDetails)).to.deep.equal({
        accountHolder: "Erika Muster",
        iban: "DE89370400440532013000",
      });
      for (const { ctx } of mails(adapters)) {
        expect(ctx).to.include({
          refundMethod: "BANK_TRANSFER",
          ibanMasked: "****3000",
        });
      }
    });

    it("keeps the customer's optional message, trimmed, and hands it to the mails", async function () {
      const { adapters, single } = lifecycleOver([booking()]);
      await single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
        message: "  Termin passt leider nicht.  ",
      });
      const hook = requestHookOf(adapters.store.rows.get("B-1"));
      expect(hook.payload.message).to.equal("Termin passt leider nicht.");
      for (const { ctx } of mails(adapters)) {
        expect(ctx.message).to.equal("Termin passt leider nicht.");
      }
    });

    it("stores no message where the customer wrote none, and cuts a long one", async function () {
      const { adapters, single } = lifecycleOver([
        booking(),
        booking({ id: "B-2" }),
      ]);
      await single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
        message: "   ",
      });
      await single.requestWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
        message: "x".repeat(3000),
      });
      expect(
        requestHookOf(adapters.store.rows.get("B-1")).payload,
      ).to.not.have.property("message");
      expect(
        requestHookOf(adapters.store.rows.get("B-2")).payload.message,
      ).to.have.length(2000);
    });

    it("asks an unpaid booking for nothing", async function () {
      const { adapters, single } = lifecycleOver([
        booking({ status: "payment_due" }),
      ]);
      await single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
      });
      const hook = requestHookOf(adapters.store.rows.get("B-1"));
      expect(hook.payload).to.deep.equal({ refundMethod: null });
    });

    it("refuses a business booking, one after 14 days, one no longer live and a second request", async function () {
      const refused = async (stored) => {
        const { single } = lifecycleOver([stored]);
        return failing(
          single.requestWithdrawal(TENANT, "B-1", {
            trigger: TRIGGER.CUSTOMER,
            ...BANK_REQUEST,
          }),
        );
      };
      const business = await refused(booking({ company: "Musterfirma GmbH" }));
      const late = await refused(booking({ timeCreated: NOW - 15 * DAY }));
      const cancelled = await refused(booking({ status: "cancelled" }));
      const second = await refused(
        booking({
          hooks: [{ id: "h-1", type: "WITHDRAWAL_REQUEST", payload: {} }],
        }),
      );
      expect(business).to.be.instanceOf(ForbiddenError);
      expect(business.code).to.equal("withdrawal_not_offered");
      expect(late.code).to.equal("withdrawal_not_offered");
      expect(cancelled).to.be.instanceOf(ConflictError);
      expect(cancelled.code).to.equal("invalid_transition");
      expect(second).to.be.instanceOf(ConflictError);
      expect(second.code).to.equal("withdrawal_request_open");
    });

    it("writes nothing for a wrong IBAN", async function () {
      const { adapters, single } = lifecycleOver([booking()]);
      const err = await failing(
        single.requestWithdrawal(TENANT, "B-1", {
          trigger: TRIGGER.CUSTOMER,
          ...BANK_REQUEST,
          bankDetails: { accountHolder: "Erika", iban: "DE00 1234" },
        }),
      );
      expect(err.code).to.equal("iban_invalid");
      expect(adapters.store.rows.get("B-1").hooks).to.deep.equal([]);
      expect(adapters.mail.calls).to.deep.equal([]);
    });
  });

  describe("lifecycle: rejectWithdrawal, acceptWithdrawal, cancel", function () {
    async function requested(stored = booking()) {
      const over = lifecycleOver([stored]);
      await over.single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      over.adapters.mail.calls.length = 0;
      return over;
    }

    it("rejects with a reason: the request goes, the state stays, the customer gets the reason", async function () {
      const { adapters, single } = await requested();
      const outcome = await single.rejectWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.ADMIN,
        reason: "  § 312g Abs. 2 Nr. 9 BGB  ",
      });
      expect(effectTable(outcome)).to.deep.equal([
        "persist store.save ok",
        "notify mail.WITHDRAWAL_REQUEST_REJECTED ok",
      ]);
      const row = adapters.store.rows.get("B-1");
      expect(row.status).to.equal("confirmed");
      expect(requestHookOf(row)).to.equal(undefined);
      expect(mails(adapters)[0].ctx.reason).to.equal("§ 312g Abs. 2 Nr. 9 BGB");
    });

    it("refuses a rejection without a reason or without a request", async function () {
      const { single } = await requested();
      const noReason = await failing(
        single.rejectWithdrawal(TENANT, "B-1", { trigger: TRIGGER.ADMIN }),
      );
      expect(noReason.code).to.equal("reason_required");
      const { single: plain } = lifecycleOver([booking()]);
      const noRequest = await failing(
        plain.rejectWithdrawal(TENANT, "B-1", {
          trigger: TRIGGER.ADMIN,
          reason: "x",
        }),
      );
      expect(noRequest).to.be.instanceOf(NotFoundError);
      expect(noRequest.code).to.equal("withdrawal_request_not_found");
    });

    it("accepts with the request's bank details on the receipt; the request is no longer open but stays as history", async function () {
      const { adapters, single } = await requested();
      await single.acceptWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.ADMIN,
        withdrawalRequestId: requestHookOf(adapters.store.rows.get("B-1")).id,
        cancelledByUserId: "admin-1",
      });
      const row = adapters.store.rows.get("B-1");
      expect(row.status).to.equal("withdrawn");
      expect(openWithdrawalRequestOf(row)).to.equal(null);
      // The bank details stay, encrypted, for a receipt issued again.
      expect(
        decryptBankDetails(requestHookOf(row).payload.bankDetails),
      ).to.include({ iban: "DE89370400440532013000" });
      const [{ args }] = adapters.documents.calls.filter(
        (call) => call.op === "issue",
      );
      expect(args[0].type).to.equal("withdrawal");
      expect(args[0].options.bankDetails).to.include({
        accountHolder: "Erika Muster",
        iban: "DE89370400440532013000",
      });
      expect(mails(adapters).map((m) => m.type)).to.deep.equal([
        "BOOKING_WITHDRAWAL",
      ]);
    });

    it("accepts only the request the staff saw: another one meanwhile is 409, nothing written", async function () {
      const { adapters, single } = await requested();
      const seen = requestHookOf(adapters.store.rows.get("B-1")).id;
      // R1 rejected meanwhile, the customer sends R2.
      await single.rejectWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.ADMIN,
        reason: "Nicht zulässig",
      });
      await single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        refundMethod: "ORIGINAL_PAYMENT",
      });
      const writes = adapters.store.writes.length;

      const err = await failing(
        single.acceptWithdrawal(TENANT, "B-1", {
          trigger: TRIGGER.ADMIN,
          withdrawalRequestId: seen,
        }),
      );

      expect(err).to.be.instanceOf(ConflictError);
      expect(err.code).to.equal("withdrawal_request_changed");
      expect(adapters.store.writes).to.have.length(writes);
      expect(adapters.store.rows.get("B-1").status).to.equal("confirmed");
    });

    it("an acceptance by mail, seen without a request, is 409 where one came in meanwhile", async function () {
      const { adapters, single } = await requested();

      const err = await failing(
        single.acceptWithdrawal(TENANT, "B-1", {
          trigger: TRIGGER.ADMIN,
          withdrawalRequestId: null,
        }),
      );

      expect(err.code).to.equal("withdrawal_request_changed");
      expect(adapters.store.rows.get("B-1").status).to.equal("confirmed");
    });

    it("asks which request the staff saw: 400 without it", async function () {
      const { adapters, single } = await requested();

      const err = await failing(
        single.acceptWithdrawal(TENANT, "B-1", { trigger: TRIGGER.ADMIN }),
      );

      expect(err).to.be.instanceOf(BadRequestError);
      expect(err.code).to.equal("withdrawal_request_id_required");
      expect(adapters.store.rows.get("B-1").status).to.equal("confirmed");
    });

    it("cancelling ends the open request with its bank details", async function () {
      const { adapters, single } = await requested();
      await single.cancel(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        reason: "Termin verschoben",
      });
      expect(requestHookOf(adapters.store.rows.get("B-1"))).to.equal(undefined);
    });
  });

  describe("group lifecycle", function () {
    const members = () => [
      booking({ id: "B-1", groupBookingId: GROUP }),
      booking({ id: "B-2", groupBookingId: GROUP }),
    ];
    const groupRow = {
      id: GROUP,
      tenantId: TENANT,
      bookingIds: ["B-1", "B-2"],
    };

    it("requests for every date: a hook at each member, one mail each to the customer and the tenant with the group", async function () {
      const { adapters, group } = lifecycleOver(members(), [groupRow]);
      await group.requestWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      for (const id of ["B-1", "B-2"]) {
        expect(requestHookOf(adapters.store.rows.get(id))).to.not.equal(
          undefined,
        );
      }
      const sent = mails(adapters);
      expect(sent.map((m) => m.type)).to.deep.equal([
        "WITHDRAWAL_REQUEST_RECEIVED",
        "WITHDRAWAL_REQUEST_NOTICE",
      ]);
      expect(sent[0].ctx).to.include({ groupBookingId: GROUP });
      expect(sent[1].ctx).to.include({ groupId: GROUP });
    });

    it("requests for the dates still open only, and mails those", async function () {
      const stored = members();
      stored[1].hooks = [{ id: "h", type: "WITHDRAWAL_REQUEST", payload: {} }];
      const { adapters, group } = lifecycleOver(stored, [groupRow]);
      await group.requestWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      expect(requestHookOf(adapters.store.rows.get("B-1"))).to.not.equal(
        undefined,
      );
      const sent = mails(adapters);
      expect(sent).to.have.length(2);
      for (const { ctx } of sent) {
        expect(ctx.bookingIds).to.deep.equal(["B-1"]);
      }
    });

    it("refuses where every date has a request open already", async function () {
      const stored = members();
      for (const member of stored) {
        member.hooks = [{ id: "h", type: "WITHDRAWAL_REQUEST", payload: {} }];
      }
      const { group } = lifecycleOver(stored, [groupRow]);
      const err = await failing(
        group.requestWithdrawal(TENANT, GROUP, {
          trigger: TRIGGER.CUSTOMER,
          ...BANK_REQUEST,
        }),
      );
      expect(err.code).to.equal("withdrawal_request_open");
    });

    it("lets a single date of the series be withdrawn on its own", async function () {
      const { adapters, single } = lifecycleOver(members(), [groupRow]);
      await single.requestWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      expect(requestHookOf(adapters.store.rows.get("B-2"))).to.not.equal(
        undefined,
      );
      expect(requestHookOf(adapters.store.rows.get("B-1"))).to.equal(undefined);
    });

    it("accepts the open requests together: one receipt, one mail, the other dates untouched", async function () {
      const stored = [
        ...members(),
        booking({ id: "B-3", groupBookingId: GROUP }),
      ];
      const { adapters, group } = lifecycleOver(stored, [
        { ...groupRow, bookingIds: ["B-1", "B-2", "B-3"] },
      ]);
      await group.requestWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      // B-3 joined later and has no request.
      const third = adapters.store.rows.get("B-3");
      third.hooks = [];
      adapters.mail.calls.length = 0;

      await group.acceptWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.ADMIN,
        withdrawalRequestIds: openRequestIds(adapters),
        cancelledByUserId: "admin-1",
      });

      for (const id of ["B-1", "B-2"]) {
        const row = adapters.store.rows.get(id);
        expect(row.status).to.equal("withdrawn");
        expect(openWithdrawalRequestOf(row)).to.equal(null);
        expect(requestHookOf(row)).to.not.equal(undefined);
        expect(row.cancellationRefund.appliedRefundPercentage).to.equal(100);
      }
      expect(adapters.store.rows.get("B-3").status).to.equal("confirmed");
      const issued = adapters.documents.calls.filter(
        (call) => call.op === "issue",
      );
      expect(issued).to.have.length(1);
      expect(issued[0].args[0]).to.include({
        type: "withdrawal",
        groupBookingId: GROUP,
      });
      expect(issued[0].args[0].bookingIds).to.deep.equal(["B-1", "B-2"]);
      expect(issued[0].args[0].options.bankDetails).to.include({
        iban: "DE89370400440532013000",
      });
      const sent = mails(adapters);
      expect(sent.map((m) => m.type)).to.deep.equal(["BOOKING_WITHDRAWAL"]);
      expect(sent[0].ctx.bookingIds).to.deep.equal(["B-1", "B-2"]);
    });

    it("issues a single receipt where one date alone is accepted", async function () {
      const { adapters, single, group } = lifecycleOver(members(), [groupRow]);
      await single.requestWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      await group.acceptWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.ADMIN,
        withdrawalRequestIds: openRequestIds(adapters),
      });
      const [{ args }] = adapters.documents.calls.filter(
        (call) => call.op === "issue",
      );
      expect(args[0].bookingIds).to.deep.equal(["B-2"]);
      expect(args[0].groupBookingId ?? null).to.equal(null);
      expect(adapters.store.rows.get("B-1").status).to.equal("confirmed");
    });

    it("refuses to settle requests for different accounts on one receipt", async function () {
      const { adapters, single, group } = lifecycleOver(members(), [groupRow]);
      await single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      await single.requestWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
        bankDetails: {
          accountHolder: "Max Muster",
          iban: "GB33BUKB20201555555555",
        },
      });
      const err = await failing(
        group.acceptWithdrawal(TENANT, GROUP, {
          trigger: TRIGGER.ADMIN,
          withdrawalRequestIds: openRequestIds(adapters),
        }),
      );
      expect(err).to.be.instanceOf(ConflictError);
      expect(err.code).to.equal("withdrawal_requests_differ");
      for (const id of ["B-1", "B-2"]) {
        expect(adapters.store.rows.get(id).status).to.equal("confirmed");
      }

      // One by one, each date keeps its own account.
      await single.acceptWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.ADMIN,
        withdrawalRequestId: requestHookOf(adapters.store.rows.get("B-2")).id,
      });
      const [{ args }] = adapters.documents.calls.filter(
        (call) => call.op === "issue",
      );
      expect(args[0].options.bankDetails).to.include({
        iban: "GB33BUKB20201555555555",
      });
    });

    it("lends no date's account to a date paid after its request", async function () {
      const { adapters, single, group } = lifecycleOver(
        [
          booking({ id: "B-1", groupBookingId: GROUP, status: "payment_due" }),
          booking({ id: "B-2", groupBookingId: GROUP }),
        ],
        [groupRow],
      );
      // B-1 asks while unpaid: no refund, no account.
      await single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
      });
      adapters.store.rows.get("B-1").status = "confirmed";
      await single.requestWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      const err = await failing(
        group.acceptWithdrawal(TENANT, GROUP, {
          trigger: TRIGGER.ADMIN,
          withdrawalRequestIds: openRequestIds(adapters),
        }),
      );
      expect(err).to.be.instanceOf(ConflictError);
      expect(err.code).to.equal("withdrawal_requests_differ");
    });

    it("settles requests for the same account together, however it was typed", async function () {
      const { adapters, single, group } = lifecycleOver(members(), [groupRow]);
      await single.requestWithdrawal(TENANT, "B-1", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      await single.requestWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
        bankDetails: {
          accountHolder: "erika muster",
          iban: IBAN.replace(/\s/g, ""),
        },
      });
      await group.acceptWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.ADMIN,
        withdrawalRequestIds: openRequestIds(adapters),
      });
      for (const id of ["B-1", "B-2"]) {
        expect(adapters.store.rows.get(id).status).to.equal("withdrawn");
      }
    });

    it("accepts only the requests the staff saw: a request rejected and sent again meanwhile is 409, nothing written", async function () {
      const { adapters, single, group } = lifecycleOver(members(), [groupRow]);
      await group.requestWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      const seen = ["B-1", "B-2"].map(
        (id) => requestHookOf(adapters.store.rows.get(id)).id,
      );
      await single.rejectWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.ADMIN,
        reason: "Nicht zulässig",
      });
      await single.requestWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });

      const err = await failing(
        group.acceptWithdrawal(TENANT, GROUP, {
          trigger: TRIGGER.ADMIN,
          withdrawalRequestIds: seen,
        }),
      );

      expect(err).to.be.instanceOf(ConflictError);
      expect(err.code).to.equal("withdrawal_request_changed");
      for (const id of ["B-1", "B-2"]) {
        expect(adapters.store.rows.get(id).status).to.equal("confirmed");
      }
    });

    it("asks which requests the staff saw: 400 without them", async function () {
      const { group } = lifecycleOver(members(), [groupRow]);
      await group.requestWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });

      const err = await failing(
        group.acceptWithdrawal(TENANT, GROUP, { trigger: TRIGGER.ADMIN }),
      );

      expect(err).to.be.instanceOf(BadRequestError);
      expect(err.code).to.equal("withdrawal_request_ids_required");
    });

    it("refuses an acceptance without an open request", async function () {
      const { group } = lifecycleOver(members(), [groupRow]);
      const err = await failing(
        group.acceptWithdrawal(TENANT, GROUP, {
          trigger: TRIGGER.ADMIN,
          withdrawalRequestIds: [],
        }),
      );
      expect(err).to.be.instanceOf(NotFoundError);
      expect(err.code).to.equal("withdrawal_request_not_found");
    });

    it("names only the dates whose request it rejects", async function () {
      const { adapters, single, group } = lifecycleOver(members(), [groupRow]);
      await single.requestWithdrawal(TENANT, "B-2", {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      adapters.mail.calls.length = 0;
      await group.rejectWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.ADMIN,
        reason: "Nicht zulässig",
      });
      const [rejected] = mails(adapters);
      expect(rejected.type).to.equal("WITHDRAWAL_REQUEST_REJECTED");
      expect(rejected.ctx.bookingIds).to.deep.equal(["B-2"]);
    });

    it("rejects for every member with one mail", async function () {
      const { adapters, group } = lifecycleOver(members(), [groupRow]);
      await group.requestWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.CUSTOMER,
        ...BANK_REQUEST,
      });
      adapters.mail.calls.length = 0;
      await group.rejectWithdrawal(TENANT, GROUP, {
        trigger: TRIGGER.ADMIN,
        reason: "Nicht zulässig",
      });
      for (const id of ["B-1", "B-2"]) {
        expect(requestHookOf(adapters.store.rows.get(id))).to.equal(undefined);
      }
      expect(mails(adapters).map((m) => m.type)).to.deep.equal([
        "WITHDRAWAL_REQUEST_REJECTED",
      ]);
    });
  });
});

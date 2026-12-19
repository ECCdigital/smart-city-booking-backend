/**
 * The validity period of a bookable (`validFrom`, `validUntil`): two
 * optional dates without a time, both days inclusive, read in the server's
 * time zone. Nothing outside it can be booked or is offered as free, at
 * every entrance of the checkout and in occupancy and calendar; a bookable
 * without the dates behaves as before.
 */

const { execFileSync } = require("child_process");
const path = require("path");

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  checkoutBody,
  TENANT,
  CUSTOMER,
  ADMIN,
} = require("./helpers/booking-lifecycle-harness");
const {
  installInMemoryRateLimitEvents,
} = require("./helpers/in-memory-rate-limit-events");
const { Bookable } = require("../src/commons/entities/bookable/bookable");
const BookableModel = require("../src/commons/data-managers/models/bookableModel");
const { ValidationError } = require("../src/errors/ValidationError");
const {
  getValidityPeriodBounds,
} = require("../src/commons/utilities/validity-period");
const {
  isWithinValidityPeriod,
  restrictPeriodsToValidityPeriod,
} = require("../src/commons/availability/availability-rules");
const {
  runValidityPeriodCheck,
} = require("../src/commons/availability/checkout-availability-checks");
const {
  CHECK_TYPES,
} = require("../src/commons/availability/checkout-check-types");
const {
  checkWindowAvailability,
} = require("../src/commons/availability/check-window-availability");
const {
  InMemoryAvailabilityDataProvider,
} = require("../src/commons/availability/providers");
const {
  generateBlockPeriodInstances,
} = require("../src/commons/utilities/block-period-generator");
const {
  CHECKOUT_REASONS,
} = require("../src/commons/services/checkout/checkout-reasons");
const {
  normalizeCheckError,
} = require("../src/commons/services/checkout/normalize-check-error");
const {
  periodHelpers: { generateTimePeriodsFromBlockPeriods },
} = require("../src/commons/services/calendar-service");
const CalendarServiceV2 = require("../src/commons/services/calendar-service-v2");
const {
  AvailabilityContext,
} = require("../src/commons/services/availability/availability-context");
const {
  CheckoutPermissions,
} = require("../src/commons/services/checkout/checkout-permissions");
const MembershipManager = require("../src/commons/data-managers/membership-manager");
const { DOMAIN } = require("../src/commons/services/authorization/reach");

const HOUR = 60 * 60 * 1000;

/** A moment in the server's time zone, as the validity period reads its dates. */
function at(isoDate, time = "00:00") {
  const [year, month, day] = isoDate.split("-").map(Number);
  const [hours, minutes] = time.split(":").map(Number);
  return new Date(year, month - 1, day, hours, minutes, 0, 0).getTime();
}

const window = (isoDate, from, to) => ({
  timeBegin: at(isoDate, from),
  timeEnd: at(isoDate, to),
});

// One week, Monday to Friday, well in the future.
const VALID_FROM = "2027-06-21";
const VALID_UNTIL = "2027-06-25";
const period = { validFrom: VALID_FROM, validUntil: VALID_UNTIL };

const FIRST_DAY = window(VALID_FROM, "00:00", "02:00");
const LAST_DAY = {
  timeBegin: at(VALID_UNTIL, "22:00"),
  timeEnd: at("2027-06-26"),
};
const DAY_BEFORE = window("2027-06-20", "10:00", "12:00");
const DAY_AFTER = window("2027-06-26", "10:00", "12:00");
const ACROSS_THE_END = {
  timeBegin: at(VALID_UNTIL, "23:00"),
  timeEnd: at("2027-06-26", "01:00"),
};

// Friday 13:00 to Saturday 12:00, and a shorter one within it. The
// longer one reaches beyond the last day of the period.
const overnight = {
  id: "overnight",
  label: "Über Nacht",
  startWeekday: 5,
  startTime: "13:00",
  endWeekday: 6,
  endTime: "12:00",
};
const afternoon = {
  id: "afternoon",
  label: "Nachmittag",
  startWeekday: 5,
  startTime: "14:00",
  endWeekday: 5,
  endTime: "16:00",
};

// A limit in months that the dates of this file never reach.
const FAR_ADVANCE = 1200;

const free = (availability) =>
  availability
    .filter((segment) => segment.available)
    .map(({ timeBegin, timeEnd }) => ({ timeBegin, timeEnd }));

// The calendar reads its range in the server's time zone when the dates
// carry a time: 19 to 27 June, whole days.
const CALENDAR_RANGE = {
  startDate: "2027-06-19T12:00:00",
  endDate: "2027-06-27T12:00:00",
};

// Monday to Wednesday: the Friday blocks of this file are not in it.
const RANGE_WITHOUT_BLOCK = {
  startDate: "2027-06-21T12:00:00",
  endDate: "2027-06-23T12:00:00",
};

describe("validity period of a bookable: the rule", function () {
  it("reads both days as inclusive", function () {
    expect(getValidityPeriodBounds(period)).to.deep.equal({
      start: at(VALID_FROM),
      end: at("2027-06-26"),
    });

    for (const inside of [FIRST_DAY, LAST_DAY]) {
      expect(isWithinValidityPeriod(period, inside.timeBegin, inside.timeEnd))
        .to.be.true;
    }
    for (const outside of [DAY_BEFORE, DAY_AFTER, ACROSS_THE_END]) {
      expect(isWithinValidityPeriod(period, outside.timeBegin, outside.timeEnd))
        .to.be.false;
    }
    // A minute before the first day and a minute after the last.
    expect(
      isWithinValidityPeriod(
        period,
        FIRST_DAY.timeBegin - 60 * 1000,
        FIRST_DAY.timeEnd,
      ),
    ).to.be.false;
    expect(
      isWithinValidityPeriod(
        period,
        LAST_DAY.timeBegin,
        LAST_DAY.timeEnd + 60 * 1000,
      ),
    ).to.be.false;
  });

  it("refuses a booking without a duration that begins when the period is over", function () {
    const end = at("2027-06-26");

    expect(isWithinValidityPeriod(period, end, end)).to.be.false;
    expect(isWithinValidityPeriod(period, end - HOUR, end)).to.be.true;
  });

  it("is unbounded on a side without a date", function () {
    const from = { validFrom: VALID_FROM };
    const until = { validUntil: VALID_UNTIL, validFrom: "" };

    expect(getValidityPeriodBounds(from).end).to.equal(null);
    expect(isWithinValidityPeriod(from, DAY_AFTER.timeBegin, DAY_AFTER.timeEnd))
      .to.be.true;
    expect(
      isWithinValidityPeriod(from, DAY_BEFORE.timeBegin, DAY_BEFORE.timeEnd),
    ).to.be.false;

    expect(getValidityPeriodBounds(until).start).to.equal(null);
    expect(
      isWithinValidityPeriod(until, DAY_BEFORE.timeBegin, DAY_BEFORE.timeEnd),
    ).to.be.true;
    expect(
      isWithinValidityPeriod(until, DAY_AFTER.timeBegin, DAY_AFTER.timeEnd),
    ).to.be.false;
  });

  it("bounds nothing without the dates and compares nothing without a time", function () {
    for (const bookable of [{}, { validFrom: null, validUntil: null }, null]) {
      expect(
        isWithinValidityPeriod(
          bookable,
          DAY_AFTER.timeBegin,
          DAY_AFTER.timeEnd,
        ),
      ).to.be.true;
    }
    expect(isWithinValidityPeriod(period, null, undefined)).to.be.true;
    expect(isWithinValidityPeriod(period, "not a time", DAY_AFTER.timeEnd)).to
      .be.false;
  });

  it("bounds the periods of a calendar, leaving the unavailable as they are", function () {
    const rangeStart = at("2027-06-14");
    const rangeEnd = at("2027-07-01");
    const closed = {
      start: at("2027-06-23"),
      end: at("2027-06-24"),
      available: false,
    };

    expect(
      restrictPeriodsToValidityPeriod(
        [
          { start: rangeStart, end: closed.start, available: true },
          closed,
          { start: closed.end, end: rangeEnd, available: true, label: "x" },
        ],
        period,
      ),
    ).to.deep.equal([
      { start: rangeStart, end: at(VALID_FROM), available: false },
      { start: at(VALID_FROM), end: closed.start, available: true },
      closed,
      { start: closed.end, end: at("2027-06-26"), available: true, label: "x" },
      { start: at("2027-06-26"), end: rangeEnd, available: false, label: "x" },
    ]);
    // A period that lies outside as a whole.
    expect(
      restrictPeriodsToValidityPeriod(
        [{ start: at("2027-07-01"), end: at("2027-07-08"), available: true }],
        period,
      ),
    ).to.deep.equal([
      { start: at("2027-07-01"), end: at("2027-07-08"), available: false },
    ]);
    // Without the dates the very same list comes back.
    const periods = [{ start: rangeStart, end: rangeEnd, available: true }];
    expect(restrictPeriodsToValidityPeriod(periods, {})).to.equal(periods);
  });

  it("refuses with the check type and a reason of its own", function () {
    const room = { id: "room", title: "Raum", ...period };

    expect(
      runValidityPeriodCheck({ originBookable: room, ...FIRST_DAY }),
    ).to.deep.equal({
      checkType: CHECK_TYPES.VALIDITY_PERIOD,
      available: true,
    });

    let refusal;
    try {
      runValidityPeriodCheck({ originBookable: room, ...DAY_AFTER });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).to.include({
      checkType: "validity-period",
      available: false,
      bookableId: "room",
      validFrom: VALID_FROM,
      validUntil: VALID_UNTIL,
    });
    expect(normalizeCheckError(refusal)).to.deep.include({
      reason: "checkout.outside_validity_period",
      checkType: "validity-period",
    });
    expect(CHECKOUT_REASONS.OUTSIDE_VALIDITY_PERIOD).to.equal(
      "checkout.outside_validity_period",
    );
  });
});

describe("validity period of a bookable: days of a daylight-saving change", function () {
  this.timeout(10000);

  /**
   * The bounds of a bookable, and whether each window lies within them, in
   * a process of its own: the time zone of a running one can only be
   * changed while `process.env` is still the original object, which
   * another test file may have replaced.
   */
  const inTimeZone = (timeZone, bookable, windows = []) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          `const { getValidityPeriodBounds } = require("./src/commons/utilities/validity-period");
           const { isWithinValidityPeriod } = require("./src/commons/availability/availability-rules/validity-period-rules");
           const { bookable, windows } = JSON.parse(process.argv[1]);
           process.stdout.write(JSON.stringify({
             ...getValidityPeriodBounds(bookable),
             within: windows.map(([begin, end]) => isWithinValidityPeriod(bookable, begin, end)),
           }));`,
          JSON.stringify({ bookable, windows }),
        ],
        {
          cwd: path.join(__dirname, ".."),
          env: { ...process.env, TZ: timeZone },
          encoding: "utf8",
        },
      ),
    );

  it("keeps the 23 hours of the day the clocks go forward", function () {
    // 28 March 2027: 02:00 CET becomes 03:00 CEST.
    const day = { validFrom: "2027-03-28", validUntil: "2027-03-28" };
    const start = Date.UTC(2027, 2, 27, 23, 0);
    const end = Date.UTC(2027, 2, 28, 22, 0);
    expect(end - start).to.equal(23 * HOUR);

    expect(
      inTimeZone("Europe/Berlin", day, [
        // The last two hours of the day end at midnight, 22:00 UTC.
        [end - 2 * HOUR, end],
        // A day counted as 24 hours would let this hour of the 29th through.
        [end, end + HOUR],
      ]),
    ).to.deep.equal({ start, end, within: [true, false] });
  });

  it("keeps the 25 hours of the day the clocks go back", function () {
    // 31 October 2027: 03:00 CEST becomes 02:00 CET.
    const day = { validFrom: "2027-10-31", validUntil: "2027-10-31" };
    const start = Date.UTC(2027, 9, 30, 22, 0);
    const end = Date.UTC(2027, 9, 31, 23, 0);
    expect(end - start).to.equal(25 * HOUR);

    expect(
      inTimeZone("Europe/Berlin", day, [
        // The last hour of the day would be cut off by a day of 24 hours.
        [end - HOUR, end],
        [start - HOUR, start + HOUR],
      ]),
    ).to.deep.equal({ start, end, within: [true, false] });
  });

  it("ends a period on the eve of the change at local midnight", function () {
    expect(
      inTimeZone("Europe/Berlin", { validUntil: "2027-03-27" }).end,
    ).to.equal(Date.UTC(2027, 2, 27, 23, 0));
  });

  it("ends at the next midnight where the last day itself has none", function () {
    // Chile, 5 September 2027: the clocks go from 00:00 to 01:00.
    const day = { validFrom: "2027-09-05", validUntil: "2027-09-05" };
    const start = Date.UTC(2027, 8, 5, 4, 0);
    const end = Date.UTC(2027, 8, 6, 3, 0);

    expect(
      inTimeZone("America/Santiago", day, [
        [end - HOUR, end],
        [end + HOUR / 4, end + HOUR / 2],
      ]),
    ).to.deep.equal({ start, end, within: [true, false] });
  });
});

describe("validity period of a bookable: saving", function () {
  const bookable = (overrides = {}) =>
    new Bookable({
      id: "seasonal",
      tenantId: TENANT,
      type: "room",
      title: "Saisonraum",
      ...overrides,
    });

  const errorsOf = (overrides) => {
    try {
      bookable(overrides).validate();
    } catch (error) {
      expect(error).to.be.instanceOf(ValidationError);
      expect(error.statusCode).to.equal(400);
      return error.errors.map(({ field, code }) => ({ field, code }));
    }
    return [];
  };

  it("leaves both dates unset by default", function () {
    const stored = bookable();

    expect(stored.validFrom).to.equal(null);
    expect(stored.validUntil).to.equal(null);
    expect(stored.validate()).to.be.true;
    expect(stored.exportPublic()).to.include({
      validFrom: null,
      validUntil: null,
    });
  });

  it("accepts a period, a single day and a period open on one side", function () {
    expect(errorsOf(period)).to.deep.equal([]);
    expect(
      errorsOf({ validFrom: VALID_FROM, validUntil: VALID_FROM }),
    ).to.deep.equal([]);
    expect(errorsOf({ validFrom: VALID_FROM })).to.deep.equal([]);
    expect(errorsOf({ validUntil: VALID_UNTIL })).to.deep.equal([]);
    expect(errorsOf({ validFrom: "", validUntil: "" })).to.deep.equal([]);
    expect(bookable(period).exportPublic()).to.include(period);
  });

  it("refuses an end before the begin", function () {
    expect(
      errorsOf({ validFrom: VALID_UNTIL, validUntil: VALID_FROM }),
    ).to.deep.equal([{ field: "validUntil", code: "greater_equal_than" }]);
  });

  it("refuses what is not a date without a time", function () {
    for (const value of [
      "2027-06-21T00:00:00.000Z",
      "21.06.2027",
      "2027-6-21",
      "2027-02-30",
      "2027-13-01",
    ]) {
      expect(errorsOf({ validFrom: value }), value).to.deep.equal([
        { field: "validFrom", code: "invalid_custom" },
      ]);
    }
    expect(errorsOf({ validUntil: 1813960800000 })).to.deep.include({
      field: "validUntil",
      code: "invalid_custom",
    });
  });
});

describe("validity period of a bookable: checkout, occupancy and calendar", function () {
  this.timeout(20000);

  let h;

  beforeEach(async function () {
    h = await installHarness();
    installInMemoryRateLimitEvents();
    // "seasonal" can be booked in its week only; "room" has no period.
    h.bookables.seasonal = new Bookable({
      ...h.bookables.room,
      id: "seasonal",
      title: "Saisonraum",
      ...period,
    });
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const post = (path, body) => h.api().post(path).send(body);
  const group = (bookableId, attempts) => ({
    bookableItems: [{ bookableId, amount: 1 }],
    bookingAttempts: attempts,
    name: "Erika Muster",
    mail: CUSTOMER,
    paymentProvider: "giroCockpit",
  });
  const legacyGroup = (bookableId, attempts) => ({
    bookingAttempts: attempts.map((attempt) => ({
      ...attempt,
      bookableItems: [{ bookableId, amount: 1, bookable: { id: bookableId } }],
    })),
    contactData: { name: "Erika Muster", mail: CUSTOMER },
    paymentProvider: "giroCockpit",
  });

  for (const [name, outside] of [
    ["the day before", DAY_BEFORE],
    ["the day after", DAY_AFTER],
    ["across the end of the last day", ACROSS_THE_END],
  ]) {
    it(`the v2 checkout and its validation refuse ${name}`, async function () {
      const checkout = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("seasonal", outside),
      );
      expect(checkout.body.success).to.equal(false);
      expect(checkout.body.error).to.deep.include({
        reason: CHECKOUT_REASONS.OUTSIDE_VALIDITY_PERIOD,
        checkType: CHECK_TYPES.VALIDITY_PERIOD,
      });
      expect(checkout.body.error.params).to.include(period);

      const validate = await post(
        `/api/v2/${TENANT}/checkout/validate/seasonal`,
        { start: outside.timeBegin, end: outside.timeEnd, amount: 1 },
      );
      expect(validate.body.success).to.equal(false);
      expect(validate.body.error).to.deep.include({
        reason: CHECKOUT_REASONS.OUTSIDE_VALIDITY_PERIOD,
        checkType: CHECK_TYPES.VALIDITY_PERIOD,
      });
      expect(h.store.size).to.equal(0);
    });
  }

  it("the v1 checkout and its validation refuse a booking outside with 409", async function () {
    const checkout = await post(
      `/api/${TENANT}/checkout`,
      checkoutBody("seasonal", DAY_AFTER),
    );
    expect(checkout.status).to.equal(409);
    expect(checkout.text).to.contain("Saisonraum");

    const validate = await post(`/api/${TENANT}/checkout/validateItem`, {
      bookableId: "seasonal",
      amount: 1,
      ...DAY_AFTER,
    });
    expect(validate.status).to.equal(409);
    expect(h.store.size).to.equal(0);
  });

  it("books on the first and on the last day", async function () {
    for (const inside of [FIRST_DAY, LAST_DAY]) {
      const validate = await post(
        `/api/v2/${TENANT}/checkout/validate/seasonal`,
        { start: inside.timeBegin, end: inside.timeEnd, amount: 1 },
      );
      expect(validate.body.success).to.equal(true);

      const checkout = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("seasonal", inside),
      );
      expect(checkout.body.success).to.equal(true);
    }
    expect(h.store.size).to.equal(2);

    const legacy = await post(
      `/api/${TENANT}/checkout`,
      checkoutBody("seasonal", window(VALID_UNTIL, "10:00", "12:00")),
    );
    expect(legacy.status).to.equal(200);
    expect(h.store.size).to.equal(3);
  });

  it("the group validation answers each attempt as the checkout does", async function () {
    const attempts = [FIRST_DAY, DAY_BEFORE, LAST_DAY, DAY_AFTER];

    const res = await post(
      `/api/v2/${TENANT}/checkout/validate-group`,
      group("seasonal", attempts),
    );

    expect(res.body.success).to.equal(true);
    expect(res.body.data.allValid).to.equal(false);
    expect(
      res.body.data.attempts.map((attempt) => attempt.success),
    ).to.deep.equal([true, false, true, false]);
    for (const refused of [
      res.body.data.attempts[1],
      res.body.data.attempts[3],
    ]) {
      expect(refused.error).to.deep.include({
        reason: CHECKOUT_REASONS.OUTSIDE_VALIDITY_PERIOD,
        checkType: CHECK_TYPES.VALIDITY_PERIOD,
      });
    }

    // Each attempt alone gets the same answer from the single checkout.
    for (const [index, attempt] of attempts.entries()) {
      const single = await post(
        `/api/v2/${TENANT}/checkout?simulate=true`,
        checkoutBody("seasonal", attempt),
      );
      expect(single.body.success, `attempt ${index}`).to.equal(
        res.body.data.attempts[index].success,
      );
    }
    expect(h.store.size).to.equal(0);
  });

  it("the group checkouts refuse a series that begins outside and store nothing", async function () {
    // The series is booked attempt by attempt in the order of time, so
    // the refusal of the first attempt stops it before anything is stored.
    const v2 = await post(
      `/api/v2/${TENANT}/checkout/group`,
      group("seasonal", [FIRST_DAY, DAY_BEFORE]),
    );
    expect(v2.body.success).to.equal(false);
    expect(v2.body.error).to.deep.include({
      reason: CHECKOUT_REASONS.OUTSIDE_VALIDITY_PERIOD,
      checkType: CHECK_TYPES.VALIDITY_PERIOD,
    });

    const v1 = await post(
      `/api/${TENANT}/checkout/group`,
      legacyGroup("seasonal", [FIRST_DAY, DAY_BEFORE]),
    );
    expect(v1.status).to.equal(409);

    expect(h.store.size).to.equal(0);
    expect(h.groups.size).to.equal(0);
  });

  it("the group checkout books a series inside the period", async function () {
    const res = await post(
      `/api/v2/${TENANT}/checkout/group`,
      group("seasonal", [FIRST_DAY, LAST_DAY]),
    );

    expect(res.body.success).to.equal(true);
    expect(h.store.size).to.equal(2);
  });

  it("the occupancy of one bookable names the validity period outside it", async function () {
    const occupancy = (query) =>
      h.api().get(`/api/${TENANT}/bookables/seasonal/occupancy`).query(query);

    for (const outside of [DAY_BEFORE, DAY_AFTER, ACROSS_THE_END]) {
      const res = await occupancy(outside);
      expect(res.status).to.equal(200);
      expect(res.body.isAvailable).to.equal(false);
      expect(res.body.reason).to.equal(CHECK_TYPES.VALIDITY_PERIOD);
    }
    for (const inside of [FIRST_DAY, LAST_DAY]) {
      const res = await occupancy(inside);
      expect(res.body.isAvailable).to.equal(true);
      expect(res.body).to.not.have.property("reason");
    }
  });

  it("the occupancy without related entities keeps to the period too", async function () {
    const occupancy = (query) =>
      h
        .api()
        .get(`/api/${TENANT}/bookables/seasonal/occupancy`)
        .query({ ...query, ignoreRelatedEntities: "true" });

    for (const outside of [DAY_BEFORE, DAY_AFTER, ACROSS_THE_END]) {
      const res = await occupancy(outside);
      expect(res.status).to.equal(200);
      expect(res.body.isAvailable).to.equal(false);
      expect(res.body.reason).to.equal(CHECK_TYPES.VALIDITY_PERIOD);
    }
    for (const inside of [FIRST_DAY, LAST_DAY]) {
      expect((await occupancy(inside)).body.isAvailable).to.equal(true);
    }
  });

  it("the occupancy of many bookables answers each by its own period", async function () {
    const occupancies = async (times) => {
      const res = await post(`/api/${TENANT}/bookables/occupancy`, {
        bookableIds: ["seasonal", "room"],
        ...times,
      });
      expect(res.status).to.equal(200);
      return Object.fromEntries(res.body.map((o) => [o.bookableId, o]));
    };

    const outside = await occupancies(DAY_AFTER);
    expect(outside.seasonal.isAvailable).to.equal(false);
    expect(outside.seasonal.reason).to.equal(CHECK_TYPES.VALIDITY_PERIOD);
    expect(outside.seasonal.price).to.equal(null);
    expect(outside.room.isAvailable).to.equal(true);

    const inside = await occupancies(LAST_DAY);
    expect(inside.seasonal.isAvailable).to.equal(true);
    expect(inside.seasonal).to.not.have.property("reason");
    expect(inside.room.isAvailable).to.equal(true);
  });

  it("the v1 calendar offers nothing outside the period", async function () {
    const res = await h
      .api()
      .get(`/api/${TENANT}/bookables/seasonal/availability/v1`)
      .query({ ...CALENDAR_RANGE, amount: 1 });

    expect(res.status).to.equal(200);
    expect(res.body.availability).to.deep.equal([
      {
        timeBegin: at("2027-06-19"),
        timeEnd: at(VALID_FROM),
        available: false,
      },
      { timeBegin: at(VALID_FROM), timeEnd: at("2027-06-26"), available: true },
      {
        timeBegin: at("2027-06-26"),
        timeEnd: at("2027-06-28"),
        available: false,
      },
    ]);
  });

  it("the v1 calendar keeps a refused block closed, with a maximum booking advance too", async function () {
    for (const maxBookingAdvanceInMonths of [null, FAR_ADVANCE]) {
      h.tenant.maxBookingAdvanceInMonths = maxBookingAdvanceInMonths;
      for (const [blockPeriods, expected] of [
        [[overnight], []],
        [[overnight, afternoon], [window("2027-06-25", "14:00", "16:00")]],
      ]) {
        h.bookables.seasonal = new Bookable({
          ...h.bookables.seasonal,
          isBlockPeriodRelated: true,
          blockPeriods,
        });

        const res = await h
          .api()
          .get(`/api/${TENANT}/bookables/seasonal/availability/v1`)
          .query({ ...CALENDAR_RANGE, amount: 1 });

        expect(res.status).to.equal(200);
        expect(free(res.body.availability)).to.deep.equal(expected);
      }
    }
  });

  it("the v1 calendar offers nothing in a range without a block, with a maximum booking advance too", async function () {
    h.bookables.room = new Bookable({
      ...h.bookables.room,
      isBlockPeriodRelated: true,
      blockPeriods: [afternoon],
    });

    for (const maxBookingAdvanceInMonths of [null, FAR_ADVANCE]) {
      h.tenant.maxBookingAdvanceInMonths = maxBookingAdvanceInMonths;

      const res = await h
        .api()
        .get(`/api/${TENANT}/bookables/room/availability/v1`)
        .query({ ...RANGE_WITHOUT_BLOCK, amount: 1 });

      expect(res.status).to.equal(200);
      expect(free(res.body.availability)).to.deep.equal([]);
    }
  });

  it("a bookable without a validity period behaves as before", async function () {
    for (const times of [DAY_BEFORE, DAY_AFTER, ACROSS_THE_END]) {
      const validate = await post(`/api/v2/${TENANT}/checkout/validate/room`, {
        start: times.timeBegin,
        end: times.timeEnd,
        amount: 1,
      });
      expect(validate.body.success).to.equal(true);

      const occupancy = await h
        .api()
        .get(`/api/${TENANT}/bookables/room/occupancy`)
        .query(times);
      expect(occupancy.body.isAvailable).to.equal(true);
    }

    const checkout = await post(
      `/api/v2/${TENANT}/checkout`,
      checkoutBody("room", DAY_AFTER),
    );
    expect(checkout.body.success).to.equal(true);
    expect(h.store.size).to.equal(1);

    const calendar = await h
      .api()
      .get(`/api/${TENANT}/bookables/room/availability/v1`)
      .query({ ...CALENDAR_RANGE, amount: 1 });
    expect(
      calendar.body.availability.filter((segment) => !segment.available),
    ).to.deep.equal([]);
  });

  it("the administration's manual booking runs no checks and books outside", async function () {
    const booking = await h.manualBooking("seasonal", {}, DAY_AFTER);

    expect(h.stored(booking.id).timeBegin).to.equal(DAY_AFTER.timeBegin);
  });

  it("saving refuses an end before the begin with 400", async function () {
    sinon.stub(BookableModel, "findOne").returns({ lean: async () => null });
    const update = sinon.stub(BookableModel, "updateOne").resolves({});

    const res = await h
      .api()
      .put(`/api/${TENANT}/bookables`)
      .set(h.as(ADMIN))
      .send({
        ...h.bookables.seasonal,
        validFrom: VALID_UNTIL,
        validUntil: VALID_FROM,
      });

    expect(res.status).to.equal(400);
    expect(res.body.details).to.deep.equal([
      {
        field: "validUntil",
        code: "greater_equal_than",
        params: { otherField: "validFrom" },
      },
    ]);
    expect(update.called).to.equal(false);
  });
});

describe("validity period of a bookable: the v2 calendar", function () {
  afterEach(function () {
    sinon.restore();
  });

  const calendar = async (bookable, tenant = {}, range = CALENDAR_RANGE) => {
    sinon.stub(CheckoutPermissions, "_allowCheckout").resolves(true);
    sinon.stub(AvailabilityContext, "create").resolves({
      tenantId: TENANT,
      tenant,
      bookable,
      parentBookables: [],
      relatedBookables: [],
      event: null,
      eventBookings: [],
      metrics: { dbQueryCount: 0, segmentChecks: 0 },
      recordSegmentCheck() {
        this.metrics.segmentChecks += 1;
      },
      getConcurrentBookings: () => [],
      getRelatedBookings: () => [],
      getRelatedBookablesFor: () => [],
    });

    const result = await CalendarServiceV2.checkAvailability(
      TENANT,
      bookable.id,
      range.startDate,
      range.endDate,
      1,
      { id: "user-1" },
      DOMAIN,
    );
    return result.availability;
  };

  const room = (overrides = {}) => ({
    id: "seasonal",
    title: "Saisonraum",
    tenantId: TENANT,
    type: "room",
    amount: 1,
    isBookable: true,
    isScheduleRelated: true,
    openingHours: [],
    timePeriods: [],
    ...overrides,
  });

  it("offers the days of the period and nothing outside", async function () {
    expect(await calendar(room(period))).to.deep.equal([
      {
        timeBegin: at("2027-06-19"),
        timeEnd: at(VALID_FROM),
        available: false,
      },
      { timeBegin: at(VALID_FROM), timeEnd: at("2027-06-26"), available: true },
      {
        timeBegin: at("2027-06-26"),
        timeEnd: at("2027-06-28"),
        available: false,
      },
    ]);
  });

  it("keeps the opening hours weekly inside the period", async function () {
    const availability = await calendar(
      room({
        ...period,
        isOpeningHoursRelated: true,
        openingHours: [
          {
            weekdays: [1, 2, 3, 4, 5, 6],
            startTime: "09:00",
            endTime: "16:00",
          },
        ],
      }),
    );

    const free = availability.filter((segment) => segment.available);
    // Monday to Friday of the period; the Saturdays before and after it
    // are open by the week and stay closed by the period.
    expect(free).to.deep.equal(
      [
        "2027-06-21",
        "2027-06-22",
        "2027-06-23",
        "2027-06-24",
        "2027-06-25",
      ].map((day) => ({
        timeBegin: at(day, "09:00"),
        timeEnd: at(day, "16:00"),
        available: true,
      })),
    );
  });

  describe("with block periods that overlap", function () {
    const blockRoom = (blockPeriods) =>
      room({
        ...period,
        isScheduleRelated: false,
        isBlockPeriodRelated: true,
        blockPeriods,
      });

    it("a block refused as a whole does not close a shorter one that fits", async function () {
      for (const blockPeriods of [
        [overnight, afternoon],
        [afternoon, overnight],
      ]) {
        expect(free(await calendar(blockRoom(blockPeriods)))).to.deep.equal([
          window("2027-06-25", "14:00", "16:00"),
        ]);
        sinon.restore();
      }
    });

    it("offers nothing where no block fits", async function () {
      expect(free(await calendar(blockRoom([overnight])))).to.deep.equal([]);
    });

    it("a maximum booking advance does not open a refused block again", async function () {
      const tenant = { maxBookingAdvanceInMonths: FAR_ADVANCE };

      expect(
        free(await calendar(blockRoom([overnight]), tenant)),
      ).to.deep.equal([]);
      sinon.restore();
      expect(
        free(await calendar(blockRoom([overnight, afternoon]), tenant)),
      ).to.deep.equal([window("2027-06-25", "14:00", "16:00")]);
    });
  });

  it("offers nothing in a range without a block, with a maximum booking advance too", async function () {
    const blockRoom = room({
      isScheduleRelated: false,
      isBlockPeriodRelated: true,
      blockPeriods: [afternoon],
    });

    for (const maxBookingAdvanceInMonths of [null, FAR_ADVANCE]) {
      expect(
        free(
          await calendar(
            blockRoom,
            { maxBookingAdvanceInMonths },
            RANGE_WITHOUT_BLOCK,
          ),
        ),
      ).to.deep.equal([]);
      sinon.restore();
    }
  });

  it("offers the whole range without a validity period", async function () {
    expect(await calendar(room())).to.deep.equal([
      {
        timeBegin: at("2027-06-19"),
        timeEnd: at("2027-06-28"),
        available: true,
      },
    ]);
  });
});

describe("validity period of a bookable: weekly block periods inside it", function () {
  // Friday afternoon, every week.
  const fridayAfternoon = {
    id: "friday-afternoon",
    label: "Freitagnachmittag",
    startWeekday: 5,
    startTime: "13:00",
    endWeekday: 5,
    endTime: "16:00",
  };

  const blockBookable = (overrides = {}) => ({
    id: "station",
    tenantId: TENANT,
    title: "Station",
    type: "room",
    isBookable: true,
    isBlockPeriodRelated: true,
    blockPeriods: [fridayAfternoon],
    amount: 1,
    permittedUsers: [],
    permittedRoles: [],
    ...overrides,
  });

  const provider = (bookable) =>
    new InMemoryAvailabilityDataProvider({
      tenantId: TENANT,
      bookable,
      parentBookables: [],
      relatedBookables: [],
      relatedBookablesByParentId: {},
      bookingsByBookableId: new Map(),
      tenant: { maxBookingAdvanceInMonths: null },
      event: null,
      eventBookings: [],
    });

  // Three Fridays: the week before the period, its own and the week after.
  const fridays = (bookable) =>
    generateBlockPeriodInstances(
      new Date(at("2027-06-14")),
      new Date(at("2027-07-05")),
      bookable.blockPeriods,
    );

  const answers = async (bookable) => {
    const results = [];
    for (const instance of fridays(bookable)) {
      results.push(
        await checkWindowAvailability(provider(bookable), {
          timeBegin: instance.timeBegin,
          timeEnd: instance.timeEnd,
          amount: 1,
          user: "user-1",
        }),
      );
    }
    return results;
  };

  beforeEach(function () {
    sinon
      .stub(MembershipManager, "getMembershipsByTenantAndRoles")
      .resolves([]);
  });

  afterEach(function () {
    sinon.restore();
  });

  it("the block period applies on its weekday within the period only", async function () {
    const bookable = blockBookable(period);

    expect(
      fridays(bookable).map((instance) => instance.timeBegin),
    ).to.deep.equal([
      at("2027-06-18", "13:00"),
      at("2027-06-25", "13:00"),
      at("2027-07-02", "13:00"),
    ]);
    expect(await answers(bookable)).to.deep.equal([
      { available: false, reason: "validity-period" },
      { available: true },
      { available: false, reason: "validity-period" },
    ]);
  });

  it("checkout and calendar read the block periods alike", function () {
    const bookable = blockBookable(period);

    const checkout = fridays(bookable).map((instance) => {
      try {
        return runValidityPeriodCheck({
          originBookable: bookable,
          timeBegin: instance.timeBegin,
          timeEnd: instance.timeEnd,
        }).available;
      } catch (refusal) {
        expect(refusal.checkType).to.equal(CHECK_TYPES.VALIDITY_PERIOD);
        return refusal.available;
      }
    });
    const calendar = generateTimePeriodsFromBlockPeriods(
      new Date(at("2027-06-14")),
      new Date(at("2027-07-05")),
      bookable,
    ).map((slot) => slot.available);

    expect(checkout).to.deep.equal([false, true, false]);
    expect(calendar).to.deep.equal(checkout);
  });

  it("a block that reaches beyond the last day is not offered", async function () {
    // Friday 13:00 to Saturday 12:00; the period ends with the Friday.
    const bookable = blockBookable({
      ...period,
      blockPeriods: [{ ...fridayAfternoon, endWeekday: 6, endTime: "12:00" }],
    });

    expect(await answers(bookable)).to.deep.equal([
      { available: false, reason: "validity-period" },
      { available: false, reason: "validity-period" },
      { available: false, reason: "validity-period" },
    ]);
    expect(
      generateTimePeriodsFromBlockPeriods(
        new Date(at("2027-06-14")),
        new Date(at("2027-07-05")),
        bookable,
      ).map((slot) => slot.available),
    ).to.deep.equal([false, false, false]);
  });

  it("without a validity period the block period applies every week", async function () {
    const bookable = blockBookable();

    expect(await answers(bookable)).to.deep.equal([
      { available: true },
      { available: true },
      { available: true },
    ]);
    expect(
      generateTimePeriodsFromBlockPeriods(
        new Date(at("2027-06-14")),
        new Date(at("2027-07-05")),
        bookable,
      ).map((slot) => slot.available),
    ).to.deep.equal([true, true, true]);
  });
});

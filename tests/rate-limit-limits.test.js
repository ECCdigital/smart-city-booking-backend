const assert = require("assert");

const limits = require("../src/commons/services/rate-limit/limits");

const ENV_KEYS = [
  "RATE_LIMIT_SIGNUP_PER_IP",
  "RATE_LIMIT_SIGNUP_PER_IP_WINDOW_SECONDS",
  "RATE_LIMIT_VERIFICATION_MAIL_PER_ACCOUNT_SHORT",
  "RATE_LIMIT_VERIFICATION_MAIL_PER_ACCOUNT_SHORT_WINDOW_SECONDS",
  "RATE_LIMIT_VERIFICATION_MAIL_PER_ACCOUNT_LONG",
  "RATE_LIMIT_VERIFICATION_MAIL_PER_ACCOUNT_LONG_WINDOW_SECONDS",
  "RATE_LIMIT_VERIFICATION_MAIL_PER_IP",
  "RATE_LIMIT_VERIFICATION_MAIL_PER_IP_WINDOW_SECONDS",
  "RATE_LIMIT_FORGOT_PASSWORD_PER_ACCOUNT_SHORT",
  "RATE_LIMIT_FORGOT_PASSWORD_PER_ACCOUNT_SHORT_WINDOW_SECONDS",
  "RATE_LIMIT_FORGOT_PASSWORD_PER_ACCOUNT_LONG",
  "RATE_LIMIT_FORGOT_PASSWORD_PER_ACCOUNT_LONG_WINDOW_SECONDS",
  "RATE_LIMIT_FORGOT_PASSWORD_PER_IP",
  "RATE_LIMIT_FORGOT_PASSWORD_PER_IP_WINDOW_SECONDS",
  "RATE_LIMIT_SIGNIN_PER_ACCOUNT_SHORT",
  "RATE_LIMIT_SIGNIN_PER_ACCOUNT_SHORT_WINDOW_SECONDS",
  "RATE_LIMIT_SIGNIN_PER_ACCOUNT_LONG",
  "RATE_LIMIT_SIGNIN_PER_ACCOUNT_LONG_WINDOW_SECONDS",
  "RATE_LIMIT_SIGNIN_PER_IP",
  "RATE_LIMIT_SIGNIN_PER_IP_WINDOW_SECONDS",
  "RATE_LIMIT_CARD_SIGNIN_PER_CARD_SHORT",
  "RATE_LIMIT_CARD_SIGNIN_PER_CARD_SHORT_WINDOW_SECONDS",
  "RATE_LIMIT_CARD_SIGNIN_PER_CARD_LONG",
  "RATE_LIMIT_CARD_SIGNIN_PER_CARD_LONG_WINDOW_SECONDS",
  "RATE_LIMIT_CARD_SIGNIN_PER_IP",
  "RATE_LIMIT_CARD_SIGNIN_PER_IP_WINDOW_SECONDS",
  "RATE_LIMIT_TENANT_SELF_CREATION_PER_USER",
  "RATE_LIMIT_TENANT_SELF_CREATION_PER_USER_WINDOW_SECONDS",
  "RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_SHORT",
  "RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_SHORT_WINDOW_SECONDS",
  "RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_LONG",
  "RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_LONG_WINDOW_SECONDS",
  "RATE_LIMIT_CANCELLATION_LINK_PER_IP",
  "RATE_LIMIT_CANCELLATION_LINK_PER_IP_WINDOW_SECONDS",
  "RATE_LIMIT_GEO_PER_USER",
  "RATE_LIMIT_GEO_PER_USER_WINDOW_SECONDS",
  "RATE_LIMIT_GEO_OUTBOUND",
  "RATE_LIMIT_GEO_OUTBOUND_WINDOW_SECONDS",
  "RATE_LIMIT_GEO_TILES_OUTBOUND",
  "RATE_LIMIT_GEO_TILES_OUTBOUND_WINDOW_SECONDS",
  "RATE_LIMIT_PERIOD_OCCUPANCY_PER_IP",
  "RATE_LIMIT_PERIOD_OCCUPANCY_PER_IP_WINDOW_SECONDS",
];

describe("rate-limit limits", function () {
  let saved;

  beforeEach(function () {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterEach(function () {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("carries the spec defaults", function () {
    assert.deepStrictEqual(limits.signupPerIp("203.0.113.7"), {
      key: "signup:ip:203.0.113.7",
      name: "signup_per_ip",
      limit: 10,
      windowMs: 3_600_000,
    });
    assert.deepStrictEqual(
      limits.verificationMailPerAccount("Max@Example.test"),
      [
        {
          key: "verification-mail:account:short:max@example.test",
          name: "verification_mail_per_account_short",
          limit: 1,
          windowMs: 60_000,
        },
        {
          key: "verification-mail:account:long:max@example.test",
          name: "verification_mail_per_account_long",
          limit: 5,
          windowMs: 3_600_000,
        },
      ],
    );
    assert.deepStrictEqual(limits.verificationMailPerIp("203.0.113.7"), {
      key: "verification-mail:ip:203.0.113.7",
      name: "verification_mail_per_ip",
      limit: 30,
      windowMs: 3_600_000,
    });
    assert.deepStrictEqual(
      limits.tenantSelfCreationPerUser("max@example.test"),
      {
        key: "tenant-self-creation:user:max@example.test",
        name: "tenant_self_creation_per_user",
        limit: 3,
        windowMs: 86_400_000,
      },
    );
  });

  it("carries the geo defaults: 60 per person and 300 towards the provider per minute", function () {
    assert.deepStrictEqual(limits.geoPerUser("Max@Example.test"), {
      key: "geo:user:max@example.test",
      name: "geo_per_user",
      limit: 60,
      windowMs: 60_000,
    });
    assert.deepStrictEqual(limits.geoOutbound(), {
      key: "geo:outbound",
      name: "geo_outbound",
      limit: 300,
      windowMs: 60_000,
    });
  });

  it("carries the forgot-password defaults, those of the verification mail on keys of their own", function () {
    assert.deepStrictEqual(
      limits.forgotPasswordPerAccount("Max@Example.test"),
      [
        {
          key: "forgot-password:account:short:max@example.test",
          name: "forgot_password_per_account_short",
          limit: 1,
          windowMs: 60_000,
        },
        {
          key: "forgot-password:account:long:max@example.test",
          name: "forgot_password_per_account_long",
          limit: 5,
          windowMs: 3_600_000,
        },
      ],
    );
    assert.deepStrictEqual(limits.forgotPasswordPerIp("203.0.113.7"), {
      key: "forgot-password:ip:203.0.113.7",
      name: "forgot_password_per_ip",
      limit: 30,
      windowMs: 3_600_000,
    });
  });

  it("reads the forgot-password limits from the environment", function () {
    process.env.RATE_LIMIT_FORGOT_PASSWORD_PER_ACCOUNT_LONG = "7";
    process.env.RATE_LIMIT_FORGOT_PASSWORD_PER_IP_WINDOW_SECONDS = "120";

    assert.strictEqual(limits.forgotPasswordPerAccount("a@b.c")[1].limit, 7);
    assert.strictEqual(limits.forgotPasswordPerIp("1.1.1.1").windowMs, 120_000);
  });

  it("carries the defaults of the new cancellation link, per booking and per IP", function () {
    assert.deepStrictEqual(
      limits.cancellationLinkPerBooking({
        tenantId: "tenant-1",
        bookingId: "JQDK-AUYG",
      }),
      [
        {
          key: "cancellation-link:booking:short:tenant-1:JQDK-AUYG",
          name: "cancellation_link_per_booking_short",
          limit: 1,
          windowMs: 60_000,
        },
        {
          key: "cancellation-link:booking:long:tenant-1:JQDK-AUYG",
          name: "cancellation_link_per_booking_long",
          limit: 5,
          windowMs: 3_600_000,
        },
      ],
    );
    assert.deepStrictEqual(limits.cancellationLinkPerIp("203.0.113.7"), {
      key: "cancellation-link:ip:203.0.113.7",
      name: "cancellation_link_per_ip",
      limit: 30,
      windowMs: 3_600_000,
    });
  });

  /** Name, count and window of the limits of both sign-ins. */
  const signinLimits = () =>
    [
      ...limits.signinPerAccount("max@example.test"),
      limits.signinPerIp("203.0.113.7"),
      ...limits.cardSigninPerCard("city-card", "4711"),
      limits.cardSigninPerIp("203.0.113.7"),
    ].map(({ name, limit, windowMs }) => [name, limit, windowMs]);

  const SIGNIN_DEFAULTS = [
    ["signin_per_account_long", 50, 86_400_000],
    ["signin_per_account_short", 10, 900_000],
    ["signin_per_ip", 100, 900_000],
    ["card_signin_per_card_long", 50, 86_400_000],
    ["card_signin_per_card_short", 10, 900_000],
    ["card_signin_per_ip", 100, 900_000],
  ];

  it("carries the sign-in defaults, the card's on variables of their own", function () {
    assert.deepStrictEqual(signinLimits(), SIGNIN_DEFAULTS);
  });

  it("reads each sign-in limit and its window from the environment, and the default for an invalid value", function () {
    const variables = SIGNIN_DEFAULTS.map(
      ([name]) => `RATE_LIMIT_${name.toUpperCase()}`,
    );
    variables.forEach((variable, i) => {
      process.env[variable] = String(i + 1);
      process.env[`${variable}_WINDOW_SECONDS`] = String(60 * (i + 1));
    });
    assert.deepStrictEqual(
      signinLimits(),
      SIGNIN_DEFAULTS.map(([name], i) => [name, i + 1, 60_000 * (i + 1)]),
    );

    for (const invalid of ["0", "-5", "2.5", "viele", ""]) {
      for (const variable of variables) {
        process.env[variable] = invalid;
        process.env[`${variable}_WINDOW_SECONDS`] = invalid;
      }
      assert.deepStrictEqual(signinLimits(), SIGNIN_DEFAULTS, invalid);
    }
  });

  it("gives every sign-in limit its own key, and every card", function () {
    const keys = [
      ...limits.signinPerAccount("1"),
      limits.signinPerIp("1"),
      ...limits.cardSigninPerCard("a", "b:c"),
      ...limits.cardSigninPerCard("a:b", "c"),
      ...limits.cardSigninPerCard('a","b', "c"),
      ...limits.cardSigninPerCard("a", 'b","c'),
      limits.cardSigninPerIp("1"),
    ].map(({ key }) => key);
    assert.strictEqual(new Set(keys).size, keys.length);
  });

  it("takes the spellings of one address or card number as one", function () {
    const keyOf = ([first]) => first.key;
    assert.strictEqual(
      keyOf(limits.signinPerAccount(" Max@Example.TEST ")),
      keyOf(limits.signinPerAccount("max@example.test")),
    );
    assert.strictEqual(
      keyOf(limits.cardSigninPerCard("a", " AB-12 ")),
      keyOf(limits.cardSigninPerCard("a", "ab-12")),
    );
  });

  it("reads the geo limits from the environment", function () {
    process.env.RATE_LIMIT_GEO_PER_USER = "10";
    process.env.RATE_LIMIT_GEO_OUTBOUND_WINDOW_SECONDS = "30";

    assert.strictEqual(limits.geoPerUser("a@b.c").limit, 10);
    assert.strictEqual(limits.geoOutbound().windowMs, 30_000);
  });

  it("carries the tile default, 600 towards the tile server per minute, on its own key", function () {
    assert.deepStrictEqual(limits.geoTilesOutbound(), {
      key: "geo:tiles:outbound",
      name: "geo_tiles_outbound",
      limit: 600,
      windowMs: 60_000,
    });

    process.env.RATE_LIMIT_GEO_TILES_OUTBOUND = "20";
    process.env.RATE_LIMIT_GEO_TILES_OUTBOUND_WINDOW_SECONDS = "10";

    assert.deepStrictEqual(limits.geoTilesOutbound(), {
      key: "geo:tiles:outbound",
      name: "geo_tiles_outbound",
      limit: 20,
      windowMs: 10_000,
    });
  });

  it("carries the occupancy default, 2000 bookables per IP in 5 minutes, and reads the environment", function () {
    assert.deepStrictEqual(limits.periodOccupancyPerIp("203.0.113.7"), {
      key: "period-occupancy:ip:203.0.113.7",
      name: "period_occupancy_per_ip",
      limit: 2000,
      windowMs: 300_000,
    });

    process.env.RATE_LIMIT_PERIOD_OCCUPANCY_PER_IP = "150";
    process.env.RATE_LIMIT_PERIOD_OCCUPANCY_PER_IP_WINDOW_SECONDS = "60";

    assert.deepStrictEqual(limits.periodOccupancyPerIp("203.0.113.7"), {
      key: "period-occupancy:ip:203.0.113.7",
      name: "period_occupancy_per_ip",
      limit: 150,
      windowMs: 60_000,
    });
  });

  it("reads a differing configuration from the environment", function () {
    process.env.RATE_LIMIT_SIGNUP_PER_IP = "2";
    process.env.RATE_LIMIT_SIGNUP_PER_IP_WINDOW_SECONDS = "120";
    process.env.RATE_LIMIT_VERIFICATION_MAIL_PER_ACCOUNT_LONG = "7";

    assert.deepStrictEqual(limits.signupPerIp("1.1.1.1"), {
      key: "signup:ip:1.1.1.1",
      name: "signup_per_ip",
      limit: 2,
      windowMs: 120_000,
    });
    assert.strictEqual(limits.verificationMailPerAccount("a@b.c")[1].limit, 7);
  });

  it("falls back to the default on a value that is not a positive integer", function () {
    process.env.RATE_LIMIT_SIGNUP_PER_IP = "lots";
    process.env.RATE_LIMIT_SIGNUP_PER_IP_WINDOW_SECONDS = "0";

    assert.deepStrictEqual(limits.signupPerIp("1.1.1.1"), {
      key: "signup:ip:1.1.1.1",
      name: "signup_per_ip",
      limit: 10,
      windowMs: 3_600_000,
    });
  });

  it("gives the short and the long per-account window their own key", function () {
    // One key per limit: `consumeAll` inserts one row per limit, so a shared
    // key would count every mail twice.
    const [short, long] = limits.verificationMailPerAccount("a@b.c");
    assert.notStrictEqual(short.key, long.key);
  });
});

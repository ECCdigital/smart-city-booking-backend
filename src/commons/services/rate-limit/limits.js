/**
 * The rate limits of the public entry points (spec §6.3), of the geo
 * services (map ECCdigital/tickets#372), of the storefront's search
 * (ECCdigital/tickets#1254) and of the new cancellation link, with their
 * defaults and the environment variables that override them. Each limit is
 * read at call time, so a changed environment counts at once. Every limit
 * has its own key even when two of them guard the same subject: the limiter
 * inserts one row per limit, so a shared key would count an attempt twice.
 *
 * `<NAME>` sets the number of attempts, `<NAME>_WINDOW_SECONDS` the sliding
 * window; a value that is not a positive integer falls back to the default.
 */

/**
 * The environment variable `name` as a positive integer, `fallback` when it
 * is not one.
 *
 * @param {string} name The environment variable
 * @param {number} fallback The default
 * @returns {number}
 */
function positiveInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * A limit read from `envName`, named for the log by it: `RATE_LIMIT_SIGNUP_PER_IP`
 * is `signup_per_ip` (`rate_limit.check`, ECCdigital/tickets#1425). The name
 * never holds the subject, which the key does (an IP, an address).
 */
function limitFrom(envName, defaultLimit, defaultWindowSeconds) {
  return {
    name: envName.replace(/^RATE_LIMIT_/, "").toLowerCase(),
    limit: positiveInt(envName, defaultLimit),
    windowMs:
      positiveInt(`${envName}_WINDOW_SECONDS`, defaultWindowSeconds) * 1000,
  };
}

/** An address or user id as one key: trimmed, lower case. */
const normalizeSubject = (id) => String(id).trim().toLowerCase();

/** Public signup attempts per IP: 10 per hour. */
function signupPerIp(ip) {
  return {
    key: `signup:ip:${ip}`,
    ...limitFrom("RATE_LIMIT_SIGNUP_PER_IP", 10, 3600),
  };
}

/** Verification mails per account: 1 per minute and 5 per hour, both at once. */
function verificationMailPerAccount(mail) {
  return [
    {
      key: `verification-mail:account:short:${normalizeSubject(mail)}`,
      ...limitFrom("RATE_LIMIT_VERIFICATION_MAIL_PER_ACCOUNT_SHORT", 1, 60),
    },
    {
      key: `verification-mail:account:long:${normalizeSubject(mail)}`,
      ...limitFrom("RATE_LIMIT_VERIFICATION_MAIL_PER_ACCOUNT_LONG", 5, 3600),
    },
  ];
}

/** Verification mails per IP: 30 per hour, on top of the account limits. */
function verificationMailPerIp(ip) {
  return {
    key: `verification-mail:ip:${ip}`,
    ...limitFrom("RATE_LIMIT_VERIFICATION_MAIL_PER_IP", 30, 3600),
  };
}

/**
 * Forgot-password mails per account: 1 per minute and 5 per hour, both at
 * once.
 */
function forgotPasswordPerAccount(mail) {
  return [
    {
      key: `forgot-password:account:short:${normalizeSubject(mail)}`,
      ...limitFrom("RATE_LIMIT_FORGOT_PASSWORD_PER_ACCOUNT_SHORT", 1, 60),
    },
    {
      key: `forgot-password:account:long:${normalizeSubject(mail)}`,
      ...limitFrom("RATE_LIMIT_FORGOT_PASSWORD_PER_ACCOUNT_LONG", 5, 3600),
    },
  ];
}

/** Forgot-password requests per IP: 30 per hour, on top of the account limits. */
function forgotPasswordPerIp(ip) {
  return {
    key: `forgot-password:ip:${ip}`,
    ...limitFrom("RATE_LIMIT_FORGOT_PASSWORD_PER_IP", 30, 3600),
  };
}

/**
 * Mails with a new cancellation link per booking: 1 per minute and 5 per
 * hour, both at once (ECCdigital/tickets#1711).
 */
function cancellationLinkPerBooking({ tenantId, bookingId }) {
  const booking = `${tenantId}:${bookingId}`;
  return [
    {
      key: `cancellation-link:booking:short:${booking}`,
      ...limitFrom("RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_SHORT", 1, 60),
    },
    {
      key: `cancellation-link:booking:long:${booking}`,
      ...limitFrom("RATE_LIMIT_CANCELLATION_LINK_PER_BOOKING_LONG", 5, 3600),
    },
  ];
}

/**
 * Requests for a new cancellation link per IP: 30 per hour, on top of the
 * limits per booking.
 */
function cancellationLinkPerIp(ip) {
  return {
    key: `cancellation-link:ip:${ip}`,
    ...limitFrom("RATE_LIMIT_CANCELLATION_LINK_PER_IP", 30, 3600),
  };
}

/**
 * The address entered at the sign-in as one key. Each character is folded by
 * itself over its upper case: the lookup of the account folds case as Unicode
 * does and finds `user@…` for `uſer@…` (U+017F) too, which lower case alone
 * would count apart. A character whose upper case is several stays: `ß` is
 * not `ss` to the lookup, so both addresses can have an account.
 */
const signinSubject = (id) =>
  normalizeSubject(
    Array.from(String(id), (character) => {
      const upper = character.toUpperCase();
      return Array.from(upper).length === 1 ? upper : character;
    }).join(""),
  );

/**
 * Wrong passwords per address entered, with an account or without: 10 in 15
 * minutes and 50 in 24 hours, both at once. The long window comes first: a
 * refusal names the wait of the first limit passed, and once both are spent
 * the short wait would end in a second refusal.
 */
function signinPerAccount(id) {
  return [
    {
      key: `signin:account:long:${signinSubject(id)}`,
      ...limitFrom("RATE_LIMIT_SIGNIN_PER_ACCOUNT_LONG", 50, 86400),
    },
    {
      key: `signin:account:short:${signinSubject(id)}`,
      ...limitFrom("RATE_LIMIT_SIGNIN_PER_ACCOUNT_SHORT", 10, 900),
    },
  ];
}

/** Wrong passwords per IP: 100 in 15 minutes, on top of the account limits. */
function signinPerIp(ip) {
  return {
    key: `signin:ip:${ip}`,
    ...limitFrom("RATE_LIMIT_SIGNIN_PER_IP", 100, 900),
  };
}

/**
 * Wrong secrets per card, at the sign-in and the registration: 10 in 15
 * minutes and 50 in 24 hours, both at once, the long window first as above.
 * App and number are one JSON list in the key, so no two pairs read alike;
 * the number is normalized, as the card app may take it in any spelling.
 */
function cardSigninPerCard(appId, publicId) {
  const card = JSON.stringify([appId, normalizeSubject(publicId)]);
  return [
    {
      key: `card-signin:card:long:${card}`,
      ...limitFrom("RATE_LIMIT_CARD_SIGNIN_PER_CARD_LONG", 50, 86400),
    },
    {
      key: `card-signin:card:short:${card}`,
      ...limitFrom("RATE_LIMIT_CARD_SIGNIN_PER_CARD_SHORT", 10, 900),
    },
  ];
}

/** Wrong secrets per IP: 100 in 15 minutes, on top of the card limits. */
function cardSigninPerIp(ip) {
  return {
    key: `card-signin:ip:${ip}`,
    ...limitFrom("RATE_LIMIT_CARD_SIGNIN_PER_IP", 100, 900),
  };
}

/** Successful tenant self-creations per user: 3 per rolling 24 hours. */
function tenantSelfCreationPerUser(userId) {
  return {
    key: `tenant-self-creation:user:${normalizeSubject(userId)}`,
    ...limitFrom("RATE_LIMIT_TENANT_SELF_CREATION_PER_USER", 3, 86400),
  };
}

/**
 * Search and reverse search per person: 60 per minute, cache hits counted
 * (map ECCdigital/tickets#372).
 */
function geoPerUser(userId) {
  return {
    key: `geo:user:${normalizeSubject(userId)}`,
    ...limitFrom("RATE_LIMIT_GEO_PER_USER", 60, 60),
  };
}

/**
 * Calls of the instance to the search provider: 300 per minute, only the
 * misses of the cache count.
 */
function geoOutbound() {
  return {
    key: "geo:outbound",
    ...limitFrom("RATE_LIMIT_GEO_OUTBOUND", 300, 60),
  };
}

/**
 * Calls of the instance to the tile server: 600 per minute, only the misses
 * of the tile cache count. No limit per person: one map view loads dozens
 * of tiles.
 */
function geoTilesOutbound() {
  return {
    key: "geo:tiles:outbound",
    ...limitFrom("RATE_LIMIT_GEO_TILES_OUTBOUND", 600, 60),
  };
}

/**
 * Uploads and deletions of customer uploads,
 * so nobody makes load by uploading and deleting in a loop: per booking 30,
 * per person 60 and per IP 60 an hour, all at once. A checkout with
 * customer uploads has no booking yet, a guest no
 * person: those limits are left out.
 */
function customerUploadLimits({ bookingId = null, userId = null, ip }) {
  return [
    bookingId && {
      key: `customer-upload:booking:${bookingId}`,
      ...limitFrom("RATE_LIMIT_CUSTOMER_UPLOAD_PER_BOOKING", 30, 3600),
    },
    userId && {
      key: `customer-upload:user:${normalizeSubject(userId)}`,
      ...limitFrom("RATE_LIMIT_CUSTOMER_UPLOAD_PER_USER", 60, 3600),
    },
    {
      key: `customer-upload:ip:${ip}`,
      ...limitFrom("RATE_LIMIT_CUSTOMER_UPLOAD_PER_IP", 60, 3600),
    },
  ].filter(Boolean);
}

/**
 * Bookables per IP asked by `POST /bookables/occupancy`: 2000 in 5 minutes.
 * Each bookable of a request is one attempt, as it runs one checkout
 * (ECCdigital/tickets#1254).
 */
function periodOccupancyPerIp(ip) {
  return {
    key: `period-occupancy:ip:${ip}`,
    ...limitFrom("RATE_LIMIT_PERIOD_OCCUPANCY_PER_IP", 2000, 300),
  };
}

module.exports = {
  customerUploadLimits,
  signupPerIp,
  verificationMailPerAccount,
  verificationMailPerIp,
  forgotPasswordPerAccount,
  forgotPasswordPerIp,
  cancellationLinkPerBooking,
  cancellationLinkPerIp,
  signinPerAccount,
  signinPerIp,
  cardSigninPerCard,
  cardSigninPerIp,
  tenantSelfCreationPerUser,
  geoPerUser,
  geoOutbound,
  geoTilesOutbound,
  periodOccupancyPerIp,
  positiveInt,
};

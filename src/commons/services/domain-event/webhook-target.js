/**
 * Where a webhook may point (glossary "Webhook"): the address is typed in
 * by a tenant, and the backend calls it from inside the operator's
 * network. So it is `https` only, without credentials in the URL, and it
 * never resolves to a loopback, private, link-local or otherwise
 * non-public address - checked when the application is saved (the URL and
 * a literal address) and again when the connection is made (every address
 * the name resolves to, so a name that changes its answer gains nothing).
 *
 * `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` lifts both rules for an instance
 * whose receivers live in its own network (development, a compose
 * network): `http` and non-public addresses are then allowed.
 */

const dns = require("dns");
const net = require("net");

/** The addresses no webhook is delivered to. */
const NON_PUBLIC = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  NON_PUBLIC.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
]) {
  NON_PUBLIC.addSubnet(network, prefix, "ipv6");
}

function allowsPrivateTargets() {
  return process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS === "true";
}

/**
 * @param {string} address A literal IPv4 or IPv6 address
 * @returns {boolean} Whether a webhook may be delivered to it
 */
function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 0) return false;
  // An IPv4 address in IPv6 notation is checked as the IPv4 address it is.
  return !NON_PUBLIC.check(address, family === 6 ? "ipv6" : "ipv4");
}

/** The host of a URL as an address, without the brackets of IPv6. */
function literalAddressOf(hostname) {
  const bare = hostname.replace(/^\[|\]$/g, "");
  return net.isIP(bare) ? bare : null;
}

/**
 * Why a URL is no webhook address, from the URL alone.
 *
 * @param {*} value The URL as typed
 * @returns {string|null} `invalid_url`, `https_required`,
 *   `credentials_not_allowed`, `private_address`; null for a usable address
 */
function targetRefusal(value) {
  let url;
  try {
    url = new URL(typeof value === "string" ? value : "");
  } catch {
    return "invalid_url";
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname) {
    return "invalid_url";
  }
  if (url.username || url.password) {
    return "credentials_not_allowed";
  }
  if (allowsPrivateTargets()) {
    return null;
  }
  if (url.protocol !== "https:") {
    return "https_required";
  }
  const literal = literalAddressOf(url.hostname);
  const local = /(^|\.)localhost$/i.test(url.hostname);
  if (local || (literal && !isPublicAddress(literal))) {
    return "private_address";
  }
  return null;
}

/**
 * `dns.lookup` for the connection of a delivery: answers the addresses of
 * a name only where every one of them is public, else the error
 * `EWEBHOOKPRIVATE` - the connection is never made.
 *
 * @param {string} hostname
 * @param {Object} options The options of `dns.lookup`
 * @param {Function} callback The callback of `dns.lookup`
 */
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) {
      return callback(err);
    }
    const addresses = Array.isArray(address)
      ? address.map((entry) => entry.address)
      : [address];
    if (!allowsPrivateTargets() && !addresses.every(isPublicAddress)) {
      const refusal = new Error(
        `${hostname} resolves to an address that is not public`,
      );
      refusal.code = "EWEBHOOKPRIVATE";
      return callback(refusal);
    }
    return callback(null, address, family);
  });
}

module.exports = {
  allowsPrivateTargets,
  isPublicAddress,
  targetRefusal,
  publicLookup,
};

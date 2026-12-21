/**
 * The production adapters of the booking lifecycle seam (spec part 2,
 * section 10): thin shells around `BookingManager`, `AccessService`,
 * `document-issuance.js`, the payment providers, the mail module
 * (`compose` + `send`), `WorkflowService` and the publisher of domain
 * events.
 */

module.exports = {
  store: require("./store"),
  access: require("./access"),
  documents: require("./documents"),
  payment: require("./payment"),
  mail: require("./mail"),
  workflow: require("./workflow"),
  domainEvents: require("./domain-events"),
  clock: () => Date.now(),
};

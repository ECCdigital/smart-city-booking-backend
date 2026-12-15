/**
 * Marks the process as a test run before any spec file loads (see
 * `.mocharc.yml`). The `Booking` entity throws on a write to a derived flag
 * only here; in production it logs and keeps the state.
 */
process.env.NODE_ENV = "test";

// No test may reach the database: a query on a model without a connection
// fails at once instead of buffering for ten seconds.
require("mongoose").set("bufferCommands", false);

// The virus scan of customer uploads is `required` in every test unless a
// test switches it off: a developer's own setting must not change them.
delete process.env.CUSTOMER_UPLOAD_VIRUS_SCAN;

// The key the links in the mails are signed with, the same in every test:
// the snapshots of the mails carry its tokens.
process.env.CRYPTO_SECRET = "0123456789abcdef0123456789abcdef";

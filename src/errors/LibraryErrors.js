const { BaseError } = require("./BaseError");

/**
 * Errors of the libraries the API builds on (MongoDB, Mongoose, axios), each
 * as a class with a code of its own and a message without values. Their own
 * messages carry the values they failed on (the mail address of a duplicate,
 * the input that did not validate, the URL with its query), which must never
 * reach the log (ECCdigital/tickets#1419). The stack keeps the frames of the
 * library error under the new message.
 */
class LibraryError extends BaseError {
  constructor(name, code, message, cause) {
    super(code, 500);
    this.name = name;
    this.message = message;
    this.stack = framesUnder(`${this.name}: ${message}`, cause);
  }
}

/** A save that broke a unique index (MongoDB E11000). */
class DuplicateKeyError extends LibraryError {
  constructor(cause) {
    const fields = Object.keys(cause?.keyPattern || {});
    super(
      "DuplicateKeyError",
      "duplicate_key",
      fields.length > 0
        ? `Duplicate key on ${fields.join(", ")}`
        : "Duplicate key",
      cause,
    );
  }
}

/** A document Mongoose did not let through its schema. */
class DocumentValidationError extends LibraryError {
  constructor(cause) {
    const paths = Object.keys(cause?.errors || {});
    super(
      "DocumentValidationError",
      "document_invalid",
      paths.length > 0
        ? `Document invalid at ${paths.join(", ")}`
        : "Document invalid",
      cause,
    );
  }
}

/** A call to another service over axios that failed. */
class UpstreamRequestError extends LibraryError {
  constructor(cause) {
    const method = String(cause?.config?.method || "request").toUpperCase();
    const host = hostOf(cause?.config);
    const status = cause?.response?.status;
    const outcome = status
      ? `failed with status ${status}`
      : `failed: ${cause?.code || "no response"}`;
    super(
      "UpstreamRequestError",
      "upstream_request_failed",
      `${method} ${host || "upstream"} ${outcome}`,
      cause,
    );
  }
}

/**
 * The error as it may stand in the log: a known library error as its class,
 * any other error as it is.
 *
 * @param {*} err
 * @return {*}
 */
function asLoggableError(err) {
  if (err instanceof BaseError || !err || typeof err !== "object") return err;
  if (err.code === 11000 && /^Mongo/.test(err.name)) {
    return new DuplicateKeyError(err);
  }
  if (err.name === "ValidationError" && err.errors) {
    return new DocumentValidationError(err);
  }
  if (err.isAxiosError === true) return new UpstreamRequestError(err);
  return err;
}

/** `head` over the stack frames of `cause`, without its message. */
function framesUnder(head, cause) {
  const frames = String(cause?.stack || "")
    .split("\n")
    .filter((line) => /^\s+at /.test(line));
  return [head, ...frames].join("\n");
}

/** The host a request went to, never its path or query. */
function hostOf(config) {
  try {
    return new URL(config?.url, config?.baseURL).host;
  } catch {
    return undefined;
  }
}

module.exports = {
  DuplicateKeyError,
  DocumentValidationError,
  UpstreamRequestError,
  asLoggableError,
};

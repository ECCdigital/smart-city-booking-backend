const { BaseError } = require("../errors/BaseError");
const ApiResponse = require("../commons/utilities/api-response");
const { failRequestWith } = require("./logger");

/**
 * The last middleware: answers an error passed to `next` and hands it to the
 * request line, which is the one line that names it. It writes no line of
 * its own.
 */
function errorHandler(err, req, res, next) {
  if (err instanceof BaseError) {
    return ApiResponse.fail(res, err);
  }

  if (err?.cause?.code && typeof err.cause.code === "number") {
    failRequestWith(res, legacyError(err));
    return res.status(err.cause.code).json({
      error: "LegacyError",
      code: "legacy_error",
      statusCode: err.cause.code,
      params: { message: err.message },
    });
  }

  failRequestWith(res, err);
  return res.status(500).json({
    error: "InternalError",
    code: "internal_error",
    statusCode: 500,
  });
}

/** A legacy error for its request line: the code its answer names. */
function legacyError(err) {
  return { code: "legacy_error", message: err.message, stack: err.stack };
}

module.exports = { errorHandler };

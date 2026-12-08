# Coding Standards

## Language

All project artifacts must be in **English**:

- Source code (identifiers, string literals meant for developers/logs)
- Comments and JSDoc
- Commit messages and PR titles/descriptions
- Changelog entries (`docs/CHANGELOG.md`)
- Test names and descriptions

User-facing copy (emails, PDFs, UI strings) may stay in the project's configured locale — do not translate those unless explicitly asked.

## DRY (Don't Repeat Yourself)

Avoid duplication, but don't over-abstract:

- **Reuse first** — check `src/commons/utilities/`, existing services, and managers before writing new helpers
- **Extract on repetition** — when the same logic appears in 2+ places, move it to a shared function/service
- **Single source of truth** — constants, validation rules, and permission checks should live in one place
- **No copy-paste blocks** — if you're about to duplicate a controller/service block, refactor or call the existing code
- **Pragmatic abstractions** — don't create helpers for one-off logic or a single call site; inline is fine there

```javascript
// ❌ BAD — duplicated tenant lookup in multiple controllers
const tenant = await TenantManager.findById(tenantId);
if (!tenant) throw new NotFoundError("Tenant not found");

// ✅ GOOD — reuse existing method or extract a shared helper once it's needed in multiple places
const tenant = await TenantManager.requireById(tenantId);
```

## Module system

CommonJS throughout:

```javascript
const BookingManager = require("../data-managers/booking-manager");
const { BadRequestError } = require("../../errors/BaseError");

module.exports = { BookingService };
```

## Formatting

- Prettier handles formatting (no semicolons policy follows existing files — check nearby code)
- Run `npm run format:write` only on files you changed
- ESLint config: `eslint.config.js` (flat config, Prettier integration)

## Naming

| Kind              | Convention                     | Example                 |
| ----------------- | ------------------------------ | ----------------------- |
| Files             | kebab-case                     | `booking-controller.js` |
| Classes           | PascalCase                     | `BookingController`     |
| Functions/methods | camelCase                      | `resolveCheckoutId`     |
| Constants         | UPPER_SNAKE or PascalCase enum | `BOOKING_HOOK_TYPES`    |
| Mongoose models   | PascalCase singular            | `Booking`, `Tenant`     |

## Error handling

Use typed errors from `src/errors/`:

```javascript
const { BadRequestError, NotFoundError } = require("../errors/BaseError");

if (!bookable) {
  throw new NotFoundError("Bookable not found");
}
```

Controllers and middleware map these to HTTP status codes via `src/commons/utilities/api-response.js`.

Pass an error to the error handler (`next(err)`, or throw in an `asyncRouter` handler) and do not log it yourself: the request line names it, once. A handler that answers an error itself hands it on with `ApiResponse.fail` or, for a non-`BaseError`, `failRequestWith(res, err)` from `src/middleware/logger.js`.

## Logging

Every logger comes from the central logger in `src/middleware/logger.js`; never call `bunyan.createLogger` yourself.

```javascript
const createComponentLogger = require("../../middleware/logger");

const logger = createComponentLogger("my-service");

logger.info(
  { logEvent: "booking.create", result: "ok", tenantId, bookingId },
  "Booking created",
);
logger.error({ err, bookingId }, "Booking could not be stored");
```

A component logger is named after its module in kebab-case, without `.js` (`booking-controller`, `checkout-controller-v2`); only `Heartbeat` keeps its name, which an alert filters on.

Each line is one flat JSON object of the field schema (ECCdigital/tickets#1419): fields stay camelCase in the code and are written in snake_case (`bookingId` → `booking_id`, a nested object flattened), no value spans lines. Every line carries `level`, `log_event` (`app.log` where the call names none), `msg`, `version` and, within a request, `request_id` (from `x-request-id` or a new UUID, also in services without `req`). `err` (or any `Error` value) becomes `err_code`, `err_message` (at most 500 characters) and, on error and fatal only, `err_stack` (one line). Fields named like authorization, cookie, password or token are written as `[REDACTED]`. No mail address outside `mail_to`, no IP, no user agent. `LOG_LEVEL` defaults to `info`.

`requestLogger` writes `http.request` (`http_method`, `http_route` as the route template, `http_status`, `duration_ms`, `tenant_id` where the route names `:tenant`) only for POST, PUT, PATCH and DELETE, a status of 400 and more and requests over 2 s; a successful GET writes nothing. A 4xx stands on info with `err_code`, a 5xx on error with `err_code`, `err_message` and `err_stack`. `err_code` is the `code` of the error's class, `internal_error` without one; errors of MongoDB (E11000), Mongoose (validation) and axios are written as the classes of `src/errors/LibraryErrors.js`, with messages without values. A writing request that every session sends and whose success says nothing (the refresh of a token, the sign-out) calls `routineRequest(res)`: it then writes a line only on 400 and more or over 2 s.

A person is named only as `userHash` (the person is the subject: `auth.*`, `account.*`, `checkout.validate`, `checkout.complete`, `mail.send`, never `booking.*` or `payment.*`) or `actorHash` (the staff member who acts), from `personHash(address)` in `src/middleware/log-hash.js`. Without `LOG_HASH_SECRET` it gives `undefined` and the field stays out of the line; never log the address instead.

```javascript
const { personHash } = require("../../middleware/log-hash");

logger.info(
  {
    logEvent: "account.suspend",
    result: "ok",
    userHash: personHash(user.id),
    actorHash: personHash(req.user.id),
  },
  "Account suspended",
);
```

## Data access

- Use **managers** (`src/commons/data-managers/`) for DB operations — don't query Mongoose models directly from controllers
- Use `.lean()` for read-only queries when you don't need Mongoose document methods
- Prefer existing manager methods before writing new queries

## Validation

- JSON Schema definitions in `src/commons/schemas/`
- Validate input at controller or service boundary
- Domain validation (availability, lifecycle rules) belongs in services
- Rights are decided once, by the route's marker, never in a service or handler: see [docs/authorization.md](../authorization.md)

## Comments

- JSDoc on public controller methods and complex service functions
- No comments that restate obvious code
- Explain non-obvious business rules (e.g. availability edge cases, tenant scoping)

## What to avoid

- Adding TypeScript (project is plain JS)
- Large abstractions for one-off use
- Changing unrelated files in the same PR
- Hardcoded secrets or environment-specific URLs
- `console.log` in production code (use the central logger)

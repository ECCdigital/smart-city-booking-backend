# API Reference

The backend offers public and protected API routes.

- **Public routes** — accessible without authentication (or with optional auth).
- **Protected routes** — require a valid JWT and appropriate permissions.

Routes are mounted as follows:

- `/api/...` — instance-level (`src/platform/api/api-router.js`)
- `/api/:tenant/...` — tenant-scoped (`src/platform/api/api-router-tenant-related.js`)
- `/api/v2/...` — checkout, coupons, booking status, dashboard KPIs, favorites (v2 controllers)

Authentication details: [authentication.md](authentication.md)

How the permissions are decided and how to apply them when adding a route: [../authorization.md](../authorization.md)

Admin Dashboard KPIs: [dashboard.md](dashboard.md)

## Tenants

Instance-level routes under `/api/tenants`.

### GET /api/tenants/public

Returns a public list of tenants. **No authentication required.**

Each tenant carries `accessApps[]`: the customer-service contact of every active access application that has one, and nothing else of the application (its credentials never leave). The storefront reads it for the emergency help of a locker compartment.

```json
"accessApps": [
  { "id": "ifbs", "customerService": { "name": "…", "phone": "…", "email": "…" } }
]
```

Each tenant also carries `usesDigitalKeys`: `true` when it has at least one active access application, lockers included, whether or not it has a customer-service contact. The public instance (`GET /api/instances/public`) carries the same field, `true` as soon as one public tenant has it.

### GET /api/tenants

Returns tenants visible to the authenticated user. **Requires JWT.**

### GET /api/tenants/:id

Returns a single tenant. **Requires JWT.** Carries `supervisionLevel`, `supervisionChangedAt` and `supervisionReason`; the owner of a declined tenant gets `403 tenant_declined` (see [authentication.md](authentication.md#the-management-gate-of-a-declined-tenant)).

### POST /api/tenants

Creates a new tenant. **Requires JWT.**

A tenant can only be created if one of the following conditions is met:

- `instance.allowAllUsersToCreateTenant` is `true`, or
- The user is included in `instance.allowedUsersToCreateTenant`, or
- The user is listed in `instance.ownerUserIds`.

The body needs `name`, `contactName` and a formally valid `mail` (the tenant's contact, not the creator's account address); `phone`, `website`, `location` and `description` (the short description, plain text, at most 300 characters) are optional. Answers `201` with an empty body, or:

| Status | `code`                                                 | When                                                                                                                                                                                                                                                   |
| ------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 400    | `missing_name`, `missing_contact_name`, `invalid_mail` | A required contact field is missing or invalid (`params.field`)                                                                                                                                                                                        |
| 403    | `email_verification_required`                          | A creator who is not an instance owner has no verification proof (`params.method`: `email` or `identity_provider`)                                                                                                                                     |
| 409    | `max_tenants_reached`                                  | The global `MAX_TENANTS` is reached (instance owners included)                                                                                                                                                                                         |
| 429    | `too_many_requests`                                    | A creator who is not an instance owner already created three tenants within the last 24 hours (`RATE_LIMIT_TENANT_SELF_CREATION_PER_USER`); `Retry-After` names the wait in seconds. Failed creations do not count, deleting a tenant returns no quota |

The creator becomes the tenant owner. The tenant starts at the instance's initial supervision level (`free` for an instance owner); supervision fields in the body are ignored.

### PUT /api/tenants

Creates or updates a tenant (upsert). **Requires JWT.** Same creation rules and answers as `POST`; an update of an existing tenant does not need the contact fields.

### DELETE /api/tenants/:id

Deletes a tenant. **Requires JWT.**

A tenant can only be deleted if one of the following conditions is met:

- The user has a `Membership` with `owner: true` for that tenant, or
- The user is listed in `instance.ownerUserIds`.

## Tenant approval queue

### GET /api/instances/tenant-approval-queue

The tenants waiting for approval (glossary „Freigabeliste der Mandanten“: exactly `supervisionLevel: pending`), longest waiting first, paginated (`?page=&pageSize=`, no filters). A row carries `tenantId`, `tenantName`, `waitingSince`, the `contact`, the `owners` (every owner membership with `userId`, `displayName`, `mail`), the `offerCount` (all bookables plus events) and `lastChange`, the newest history row about the tenant (`tenant.created` = new, `tenant.levelChanged` with `to: pending` = reset, with its reason). `total` is the queue's counter. Approve or decline per tenant with `PUT /api/tenants/:tenant/supervision`. **Instance owner only.**

## Supervision notices

The tenant supervision tells the owners in charge by mail (glossary „Aufsichtsmitteilung“). Every notice goes out over the **instance's** mail account with central templates — never over a tenant's own mail configuration, and a tenant cannot override the texts.

| Occasion                                                                                   | Recipients                                                                                                   |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Tenant self-creation                                                                       | All instance owners (`instance.ownerUserIds`); the creator gets a confirmation with the actual initial level |
| Offers newly enter the active review queue (submission, or a level change to `supervised`) | All instance owners — one mail per occasion listing all offers                                               |
| Supervision level changed                                                                  | All tenant owners (memberships with `owner: true`): old and new level, reason, admin link                    |
| Review decided (approve, reject, withdraw; bookable or event)                              | All tenant owners: offer, old and new status, reason, admin link                                             |

Pending offers of a `free`, `pending` or `declined` tenant cause no review mail, and repeating an action causes no new mail. Sending follows the recording and never rolls a decision back.

### GET /api/instances/supervision/notifications

The outbox, newest first (`?status=pending|sent|failed&page=&pageSize=`). `status=failed` lists what did not go out with its `lastError` (`mail_disabled` while the instance's mail is off, `no_recipients` where no owner has an account). **Instance owner only.**

### POST /api/instances/supervision/notifications/:id/retry

Sends the mails of a `failed` or `pending` row that are still missing (`deliveries` names who already has theirs) and answers the row — `sent`, or `failed` again. `409` for a row already sent or being dispatched, `404` for an unknown one. Never repeats the decision, never writes history. **Instance owner only.**

## Roles

### GET /api/roles

Returns all roles of all tenants (instance-level). **Requires JWT. Instance owner only:** without a tenant in the path nobody is a member, so every other signed-in user is refused (`403`). With `?public=true` the public projection `{ id, name, tenantId }`.

### GET /api/:tenant/roles

Returns all roles for a tenant. **Requires JWT and a membership in the tenant** (`role.list`: `own` for a member, `any` under `manageRoles.readAny`). Full roles under `manageRoles.readAny`; a member gets with `?public=true` the public projection `{ id, name, tenantId }` and without the flag an empty list. A non-member is refused (`403`), a member of a declined tenant with `403 tenant_declined`.

### GET /api/:tenant/roles/tenant

Returns the current user's roles in the tenant, from their membership. **Requires JWT.** An empty list without a membership or in a declined tenant.

### GET /api/:tenant/roles/:id

Returns a single role. **Requires JWT.**

### POST /api/:tenant/roles

Creates a role in the tenant; the id is assigned. **Requires JWT.**

_Required permission:_ `manageRoles.create`

### PUT /api/:tenant/roles

Updates a role in the tenant; `404 role_not_found` for an id the tenant does not hold. **Requires JWT.**

_Required permission:_ `manageRoles.updateAny`

> There is no `PUT /api/roles` at instance level. Role writes are always tenant-scoped.

### DELETE /api/:tenant/roles/:id

Deletes a role. **Requires JWT.**

## Bookables

Tenant-scoped routes under `/api/:tenant/bookables`.

### GET /api/:tenant/bookables/public

Returns the public list of a tenant's bookables: what asks to be listed and passes the tenant's supervision (ADR 0003). Optional auth; a role holder with `manageBookables.readAny` gets the tenant's bookables whole. A tenant without a public projection answers `404 tenant_not_found`.

Both public bookable routes name no persons, whoever asks: `ownerUserId`, `assignedUserId`, `permittedUsers` and `bookingDiscounts` are left out, also on what `?populate=true` embeds (ECCdigital/tickets#260). `permittedRoles` and `requiresLogin` stay; whether a person may book is the answer of `GET /api/:tenant/checkout/permissions/:id` and of the booking.

### GET /api/:tenant/bookables/public/:id

Returns a single bookable the public reaches by a direct link (no `isPublic` requirement, under supervision an approval). Optional auth, `manageBookables.readAny` reads whole, without the persons named above. `404` for a bookable the public cannot reach, naming no reason.

With `?populate=true` the embedded related bookables are a list of the websites (`isPublic`); `&channel=catalog` lists them by `isListedInCatalog`, as the storefront's catalog asks.

### GET /api/bookables/public/:id/tenants

In which of the tenants named in `?tenantIds=a,b` the route above delivers the bookable to the caller: `{ success: true, tenantIds: ["b"] }`, for a direct link that names no tenant (ECCdigital/tickets#1703). Optional auth, the same reach in each tenant as above. A bookable out of reach is answered like an unknown id, `200` with an empty list. `400 tenant_ids_required` without a tenant.

### GET /api/:tenant/bookables

Returns all bookables (including non-public). **Requires JWT.**

### GET /api/:tenant/bookables/:id

Returns a single bookable. **Requires JWT.**

### POST /api/:tenant/bookables

Creates a bookable resource; the id is assigned. **Requires JWT.**

_Required permission:_ `manageBookables.create`

### PUT /api/:tenant/bookables

Updates a bookable resource; `404` for an id out of reach. **Requires JWT.**

_Required permission:_ `manageBookables.updateOwn` / `updateAny`

Create and update take `sortPriority` (glossary „Sortierpriorität“, ADR 0005): a whole number from 0 to 100, higher stands further ahead, default `50`. The value is rounded, then held to 0–100, never an error; a missing or non-numeric value is `50`. No right of its own: whoever may change the bookable may change it. Every bookable output, the public ones included, carries it.

### The assigned user of a bookable

A bookable may name one **assigned user** in `assignedUserId` (a user id, empty by default): the person who decides the requests for this bookable without managing the bookings of the tenant, such as the club or the caretaker a room belongs to. Whoever may create or update the bookable sets it with `POST` / `PUT /api/:tenant/bookables`; a `PUT` that leaves the field out keeps the stored one, `null` or an empty value takes it away. The id is stored trimmed and in lower case, as the account ids are, and is not checked against the users: an id nobody signs in with assigns nobody. Public answers and the bookable a booker finds in their booking never carry the field.

The assigned user, a member of the tenant without any role:

- commits and rejects a **request** (a booking in the status `requested`) whose every bookable is assigned to them: `GET /api/:tenant/bookings/:id/commit`, `POST /api/:tenant/bookings/:id/reject`. With the effects of the administration's decision: the same mails, documents, access and workflow events.
- commits and rejects a **group** of requests when every bookable of every member is assigned to them: `POST /api/:tenant/group-bookings/:id/commit`, `POST /api/:tenant/group-bookings/:id/reject`.
- reads every booking of a bookable assigned to them: `GET /api/:tenant/bookables/:id/bookings`, without the refund state.

Everything else is not there for them (`404`): a booking over a bookable of somebody else, a booking that is decided already (cancelling a confirmed booking stays the administration's), and a request they made themselves, unless the bookable is assigned to them. The assignment is read off the bookable as it stands when the decision is asked, not as it was when the booking was made. Paying, reinstating, deleting, accepting or rejecting a withdrawal and the refund previews stay with `manageBookings`.

The assignment gives nothing to a user who is no member of the tenant (`403` at the four decisions, their own bookings alone at the list): it rests while the tenant is declined and while the user is no member. It stays on the bookable when a membership is ended and counts again with a new one.

### DELETE /api/:tenant/bookables/:id

Deletes a bookable resource. **Requires JWT.**

_Required permission:_ `bookable.allowDelete`

### GET /api/:tenant/bookables/:id/availability

Returns availability intervals for a bookable the public reaches (V2 engine, shared `availability-rules`); `404` otherwise, for the block periods too.

Optional auth. _Query parameters:_ `amount` (default: 1), `startDate`, `endDate` (ISO dates)

_Response headers:_ `X-Availability-Engine: v2`

_Response body:_ `{ title, availability: [{ timeBegin, timeEnd, available }], _metrics? }`

### GET /api/:tenant/bookables/:id/availability/v2

Alias for the primary `/availability` endpoint (same V2 engine). Optional auth.

### GET /api/:tenant/bookables/:id/availability/v1 _(deprecated)_

Legacy iterative checkout-based availability. Prefer `/availability`. Optional auth.

Response includes `Deprecation: true`, `Sunset`, and `Link` successor headers.

Compare both implementations locally:

```bash
npm run compare:availability -- -t <tenant> -b <bookable> -s 2026-06-01 -e 2026-06-07
```

### GET /api/:tenant/bookables/:id/block-periods

Returns block-period availability for a bookable. Optional auth.

### GET /api/:tenant/bookables/:id/openingHours

Returns opening hours for a bookable the public reaches; `404` otherwise. Optional auth.

### GET /api/:tenant/bookables/:id/prices

Returns price categories for a bookable the public reaches; `404` otherwise. Optional auth, `manageBookables.readAny` reads whole (a role holder with `readOwn` alone gets the public's view).

### GET /api/:tenant/bookables/:id/occupancy

Returns occupancy information for a bookable the public reaches; `404` otherwise. Optional auth (uses `user?.id` when present).

_Parameters:_

- **id** (path) — ID of the bookable resource
- **timeBegin** (query, optional) — Start time for the occupancy check (timestamp)
- **timeEnd** (query, optional) — End time for the occupancy check (timestamp)
- **ignoreRelatedEntities** (query, optional) — If `true`, related entities are ignored in the occupancy calculation (default: `false`)

_Response:_

- **bookableId** — ID of the bookable resource
- **title** — Title of the bookable resource
- **isAvailable** — Whether the bookable is available in the specified time range
- **totalCapacity** — Total capacity of the bookable
- **booked** — Number of booked units
- **remaining** — Number of remaining units

## Embed engines

The HTML (`/html/:tenant/...`) and JSON (`/json/:tenant/...`) engines serve the web integration ([../web-integration.md](../web-integration.md)) and read as the public (ADR 0003).

### GET /html/:tenant/bookables, GET /json/:tenant/bookables

Lists the bookables of the tenant, as an HTML list or as JSON. The HTML engine answers `404 No bookables found` for an empty list.

_Parameters:_

- **type** (query, optional) — Only bookables of this type (e.g. `room`)
- **ids** (query, optional) — Comma-separated bookable IDs to select; blanks are removed and empty entries dropped
- **sort** (query, optional) — The order ([ECCdigital/tickets#1520](https://github.com/ECCdigital/tickets/issues/1520)):
  - `priority` — sort priority (`sortPriority`, ADR 0005) descending, the newest (`timeCreated`) first on a tie
  - `newest` — `timeCreated` descending, the sort priority does not count
  - `title` — title ascending in German order without a difference of case, the newest first on the same title
  - `ids` — the order of `ids`

Without `sort=`, the order of `ids` where given, else `priority`. With `ids` and `sort=`, `ids` select and `sort=` orders. An unknown value, and `sort=ids` without `ids`, are ignored as if `sort=` were not given. A bookable without `sortPriority` counts as `50`, one without `timeCreated` as the oldest.

## Bookings

### POST /api/:tenant/bookings

Creates a booking on behalf of a customer (a manual booking). **Requires JWT and `manageBookings.create`.** The form names the state the booking starts in as `status` - `requested`, `payment_due` or `confirmed`; `confirmed` on a priced booking needs `paymentMethod` and `timePaid` (`400 missing_payment_details` otherwise), and an explicit `status` wins over the flags sent with it. Any other `status` is `400 invalid_status`. Without a `status` the three flags decide, as before: none - a request; `isCommitted` - awaiting payment (confirmed for a free booking); `isCommitted` and `isPayed` - confirmed and paid. `isPayed` without `isCommitted` on a priced booking, or `isRejected`, is `400 invalid_status`: no state stands for it, nothing is written. The stored booking is then admitted to the lifecycle: the compartments held or the access granted, the receipt of a paid booking issued, the customer, the tenant and the supervisors mailed; where the hold fails, the booking is deleted again and the hold's error answered.

### PUT /api/:tenant/bookings

Updates a booking; `404 booking_not_found` for an id out of reach. **Requires JWT and `manageBookings.updateAny`.** A `status` in the body is discarded, and the flags are the plan of transitions (`400 invalid_status_change` for flags no transition reaches); a body that carries none of `isCommitted`, `isPayed` and `isRejected` is the content change alone, the state stays.

### POST /api/:tenant/bookings/:id/reinstate

Reinstates a rejected or cancelled booking: back to `requested` from `rejected`, back to the state it was cancelled from otherwise, with price and positions of before; the refund audit is removed. The access is granted again or held. Answers `200 {success: true, data: null, errors: []}`; `409 invalid_transition` on a booking that is not rejected or cancelled, `404 booking_not_found`. **Requires JWT and booking update permission.** Before, the reinstatement was only reachable through the PUT by clearing `isRejected`.

### DELETE /api/:tenant/bookings/:id

Removes a booking for good: its access is taken back, its documents removed, then the booking. Not a cancellation - `POST /bookings/:id/reject` keeps the booking in the state "cancelled".

## Cancellation refunds

Tenant owners configure `cancellationRefundTiers` through the existing tenant create/update API: a list of `{ hoursBeforeStart, refundPercentage }`, the threshold in whole hours before the start, unique. An empty array means a full refund.

The JSON engine's lists (`/json/:tenant/bookables`, `/json/:tenant/events`, related bookables and the tickets of an event) are the websites' lists and show what asks for them with `isPublic`; with `?channel=catalog` they are the catalog's and show what asks for it with `isListedInCatalog`. The storefront's catalog asks so; a detail by id follows the direct-link rule either way.

The write routes of bookables and events (`POST` and `PUT /api/:tenant/bookables`, `/api/:tenant/events`) take `isPublic` and `isListedInCatalog` as booleans only; anything else answers `400` with `invalid_type_boolean`. A body without `isListedInCatalog` keeps the stored switch on an update and takes `isPublic` on a create, so a client that does not know the catalog switch leaves the catalog as it was.

Public JSON bookable responses under `/json/:tenant/bookables` and `/json/:tenant/bookables/:id` (including nested `relatedBookables` and event tickets) include the tenant’s `cancellationRefundTiers` so storefronts can show the refund policy without an extra tenant request.

### GET /api/:tenant/bookings/:id/cancellation-refund-preview

Returns the refund preview of cancelling the booking. **Requires JWT and booking cancel permission.** For an administrator (reach `any`) it is the current policy proposal; a request (status `requested`) is previewed as its rejection, a full refund. For the signed-in customer cancelling their own booking (reach `own`) it is the customer-safe preview of `POST /bookings/:id/cancel`: the tenant's tiers, also for a request, as the hook preview and the cancellation page answer it; `403 booking_user_cancellation_disabled` where the booking's policy is not user-cancellable.

### GET /api/:tenant/bookings/:id/request-reject?token=

The view of the cancellation page: the booking, whether and why not it can be cancelled, the customer-safe refund preview, whether a cancellation request is open. For a booking of a series `series` says whether the whole series can be requested at once, with the dates it takes and the sum of their refund. **Requires the signed token of the cancellation link in the booking mails. No JWT.** Without a fitting token `404 booking_not_found`, as for an unknown booking.

### POST /api/:tenant/bookings/:id/request-reject

Sends the cancellation request: `{ token, scope?, reason, bankDetails? }`, with the same token. `scope: "series"` sends it for every date of the series that can still be cancelled, with one mail to confirm. Answers `201`; the second mail carries the link that confirms it. `400 reason_required`, `iban_invalid`, `bic_invalid`; `403 booking_user_cancellation_disabled`; `409 booking_ended` after the end of the event, else of the booking; `400 scope_invalid` and, where the whole series is not offered, `409 series_not_cancellable`.

### POST /api/:tenant/bookings/:id/cancellation-link

Asks for a new cancellation link, for whoever has an old or broken one. No body. **Public.** Always `202 Accepted`, whether there is such a booking or not; the booking is read and the mail sent after the answer. The mail goes to the address of the booking, only where the booker can still cancel it, at most once a minute and five times an hour. Past 30 requests per IP and hour `429 too_many_requests` with `Retry-After`.

### GET /api/:tenant/bookings/:id/hooks/:hookId/cancellation-refund-preview

What the confirmation of an open cancellation request would cancel now: the customer-safe refund preview with `tenantName`, `paid`, `cancellable` and the `bookings` of the request, each with its state and why it can no longer be cancelled. For a series that is every date the request was for, the amounts summed over those left; `unpaidRefundPreview` has the sums of the unpaid ones where others are paid. **No JWT**, the id of the request from the second mail is the secret. `404 booking_hook_not_found` for a request replaced, confirmed or gone.

### GET /api/:tenant/bookings/:id/hooks/:hookId/release

Confirms the cancellation request and cancels at the refund of now. Answers the `bookings` with their `outcome`. **No JWT.** `404 booking_hook_not_found`; `409 booking_ended`, `invalid_transition`, `cancellation_request_changed`; `403 booking_user_cancellation_disabled`.

For a series it cancels the dates that still carry the request and can still be cancelled, one cancellation per booking state. `outcome` is `cancelled`, `failed` (not cancelled, the same link confirms it again, or another cancellation of the series is still writing it) or `left_out` with the `blockedReason`. No date left: `409 no_date_cancellable`, in place of `booking_ended` and `booking_user_cancellation_disabled`.

### POST /api/:tenant/bookings/:id/reject

Cancels or rejects a booking. Administrators may send an integer `refundPercentage` from 0 through 100. If omitted, the current policy proposal is used. **Requires JWT and `manageBookings.updateAny`**, or, for a request, being [the assigned user](#the-assigned-user-of-a-bookable) of its bookables; a booking outside the caller's reach answers `404 booking_not_found`.

### GET /api/:tenant/group-bookings/:id/cancellation-refund-preview

Returns per-booking calculations and aggregate amounts for a group booking. **Requires JWT and booking update permission.**

### PUT /api/:tenant/group-bookings/:id

Saves the internal comment of a group booking: `{ "updateData": { "internalComments": "…" } }`, a string and nothing else. Any other field, a missing or empty `updateData` and a comment that is not a string answer `400 invalid_group_booking_update` and write nothing. **Requires JWT and booking update permission.**

### POST /api/:tenant/group-bookings/:id/reject

Cancels or rejects a group booking. Without an override, each booking uses its policy proposal; an optional `refundPercentage` applies to all bookings in the group. Optional `bankDetails` are rendered on the aggregated cancellation PDF when a refund document is generated. A group that is cancelled already, or whose members differ in state, answers `409 invalid_transition`; an unknown group `404`. The same applies to `POST /group-bookings/:id/commit` and `/pay`. Beside `manageBookings.updateAny`, [the assigned user](#the-assigned-user-of-a-bookable) of every bookable of the group commits and rejects a group of requests; a group outside the caller's reach answers `404` too.

Customer self-cancellations always use the current tenant policy when the verification link is released. Expected refund amounts are exposed by the view of the cancellation page (`GET /bookings/:id/request-reject`) and the preview of the confirmation (`GET /bookings/:id/hooks/:hookId/cancellation-refund-preview`), and included in verify-rejection and booking-cancel mails. Rule-engine and workflow cancellations retain a full refund. Refunds are documented for manual processing; payment providers are not called automatically.

### POST /api/:tenant/bookings/:id/cancellation-receipt

Reprints the cancellation document of a cancelled booking as a further revision under the same number, from the stored refund audit. Same right as `POST /bookings/:id/receipt` (booking management `updateAny` or the owner); `409 not_cancelled` without a cancellation. Nothing is mailed.

### POST /api/:tenant/group-bookings/:id/cancellation-receipt

Reprints the one aggregated cancellation document of a cancelled group booking as a further revision, attached to every member. Same right as `POST /group-bookings/:id/receipt`; `409 not_cancelled` if a member is not cancelled.

## Media

The media library of a tenant (`/api/v2/:tenant/media`) and of the instance (`/api/v2/instance/media`), and the permanent resolver of legacy file addresses (`/api/:tenant/files/get`, `/api/files/get`).

### GET /api/v2/:tenant/media/:id, PATCH /api/v2/:tenant/media/:id, GET /api/v2/:tenant/media/:id/usage

Metadata of a medium. **Requires JWT.** A library medium follows the media role (`manageMedia` read or update, `own` for the own uploads), a booking document the booking (`manageBookings`, or the owner of a referenced booking). A medium outside that reach answers `404 media_not_found`, like an unknown one.

### DELETE /api/v2/:tenant/media/:id

**Requires JWT and media delete permission.** A medium outside the reach answers `404 media_not_found`; a booking document within it `403 booking_document_not_deletable`; a medium in use `409` with its usage proof.

### GET /api/v2/:tenant/media/:id/file

The file. `public` media anonymously while the tenant has a public projection, `intern` media for members of the tenant, booking documents for whoever the booking rule covers (`401` anonymous, `403` otherwise).

## Other categories

Endpoints for events, users, bookings, coupons, checkout, payments, calendars, catalog, workflows, access points and rules follow the same pattern: mostly tenant-scoped paths under `/api/:tenant/...` with permission checks via roles and memberships.

Entity schemas are documented in [entities.md](../entities.md).

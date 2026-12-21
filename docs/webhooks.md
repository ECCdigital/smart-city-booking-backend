# Webhooks: domain events for other systems

A tenant can have the backend tell another system when something happens to one of its resources, instead of that system polling the API. The backend records a **domain event** for what happened and posts it to every **webhook** of the tenant that subscribes to its type.

Bookings are the first resource that announces. The mechanism knows no resource: a further event needs an entry in the catalogue and one call of `publish`, see [For developers](#for-developers).

## Setting up a webhook

A webhook is an application of the tenant with `type: "webhook"`, stored with the tenant like every other application (`PUT /api/tenants`). A tenant may have several, told apart by `id`.

```json
{
  "type": "webhook",
  "id": "portal",
  "title": "Citizen portal",
  "active": true,
  "url": "https://portal.example.org/hooks/booking",
  "secret": "at-least-16-characters",
  "events": ["booking.*"]
}
```

| Field    | Rule                                                                                                                                                                                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`     | Letters, digits, `_` and `-`, at most 64 characters; no other application of the tenant has it, and it is none of the built-in ones (`invoice`, `ePayBL`, `pmPayment`, `giroCockpit`, `nuki`, `salto-ks`, `ifbs`, `pareva`, `keycloak`) |
| `active` | Only an active webhook receives                                                                                                                                                                                                         |
| `url`    | `https`, no credentials in the URL, no loopback, private or link-local address (see [Operator settings](#operator-settings))                                                                                                            |
| `secret` | 16 to 256 characters. Write only: an answer carries `__stored_secret__` instead. It is bound to `url`: with another address it has to be sent again                                                                                     |
| `events` | At least one pattern over the catalogue: `*` (everything), `<resource>.*` (everything of a resource, e.g. `booking.*`) or one type (`booking.committed`)                                                                                |

The types and patterns a webhook may name are listed by `GET /api/tenants/:tenant/domain-event-types` (tenant owner): `types` with the `related` keys of each, and `patterns` (`*`, `<resource>.*`). The admin UI reads its choice of events from there.

A save that breaks a rule is refused with `400 invalid_webhook_application`; `params` names the application's `id`, the `field` and the `reason` (`invalid_id`, `id_reserved`, `id_not_unique`, `invalid_url`, `https_required`, `credentials_not_allowed`, `private_address`, `secret_required`, `secret_length`, `events_required`, `unknown_pattern` with the `pattern`).

## What a receiver gets

One `POST` per event and webhook, `Content-Type: application/json`:

```json
{
  "id": "evt_3f2b7c1e-8a55-4d0c-9d57-0f4f6c1f2a90",
  "type": "booking.committed",
  "occurredAt": "2027-04-01T09:12:00.000Z",
  "tenantId": "tenant1",
  "resource": { "type": "booking", "id": "…" },
  "related": { "groupBookingId": "…", "bookableIds": ["…"] }
}
```

The envelope is the same for every resource and carries ids only, never a name, an address or free text. The receiver reads the details through the API with its own rights. A `related` key without a value is left out. A receiver skips a `type` it does not know.

| Header                 | Value                                                                             |
| ---------------------- | --------------------------------------------------------------------------------- |
| `X-Biletado-Event-Id`  | The `id` of the event, the same on every delivery of it                           |
| `X-Biletado-Signature` | `sha256=<hex>`: the HMAC-SHA256 of the raw request body with the webhook's secret |

Verify the signature over the bytes as received, before parsing them:

```javascript
const expected =
  "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
// A missing header or one of another length is no signature;
// timingSafeEqual throws for both.
const valid =
  typeof header === "string" &&
  Buffer.byteLength(header) === Buffer.byteLength(expected) &&
  crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(header));
```

### Delivery

- Answer with a `2xx` status within 10 seconds. The body of the answer is not read, a redirect is not followed.
- Anything else is tried again after 1 min, 5 min, 30 min, 2 h, 6 h and 15 h: at most seven attempts within about a day. Then the event is given up for this webhook.
- Delivery is **at least once** and in **no guaranteed order**: recognise a repeated delivery by the `id`, and read the current state of the resource rather than relying on the order of events.
- A slow or failing receiver never delays or fails the operation in the backend; one failing webhook does not hold back another.
- A webhook gets the events announced while it is active and subscribed; earlier ones are not sent afterwards. Whom an event is for is fixed at its first attempt, right after the announcement: a webhook added, switched on or given more events later does not get it, also where it is still being tried again for another. One switched off or removed in between gets no further attempt. One exception: where the first attempt is held up, because the process stopped right after the announcement or the tenant could not be read, a webhook set up before it is made up for (usually within minutes) still gets the event. A webhook is known by its `id`: one that is removed and set up again under the same `id` counts as the same webhook and gets what is still being tried, at its new address. Give a new receiver a new `id`.
- Events are kept for 30 days.

## Events

| Type                | When                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `booking.requested` | A booking was taken in as a request (state `requested`)                                        |
| `booking.committed` | A booking became binding: taken in at `payment_due` or `confirmed`, or a request was confirmed |
| `booking.rejected`  | A request was cancelled (state `rejected`), by the tenant, the system or the customer          |
| `booking.cancelled` | A binding booking was cancelled (state `cancelled`)                                            |

`related` of a booking event: `bookableIds` (the bookables booked) and, where the transition was one of a group booking, `groupBookingId`. A group booking announces one event per member booking.

Not announced yet: a payment (`pay`), a reinstatement, a change of a booking, a cancellation request, an accepted withdrawal and a deletion.

## Operator settings

| Variable                        | Default | Meaning                                                                                                                                                                                            |
| ------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEBHOOK_ALLOW_PRIVATE_TARGETS` | `false` | `true` allows webhook addresses over `http` and at loopback, private or link-local addresses, for receivers in the instance's own network (development, a compose network). Leave it off otherwise |

Without it the address is checked when the application is saved and again when the connection is made: every address the host name resolves to has to be public. The delivery does not use a proxy from the environment (`HTTP_PROXY`).

Every backend process delivers: new events right away, due retries by a sweep once a minute. Processes running side by side claim an attempt, which normally keeps them from making the same one. It does not rule out a repeated delivery: an attempt that stalls past its claim (two minutes) may still post after another process has taken over. Receivers recognise it by the `id`, see [Delivery](#delivery). A process that is shut down begins no new attempt and waits for those under way; what is left pending is picked up by the sweep of another process, or of its own once it is back. The events live in the collection `domainevents`, which removes a row 30 days after the event.

## For developers

1. Declare the type in `src/commons/services/domain-event/domain-event-catalogue.js` as `<resource>.<action>`, with the `related` keys it may carry (ids only: a key ends in `Id` or `Ids`).
2. Announce it where it happens:

   ```javascript
   const { publish } = require("../domain-event/domain-event-publisher");

   await publish({
     type: "bookable.created",
     tenantId,
     resource: { type: "bookable", id },
   });
   ```

`publish` records the event and returns. It never fails the calling operation: an event that cannot be recorded is logged and answered with `null`. An event the catalogue does not allow (an undeclared type, a `related` key the type does not name, a value that is no id) throws in tests and is logged in production. Subscriptions and delivery need no change.

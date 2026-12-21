# Production Deployment

For production environments, plan your setup around secure secrets, stable process management, and observability.

For a local or evaluation full stack (API + Admin UI + Storefront), see [getting-started.md](getting-started.md).

## Requirements

- A reachable MongoDB instance (`DB_URL`, `DB_NAME`)
- Strong secrets for `CRYPTO_SECRET`, `JWT_SECRET`, `JWT_REFRESH_SECRET`
- Public URLs for `FRONTEND_URL` (Admin UI) and `BACKEND_URL` (API) — used for redirects and callbacks
- SMTP or Microsoft Graph mail settings if email-based flows are used
- **Nextcloud** (`NEXTCLOUD_URL`, `NEXTCLOUD_USERNAME`, `NEXTCLOUD_PASSWORD`) if you use file uploads, attachments, or payment PDFs (receipts, invoices, cancellations) — see [nextcloud.md](nextcloud.md)
- A reverse proxy with TLS termination (e.g. Nginx, Traefik, cloud load balancer)

## Client applications (v4)

The Storefront and Admin UI are separate deployments — see [architecture.md](architecture.md).

| Client     | Env var(s)                                           | Value                                              |
| ---------- | ---------------------------------------------------- | -------------------------------------------------- |
| Admin UI   | `VUE_APP_SERVER_BASE_URL`                            | Public API URL (`BACKEND_URL`)                     |
| Storefront | `NUXT_API_BASE_URL`                                  | API URL reachable from the Storefront server (BFF) |
| Storefront | `NUXT_USER_BASE_URL` / `NUXT_PUBLIC_USER_BASE_URL`   | Public Storefront URL                              |
| Storefront | `NUXT_ADMIN_BASE_URL` / `NUXT_PUBLIC_ADMIN_BASE_URL` | Public Admin UI URL (optional)                     |
| Backend    | `FRONTEND_URL`                                       | Public **Admin UI** URL (not the Storefront)       |
| Backend    | `BACKEND_URL`                                        | Public API URL                                     |

Full wiring matrix and Compose notes: [getting-started.md](getting-started.md).

## Keycloak (SSO)

SSO is set up per instance in the Admin UI under „Instanz verwalten → Single Sign-On“, not in the environment. The tab shows the setup of the realm with the instance's values, checks the realm („Realm prüfen“) and gives both as text for the customer's IT („Als Text“). For the first setup, sign in locally as the instance owner from `INIT_ADMIN` / `INIT_ADMIN_SECRET`.

Keycloak 26.x; the tab names the minimum and the recommended version. An update of Keycloak can ask more of a realm set up before it, and SSO sign-in then fails: run „Realm prüfen“ after every update of Keycloak and set up what it finds as the tab shows.

Outside the tab, the backend needs to reach the Keycloak-URL entered there: it introspects Keycloak tokens with the API-Client, and „Realm prüfen“ calls Keycloak and the Storefront under the instance's Portal-URL from the backend. When every SSO sign-in fails, sign in locally and run „Realm prüfen“; the backend's log warns when Keycloak refuses tokens for a missing Audience mapper.

## Recommended environment settings

```bash
NODE_ENV=production
LOG_LEVEL=info
# Key of user_hash and actor_hash in the log, each instance its own
LOG_HASH_SECRET=<openssl rand -hex 32>
DISABLE_EMAIL_CHECK=false
PORT=8081
# The reverse proxy, the Storefront server and the BFF of the Admin UI, as the backend sees them
TRUSTED_PROXIES=10.0.1.5, 10.0.2.0/24
```

`TRUSTED_PROXIES` names the proxies whose `X-Forwarded-For` the backend believes: the servers of the Storefront and of the Admin UI's BFF, which name the visitor's address in it, and the reverse proxy in front of the backend. Without one of them the per-IP rate limits (sign-in, registration, customer uploads, …) count that server's address, and all visitors through it share one limit. Where the BFF reaches the backend through the reverse proxy, the proxy has to keep the BFF's `X-Forwarded-For`: Traefik keeps it only from the addresses in `forwardedHeaders.trustedIPs` of its entry point. See [docs/migrations/v4.3.1-upgrade.md](migrations/v4.3.1-upgrade.md).

`LOG_HASH_SECRET` is the key with which the log names a person as `user_hash` or `actor_hash` instead of the mail address; without it the log names no person and the backend writes an error line at boot. See [docs/migrations/v4.6-upgrade.md](migrations/v4.6-upgrade.md#persons-in-the-log-as-a-hash-log_hash_secret).

See `.env-example` for the full list of configuration options.

## Run with Node.js

1. Install production dependencies:

   ```bash
   npm ci --omit=dev
   ```

2. Start the backend:

   ```bash
   npm start
   ```

3. Use a process manager (e.g. `systemd` or PM2) so the service restarts automatically.

## Run with Docker (backend only)

Build and run with your environment file:

```bash
docker build -t smart-city-booking-backend .
docker run -d \
  --name smart-city-booking-backend \
  --restart unless-stopped \
  --env-file .env \
  -p 8081:8081 \
  smart-city-booking-backend
```

## Full stack with Docker Compose

An example Compose file runs MongoDB, this backend, the Admin UI, and the Storefront together:

```bash
cp docker-compose.full-stack.example.yml docker-compose.yml
cp .env.full-stack.example .env
# Edit secrets, then:
docker compose up -d --build
```

Details (ports, BFF networking, version pins): [getting-started.md](getting-started.md#path-b--docker-compose). Nextcloud is not part of the example Compose stack — configure it separately when needed.

### Before the server is reachable from the internet

The example is built for a workstation. It does not set up the server around it; that is assumed knowledge, and these are the prerequisites:

- **A firewall in front of the server**, at the hoster or in the network, that lets in only the reverse proxy's ports (usually 443) and SSH. The example publishes MongoDB (`27017`), the API (`8081`), the Admin UI (`8080`) and the Storefront (`3000`) on all interfaces, and Docker opens published ports past host firewalls such as ufw. A MongoDB reachable from the internet is found and emptied by automated attacks within days, login or not.
- **A reverse proxy with TLS** in front of the Admin UI, the API and the Storefront. Set `FRONTEND_URL`, `BACKEND_URL` and `NUXT_*_BASE_URL` to its HTTPS addresses.
- **Secrets of your own** in `.env`: `MONGO_ROOT_PASSWORD`, `CRYPTO_SECRET`, `JWT_SECRET`, `JWT_REFRESH_SECRET` and `INIT_ADMIN_SECRET`.

### Data and backups

MongoDB keeps its data in the Docker volume `mongodb_data`. `docker compose down` and `docker compose up -d` keep it; **`docker compose down -v` deletes it**, with every tenant and setting. The backend then starts on an empty database and only creates the init admin from `INIT_ADMIN` again.

Back up with `mongodump`, for example daily and before every update. The archive holds the bookings and the accounts: it is written readable for its owner only, and under a temporary name first, so a failed run leaves the last archive as it was:

```bash
f=booking-manager-$(date +%F).archive.gz
(umask 077; docker compose exec -T mongodb sh -c 'mongodump --quiet --archive --gzip -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db booking-manager' > "$f.tmp") && mv "$f.tmp" "$f" || rm -f "$f.tmp"
```

The dump reads one collection after the other while the backend keeps writing, so it is not a snapshot of a single moment. For the backup before an update, or whenever it has to be consistent, stop the backend first (`docker compose stop backend`) and start it again afterwards (`docker compose start backend`).

Restore with the backend stopped, so it writes nothing while the collections are replaced:

```bash
docker compose stop backend
docker compose exec -T mongodb sh -c 'mongorestore --quiet --archive --gzip --drop -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin' < booking-manager-2026-11-19.archive.gz
docker compose start backend
```

Keep the archives off the server, where only you can read them as well.

### Moving an existing installation to a MongoDB login

Earlier versions of the example ran MongoDB without a login. The `MONGO_INITDB_ROOT_*` variables only create the root account on an empty volume. On an existing one, MongoDB starts with the login switched on but without the account, and the account has to be created once:

1. Back up without the login options, the backend stopped: `docker compose stop backend`, then `(umask 077; docker compose exec -T mongodb mongodump --quiet --archive --gzip --db booking-manager > before-login.archive.gz)`.
2. Take over from the new example: in `docker-compose.yml` the `environment:` of `mongodb` and the `DB_URL` of `backend`; in `.env` `MONGO_ROOT_USERNAME` and `MONGO_ROOT_PASSWORD`.
3. `docker compose up -d`. MongoDB now requires a login, so the backend fails to connect until step 4.
4. Create the root account. Without an account MongoDB accepts this one command from inside the container:

   ```bash
   docker compose exec mongodb sh -c 'mongosh --quiet --eval "db.getSiblingDB(\"admin\").createUser({ user: process.env.MONGO_INITDB_ROOT_USERNAME, pwd: process.env.MONGO_INITDB_ROOT_PASSWORD, roles: [\"root\"] })"'
   ```

   MongoDB accepts it only while it has no account at all. If it answers `requires authentication`, the volume holds an account already, perhaps an attacker's: start on a fresh volume with `docker compose down -v` and `docker compose up -d mongodb`, then restore `before-login.archive.gz` as above, with the login options.

5. `docker compose up -d` (or `docker compose restart backend`), then check that the Admin UI shows your tenants.

A database that was emptied already is better started fresh: `docker compose down -v`, then `docker compose up -d`.

## Customer uploads: virus scan and storage

Proofs that bookers hand in (customer uploads) are scanned by clamd before they are stored. `CUSTOMER_UPLOAD_VIRUS_SCAN` sets how:

- `required` (the default, also for an unset or misspelt value): every file goes to clamd over TCP (INSTREAM). A virus refuses the file; no answer refuses it with `503 customer_upload_scanner_unavailable`, logged as „Virus scanner unavailable“.
- `off`: no file is scanned. Each is stored marked `notScanned`, the Admin UI says „Nicht auf Viren geprüft“ at the file and names the mode under „Instanz verwalten“.

`CLAMD_HOST` and `CLAMD_PORT` (default `3310`) name clamd, `CLAMD_TIMEOUT_MS` (default `30000`) how long clamd may stay silent during a scan - a timeout of inactivity, not a limit on the whole scan. Two setups work alike for the backend:

- **One clamd for several instances**, reached over a private network: `CLAMD_HOST` is its private address. INSTREAM has no login and no encryption, and the files are proofs of bookers, some of them sensitive: let clamd listen on the private interface only (`TCPAddr` in `clamd.conf`), let the firewall admit only the instances, and never publish the port. Raise `MaxThreads` for several instances scanning at once, and `CLAMD_TIMEOUT_MS` if the network is slow.
- **A clamd container beside the instance** where no private network reaches the shared one: `CLAMD_HOST` is the container's name in the stack's network, and again the port stays unpublished.

In either setup:

- `StreamMaxLength` in `clamd.conf` (clamd's default is 25 MB) must be above `CUSTOMER_UPLOAD_MAX_FILE_SIZE_MB`. clamd answers a larger stream with an error, and the backend refuses the file as unscanned (`503`), not as too large.
- Memory: clamd holds its signatures in memory, about 1 GB whatever the load. While it reloads them after an update it briefly needs about twice that (`ConcurrentDatabaseReload yes`, the default). With `ConcurrentDatabaseReload no` it stays at about 1 GB, but answers no scan during the reload; an upload in that minute is refused with `503`.
- freshclam keeps the signatures current; the official images run it beside clamd.

The files are stored encrypted (AES-256-GCM) with a key derived from `CRYPTO_SECRET`. Keep that secret off the server as well: without it a restored database and storage hold no readable proof, and `media-cli relocate` cannot verify them. A sensitive proof is deleted after its check and by the deletion deadline, and `media-cli relocate` deletes the copy at the old provider once the new one is verified; on S3, keep versioning and object lock off for the bucket, or the deleted files stay as older versions.

## Database migrations

Database migration scripts live in `migrations/scripts/`. Run them according to your deployment process when upgrading between versions. See [CHANGELOG.md](CHANGELOG.md) and [migrations/](migrations/) for breaking changes.

Pending migrations run at start-up under a MongoDB lock, so parallel processes run them once, and `GET /healthz/ready` answers `503` until they have succeeded in that process — route traffic by that probe. The cutover to the tenant supervision is described in [tenant-supervision-cutover.md](tenant-supervision-cutover.md).

## Scheduled rules

`RULE_ENGINE_ENABLED=true` starts the rule engine in every process that has it set. Unlike the migrations, the scheduled runs take no lock: with two processes, every rule runs twice. Set it on exactly one process, for example a dedicated worker, and leave it `false` on the others. On those, `POST /api/rules/:id/run` answers `409`, a dry run still works, so route manual runs to the process with the engine.

## Operations checklist

- Keep MongoDB data on persistent storage, and never run `docker compose down -v` on a stack whose data you need
- Keep MongoDB closed to the internet and require a login
- Back up the database regularly (`mongodump`) and keep the backups off the server
- Rotate secrets regularly
- Change default admin credentials after first login (`INIT_ADMIN`, `INIT_ADMIN_SECRET`)
- Back up the database before major version upgrades
- Enable the rule engine (`RULE_ENGINE_ENABLED`) on exactly one process
- With customer uploads on: clamd reachable only from the instances (`CLAMD_HOST`), its `StreamMaxLength` above `CUSTOMER_UPLOAD_MAX_FILE_SIZE_MB`, or `CUSTOMER_UPLOAD_VIRUS_SCAN=off` on purpose; `CRYPTO_SECRET` kept off the server

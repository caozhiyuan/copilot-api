# Cluster deployment

[Home](../../../README.md) · [Documentation](README.md) · [简体中文](../zh-CN/cluster.md)

Run two gateways of the same version behind NGINX. The [local example](../../examples/local-data-services/README.md) runs both gateways directly on Linux/WSL with PostgreSQL, Redis and NGINX in Docker. You can also deploy the gateways with the [native cluster image](docker.md#cluster-edition).

Single-node installations keep local configuration and SQLite and do not need either service. The example below shares credentials between replicas; omit `COPILOT_API_SHARED_OAUTH` if you use only API-key providers or intentionally manage separate OAuth accounts per node. Never let two nodes independently refresh the same rotating token.

<a id="environment"></a>

## 1. Choose the image and set the environment

Use the same shared settings on both replicas. The Docker example below needs addresses reachable from inside the containers. Host processes skip `COPILOT_API_IMAGE` and use the local example’s loopback URLs. Supply secrets through private environment files or a secret manager. Replace `<matching-release-tag>` with the version matching your migration checkout (not the old v2.11.0 tag after upgrading). Finish provisioning before starting the gateways.

```dotenv
COPILOT_API_IMAGE=ghcr.io/caozhiyuan/copilot-api:<matching-release-tag>-native-cluster
COPILOT_API_POSTGRES_URL=<private-postgresql-primary-url>
COPILOT_API_CONFIG_ENCRYPTION_KEY=<base64-encoded-32-byte-key>
COPILOT_API_REDIS_URL=<private-redis-url>
COPILOT_API_SHARED_OAUTH=1
TZ=Etc/UTC
```

PostgreSQL is the source of truth for gateway configuration, Client API Keys, usage, budgets, video settlement jobs, attachment links (per account and image hash), and session-to-account bindings. Bindings are not credentials. Redis shares RPM, TPM, concurrency limits, upstream cooldowns, config revision notifications, and a per-client-key authorization cache. With shared OAuth enabled, PostgreSQL also holds encrypted credentials and Redis coordinates refreshes. Neither backend alone supplies all of this state.

Use authenticated private connections and verified TLS across untrusted networks. Redis logical databases do not isolate Pub/Sub channels; do not use them to separate unrelated deployments. Give each gateway its own local data directory. Do not mount the same writable provider credential files into both gateways.

<a id="services"></a>

## 2. Prepare PostgreSQL and Redis

In the local example, `manage.sh up` starts PostgreSQL and Redis with persistent mounts. It does not initialize gateway schemas. The migration tools and both host processes use the addresses from `connection.env`, by default `127.0.0.1:55432` and `127.0.0.1:56379` respectively. Never publish the backends to the internet.

Use a dedicated database. Inject its PostgreSQL connection URL via your service's secret configuration; do not store the URL in Git, Compose examples, shell history, or logs. Use a separate gateway role with CONNECT on the database, USAGE on the `copilot_usage` schema, data access to its usage tables, read access to `schema_migrations`, and USAGE on its identity sequence. Use the schema owner (or an appropriately privileged deployment role) for migration and import. The usage pool is capped at 64 connections per instance. Runtime connections default to a 30-second statement timeout and a 5-second lock timeout. These limits do not apply to the offline migration and import commands.

Budget up to `64 + 4 + 4` connections per gateway for usage, configuration and OAuth. The example sets PostgreSQL's server-wide `max_connections=300`; five replicas can total 360 before other clients. Size for your load with room for migrations, monitoring and administration. Restart PostgreSQL after changing the setting and check `SHOW max_connections;`. Persist Redis state and use a no-eviction policy; bind mounts are not backups.

<a id="migration"></a>

## 3. Initialize the schemas and migrate existing data

**New installation:** create the schemas and seed a current configuration with a nonempty Admin API Key and at least one Client API Key. Skip the old SQLite history, binding, attachment and cooldown steps if you have no previous data. **Existing installation:** freeze config edits, drain requests, stop all old writers and credential refreshers, and secure backups before importing.

**Time zone.** New deployments can use `TZ=Etc/UTC` as shown above. For migrations, keep the original gateway’s time zone for the import process and every replica. For example, if the old gateway used Shanghai time, run `export TZ=Asia/Shanghai` before importing and set `TZ=Asia/Shanghai` on both gateway processes. If using an older Compose file, check that `services.copilot-api.environment` includes `TZ:` and add it if missing. Daily and monthly budgets use local midnight. Changing time zones can hide existing charges for the current period.

### Usage schema and optional SQLite import

From a checkout at the **same tag or commit** as the gateway you plan to run, use the Bun version required by that checkout and install the dependencies from its lockfile. Set `COPILOT_API_POSTGRES_URL` temporarily to the deployment role's URL. Run the migration once per deployment, not automatically on every gateway startup:

```sh
bun install --frozen-lockfile
bun scripts/usage-postgres/migrate.ts
```

For a new deployment without old usage history, skip import. To migrate existing history:

1. First ensure the old SQLite gateway has initialized the current schema. Record its Usage and Client API Key budget totals; drain and gracefully stop the writer. Take a consistent SQLite backup/snapshot. Do not copy a live main database file alone while WAL writes may still be pending.
2. Use the same time zone (`TZ`) as the old gateway when importing so previously uncheckpointed day/month quota charges end up in the same buckets.
3. Run the read-only SQLite import against the empty PostgreSQL usage tables:

   ```sh
   bun scripts/usage-postgres/import-sqlite.ts /path/to/copilot-api.sqlite
   ```

The import preserves usage event IDs and checks event, token, cost, quota, and job totals before committing. It restores quota totals for events already removed by retention, then adds charges not yet reflected in the SQLite ledger. It writes no changes to the SQLite snapshot. The exact same snapshot is safe to re-run as a no-op; importing another snapshot into that PostgreSQL database is not supported. Keep the original backup.

### Attachment links, session bindings and cooldowns

Stop **all** instances before upgrading. The matching migration installs schema v2 in place without rewriting v1 usage or its import marker. Grant the runtime role SELECT/INSERT/DELETE on the two new tables. **Before starting the upgraded gateway**, import the old SQLite state separately (also for existing v1 PostgreSQL deployments, where these two tables were local):

```sh
bun scripts/usage-postgres/import-state.ts /path/to/stopped-gateway.sqlite
```

Use one consistent authoritative SQLite snapshot. The state import does not require empty usage history, but does require empty target **state** tables. It is atomic, verifies counts, and can be repeated only with identical runtime state. It does not expose attachment URLs or OAuth tokens. If multiple local databases already diverged, reconcile bindings/links offline first; do not successively import different snapshots. Skip the state import **only** if deliberately starting fresh: an existing conversation can lose its account binding or attachment link, and old images may remain inline.

Existing SQLite cooldowns are not automatically copied to Redis. Before switching, drain requests and stop the old writers. In **each** old SQLite database check `SELECT MAX(retry_at_ms) FROM upstream_quota_cooldowns`; wait until that Unix time in milliseconds has passed (or the table is empty) before admitting traffic on Redis. Reverse switches also require draining active cooldowns; do not bypass an outstanding upstream quota reset.

Without `COPILOT_API_REDIS_URL`, cooldowns stay in local SQLite even if usage is in PostgreSQL. With only Redis, usage, bindings and attachments stay in SQLite. Changing either backend requires a restart. If configured Redis is unavailable, readiness reports the problem and requests that need a cooldown lookup cannot route; they do not fall back to local state or rebind an existing session.

### Seed configuration and client keys

By default each gateway uses its existing local `config.json`; no database is required. With the config PostgreSQL URL set, PostgreSQL **replaces the entire configuration document**. The gateway never seeds from, reads, updates or deletes local `config.json` in this mode. Its old contents are not merged back on restart.

Prepare a complete `/secure/config.json` containing the Admin API Key and intended Client API Keys; an empty client key list denies protected routes even on loopback. For an existing gateway, use a current, verified copy. Generate a 32-byte key with `openssl rand -base64 32` and inject it privately into the tooling and every replica. Do not log the key or put it in the configuration itself. If you lose it, the database backup alone cannot decrypt secrets.

```sh
bun scripts/config-postgres/seed.ts /secure/config.json
```

Run once with the provisioning role. The seed validates the file, creates `copilot_config.document` and `copilot_config.client_api_keys`, and refuses to overwrite existing data. Only the client bearer secret is encrypted in the separate key row; a database reader can see the keyed fingerprint, name, status, expiry, model allowlist and policies. Grant the gateway role CONNECT on the database, USAGE on `copilot_config`, SELECT/UPDATE on `document`, and SELECT/INSERT/UPDATE/DELETE on `client_api_keys`. All gateways must read the primary, not a read replica. A missing seed, wrong encryption key or unavailable database prevents startup. Retain the source file only as a protected backup.

### Upgrade an existing v2.11.0 cluster

This upgrade changes the Client API Key schema. Do not run old and new gateways against the same database. Skip this migration for a newly seeded database.

1. Block new ingress traffic and Console/config edits. Drain active requests and usage writes, then stop **every** old gateway and background credential refresher. Disable automatic restarts until the cutover is complete.
2. Take a consistent backup of the PostgreSQL database (including all gateway schemas), verify that it can be restored, and securely retain the existing configuration encryption key separately. Persist the database and Redis data on durable mounts; mounts alone are not backups. Do not generate a new encryption key for this migration.
3. From the matching new checkout after installing locked dependencies, use the database schema owner or an appropriately privileged deployment role and the original encryption key:

   ```sh
   bun scripts/config-postgres/migrate.ts
   ```

   The migration atomically adds indexed client key fingerprints and separates the keys from the document revision, preserving key IDs, encrypted bearer secrets, policies and existing usage records. Re-running after a successful migration is a no-op. If the command fails, keep all replicas stopped and verify the database state before retrying.
4. Switch back to the runtime role. Start only the upgraded gateway version; privately verify readiness, key authentication, model restrictions, rate limits and usage reconciliation before restoring ingress.

For rollback to v2.11.0, stop all upgraded writers and restore the verified pre-upgrade backup and original key into a compatible database. This is safe only before post-cutover writes; otherwise reconcile usage, settings, changed keys and rotated OAuth credentials before rollback. Do not connect the old binary directly to the migrated schema.

The experimental `encrypted_document` layout is incompatible. Seeding never migrates or drops existing data. Back up the old database and key, then seed a fresh database from a verified, current configuration file.

<a id="oauth"></a>

## 4. Provision shared OAuth before enabling it

For multiple gateway replicas you control, keep OAuth credentials in one PostgreSQL primary, **not** in a writable shared data directory. This option covers GitHub Copilot, Codex and xAI. Existing file-backed installations are unchanged unless explicitly enabled. This is not permission to share subscriptions outside their provider terms.

Skip this step and leave the flag unset for API-key-only deployments or separate per-node accounts. For shared OAuth, initialize the store once with a provisioning role. This does not automatically copy any account. The runtime role needs schema USAGE and table SELECT/UPDATE; seed and repair operations need the appropriate write grants.

```sh
bun scripts/oauth-postgres.ts init
```

Stop the old local credential refresher **before** importing. Prepare one private JSON document per account (not a whole config or account-store file). For Codex/xAI copy the existing account fields `accountId, accessToken, refreshToken, expiresAt` (millisecond epoch) and optional `alias`. For GitHub use `accountId, login, token` and optional `alias`; the gateway obtains the derived Copilot bearer itself. Restrict file permissions. Seed once per account:

```sh
bun scripts/oauth-postgres.ts seed codex /private/codex-account.json
bun scripts/oauth-postgres.ts seed xai /private/xai-account.json
bun scripts/oauth-postgres.ts seed github-copilot /private/copilot-account.json --scope github.com/copilot
```

GitHub scope is the lowercase enterprise hostname (default `github.com`) and app separated by `/`: `copilot` or `opencode`. Seed the scope that matches the replica configuration. Leave ordinary config, client API keys and provider selection in the shared configuration, not in this table. If multiple accounts exist, set `providers.<provider>.accountId` explicitly to select the default; do not rely on insertion order.

After provisioning, explicitly set the following on **every gateway replica**. Do not run an old local refresher for the same rotating token. Do not mount credential files as a fallback, or use `--show-token`; use the offline workflow for credential changes.

```dotenv
COPILOT_API_SHARED_OAUTH=1
```

<a id="ingress"></a>

## 5. Start the replicas and verify NGINX routing

Use the runtime database role and separate data directories. Start the first replica privately; reconcile daily token and cost totals and key budgets with the snapshot, send an isolated test request, and verify its usage, timing and cost survive a restart. Test every configured OAuth provider with an authorized account. Start and verify the second replica before routing clients.

### Run both gateways on the host

Follow the [host startup example](../../examples/local-data-services/README.md#start-two-gateways-on-the-host) in two terminals, binding to `127.0.0.1:4142` and `127.0.0.1:4143` with separate `--api-home` directories. Wait for both gateways to be ready before starting NGINX. Skip the Compose steps below.

### Run both gateways with Compose

Use database and Redis addresses reachable from inside each gateway container. Its own `127.0.0.1` points to the gateway itself. Prepare two private environment files with the shared variables above and `COPILOT_API_BIND=127.0.0.1`. Set `COPILOT_API_PORT` to `4142` and `4143` respectively, with distinct existing directories for `COPILOT_API_DATA_DIR`. Keep the internal port at 4141.

Shell variables take precedence over `--env-file`. After migration, start from a clean shell so host addresses, deployment credentials or a stale `TZ` cannot override the replica files.

```sh
docker compose --env-file /secure/gateway-a.env -p gateway-a up -d --wait &&
  curl --noproxy '*' --fail http://127.0.0.1:4142/health &&
  docker compose --env-file /secure/gateway-b.env -p gateway-b up -d --wait &&
  curl --noproxy '*' --fail http://127.0.0.1:4143/health
```

### Verify NGINX routing

The [NGINX example](../../examples/nginx-client-affinity.conf) listens on `127.0.0.1:4141` and proxies **all paths**, including `/console` and the admin API, to `127.0.0.1:4142` and `:4143`. The [two-node local example](../../examples/local-data-services/README.md#put-nginx-in-front-of-two-gateways) shows mounting it at `/etc/nginx/nginx.conf` (not `conf.d`) with Linux/WSL host networking. For separate hosts use the replicas' private addresses; run `nginx -t` before starting or reloading.

Keep this listener private. For public inference, use a separate HTTPS listener that explicitly allows only the routes you intend to serve. The template does not authenticate clients: the gateway validates keys. For affinity, send one key in `x-api-key`, `x-goog-api-key`, or `Authorization: Bearer` (in that order of precedence); never log the key or pass it in a URL. It selects a **replica, not an OAuth account**. A hot key stays on one replica while the pool is stable. SSE buffering is disabled and WebSocket upgrades are forwarded. Its 64 MiB request body limit does not raise gateway or provider limits.

- Hit each replica directly over the private network. Verify readiness and use a dedicated test Client API Key to check shared authentication, limits, and usage reconciliation. Revoke the test key and verify both replicas reject protected requests after the invalidation interval (see below).
- From the proxy, use temporary test keys to check that repeated requests with the same key reach the same healthy replica and that both replicas can receive traffic. Do not log the key itself. Check ordinary streaming and a WebSocket connection with the clients you use.
- Take one replica offline in a controlled test. A reconnect can be routed to a different replica and may require client-held context. NGINX does not move a live WebSocket or automatically replay a failed generation. Two gateways with one PostgreSQL and one Redis service are not full high availability.

Also verify `/health` on each replica, modify a test model mapping on one node and read it on the other. Mock upstream tests do not verify a subscription's entitlements.

<a id="operations"></a>

## 6. Operate the cluster

### Inspect and update shared configuration

The seed command creates one row in `copilot_config.document`. The JSONB column `settings` contains only [allowlisted fields](../../../packages/cluster/src/config/postgres-config-settings.ts), including model mappings, image limits and transport timeouts. Database readers can see model names, aliases and the full `upstreamTransport` and `contextManagement` objects, including future subfields. Keep credentials out of these settings. Missing settings return SQL NULL even if the gateway has a runtime default.

```sql
SELECT revision, created_at, updated_at,
       settings -> 'modelMappings' AS mappings,
       settings ->> 'responsesImageSoftLimit' AS image_limit,
       settings #>> '{upstreamTransport,headersTimeoutMs}' AS headers_timeout_ms
FROM copilot_config.document;
```

The gateway encrypts all remaining fields in `encrypted_secrets` with AES-256-GCM. These include the Admin Key, provider configurations, authentication settings, custom prompts and unknown top-level fields. Client keys and shared OAuth credentials keep their separate stores.

**Use SQL for inspection only.** The authentication tag covers both `settings` and `revision`. Direct edits to either invalidate the row. Save through the Console or `apply.ts` to advance the revision and `updated_at` together while preserving `created_at`.

Structured Web Console/admin endpoints manage client keys, provider settings and model mappings. General configuration still comes from the PostgreSQL primary before each new HTTP request; revision checks prevent conflicting general-config updates. Ordinary reads no longer load or decrypt every client key. Client key authorization looks up the presented key's fingerprint in Redis and, on a miss or cache failure, queries the indexed PostgreSQL record. Only key permissions/metadata (not the original bearer) are cached, for 3,600 seconds. A lookup that cannot be resolved fails closed. A cached credential does not guarantee that the request can proceed if PostgreSQL or Redis is needed for general config, usage, quotas or routing.

After a key edit or revocation commits, the gateway deletes the affected cache entries immediately and again after 5 seconds to catch concurrent stale fills. This is eventual invalidation, not strict instantaneous revocation. Concurrent requests may briefly use old permissions; if deletion fails or the process stops before the delayed delete, stale entries can remain until their TTL expires. Existing streams are not cancelled. For an urgent revocation where invalidation cannot be confirmed, stop ingress and all gateways; clear only the `copilot-api:client-key-auth:v1:` namespace on the configured Redis endpoint, or wait for existing 1-hour entries to expire, before admitting requests again. Never flush the entire shared Redis database.

To change the shared Admin API Key, sign in to the Web Console and open **Settings → Security** over HTTPS or a loopback address. Re-enter the current key and enter a new randomly generated key twice. Save the new key in your password manager before submitting. The old key stops authenticating new requests on every replica, and the Console signs out so you can sign in with the new one. Client API Keys and OAuth credentials are unchanged. If the Console cannot confirm the result, try signing in with the new key before submitting another rotation.

In the authenticated Web Console, **Advanced configuration → Visual** edits non-secret form fields (including image uploads and image limits). Save checks the PostgreSQL revision. Reload and reconcile on conflict. Raw JSON and credential fields are not exposed in shared mode.

The raw Console editor is disabled in this mode; it would reveal the entire decrypted document. For general-config operations, use a complete current desired document, omitting both `auth.apiKeyConfigs` and `auth.apiKeys`. View the current general-config revision with `bun scripts/config-postgres/apply.ts --show-revision`; apply via `bun scripts/config-postgres/apply.ts /secure/desired.json --revision N`. Ordinary apply preserves client keys and rejects documents containing key arrays. Reconcile any intervening configuration edits before applying. After a lost acknowledgement check the revision before retrying.

In shared mode, `GET` and `PUT /admin/api-keys/server-keys` return `apiKeys: []` and a blank admin key. Sending an `apiKeys` array, even an empty one, returns HTTP 409. Use `GET /admin/api-keys` to list keys, `PUT /admin/api-keys` to save one key and `DELETE /admin/api-keys/:id` to revoke one. Full replacement is available offline only.

To intentionally replace the complete Client API Key set offline, stop ingress and drain and stop every gateway, and prepare a verified current complete document including exactly one explicit key array (`auth.apiKeyConfigs` or legacy `auth.apiKeys`; an empty array revokes all client keys). Key edits no longer advance the general-config revision, so the revision check alone cannot prevent overwriting separately edited keys. Never run bulk replacement while gateways are active. Use the same Redis URL as the gateways if a cache is configured, and run:

```sh
bun scripts/config-postgres/apply.ts /secure/desired.json --revision N --replace-client-keys
```

The command waits for immediate and delayed cache invalidations. If the commit or invalidation outcome is uncertain, keep all replicas stopped, verify the database and clear only the client-key authorization cache namespace or wait for its entries to expire before restarting. A retry of an already committed replacement may not identify previously changed fingerprints. There is no plaintext export or automated key rotation.

### Revision notifications

Set `COPILOT_API_REDIS_URL` on each PG-backed gateway, and on the offline replacement tool when gateways use Redis. Use a protected Redis endpoint for this cluster (TLS across hosts). Only the numeric **committed revision** is published, never keys, credentials, settings or ciphertext. A subscriber immediately rereads the PG primary and advances its in-memory snapshot. It also rereads on subscription/reconnect to catch up after dropped messages. Duplicates do not roll back a node. This updates config data only: it does not rerun login, cancel streams or close live sockets. Redis notification failure does not roll back a PG write; new HTTP requests still read general config from PG. Key cache invalidation is separate from config revision notifications. Without Redis, idle nodes refresh their snapshot on the next request. Redis logical database numbers do not isolate channels. Separate unrelated clusters on different Redis instances; the fixed channel is `copilot-api:config:revision:v1`. Receiving a notification never authorizes a change to PG. Redis pub/sub is not a durable log; no AOF/RDB requirement for this notification alone.

Node-local CLI auth/provider commands, Desktop management and Web Console login/switch/delete for local accounts are not supported in PG mode. Startup settings, background timers, provider runtimes and connection pools may require a coordinated restart; a notification only refreshes configuration data.

<a id="recovery"></a>

## 7. Back up, recover and roll back

**Do not start a v1 gateway against v2:** it accepts only a single v1 migration row and will fail readiness. To roll back the binary, stop writers and restore an independently verified v1 backup into a separate database; reconcile all writes made after upgrading before resuming traffic.

There is no automatic fallback to SQLite for PostgreSQL-backed data. If the database becomes unavailable, pause traffic that depends on metering, recover PostgreSQL, and reconcile usage before resuming. Each new logical usage event has its own stable ID for PostgreSQL. Replaying the same event does not charge it twice, but this cannot deduplicate an upstream call that actually executes again with an unknown prior outcome and no upstream request ID. Writes are queued, so a database outage or process crash can still leave requests without a usage record. Switching to the old SQLite snapshot after PostgreSQL has new writes would drop that history and budget usage. Instead, keep a single instance on a compatible PostgreSQL schema or stop writes and plan a reconciled data rollback. There is no reverse import in this release.

**When services fail.** A fresh bearer can be read from PostgreSQL even if Redis is unavailable. Expired credentials require Redis for refresh; there is no unlocked or file fallback. Redis notifications only contain revision numbers. A commit is authoritative in PostgreSQL even if notification fails. Requests recheck the primary; a notification or reconnect also reloads cached account data. Losing PG stops credential resolution instead of trusting stale local state. Use an accurately synchronized clock on all replicas.

**Rotating tokens.** Codex and xAI persist refresh intent before contacting their provider. If the network or worker fails after the refresh may have started, the account is blocked rather than reusing a possibly consumed token. GitHub's ordinary non-rotating token exchange is retryable. A `pending: true` status can also mean an active refresh, so allow the operation to finish before diagnosing it as stuck:

```sh
bun scripts/oauth-postgres.ts status codex ACCOUNT_ID
# Stop/drain all refreshers; reauthorize the account separately. Supply the
# newly issued credential family, not the old file or a database backup.
bun scripts/oauth-postgres.ts repair codex /private/fresh-codex-account.json --revision N
```

Repair rejects stale revisions and replacement with the old rotating token. For GitHub include the original `--scope`. Restart replicas and recheck status and a request. Don't clear locks or edit ciphertext manually. If restoring a PG backup, ensure provider-side tokens have not rotated since the backup; reauthorize if uncertain. Do not switch back to old local credentials as a rollback.

Test restoration of PostgreSQL and its separately held key. Neither storage backend makes live WebSocket connections portable, and two gateways do not provide automatic database failover.

# Shared gateway configuration (PostgreSQL)

The gateway requires the [native cluster edition](docker.md#cluster-edition), even for one instance.

By default each gateway uses its existing local `config.json`; no database is required. With the config PostgreSQL URL set, PostgreSQL **replaces the entire configuration document**. The gateway never seeds from, reads, updates or deletes local `config.json` in this mode. Its old contents are not merged back on restart.

## Migrate deliberately

1. Stop config edits. Back up your current known-good file securely. Keep a single authoritative source for the migration, including a non-empty existing `auth.adminApiKey`. Configure client keys too: an empty list denies protected routes, even on loopback.
2. Create a private PostgreSQL database (a Docker container with a persistent data volume is sufficient). Use a TLS-protected primary when crossing hosts. Generate a random 32-byte base64 key, for example with `openssl rand -base64 32`. Load it as `COPILOT_API_CONFIG_ENCRYPTION_KEY` and load the primary connection string as `COPILOT_API_POSTGRES_URL` from your secret manager. Do not commit, log, or put them in a shared config document. Preserve the key separately from DB backups. Losing it makes the document unreadable.
3. From a matching repository checkout with Bun dependencies installed, run **once**: `bun scripts/config-postgres/seed.ts /secure/config.json`. This validates the file, creates `copilot_config.document` and `copilot_config.client_api_keys`, stores each client key in a separate row (only the bearer secret is encrypted so the authorized Console can still copy it; name, enabled state, expiry, model allowlist and policies are readable to the database role), and refuses to replace an existing row. Run as a provisioning role, not on every container startup.
4. [Migrate the usage schema and grant its runtime permissions](postgres-usage.md#migrate-and-import) in that same database. Grant the gateway role CONNECT on the database, USAGE on schema `copilot_config`, and SELECT/UPDATE on `copilot_config.document`, plus SELECT/INSERT/UPDATE/DELETE on `copilot_config.client_api_keys`. Start each gateway with the same key and the same primary database; do not point to a read replica. Keep the source file only as a protected backup. Both a wrong key and a missing database/seed prevent a successful startup.
5. Verify on **two** nodes: modify a mapping in the Console, check it on both; revoke a test client key, then check that the next protected request on each node returns 401. Production migration should not be inferred from a passing smoke test.

## Inspect shared settings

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

The experimental `encrypted_document` layout is incompatible. Seeding never migrates or drops existing data. Back up the old database and key, then seed a fresh database from a verified, current configuration file.

## What can change online?

Structured Web Console/admin endpoints manage client keys, provider settings and model mappings in shared configuration. Reads go to the primary **before authentication on every new HTTP request**. Each request uses one snapshot for authentication and routing; writers compare revisions and reject conflicting updates rather than overwriting another node. Reload after a conflict. An unavailable database causes 503; neither old keys nor the file are used. Existing streams are not cancelled by revocation. Each request adds a database round trip.

To change the shared Admin API Key, sign in to the Web Console and open **Settings → Security** over HTTPS or a loopback address. Re-enter the current key and enter a new randomly generated key twice. Save the new key in your password manager before submitting. The old key stops authenticating new requests on every replica, and the Console signs out so you can sign in with the new one. Client API Keys and OAuth credentials are unchanged. If the Console cannot confirm the result, try signing in with the new key before submitting another rotation.

In the authenticated Web Console, **Advanced configuration → Visual** edits non-secret form fields (including image uploads and image limits). Save checks the PostgreSQL revision. Reload and reconcile on conflict. Raw JSON and credential fields are not exposed in shared mode.

The raw Console editor is disabled in this mode; it would reveal the entire decrypted document. For full-document operations use **a complete current desired document**, not a stale local backup. See the current revision with `bun scripts/config-postgres/apply.ts --show-revision`; apply via `bun scripts/config-postgres/apply.ts /secure/desired.json --revision N`. Reconcile any intervening edits before applying. After a lost acknowledgement check the revision before retrying. There is no plaintext export or automated key rotation. To roll back, quiesce all nodes and explicitly switch back to an operator-verified file; it will not contain changes made after seeding.

## Optional immediate updates with Redis

Set `COPILOT_API_REDIS_URL` on each PG-backed gateway and, optionally, the provisioning/apply tool. Use a protected Redis endpoint for this cluster (TLS across hosts). Only the numeric **committed revision** is published, never keys, credentials, settings or ciphertext. A subscriber immediately rereads the PG primary and advances its in-memory snapshot. It also rereads on subscription/reconnect to catch up after dropped messages. Duplicates do not roll back a node. This updates config data only: it does not rerun login, cancel streams or close live sockets. Redis failure does not roll back a PG write or permit stale auth; new HTTP requests still read PG. Without Redis, idle nodes refresh their snapshot on the next request. Redis logical database numbers do not isolate channels. Separate unrelated clusters on different Redis instances; the fixed channel is `copilot-api:config:revision:v1`. Receiving a notification never authorizes a change to PG. Redis pub/sub is not a durable log; no AOF/RDB requirement for this notification alone.

## Scope

This is a configuration backend, not full HA. Local CLI auth/provider commands, Desktop management, and node-local account login/switch/delete via the Web Console are not supported in PG mode. The same primary holds usage and budget accounting, while WebSocket connections remain process-local; don't share credential files across running replicas. API-key providers do not need the OAuth store. To share GitHub Copilot, Codex or xAI credentials separately, opt into the [shared OAuth store](../shared-oauth.md). Process-level startup settings, existing background timers, provider runtimes and connection pools are not automatically rebuilt on every node. Coordinate reloads/restarts for those changes. PostgreSQL and the encryption key need separate backups; no DB high availability or automatic failover is installed.

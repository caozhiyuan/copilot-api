# PostgreSQL usage storage

The gateway requires the [native cluster edition](docker.md#cluster-edition), even for one instance.

SQLite remains the default. To put token usage events, accumulated Client API Key costs, and video settlement jobs in PostgreSQL, set `COPILOT_API_POSTGRES_URL` on the gateway. PostgreSQL also shares Copilot attachment links (per account and image hash) and OAuth session-to-account bindings (not OAuth tokens). The same URL also enables shared configuration: [seed the config and set its encryption key](postgres-config.md) before startup. Shared OAuth credentials remain opt-in. No Redis or second gateway instance is needed.

## Single-host pilot

Use a dedicated database. Inject its PostgreSQL connection URL via your service's secret configuration; do not store the URL in Git, Compose examples, shell history, or logs. Use a separate gateway role with CONNECT on the database, USAGE on the `copilot_usage` schema, data access to its usage tables, read access to `schema_migrations`, and USAGE on its identity sequence. Use the schema owner (or an appropriately privileged deployment role) for migration and import. The usage pool is capped at 64 connections per instance. Runtime connections default to a 30-second statement timeout and a 5-second lock timeout. These limits do not apply to the offline migration and import commands.

For a host-run gateway, this separate Compose file is one way to run PostgreSQL privately. Create `./pgdata` and store a strong password in `./secrets/pg_password` outside version control with restricted access. Start with `docker compose up -d`. Create the dedicated gateway role before running the gateway; do not use the image's initial superuser account for the gateway. See the [PostgreSQL image documentation](https://github.com/docker-library/docs/blob/master/postgres/README.md#docker-secrets) for the password file and data mount.

```yaml
services:
  usage-postgres:
    image: postgres:17
    command: ["postgres", "-c", "max_connections=300"]
    restart: unless-stopped
    environment:
      POSTGRES_DB: copilot-gateway
      POSTGRES_PASSWORD_FILE: /run/secrets/pg_password
    ports:
      - "127.0.0.1:55432:5432"
    volumes:
      - ./pgdata:/var/lib/postgresql/data
    secrets:
      - pg_password
secrets:
  pg_password:
    file: ./secrets/pg_password
```

The example explicitly sets PostgreSQL's server-wide `max_connections` to 300 via `command`. This is not the per-gateway pool limit. Adjust it for the number of gateways, their pool limits, database resources, and other clients, leaving room for administration and monitoring. For example, five gateways using PostgreSQL for usage, config, and OAuth have a combined pool ceiling of 360, so 300 cannot cover all pools at full capacity. Restart PostgreSQL after changing the setting and verify it with `SHOW max_connections;`.

Use localhost port 55432 in the locally run gateway's connection URL. If both services are containers on the same private Compose network, omit `ports` and use the database service name and port 5432 instead. Do not expose PostgreSQL publicly. A bind mount persists data across container recreation; it is neither a backup nor high availability. Make and test separate PostgreSQL backups.

## Migrate and import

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

Set the gateway's URL to the runtime role, start **one** instance, and check health, the Usage view, daily token/cost totals, and remaining budgets per Client API Key against the recorded values. Make one request with an isolated test key, then verify its event, timing, and cost show up and survive restart. Do not operate both the old SQLite writer and the new PostgreSQL writer during cutover.

## Shared runtime state and upgrade from v1

Stop **all** instances before upgrading. The matching migration installs schema v2 in place without rewriting v1 usage or its import marker. Grant the runtime role SELECT/INSERT/DELETE on the two new tables. **Before starting the upgraded gateway**, import the old SQLite state separately (also for existing v1 PostgreSQL deployments, where these two tables were local):

```sh
bun scripts/usage-postgres/import-state.ts /path/to/stopped-gateway.sqlite
```

Use one consistent authoritative SQLite snapshot. The state import does not require empty usage history, but does require empty target **state** tables. It is atomic, verifies counts, and can be repeated only with identical runtime state. It does not expose attachment URLs or OAuth tokens. If multiple local databases already diverged, reconcile bindings/links offline first; do not successively import different snapshots. Skip the state import **only** if deliberately starting fresh: an existing conversation can lose its account binding or attachment link, and old images may remain inline.

Set `COPILOT_API_REDIS_URL` on **every replica** to the same dedicated private Redis database to share upstream quota cooldowns. Unset means local SQLite cooldowns even when PG is configured (suitable only for a single node); Redis alone does not move usage, bindings or attachments out of SQLite. The two backend selections are independent and require restart. Do not publish Redis. Use persistent storage and no eviction. Redis stores temporary cooldowns, not credentials or URLs. An explicitly configured but unavailable Redis is reported by readiness and prevents routing when a cooldown lookup is required; it never consults a local fallback. An already bound OAuth session stays bound.

Existing SQLite cooldowns are not automatically copied to Redis. Before switching, drain requests and stop the old writers. In **each** old SQLite database check `SELECT MAX(retry_at_ms) FROM upstream_quota_cooldowns`; wait until that Unix time in milliseconds has passed (or the table is empty) before admitting traffic on Redis. Reverse switches also require draining active cooldowns; do not bypass an outstanding upstream quota reset.

## Failure and rollback

**Do not start a v1 gateway against v2:** it accepts only a single v1 migration row and will fail readiness. To roll back the binary, stop writers and restore an independently verified v1 backup into a separate database; reconcile all writes made after upgrading before resuming traffic.

There is no automatic fallback to SQLite for PostgreSQL-backed data. If the database becomes unavailable, pause traffic that depends on metering, recover PostgreSQL, and reconcile usage before resuming. Each new logical usage event has its own stable ID for PostgreSQL. Replaying the same event does not charge it twice, but this cannot deduplicate an upstream call that actually executes again with an unknown prior outcome and no upstream request ID. Writes are queued, so a database outage or process crash can still leave requests without a usage record. Switching to the old SQLite snapshot after PostgreSQL has new writes would drop that history and budget usage. Instead, keep a single instance on a compatible PostgreSQL schema or stop writes and plan a reconciled data rollback. There is no reverse import in this release.

This is a storage pilot, not full multi-instance budget enforcement or WebSocket failover. Rate-limit counters, request admission state, and active connections are not shared by selecting PostgreSQL. Keep the gateway single-instance until the separate shared-state and routing work is deployed and verified. Keep all future replicas in the same time zone.

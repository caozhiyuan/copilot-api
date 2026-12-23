import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"

import { createPostgresConfigStore } from "@copilot-api/runtime/config/postgres-config-store"
import postgres from "postgres"

import { migrateUsageDatabase } from "../scripts/usage-postgres/migrate"

const primary =
  process.env.COPILOT_API_TEST_POSTGRES_URL
  ?? process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL

async function withTestDatabase(
  task: (sql: postgres.Sql, url: string) => Promise<void>,
) {
  const maintenance = postgres(primary!, { max: 1, onnotice: () => {} })
  const name = "audit_migration_" + randomBytes(8).toString("hex")
  const target = new URL(primary!)
  target.pathname = "/" + name
  let sql: postgres.Sql | undefined
  let created = false
  try {
    await maintenance`CREATE DATABASE ${maintenance(name)}`
    created = true
    sql = postgres(target.href, { max: 1, onnotice: () => {} })
    await task(sql, target.href)
  } finally {
    await sql?.end()
    if (created) await maintenance`DROP DATABASE ${maintenance(name)}`
    await maintenance.end()
  }
}

const usageTables = [
  "api_key_quota_usage",
  "api_key_video_jobs",
  "copilot_chat_attachments",
  "oauth_session_accounts",
  "token_usage_events",
]
const configTables = ["client_api_keys", "document", "oauth_account"]

async function assertAuditColumns(
  sql: postgres.Sql,
  schema: string,
  tables: string[],
) {
  const rows = await sql<
    Array<{
      table_name: string
      column_name: string
      data_type: string
      is_nullable: string
    }>
  >`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = ${schema}
      AND column_name IN ('created_by', 'created_at', 'updated_by', 'updated_at', 'deleted')
    ORDER BY table_name, column_name
  `
  expect([...rows]).toEqual(
    tables.flatMap((table) =>
      [
        ["created_at", "timestamp with time zone"],
        ["created_by", "text"],
        ["deleted", "boolean"],
        ["updated_at", "timestamp with time zone"],
        ["updated_by", "text"],
      ].map(([name, type]) => ({
        table_name: table,
        column_name: name,
        data_type: type,
        is_nullable: "NO",
      })),
    ),
  )
}

test.skipIf(!primary)(
  "v3 upgrades populated v2 tables atomically without losing identities or business timestamps",
  async () => {
    await withTestDatabase(async (sql) => {
      await sql`CREATE SCHEMA copilot_usage`
      await sql`CREATE TABLE copilot_usage.schema_migrations (version INTEGER PRIMARY KEY, imported_snapshot TEXT)`
      for (const version of [1, 2]) {
        await sql.unsafe(
          await readFile(
            new URL(
              `../scripts/usage-postgres/schema-v${version}.sql`,
              import.meta.url,
            ),
            "utf8",
          ),
        )
        await sql`INSERT INTO copilot_usage.schema_migrations VALUES (${version}, ${"snapshot-" + version})`
      }
      // Exact pre-v3 configuration table shape, including natural constraints.
      await sql.unsafe(`
      CREATE SCHEMA copilot_config;
      CREATE TABLE copilot_config.document (
        singleton boolean PRIMARY KEY CHECK (singleton),
        revision bigint NOT NULL CHECK (revision > 0),
        settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
        encrypted_secrets text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        client_key_version smallint NOT NULL CHECK (client_key_version = 2)
      );
      CREATE TABLE copilot_config.client_api_keys (
        id text COLLATE "C" PRIMARY KEY, encrypted_key text NOT NULL,
        name text, enabled boolean, expires_at timestamptz, allowed_models text[],
        quota_period text, quota_amount numeric, quota_currency text,
        rpm bigint, tpm bigint, max_concurrency bigint, extra jsonb,
        key_fingerprint varchar(64) NOT NULL UNIQUE
      );
      CREATE TABLE copilot_config.oauth_account (
        provider text NOT NULL CHECK(provider IN ('github-copilot','codex','xai')),
        scope text NOT NULL, account_id text NOT NULL,
        revision integer NOT NULL CHECK(revision>0), ciphertext text NOT NULL, owner uuid,
        PRIMARY KEY(provider,scope,account_id)
      );
      INSERT INTO copilot_config.document VALUES (true, 7, '{}', 'fixture-document',
        '2025-01-01T01:00:00Z', '2025-01-02T02:00:00Z', 2);
      INSERT INTO copilot_config.client_api_keys (id, encrypted_key, key_fingerprint)
        VALUES ('key-id', 'fixture-key', 'fingerprint');
      INSERT INTO copilot_config.oauth_account (provider,scope,account_id,revision,ciphertext)
        VALUES ('codex','','fixture-account',4,'fixture-oauth');
      INSERT INTO copilot_usage.token_usage_events (usage_event_id, created_at_ms,
        created_at_utc, trace_id, source, endpoint, model, api_key_id, api_key_cost_nanos)
        VALUES ('00000000-0000-4000-8000-000000000001', 1735689600123,
         '2025-01-01T00:00:00.123Z','trace','provider','responses','fixture-model','key-id',42);
      INSERT INTO copilot_usage.api_key_quota_usage VALUES ('key-id','lifetime',0,42);
      INSERT INTO copilot_usage.api_key_video_jobs
        (provider_name,request_id,api_key_id,model,trace_id,session_id,settled)
        VALUES ('fixture-provider','request','key-id','fixture-model','trace','session',1);
      INSERT INTO copilot_usage.oauth_session_accounts VALUES ('codex','key-id','session','fixture-account');
      INSERT INTO copilot_usage.copilot_chat_attachments VALUES ('fixture-account','fixture-sha','old-url',1735689600456);
    `)
      expect(await migrateUsageDatabase(sql)).toBe(
        "Installed PostgreSQL usage schema version 3.",
      )
      expect(await migrateUsageDatabase(sql)).toBe(
        "PostgreSQL usage schema is already at version 3.",
      )
      expect([
        ...(await sql`SELECT version, imported_snapshot FROM copilot_usage.schema_migrations ORDER BY version`),
      ]).toEqual([
        { version: 1, imported_snapshot: "snapshot-1" },
        { version: 2, imported_snapshot: "snapshot-2" },
        { version: 3, imported_snapshot: null },
      ])
      await assertAuditColumns(sql, "copilot_config", configTables)
      await assertAuditColumns(sql, "copilot_usage", usageTables)
      for (const [schema, tables] of [
        ["copilot_config", configTables],
        ["copilot_usage", usageTables],
      ] as const) {
        for (const table of tables) {
          const rows =
            await sql`SELECT created_by, updated_by, deleted, created_at, updated_at
          FROM ${sql(schema + "." + table)}`
          expect(rows).toHaveLength(1)
          expect(rows[0]).toMatchObject({
            created_by: "system",
            updated_by: "system",
            deleted: false,
          })
          expect(rows[0]?.created_at).toBeInstanceOf(Date)
          expect(rows[0]?.updated_at).toBeInstanceOf(Date)
        }
      }
      const [document] =
        await sql`SELECT revision::int, encrypted_secrets, created_at, updated_at FROM copilot_config.document`
      expect(document).toEqual({
        revision: 7,
        encrypted_secrets: "fixture-document",
        created_at: new Date("2025-01-01T01:00:00Z"),
        updated_at: new Date("2025-01-02T02:00:00Z"),
      })
      expect(
        (
          await sql`SELECT created_at, updated_at, created_at_ms::text, api_key_cost_nanos::int FROM copilot_usage.token_usage_events`
        )[0],
      ).toEqual({
        created_at: new Date("2025-01-01T00:00:00.123Z"),
        updated_at: new Date("2025-01-01T00:00:00.123Z"),
        created_at_ms: "1735689600123",
        api_key_cost_nanos: 42,
      })
      expect(
        (
          await sql`SELECT updated_at, updated_at_ms::text FROM copilot_usage.copilot_chat_attachments`
        )[0],
      ).toEqual({
        updated_at: new Date("2025-01-01T00:00:00.456Z"),
        updated_at_ms: "1735689600456",
      })
      expect(
        (
          await sql`SELECT used_cost_nanos::int FROM copilot_usage.api_key_quota_usage`
        )[0]?.used_cost_nanos,
      ).toBe(42)
      expect(
        (
          await sql`SELECT revision, ciphertext, owner FROM copilot_config.oauth_account`
        )[0],
      ).toEqual({ revision: 4, ciphertext: "fixture-oauth", owner: null })
      // Old natural-key records survive and cannot conflict with a new active row.
      await sql`UPDATE copilot_config.client_api_keys SET deleted=true WHERE id='key-id'`
      await sql`INSERT INTO copilot_config.client_api_keys (id, encrypted_key, key_fingerprint)
      VALUES ('key-id','replacement','fingerprint')`
      await expect(sql`INSERT INTO copilot_config.client_api_keys (id,encrypted_key,key_fingerprint)
      VALUES ('other-id','duplicate','fingerprint')`).rejects.toThrow()
      expect(
        (
          await sql`SELECT count(*)::int AS count FROM copilot_config.client_api_keys`
        )[0]?.count,
      ).toBe(2)
      await sql`UPDATE copilot_usage.copilot_chat_attachments SET deleted=true`
      await sql`INSERT INTO copilot_usage.copilot_chat_attachments (account_key,image_sha256,attachment_url,updated_at_ms)
      VALUES ('fixture-account','fixture-sha','new-url',1735689600457)`
      expect([
        ...(await sql`SELECT attachment_url, deleted FROM copilot_usage.copilot_chat_attachments ORDER BY row_id`),
      ]).toEqual([
        { attachment_url: "old-url", deleted: true },
        { attachment_url: "new-url", deleted: false },
      ])
      // Global billing identities, including tombstones, still fence replay.
      await sql`UPDATE copilot_usage.token_usage_events SET deleted=true`
      await expect(sql`INSERT INTO copilot_usage.token_usage_events (usage_event_id, created_at_ms, created_at_utc, trace_id, source, endpoint, model)
      VALUES ('00000000-0000-4000-8000-000000000001',0,'fixture','trace','provider','responses','fixture-model')`).rejects.toThrow()
      expect(
        (
          await sql`SELECT count(*)::int AS count FROM copilot_usage.token_usage_events`
        )[0]?.count,
      ).toBe(1)
    })
  },
)

test.skipIf(!primary)(
  "v3 fresh schema works before or after config provisioning",
  async () => {
    for (const configFirst of [false, true]) {
      await withTestDatabase(async (sql, url) => {
        const config = createPostgresConfigStore(
          url,
          randomBytes(32).toString("base64"),
        )
        try {
          const provision = () =>
            config.provision({ auth: { adminApiKey: "fixture-admin" } })
          if (configFirst) await provision()
          await migrateUsageDatabase(sql)
          if (!configFirst) await provision()
          await assertAuditColumns(
            sql,
            "copilot_config",
            configTables.filter((table) => table !== "oauth_account"),
          )
          await assertAuditColumns(sql, "copilot_usage", usageTables)
          const snapshot = await config.read()
          expect(snapshot.revision).toBe(1)
          expect(snapshot.config.auth).toEqual({ adminApiKey: "fixture-admin" })
        } finally {
          await config.close()
        }
      })
    }
  },
)

test.skipIf(!primary)(
  "v3 refuses a legacy configuration without modifying either schema",
  async () => {
    await withTestDatabase(async (sql) => {
      await sql`CREATE SCHEMA copilot_usage`
      await sql`CREATE TABLE copilot_usage.schema_migrations (version INTEGER PRIMARY KEY, imported_snapshot TEXT)`
      for (const version of [1, 2]) {
        await sql.unsafe(
          await readFile(
            new URL(
              `../scripts/usage-postgres/schema-v${version}.sql`,
              import.meta.url,
            ),
            "utf8",
          ),
        )
        await sql`INSERT INTO copilot_usage.schema_migrations VALUES (${version}, 'legacy-snapshot')`
      }
      // A pre-fingerprint client key layout cannot be converted without the
      // proper old config/encryption data. Never drop or rewrite it on upgrade.
      await sql.unsafe(`
      CREATE SCHEMA copilot_config;
      CREATE TABLE copilot_config.document (
        singleton boolean PRIMARY KEY CHECK (singleton),
        revision bigint NOT NULL CHECK (revision > 0),
        settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
        encrypted_secrets text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE copilot_config.client_api_keys (
        id text COLLATE "C" PRIMARY KEY, encrypted_key text NOT NULL,
        name text, enabled boolean, expires_at timestamptz, allowed_models text[],
        quota_period text, quota_amount numeric, quota_currency text,
        rpm bigint, tpm bigint, max_concurrency bigint, extra jsonb
      );
      INSERT INTO copilot_config.document (singleton,revision,settings,encrypted_secrets)
        VALUES (true,4,'{}','legacy-document');
      INSERT INTO copilot_config.client_api_keys (id, encrypted_key) VALUES ('legacy-key-id','legacy-ciphertext');
      INSERT INTO copilot_usage.api_key_quota_usage VALUES ('legacy-key-id','lifetime',0,42);
    `)
      await expect(migrateUsageDatabase(sql)).rejects.toThrow(
        "Incompatible PostgreSQL configuration schema",
      )
      expect([
        ...(await sql`SELECT revision::int, encrypted_secrets FROM copilot_config.document`),
      ]).toEqual([{ revision: 4, encrypted_secrets: "legacy-document" }])
      // Even if the document layout is current, the missing fingerprint is
      // independently incompatible.
      await sql`ALTER TABLE copilot_config.document ADD COLUMN client_key_version smallint NOT NULL DEFAULT 2`
      await expect(migrateUsageDatabase(sql)).rejects.toThrow(
        "Incompatible PostgreSQL configuration schema",
      )
      expect([
        ...(await sql`SELECT id, encrypted_key FROM copilot_config.client_api_keys`),
      ]).toEqual([{ id: "legacy-key-id", encrypted_key: "legacy-ciphertext" }])
      expect([
        ...(await sql`SELECT period, used_cost_nanos::int FROM copilot_usage.api_key_quota_usage`),
      ]).toEqual([{ period: "lifetime", used_cost_nanos: 42 }])
      expect([
        ...(await sql`SELECT * FROM copilot_usage.schema_migrations ORDER BY version`),
      ]).toEqual([
        { version: 1, imported_snapshot: "legacy-snapshot" },
        { version: 2, imported_snapshot: "legacy-snapshot" },
      ])
      expect(
        (
          await sql`SELECT column_name FROM information_schema.columns
      WHERE table_schema IN ('copilot_config', 'copilot_usage') AND column_name='deleted'`
        ).length,
      ).toBe(0)
    })
  },
)

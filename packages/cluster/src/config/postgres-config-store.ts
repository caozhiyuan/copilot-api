import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto"
import {
  getExchangeRatePerUsd,
  normalizeExchangeRates,
  normalizeCurrencyCode,
} from "@copilot-api/core/currency"
import {
  toClientKeyListItem,
  type ClientKeyOptions,
  type ClientKeyOptionsQuery,
  type ClientKeyPage,
  type ClientKeyPageQuery,
  type GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"
import postgres from "postgres"
import { isDeepStrictEqual } from "node:util"
import {
  clientRecords,
  splitClientKeys,
  decodeClientKey,
  createClientKeysTable,
  writeClientRows,
  replaceClientRows,
  type KeyRow,
  type NormalizeClientKeyRecords,
} from "./postgres-client-api-keys"
import { configBinding, splitSettings } from "./postgres-config-settings"

export interface PostgresConfigSnapshot {
  revision: number
  config: Record<string, unknown>
}

export interface PostgresConfigStore {
  read(): Promise<PostgresConfigSnapshot>
  readIfChanged(revision?: number): Promise<PostgresConfigSnapshot | null>
  fingerprintClientKey(bearer: string): string
  lookupClientKey(fingerprint: string): Promise<GatewayApiKeyConfig | null>
  findActiveClientKey(id?: string): Promise<GatewayApiKeyConfig | null>
  hasClientKeys(): Promise<boolean>
  listClientKeys(): Promise<GatewayApiKeyConfig[]>
  listClientKeyOptions(query: ClientKeyOptionsQuery): Promise<ClientKeyOptions>
  listClientKeysPage(query: ClientKeyPageQuery): Promise<ClientKeyPage>
  listClientKeysByIds(ids: string[]): Promise<GatewayApiKeyConfig[]>
  upsertClientKey(
    record: GatewayApiKeyConfig,
    expectedConfigRevision: number,
  ): Promise<string[]>
  deleteClientKey(id: string, expectedConfigRevision: number): Promise<string[]>
  writeWithClientKeys(
    config: Record<string, unknown>,
    expectedVersion: number,
    records: unknown,
  ): Promise<{ revision: number; fingerprints: string[] }>
  write(
    config: Record<string, unknown>,
    expectedVersion: number,
  ): Promise<number>
  provision(config: Record<string, unknown>): Promise<void>
  close(): Promise<void>
}

export class PostgresConfigValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PostgresConfigValidationError"
  }
}

export class PostgresConfigConflictError extends Error {
  constructor() {
    super("PostgreSQL configuration changed; reload and retry")
    this.name = "PostgresConfigConflictError"
  }
}

export class PostgresConfigWriteOutcomeUnknownError extends Error {
  constructor() {
    super(
      "PostgreSQL configuration write outcome could not be confirmed; reload the current revision before retrying",
    )
    this.name = "PostgresConfigWriteOutcomeUnknownError"
  }
}

type ConfigRow = {
  revision: string
  settings: Record<string, unknown>
  encrypted_secrets: string
  client_key_version: number
}
const DEADLINE_MS = 5_000

function incompatibleSchema() {
  return new PostgresConfigValidationError(
    "Incompatible PostgreSQL configuration schema. Back up the database and run the matching scripts/usage-postgres/migrate.ts before starting the gateway. See the cluster upgrade guide for unsupported legacy formats.",
  )
}

function parseKey(value: string): Buffer {
  const key = Buffer.from(value, "base64")
  if (key.length !== 32 || key.toString("base64") !== value) {
    throw new Error(
      "PostgreSQL configuration encryption key must be a base64-encoded 32-byte key",
    )
  }
  return key
}

export function createPostgresConfigStore(
  url: string,
  encryptionKey: string,
  normalizeApiKeyRecords: NormalizeClientKeyRecords,
): PostgresConfigStore {
  if (
    !URL.canParse(url)
    || !["postgres:", "postgresql:"].includes(new URL(url).protocol)
  ) {
    throw new Error("Invalid PostgreSQL configuration URL")
  }
  const key = parseKey(encryptionKey)
  const fingerprintKey = Buffer.from(
    hkdfSync(
      "sha256",
      key,
      Buffer.alloc(0),
      "copilot-api:postgres-client-key-fingerprint:v1",
      32,
    ),
  )
  const fingerprint = (bearer: string) =>
    createHmac("sha256", fingerprintKey).update(bearer, "utf8").digest("hex")
  let sql: ReturnType<typeof postgres>
  try {
    sql = postgres(url, {
      max: 4,
      connect_timeout: 3,
      idle_timeout: 30,
      connection: {
        application_name: "copilot-api-config",
        statement_timeout: 3000,
        lock_timeout: 2000,
        idle_in_transaction_session_timeout: 3000,
      },
      onnotice: () => {},
    })
  } catch {
    throw new Error("Invalid PostgreSQL configuration connection options")
  }

  function seal(document: object, domain: string): string {
    const nonce = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    cipher.setAAD(Buffer.from(domain))
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(document), "utf8"),
      cipher.final(),
    ])
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
      "base64",
    )
  }

  function revisionOf(row: ConfigRow): number {
    const revision = Number(row.revision)
    if (!Number.isSafeInteger(revision) || revision < 1)
      throw new Error("Invalid PostgreSQL configuration revision")
    return revision
  }

  function unseal(ciphertext: string, domain: string): Record<string, unknown> {
    const bytes = Buffer.from(ciphertext, "base64")
    if (bytes.length <= 28)
      throw new Error("Invalid PostgreSQL configuration ciphertext")
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(domain))
    decipher.setAuthTag(bytes.subarray(12, 28))
    const value: unknown = JSON.parse(
      Buffer.concat([
        decipher.update(bytes.subarray(28)),
        decipher.final(),
      ]).toString("utf8"),
    )
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid PostgreSQL configuration document")
    }
    return value as Record<string, unknown>
  }

  function pack(config: Record<string, unknown>, revision: number) {
    if (splitClientKeys(config).hasKeys)
      throw new PostgresConfigValidationError(
        "Client keys must be managed separately",
      )
    const { settings, secrets } = splitSettings(config)
    const encrypted = seal(
      { config: secrets, clientKeyVersion: 2 },
      configBinding(revision, settings),
    )
    return { settings: JSON.stringify(settings), encrypted }
  }

  function unpack(row: ConfigRow) {
    const { config, clientKeyVersion } = unseal(
      row.encrypted_secrets,
      configBinding(revisionOf(row), row.settings),
    )
    if (clientKeyVersion !== 2 || row.client_key_version !== 2)
      throw incompatibleSchema()
    if (!config || typeof config !== "object" || Array.isArray(config))
      throw new Error("Invalid PostgreSQL configuration")
    const combined = { ...row.settings, ...config }
    if (splitClientKeys(combined).hasKeys)
      throw new Error("Unexpected client key configuration")
    return combined
  }

  function decodeKey(row: KeyRow): GatewayApiKeyConfig {
    const [record] = normalizeApiKeyRecords([
      decodeClientKey(row, unseal, fingerprint),
    ])
    if (!record) throw new Error("Invalid PostgreSQL client key")
    return record
  }

  function adminKey(config: Record<string, unknown>) {
    const auth = config.auth as Record<string, unknown> | undefined
    return typeof auth?.adminApiKey === "string" ? auth.adminApiKey.trim() : ""
  }

  function validateClientCurrency(
    currency: unknown,
    config: Record<string, unknown>,
    removing = false,
  ) {
    if (currency == null) return
    const code = normalizeCurrencyCode(currency)
    if (
      !code
      || getExchangeRatePerUsd(
        code,
        normalizeExchangeRates(config.exchangeRates),
      ) === undefined
    )
      throw new PostgresConfigValidationError(
        removing && code ?
          `Cannot remove currency '${code}' while it is used by an API key spending limit`
        : "API key spending limit uses an unconfigured currency",
      )
  }

  function validateKeyRecords(
    config: Record<string, unknown>,
    records: GatewayApiKeyConfig[],
  ) {
    const admin = adminKey(config)
    for (const record of records) {
      if (record.key === admin)
        throw new PostgresConfigValidationError(
          "Admin key matches a client key",
        )
      validateClientCurrency(record.quota?.currency, config)
    }
  }

  async function validateConfigChange(
    tx: postgres.TransactionSql,
    previous: Record<string, unknown>,
    config: Record<string, unknown>,
  ) {
    const admin = adminKey(config)
    if (admin && admin !== adminKey(previous)) {
      if (
        (
          await tx`SELECT 1 FROM copilot_config.client_api_keys WHERE NOT deleted AND key_fingerprint = ${fingerprint(admin)}`
        ).length
      )
        throw new PostgresConfigValidationError(
          "Admin key matches a client key",
        )
    }
    if (
      !isDeepStrictEqual(
        normalizeExchangeRates(previous.exchangeRates),
        normalizeExchangeRates(config.exchangeRates),
      )
    ) {
      const currencies = await tx<Array<{ quota_currency: string }>>`
        SELECT DISTINCT quota_currency FROM copilot_config.client_api_keys WHERE NOT deleted AND quota_currency IS NOT NULL`
      for (const row of currencies)
        validateClientCurrency(row.quota_currency, config, true)
    }
  }

  async function lockRevision(
    tx: postgres.TransactionSql,
    expectedVersion: number,
  ) {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
      throw new Error("Invalid PostgreSQL configuration revision")
    const [row] = await tx<ConfigRow[]>`
      SELECT revision::text, settings, encrypted_secrets, client_key_version
      FROM copilot_config.document
      WHERE singleton AND NOT deleted AND NOT pg_is_in_recovery() AND revision = ${expectedVersion}
      FOR UPDATE`
    if (!row) throw new PostgresConfigConflictError()
    return unpack(row)
  }

  async function updateDocument(
    tx: postgres.TransactionSql,
    config: Record<string, unknown>,
    expectedVersion: number,
  ) {
    const revision = expectedVersion + 1
    if (!Number.isSafeInteger(revision))
      throw new Error("Invalid PostgreSQL configuration revision")
    const { settings, encrypted } = pack(config, revision)
    await tx`UPDATE copilot_config.document SET revision = ${revision},
      settings = ${settings}::text::jsonb, encrypted_secrets = ${encrypted},
      updated_at = clock_timestamp(), updated_by = 'admin' WHERE singleton AND NOT deleted`
    return revision
  }

  async function run<T>(fn: () => Promise<T>, mutation = false): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error("PostgreSQL configuration operation timed out")),
          DEADLINE_MS,
        )
        timer.unref()
      })
      return await Promise.race([fn(), deadline])
    } catch (error) {
      if (
        error instanceof PostgresConfigConflictError
        || error instanceof PostgresConfigValidationError
      )
        throw error
      // Even a driver error can occur after COMMIT, before its reply. Do not
      // retry automatically; callers must read the authoritative revision.
      if (mutation) throw new PostgresConfigWriteOutcomeUnknownError()
      // Older schemas lack a required column such as deleted or client_key_version.
      if (error instanceof Error && "code" in error && error.code === "42703")
        throw incompatibleSchema()
      // Database errors and JSON parsing errors may contain credentials or plaintext.
      throw new Error(
        "PostgreSQL configuration unavailable; verify provisioning, connectivity and encryption key",
      )
    } finally {
      clearTimeout(timer)
    }
  }

  function readIfChanged(
    previous?: number,
  ): Promise<PostgresConfigSnapshot | null> {
    return run(async () => {
      if (
        previous !== undefined
        && (!Number.isSafeInteger(previous) || previous < 1)
      )
        throw new Error("Invalid PostgreSQL configuration revision")
      const [row] = await sql<ConfigRow[]>`
        SELECT revision::text, client_key_version,
          CASE WHEN revision IS DISTINCT FROM ${previous ?? null}::bigint THEN settings END AS settings,
          CASE WHEN revision IS DISTINCT FROM ${previous ?? null}::bigint THEN encrypted_secrets END AS encrypted_secrets
        FROM copilot_config.document WHERE singleton AND NOT deleted AND NOT pg_is_in_recovery()
      `
      if (!row) throw new Error("No PostgreSQL primary configuration")
      if (row.client_key_version !== 2) throw incompatibleSchema()
      const revision = revisionOf(row)
      if (revision === previous) return null
      return { revision, config: unpack(row) }
    })
  }

  return {
    readIfChanged,
    read: async () => {
      const snapshot = await readIfChanged()
      if (!snapshot) throw new Error("PostgreSQL configuration unavailable")
      return snapshot
    },
    fingerprintClientKey: fingerprint,
    lookupClientKey: (fp) =>
      run(async () => {
        if (!/^[a-f0-9]{64}$/.test(fp))
          throw new Error("Invalid client key fingerprint")
        // The sentinel document row distinguishes an absent key from an
        // unavailable or incompatible primary without aggregating the key set.
        const [result] = await sql<Array<{ row: KeyRow | null }>>`
          SELECT row_to_json(k) AS row FROM copilot_config.document d
          LEFT JOIN copilot_config.client_api_keys k ON NOT k.deleted AND k.key_fingerprint = ${fp}
          WHERE d.singleton AND NOT d.deleted AND d.client_key_version = 2 AND NOT pg_is_in_recovery()`
        if (!result) throw new Error("No PostgreSQL primary configuration")
        if (!result.row) return null
        if (result.row.key_fingerprint !== fp)
          throw new Error("Invalid indexed client key")
        return decodeKey(result.row)
      }),
    findActiveClientKey: (id) =>
      run(async () => {
        const [result] = await sql<Array<{ row: KeyRow | null }>>`
          SELECT (
            SELECT row_to_json(k) FROM copilot_config.client_api_keys k
            WHERE NOT deleted AND enabled IS NOT FALSE AND (expires_at IS NULL OR expires_at > now())
              ${id === undefined ? sql`` : sql`AND id = ${id}`}
            ORDER BY id LIMIT 1
          ) AS row
          FROM copilot_config.document
          WHERE singleton AND NOT deleted AND client_key_version = 2 AND NOT pg_is_in_recovery()`
        if (!result) throw new Error("No PostgreSQL primary configuration")
        return result.row ? decodeKey(result.row) : null
      }),
    hasClientKeys: () =>
      run(async () => {
        const [result] = await sql<Array<{ exists: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM copilot_config.client_api_keys WHERE NOT deleted AND key_fingerprint IS NOT NULL)
          FROM copilot_config.document WHERE singleton AND NOT deleted AND client_key_version = 2 AND NOT pg_is_in_recovery()`
        if (!result) throw new Error("No PostgreSQL primary configuration")
        return result.exists
      }),
    listClientKeys: () =>
      run(async () => {
        const rows = await sql<Array<{ row: KeyRow | null }>>`
          SELECT row_to_json(k) AS row FROM copilot_config.document d
          LEFT JOIN copilot_config.client_api_keys k ON NOT k.deleted
          WHERE d.singleton AND NOT d.deleted AND d.client_key_version = 2 AND NOT pg_is_in_recovery()
          ORDER BY k.id`
        if (!rows.length) throw new Error("No PostgreSQL primary configuration")
        return rows.flatMap(({ row }) => (row ? [decodeKey(row)] : []))
      }),
    listClientKeyOptions: ({ name, limit, activeOnly, after = "" }) =>
      run(async () => {
        const pattern = "%" + name.replace(/[!%_]/g, "!$&") + "%"
        const [result] = await sql<
          Array<{ rows: Array<{ id: string; name: string | null }> }>
        >`
          SELECT (SELECT COALESCE(json_agg(k ORDER BY k.id), '[]'::json)
            FROM (
              SELECT id, name FROM copilot_config.client_api_keys
              WHERE NOT deleted AND id > ${after}
                ${name ? sql`AND name ILIKE ${pattern} ESCAPE '!'` : sql``}
                ${activeOnly ? sql`AND enabled IS NOT FALSE AND (expires_at IS NULL OR expires_at > now())` : sql``}
              ORDER BY id LIMIT ${limit + 1}
            ) k) AS rows
          FROM copilot_config.document
          WHERE singleton AND NOT deleted AND client_key_version = 2 AND NOT pg_is_in_recovery()`
        if (!result) throw new Error("No PostgreSQL primary configuration")
        return {
          items: result.rows
            .slice(0, limit)
            .map(({ id, name }) => ({ id, name: name ?? undefined })),
          hasMore: result.rows.length > limit,
        }
      }),
    listClientKeysPage: ({ page, pageSize, name }) =>
      run(async () => {
        // Escaped substring search treats wildcard characters as literal text.
        const pattern = "%" + name.replace(/[!%_]/g, "!$&") + "%"
        const filter =
          name ?
            sql`WHERE NOT deleted AND name ILIKE ${pattern} ESCAPE '!'`
          : sql`WHERE NOT deleted`
        const [result] = await sql<
          Array<{ rows: KeyRow[]; total: string; currencies: string[] }>
        >`
          SELECT
            (SELECT count(*)::text FROM copilot_config.client_api_keys ${filter}) AS total,
            ARRAY(SELECT DISTINCT quota_currency FROM copilot_config.client_api_keys
                  WHERE NOT deleted AND quota_currency IS NOT NULL ORDER BY quota_currency) AS currencies,
            (SELECT COALESCE(json_agg(row_to_json(k) ORDER BY k.id), '[]'::json)
             FROM (
               SELECT * FROM copilot_config.client_api_keys ${filter}
               ORDER BY id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
             ) k) AS rows
          FROM copilot_config.document
          WHERE singleton AND NOT deleted AND client_key_version = 2 AND NOT pg_is_in_recovery()`
        if (!result) throw new Error("No PostgreSQL primary configuration")
        return {
          items: result.rows.map((row) => toClientKeyListItem(decodeKey(row))),
          total: Number(result.total),
          usedCurrencies: result.currencies,
        }
      }),
    listClientKeysByIds: (ids) =>
      run(async () => {
        const rows = await sql<Array<{ row: KeyRow | null }>>`
          SELECT row_to_json(k) AS row FROM copilot_config.document d
          LEFT JOIN copilot_config.client_api_keys k
            ON NOT k.deleted AND (${ids.length ? sql`k.id IN ${sql(ids)}` : sql`false`})
          WHERE d.singleton AND NOT d.deleted AND d.client_key_version = 2 AND NOT pg_is_in_recovery()
          ORDER BY k.id`
        if (!rows.length) throw new Error("No PostgreSQL primary configuration")
        return rows.flatMap(({ row }) => (row ? [decodeKey(row)] : []))
      }),
    upsertClientKey: (record, expectedVersion) =>
      run(
        () =>
          sql.begin(async (tx) => {
            const config = await lockRevision(tx, expectedVersion)
            const { records, validated } = clientRecords(
              [record],
              normalizeApiKeyRecords,
            )
            validateKeyRecords(config, validated)
            const [normalized] = validated
            if (!normalized)
              throw new PostgresConfigValidationError("Invalid client key")
            const fp = fingerprint(normalized.key)
            const matches = await tx<
              Array<{ id: string; key_fingerprint: string }>
            >`SELECT id, key_fingerprint FROM copilot_config.client_api_keys
              WHERE NOT deleted AND (id = ${normalized.id} OR key_fingerprint = ${fp})`
            if (matches.some((row) => row.id !== normalized.id))
              throw new PostgresConfigValidationError(
                "Client key already exists",
              )
            await writeClientRows(tx, records, seal, fingerprint)
            const old = matches[0]?.key_fingerprint
            return old ? [old, fp] : [fp]
          }),
        true,
      ),
    deleteClientKey: (id, expectedVersion) =>
      run(
        () =>
          sql.begin(async (tx) => {
            await lockRevision(tx, expectedVersion)
            const [deleted] = await tx<Array<{ key_fingerprint: string }>>`
          UPDATE copilot_config.client_api_keys
          SET deleted = true, updated_at = clock_timestamp(), updated_by = 'admin'
          WHERE NOT deleted AND id = ${id} RETURNING key_fingerprint`
            return deleted ? [deleted.key_fingerprint] : []
          }),
        true,
      ),
    write: (config, expectedVersion) =>
      run(
        () =>
          sql.begin(async (tx) => {
            const previous = await lockRevision(tx, expectedVersion)
            await validateConfigChange(tx, previous, config)
            return updateDocument(tx, config, expectedVersion)
          }),
        true,
      ),
    writeWithClientKeys: (config, expectedVersion, records) =>
      run(
        () =>
          sql.begin(async (tx) => {
            await lockRevision(tx, expectedVersion)
            const replacement = clientRecords(records, normalizeApiKeyRecords)
            validateKeyRecords(config, replacement.validated)
            const rows = await tx<
              KeyRow[]
            >`SELECT * FROM copilot_config.client_api_keys WHERE NOT deleted`
            const fingerprints = await replaceClientRows(
              tx,
              rows,
              replacement.records,
              seal,
              unseal,
              fingerprint,
            )
            const revision = await updateDocument(tx, config, expectedVersion)
            return { revision, fingerprints }
          }),
        true,
      ),
    provision: (config) =>
      run(async () => {
        await sql.begin(async (tx) => {
          // Serialize concurrent seed attempts, including first schema creation.
          await tx`SELECT pg_advisory_xact_lock(1223121005, 1)`
          await tx`CREATE SCHEMA IF NOT EXISTS copilot_config`
          await tx`
          CREATE TABLE IF NOT EXISTS copilot_config.document (
            singleton boolean PRIMARY KEY CHECK (singleton),
            revision bigint NOT NULL CHECK (revision > 0),
            settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
            encrypted_secrets text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            client_key_version smallint NOT NULL CHECK (client_key_version = 2),
            created_by text NOT NULL DEFAULT 'system',
            updated_by text NOT NULL DEFAULT 'system',
            deleted boolean NOT NULL DEFAULT false
          )
        `
          await createClientKeysTable(tx)
          if (
            (await tx`SELECT 1 FROM copilot_config.document WHERE singleton`)
              .length
          )
            throw new PostgresConfigConflictError()
          if (
            (await tx`SELECT 1 FROM copilot_config.client_api_keys LIMIT 1`)
              .length
          )
            throw new Error("Unexpected client key rows")
          const separated = splitClientKeys(config)
          await writeClientRows(
            tx,
            clientRecords(separated.records, normalizeApiKeyRecords).records,
            seal,
            fingerprint,
          )
          const { settings, encrypted } = pack(separated.config, 1)
          const inserted = await tx`
          INSERT INTO copilot_config.document (singleton, revision, settings, encrypted_secrets, client_key_version, created_by, updated_by)
          VALUES (true, 1, ${settings}::text::jsonb, ${encrypted}, 2, 'admin', 'admin')
          ON CONFLICT (singleton) DO NOTHING
          RETURNING revision
        `
          if (inserted.length !== 1) throw new PostgresConfigConflictError()
        })
      }, true),
    close: () => run(() => sql.end({ timeout: 2 })),
  }
}

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import postgres from "postgres"
import {
  assembleClientKeys,
  separateClientKeys,
  createClientKeysTable,
  type SplitDocument,
  type KeyRow,
  type NormalizeClientKeyRecords,
} from "./postgres-client-api-keys"
import {
  configBinding,
  mergeSettings,
  splitSettings,
} from "./postgres-config-settings"

export interface PostgresConfigSnapshot {
  revision: number
  config: Record<string, unknown>
}

export interface PostgresConfigStore {
  read(): Promise<PostgresConfigSnapshot>
  write(
    config: Record<string, unknown>,
    expectedVersion: number,
  ): Promise<number>
  provision(config: Record<string, unknown>): Promise<void>
  close(): Promise<void>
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
}
const DEADLINE_MS = 5_000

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

  function pack({ config, keyIds }: SplitDocument, revision: number) {
    const { settings, secrets } = splitSettings(config)
    const encrypted = seal(
      { config: secrets, keyIds },
      configBinding(revision, settings),
    )
    return { settings: JSON.stringify(settings), encrypted }
  }

  function unpack(row: ConfigRow, keyRows: KeyRow[]) {
    const { config, keyIds } = unseal(
      row.encrypted_secrets,
      configBinding(revisionOf(row), row.settings),
    ) as SplitDocument
    return assembleClientKeys(
      { config: mergeSettings(row.settings, config), keyIds },
      keyRows,
      unseal,
    )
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
      if (error instanceof PostgresConfigConflictError) throw error
      // Even a driver error can occur after COMMIT, before its reply. Do not
      // retry automatically; callers must read the authoritative revision.
      if (mutation) throw new PostgresConfigWriteOutcomeUnknownError()
      // Database errors and JSON parsing errors may contain credentials or plaintext.
      throw new Error(
        "PostgreSQL configuration unavailable; verify provisioning, connectivity and encryption key",
      )
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    read: () =>
      run(async () => {
        // One statement gives auth and routing the same committed MVCC snapshot.
        const [row] = await sql<Array<ConfigRow & { keys: KeyRow[] }>>`
          SELECT revision::text, settings, encrypted_secrets, COALESCE(
            (SELECT json_agg(k) FROM copilot_config.client_api_keys k), '[]'::json
          ) AS keys FROM copilot_config.document WHERE singleton AND NOT pg_is_in_recovery()
        `
        if (!row)
          throw new Error("Configuration not provisioned on PostgreSQL primary")
        return {
          revision: revisionOf(row),
          config: unpack(row, row.keys).config,
        }
      }),
    write: (config, expectedVersion) =>
      run(
        () =>
          sql.begin(async (tx) => {
            const revision = expectedVersion + 1
            if (!Number.isSafeInteger(revision) || expectedVersion < 1)
              throw new Error("Invalid PostgreSQL configuration revision")
            const [row] = await tx<ConfigRow[]>`
          SELECT revision::text, settings, encrypted_secrets FROM copilot_config.document
          WHERE singleton AND revision = ${expectedVersion} FOR UPDATE`
            if (!row) throw new PostgresConfigConflictError()
            const keys = await tx<
              KeyRow[]
            >`SELECT * FROM copilot_config.client_api_keys`
            const stored = await separateClientKeys(
              tx,
              config,
              unpack(row, keys).keys,
              seal,
              normalizeApiKeyRecords,
            )
            const { settings, encrypted } = pack(stored, revision)
            await tx`UPDATE copilot_config.document SET revision = ${revision},
              settings = ${settings}::text::jsonb, encrypted_secrets = ${encrypted},
              updated_at = clock_timestamp() WHERE singleton`
            return revision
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
            updated_at timestamptz NOT NULL DEFAULT now()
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
          const stored = await separateClientKeys(
            tx,
            config,
            new Map(),
            seal,
            normalizeApiKeyRecords,
          )
          const { settings, encrypted } = pack(stored, 1)
          const inserted = await tx`
          INSERT INTO copilot_config.document (singleton, revision, settings, encrypted_secrets)
          VALUES (true, 1, ${settings}::text::jsonb, ${encrypted})
          ON CONFLICT (singleton) DO NOTHING
          RETURNING revision
        `
          if (inserted.length !== 1) throw new PostgresConfigConflictError()
        })
      }, true),
    close: () => run(() => sql.end({ timeout: 2 })),
  }
}

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import postgres from "postgres"
import {
  assembleClientKeys,
  separateClientKeys,
  createClientKeysTable,
  type SplitDocument,
} from "./postgres-client-api-keys"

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
  migrateClientKeys(): Promise<number>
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

type ConfigRow = { revision: string; encrypted_document: string }
const V1 = "copilot-api:postgres-config:v1:"
const V2 = "copilot-api:postgres-config:v2:"
const splitPrefix = "v2:"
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

  type KeyRow = { id: string; encrypted_record: string }
  function unpack(row: ConfigRow, keyRows: KeyRow[]) {
    const revision = revisionOf(row)
    if (!row.encrypted_document.startsWith(splitPrefix))
      throw new Error("Client key migration required")
    const document = unseal(
      row.encrypted_document.slice(splitPrefix.length),
      V2 + revision,
    )
    return assembleClientKeys(document as SplitDocument, keyRows, unseal)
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
          SELECT revision::text, encrypted_document, COALESCE(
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
          SELECT revision::text, encrypted_document FROM copilot_config.document
          WHERE singleton AND revision = ${expectedVersion} FOR UPDATE`
            if (!row) throw new PostgresConfigConflictError()
            const keys = await tx<
              KeyRow[]
            >`SELECT id, encrypted_record FROM copilot_config.client_api_keys`
            const stored = await separateClientKeys(
              tx,
              config,
              revision,
              unpack(row, keys).keys,
              seal,
            )
            await tx`UPDATE copilot_config.document SET revision = ${revision},
          encrypted_document = ${splitPrefix + seal(stored, V2 + revision)} WHERE singleton`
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
            encrypted_document text NOT NULL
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
            1,
            new Map(),
            seal,
          )
          const inserted = await tx`
          INSERT INTO copilot_config.document (singleton, revision, encrypted_document)
          VALUES (true, 1, ${splitPrefix + seal(stored, V2 + 1)})
          ON CONFLICT (singleton) DO NOTHING
          RETURNING revision
        `
          if (inserted.length !== 1) throw new PostgresConfigConflictError()
        })
      }, true),
    migrateClientKeys: () =>
      run(
        () =>
          sql.begin(async (tx) => {
            await tx`SELECT pg_advisory_xact_lock(1223121005, 1)`
            const [row] = await tx<ConfigRow[]>`
        SELECT revision::text, encrypted_document FROM copilot_config.document WHERE singleton FOR UPDATE`
            if (!row) throw new Error("Configuration not provisioned")
            const prior = revisionOf(row)
            if (row.encrypted_document.startsWith(splitPrefix)) {
              const keys = await tx<
                KeyRow[]
              >`SELECT id, encrypted_record FROM copilot_config.client_api_keys`
              unpack(row, keys)
              return prior
            }
            const config = unseal(row.encrypted_document, V1 + prior)
            const revision = prior + 1
            if (!Number.isSafeInteger(revision))
              throw new Error("Invalid configuration revision")
            await createClientKeysTable(tx)
            if (
              (await tx`SELECT 1 FROM copilot_config.client_api_keys LIMIT 1`)
                .length
            )
              throw new Error("Unexpected client key rows")
            const stored = await separateClientKeys(
              tx,
              config,
              revision,
              new Map(),
              seal,
            )
            await tx`UPDATE copilot_config.document SET revision = ${revision},
        encrypted_document = ${splitPrefix + seal(stored, V2 + revision)} WHERE singleton`
            return revision
          }),
        true,
      ),
    close: () => run(() => sql.end({ timeout: 2 })),
  }
}

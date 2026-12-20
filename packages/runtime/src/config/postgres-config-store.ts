import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import postgres from "postgres"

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

type ConfigRow = { revision: string; encrypted_document: string }
const DOMAIN = "copilot-api:postgres-config:v1:"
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

  function seal(document: Record<string, unknown>, revision: number): string {
    const nonce = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    cipher.setAAD(Buffer.from(DOMAIN + revision))
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(document), "utf8"),
      cipher.final(),
    ])
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
      "base64",
    )
  }

  function unseal(row: ConfigRow): PostgresConfigSnapshot {
    const revision = Number(row.revision)
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error("Invalid PostgreSQL configuration revision")
    }
    const bytes = Buffer.from(row.encrypted_document, "base64")
    if (bytes.length <= 28)
      throw new Error("Invalid PostgreSQL configuration ciphertext")
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(DOMAIN + revision))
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
    return { revision, config: value as Record<string, unknown> }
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
        const [row] = await sql<ConfigRow[]>`
        SELECT revision::text, encrypted_document FROM copilot_config.document
        WHERE singleton = true AND NOT pg_is_in_recovery()
      `
        if (!row)
          throw new Error("Configuration not provisioned on PostgreSQL primary")
        return unseal(row)
      }),
    write: (config, expectedVersion) =>
      run(async () => {
        const revision = expectedVersion + 1
        if (!Number.isSafeInteger(revision) || expectedVersion < 1) {
          throw new Error("Invalid PostgreSQL configuration revision")
        }
        const updated = await sql`
        UPDATE copilot_config.document
        SET revision = ${revision}, encrypted_document = ${seal(config, revision)}
        WHERE singleton = true AND revision = ${expectedVersion}
        RETURNING revision
      `
        if (updated.length !== 1) throw new PostgresConfigConflictError()
        return revision
      }, true),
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
          const inserted = await tx`
          INSERT INTO copilot_config.document (singleton, revision, encrypted_document)
          VALUES (true, 1, ${seal(config, 1)})
          ON CONFLICT (singleton) DO NOTHING
          RETURNING revision
        `
          if (inserted.length !== 1) throw new PostgresConfigConflictError()
        })
      }, true),
    close: () => run(() => sql.end({ timeout: 2 })),
  }
}

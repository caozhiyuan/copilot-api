import { expect, test } from "bun:test"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import postgres from "postgres"

import { legacyApiKeyId } from "../src/config/api-key-config"
import {
  createPostgresConfigStore,
  PostgresConfigConflictError,
  PostgresConfigWriteOutcomeUnknownError,
} from "../src/config/postgres-config-store"

const testUrl = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL
const v1Domain = "copilot-api:postgres-config:v1:"

function encryptV1Fixture(
  config: Record<string, unknown>,
  key: string,
  revision: number,
): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(key, "base64"),
    nonce,
  )
  cipher.setAAD(Buffer.from(v1Domain + revision))
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(config), "utf8"),
    cipher.final(),
  ])
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
    "base64",
  )
}

function openFixtureDocument(
  encrypted: string,
  key: string,
  revision: number,
  domain = v1Domain,
): string {
  const bytes = Buffer.from(encrypted, "base64")
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(key, "base64"),
    bytes.subarray(0, 12),
  )
  decipher.setAAD(Buffer.from(domain + revision))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([
    decipher.update(bytes.subarray(28)),
    decipher.final(),
  ]).toString("utf8")
}

test("rejects invalid shared configuration settings without connecting", () => {
  expect(() => createPostgresConfigStore("", "")).toThrow("URL")
  expect(() =>
    createPostgresConfigStore("postgres://127.0.0.1/test", "invalid"),
  ).toThrow("32-byte")
})

test.skipIf(!testUrl)(
  "PostgreSQL configuration is encrypted, shared, revisioned and provisioned once",
  async () => {
    // Requires a disposable PG database server and database-creation rights.
    const testAdmin = postgres(testUrl!, { max: 1 })
    const database = "copilot_config_test_" + randomBytes(7).toString("hex")
    const databaseUrl = new URL(testUrl!)
    databaseUrl.pathname = "/" + database
    await testAdmin`CREATE DATABASE ${testAdmin(database)}`

    const url = databaseUrl.toString()
    const observer = postgres(url, { max: 1 })
    const key = randomBytes(32).toString("base64")
    const nodeA = createPostgresConfigStore(url, key)
    const nodeB = createPostgresConfigStore(url, key)
    const wrongKey = createPostgresConfigStore(
      url,
      randomBytes(32).toString("base64"),
    )
    const config = {
      auth: {
        adminApiKey: "fixture-admin",
        apiKeyConfigs: [{ id: "a", key: "fixture-client" }],
      },
    }
    try {
      await expect(nodeA.read()).rejects.toThrow("configuration unavailable")
      await nodeA.provision(config)
      expect(await nodeA.read()).toEqual({ config, revision: 1 })
      expect(await nodeB.read()).toEqual({ config, revision: 1 })
      await expect(nodeB.provision({})).rejects.toBeInstanceOf(
        PostgresConfigConflictError,
      )
      await expect(wrongKey.read()).rejects.toThrow("configuration unavailable")
      const [row] =
        await observer`SELECT encrypted_document FROM copilot_config.document`
      expect(row.encrypted_document).not.toContain("fixture-admin")
      expect(
        Buffer.from(String(row.encrypted_document), "base64").includes(
          "fixture-client",
        ),
      ).toBe(false)

      const writes = await Promise.allSettled([
        nodeA.write(config, 1),
        nodeB.write({ auth: { adminApiKey: "fixture-new" } }, 1),
      ])
      expect(
        writes.filter((write) => write.status === "fulfilled"),
      ).toHaveLength(1)
      const failed = writes.find((write) => write.status === "rejected")
      expect(failed?.reason).toBeInstanceOf(PostgresConfigConflictError)
      const current = await nodeA.read()
      expect(current.revision).toBe(2)
      expect(await nodeB.read()).toEqual(current)
      await expect(nodeB.write({}, 1)).rejects.toBeInstanceOf(
        PostgresConfigConflictError,
      )

      await observer.begin(async (tx) => {
        await tx`SELECT revision FROM copilot_config.document FOR UPDATE`
        await expect(nodeB.write(config, 2)).rejects.toBeInstanceOf(
          PostgresConfigWriteOutcomeUnknownError,
        )
      })
      expect(await nodeA.read()).toEqual(current)

      // The authenticated revision prevents accepting a mismatched committed row.
      await observer`UPDATE copilot_config.document SET revision = revision + 1`
      await expect(nodeA.read()).rejects.toThrow("configuration unavailable")
    } finally {
      await Promise.allSettled([
        observer.end(),
        nodeA.close(),
        nodeB.close(),
        wrongKey.close(),
      ])
      await testAdmin`DROP DATABASE ${testAdmin(database)}`
      await testAdmin.end()
    }
  },
  20_000,
)

test.skipIf(!testUrl)(
  "PostgreSQL migrates v1 keys once to independent encrypted rows without changing their policies",
  async () => {
    const admin = postgres(testUrl!, { max: 1 })
    const database = "copilot_config_test_" + randomBytes(7).toString("hex")
    const databaseUrl = new URL(testUrl!)
    databaseUrl.pathname = "/" + database
    await admin`CREATE DATABASE ${admin(database)}`

    const url = databaseUrl.href
    const observer = postgres(url, { max: 1 })
    const key = randomBytes(32).toString("base64")
    const nodeA = createPostgresConfigStore(url, key)
    const nodeB = createPostgresConfigStore(url, key)
    const firstKey = {
      id: "first",
      key: "fixture-first-client-key",
      enabled: true,
      allowedModels: ["gpt-*"],
      quota: { period: "month", amount: 100, futureQuotaOption: "keep" },
      futurePolicyOption: { retain: true },
      rateLimit: { rpm: 6, tpm: 600, maxConcurrency: 2 },
    }
    const secondKey = {
      id: "second",
      key: "fixture-second-client-key",
      enabled: false,
      allowedModels: [],
    }
    const config = {
      auth: {
        adminApiKey: "fixture-admin",
        apiKeyConfigs: [secondKey, firstKey],
      },
      modelMappings: { alias: "gpt-5-mini" },
    }
    try {
      await observer`CREATE SCHEMA copilot_config`
      await observer`
        CREATE TABLE copilot_config.document (
          singleton boolean PRIMARY KEY CHECK (singleton),
          revision bigint NOT NULL CHECK (revision > 0),
          encrypted_document text NOT NULL
        )
      `
      await observer`
        INSERT INTO copilot_config.document (singleton, revision, encrypted_document)
        VALUES (true, 7, ${encryptV1Fixture(config, key, 7)})
      `
      await expect(nodeB.read()).rejects.toThrow("configuration unavailable")

      // A failing final revision update must not publish migrated key rows.
      await observer`
        ALTER TABLE copilot_config.document
        ADD CONSTRAINT fixture_hold_v1 CHECK (revision = 7)
      `
      await expect(nodeA.migrateClientKeys()).rejects.toBeInstanceOf(
        PostgresConfigWriteOutcomeUnknownError,
      )
      await expect(nodeB.read()).rejects.toThrow("configuration unavailable")
      const [legacy] = await observer<
        {
          revision: number
          encrypted_document: string
        }[]
      >`SELECT revision::int, encrypted_document FROM copilot_config.document`
      expect(legacy.revision).toBe(7)
      expect(openFixtureDocument(legacy.encrypted_document, key, 7)).toBe(
        JSON.stringify(config),
      )
      const [table] = await observer<{ name: string | null }[]>`
        SELECT to_regclass('copilot_config.client_api_keys')::text AS name
      `
      if (table.name !== null) {
        expect(
          await observer`SELECT id FROM copilot_config.client_api_keys`,
        ).toHaveLength(0)
      }
      await observer`
        ALTER TABLE copilot_config.document DROP CONSTRAINT fixture_hold_v1
      `

      expect(await nodeA.migrateClientKeys()).toBe(8)
      expect(await nodeB.migrateClientKeys()).toBe(8)
      expect(await nodeB.read()).toEqual({ config, revision: 8 })

      const [document] = await observer<{ encrypted_document: string }[]>`
        SELECT encrypted_document FROM copilot_config.document
      `
      // A v1 gateway cannot authenticate a v2 document and must fail closed.
      expect(() =>
        openFixtureDocument(document.encrypted_document, key, 8),
      ).toThrow()

      // The decrypted config document contains references, not a second copy
      // of key material or its policy. The admin key remains in that document.
      const envelope = JSON.parse(
        openFixtureDocument(
          document.encrypted_document.slice("v2:".length),
          key,
          8,
          "copilot-api:postgres-config:v2:",
        ),
      ) as { config: Record<string, unknown>; keyRefs: unknown[] }
      expect(envelope.config).toEqual({
        auth: { adminApiKey: config.auth.adminApiKey },
        modelMappings: config.modelMappings,
      })
      expect(envelope.keyRefs).toEqual([
        ["second", 8],
        ["first", 8],
      ])

      const rows = await observer<{ id: string; encrypted_record: string }[]>`
        SELECT id, encrypted_record FROM copilot_config.client_api_keys ORDER BY id
      `
      expect(rows.map(({ id }) => id)).toEqual(["first", "second"])
      expect(rows[0].encrypted_record).not.toBe(rows[1].encrypted_record)
      for (const { encrypted_record } of rows) {
        const bytes = Buffer.from(encrypted_record, "base64")
        expect(bytes.includes(firstKey.key)).toBe(false)
        expect(bytes.includes(secondKey.key)).toBe(false)
      }

      const mappingsUpdated = { ...config, modelMappings: { alias: "gpt-5" } }
      expect(await nodeA.write(mappingsUpdated, 8)).toBe(9)
      expect(
        await observer`
        SELECT id, encrypted_record FROM copilot_config.client_api_keys ORDER BY id
      `,
      ).toEqual(rows)

      const updated = {
        ...mappingsUpdated,
        auth: { ...config.auth, apiKeyConfigs: [firstKey] },
      }
      expect(await nodeA.write(updated, 9)).toBe(10)
      expect(await nodeB.read()).toEqual({ config: updated, revision: 10 })
      const remaining = await observer<{ id: string }[]>`
        SELECT id FROM copilot_config.client_api_keys ORDER BY id
      `
      expect(remaining.map(({ id }) => id)).toEqual(["first"])

      const apiKeys = ["fixture-legacy-client-key"]
      await observer`TRUNCATE copilot_config.client_api_keys`
      await observer`
        UPDATE copilot_config.document SET revision = 11,
        encrypted_document = ${encryptV1Fixture({ auth: { apiKeys } }, key, 11)}
      `
      expect(await nodeA.migrateClientKeys()).toBe(12)
      const legacyId = legacyApiKeyId(apiKeys[0])
      expect(await nodeB.read()).toEqual({
        config: {
          auth: { apiKeyConfigs: [{ id: legacyId, key: apiKeys[0] }] },
        },
        revision: 12,
      })

      expect(
        await nodeA.write({ auth: { apiKeys, apiKeyConfigs: [] } }, 12),
      ).toBe(13)
      expect(await nodeB.read()).toEqual({
        config: { auth: { apiKeyConfigs: [] } },
        revision: 13,
      })
      expect(
        await observer`SELECT id FROM copilot_config.client_api_keys`,
      ).toHaveLength(0)
    } finally {
      await Promise.allSettled([observer.end(), nodeA.close(), nodeB.close()])
      await admin`DROP DATABASE ${admin(database)}`
      await admin.end()
    }
  },
  20_000,
)

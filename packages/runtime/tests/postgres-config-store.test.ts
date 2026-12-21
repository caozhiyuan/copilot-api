import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import postgres from "postgres"

import { legacyApiKeyId } from "../src/config/api-key-config"
import {
  createPostgresConfigStore,
  PostgresConfigConflictError,
  PostgresConfigWriteOutcomeUnknownError,
} from "../src/config/postgres-config-store"

const testUrl = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL
test("rejects invalid shared configuration settings without connecting", () => {
  expect(() => createPostgresConfigStore("", "")).toThrow("URL")
  expect(() =>
    createPostgresConfigStore("postgres://127.0.0.1/test", "invalid"),
  ).toThrow("32-byte")
})

test.skipIf(!testUrl)(
  "PostgreSQL settings are queryable, authenticated, revisioned and provisioned once",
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
    const settings = {
      modelMappings: { longAlias: ["p/first", "p/second"], x: "third" },
      responsesImageSoftLimit: 45,
      upstreamTransport: { headersTimeoutMs: 60_000 },
    }
    const config = {
      ...settings,
      upstreamTransport: {
        ...settings.upstreamTransport,
        futureToken: "fixture-token",
      },
      providers: {
        p: { apiKey: "fixture-provider", apiKeys: ["fixture-secondary"] },
      },
      anthropicApiKey: "fixture-anthropic",
      unknown: { credential: "fixture-secret" },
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
      const [row] = await observer`
        SELECT settings, encrypted_secrets, created_at, updated_at FROM copilot_config.document`
      expect(row.settings).toEqual(settings)
      expect(row.encrypted_secrets).toBeString()
      expect(
        Buffer.from(String(row.encrypted_secrets), "base64").includes(
          "fixture-",
        ),
      ).toBe(false)
      expect(row.created_at).toBeInstanceOf(Date)
      expect(row.updated_at).toEqual(row.created_at)

      const changed = { ...config, responsesImageSoftLimit: 32 }
      const writes = await Promise.allSettled([
        nodeA.write(changed, 1),
        nodeB.write({ ...changed, auth: { adminApiKey: "fixture-new" } }, 1),
      ])
      expect(
        writes.filter((write) => write.status === "fulfilled"),
      ).toHaveLength(1)
      const failed = writes.find((write) => write.status === "rejected")
      expect(failed?.reason).toBeInstanceOf(PostgresConfigConflictError)
      const current = await nodeA.read()
      expect(current.revision).toBe(2)
      expect(current.config).toEqual(
        writes[0].status === "fulfilled" ?
          changed
        : { ...changed, auth: { adminApiKey: "fixture-new" } },
      )
      const [updated] = await observer`
        SELECT settings, created_at, updated_at > created_at AS modified FROM copilot_config.document`
      expect(updated.settings).toEqual({
        ...settings,
        responsesImageSoftLimit: 32,
      })
      expect(updated.created_at).toEqual(row.created_at)
      expect(updated.modified).toBe(true)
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

      await observer`UPDATE copilot_config.document SET settings = jsonb_set(settings, '{responsesImageSoftLimit}', '99')`
      await expect(nodeA.read()).rejects.toThrow("configuration unavailable")
      await expect(nodeB.write(config, 2)).rejects.toBeInstanceOf(
        PostgresConfigWriteOutcomeUnknownError,
      )
      await observer`UPDATE copilot_config.document SET settings = jsonb_set(settings, '{responsesImageSoftLimit}', '32')`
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
  "stores typed policies independently and encrypts only the copyable bearer secret",
  async () => {
    const admin = postgres(testUrl!, { max: 1 })
    const database = "copilot_keys_test_" + randomBytes(7).toString("hex")
    const url = new URL(testUrl!)
    url.pathname = "/" + database
    await admin`CREATE DATABASE ${admin(database)}`
    const observer = postgres(url.href, { max: 1 })
    const store = createPostgresConfigStore(
      url.href,
      randomBytes(32).toString("base64"),
    )
    const first = {
      id: "first",
      key: "fixture-first-client-key",
      name: "Example",
      enabled: false,
      expiresAt: "2030-02-01T00:00:00.000Z",
      allowedModels: [],
      quota: { period: "month", amount: 0, currency: "USD", future: true },
      rateLimit: { rpm: 6, tpm: 600, maxConcurrency: 2, future: true },
      futureOption: { retain: true },
    }
    const second = { id: "second", key: "fixture-second-client-key" }
    const config = { auth: { apiKeyConfigs: [second, first] } }
    try {
      await store.provision(config)
      expect(await store.read()).toEqual({ config, revision: 1 })
      const rows = () =>
        observer<
          Array<{ encrypted_key: string }>
        >`SELECT *, xmin::text AS last_write FROM copilot_config.client_api_keys ORDER BY id`
      const before = await rows()
      expect(before[0]).toMatchObject({
        id: "first",
        name: first.name,
        enabled: false,
        expires_at: new Date(first.expiresAt),
        allowed_models: [],
        quota_period: "month",
        quota_amount: "0",
        quota_currency: "USD",
        rpm: "6",
        tpm: "600",
        max_concurrency: "2",
        extra: {
          quota: { future: true },
          rateLimit: { future: true },
          futureOption: first.futureOption,
        },
      })
      expect(before[1]).toMatchObject({
        id: "second",
        name: null,
        enabled: null,
        expires_at: null,
        allowed_models: null,
        quota_period: null,
        quota_amount: null,
        quota_currency: null,
        rpm: null,
        tpm: null,
        max_concurrency: null,
        extra: null,
      })
      expect(JSON.stringify(before)).not.toContain(first.key)
      expect(JSON.stringify(before)).not.toContain(second.key)
      expect(before[0].encrypted_key).toBeString()
      expect(before[0]).not.toHaveProperty("encrypted_record")

      // A non-key config edit and reordering must not rewrite unchanged rows.
      const reordered = { other: 1, auth: { apiKeyConfigs: [first, second] } }
      expect(await store.write(reordered, 1)).toBe(2)
      expect(await store.read()).toEqual({ config: reordered, revision: 2 })
      expect(await rows()).toEqual(before)
      const changed = {
        auth: { apiKeyConfigs: [{ ...first, name: "Renamed" }] },
      }
      await observer`ALTER TABLE copilot_config.document ADD CONSTRAINT fixture_block_write CHECK (revision < 3)`
      await expect(store.write(changed, 2)).rejects.toBeInstanceOf(
        PostgresConfigWriteOutcomeUnknownError,
      )
      expect(await rows()).toEqual(before)
      expect(await store.read()).toEqual({ config: reordered, revision: 2 })
      await observer`ALTER TABLE copilot_config.document DROP CONSTRAINT fixture_block_write`
      expect(await store.write(changed, 2)).toBe(3)
      const after = await rows()
      expect(after).toHaveLength(1)
      expect(after[0]).toMatchObject({
        name: "Renamed",
        encrypted_key: before[0].encrypted_key,
      })
      expect(await store.read()).toEqual({ config: changed, revision: 3 })
      const rotated = {
        auth: { apiKeyConfigs: [{ ...first, key: "rotated-test-key" }] },
      }
      expect(await store.write(rotated, 3)).toBe(4)
      expect((await rows())[0].encrypted_key).not.toEqual(
        before[0].encrypted_key,
      )
      expect(await store.read()).toEqual({ config: rotated, revision: 4 })

      const legacyKey = "fixture-legacy-client-key"
      expect(
        await store.write({ auth: { apiKeys: [legacyKey, legacyKey] } }, 4),
      ).toBe(5)
      expect((await store.read()).config).toEqual({
        auth: {
          apiKeyConfigs: [{ id: legacyApiKeyId(legacyKey), key: legacyKey }],
        },
      })
      expect(
        await store.write(
          { auth: { apiKeys: [legacyKey], apiKeyConfigs: [] } },
          5,
        ),
      ).toBe(6)
      expect(await store.read()).toEqual({
        config: { auth: { apiKeyConfigs: [] } },
        revision: 6,
      })
      expect(await rows()).toHaveLength(0)
      const decimal = {
        auth: {
          apiKeyConfigs: [
            {
              ...second,
              rateLimit: {},
              quota: { period: "day", amount: 0.000000001 },
            },
          ],
        },
      }
      expect(await store.write(decimal, 6)).toBe(7)
      expect(await store.read()).toEqual({ config: decimal, revision: 7 })
    } finally {
      await Promise.allSettled([observer.end(), store.close()])
      await admin`DROP DATABASE ${admin(database)}`
      await admin.end()
    }
  },
  20_000,
)

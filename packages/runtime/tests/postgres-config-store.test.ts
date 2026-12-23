import { migrateClusterDatabase } from "../../../scripts/cluster-postgres/migrate"
import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import postgres from "postgres"
import { toClientKeyListItem } from "@copilot-api/core/types/api-key"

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
      upstreamTransport: { headersTimeoutMs: 60_000, future: { retryMs: 250 } },
      contextManagement: { messages: true, future: false },
    }
    const config = {
      ...settings,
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
      await migrateClusterDatabase(observer)
      await nodeA.provision(config)
      const ordinary = { ...config, auth: { adminApiKey: "fixture-admin" } }
      expect(await nodeA.read()).toEqual({ config: ordinary, revision: 1 })
      expect(await nodeB.read()).toEqual({ config: ordinary, revision: 1 })
      expect(await nodeB.readIfChanged(1)).toBeNull()
      expect(await nodeB.listClientKeys()).toEqual(config.auth.apiKeyConfigs)
      await expect(nodeB.provision({})).rejects.toBeInstanceOf(
        PostgresConfigConflictError,
      )
      await expect(wrongKey.read()).rejects.toThrow("configuration unavailable")
      const [row] = await observer`
        SELECT settings, encrypted_secrets, created_at, updated_at, created_by, updated_by, deleted FROM copilot_config.document`
      expect(row.settings).toEqual(settings)
      expect(row.encrypted_secrets).toBeString()
      expect(
        Buffer.from(String(row.encrypted_secrets), "base64").includes(
          "fixture-",
        ),
      ).toBe(false)
      expect(row).toMatchObject({
        created_by: "admin",
        updated_by: "admin",
        deleted: false,
      })
      expect(row.created_at).toBeInstanceOf(Date)
      expect(row.updated_at).toEqual(row.created_at)

      const changed = { ...ordinary, responsesImageSoftLimit: 32 }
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
        SELECT settings, created_at, created_by, updated_by, updated_at > created_at AS modified FROM copilot_config.document`
      expect(updated.settings).toEqual({
        ...settings,
        responsesImageSoftLimit: 32,
      })
      expect(updated.created_at).toEqual(row.created_at)
      expect(updated.modified).toBe(true)
      expect(updated).toMatchObject({
        created_by: "admin",
        updated_by: "admin",
      })
      expect(await nodeB.read()).toEqual(current)
      await expect(nodeB.write({}, 1)).rejects.toBeInstanceOf(
        PostgresConfigConflictError,
      )

      await observer.begin(async (tx) => {
        await tx`SELECT revision FROM copilot_config.document FOR UPDATE`
        await expect(nodeB.write(ordinary, 2)).rejects.toBeInstanceOf(
          PostgresConfigWriteOutcomeUnknownError,
        )
      })
      expect(await nodeA.read()).toEqual(current)

      await observer`UPDATE copilot_config.document SET settings = jsonb_set(settings, '{responsesImageSoftLimit}', '99')`
      await expect(nodeA.read()).rejects.toThrow("configuration unavailable")
      await expect(nodeB.write(ordinary, 2)).rejects.toBeInstanceOf(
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
      await migrateClusterDatabase(observer)
      await store.provision(config)
      const plain = { auth: {} }
      expect(await store.read()).toEqual({ config: plain, revision: 1 })
      expect(await store.hasClientKeys()).toBe(true)
      expect(await store.findActiveClientKey()).toEqual(second)
      expect(await store.findActiveClientKey(first.id)).toBeNull()
      expect(await store.findActiveClientKey(second.id)).toEqual(second)
      expect(await store.findActiveClientKey("missing")).toBeNull()
      const rows = () =>
        observer<
          Array<{ encrypted_key: string }>
        >`SELECT *, xmin::text AS last_write FROM copilot_config.client_api_keys WHERE NOT deleted ORDER BY id`
      const before = await rows()
      expect(before[0]).toMatchObject({
        id: "first",
        created_by: "admin",
        updated_by: "admin",
        deleted: false,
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
      const ordinary = { other: 1, auth: {} }
      expect(await store.write(ordinary, 1)).toBe(2)
      expect(await store.read()).toEqual({ config: ordinary, revision: 2 })
      expect(await rows()).toEqual(before)
      const edited = { ...first, name: "Renamed" }
      await observer`ALTER TABLE copilot_config.document ADD CONSTRAINT fixture_block_write CHECK (revision < 3)`
      await expect(
        store.writeWithClientKeys(plain, 2, [edited]),
      ).rejects.toBeInstanceOf(PostgresConfigWriteOutcomeUnknownError)
      expect(await rows()).toEqual(before)
      expect(await store.read()).toEqual({ config: ordinary, revision: 2 })
      await observer`ALTER TABLE copilot_config.document DROP CONSTRAINT fixture_block_write`
      expect(
        (await store.writeWithClientKeys(plain, 2, [edited])).revision,
      ).toBe(3)
      const after = await rows()
      expect(after).toHaveLength(1)
      expect(after[0]).toMatchObject({ name: "Renamed" })
      const tombstones =
        await observer`SELECT id, deleted, created_by, updated_by FROM copilot_config.client_api_keys WHERE deleted ORDER BY id`
      expect([...tombstones]).toEqual([
        {
          id: "first",
          deleted: true,
          created_by: "admin",
          updated_by: "admin",
        },
        {
          id: "second",
          deleted: true,
          created_by: "admin",
          updated_by: "admin",
        },
      ])
      expect(
        await store.lookupClientKey(store.fingerprintClientKey(second.key)),
      ).toBeNull()
      expect(await store.listClientKeysByIds(["second"])).toEqual([])
      expect(await store.readIfChanged(3)).toBeNull()
      const rotated = { ...first, key: "rotated-test-key" }
      expect(
        (await store.writeWithClientKeys(plain, 3, [rotated])).revision,
      ).toBe(4)
      expect((await rows())[0].encrypted_key).not.toEqual(
        before[0].encrypted_key,
      )
      const legacyKey = "fixture-legacy-client-key"
      expect(
        (await store.writeWithClientKeys(plain, 4, [legacyKey, legacyKey]))
          .revision,
      ).toBe(5)
      expect(await store.listClientKeys()).toEqual([
        { id: legacyApiKeyId(legacyKey), key: legacyKey },
      ])
      expect((await store.writeWithClientKeys(plain, 5, [])).revision).toBe(6)
      expect(await rows()).toHaveLength(0)
      expect(await store.hasClientKeys()).toBe(false)
      const [{ count: deletedCount }] =
        await observer`SELECT count(*)::int AS count FROM copilot_config.client_api_keys WHERE deleted`
      expect(deletedCount).toBe(5)
      const decimal = {
        ...second,
        quota: { period: "day" as const, amount: 0.000000001 },
      }
      await store.upsertClientKey(decimal, 6)
      expect(
        await store.lookupClientKey(store.fingerprintClientKey(second.key)),
      ).toEqual(decimal)
      expect(await store.readIfChanged(6)).toBeNull()
      await expect(
        store.upsertClientKey({ ...decimal, id: "other" }, 6),
      ).rejects.toThrow("Client key already exists")
      const [recreated] =
        await observer`SELECT row_id, created_at FROM copilot_config.client_api_keys WHERE NOT deleted`
      await store.upsertClientKey({ ...decimal, enabled: false }, 6)
      const [editedRow] =
        await observer`SELECT row_id, created_at, updated_at >= created_at AS modified, created_by, updated_by FROM copilot_config.client_api_keys WHERE NOT deleted`
      expect(editedRow).toEqual({
        ...recreated,
        modified: true,
        created_by: "admin",
        updated_by: "admin",
      })
      expect(await store.findActiveClientKey()).toBeNull()
      await store.upsertClientKey(
        { ...decimal, expiresAt: "2020-01-01T00:00:00.000Z" },
        6,
      )
      expect(await store.findActiveClientKey(second.id)).toBeNull()
      await expect(
        store.writeWithClientKeys(plain, 5, []),
      ).rejects.toBeInstanceOf(PostgresConfigConflictError)
      expect(await store.readIfChanged(6)).toBeNull()
      expect(await store.deleteClientKey(second.id, 6)).toEqual([
        store.fingerprintClientKey(second.key),
      ])
      expect(await store.deleteClientKey(second.id, 6)).toEqual([])
      expect(
        await store.lookupClientKey(store.fingerprintClientKey(second.key)),
      ).toBeNull()
      expect(await store.listClientKeys()).toEqual([])
      expect(
        await store.listClientKeysPage({ page: 1, pageSize: 20, name: "" }),
      ).toEqual({ items: [], total: 0, usedCurrencies: [] })
      await store.upsertClientKey(decimal, 6)
      const repeated = await observer<
        Array<{ row_id: string; deleted: boolean }>
      >`SELECT row_id, deleted FROM copilot_config.client_api_keys WHERE id = ${second.id} ORDER BY row_id`
      expect(repeated).toHaveLength(3)
      expect(repeated.map((row) => row.deleted)).toEqual([true, true, false])
      expect(
        await store.lookupClientKey(store.fingerprintClientKey(second.key)),
      ).toEqual(decimal)
    } finally {
      await Promise.allSettled([observer.end(), store.close()])
      await admin`DROP DATABASE ${admin(database)}`
      await admin.end()
    }
  },
  20_000,
)

test.skipIf(!testUrl)(
  "pages client keys and retrieves usage policies by ID without decoding other rows",
  async () => {
    const admin = postgres(testUrl!, { max: 1 })
    const database = "copilot_key_pages_test_" + randomBytes(7).toString("hex")
    const url = new URL(testUrl!)
    url.pathname = "/" + database
    await admin`CREATE DATABASE ${admin(database)}`
    const observer = postgres(url.href, { max: 1 })
    const store = createPostgresConfigStore(
      url.href,
      randomBytes(32).toString("base64"),
    )
    const records = Array.from({ length: 22 }, (_, i) => ({
      id: `key-${String(i).padStart(2, "0")}`,
      key: `fixture-bearer-${i}`,
      name:
        i === 0 ? "Team_%!"
        : i === 21 ? "Other"
        : "TEAM",
      ...(i === 21 ?
        { quota: { period: "month" as const, amount: 5, currency: "EUR" } }
      : {}),
    }))
    try {
      await migrateClusterDatabase(observer)
      await store.provision({
        exchangeRates: { EUR: 0.9 },
        auth: { apiKeyConfigs: [...records].reverse() },
      })
      const summaries = records.map(toClientKeyListItem)
      const query = { page: 1, pageSize: 20, name: "" }
      expect(await store.listClientKeysPage(query)).toEqual({
        items: summaries.slice(0, 20),
        total: 22,
        usedCurrencies: ["EUR"],
      })
      expect(await store.listClientKeysPage({ ...query, page: 2 })).toEqual({
        items: summaries.slice(20),
        total: 22,
        usedCurrencies: ["EUR"],
      })
      expect(await store.listClientKeysPage({ ...query, page: 3 })).toEqual({
        items: [],
        total: 22,
        usedCurrencies: ["EUR"],
      })
      expect(
        await store.listClientKeysPage({ ...query, name: "TeAm" }),
      ).toEqual({
        items: summaries.slice(0, 20),
        total: 21,
        usedCurrencies: ["EUR"],
      })
      for (const name of ["_%!", "%", "_", "!"]) {
        expect(await store.listClientKeysPage({ ...query, name })).toEqual({
          items: summaries.slice(0, 1),
          total: 1,
          usedCurrencies: ["EUR"],
        })
      }
      for (const name of ["fixture-bearer", "' OR 1=1 --", "missing"]) {
        expect(await store.listClientKeysPage({ ...query, name })).toEqual({
          items: [],
          total: 0,
          usedCurrencies: ["EUR"],
        })
      }
      await observer`UPDATE copilot_config.client_api_keys
        SET encrypted_key = 'invalid' WHERE id = 'key-21'`
      const options = { name: "", activeOnly: false, limit: 1 }
      expect(await store.listClientKeyOptions(options)).toEqual({
        items: [{ id: "key-00", name: "Team_%!" }],
        hasMore: true,
      })
      expect(
        await store.listClientKeyOptions({ ...options, name: "tEam_%!" }),
      ).toEqual({
        items: [{ id: "key-00", name: "Team_%!" }],
        hasMore: false,
      })
      // Even a matching row with a corrupt bearer can be listed by name.
      expect(
        await store.listClientKeyOptions({ ...options, after: "key-20" }),
      ).toEqual({
        items: [{ id: "key-21", name: "Other" }],
        hasMore: false,
      })
      // A corrupt off-page bearer should not be selected or decrypted.
      expect((await store.listClientKeysPage(query)).items).toEqual(
        summaries.slice(0, 20),
      )
      expect(
        await store.listClientKeysByIds(["key-05", "missing", "key-00"]),
      ).toEqual([records[0], records[5]])
      expect(await store.listClientKeysByIds([])).toEqual([])
      await expect(
        store.listClientKeysPage({ ...query, page: 2 }),
      ).rejects.toThrow("configuration unavailable")
      await expect(store.listClientKeys()).rejects.toThrow(
        "configuration unavailable",
      )
      await observer`UPDATE copilot_config.client_api_keys SET enabled = false WHERE id = 'key-20'`
      await observer`UPDATE copilot_config.client_api_keys SET expires_at = now() WHERE id = 'key-21'`
      expect(
        await store.listClientKeyOptions({
          ...options,
          activeOnly: true,
          after: "key-19",
        }),
      ).toEqual({
        items: [],
        hasMore: false,
      })
      expect(
        (await store.listClientKeyOptions({ ...options, after: "key-19" }))
          .hasMore,
      ).toBe(true)

      // Soft deletion is independent of enabled/expired status. Neither selector
      // mode should use a tombstone for results, search or its extra cursor row.
      await store.deleteClientKey("key-19", 1)
      await store.deleteClientKey("key-21", 1)
      const cursor = { ...options, after: "key-18" }
      expect(await store.listClientKeyOptions(cursor)).toEqual({
        items: [{ id: "key-20", name: "TEAM" }],
        hasMore: false,
      })
      expect(
        await store.listClientKeyOptions({ ...cursor, activeOnly: true }),
      ).toEqual({
        items: [],
        hasMore: false,
      })
      expect(
        await store.listClientKeyOptions({ ...options, name: "other" }),
      ).toEqual({
        items: [],
        hasMore: false,
      })
      await observer`UPDATE copilot_config.document SET deleted = true`
      await expect(store.read()).rejects.toThrow("configuration unavailable")
      await expect(store.write({}, 1)).rejects.toBeInstanceOf(
        PostgresConfigConflictError,
      )
      await expect(store.provision({})).rejects.toBeInstanceOf(
        PostgresConfigConflictError,
      )
      await expect(store.listClientKeyOptions(options)).rejects.toThrow(
        "configuration unavailable",
      )
      await expect(store.listClientKeysPage(query)).rejects.toThrow(
        "configuration unavailable",
      )
      await expect(store.listClientKeysByIds([])).rejects.toThrow(
        "configuration unavailable",
      )
    } finally {
      await Promise.allSettled([observer.end(), store.close()])
      await admin`DROP DATABASE ${admin(database)}`
      await admin.end()
    }
  },
  20_000,
)

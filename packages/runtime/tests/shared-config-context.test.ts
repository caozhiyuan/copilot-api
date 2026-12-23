import { migrateClusterDatabase } from "../../../scripts/cluster-postgres/migrate"
import { expect, mock, spyOn, test } from "bun:test"
import * as redisCache from "@copilot-api/cluster/config/redis-client-key-cache"
import {
  toClientKeyListItem,
  type ClientKeyPageQuery,
  type GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"
import { randomBytes } from "node:crypto"
import postgres from "postgres"

import {
  createConfigRevision,
  readAppConfigDocument,
} from "../src/config/config-document"
import * as pgConfig from "../src/config/postgres-config-store"
import * as redisNotifier from "../src/config/config-revision-notifier"
import {
  createPostgresConfigStore,
  PostgresConfigConflictError,
  PostgresConfigValidationError,
  type PostgresConfigStore,
} from "../src/config/postgres-config-store"
import {
  assertFileConfigMode,
  ConfigUnavailableError,
  currentSharedSnapshot,
  deleteSharedClientKey,
  findActiveSharedClientKey,
  hasSharedClientKeys,
  listSharedClientKeys,
  listSharedClientKeyOptions,
  listSharedClientKeysPage,
  listSharedClientKeysByIds,
  lookupSharedClientKey,
  mutateSharedConfig,
  stageSharedConfig,
  startSharedConfig,
  stopSharedConfig,
  upsertSharedClientKey,
  usesSharedConfig,
  withFreshSharedConfig,
} from "../src/config/shared-config-context"

const urlVar = "COPILOT_API_POSTGRES_URL"
const keyVar = "COPILOT_API_CONFIG_ENCRYPTION_KEY"
const testUrl = process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL

function setEnv(name: string, value?: string): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

test("file-only controls reject even an empty explicit PostgreSQL setting", async () => {
  const saved = process.env[urlVar]
  try {
    setEnv(urlVar)
    expect(usesSharedConfig()).toBe(false)
    expect(assertFileConfigMode).not.toThrow()
    expect(createConfigRevision("{}")).not.toBe(createConfigRevision("{}\n"))

    setEnv(urlVar, "")
    expect(usesSharedConfig()).toBe(true)
    expect(assertFileConfigMode).toThrow("disabled in shared config mode")
    expect(readAppConfigDocument).toThrow("unavailable with PostgreSQL")
    expect(currentSharedSnapshot).toThrow("No shared configuration snapshot")
    await expect(mutateSharedConfig(() => 1)).rejects.toThrow(
      "must be accessed through a running gateway",
    )
    expect(() => stageSharedConfig({})).toThrow(
      "require a gateway config mutation",
    )
  } finally {
    setEnv(urlVar, saved)
  }
})

test.skipIf(!testUrl)(
  "pins request snapshots and commits only successful, current mutations",
  async () => {
    const admin = postgres(testUrl!, { max: 1, connect_timeout: 3 })
    const name = "copilot_config_context_" + randomBytes(8).toString("hex")
    const database = new URL(testUrl!)
    database.pathname = "/" + name
    const key = randomBytes(32).toString("base64")
    const savedUrl = process.env[urlVar]
    const savedKey = process.env[keyVar]
    const external = createPostgresConfigStore(database.href, key)
    const driver = postgres(database.href, { max: 1, connect_timeout: 3 })
    const config = (adminApiKey: string) => ({ auth: { adminApiKey } })
    let created = false

    try {
      await admin`CREATE DATABASE ${admin(name)}`
      created = true
      setEnv(urlVar, database.href)
      setEnv(keyVar, key)

      await expect(startSharedConfig()).rejects.toBeInstanceOf(
        ConfigUnavailableError,
      )
      expect(currentSharedSnapshot).toThrow("No shared configuration snapshot")
      await migrateClusterDatabase(driver)
      await external.provision(config("fixture-one"))
      await driver`ALTER TABLE copilot_config.document RENAME COLUMN client_key_version TO old_version`
      await expect(startSharedConfig()).rejects.toThrow(
        "Incompatible PostgreSQL configuration schema",
      )
      expect(currentSharedSnapshot).toThrow("No shared configuration snapshot")
      await driver`ALTER TABLE copilot_config.document RENAME COLUMN old_version TO client_key_version`
      await startSharedConfig()

      await withFreshSharedConfig(async () => {
        const initial = currentSharedSnapshot()
        expect(initial).toEqual({ revision: 1, config: config("fixture-one") })

        const revision = createConfigRevision(
          '{"modelMappings":{"longAlias":["a","b"],"x":"c"}}',
        )
        expect(
          createConfigRevision(
            '{"modelMappings":{"x":"c","longAlias":["a","b"]}}',
          ),
        ).toBe(revision)
        expect(
          createConfigRevision(
            '{"modelMappings":{"x":"c","longAlias":["b","a"]}}',
          ),
        ).not.toBe(revision)

        await external.write(config("fixture-two"), 1)
        expect(currentSharedSnapshot()).toBe(initial)

        await expect(
          mutateSharedConfig(() => {
            stageSharedConfig(config("would-overwrite"))
          }),
        ).rejects.toMatchObject({ code: "conflict" })
        expect(currentSharedSnapshot()).toBe(initial)
      })

      await withFreshSharedConfig(async () => {
        expect(currentSharedSnapshot()).toEqual({
          revision: 2,
          config: config("fixture-two"),
        })
        await expect(
          mutateSharedConfig(() => {
            stageSharedConfig(config("would-leak"))
            throw new Error("mutation rejected")
          }),
        ).rejects.toThrow("mutation rejected")
        await expect(
          mutateSharedConfig(() => {
            stageSharedConfig(config(" "))
          }),
        ).rejects.toMatchObject({ code: "validation" })
        expect(await external.read()).toEqual({
          revision: 2,
          config: config("fixture-two"),
        })

        const result = await mutateSharedConfig(async () => {
          stageSharedConfig(config("fixture-three"))
          await mutateSharedConfig(() => {
            expect(currentSharedSnapshot().config).toEqual(
              config("fixture-three"),
            )
            stageSharedConfig(config("fixture-four"))
          })
          expect(await external.read()).toEqual({
            revision: 2,
            config: config("fixture-two"),
          })
          return "ok"
        })
        expect(result).toBe("ok")
        expect(currentSharedSnapshot()).toEqual({
          revision: 3,
          config: config("fixture-four"),
        })
        expect(await external.read()).toEqual({
          revision: 3,
          config: config("fixture-four"),
        })
      })

      await mutateSharedConfig(() => currentSharedSnapshot())
      expect((await external.read()).revision).toBe(3)
      await external.write({ auth: { adminApiKey: false } }, 3)
      await expect(withFreshSharedConfig(() => 1)).rejects.toBeInstanceOf(
        ConfigUnavailableError,
      )
      await external.write(config("fixture-restored"), 4)
      await withFreshSharedConfig(async () => {
        await driver`DROP TABLE copilot_config.document`
        await expect(
          mutateSharedConfig(() => {
            stageSharedConfig(config("write-unavailable"))
          }),
        ).rejects.toBeInstanceOf(ConfigUnavailableError)
        expect(currentSharedSnapshot()).toEqual({
          revision: 5,
          config: config("fixture-restored"),
        })
      })
      await expect(withFreshSharedConfig(() => 1)).rejects.toBeInstanceOf(
        ConfigUnavailableError,
      )
    } finally {
      await Promise.allSettled([
        stopSharedConfig(),
        external.close(),
        driver.end(),
      ])
      setEnv(urlVar, savedUrl)
      setEnv(keyVar, savedKey)
      try {
        if (created) await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`
      } finally {
        await admin.end()
      }
    }
  },
  20_000,
)

const fixtureKey: GatewayApiKeyConfig = {
  id: "fixture",
  key: "fixture-bearer",
  enabled: true,
  allowedModels: ["model"],
}

function fakeSharedServices() {
  const snapshot = {
    revision: 2,
    config: { auth: { adminApiKey: "fixture-admin" } },
  }
  const { key: _secret, ...policy } = fixtureKey
  const unused = () => {
    throw new Error("unexpected call")
  }
  const store = {
    read: unused,
    readIfChanged: mock(() => Promise.resolve(snapshot)),
    fingerprintClientKey: mock((bearer: string) => "fp:" + bearer),
    lookupClientKey: mock(
      (_fingerprint: string): Promise<GatewayApiKeyConfig | null> =>
        Promise.resolve(fixtureKey),
    ),
    findActiveClientKey: mock(() => Promise.resolve(fixtureKey)),
    hasClientKeys: mock(() => Promise.resolve(true)),
    listClientKeys: mock(() => Promise.resolve([fixtureKey])),
    listClientKeyOptions: mock(() =>
      Promise.resolve({ items: [], hasMore: false }),
    ),
    listClientKeysPage: mock((_query: ClientKeyPageQuery) =>
      Promise.resolve({
        items: [toClientKeyListItem(fixtureKey)],
        total: 1,
        usedCurrencies: [],
      }),
    ),
    listClientKeysByIds: mock((_ids: string[]) =>
      Promise.resolve([fixtureKey]),
    ),
    upsertClientKey: mock((_record: GatewayApiKeyConfig, _revision: number) =>
      Promise.resolve(["old", "new"]),
    ),
    deleteClientKey: mock((_id: string, _revision: number) =>
      Promise.resolve(["new"]),
    ),
    writeWithClientKeys: unused,
    write: mock(() => Promise.resolve(3)),
    provision: unused,
    close: mock(() => Promise.resolve()),
  } satisfies PostgresConfigStore
  const cache = {
    read: mock(
      (_fp: string): Promise<Omit<GatewayApiKeyConfig, "key"> | null> =>
        Promise.resolve(null),
    ),
    write: mock((_fp: string, _record: Omit<GatewayApiKeyConfig, "key">) =>
      Promise.resolve(),
    ),
    invalidate: mock((_fingerprints: string[]) => Promise.resolve()),
    close: mock(() => Promise.resolve()),
  } satisfies redisCache.RedisClientKeyCache
  const notifier = {
    publish: mock((_revision: number) => {}),
    close: mock(() => Promise.resolve()),
  }
  return { snapshot, policy, store, cache, notifier }
}

async function withFakeSharedServices(
  check: (fixture: ReturnType<typeof fakeSharedServices>) => Promise<void>,
) {
  const fixture = fakeSharedServices()
  const store = spyOn(pgConfig, "createPostgresConfigStore").mockReturnValue(
    fixture.store,
  )
  const cache = spyOn(redisCache, "createRedisClientKeyCache").mockReturnValue(
    fixture.cache,
  )
  const notifier = spyOn(
    redisNotifier,
    "createRedisConfigRevisionNotifier",
  ).mockReturnValue(fixture.notifier)
  const saved = [process.env[urlVar], process.env.COPILOT_API_REDIS_URL]
  try {
    setEnv(urlVar, "postgres://unused")
    setEnv("COPILOT_API_REDIS_URL", "redis://unused")
    await startSharedConfig()
    await check(fixture)
  } finally {
    await stopSharedConfig()
    store.mockRestore()
    cache.mockRestore()
    notifier.mockRestore()
    setEnv(urlVar, saved[0])
    setEnv("COPILOT_API_REDIS_URL", saved[1])
  }
}

test("client bearer lookup caches only matched policy; Redis failures fall back to PG", async () => {
  await withFakeSharedServices(async ({ store, cache, policy }) => {
    const fingerprint = "fp:" + fixtureKey.key
    expect(await lookupSharedClientKey(fixtureKey.key)).toEqual(fixtureKey)
    expect(store.lookupClientKey).toHaveBeenCalledWith(fingerprint)
    expect(cache.write).toHaveBeenCalledWith(fingerprint, policy)
    expect(cache.write.mock.calls[0][1]).not.toHaveProperty("key")

    cache.read.mockResolvedValueOnce(policy)
    expect(await lookupSharedClientKey(fixtureKey.key)).toEqual(fixtureKey)
    expect(store.lookupClientKey).toHaveBeenCalledTimes(1)

    // The indexed candidate is checked before it may be cached.
    expect(await lookupSharedClientKey("another-bearer")).toBeNull()
    expect(await lookupSharedClientKey("too-short")).toBeNull()
    store.lookupClientKey.mockResolvedValueOnce(null)
    expect(await lookupSharedClientKey("nonexistent")).toBeNull()
    expect(cache.write).toHaveBeenCalledTimes(1)

    cache.read.mockRejectedValueOnce(new Error("Redis offline"))
    expect(await lookupSharedClientKey(fixtureKey.key)).toEqual(fixtureKey)
    expect(cache.write).toHaveBeenCalledTimes(1)

    cache.write.mockRejectedValueOnce(new Error("Redis write failure"))
    expect(await lookupSharedClientKey(fixtureKey.key)).toEqual(fixtureKey)
    store.lookupClientKey.mockRejectedValueOnce(new Error("PG down"))
    await expect(lookupSharedClientKey(fixtureKey.key)).rejects.toBeInstanceOf(
      ConfigUnavailableError,
    )
  })
})

test("key management fences mutations with the request revision and surfaces invalidation failures", async () => {
  await withFakeSharedServices(async ({ store, cache }) => {
    await withFreshSharedConfig(async () => {
      await upsertSharedClientKey(fixtureKey)
      expect(store.upsertClientKey).toHaveBeenCalledWith(fixtureKey, 2)
      expect(cache.invalidate).toHaveBeenCalledWith(["old", "new"])

      await deleteSharedClientKey(fixtureKey.id)
      expect(store.deleteClientKey).toHaveBeenCalledWith(fixtureKey.id, 2)
      expect(cache.invalidate).toHaveBeenCalledWith(["new"])

      cache.invalidate.mockRejectedValueOnce(new Error("Redis down"))
      await expect(deleteSharedClientKey(fixtureKey.id)).rejects.toThrow(
        "PostgreSQL committed the Client API key change",
      )

      store.upsertClientKey.mockRejectedValueOnce(
        new PostgresConfigConflictError(),
      )
      await expect(upsertSharedClientKey(fixtureKey)).rejects.toMatchObject({
        code: "conflict",
      })
      store.upsertClientKey.mockRejectedValueOnce(
        new PostgresConfigValidationError("invalid key"),
      )
      await expect(upsertSharedClientKey(fixtureKey)).rejects.toMatchObject({
        code: "validation",
        message: "invalid key",
      })
      store.upsertClientKey.mockRejectedValueOnce(new Error("PG down"))
      await expect(upsertSharedClientKey(fixtureKey)).rejects.toBeInstanceOf(
        ConfigUnavailableError,
      )
      expect(cache.invalidate).toHaveBeenCalledTimes(3)

      store.deleteClientKey.mockResolvedValueOnce([])
      await deleteSharedClientKey("missing")
      expect(cache.invalidate).toHaveBeenCalledTimes(3)
    })
  })
})

test("shared config writes neither load nor replace client keys", async () => {
  await withFakeSharedServices(async ({ store, cache, notifier, snapshot }) => {
    expect(await findActiveSharedClientKey("fixture")).toEqual(fixtureKey)
    store.findActiveClientKey.mockRejectedValueOnce(new Error("PG down"))
    await expect(findActiveSharedClientKey()).rejects.toBeInstanceOf(
      ConfigUnavailableError,
    )
    expect(await hasSharedClientKeys()).toBe(true)
    expect(await listSharedClientKeys()).toEqual([fixtureKey])
    store.hasClientKeys.mockRejectedValueOnce(new Error("PG down"))
    await expect(hasSharedClientKeys()).rejects.toBeInstanceOf(
      ConfigUnavailableError,
    )
    store.listClientKeys.mockRejectedValueOnce(new Error("PG down"))
    await expect(listSharedClientKeys()).rejects.toBeInstanceOf(
      ConfigUnavailableError,
    )

    await withFreshSharedConfig(async () => {
      await mutateSharedConfig(() => {
        stageSharedConfig({
          ...snapshot.config,
          auth: { ...snapshot.config.auth, apiKeyConfigs: [] },
        })
      })
      expect(store.write).toHaveBeenCalledWith(snapshot.config, 2)
      expect(store.listClientKeys).toHaveBeenCalledTimes(2)
      expect(cache.invalidate).not.toHaveBeenCalled()
      expect(notifier.publish).toHaveBeenCalledWith(3)
      expect(currentSharedSnapshot()).toEqual({
        config: snapshot.config,
        revision: 3,
      })
    })
  })
})

test("scoped key administration never falls back to a full key list", async () => {
  await withFakeSharedServices(async ({ store }) => {
    const query = { page: 1, pageSize: 20, name: "fixture" }
    const options = { name: "fixture", limit: 20, activeOnly: true }
    expect(await listSharedClientKeyOptions(options)).toEqual({
      items: [],
      hasMore: false,
    })
    store.listClientKeyOptions.mockRejectedValueOnce(new Error("PG down"))
    await expect(listSharedClientKeyOptions(options)).rejects.toBeInstanceOf(
      ConfigUnavailableError,
    )
    expect(await listSharedClientKeysPage(query)).toEqual({
      items: [toClientKeyListItem(fixtureKey)],
      total: 1,
      usedCurrencies: [],
    })
    expect(store.listClientKeysPage).toHaveBeenCalledWith(query)
    expect(await listSharedClientKeysByIds([fixtureKey.id])).toEqual([
      fixtureKey,
    ])
    expect(store.listClientKeysByIds).toHaveBeenCalledWith([fixtureKey.id])
    store.listClientKeysPage.mockRejectedValueOnce(new Error("PG down"))
    await expect(listSharedClientKeysPage(query)).rejects.toBeInstanceOf(
      ConfigUnavailableError,
    )
    store.listClientKeysByIds.mockRejectedValueOnce(new Error("PG down"))
    await expect(listSharedClientKeysByIds([])).rejects.toBeInstanceOf(
      ConfigUnavailableError,
    )
    expect(store.listClientKeys).not.toHaveBeenCalled()
  })
})

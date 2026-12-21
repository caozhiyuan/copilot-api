import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import postgres from "postgres"

import {
  createConfigRevision,
  readAppConfigDocument,
} from "../src/config/config-document"
import { createPostgresConfigStore } from "../src/config/postgres-config-store"
import {
  assertFileConfigMode,
  ConfigUnavailableError,
  currentSharedSnapshot,
  mutateSharedConfig,
  stageSharedConfig,
  startSharedConfig,
  stopSharedConfig,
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
      await external.provision(config("fixture-one"))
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

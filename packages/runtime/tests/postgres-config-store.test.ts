import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import postgres from "postgres"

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

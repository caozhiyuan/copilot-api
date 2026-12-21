import { describe, expect, test } from "bun:test"

import { assertSingleNodeEnvironment } from "~/lib/cli/single-node"

describe("single-node distribution", () => {
  test("the single-node condition cannot open a shared backend", () => {
    const result = Bun.spawnSync([
      process.execPath,
      "--conditions=copilot-api-single-node",
      "-e",
      `
        import { strict as assert } from "node:assert"
        import { singleNodeBuild } from "@copilot-api/cluster/edition"
        import { openOAuthBackend } from "@copilot-api/cluster/auth/shared-oauth-store"
        import { RedisRateLimitStore } from "@copilot-api/cluster/rate-limit/redis-rate-limit-store"
        assert.equal(singleNodeBuild, true)
        assert.throws(() => openOAuthBackend(), /requires the -native-cluster edition/)
        assert.throws(() => new RedisRateLimitStore("redis://unused"), /requires the -native-cluster edition/)
      `,
    ])
    expect(result.exitCode).toBe(0)
  })

  test.each([
    "COPILOT_API_USAGE_POSTGRES_URL",
    "COPILOT_API_CONFIG_POSTGRES_URL",
    "COPILOT_API_CONFIG_REDIS_URL",
    "COPILOT_API_RATE_LIMIT_REDIS_URL",
    "COPILOT_API_COOLDOWN_REDIS_URL",
    "COPILOT_API_SHARED_OAUTH",
  ])("rejects %s without logging its value", (name) => {
    const value = name === "COPILOT_API_SHARED_OAUTH" ? "1" : "secret-value"
    const run = () => assertSingleNodeEnvironment({ [name]: value })
    expect(run).toThrow(name)
    expect(run).toThrow("-native-cluster")
    expect(run).not.toThrow("secret-value")
  })

  test("accepts local defaults and explicitly disabled shared OAuth", () => {
    expect(() => assertSingleNodeEnvironment({})).not.toThrow()
    expect(() =>
      assertSingleNodeEnvironment({ COPILOT_API_SHARED_OAUTH: "0" }),
    ).not.toThrow()
  })

  test("an explicitly empty database URL never falls back to SQLite", () => {
    expect(() =>
      assertSingleNodeEnvironment({ COPILOT_API_USAGE_POSTGRES_URL: "" }),
    ).toThrow("-native-cluster")
  })
})

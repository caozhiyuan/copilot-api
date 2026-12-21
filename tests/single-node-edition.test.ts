import { describe, expect, test } from "bun:test"

import { assertSingleNodeEnvironment } from "~/lib/cli/single-node"

describe("single-node distribution", () => {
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

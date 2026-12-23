import { describe, expect, test } from "bun:test"

import { splitApplyConfig } from "../scripts/cluster-postgres/config-shared"

const base = { auth: { adminApiKey: "admin" }, modelMappings: { foo: "bar" } }

describe("offline PostgreSQL config apply", () => {
  test("ordinary config update contains no client keys", () => {
    expect(splitApplyConfig(base, false)).toEqual({ config: base })
    for (const field of ["apiKeys", "apiKeyConfigs"]) {
      const doc = { ...base, auth: { ...base.auth, [field]: [] } }
      expect(() => splitApplyConfig(doc, false)).toThrow(
        "Remove client key fields",
      )
    }
  })

  test("offline bulk replacement requires an explicit, unambiguous array", () => {
    expect(() => splitApplyConfig(base, true)).toThrow("exactly one")
    expect(() =>
      splitApplyConfig(
        {
          ...base,
          auth: { ...base.auth, apiKeys: [], apiKeyConfigs: [] },
        },
        true,
      ),
    ).toThrow("exactly one")
    expect(() =>
      splitApplyConfig(
        {
          ...base,
          auth: { ...base.auth, apiKeys: [""] },
        },
        true,
      ),
    ).toThrow("Invalid client key array")
    expect(() =>
      splitApplyConfig(
        {
          ...base,
          auth: { ...base.auth, apiKeyConfigs: null },
        },
        true,
      ),
    ).toThrow("Invalid client key array")
  })

  test("offline bulk replacement separates policies without stripping extensions", () => {
    const records = [
      {
        id: "keep-me",
        key: "client",
        quota: { amount: 2, period: "day" },
        futurePolicy: true,
      },
    ]
    const doc = { ...base, auth: { ...base.auth, apiKeyConfigs: records } }
    expect(splitApplyConfig(doc, true)).toEqual({ config: base, records })
    expect(doc.auth.apiKeyConfigs).toEqual(records)
    expect(
      splitApplyConfig(
        { ...base, auth: { ...base.auth, apiKeys: ["client"] } },
        true,
      ),
    ).toEqual({ config: base, records: ["client"] })
    expect(
      splitApplyConfig(
        { ...base, auth: { ...base.auth, apiKeyConfigs: [] } },
        true,
      ),
    ).toEqual({ config: base, records: [] })
  })
})

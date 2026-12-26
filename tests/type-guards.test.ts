import { expect, test } from "bun:test"

import { isRecord } from "~/lib/type-guards"

test("isRecord accepts objects and rejects arrays, null and primitives", () => {
  expect(isRecord({})).toBe(true)
  expect(isRecord({ id: 1 })).toBe(true)
  for (const value of [[], [1], null, undefined, "text", 1, false]) {
    expect(isRecord(value)).toBe(false)
  }
})

import { expect, test } from "bun:test"
import {
  projectSharedForm,
  mergeSharedForm,
} from "../src/routes/admin/config/shared-form"

test("a shared visual form excludes private fields and preserves unknown nested siblings on reset", () => {
  const original = {
    auth: { adminApiKey: "test-only" },
    providers: { custom: { apiKey: "fixture" } },
    anthropicApiKey: "fixture-anthropic",
    upstreamTransport: {
      headersTimeoutMs: 1000,
      futureTransportSetting: "keep",
    },
    responsesImageSoftLimit: 45,
  }
  const form = projectSharedForm(original)
  expect(form).toEqual({
    upstreamTransport: { headersTimeoutMs: 1000 },
    responsesImageSoftLimit: 45,
  })
  const baseline = JSON.stringify(form)
  expect(mergeSharedForm(original, baseline, baseline)).toBe(original)
  expect(
    mergeSharedForm(
      original,
      JSON.stringify({ responsesImageSoftLimit: 60 }),
      baseline,
    ),
  ).toEqual({
    ...original,
    responsesImageSoftLimit: 60,
    upstreamTransport: { futureTransportSetting: "keep" },
  })
  for (const content of [
    { ...form, auth: {} },
    { ...form, upstreamTransport: { futureTransportSetting: "replace" } },
    { ...form, responsesImageSoftLimit: -1 },
  ])
    expect(() =>
      mergeSharedForm(original, JSON.stringify(content), baseline),
    ).toThrow()
})

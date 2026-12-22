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

test("shared rate edits respect hidden key quotas and built-in rates", () => {
  const auth = {
    apiKeyConfigs: [
      {
        id: "team",
        key: "fixture",
        quota: { period: "month", amount: 50, currency: "GBP" },
      },
    ],
  }
  const original = { auth, exchangeRates: { GBP: 0.79, CNY: 7 } }
  const baseline = JSON.stringify(projectSharedForm(original))
  expect(baseline).not.toContain("fixture")
  for (const content of [{}, { exchangeRates: { CNY: 7 } }]) {
    expect(() =>
      mergeSharedForm(original, JSON.stringify(content), baseline),
    ).toThrow("Cannot remove currency 'GBP'")
  }
  const updated = { exchangeRates: { GBP: 0.8 } }
  expect(mergeSharedForm(original, JSON.stringify(updated), baseline)).toEqual({
    auth,
    ...updated,
  })
  auth.apiKeyConfigs[0].quota.currency = "CNY"
  expect(mergeSharedForm(original, "{}", baseline)).toEqual({ auth })
})

test("shared rate edits respect separately stored keys", () => {
  const original = { exchangeRates: { GBP: 0.79 } }
  const keys = [
    {
      id: "team",
      key: "fixture",
      quota: { period: "month", amount: 50, currency: "GBP" },
    },
  ]
  const baseline = JSON.stringify(projectSharedForm(original))
  expect(() => mergeSharedForm(original, "{}", baseline, keys)).toThrow(
    "Cannot remove currency 'GBP'",
  )
  expect(
    mergeSharedForm(
      original,
      JSON.stringify({ exchangeRates: { GBP: 0.8 } }),
      baseline,
      keys,
    ),
  ).toEqual({
    exchangeRates: { GBP: 0.8 },
  })
})

test("shared transport edits migrate only on change and preserve hidden siblings", () => {
  const original = {
    responsesTransport: { headersTimeoutMsV2: 60_000, future: "keep" },
  }
  const form = projectSharedForm(original)
  expect(form).toEqual({ upstreamTransport: { headersTimeoutMs: 60_000 } })
  const baseline = JSON.stringify(form)
  expect(mergeSharedForm(original, baseline, baseline)).toBe(original)
  const unrelated = JSON.stringify({ ...form, responsesImageSoftLimit: 60 })
  expect(mergeSharedForm(original, unrelated, baseline)).toEqual({
    ...original,
    responsesImageSoftLimit: 60,
  })
  const transport = { headersTimeoutMs: 60_000, websocketOpenTimeoutMs: 15_000 }
  const content = JSON.stringify({ upstreamTransport: transport })
  expect(mergeSharedForm(original, content, baseline)).toEqual({
    upstreamTransport: { ...transport, future: "keep" },
  })
  expect(mergeSharedForm(original, "{}", baseline)).toEqual({
    upstreamTransport: { future: "keep" },
  })
  expect(() =>
    mergeSharedForm(original, JSON.stringify(original), baseline),
  ).toThrow("Unsupported shared configuration field")
})

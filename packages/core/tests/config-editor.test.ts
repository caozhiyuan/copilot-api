import { describe, expect, test } from "bun:test"

import {
  getConfigChanges,
  getConfigValue,
  maskConfigValue,
  mergeConfigDraft,
  serializeConfig,
  setConfigValue,
  validateConfigContent,
} from "@copilot-api/core/config-editor"
import {
  ConfigEditorError,
  unwrapConfigEditorReply,
} from "@copilot-api/core/config-editor-errors"

describe("config editor", () => {
  test("covers shared config editor utilities", () => {
    expect(unwrapConfigEditorReply({ ok: true })).toEqual({ ok: true })
    expect(() =>
      unwrapConfigEditorReply({
        error: { code: "conflict", message: "changed" },
      }),
    ).toThrow(ConfigEditorError)

    const updated = setConfigValue(
      {},
      "upstreamTransport.headersTimeoutMs",
      5000,
    )
    expect(getConfigValue(updated, "upstreamTransport.headersTimeoutMs")).toBe(
      5000,
    )
    expect(
      setConfigValue(updated, "upstreamTransport.headersTimeoutMs", undefined),
    ).toEqual({})

    expect(maskConfigValue({ apiKey: "secret", ok: 1 })).toEqual({
      apiKey: "••••••",
      ok: 1,
    })
    expect(
      getConfigChanges(
        { apiKey: "a", flag: true },
        { apiKey: "b", flag: false },
      ),
    ).toEqual([
      { path: "apiKey", before: "••••••", after: "••••••" },
      { path: "flag", before: true, after: false },
    ])
    expect(
      mergeConfigDraft({ a: 1, b: 1 }, { a: 2, b: 1 }, { a: 1, b: 3 }),
    ).toEqual({ config: { a: 2, b: 3 }, conflicts: [] })
    expect(
      validateConfigContent(serializeConfig({ useMessagesApi: true })),
    ).toEqual({
      useMessagesApi: true,
    })
    expect(() =>
      validateConfigContent(JSON.stringify({ apiKey: "••••••" })),
    ).toThrow("Masked credential placeholders cannot be saved.")
  })

  test("validates rateLimit in raw config editor JSON", () => {
    expect(() =>
      validateConfigContent(
        JSON.stringify({
          auth: {
            apiKeyConfigs: [
              {
                id: "limited",
                key: "sk-1",
                rateLimit: { rpm: 30, tpm: 50_000, maxConcurrency: 3 },
              },
            ],
          },
        }),
      ),
    ).not.toThrow()
    expect(() =>
      validateConfigContent(
        JSON.stringify({
          auth: {
            apiKeyConfigs: [
              {
                id: "limited",
                key: "sk-1",
                rateLimit: { tpm: 0 },
              },
            ],
          },
        }),
      ),
    ).toThrow()
  })

  test("validates quota currency and exchangeRates in config JSON", () => {
    expect(() =>
      validateConfigContent(
        JSON.stringify({
          exchangeRates: { CNY: 7.2, GBP: 0.79 },
          auth: {
            apiKeyConfigs: [
              {
                id: "cny-key",
                key: "sk-1",
                quota: { period: "month", amount: 100, currency: " cny " },
              },
              {
                id: "gbp-key",
                key: "sk-2",
                quota: { period: "month", amount: 50, currency: "GBP" },
              },
              {
                id: "jpy-key",
                key: "sk-3",
                quota: { period: "month", amount: 5000, currency: "JPY" },
              },
            ],
          },
        }),
      ),
    ).not.toThrow()
    expect(() =>
      validateConfigContent(JSON.stringify({ exchangeRates: { CNY: 0 } })),
    ).toThrow()
    expect(() =>
      validateConfigContent(JSON.stringify({ exchangeRates: { CNY: 0.001 } })),
    ).toThrow()
    expect(() =>
      validateConfigContent(
        JSON.stringify({ exchangeRates: { JPY: 100_001 } }),
      ),
    ).toThrow()
    expect(() =>
      validateConfigContent(JSON.stringify({ exchangeRates: { USD: 1 } })),
    ).toThrow()
    expect(() =>
      validateConfigContent(
        JSON.stringify({ exchangeRates: { gbp: 0.79, GBP: 0.8 } }),
      ),
    ).toThrow()
    expect(() =>
      validateConfigContent(
        JSON.stringify({
          auth: {
            apiKeyConfigs: [
              {
                id: "unconfigured-currency",
                key: "sk-1",
                quota: { period: "month", amount: 100, currency: "CHF" },
              },
            ],
          },
        }),
      ),
    ).toThrow()
  })
})

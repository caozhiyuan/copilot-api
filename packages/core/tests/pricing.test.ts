import { describe, expect, test } from "bun:test"

import {
  arePricingConfigsEqual,
  hasBuiltinCodexImagePricing,
  isPricingManagedProvider,
  managedTokenUsagePricingSchema,
  normalizePricingCurrency,
  resolveProviderDefaultCurrency,
  scalePricingConfig,
  stripEmptyPricingFields,
} from "@copilot-api/core/pricing"

describe("core pricing helpers and schema", () => {
  test("classifies managed vs unmanaged providers and resolves default currencies", () => {
    expect(isPricingManagedProvider("github-copilot")).toBe(false)
    expect(isPricingManagedProvider("copilot")).toBe(false)
    expect(isPricingManagedProvider("openrouter")).toBe(false)
    expect(isPricingManagedProvider("xai")).toBe(false)
    expect(isPricingManagedProvider("  XAI  ")).toBe(false)
    expect(isPricingManagedProvider("")).toBe(false)

    expect(isPricingManagedProvider("codex")).toBe(true)
    expect(isPricingManagedProvider("opencode-go")).toBe(true)
    expect(isPricingManagedProvider("deepseek")).toBe(true)
    expect(isPricingManagedProvider("dashscope")).toBe(true)
    expect(isPricingManagedProvider("kimi")).toBe(true)
    expect(isPricingManagedProvider("my-relay")).toBe(true)

    expect(normalizePricingCurrency(" cny ")).toBe("CNY")
    expect(normalizePricingCurrency("   ")).toBeNull()
    expect(resolveProviderDefaultCurrency("codex")).toBe("USD")
    expect(resolveProviderDefaultCurrency("deepseek")).toBe("CNY")
    expect(resolveProviderDefaultCurrency("my-relay")).toBeNull()
    expect(hasBuiltinCodexImagePricing("gpt-image-2")).toBe(true)
    expect(hasBuiltinCodexImagePricing("gpt-image-2.5-flare-2026-10-30")).toBe(
      true,
    )
    expect(hasBuiltinCodexImagePricing("gpt-6-sol")).toBe(false)
  })

  test("scales, cleans, and compares pricing configs accurately", () => {
    const pricing = {
      input: 0.3,
      output: 1.2,
      cachedInput: 0.06,
      tiers: [
        { maxInputTokens: 200_000, input: 1, output: 3 },
        { input: 2, output: 6 },
      ],
      peakWindows: [
        { startMinuteUtc: 60, endMinuteUtc: 180, weekdays: [5, 1] },
      ],
      offPeak: { input: 0.15, output: 0.6 },
    }
    const scaled = scalePricingConfig(pricing, 0.5)
    expect(scaled).toEqual({
      input: 0.15,
      output: 0.6,
      cachedInput: 0.03,
      tiers: [
        { maxInputTokens: 200_000, input: 0.5, output: 1.5 },
        { input: 1, output: 3 },
      ],
      peakWindows: [
        { startMinuteUtc: 60, endMinuteUtc: 180, weekdays: [1, 5] },
      ],
      offPeak: { input: 0.075, output: 0.3 },
    })
    expect(() => scalePricingConfig(pricing, -1)).toThrow()
    expect(
      arePricingConfigsEqual(
        { input: 1, output: 2, tiers: [] },
        { output: 2, input: 1 },
      ),
    ).toBe(true)
    expect(arePricingConfigsEqual({ input: 1 }, { input: 2 })).toBe(false)
    expect(arePricingConfigsEqual(undefined, undefined)).toBe(true)
    expect(arePricingConfigsEqual({ input: 1 }, undefined)).toBe(false)
    expect(
      stripEmptyPricingFields({
        input: 1,
        peakWindows: [
          {
            startMinuteUtc: 0,
            endMinuteUtc: 60,
            weekdays: [1, 2, 3, 4, 5, 6, 7],
          },
        ],
      }),
    ).toEqual({
      input: 1,
      peakWindows: [{ startMinuteUtc: 0, endMinuteUtc: 60 }],
    })
  })

  test("validates managedTokenUsagePricingSchema rules", () => {
    expect(
      managedTokenUsagePricingSchema.safeParse({ input: 1, output: 2 }).success,
    ).toBe(true)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        tiers: [
          { maxInputTokens: 100_000, input: 1, output: 2 },
          { input: 2, output: 4 },
        ],
      }).success,
    ).toBe(true)
    expect(managedTokenUsagePricingSchema.safeParse({}).success).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({ input: -1 }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        tiers: [
          { maxInputTokens: 100_000, input: 1 },
          { maxInputTokens: 100_000, input: 2 },
        ],
      }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        tiers: [{ input: 1 }, { input: 2 }],
      }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        input: 1,
        peakWindows: [{ startMinuteUtc: 120, endMinuteUtc: 60 }],
        offPeak: { input: 0.5 },
      }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        input: 1,
        peakWindows: [{ startMinuteUtc: 60, endMinuteUtc: 120 }],
      }).success,
    ).toBe(false)
    expect(
      managedTokenUsagePricingSchema.safeParse({
        input: 1,
        offPeak: { input: 0.5 },
      }).success,
    ).toBe(false)
  })
})

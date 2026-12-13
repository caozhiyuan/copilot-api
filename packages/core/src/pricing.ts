import { z } from "zod"

import { resolveUsdRate, type ExchangeRatesConfig } from "./currency"
import type {
  BuiltinImagePricingSummary,
  TokenUsagePeakWindow,
  TokenUsagePricingConfig,
  TokenUsagePricingTier,
} from "./types/pricing"

export const FORBIDDEN_MODEL_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
])

export function isForbiddenModelKey(modelId: string): boolean {
  return FORBIDDEN_MODEL_KEYS.has(modelId.trim())
}

export const UNMANAGED_PRICING_PROVIDERS = new Set([
  "github-copilot",
  "copilot",
  "openrouter",
  "xai",
])

export const BUILTIN_PROVIDER_CURRENCIES: Record<string, string> = {
  codex: "USD",
  dashscope: "CNY",
  deepseek: "CNY",
  kimi: "USD",
  "opencode-go": "USD",
}

// USD per million tokens, checked 2026-10-30. Shared between runtime image
// cost calculation and the provider pricing view so they never drift.
export const CODEX_BUILTIN_IMAGE_PRICING: Readonly<BuiltinImagePricingSummary> =
  {
    textInput: 5,
    imageInput: 8,
    imageOutput: 30,
  }

const CODEX_BUILTIN_IMAGE_MODELS = new Set([
  "gpt-image-2",
  "gpt-image-2.5",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare",
])

export const PRICING_CURRENCY_PATTERN = /^[A-Z]{3}$/u

const RATE_FIELDS = [
  "input",
  "output",
  "cachedInput",
  "cacheCreationInput",
  "explicitCachedInput",
] as const satisfies ReadonlyArray<keyof TokenUsagePricingTier>

const PRICE_ROUND_FACTOR = 1_000_000

export function isPricingManagedProvider(providerName: string): boolean {
  const normalized = providerName.trim().toLowerCase()
  return Boolean(normalized) && !UNMANAGED_PRICING_PROVIDERS.has(normalized)
}

export function normalizePricingCurrency(
  value: string | null | undefined,
): string | null {
  const normalized = value?.trim().toUpperCase()
  return normalized || null
}

export function resolveProviderDefaultCurrency(
  providerName: string,
): string | null {
  return BUILTIN_PROVIDER_CURRENCIES[providerName.trim().toLowerCase()] ?? null
}

export function hasBuiltinCodexImagePricing(model: string): boolean {
  return CODEX_BUILTIN_IMAGE_MODELS.has(
    model
      .trim()
      .toLowerCase()
      .replace(/-\d{4}-\d{2}-\d{2}$/u, ""),
  )
}

export function hasPricingRate(
  tier: TokenUsagePricingTier | null | undefined,
): boolean {
  if (!tier) return false
  return RATE_FIELDS.some(
    (field) =>
      typeof tier[field] === "number"
      && Number.isFinite(tier[field])
      && tier[field] >= 0,
  )
}

function roundPrice(value: number): number {
  return Math.round(value * PRICE_ROUND_FACTOR) / PRICE_ROUND_FACTOR
}

function cleanTier(tier: TokenUsagePricingTier): TokenUsagePricingTier {
  const result: TokenUsagePricingTier = {}
  for (const field of RATE_FIELDS) {
    const value = tier[field]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      result[field] = value
    }
  }
  if (
    typeof tier.maxInputTokens === "number"
    && Number.isInteger(tier.maxInputTokens)
    && tier.maxInputTokens > 0
  ) {
    result.maxInputTokens = tier.maxInputTokens
  }
  return result
}

function cleanPeakWindow(window: TokenUsagePeakWindow): TokenUsagePeakWindow {
  const weekdays =
    window.weekdays && window.weekdays.length > 0 ?
      [...new Set(window.weekdays)].sort((a, b) => a - b)
    : undefined
  return {
    startMinuteUtc: window.startMinuteUtc,
    endMinuteUtc: window.endMinuteUtc,
    ...(weekdays && weekdays.length < 7 ? { weekdays } : {}),
  }
}

export function stripEmptyPricingFields(
  pricing: TokenUsagePricingConfig,
): TokenUsagePricingConfig {
  const base = cleanTier(pricing)
  const tiers = pricing.tiers
    ?.map((tier) => cleanTier(tier))
    .filter((tier) => hasPricingRate(tier))
  const peakWindows = pricing.peakWindows?.map((window) =>
    cleanPeakWindow(window),
  )
  const offPeak =
    pricing.offPeak && hasPricingRate(pricing.offPeak) ?
      cleanTier({
        input: pricing.offPeak.input,
        output: pricing.offPeak.output,
        cachedInput: pricing.offPeak.cachedInput,
        cacheCreationInput: pricing.offPeak.cacheCreationInput,
        explicitCachedInput: pricing.offPeak.explicitCachedInput,
      })
    : undefined

  return {
    ...base,
    ...(tiers && tiers.length > 0 ? { tiers } : {}),
    ...(peakWindows && peakWindows.length > 0 ? { peakWindows } : {}),
    ...(offPeak ? { offPeak } : {}),
  }
}

function scaleTier(
  tier: TokenUsagePricingTier,
  multiplier: number,
): TokenUsagePricingTier {
  const result: TokenUsagePricingTier = {}
  for (const field of RATE_FIELDS) {
    const value = tier[field]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      result[field] = roundPrice(value * multiplier)
    }
  }
  if (tier.maxInputTokens !== undefined) {
    result.maxInputTokens = tier.maxInputTokens
  }
  return result
}

export function scalePricingConfig(
  pricing: TokenUsagePricingConfig,
  multiplier: number,
): TokenUsagePricingConfig {
  if (!Number.isFinite(multiplier) || multiplier < 0) {
    throw new Error("Multiplier must be a finite non-negative number.")
  }
  const base = scaleTier(pricing, multiplier)
  const tiers = pricing.tiers?.map((tier) => scaleTier(tier, multiplier))
  const offPeak =
    pricing.offPeak ? scaleTier(pricing.offPeak, multiplier) : undefined
  return stripEmptyPricingFields({
    ...base,
    ...(tiers && tiers.length > 0 ? { tiers } : {}),
    ...(pricing.peakWindows && pricing.peakWindows.length > 0 ?
      { peakWindows: pricing.peakWindows.map((window) => ({ ...window })) }
    : {}),
    ...(offPeak ? { offPeak } : {}),
  })
}

export function convertPricingCurrency(
  pricing: TokenUsagePricingConfig,
  fromCurrency: string | null | undefined,
  toCurrency: string | null | undefined,
  exchangeRates?: ExchangeRatesConfig,
): TokenUsagePricingConfig | null {
  const from = normalizePricingCurrency(fromCurrency)
  const to = normalizePricingCurrency(toCurrency)
  if (!from || !to) return null
  if (from === to) return stripEmptyPricingFields(pricing)
  const fromRate = resolveUsdRate(from, exchangeRates)
  const toRate = resolveUsdRate(to, exchangeRates)
  if (fromRate === undefined || toRate === undefined) return null
  return scalePricingConfig(pricing, fromRate / toRate)
}

export function arePricingConfigsEqual(
  left: TokenUsagePricingConfig | null | undefined,
  right: TokenUsagePricingConfig | null | undefined,
): boolean {
  if (!left && !right) return true
  if (!left || !right) return false
  return (
    JSON.stringify(stripEmptyPricingFields(left))
    === JSON.stringify(stripEmptyPricingFields(right))
  )
}

const finitePriceSchema = z.number().finite().nonnegative()

const managedTierFields = {
  input: finitePriceSchema.optional(),
  output: finitePriceSchema.optional(),
  cachedInput: finitePriceSchema.optional(),
  cacheCreationInput: finitePriceSchema.optional(),
  explicitCachedInput: finitePriceSchema.optional(),
}

const managedOffPeakSchema = z
  .object(managedTierFields)
  .strict()
  .refine(
    (tier) => hasPricingRate(tier),
    "Off-peak pricing must specify at least one rate.",
  )

const managedPricingTierSchema = z
  .object({
    ...managedTierFields,
    maxInputTokens: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (tier) => hasPricingRate(tier),
    "Each pricing tier must specify at least one rate.",
  )

const managedPeakWindowSchema = z
  .object({
    startMinuteUtc: z.number().int().min(0).max(1_440),
    endMinuteUtc: z.number().int().min(0).max(1_440),
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).optional(),
  })
  .strict()
  .refine(
    (window) => window.endMinuteUtc > window.startMinuteUtc,
    "Peak window end time must be later than start time.",
  )

export const pricingCurrencySchema = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .refine(
    (value) => PRICING_CURRENCY_PATTERN.test(value),
    "Pricing currency must be a 3-letter ISO code such as USD or CNY.",
  )

export const managedTokenUsagePricingSchema = z
  .object({
    ...managedTierFields,
    maxInputTokens: z.number().int().positive().optional(),
    tiers: z.array(managedPricingTierSchema).min(1).optional(),
    peakWindows: z.array(managedPeakWindowSchema).min(1).optional(),
    offPeak: managedOffPeakSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasTopRate = hasPricingRate(value)
    const hasTiers = Boolean(value.tiers && value.tiers.length > 0)
    if (!hasTopRate && !hasTiers) {
      ctx.addIssue({
        code: "custom",
        message: "Model pricing must specify at least one rate or tier.",
      })
    }
    if (value.tiers) {
      let unboundedCount = 0
      const seenLimits = new Set<number>()
      for (const [index, tier] of value.tiers.entries()) {
        if (tier.maxInputTokens === undefined) {
          unboundedCount += 1
          if (unboundedCount > 1) {
            ctx.addIssue({
              code: "custom",
              path: ["tiers", index, "maxInputTokens"],
              message: "At most one tier may omit maxInputTokens.",
            })
          }
        } else if (seenLimits.has(tier.maxInputTokens)) {
          ctx.addIssue({
            code: "custom",
            path: ["tiers", index, "maxInputTokens"],
            message: "Tier maxInputTokens values must be unique.",
          })
        } else {
          seenLimits.add(tier.maxInputTokens)
        }
      }
    }
    if (value.offPeak && !value.peakWindows?.length) {
      ctx.addIssue({
        code: "custom",
        path: ["peakWindows"],
        message: "Peak windows are required when off-peak pricing is set.",
      })
    }
    if (value.peakWindows?.length && !value.offPeak) {
      ctx.addIssue({
        code: "custom",
        path: ["offPeak"],
        message: "Off-peak pricing is required when peak windows are set.",
      })
    }
  })

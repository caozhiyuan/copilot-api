import { describe, expect, test } from "bun:test"

import {
  resolveTokenUsageCost,
  type TokenUsageCostInput,
} from "~/lib/token-usage/pricing"

const usage: TokenUsageCostInput = {
  cache_creation_input_tokens: 10,
  cache_read_input_tokens: 40,
  input_tokens: 100,
  model: "gpt-6-astra",
  output_tokens: 20,
  providerName: "codex",
  source: "provider",
}

describe("Codex service tier price estimates", () => {
  for (const { model, standardCost } of [
    { model: "gpt-6-astra", standardCost: 2_165_000 },
    { model: "gpt-6-sol", standardCost: 433_000 },
    { model: "gpt-6.1-sol", standardCost: 429_000 },
    { model: "gpt-6.1-terra", standardCost: 214_500 },
    { model: "gpt-6-luna", standardCost: 21_650 },
    { model: "codex-auto-review", standardCost: 21_650 },
    { model: "gpt-reserve", standardCost: 21_650 },
    { model: "gpt-5.6", standardCost: 866_000 },
    { model: "gpt-5.6-sol", standardCost: 866_000 },
    { model: "gpt-5.6-terra", standardCost: 473_000 },
    { model: "gpt-5.6-luna", standardCost: 47_300 },
  ]) {
    for (const { tier, multiplier } of [
      { tier: "default", multiplier: 1 },
      { tier: "priority", multiplier: 2 },
      { tier: "fast", multiplier: 2 },
      { tier: "ultrafast", multiplier: 6 },
    ]) {
      test(`${model} ${tier} prices input, output, and cache tokens`, () => {
        expect(
          resolveTokenUsageCost({ ...usage, model, serviceTier: tier }),
        ).toEqual({
          currency: "USD",
          source: "builtin",
          total_cost_nanos: standardCost * multiplier,
        })
      })
    }
  }

  test("does not apply long-context surcharges to ChatGPT-signed-in Codex", () => {
    expect(
      resolveTokenUsageCost({
        ...usage,
        input_tokens: 272_001,
        serviceTier: "ultrafast",
      }),
    ).toEqual({
      currency: "USD",
      source: "builtin",
      total_cost_nanos: 16_327_050_000,
    })
  })

  for (const { model, standardCost } of [
    { model: "gpt-6.2-sol", standardCost: 544_206_000 },
    { model: "gpt-6.2-astra", standardCost: 2_176_824_000 },
  ]) {
    test(`${model} uses flat Codex rates and the timed Ultrafast promotion`, () => {
      const longContextUsage = {
        ...usage,
        at: new Date("2027-03-01T07:59:59.999Z"),
        input_tokens: 272_001,
        model,
      }
      for (const { serviceTier, multiplier } of [
        { serviceTier: "default", multiplier: 1 },
        { serviceTier: "priority", multiplier: 2 },
        { serviceTier: "ultrafast", multiplier: 3 },
      ]) {
        expect(
          resolveTokenUsageCost({ ...longContextUsage, serviceTier }),
        ).toEqual({
          currency: "USD",
          source: "builtin",
          total_cost_nanos: standardCost * multiplier,
        })
      }
      expect(
        resolveTokenUsageCost({
          ...longContextUsage,
          at: new Date("2027-03-01T08:00:00.000Z"),
          serviceTier: "ultrafast",
        })?.total_cost_nanos,
      ).toBe(standardCost * 6)
    })
  }

  test("uses flat Codex rates for GPT-6.3 Astra without cache write charges", () => {
    expect(
      resolveTokenUsageCost({
        ...usage,
        input_tokens: 272_001,
        model: "gpt-6.3-astra",
      }),
    ).toEqual({
      currency: "USD",
      source: "builtin",
      total_cost_nanos: 2_176_824_000,
    })
  })

  test("normalizes the provider, model, and tier names", () => {
    expect(
      resolveTokenUsageCost({
        ...usage,
        model: " GPT-6-ASTRA ",
        providerName: " CODEX ",
        serviceTier: " FAST ",
      })?.total_cost_nanos,
    ).toBe(4_330_000)
  })

  test.each([
    { plan: "ent26", tier: "fast", multiplier: 1 },
    { plan: "ent26", tier: "priority", multiplier: 1 },
    { plan: "ent26", tier: "ultrafast", multiplier: 6 },
    { plan: "enterprise", tier: "fast", multiplier: 2 },
    { plan: "plus", tier: "priority", multiplier: 2 },
    { plan: undefined, tier: "fast", multiplier: 2 },
  ])(
    "uses the subscription plan in Fast estimates: %j",
    ({ plan, tier, multiplier }) => {
      expect(
        resolveTokenUsageCost({
          ...usage,
          codexPlanType: plan,
          serviceTier: tier,
        })?.total_cost_nanos,
      ).toBe(2_165_000 * multiplier)
    },
  )

  for (const tier of [undefined, null, "auto", "flex", "unknown", ""]) {
    test(`uses standard pricing for an unresolved tier ${String(tier)}`, () => {
      expect(
        resolveTokenUsageCost({ ...usage, serviceTier: tier })
          ?.total_cost_nanos,
      ).toBe(2_165_000)
    })
  }

  for (const { model, providerName, expectedCost } of [
    { model: "gpt-5.5", providerName: "codex", expectedCost: 200_000 },
    { model: "gpt-5.60", providerName: "codex", expectedCost: 200_000 },
    { model: "gpt-60", providerName: "codex", expectedCost: 200_000 },
    { model: "gpt-6-astra", providerName: "openai", expectedCost: 100_000 },
  ]) {
    test(`uses the provider to decide Fast pricing for ${providerName}/${model}`, () => {
      expect(
        resolveTokenUsageCost({
          ...usage,
          model,
          pricing: { input: 1 },
          pricingCurrency: "USD",
          providerName,
          serviceTier: "fast",
        })?.total_cost_nanos,
      ).toBe(expectedCost)
    })
  }

  test("applies service tiers to configured standard prices", () => {
    expect(
      resolveTokenUsageCost({
        ...usage,
        pricing: { input: 1, output: 2 },
        serviceTier: "priority",
      }),
    ).toEqual({
      currency: "USD",
      source: "config",
      total_cost_nanos: 280_000,
    })
  })

  test("does not apply Ultrafast estimates to other providers", () => {
    expect(
      resolveTokenUsageCost({
        ...usage,
        pricing: { input: 1 },
        pricingCurrency: "USD",
        providerName: "openai",
        serviceTier: "ultrafast",
      })?.total_cost_nanos,
    ).toBe(100_000)
  })

  test("keeps GPT-5.6 Sol Fast rates flat after the 272K boundary", () => {
    expect(
      resolveTokenUsageCost({
        ...usage,
        input_tokens: 272_001,
        model: "gpt-5.6",
        serviceTier: "fast",
      }),
    ).toEqual({
      currency: "USD",
      source: "builtin",
      total_cost_nanos: 2_176_940_000,
    })
  })
})

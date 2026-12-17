import { expect, test } from "bun:test"
import {
  BUILTIN_EXCHANGE_CURRENCIES,
  DEFAULT_CNY_PER_USD,
  DEFAULT_EUR_PER_USD,
  DEFAULT_EXCHANGE_RATES,
  DEFAULT_JPY_PER_USD,
  fromUsdCostNanos,
  getExchangeRatePerUsd,
  isValidExchangeRate,
  listSupportedCurrencies,
  MAX_EXCHANGE_RATE,
  MIN_EXCHANGE_RATE,
  normalizeCurrencyCode,
  normalizeExchangeRates,
  parseConfiguredExchangeRates,
  resolveUsdRate,
  sanitizeConfiguredExchangeRates,
  toUsdCostNanos,
} from "@copilot-api/core/currency"

test("uses built-in and custom USD exchange rates without mixing unconfigured currencies", () => {
  expect(DEFAULT_CNY_PER_USD).toBe(6.7)
  expect(DEFAULT_EUR_PER_USD).toBe(0.92)
  expect(DEFAULT_JPY_PER_USD).toBe(150)
  expect(DEFAULT_EXCHANGE_RATES).toEqual({ CNY: 6.7, EUR: 0.92, JPY: 150 })
  expect([...BUILTIN_EXCHANGE_CURRENCIES]).toEqual(["CNY", "EUR", "JPY"])
  expect(MIN_EXCHANGE_RATE).toBe(0.01)
  expect(MAX_EXCHANGE_RATE).toBe(100_000)

  expect(normalizeCurrencyCode(" eur ")).toBe("EUR")
  expect(normalizeCurrencyCode("US")).toBeNull()
  expect(normalizeCurrencyCode(123)).toBeNull()

  expect(isValidExchangeRate(7.2)).toBe(true)
  expect(isValidExchangeRate(MIN_EXCHANGE_RATE)).toBe(true)
  expect(isValidExchangeRate(MAX_EXCHANGE_RATE)).toBe(true)
  expect(isValidExchangeRate(0)).toBe(false)
  expect(isValidExchangeRate(1e-310)).toBe(false)
  expect(isValidExchangeRate(0.001)).toBe(false)
  expect(isValidExchangeRate(100_001)).toBe(false)
  expect(isValidExchangeRate(1e308)).toBe(false)
  expect(isValidExchangeRate(-1)).toBe(false)
  expect(isValidExchangeRate(Infinity)).toBe(false)
  expect(isValidExchangeRate("7.2")).toBe(false)

  expect(
    sanitizeConfiguredExchangeRates({
      cny: 7.2,
      gbp: 0.79,
      USD: 2,
      BAD: 0,
      toolong: 1,
    }),
  ).toEqual({ CNY: 7.2, GBP: 0.79 })
  expect(sanitizeConfiguredExchangeRates(null)).toEqual({})
  expect(normalizeExchangeRates({ GBP: 0.79 })).toEqual({
    CNY: 6.7,
    EUR: 0.92,
    JPY: 150,
    GBP: 0.79,
  })
  expect(listSupportedCurrencies({ HKD: 7.8, GBP: 0.79 })).toEqual([
    "USD",
    "CNY",
    "EUR",
    "JPY",
    "GBP",
    "HKD",
  ])

  expect(parseConfiguredExchangeRates({ gbp: 0.79, CNY: 7.2 })).toEqual({
    GBP: 0.79,
    CNY: 7.2,
  })
  expect(() => parseConfiguredExchangeRates(null)).toThrow()
  expect(() => parseConfiguredExchangeRates({ USD: 1 })).toThrow()
  expect(() => parseConfiguredExchangeRates({ BAD1: 1 })).toThrow()
  expect(() => parseConfiguredExchangeRates({ gbp: 0.79, GBP: 0.8 })).toThrow()
  expect(() => parseConfiguredExchangeRates({ GBP: 0.001 })).toThrow()

  expect(getExchangeRatePerUsd("USD")).toBe(1)
  expect(getExchangeRatePerUsd("EUR")).toBe(0.92)
  expect(getExchangeRatePerUsd("JPY")).toBe(150)
  expect(getExchangeRatePerUsd("GBP", { GBP: 0.79 })).toBe(0.79)
  expect(getExchangeRatePerUsd("CHF")).toBeUndefined()
  expect(resolveUsdRate("USD")).toBe(1)
  expect(resolveUsdRate("CNY", { CNY: 7.2 })).toBeCloseTo(1 / 7.2, 12)
  expect(resolveUsdRate("EUR")).toBeCloseTo(1 / 0.92, 12)
  expect(resolveUsdRate("JPY")).toBeCloseTo(1 / 150, 12)
  expect(resolveUsdRate("GBP", { GBP: 0.8 })).toBeCloseTo(1.25, 12)
  expect(resolveUsdRate("CHF")).toBeUndefined()

  expect(toUsdCostNanos("USD", 1_234_567)).toBe(1_234_567)
  expect(toUsdCostNanos("CNY", 6_700_000_000)).toBe(1_000_000_000)
  expect(toUsdCostNanos("CNY", 7_200_000_000, { CNY: 7.2 })).toBe(1_000_000_000)
  expect(toUsdCostNanos("EUR", 920_000_000)).toBe(1_000_000_000)
  expect(toUsdCostNanos("JPY", 150_000_000_000)).toBe(1_000_000_000)
  expect(toUsdCostNanos("GBP", 800_000_000, { GBP: 0.8 })).toBe(1_000_000_000)
  expect(toUsdCostNanos("CNY", 0)).toBe(0)
  expect(toUsdCostNanos("CHF", 100)).toBeNull()
  expect(toUsdCostNanos("USD", NaN)).toBeNull()
  expect(toUsdCostNanos("USD", -1)).toBeNull()

  expect(fromUsdCostNanos("USD", 1_234_567)).toBe(1_234_567)
  expect(fromUsdCostNanos("CNY", 1_000_000_000)).toBe(6_700_000_000)
  expect(fromUsdCostNanos("CNY", 1_000_000_000, { CNY: 7.2 })).toBe(
    7_200_000_000,
  )
  expect(fromUsdCostNanos("EUR", 1_000_000_000)).toBe(920_000_000)
  expect(fromUsdCostNanos("JPY", 1_000_000_000)).toBe(150_000_000_000)
  expect(fromUsdCostNanos("GBP", 1_000_000_000, { GBP: 0.8 })).toBe(800_000_000)
  expect(fromUsdCostNanos("CHF", 100)).toBeNull()
  expect(fromUsdCostNanos("CNY", -1)).toBeNull()
})

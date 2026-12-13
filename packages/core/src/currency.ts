export const COST_NANOS_PER_UNIT = 1_000_000_000

export function toCostNanos(amount: number): number {
  return Math.round(amount * COST_NANOS_PER_UNIT)
}

export function isValidCostAmount(amount: unknown): amount is number {
  return (
    typeof amount === "number"
    && amount >= 0
    && Number.isSafeInteger(toCostNanos(amount))
  )
}

export const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/
// Shared defaults (CNY 6.7 matches the OpenCode model catalog).
export const DEFAULT_CNY_PER_USD = 6.7
export const DEFAULT_EUR_PER_USD = 0.92
export const DEFAULT_JPY_PER_USD = 150
export const MIN_EXCHANGE_RATE = 0.01
export const MAX_EXCHANGE_RATE = 100_000

export const DEFAULT_EXCHANGE_RATES: Readonly<Record<string, number>> = {
  CNY: DEFAULT_CNY_PER_USD,
  EUR: DEFAULT_EUR_PER_USD,
  JPY: DEFAULT_JPY_PER_USD,
}

export const BUILTIN_EXCHANGE_CURRENCIES = ["CNY", "EUR", "JPY"] as const

export type ExchangeRatesConfig = Record<string, number>

export function normalizeCurrencyCode(currency: unknown): string | null {
  if (typeof currency !== "string") return null
  const normalized = currency.trim().toUpperCase()
  return CURRENCY_CODE_PATTERN.test(normalized) ? normalized : null
}

export function isValidExchangeRate(rate: unknown): rate is number {
  return (
    typeof rate === "number"
    && Number.isFinite(rate)
    && rate >= MIN_EXCHANGE_RATE
    && rate <= MAX_EXCHANGE_RATE
  )
}

export function sanitizeConfiguredExchangeRates(
  rates: unknown,
): ExchangeRatesConfig {
  const result: ExchangeRatesConfig = {}
  if (typeof rates !== "object" || rates === null || Array.isArray(rates)) {
    return result
  }
  for (const [rawCode, rawRate] of Object.entries(rates)) {
    const code = normalizeCurrencyCode(rawCode)
    if (!code || code === "USD" || !isValidExchangeRate(rawRate)) continue
    result[code] = rawRate
  }
  return result
}

export function parseConfiguredExchangeRates(
  rates: unknown,
): ExchangeRatesConfig {
  if (typeof rates !== "object" || rates === null || Array.isArray(rates)) {
    throw new Error(
      "Exchange rates must be an object mapping currencies to rates",
    )
  }
  const result: ExchangeRatesConfig = {}
  for (const [rawCode, rawRate] of Object.entries(rates)) {
    const code = normalizeCurrencyCode(rawCode)
    if (!code || code === "USD") {
      throw new Error(
        `Invalid currency '${rawCode}'. Use a 3-letter ISO code other than USD.`,
      )
    }
    if (Object.hasOwn(result, code)) {
      throw new Error(`Duplicate currency '${code}' in exchange rates.`)
    }
    if (!isValidExchangeRate(rawRate)) {
      throw new Error(
        `Exchange rate for '${code}' must be between ${MIN_EXCHANGE_RATE} and ${MAX_EXCHANGE_RATE}.`,
      )
    }
    result[code] = rawRate
  }
  return result
}

export function normalizeExchangeRates(rates: unknown): ExchangeRatesConfig {
  return {
    ...DEFAULT_EXCHANGE_RATES,
    ...sanitizeConfiguredExchangeRates(rates),
  }
}

export function listSupportedCurrencies(
  exchangeRates?: ExchangeRatesConfig,
): Array<string> {
  const effective = normalizeExchangeRates(exchangeRates)
  const builtins = new Set<string>(["USD", ...BUILTIN_EXCHANGE_CURRENCIES])
  const extras = Object.keys(effective)
    .filter((code) => !builtins.has(code))
    .toSorted()
  return ["USD", ...BUILTIN_EXCHANGE_CURRENCIES, ...extras]
}

export function getExchangeRatePerUsd(
  currency: string | null | undefined,
  exchangeRates?: ExchangeRatesConfig,
): number | undefined {
  const code = normalizeCurrencyCode(currency)
  if (!code) return undefined
  if (code === "USD") return 1
  if (exchangeRates) {
    for (const [rawCode, rawRate] of Object.entries(exchangeRates)) {
      if (normalizeCurrencyCode(rawCode) === code) {
        if (isValidExchangeRate(rawRate)) return rawRate
        continue
      }
    }
  }
  const builtIn = DEFAULT_EXCHANGE_RATES[code]
  return builtIn !== undefined && isValidExchangeRate(builtIn) ?
      builtIn
    : undefined
}

export function resolveUsdRate(
  currency: string | null,
  exchangeRates?: ExchangeRatesConfig,
): number | undefined {
  const ratePerUsd = getExchangeRatePerUsd(currency, exchangeRates)
  return ratePerUsd === undefined ? undefined : 1 / ratePerUsd
}

export function toUsdCostNanos(
  currency: string,
  costNanos: number,
  exchangeRates?: ExchangeRatesConfig,
): number | null {
  if (!Number.isSafeInteger(costNanos) || costNanos < 0) {
    return null
  }
  const ratePerUsd = getExchangeRatePerUsd(currency, exchangeRates)
  if (ratePerUsd === undefined) {
    return null
  }
  if (ratePerUsd === 1) return costNanos
  const converted = Math.round(costNanos / ratePerUsd)
  return Number.isSafeInteger(converted) && converted >= 0 ? converted : null
}

export function fromUsdCostNanos(
  currency: string,
  usdCostNanos: number,
  exchangeRates?: ExchangeRatesConfig,
): number | null {
  if (!Number.isSafeInteger(usdCostNanos) || usdCostNanos < 0) {
    return null
  }
  const ratePerUsd = getExchangeRatePerUsd(currency, exchangeRates)
  if (ratePerUsd === undefined) {
    return null
  }
  if (ratePerUsd === 1) return usdCostNanos
  const converted = Math.round(usdCostNanos * ratePerUsd)
  return Number.isSafeInteger(converted) && converted >= 0 ? converted : null
}

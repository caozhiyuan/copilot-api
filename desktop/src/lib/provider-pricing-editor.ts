import type { ExchangeRatesConfig } from '@copilot-api/core/currency'
import {
  arePricingConfigsEqual,
  convertPricingCurrency,
  hasPricingRate,
  isForbiddenModelKey,
  managedTokenUsagePricingSchema,
  normalizePricingCurrency,
  scalePricingConfig,
  stripEmptyPricingFields,
} from '@copilot-api/core/pricing'
import type {
  TokenUsagePeakWindow,
  TokenUsagePricingConfig,
  TokenUsagePricingTier,
} from '@copilot-api/core/types/pricing'
import type {
  ModelsDevPricingTemplateModel,
  ProviderModelPricingEntry,
  ProviderPricingInfo,
} from '../../shared/types/ipc'

export interface ProviderPricingDraft {
  pricingCurrency?: string | null
  modelPricing: Record<string, TokenUsagePricingConfig | null>
}

export interface EffectiveProviderPricingView {
  configuredCurrency?: string
  defaultCurrency: string | null
  effectiveCustomCurrency: string | null
  catalogSource: ProviderPricingInfo['catalogSource']
  models: ProviderModelPricingEntry[]
  customCount: number
}

export interface PricingRateStrings {
  input: string
  output: string
  cachedInput: string
  cacheCreationInput: string
  explicitCachedInput: string
}

export interface PricingTierFormRow extends PricingRateStrings {
  maxInputTokens: string
}

export interface PeakWindowFormRow {
  startTime: string
  endTime: string
  weekdays: number[]
}

export interface PricingFormState extends PricingRateStrings {
  modelId: string
  tiers: PricingTierFormRow[]
  peakWindows: PeakWindowFormRow[]
  offPeak: PricingRateStrings
}

export type PricingFormErrorCode =
  | 'modelIdRequired'
  | 'invalidModelId'
  | 'invalidNumber'
  | 'invalidMaxInputTokens'
  | 'duplicateTierLimit'
  | 'multipleUnboundedTiers'
  | 'emptyTier'
  | 'invalidTime'
  | 'peakEndBeforeStart'
  | 'peakMissingOffPeak'
  | 'offPeakMissingPeak'
  | 'emptyPricing'

export interface PricingFormValidationError {
  code: PricingFormErrorCode
  detail?: string
}

export interface PrefillDefaultPricingResult {
  pricing?: TokenUsagePricingConfig
  converted: boolean
  unconvertible: boolean
  fromCurrency: string
  toCurrency: string
}

export function resolvePrefillDefaultPricing(
  entry:
    | Pick<ProviderModelPricingEntry, 'defaultCurrency' | 'defaultPricing'>
    | undefined,
  targetCurrency: string | null | undefined,
  exchangeRates?: ExchangeRatesConfig,
): PrefillDefaultPricingResult | null {
  if (!entry?.defaultPricing) return null
  const fromCurrency = normalizePricingCurrency(entry.defaultCurrency) ?? 'USD'
  const toCurrency = normalizePricingCurrency(targetCurrency) ?? 'USD'
  if (fromCurrency === toCurrency) {
    return {
      pricing: entry.defaultPricing,
      converted: false,
      unconvertible: false,
      fromCurrency,
      toCurrency,
    }
  }
  const converted = convertPricingCurrency(
    entry.defaultPricing,
    fromCurrency,
    toCurrency,
    exchangeRates,
  )
  if (!converted) {
    return {
      converted: false,
      unconvertible: true,
      fromCurrency,
      toCurrency,
    }
  }
  return {
    pricing: converted,
    converted: true,
    unconvertible: false,
    fromCurrency,
    toCurrency,
  }
}

export function getCurrencySymbol(currency: string | null | undefined): string {
  const normalized = normalizePricingCurrency(currency)
  if (normalized === 'USD') return '$'
  if (normalized === 'CNY') return '¥'
  if (normalized === 'EUR') return '€'
  if (normalized === 'JPY') return 'JP¥'
  return normalized ? `${normalized} ` : ''
}

export function formatPriceNumber(value: number): string {
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return String(rounded)
}

export function formatUnitPrice(
  value: number | undefined,
  currency: string | null | undefined,
): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  return `${getCurrencySymbol(currency)}${formatPriceNumber(value)}`
}

export function getPrimaryDisplayRates(
  pricing: TokenUsagePricingConfig | undefined,
): TokenUsagePricingTier | undefined {
  if (!pricing) return undefined
  if (hasPricingRate(pricing)) return pricing
  const tiers = pricing.tiers
  if (!tiers?.length) return undefined
  const sorted = [...tiers].sort(
    (left, right) =>
      (left.maxInputTokens ?? Number.POSITIVE_INFINITY)
      - (right.maxInputTokens ?? Number.POSITIVE_INFINITY),
  )
  return sorted[0]
}

export function formatUtcMinutesToTime(minutes: number): string {
  const clamped = Math.max(0, Math.min(1_440, Math.round(minutes)))
  const hours = Math.floor(clamped / 60)
  const mins = clamped % 60
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`
}

export function parseUtcTimeToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value.trim())
  if (!match) return null
  const hours = Number.parseInt(match[1], 10)
  const minutes = Number.parseInt(match[2], 10)
  if (minutes < 0 || minutes > 59) return null
  if (hours === 24 && minutes === 0) return 1_440
  if (hours < 0 || hours > 23) return null
  return hours * 60 + minutes
}

function emptyRateStrings(): PricingRateStrings {
  return {
    input: '',
    output: '',
    cachedInput: '',
    cacheCreationInput: '',
    explicitCachedInput: '',
  }
}

function toRateStrings(
  tier: TokenUsagePricingTier | undefined,
): PricingRateStrings {
  return {
    input: tier?.input !== undefined ? formatPriceNumber(tier.input) : '',
    output: tier?.output !== undefined ? formatPriceNumber(tier.output) : '',
    cachedInput:
      tier?.cachedInput !== undefined ?
        formatPriceNumber(tier.cachedInput)
      : '',
    cacheCreationInput:
      tier?.cacheCreationInput !== undefined ?
        formatPriceNumber(tier.cacheCreationInput)
      : '',
    explicitCachedInput:
      tier?.explicitCachedInput !== undefined ?
        formatPriceNumber(tier.explicitCachedInput)
      : '',
  }
}

export function createEmptyTierRow(): PricingTierFormRow {
  return { maxInputTokens: '', ...emptyRateStrings() }
}

export function createEmptyPeakWindowRow(): PeakWindowFormRow {
  return { startTime: '00:00', endTime: '08:00', weekdays: [] }
}

export function pricingConfigToFormState(
  modelId: string,
  pricing?: TokenUsagePricingConfig,
): PricingFormState {
  const tiers = (pricing?.tiers ?? []).map((tier) => ({
    maxInputTokens:
      tier.maxInputTokens !== undefined ? String(tier.maxInputTokens) : '',
    ...toRateStrings(tier),
  }))
  const peakWindows = (pricing?.peakWindows ?? []).map((window) => ({
    startTime: formatUtcMinutesToTime(window.startMinuteUtc),
    endTime: formatUtcMinutesToTime(window.endMinuteUtc),
    weekdays:
      window.weekdays?.length ?
        [...new Set(window.weekdays)].sort((a, b) => a - b)
      : [],
  }))
  return {
    modelId,
    ...toRateStrings(pricing),
    tiers,
    peakWindows,
    offPeak: toRateStrings(pricing?.offPeak),
  }
}

function parseOptionalPriceField(
  raw: string,
): { ok: true; value?: number } | { ok: false } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: undefined }
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) return { ok: false }
  return { ok: true, value: parsed }
}

function parseRateStrings(
  rates: PricingRateStrings,
): { ok: true; tier: TokenUsagePricingTier } | { ok: false } {
  const fields = [
    'input',
    'output',
    'cachedInput',
    'cacheCreationInput',
    'explicitCachedInput',
  ] as const
  const tier: TokenUsagePricingTier = {}
  for (const field of fields) {
    const parsed = parseOptionalPriceField(rates[field])
    if (!parsed.ok) return { ok: false }
    if (parsed.value !== undefined) tier[field] = parsed.value
  }
  return { ok: true, tier }
}

export function formStateToPricingConfig(
  form: PricingFormState,
):
  | { ok: true; modelId: string; pricing: TokenUsagePricingConfig }
  | { ok: false; error: PricingFormValidationError } {
  const modelId = form.modelId.trim()
  if (!modelId) {
    return { ok: false, error: { code: 'modelIdRequired' } }
  }
  if (isForbiddenModelKey(modelId)) {
    return { ok: false, error: { code: 'invalidModelId' } }
  }

  const baseRates = parseRateStrings(form)
  if (!baseRates.ok) {
    return { ok: false, error: { code: 'invalidNumber' } }
  }

  const tiers: TokenUsagePricingTier[] = []
  let unboundedCount = 0
  const seenLimits = new Set<number>()
  for (const row of form.tiers) {
    const parsedRow = parseRateStrings(row)
    if (!parsedRow.ok) {
      return { ok: false, error: { code: 'invalidNumber' } }
    }
    const rawLimit = row.maxInputTokens.trim()
    let maxInputTokens: number | undefined
    if (rawLimit) {
      const parsedLimit = Number(rawLimit)
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        return { ok: false, error: { code: 'invalidMaxInputTokens' } }
      }
      if (seenLimits.has(parsedLimit)) {
        return { ok: false, error: { code: 'duplicateTierLimit' } }
      }
      seenLimits.add(parsedLimit)
      maxInputTokens = parsedLimit
    } else {
      unboundedCount += 1
      if (unboundedCount > 1) {
        return { ok: false, error: { code: 'multipleUnboundedTiers' } }
      }
    }
    if (!hasPricingRate(parsedRow.tier)) {
      return { ok: false, error: { code: 'emptyTier' } }
    }
    tiers.push({
      ...parsedRow.tier,
      ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    })
  }

  const offPeakParsed = parseRateStrings(form.offPeak)
  if (!offPeakParsed.ok) {
    return { ok: false, error: { code: 'invalidNumber' } }
  }
  const hasOffPeak = hasPricingRate(offPeakParsed.tier)

  const peakWindows: TokenUsagePeakWindow[] = []
  for (const row of form.peakWindows) {
    const startMinuteUtc = parseUtcTimeToMinutes(row.startTime)
    const endMinuteUtc = parseUtcTimeToMinutes(row.endTime)
    if (startMinuteUtc === null || endMinuteUtc === null) {
      return { ok: false, error: { code: 'invalidTime' } }
    }
    if (endMinuteUtc <= startMinuteUtc) {
      return { ok: false, error: { code: 'peakEndBeforeStart' } }
    }
    const weekdays = [...new Set(row.weekdays)]
      .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
      .sort((a, b) => a - b)
    peakWindows.push({
      startMinuteUtc,
      endMinuteUtc,
      ...(weekdays.length > 0 && weekdays.length < 7 ? { weekdays } : {}),
    })
  }

  if (peakWindows.length > 0 && !hasOffPeak) {
    return { ok: false, error: { code: 'peakMissingOffPeak' } }
  }
  if (hasOffPeak && peakWindows.length === 0) {
    return { ok: false, error: { code: 'offPeakMissingPeak' } }
  }

  const candidate = stripEmptyPricingFields({
    ...baseRates.tier,
    ...(tiers.length > 0 ? { tiers } : {}),
    ...(peakWindows.length > 0 ? { peakWindows } : {}),
    ...(hasOffPeak ? { offPeak: offPeakParsed.tier } : {}),
  })

  const validation = managedTokenUsagePricingSchema.safeParse(candidate)
  if (!validation.success) {
    return {
      ok: false,
      error: {
        code: 'emptyPricing',
        detail: validation.error.issues[0]?.message,
      },
    }
  }

  return { ok: true, modelId, pricing: candidate }
}

export function hasPricingDraftChanges(
  draft: ProviderPricingDraft | undefined,
): boolean {
  if (!draft) return false
  return (
    draft.pricingCurrency !== undefined
    || Object.keys(draft.modelPricing).length > 0
  )
}

export function buildEffectiveProviderPricing(
  base: ProviderPricingInfo | undefined,
  draft: ProviderPricingDraft | undefined,
  discoveredModels: string[] = [],
): EffectiveProviderPricingView {
  const baseCurrency = base?.configuredCurrency
  const configuredCurrency =
    draft?.pricingCurrency === null ? undefined
    : draft?.pricingCurrency !== undefined ? draft.pricingCurrency
    : baseCurrency
  const defaultCurrency = base?.defaultCurrency ?? null
  const effectiveCustomCurrency = configuredCurrency ?? defaultCurrency

  const byModel = new Map<string, ProviderModelPricingEntry>()
  for (const entry of base?.models ?? []) {
    byModel.set(entry.modelId, entry)
  }

  const allIds = new Set<string>(byModel.keys())
  for (const modelId of discoveredModels) {
    const trimmed = modelId.trim()
    if (trimmed) allIds.add(trimmed)
  }
  for (const [modelId, override] of Object.entries(draft?.modelPricing ?? {})) {
    if (override !== null) allIds.add(modelId)
  }

  const models: ProviderModelPricingEntry[] = [...allIds]
    .sort((left, right) => left.localeCompare(right, 'en'))
    .map((modelId) => {
      const existing = byModel.get(modelId)
      const hasDraftOverride =
        draft !== undefined && Object.hasOwn(draft.modelPricing, modelId)
      const draftValue =
        hasDraftOverride ? draft.modelPricing[modelId] : undefined
      const configuredPricing =
        hasDraftOverride ?
          (draftValue ?? undefined)
        : existing?.configuredPricing

      if (configuredPricing) {
        return {
          modelId,
          configuredPricing,
          ...(existing?.defaultPricing ?
            { defaultPricing: existing.defaultPricing }
          : {}),
          ...(existing?.defaultSource ?
            { defaultSource: existing.defaultSource }
          : {}),
          ...(existing?.defaultCurrency ?
            { defaultCurrency: existing.defaultCurrency }
          : {}),
          ...(existing?.builtinImagePricing ?
            { builtinImagePricing: existing.builtinImagePricing }
          : {}),
          effectiveSource: 'config',
          effectiveCurrency: effectiveCustomCurrency,
          effectivePricing: configuredPricing,
        }
      }

      if (existing?.defaultSource) {
        return {
          modelId,
          ...(existing.defaultPricing ?
            { defaultPricing: existing.defaultPricing }
          : {}),
          defaultSource: existing.defaultSource,
          defaultCurrency: existing.defaultCurrency,
          ...(existing.builtinImagePricing ?
            { builtinImagePricing: existing.builtinImagePricing }
          : {}),
          effectiveSource: existing.defaultSource,
          effectiveCurrency: existing.defaultCurrency ?? null,
          ...(existing.defaultPricing ?
            { effectivePricing: existing.defaultPricing }
          : {}),
        }
      }

      return {
        modelId,
        effectiveSource: 'none',
        effectiveCurrency: null,
      }
    })

  return {
    ...(configuredCurrency ? { configuredCurrency } : {}),
    defaultCurrency,
    effectiveCustomCurrency,
    catalogSource: base?.catalogSource ?? null,
    models,
    customCount: models.filter((entry) => entry.configuredPricing !== undefined)
      .length,
  }
}

export function applyPricingDraftCurrencyUpdate(
  base: ProviderPricingInfo | undefined,
  draft: ProviderPricingDraft | undefined,
  nextCurrency: string | null,
): ProviderPricingDraft {
  const normalizedNext =
    nextCurrency === null ? null : normalizePricingCurrency(nextCurrency)
  const originalCurrency = base?.configuredCurrency ?? null
  const modelPricing = { ...(draft?.modelPricing ?? {}) }

  if (normalizedNext === originalCurrency) {
    return { modelPricing }
  }
  return {
    pricingCurrency: normalizedNext,
    modelPricing,
  }
}

export function applyPricingDraftModelUpdate(
  base: ProviderPricingInfo | undefined,
  draft: ProviderPricingDraft | undefined,
  modelId: string,
  nextPricing: TokenUsagePricingConfig | null,
): ProviderPricingDraft {
  const trimmedId = modelId.trim()
  if (!trimmedId || isForbiddenModelKey(trimmedId)) {
    return {
      ...(draft?.pricingCurrency !== undefined ?
        { pricingCurrency: draft.pricingCurrency }
      : {}),
      modelPricing: { ...(draft?.modelPricing ?? {}) },
    }
  }
  const originalEntry = base?.models.find(
    (entry) => entry.modelId === trimmedId,
  )
  const originalConfigured = originalEntry?.configuredPricing
  const nextModelPricing = { ...(draft?.modelPricing ?? {}) }

  if (nextPricing === null) {
    if (originalConfigured === undefined) {
      delete nextModelPricing[trimmedId]
    } else {
      nextModelPricing[trimmedId] = null
    }
  } else {
    const cleaned = stripEmptyPricingFields(nextPricing)
    if (arePricingConfigsEqual(cleaned, originalConfigured)) {
      delete nextModelPricing[trimmedId]
    } else {
      nextModelPricing[trimmedId] = cleaned
    }
  }

  let nextCurrency = draft?.pricingCurrency
  if (nextPricing !== null) {
    const effectiveCurrency =
      (nextCurrency === null ? null : (
        (nextCurrency ?? base?.configuredCurrency)
      ))
      ?? base?.defaultCurrency
      ?? null
    if (!effectiveCurrency) {
      nextCurrency = 'USD'
    }
  }

  return {
    ...(nextCurrency !== undefined ? { pricingCurrency: nextCurrency } : {}),
    modelPricing: nextModelPricing,
  }
}

export function applyModelsDevTemplateImport(
  base: ProviderPricingInfo | undefined,
  draft: ProviderPricingDraft | undefined,
  models: ModelsDevPricingTemplateModel[],
  options: { multiplier: number; mode: 'fill-missing' | 'overwrite' },
): {
  draft: ProviderPricingDraft
  importedCount: number
  skippedCount: number
} {
  let nextDraft: ProviderPricingDraft = {
    ...(draft?.pricingCurrency !== undefined ?
      { pricingCurrency: draft.pricingCurrency }
    : {}),
    modelPricing: { ...(draft?.modelPricing ?? {}) },
  }
  const currentView = buildEffectiveProviderPricing(base, nextDraft)
  const existingCustom = new Set(
    currentView.models
      .filter((entry) => entry.configuredPricing !== undefined)
      .map((entry) => entry.modelId),
  )

  let importedCount = 0
  let skippedCount = 0
  for (const template of models) {
    if (options.mode === 'fill-missing' && existingCustom.has(template.id)) {
      skippedCount += 1
      continue
    }
    const scaled = scalePricingConfig(template.pricing, options.multiplier)
    nextDraft = applyPricingDraftModelUpdate(
      base,
      nextDraft,
      template.id,
      scaled,
    )
    importedCount += 1
  }

  return { draft: nextDraft, importedCount, skippedCount }
}

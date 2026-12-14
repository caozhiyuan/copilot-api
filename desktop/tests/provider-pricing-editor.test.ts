import { describe, expect, test } from 'bun:test'
import {
  buildProviderManagementUpdate,
  createProviderDrafts,
} from '../src/lib/provider-management-editor'
import {
  applyModelsDevTemplateImport,
  applyPricingDraftCurrencyUpdate,
  applyPricingDraftModelUpdate,
  buildEffectiveProviderPricing,
  createEmptyPeakWindowRow,
  createEmptyTierRow,
  formatPriceNumber,
  formatUnitPrice,
  formatUtcMinutesToTime,
  formStateToPricingConfig,
  getCurrencySymbol,
  getPrimaryDisplayRates,
  hasPricingDraftChanges,
  parseUtcTimeToMinutes,
  pricingConfigToFormState,
  resolvePrefillDefaultPricing,
} from '../src/lib/provider-pricing-editor'
import type {
  ProviderManagementConfig,
  ProviderPricingInfo,
} from '../shared/types/ipc'

describe('provider pricing editor helpers', () => {
  test('formats currencies, prices, primary tier rates, and UTC times', () => {
    expect(getCurrencySymbol('USD')).toBe('$')
    expect(getCurrencySymbol('CNY')).toBe('¥')
    expect(getCurrencySymbol('EUR')).toBe('€')
    expect(getCurrencySymbol('JPY')).toBe('JP¥')
    expect(getCurrencySymbol('CHF')).toBe('CHF ')
    expect(getCurrencySymbol(null)).toBe('')

    expect(formatPriceNumber(0.30000000000004)).toBe('0.3')
    expect(formatUnitPrice(2.5, 'USD')).toBe('$2.5')
    expect(formatUnitPrice(undefined, 'USD')).toBe('—')

    expect(
      getPrimaryDisplayRates({
        tiers: [
          { input: 4, output: 12 },
          { maxInputTokens: 200_000, input: 2, output: 6 },
        ],
      }),
    ).toEqual({ maxInputTokens: 200_000, input: 2, output: 6 })
    expect(getPrimaryDisplayRates(undefined)).toBeUndefined()

    expect(formatUtcMinutesToTime(0)).toBe('00:00')
    expect(formatUtcMinutesToTime(990)).toBe('16:30')
    expect(formatUtcMinutesToTime(1440)).toBe('24:00')
    expect(parseUtcTimeToMinutes('00:00')).toBe(0)
    expect(parseUtcTimeToMinutes('24:00')).toBe(1440)
    expect(parseUtcTimeToMinutes('24:30')).toBeNull()
    expect(parseUtcTimeToMinutes('25:00')).toBeNull()
    expect(parseUtcTimeToMinutes('bad')).toBeNull()
  })

  test('round-trips flat, tiered, and peak/off-peak form state and reports validation errors', () => {
    const original = {
      input: 2,
      output: 10,
      cachedInput: 0.2,
      cacheCreationInput: 2.5,
      explicitCachedInput: 0.1,
      tiers: [
        { maxInputTokens: 200_000, input: 2, output: 10 },
        { input: 4, output: 20 },
      ],
      peakWindows: [
        { startMinuteUtc: 60, endMinuteUtc: 540, weekdays: [1, 5] },
      ],
      offPeak: { input: 1, output: 5 },
    }
    const form = pricingConfigToFormState('gpt-6-sol', original)
    const parsed = formStateToPricingConfig(form)
    expect(parsed).toEqual({
      ok: true,
      modelId: 'gpt-6-sol',
      pricing: original,
    })

    expect(formStateToPricingConfig({ ...form, modelId: '   ' })).toEqual({
      ok: false,
      error: { code: 'modelIdRequired' },
    })

    expect(formStateToPricingConfig({ ...form, input: '-1' })).toEqual({
      ok: false,
      error: { code: 'invalidNumber' },
    })

    expect(
      formStateToPricingConfig({
        ...pricingConfigToFormState('m'),
        tiers: [{ ...createEmptyTierRow(), maxInputTokens: '0', input: '1' }],
      }),
    ).toEqual({ ok: false, error: { code: 'invalidMaxInputTokens' } })

    expect(
      formStateToPricingConfig({
        ...pricingConfigToFormState('m'),
        tiers: [
          { ...createEmptyTierRow(), maxInputTokens: '1000', input: '1' },
          { ...createEmptyTierRow(), maxInputTokens: '1000', input: '2' },
        ],
      }),
    ).toEqual({ ok: false, error: { code: 'duplicateTierLimit' } })

    expect(
      formStateToPricingConfig({
        ...pricingConfigToFormState('m'),
        tiers: [
          { ...createEmptyTierRow(), input: '1' },
          { ...createEmptyTierRow(), input: '2' },
        ],
      }),
    ).toEqual({ ok: false, error: { code: 'multipleUnboundedTiers' } })

    expect(
      formStateToPricingConfig({
        ...pricingConfigToFormState('m'),
        tiers: [createEmptyTierRow()],
      }),
    ).toEqual({ ok: false, error: { code: 'emptyTier' } })

    expect(
      formStateToPricingConfig({
        ...pricingConfigToFormState('m', { input: 1 }),
        peakWindows: [{ ...createEmptyPeakWindowRow(), startTime: '99:00' }],
        offPeak: { ...pricingConfigToFormState('m').offPeak, input: '0.5' },
      }),
    ).toEqual({ ok: false, error: { code: 'invalidTime' } })

    expect(
      formStateToPricingConfig({
        ...pricingConfigToFormState('m', { input: 1 }),
        peakWindows: [{ startTime: '10:00', endTime: '08:00', weekdays: [] }],
        offPeak: { ...pricingConfigToFormState('m').offPeak, input: '0.5' },
      }),
    ).toEqual({ ok: false, error: { code: 'peakEndBeforeStart' } })

    expect(
      formStateToPricingConfig({
        ...pricingConfigToFormState('m', { input: 1 }),
        peakWindows: [createEmptyPeakWindowRow()],
      }),
    ).toEqual({ ok: false, error: { code: 'peakMissingOffPeak' } })

    expect(
      formStateToPricingConfig({
        ...pricingConfigToFormState('m', { input: 1 }),
        offPeak: { ...pricingConfigToFormState('m').offPeak, input: '0.5' },
      }),
    ).toEqual({ ok: false, error: { code: 'offPeakMissingPeak' } })

    expect(formStateToPricingConfig(pricingConfigToFormState('m')).ok).toBe(
      false,
    )
  })

  test('computes effective drafts, auto-sets USD for custom providers, imports templates, and builds update deltas', () => {
    const relayBase: ProviderPricingInfo = {
      name: 'relay',
      editable: true,
      defaultCurrency: null,
      catalogSource: null,
      models: [],
    }
    const dashBase: ProviderPricingInfo = {
      name: 'dashscope',
      editable: true,
      configuredCurrency: 'CNY',
      defaultCurrency: 'CNY',
      catalogSource: { kind: 'models.dev', providerId: 'alibaba-cn' },
      models: [
        {
          modelId: 'qwen-max',
          defaultPricing: { input: 2, output: 6 },
          defaultSource: 'models.dev',
          defaultCurrency: 'USD',
          effectiveSource: 'models.dev',
          effectiveCurrency: 'USD',
          effectivePricing: { input: 2, output: 6 },
        },
        {
          modelId: 'qwen-custom',
          configuredPricing: { input: 1, output: 3 },
          effectiveSource: 'config',
          effectiveCurrency: 'CNY',
          effectivePricing: { input: 1, output: 3 },
        },
      ],
    }

    // Adding first custom model to manual provider auto-sets pricingCurrency = USD.
    let relayDraft = applyPricingDraftModelUpdate(
      relayBase,
      undefined,
      'gpt-5',
      { input: 1, output: 4 },
    )
    expect(relayDraft).toEqual({
      pricingCurrency: 'USD',
      modelPricing: { 'gpt-5': { input: 1, output: 4 } },
    })
    expect(hasPricingDraftChanges(relayDraft)).toBe(true)

    // Importing templates in fill-missing mode skips existing gpt-5 and scales claude.
    const imported = applyModelsDevTemplateImport(
      relayBase,
      relayDraft,
      [
        { id: 'gpt-5', name: 'GPT-5', pricing: { input: 10, output: 30 } },
        { id: 'claude', name: 'Claude', pricing: { input: 3, output: 15 } },
      ],
      { multiplier: 0.5, mode: 'fill-missing' },
    )
    expect(imported.importedCount).toBe(1)
    expect(imported.skippedCount).toBe(1)
    relayDraft = imported.draft
    expect(relayDraft.modelPricing.claude).toEqual({ input: 1.5, output: 7.5 })
    expect(relayDraft.modelPricing['gpt-5']).toEqual({ input: 1, output: 4 })

    const view = buildEffectiveProviderPricing(relayBase, relayDraft, [
      'discovered-only',
    ])
    expect(view.customCount).toBe(2)
    expect(
      view.models.find((m) => m.modelId === 'discovered-only')?.effectiveSource,
    ).toBe('none')

    // No-op currency/model updates collapse cleanly.
    let dashDraft = applyPricingDraftCurrencyUpdate(dashBase, undefined, 'USD')
    dashDraft = applyPricingDraftCurrencyUpdate(dashBase, dashDraft, 'CNY')
    expect(hasPricingDraftChanges(dashDraft)).toBe(false)

    dashDraft = applyPricingDraftModelUpdate(
      dashBase,
      undefined,
      'qwen-custom',
      null,
    )
    dashDraft = applyPricingDraftModelUpdate(dashBase, dashDraft, 'qwen-max', {
      input: 10,
      output: 20,
    })

    const mgmtConfig: ProviderManagementConfig = {
      configPath: 'config.json',
      revision: 'rev-1',
      providers: [
        { name: 'dashscope', type: 'openai-compatible', enabled: true },
        { name: 'relay', type: 'openai-compatible', enabled: true },
      ],
    }
    const update = buildProviderManagementUpdate(
      createProviderDrafts(mgmtConfig),
      mgmtConfig,
      { dashscope: dashDraft, relay: relayDraft },
    )
    expect(update).toEqual({
      revision: 'rev-1',
      providers: {
        dashscope: {
          modelPricing: {
            'qwen-custom': null,
            'qwen-max': { input: 10, output: 20 },
          },
        },
        relay: {
          pricingCurrency: 'USD',
          modelPricing: {
            'gpt-5': { input: 1, output: 4 },
            claude: { input: 1.5, output: 7.5 },
          },
        },
      },
    })
  })

  test('converts USD/CNY defaults on prefill and blocks forbidden model keys', () => {
    const usdEntry = {
      defaultCurrency: 'USD',
      defaultPricing: { input: 2, output: 6, cachedInput: 0.5 },
    }
    expect(resolvePrefillDefaultPricing(usdEntry, 'USD')).toEqual({
      pricing: { input: 2, output: 6, cachedInput: 0.5 },
      converted: false,
      unconvertible: false,
      fromCurrency: 'USD',
      toCurrency: 'USD',
    })
    expect(resolvePrefillDefaultPricing(usdEntry, 'CNY')).toEqual({
      pricing: { input: 13.4, output: 40.2, cachedInput: 3.35 },
      converted: true,
      unconvertible: false,
      fromCurrency: 'USD',
      toCurrency: 'CNY',
    })
    expect(resolvePrefillDefaultPricing(usdEntry, 'EUR')).toEqual({
      pricing: { input: 1.84, output: 5.52, cachedInput: 0.46 },
      converted: true,
      unconvertible: false,
      fromCurrency: 'USD',
      toCurrency: 'EUR',
    })
    expect(resolvePrefillDefaultPricing(usdEntry, 'JPY')).toEqual({
      pricing: { input: 300, output: 900, cachedInput: 75 },
      converted: true,
      unconvertible: false,
      fromCurrency: 'USD',
      toCurrency: 'JPY',
    })
    expect(resolvePrefillDefaultPricing(usdEntry, 'GBP', { GBP: 0.8 })).toEqual(
      {
        pricing: { input: 1.6, output: 4.8, cachedInput: 0.4 },
        converted: true,
        unconvertible: false,
        fromCurrency: 'USD',
        toCurrency: 'GBP',
      },
    )
    expect(resolvePrefillDefaultPricing(usdEntry, 'CHF')).toEqual({
      converted: false,
      unconvertible: true,
      fromCurrency: 'USD',
      toCurrency: 'CHF',
    })
    expect(resolvePrefillDefaultPricing(undefined, 'USD')).toBeNull()

    for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
      expect(
        formStateToPricingConfig({
          ...pricingConfigToFormState(forbidden, { input: 1 }),
        }),
      ).toEqual({
        ok: false,
        error: { code: 'invalidModelId' },
      })
      const untouched = applyPricingDraftModelUpdate(
        undefined,
        { modelPricing: { 'gpt-5': { input: 1 } } },
        forbidden,
        { input: 9 },
      )
      expect(untouched).toEqual({ modelPricing: { 'gpt-5': { input: 1 } } })
    }
  })
})

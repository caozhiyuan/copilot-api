import { useEffect, useId, useState } from 'react'
import {
  normalizeExchangeRates,
  resolveUsdRate,
  type ExchangeRatesConfig,
} from '@copilot-api/core/currency'
import type { TokenUsagePricingConfig } from '@copilot-api/core/types/pricing'
import { useLanguage } from '../../contexts/LanguageContext'
import { primaryButtonClass } from '../../lib/button-styles'
import {
  createEmptyPeakWindowRow,
  createEmptyTierRow,
  formatPriceNumber,
  formatUnitPrice,
  formStateToPricingConfig,
  getPrimaryDisplayRates,
  pricingConfigToFormState,
  resolvePrefillDefaultPricing,
  type PeakWindowFormRow,
  type PricingFormState,
  type PricingRateStrings,
  type PricingTierFormRow,
} from '../../lib/provider-pricing-editor'
import type { ProviderModelPricingEntry } from '../../../shared/types/ipc'
import type { CustomModelPatch } from '@copilot-api/core/types/provider-management'
import CustomModelFields, {
  parseModelFields,
  prefillModelFields,
  type CustomModelEditing,
  type ModelFields,
} from './CustomModelFields'
import {
  formFieldClass,
  secondaryButtonClass,
  segmentedGroupClass,
  segmentedButtonClass,
} from '../ui/FormControls'

interface Props {
  currency: string | null
  exchangeRates?: ExchangeRatesConfig
  entry?: ProviderModelPricingEntry
  suggestedModels: string[]
  onApply: (modelId: string, pricing: TokenUsagePricingConfig) => void
  custom?: {
    allowPricing: boolean
    onAdd: (id: string, metadata: CustomModelPatch) => void
    editing?: CustomModelEditing
    removedIds?: string[]
  }
  onClose: () => void
}

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const

const RATE_FIELD_KEYS = [
  { key: 'input', labelKey: 'providerPricing.fieldInput' },
  { key: 'output', labelKey: 'providerPricing.fieldOutput' },
  { key: 'cachedInput', labelKey: 'providerPricing.fieldCacheRead' },
  { key: 'cacheCreationInput', labelKey: 'providerPricing.fieldCacheWrite' },
] as const satisfies ReadonlyArray<{
  key: keyof PricingRateStrings
  labelKey:
    | 'providerPricing.fieldInput'
    | 'providerPricing.fieldOutput'
    | 'providerPricing.fieldCacheRead'
    | 'providerPricing.fieldCacheWrite'
}>

export default function ModelPricingEditorModal({
  currency,
  exchangeRates,
  entry,
  suggestedModels,
  onApply,
  custom,
  onClose,
}: Props) {
  const { t } = useLanguage()
  const titleId = useId()
  const rawModelListId = useId()
  const modelListId = `pricing-models-${rawModelListId.replace(/[^a-zA-Z0-9_-]/gu, '')}`
  const editing = custom?.editing
  const isEditing = editing !== undefined || entry !== undefined
  const effectiveRates = normalizeExchangeRates(exchangeRates)
  const defaultPrefill = resolvePrefillDefaultPricing(
    entry,
    currency,
    effectiveRates,
  )
  const conversionRateText = (() => {
    if (!defaultPrefill?.converted) return ''
    const fromRate = resolveUsdRate(defaultPrefill.fromCurrency, effectiveRates)
    const toRate = resolveUsdRate(defaultPrefill.toCurrency, effectiveRates)
    if (fromRate === undefined || toRate === undefined) return ''
    return formatPriceNumber(fromRate / toRate)
  })()
  const initialPricing =
    entry?.configuredPricing ?? (custom ? undefined : defaultPrefill?.pricing)
  const [form, setForm] = useState<PricingFormState>(() =>
    pricingConfigToFormState(
      editing?.id ?? entry?.modelId ?? '',
      initialPricing,
    ),
  )
  const [showTiers, setShowTiers] = useState(
    () => (initialPricing?.tiers?.length ?? 0) > 0,
  )
  const [showPeak, setShowPeak] = useState(
    () =>
      (initialPricing?.peakWindows?.length ?? 0) > 0
      || initialPricing?.offPeak !== undefined,
  )
  const [showExplicitCache, setShowExplicitCache] = useState(
    () => initialPricing?.explicitCachedInput !== undefined,
  )
  const [usedConvertedDefault, setUsedConvertedDefault] = useState(
    () =>
      !custom
      && entry?.configuredPricing === undefined
      && Boolean(defaultPrefill?.converted),
  )
  const [tab, setTab] = useState<'basic' | 'advanced' | 'pricing'>(
    custom ? 'basic' : 'pricing',
  )
  const [fields, setFields] = useState<ModelFields>(() =>
    prefillModelFields(editing?.fields),
  )
  const [errorMessage, setErrorMessage] = useState('')

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const updateRate = (field: keyof PricingRateStrings, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }))
    setErrorMessage('')
  }

  const updateTier = (index: number, patch: Partial<PricingTierFormRow>) => {
    setForm((prev) => ({
      ...prev,
      tiers: prev.tiers.map((tier, idx) =>
        idx === index ? { ...tier, ...patch } : tier,
      ),
    }))
    setErrorMessage('')
  }

  const removeTier = (index: number) => {
    setForm((prev) => ({
      ...prev,
      tiers: prev.tiers.filter((_, idx) => idx !== index),
    }))
    setErrorMessage('')
  }

  const addTier = () => {
    setForm((prev) => ({
      ...prev,
      tiers: [...prev.tiers, createEmptyTierRow()],
    }))
    setShowTiers(true)
    setErrorMessage('')
  }

  const updatePeakWindow = (
    index: number,
    patch: Partial<PeakWindowFormRow>,
  ) => {
    setForm((prev) => ({
      ...prev,
      peakWindows: prev.peakWindows.map((window, idx) =>
        idx === index ? { ...window, ...patch } : window,
      ),
    }))
    setErrorMessage('')
  }

  const togglePeakWeekday = (index: number, weekday: number) => {
    setForm((prev) => ({
      ...prev,
      peakWindows: prev.peakWindows.map((window, idx) => {
        if (idx !== index) return window
        const exists = window.weekdays.includes(weekday)
        const weekdays =
          exists ?
            window.weekdays.filter((day) => day !== weekday)
          : [...window.weekdays, weekday].sort((a, b) => a - b)
        return { ...window, weekdays }
      }),
    }))
    setErrorMessage('')
  }

  const removePeakWindow = (index: number) => {
    setForm((prev) => ({
      ...prev,
      peakWindows: prev.peakWindows.filter((_, idx) => idx !== index),
    }))
    setErrorMessage('')
  }

  const addPeakWindow = () => {
    setForm((prev) => ({
      ...prev,
      peakWindows: [...prev.peakWindows, createEmptyPeakWindowRow()],
    }))
    setShowPeak(true)
    setErrorMessage('')
  }

  const updateOffPeakRate = (
    field: keyof PricingRateStrings,
    value: string,
  ) => {
    setForm((prev) => ({
      ...prev,
      offPeak: { ...prev.offPeak, [field]: value },
    }))
    setErrorMessage('')
  }

  const fillFromDefault = () => {
    if (!entry || !defaultPrefill?.pricing) return
    const next = pricingConfigToFormState(entry.modelId, defaultPrefill.pricing)
    setForm(next)
    setShowTiers(next.tiers.length > 0)
    setShowPeak(
      next.peakWindows.length > 0
        || Object.values(next.offPeak).some((v) => v !== ''),
    )
    setShowExplicitCache(next.explicitCachedInput !== '')
    setUsedConvertedDefault(defaultPrefill.converted)
    setErrorMessage('')
  }

  const handleSubmit = () => {
    if (custom) {
      const id = form.modelId.trim()
      if (!editing && custom.removedIds?.includes(id)) {
        setErrorMessage(t('customModel.saveRemovalFirst'))
        return
      }
      const parsed = parseModelFields(
        id,
        fields,
        editing,
        entry?.configuredPricing !== undefined,
      )
      if (!parsed.data) {
        setErrorMessage(t(`customModel.${parsed.error}`))
        return
      }
      if (
        custom.allowPricing
        && JSON.stringify(form)
          !== JSON.stringify(
            pricingConfigToFormState(form.modelId, initialPricing),
          )
      ) {
        const result = formStateToPricingConfig(form)
        if (!result.ok) {
          setTab('pricing')
          setErrorMessage(t(`providerPricing.errors.${result.error.code}`))
          return
        }
        onApply(id, result.pricing)
      }
      custom.onAdd(id, parsed.data)
      return
    }
    const result = formStateToPricingConfig(form)
    if (!result.ok) {
      setErrorMessage(t(`providerPricing.errors.${result.error.code}`))
      return
    }
    onApply(result.modelId, result.pricing)
  }

  const defaultRates = getPrimaryDisplayRates(entry?.defaultPricing)
  const defaultSummary =
    defaultRates ?
      [
        `${t('providerPricing.rateInput')} ${formatUnitPrice(defaultRates.input, entry?.defaultCurrency)}`,
        `${t('providerPricing.rateOutput')} ${formatUnitPrice(defaultRates.output, entry?.defaultCurrency)}`,
      ].join(' · ')
    : ''
  const defaultSourceLabel =
    entry?.defaultSource === 'models.dev' ? t('providerPricing.badgeModelsDev')
    : entry?.defaultSource === 'builtin' ? t('providerPricing.badgeBuiltin')
    : ''

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={(event) => {
        event.stopPropagation()
        onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl${custom ? ' custom-model-dialog' : ''}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line-soft px-5 py-3.5">
          <h3 id={titleId} className="text-base font-semibold text-ink">
            {t(
              editing ? 'customModel.edit'
              : custom ? 'customModel.add'
              : isEditing ? 'providerPricing.modalEditTitle'
              : 'providerPricing.modalAddTitle',
            )}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('providers.close')}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-faint transition hover:bg-sunken hover:text-ink"
          >
            ×
          </button>
        </div>

        {custom && (
          <div
            className={`mx-5 mt-4 shrink-0 ${segmentedGroupClass}`}
            role="tablist"
          >
            {(['basic', 'advanced', 'pricing'] as const).map((key) =>
              key === 'pricing' && !custom.allowPricing ?
                null
              : <button
                  type="button"
                  role="tab"
                  key={key}
                  aria-selected={tab === key}
                  className={segmentedButtonClass(tab === key)}
                  onClick={() => setTab(key)}
                >
                  {key === 'pricing' ?
                    t('providers.tabPricing')
                  : t(`customModel.${key}`)}
                </button>,
            )}
          </div>
        )}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {errorMessage && (
            <p
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-[12px] text-red-600 dark:border-red-500/25 dark:bg-red-500/10 dark:text-red-400"
            >
              {errorMessage}
            </p>
          )}

          <div>
            <label className="block text-xs font-medium text-ink-soft">
              {t('providerPricing.modelIdLabel')}
              {isEditing ?
                <div className="mt-1.5 rounded-lg border border-line-soft bg-sunken px-3 py-2 font-mono text-[13px] text-ink">
                  {form.modelId}
                </div>
              : <>
                  <input
                    type="text"
                    aria-label={t('providerPricing.modelIdLabel')}
                    list={modelListId}
                    value={form.modelId}
                    onChange={(event) => {
                      setForm((prev) => ({
                        ...prev,
                        modelId: event.target.value,
                      }))
                      setErrorMessage('')
                    }}
                    placeholder={t('providerPricing.modelIdPlaceholder')}
                    className={`mt-1.5 font-mono ${formFieldClass}`}
                  />
                  {suggestedModels.length > 0 && (
                    <datalist id={modelListId}>
                      {suggestedModels.map((id) => (
                        <option key={id} value={id} />
                      ))}
                    </datalist>
                  )}
                </>
              }
            </label>
          </div>

          {custom && tab !== 'pricing' && (
            <CustomModelFields
              advanced={tab === 'advanced'}
              editing={!!editing}
              fields={fields}
              onChange={(next) => {
                setFields(next)
                setErrorMessage('')
              }}
            />
          )}
          {tab === 'pricing' && entry?.defaultPricing && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line-soft bg-canvas px-3.5 py-2.5 text-[12px] text-ink-soft">
              <div className="space-y-0.5">
                <p>
                  {t('providerPricing.defaultRefHint', {
                    source: defaultSourceLabel,
                    currency: entry.defaultCurrency ?? 'USD',
                    summary: defaultSummary,
                  })}
                </p>
                {usedConvertedDefault && defaultPrefill?.converted && (
                  <p className="text-[11px] text-ink-faint">
                    {t('providerPricing.defaultConvertedHint', {
                      currency: defaultPrefill.toCurrency,
                      from: defaultPrefill.fromCurrency,
                      rate: conversionRateText,
                    })}
                  </p>
                )}
                {defaultPrefill?.unconvertible && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300">
                    {t('providerPricing.defaultUnconvertibleHint', {
                      from: defaultPrefill.fromCurrency,
                      to: defaultPrefill.toCurrency,
                    })}
                  </p>
                )}
              </div>
              <button
                type="button"
                disabled={!defaultPrefill?.pricing}
                onClick={fillFromDefault}
                className="font-medium text-blue-600 transition hover:underline disabled:cursor-not-allowed disabled:opacity-45 disabled:no-underline dark:text-blue-400"
              >
                {t('providerPricing.fillDefault')}
              </button>
            </div>
          )}

          <div hidden={tab !== 'pricing'}>
            <p className="mb-2.5 text-[11px] text-ink-faint">
              {currency ?
                t('providerPricing.unitHint', { currency })
              : t('providerPricing.unitHintUnset')}
            </p>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {RATE_FIELD_KEYS.map(({ key, labelKey }) => (
                <label
                  key={key}
                  className="flex min-w-0 flex-col gap-1 text-xs font-medium text-ink-soft"
                >
                  {t(labelKey)}
                  <input
                    type="text"
                    inputMode="decimal"
                    aria-label={t(labelKey)}
                    value={form[key]}
                    onChange={(event) => updateRate(key, event.target.value)}
                    placeholder="0"
                    className={`font-mono ${formFieldClass}`}
                  />
                </label>
              ))}
            </div>
            <div className="mt-2.5">
              {showExplicitCache ?
                <label className="flex max-w-xs flex-col gap-1 text-xs font-medium text-ink-soft">
                  {t('providerPricing.fieldExplicitCacheRead')}
                  <input
                    type="text"
                    inputMode="decimal"
                    aria-label={t('providerPricing.fieldExplicitCacheRead')}
                    value={form.explicitCachedInput}
                    onChange={(event) =>
                      updateRate('explicitCachedInput', event.target.value)
                    }
                    placeholder="0"
                    className={`font-mono ${formFieldClass}`}
                  />
                </label>
              : <button
                  type="button"
                  onClick={() => setShowExplicitCache(true)}
                  className="text-[11px] text-ink-faint transition hover:text-ink-soft"
                >
                  + {t('providerPricing.fieldExplicitCacheRead')}
                </button>
              }
            </div>
          </div>

          <div
            hidden={tab !== 'pricing'}
            className="rounded-xl border border-line-soft bg-canvas/70"
          >
            <button
              type="button"
              aria-expanded={showTiers}
              onClick={() => setShowTiers((open) => !open)}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[12px] font-semibold text-ink"
            >
              <span>
                {t('providerPricing.advancedTiersTitle')}
                {form.tiers.length > 0 && (
                  <span className="ml-2 rounded bg-sunken px-1.5 py-0.5 text-[10px] font-medium text-ink-soft">
                    {form.tiers.length}
                  </span>
                )}
              </span>
              <span className="text-ink-faint">{showTiers ? '▾' : '▸'}</span>
            </button>
            {showTiers && (
              <div className="space-y-3 border-t border-line-soft px-3.5 py-3">
                <p className="text-[11px] leading-4 text-ink-faint">
                  {t('providerPricing.advancedTiersHelp')}
                </p>
                {form.tiers.map((tier, index) => (
                  <div
                    key={index}
                    className="rounded-lg border border-line bg-surface p-3"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <label className="flex items-center gap-2 text-[11px] font-medium text-ink-soft">
                        {t('providerPricing.tierMaxInputTokens')}
                        <input
                          type="text"
                          inputMode="numeric"
                          aria-label={`${t('providerPricing.tierMaxInputTokens')} #${index + 1}`}
                          value={tier.maxInputTokens}
                          onChange={(event) =>
                            updateTier(index, {
                              maxInputTokens: event.target.value,
                            })
                          }
                          placeholder={t(
                            'providerPricing.tierUnboundedPlaceholder',
                          )}
                          className={`w-36 font-mono ${formFieldClass} py-1.5 text-xs`}
                        />
                      </label>
                      <button
                        type="button"
                        onClick={() => removeTier(index)}
                        className="text-[11px] font-medium text-red-600 transition hover:underline dark:text-red-400"
                      >
                        {t('providerPricing.removeTier')}
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      {RATE_FIELD_KEYS.map(({ key, labelKey }) => (
                        <label
                          key={key}
                          className="flex min-w-0 flex-col gap-1 text-[11px] text-ink-soft"
                        >
                          {t(labelKey)}
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label={`Tier #${index + 1} ${t(labelKey)}`}
                            value={tier[key]}
                            onChange={(event) =>
                              updateTier(index, { [key]: event.target.value })
                            }
                            placeholder="0"
                            className={`font-mono ${formFieldClass} py-1.5 text-xs`}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={addTier}
                  className={`inline-flex h-8 items-center px-3 text-[12px] font-medium ${secondaryButtonClass}`}
                >
                  + {t('providerPricing.addTier')}
                </button>
              </div>
            )}
          </div>

          <div
            hidden={tab !== 'pricing'}
            className="rounded-xl border border-line-soft bg-canvas/70"
          >
            <button
              type="button"
              aria-expanded={showPeak}
              onClick={() => setShowPeak((open) => !open)}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[12px] font-semibold text-ink"
            >
              <span>
                {t('providerPricing.advancedPeakTitle')}
                {form.peakWindows.length > 0 && (
                  <span className="ml-2 rounded bg-sunken px-1.5 py-0.5 text-[10px] font-medium text-ink-soft">
                    {form.peakWindows.length}
                  </span>
                )}
              </span>
              <span className="text-ink-faint">{showPeak ? '▾' : '▸'}</span>
            </button>
            {showPeak && (
              <div className="space-y-3 border-t border-line-soft px-3.5 py-3">
                <p className="text-[11px] leading-4 text-ink-faint">
                  {t('providerPricing.advancedPeakHelp')}
                </p>
                <div className="space-y-2">
                  <p className="text-[11px] font-semibold text-ink-soft">
                    {t('providerPricing.peakWindowsLabel')}
                  </p>
                  {form.peakWindows.map((window, index) => (
                    <div
                      key={index}
                      className="space-y-2 rounded-lg border border-line bg-surface p-3"
                    >
                      <div className="flex flex-wrap items-end justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="flex flex-col gap-1 text-[11px] text-ink-soft">
                            {t('providerPricing.peakStartUtc')}
                            <input
                              type="text"
                              aria-label={`${t('providerPricing.peakStartUtc')} #${index + 1}`}
                              value={window.startTime}
                              onChange={(event) =>
                                updatePeakWindow(index, {
                                  startTime: event.target.value,
                                })
                              }
                              placeholder="00:00"
                              className={`w-24 font-mono ${formFieldClass} py-1.5 text-xs`}
                            />
                          </label>
                          <label className="flex flex-col gap-1 text-[11px] text-ink-soft">
                            {t('providerPricing.peakEndUtc')}
                            <input
                              type="text"
                              aria-label={`${t('providerPricing.peakEndUtc')} #${index + 1}`}
                              value={window.endTime}
                              onChange={(event) =>
                                updatePeakWindow(index, {
                                  endTime: event.target.value,
                                })
                              }
                              placeholder="08:00"
                              className={`w-24 font-mono ${formFieldClass} py-1.5 text-xs`}
                            />
                          </label>
                        </div>
                        <button
                          type="button"
                          onClick={() => removePeakWindow(index)}
                          className="text-[11px] font-medium text-red-600 transition hover:underline dark:text-red-400"
                        >
                          {t('providerPricing.removeTier')}
                        </button>
                      </div>
                      <div>
                        <span className="block text-[11px] text-ink-faint">
                          {t('providerPricing.peakWeekdays')}
                        </span>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {WEEKDAYS.map((day) => {
                            const active = window.weekdays.includes(day)
                            return (
                              <button
                                key={day}
                                type="button"
                                aria-pressed={active}
                                onClick={() => togglePeakWeekday(index, day)}
                                className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                                  active ?
                                    'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-500/50 dark:bg-blue-500/15 dark:text-blue-300'
                                  : 'border-line bg-canvas text-ink-soft hover:bg-sunken'
                                }`}
                              >
                                {t(`providerPricing.weekdays.d${day}`)}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={addPeakWindow}
                    className={`inline-flex h-8 items-center px-3 text-[12px] font-medium ${secondaryButtonClass}`}
                  >
                    + {t('providerPricing.addPeakWindow')}
                  </button>
                </div>

                <div>
                  <p className="mb-2 text-[11px] font-semibold text-ink-soft">
                    {t('providerPricing.offPeakRatesLabel')}
                  </p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {RATE_FIELD_KEYS.map(({ key, labelKey }) => (
                      <label
                        key={key}
                        className="flex min-w-0 flex-col gap-1 text-[11px] text-ink-soft"
                      >
                        {t(labelKey)}
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`${t('providerPricing.offPeakRatesLabel')} ${t(labelKey)}`}
                          value={form.offPeak[key]}
                          onChange={(event) =>
                            updateOffPeakRate(key, event.target.value)
                          }
                          placeholder="0"
                          className={`font-mono ${formFieldClass} py-1.5 text-xs`}
                        />
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 justify-end gap-2.5 border-t border-line-soft bg-canvas/60 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className={`inline-flex h-9 items-center justify-center px-4 text-[13px] font-medium ${secondaryButtonClass}`}
          >
            {t('providerPricing.cancel')}
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            className={`inline-flex h-9 items-center justify-center px-4 text-[13px] ${primaryButtonClass}`}
          >
            {t(custom ? 'customModel.apply' : 'providerPricing.applyDraft')}
          </button>
        </div>
      </div>
    </div>
  )
}

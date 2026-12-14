import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  listSupportedCurrencies,
  normalizeExchangeRates,
  type ExchangeRatesConfig,
} from '@copilot-api/core/currency'
import { scalePricingConfig } from '@copilot-api/core/pricing'
import { useLanguage } from '../../contexts/LanguageContext'
import { primaryButtonClass } from '../../lib/button-styles'
import {
  formatPriceNumber,
  formatUnitPrice,
  getPrimaryDisplayRates,
} from '../../lib/provider-pricing-editor'
import type {
  ModelsDevPricingTemplateModel,
  ModelsDevPricingTemplateProvider,
} from '../../../shared/types/ipc'
import {
  formFieldClass,
  formSelectClass,
  secondaryButtonClass,
} from '../ui/FormControls'

interface Props {
  existingModelIds: string[]
  targetCurrency: string | null
  exchangeRates?: ExchangeRatesConfig
  onImport: (
    models: ModelsDevPricingTemplateModel[],
    options: { multiplier: number; mode: 'fill-missing' | 'overwrite' },
  ) => void
  onClose: () => void
}

export default function ModelsDevPricingImportModal({
  existingModelIds,
  targetCurrency,
  exchangeRates,
  onImport,
  onClose,
}: Props) {
  const { t } = useLanguage()
  const effectiveRates = normalizeExchangeRates(exchangeRates)
  const nonUsdCurrencies = listSupportedCurrencies(effectiveRates).filter(
    (code) => code !== 'USD',
  )
  const orderedCurrencies =
    targetCurrency && nonUsdCurrencies.includes(targetCurrency) ?
      [
        targetCurrency,
        ...nonUsdCurrencies.filter((code) => code !== targetCurrency),
      ]
    : nonUsdCurrencies
  const effectiveCnyPerUsdText = formatPriceNumber(effectiveRates.CNY)
  const multiplierPresets = [
    { label: '1x', value: '1' },
    { label: '0.5x', value: '0.5' },
    ...orderedCurrencies.map((code) => {
      const rateText = formatPriceNumber(effectiveRates[code])
      return {
        label: `${rateText}x (USD→${code})`,
        value: rateText,
      }
    }),
  ]
  const titleId = useId()
  const mountedRef = useRef(true)
  const selectRequestSeqRef = useRef(0)
  const [providers, setProviders] = useState<
    ModelsDevPricingTemplateProvider[]
  >([])
  const [selectedProviderId, setSelectedProviderId] = useState('')
  const [templateModels, setTemplateModels] = useState<
    ModelsDevPricingTemplateModel[]
  >([])
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [search, setSearch] = useState('')
  const [multiplierInput, setMultiplierInput] = useState('1')
  const [mode, setMode] = useState<'fill-missing' | 'overwrite'>('fill-missing')
  const [loadingProviders, setLoadingProviders] = useState(true)
  const [loadingModels, setLoadingModels] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  useEffect(() => {
    let active = true
    setLoadingProviders(true)
    setError('')
    const load = window.electronAPI.getModelsDevPricingTemplates
    if (!load) {
      setLoadingProviders(false)
      setError(t('providerPricing.importLoadError'))
      return () => {
        active = false
      }
    }
    load()
      .then((response) => {
        if (!active) return
        setProviders(response.providers)
      })
      .catch(() => {
        if (active) setError(t('providerPricing.importLoadError'))
      })
      .finally(() => {
        if (active) setLoadingProviders(false)
      })
    return () => {
      active = false
    }
  }, [t])

  const handleSelectProvider = async (providerId: string) => {
    const requestSeq = ++selectRequestSeqRef.current
    setSelectedProviderId(providerId)
    setSelectedIds([])
    setTemplateModels([])
    setError('')
    if (!providerId) {
      setLoadingModels(false)
      return
    }
    const load = window.electronAPI.getModelsDevPricingTemplates
    if (!load) {
      setLoadingModels(false)
      return
    }
    setLoadingModels(true)
    try {
      const response = await load(providerId)
      if (!mountedRef.current || selectRequestSeqRef.current !== requestSeq) {
        return
      }
      setTemplateModels(response.selectedProvider?.models ?? [])
    } catch {
      if (!mountedRef.current || selectRequestSeqRef.current !== requestSeq) {
        return
      }
      setError(t('providerPricing.importLoadError'))
    } finally {
      if (mountedRef.current && selectRequestSeqRef.current === requestSeq) {
        setLoadingModels(false)
      }
    }
  }

  const parsedMultiplier = useMemo(() => {
    const trimmed = multiplierInput.trim()
    if (!trimmed) return null
    const value = Number(trimmed)
    return Number.isFinite(value) && value >= 0 ? value : null
  }, [multiplierInput])

  const existingSet = useMemo(
    () => new Set(existingModelIds),
    [existingModelIds],
  )

  const matchingExistingIds = useMemo(
    () =>
      templateModels
        .filter((model) => existingSet.has(model.id))
        .map((model) => model.id),
    [templateModels, existingSet],
  )

  const filteredModels = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!query) return templateModels
    return templateModels.filter(
      (model) =>
        model.id.toLowerCase().includes(query)
        || model.name.toLowerCase().includes(query),
    )
  }, [templateModels, search])

  const toggleModel = (id: string, checked: boolean) => {
    setSelectedIds((prev) =>
      checked ?
        [...new Set([...prev, id])]
      : prev.filter((item) => item !== id),
    )
  }

  const handleImport = () => {
    if (parsedMultiplier === null) {
      setError(t('providerPricing.importInvalidMultiplier'))
      return
    }
    const chosen = new Set(selectedIds)
    const modelsToImport = templateModels.filter((model) =>
      chosen.has(model.id),
    )
    if (modelsToImport.length === 0) return
    onImport(modelsToImport, { multiplier: parsedMultiplier, mode })
  }

  const previewCurrency = targetCurrency ?? 'USD'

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
        className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line-soft px-5 py-3.5">
          <div>
            <h3 id={titleId} className="text-base font-semibold text-ink">
              {t('providerPricing.importTitle')}
            </h3>
            <p className="mt-0.5 text-[11px] text-ink-faint">
              {t('providerPricing.importDescription')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('providers.close')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition hover:bg-sunken hover:text-ink"
          >
            ×
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
          {error && (
            <p
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-[12px] text-red-600 dark:border-red-500/25 dark:bg-red-500/10 dark:text-red-400"
            >
              {error}
            </p>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-ink-soft">
              {t('providerPricing.importSourceProvider')}
              <select
                aria-label={t('providerPricing.importSourceProvider')}
                disabled={loadingProviders}
                value={selectedProviderId}
                onChange={(event) => {
                  void handleSelectProvider(event.target.value)
                }}
                className={formSelectClass}
              >
                <option value="">
                  {loadingProviders ?
                    t('providerPricing.importLoading')
                  : t('providerPricing.importSelectProvider')}
                </option>
                {providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.name} ({provider.id}) · {provider.modelCount}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex flex-col gap-1">
              <label className="flex flex-col gap-1 text-xs font-medium text-ink-soft">
                {t('providerPricing.importMultiplier')}
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label={t('providerPricing.importMultiplier')}
                  value={multiplierInput}
                  onChange={(event) => {
                    setMultiplierInput(event.target.value)
                    setError('')
                  }}
                  className={`font-mono ${formFieldClass}`}
                />
              </label>
              <div className="flex flex-wrap gap-1.5">
                {multiplierPresets.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setMultiplierInput(preset.value)
                      setError('')
                    }}
                    className="rounded-md border border-line bg-canvas px-2 py-0.5 text-[10px] font-medium text-ink-soft transition hover:bg-sunken hover:text-ink"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <p className="text-[11px] leading-4 text-ink-faint">
            {t('providerPricing.importMultiplierHelp', {
              rate: effectiveCnyPerUsdText,
            })}
          </p>

          <div className="flex flex-wrap items-center gap-3 text-[12px] text-ink-soft">
            <span className="font-medium">
              {t('providerPricing.importModeLabel')}:
            </span>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                name="import-mode"
                checked={mode === 'fill-missing'}
                onChange={() => setMode('fill-missing')}
              />
              {t('providerPricing.importModeFillMissing')}
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                name="import-mode"
                checked={mode === 'overwrite'}
                onChange={() => setMode('overwrite')}
              />
              {t('providerPricing.importModeOverwrite')}
            </label>
          </div>

          {selectedProviderId && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  aria-label={t('providerPricing.importSearchModels')}
                  placeholder={t('providerPricing.importSearchModels')}
                  className={`min-w-44 flex-1 ${formFieldClass} py-1.5 text-xs`}
                />
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  {matchingExistingIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedIds((prev) => [
                          ...new Set([...prev, ...matchingExistingIds]),
                        ])
                      }
                      className="font-medium text-blue-600 transition hover:underline dark:text-blue-400"
                    >
                      {t('providerPricing.importMatchExisting', {
                        count: matchingExistingIds.length,
                      })}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedIds((prev) => [
                        ...new Set([
                          ...prev,
                          ...filteredModels.map((model) => model.id),
                        ]),
                      ])
                    }
                    className="text-ink-soft transition hover:text-ink"
                  >
                    {t('providerPricing.importSelectVisible')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedIds([])}
                    className="text-ink-faint transition hover:text-ink"
                  >
                    {t('providerPricing.importClearSelection')}
                  </button>
                </div>
              </div>

              <div className="max-h-64 min-h-32 space-y-1.5 overflow-y-auto rounded-xl border border-line-soft bg-canvas p-2">
                {loadingModels && (
                  <p className="py-6 text-center text-xs text-ink-faint">
                    {t('providerPricing.importLoading')}
                  </p>
                )}
                {!loadingModels && filteredModels.length === 0 && (
                  <p className="py-6 text-center text-xs text-ink-faint">
                    {t('providerPricing.empty')}
                  </p>
                )}
                {!loadingModels
                  && filteredModels.map((model) => {
                    const checked = selectedIds.includes(model.id)
                    const previewPricing =
                      parsedMultiplier !== null ?
                        scalePricingConfig(model.pricing, parsedMultiplier)
                      : model.pricing
                    const previewRates = getPrimaryDisplayRates(previewPricing)
                    const rawRates = getPrimaryDisplayRates(model.pricing)
                    return (
                      <label
                        key={model.id}
                        className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs transition ${
                          checked ?
                            'border-blue-300 bg-blue-50/60 dark:border-blue-500/40 dark:bg-blue-500/10'
                          : 'border-line bg-surface hover:bg-sunken/60'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(event) =>
                              toggleModel(model.id, event.target.checked)
                            }
                          />
                          <span className="min-w-0">
                            <span className="block truncate font-mono text-[12px] font-medium text-ink">
                              {model.id}
                            </span>
                            {model.pricing.tiers?.length ?
                              <span className="mt-0.5 inline-block rounded bg-sunken px-1.5 py-0.5 text-[10px] text-ink-faint">
                                {t('providerPricing.badgeTiers', {
                                  count: model.pricing.tiers.length,
                                })}
                              </span>
                            : null}
                          </span>
                        </span>
                        <span className="shrink-0 text-right font-mono text-[11px]">
                          <span className="block text-ink">
                            {t('providerPricing.rateInput')}{' '}
                            {formatUnitPrice(
                              previewRates?.input,
                              previewCurrency,
                            )}{' '}
                            · {t('providerPricing.rateOutput')}{' '}
                            {formatUnitPrice(
                              previewRates?.output,
                              previewCurrency,
                            )}
                          </span>
                          {parsedMultiplier !== 1 && rawRates && (
                            <span className="block text-[10px] text-ink-faint">
                              {t('providerPricing.importOriginalPrice', {
                                summary: `${formatUnitPrice(rawRates.input, 'USD')} / ${formatUnitPrice(rawRates.output, 'USD')}`,
                              })}
                            </span>
                          )}
                        </span>
                      </label>
                    )
                  })}
              </div>
            </>
          )}

          {!loadingProviders && providers.length === 0 && !error && (
            <p className="rounded-xl border border-dashed border-line bg-canvas px-4 py-8 text-center text-xs text-ink-faint">
              {t('providerPricing.importNoTemplates')}
            </p>
          )}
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
            disabled={selectedIds.length === 0 || parsedMultiplier === null}
            onClick={handleImport}
            className={`inline-flex h-9 items-center justify-center px-4 text-[13px] ${primaryButtonClass}`}
          >
            {t('providerPricing.importAction', { count: selectedIds.length })}
          </button>
        </div>
      </div>
    </div>
  )
}

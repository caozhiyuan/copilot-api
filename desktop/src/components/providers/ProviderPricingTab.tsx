import { useId, useMemo, useState } from 'react'
import {
  listSupportedCurrencies,
  normalizeExchangeRates,
  type ExchangeRatesConfig,
} from '@copilot-api/core/currency'
import { CODEX_BUILTIN_IMAGE_PRICING } from '@copilot-api/core/pricing'
import type { TokenUsagePricingConfig } from '@copilot-api/core/types/pricing'
import { useLanguage } from '../../contexts/LanguageContext'
import {
  buildEffectiveProviderPricing,
  formatPriceNumber,
  formatUnitPrice,
  getPrimaryDisplayRates,
  type ProviderPricingDraft,
} from '../../lib/provider-pricing-editor'
import type {
  ModelsDevPricingTemplateModel,
  ProviderModelPricingEntry,
  ProviderPricingInfo,
  ProviderPricingSource,
} from '../../../shared/types/ipc'
import {
  formFieldClass,
  formSelectClass,
  secondaryButtonClass,
} from '../ui/FormControls'
import ModelPricingEditorModal from './ModelPricingEditorModal'
import ModelsDevPricingImportModal from './ModelsDevPricingImportModal'

type PricingFilter = 'all' | 'custom' | 'default' | 'unpriced'

interface Props {
  providerName: string
  pricingInfo?: ProviderPricingInfo
  catalogLoaded: boolean
  exchangeRates?: ExchangeRatesConfig
  loading: boolean
  loadError: boolean
  draft?: ProviderPricingDraft
  discoveredModels: string[]
  onRetryLoad?: () => void
  onCurrencyChange: (currency: string | null) => void
  onModelPricingChange: (
    modelId: string,
    pricing: TokenUsagePricingConfig | null,
  ) => void
  onTemplateImport: (
    models: ModelsDevPricingTemplateModel[],
    options: { multiplier: number; mode: 'fill-missing' | 'overwrite' },
  ) => void
}

function sourceBadgeStyle(source: ProviderPricingSource): string {
  switch (source) {
    case 'config':
      return 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-300'
    case 'models.dev':
      return 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300'
    case 'builtin':
    case 'builtin_image':
      return 'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300'
    case 'none':
    default:
      return 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300'
  }
}

export default function ProviderPricingTab({
  providerName,
  pricingInfo,
  catalogLoaded,
  exchangeRates,
  loading,
  loadError,
  draft,
  discoveredModels,
  onRetryLoad,
  onCurrencyChange,
  onModelPricingChange,
  onTemplateImport,
}: Props) {
  const { t } = useLanguage()
  const currencyId = useId()
  const currencyHelpId = useId()
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<PricingFilter>('all')
  const [editingEntry, setEditingEntry] = useState<
    ProviderModelPricingEntry | null | 'new'
  >(null)
  const [importOpen, setImportOpen] = useState(false)

  const view = useMemo(
    () => buildEffectiveProviderPricing(pricingInfo, draft, discoveredModels),
    [pricingInfo, draft, discoveredModels],
  )

  const filteredModels = useMemo(() => {
    const query = search.trim().toLowerCase()
    return view.models.filter((entry) => {
      if (query && !entry.modelId.toLowerCase().includes(query)) return false
      if (filter === 'custom') return entry.effectiveSource === 'config'
      if (filter === 'default') {
        return (
          entry.effectiveSource === 'models.dev'
          || entry.effectiveSource === 'builtin'
          || entry.effectiveSource === 'builtin_image'
        )
      }
      if (filter === 'unpriced') return entry.effectiveSource === 'none'
      return true
    })
  }, [view.models, search, filter])

  const effectiveRates = useMemo(
    () => normalizeExchangeRates(exchangeRates),
    [exchangeRates],
  )
  const supportedCurrencies = useMemo(
    () => listSupportedCurrencies(effectiveRates),
    [effectiveRates],
  )
  const currencySelectValue = view.configuredCurrency ?? '__default__'
  const extraCurrency =
    (
      view.configuredCurrency
      && !supportedCurrencies.includes(view.configuredCurrency)
    ) ?
      view.configuredCurrency
    : null

  const sourceLabel = (source: ProviderPricingSource): string => {
    switch (source) {
      case 'config':
        return t('providerPricing.badgeCustom')
      case 'models.dev':
        return t('providerPricing.badgeModelsDev')
      case 'builtin':
        return t('providerPricing.badgeBuiltin')
      case 'builtin_image':
        return t('providerPricing.badgeBuiltinImage')
      case 'none':
      default:
        return t('providerPricing.badgeUnpriced')
    }
  }

  const catalogDescription =
    view.catalogSource?.kind === 'models.dev' ?
      t('providerPricing.sourceModelsDev', {
        id: view.catalogSource.providerId,
      })
    : view.catalogSource?.kind === 'builtin' ?
      t('providerPricing.sourceBuiltinCodex')
    : t('providerPricing.sourceNone')

  const supportedCurrenciesText = supportedCurrencies.join(', ')
  const effectiveCnyPerUsdText = formatPriceNumber(effectiveRates.CNY)
  const isCodex = providerName.trim().toLowerCase() === 'codex'

  if (loading && !pricingInfo) {
    return (
      <div className="py-10 text-center text-xs text-ink-faint">
        {t('providerPricing.loading')}
      </div>
    )
  }

  if (loadError || !pricingInfo) {
    return (
      <div
        role="alert"
        className="flex flex-col items-start gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-4 text-[12px] text-red-600 dark:border-red-500/25 dark:bg-red-500/10 dark:text-red-400"
      >
        <p>{t('providerPricing.loadError')}</p>
        {onRetryLoad && (
          <button
            type="button"
            onClick={onRetryLoad}
            className={`inline-flex h-8 items-center px-3 text-[12px] font-medium ${secondaryButtonClass}`}
          >
            {t('providerPricing.retry')}
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="space-y-3 rounded-xl border border-line-soft bg-canvas/70 p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-52">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
              {t('providerPricing.catalogSourceLabel')}
            </p>
            <p className="mt-1 text-[13px] font-medium text-ink">
              {catalogDescription}
            </p>
          </div>
          <div className="w-full sm:w-56">
            <label
              htmlFor={currencyId}
              className="block text-[11px] font-semibold uppercase tracking-wider text-ink-faint"
            >
              {t('providerPricing.currencyLabel')}
            </label>
            <select
              id={currencyId}
              aria-describedby={currencyHelpId}
              value={currencySelectValue}
              onChange={(event) => {
                const value = event.target.value
                onCurrencyChange(value === '__default__' ? null : value)
              }}
              className={`mt-1 ${formSelectClass} py-1.5 text-[12px]`}
            >
              <option value="__default__">
                {view.defaultCurrency ?
                  t('providerPricing.currencyDefaultOption', {
                    currency: view.defaultCurrency,
                  })
                : t('providerPricing.currencyUnsetOption')}
              </option>
              {supportedCurrencies.map((code) => (
                <option key={code} value={code}>
                  {code === 'USD' ?
                    'USD ($)'
                  : code === 'CNY' ?
                    'CNY (¥)'
                  : code === 'EUR' ?
                    'EUR (€)'
                  : code === 'JPY' ?
                    'JPY (JP¥)'
                  : code}
                </option>
              ))}
              {extraCurrency && (
                <option value={extraCurrency}>{extraCurrency}</option>
              )}
            </select>
          </div>
        </div>
        <p id={currencyHelpId} className="text-[11px] leading-4 text-ink-faint">
          {t('providerPricing.currencyHelp', {
            currencies: supportedCurrenciesText,
            rate: effectiveCnyPerUsdText,
          })}
        </p>
        {isCodex && (
          <p className="rounded-lg border border-indigo-200/70 bg-indigo-50/70 px-3 py-2 text-[11px] leading-4 text-indigo-800 dark:border-indigo-500/25 dark:bg-indigo-500/10 dark:text-indigo-300">
            {t('providerPricing.codexNote')}
          </p>
        )}
        {!catalogLoaded && view.catalogSource?.kind === 'models.dev' && (
          <p className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] leading-4 text-amber-800 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-300">
            {t('providerPricing.catalogNotLoaded')}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          aria-label={`${providerName}: ${t('providerPricing.searchPlaceholder')}`}
          placeholder={t('providerPricing.searchPlaceholder')}
          className={`min-w-44 flex-1 ${formFieldClass} py-1.5 text-[12px]`}
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setImportOpen(true)}
            className={`inline-flex h-8 items-center px-3 text-[12px] font-medium ${secondaryButtonClass}`}
          >
            {t('providerPricing.importFromModelsDev')}
          </button>
          <button
            type="button"
            onClick={() => setEditingEntry('new')}
            className="inline-flex h-8 items-center rounded-lg border border-blue-200 bg-blue-50 px-3 text-[12px] font-medium text-blue-700 transition hover:bg-blue-100 dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
          >
            + {t('providerPricing.addModel')}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ['all', t('providerPricing.filterAll')],
            ['custom', t('providerPricing.filterCustom')],
            ['default', t('providerPricing.filterDefault')],
            ['unpriced', t('providerPricing.filterUnpriced')],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            onClick={() => setFilter(key)}
            className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
              filter === key ?
                'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-300'
              : 'border-line bg-canvas text-ink-soft hover:bg-sunken'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="min-h-48 flex-1 space-y-2 overflow-y-auto pr-0.5">
        {filteredModels.map((entry) => {
          const primaryRates = getPrimaryDisplayRates(entry.effectivePricing)
          const isBuiltinImage = entry.effectiveSource === 'builtin_image'
          const hasCustomOverride = entry.configuredPricing !== undefined
          const tierCount = entry.effectivePricing?.tiers?.length ?? 0
          const hasPeak =
            (entry.effectivePricing?.peakWindows?.length ?? 0) > 0
            && entry.effectivePricing?.offPeak !== undefined

          return (
            <div
              key={entry.modelId}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-canvas px-3.5 py-2.5"
            >
              <div className="min-w-0 flex-1 basis-48">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all font-mono text-[12px] font-semibold text-ink">
                    {entry.modelId}
                  </span>
                  <span
                    className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${sourceBadgeStyle(entry.effectiveSource)}`}
                  >
                    {sourceLabel(entry.effectiveSource)}
                  </span>
                  {tierCount > 0 && (
                    <span className="rounded bg-sunken px-1.5 py-0.5 text-[10px] text-ink-soft">
                      {t('providerPricing.badgeTiers', { count: tierCount })}
                    </span>
                  )}
                  {hasPeak && (
                    <span className="rounded bg-sunken px-1.5 py-0.5 text-[10px] text-ink-soft">
                      {t('providerPricing.badgePeak')}
                    </span>
                  )}
                </div>
                <div className="mt-1 font-mono text-[11px] text-ink-soft">
                  {isBuiltinImage ?
                    t('providerPricing.imageRatesSummary', {
                      textInput: formatPriceNumber(
                        entry.builtinImagePricing?.textInput
                          ?? CODEX_BUILTIN_IMAGE_PRICING.textInput,
                      ),
                      imageInput: formatPriceNumber(
                        entry.builtinImagePricing?.imageInput
                          ?? CODEX_BUILTIN_IMAGE_PRICING.imageInput,
                      ),
                      imageOutput: formatPriceNumber(
                        entry.builtinImagePricing?.imageOutput
                          ?? CODEX_BUILTIN_IMAGE_PRICING.imageOutput,
                      ),
                    })
                  : primaryRates ?
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                      <span>
                        {t('providerPricing.rateInput')}{' '}
                        {formatUnitPrice(
                          primaryRates.input,
                          entry.effectiveCurrency,
                        )}
                      </span>
                      <span>
                        {t('providerPricing.rateOutput')}{' '}
                        {formatUnitPrice(
                          primaryRates.output,
                          entry.effectiveCurrency,
                        )}
                      </span>
                      {primaryRates.cachedInput !== undefined && (
                        <span>
                          {t('providerPricing.rateCacheRead')}{' '}
                          {formatUnitPrice(
                            primaryRates.cachedInput,
                            entry.effectiveCurrency,
                          )}
                        </span>
                      )}
                      {primaryRates.cacheCreationInput !== undefined && (
                        <span>
                          {t('providerPricing.rateCacheWrite')}{' '}
                          {formatUnitPrice(
                            primaryRates.cacheCreationInput,
                            entry.effectiveCurrency,
                          )}
                        </span>
                      )}
                      {entry.effectiveCurrency && (
                        <span className="text-ink-faint">
                          ({entry.effectiveCurrency} / 1M)
                        </span>
                      )}
                    </div>
                  : <span className="text-ink-faint">—</span>}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {isBuiltinImage ?
                  <span className="text-[11px] text-ink-faint">
                    {t('providerPricing.imageReadOnly')}
                  </span>
                : <>
                    <button
                      type="button"
                      aria-label={`${entry.modelId}: ${t('providerPricing.edit')}`}
                      onClick={() => setEditingEntry(entry)}
                      className={`inline-flex h-7 items-center px-2.5 text-[11px] font-medium ${secondaryButtonClass}`}
                    >
                      {t('providerPricing.edit')}
                    </button>
                    {hasCustomOverride && (
                      <button
                        type="button"
                        aria-label={`${entry.modelId}: ${t(entry.defaultPricing ? 'providerPricing.resetDefault' : 'providerPricing.clear')}`}
                        onClick={() =>
                          onModelPricingChange(entry.modelId, null)
                        }
                        className="inline-flex h-7 items-center rounded-lg border border-red-200 px-2.5 text-[11px] font-medium text-red-600 transition hover:bg-red-50 dark:border-red-500/30 dark:text-red-400 dark:hover:bg-red-500/15"
                      >
                        {t(
                          entry.defaultPricing ?
                            'providerPricing.resetDefault'
                          : 'providerPricing.clear',
                        )}
                      </button>
                    )}
                  </>
                }
              </div>
            </div>
          )
        })}

        {filteredModels.length === 0 && (
          <p className="rounded-xl border border-dashed border-line bg-canvas px-4 py-10 text-center text-xs text-ink-faint">
            {t('providerPricing.empty')}
          </p>
        )}
      </div>

      {editingEntry !== null && (
        <ModelPricingEditorModal
          currency={view.effectiveCustomCurrency}
          exchangeRates={effectiveRates}
          entry={editingEntry === 'new' ? undefined : editingEntry}
          suggestedModels={view.models.map((entry) => entry.modelId)}
          onApply={(modelId, pricing) => {
            onModelPricingChange(modelId, pricing)
            setEditingEntry(null)
          }}
          onClose={() => setEditingEntry(null)}
        />
      )}

      {importOpen && (
        <ModelsDevPricingImportModal
          existingModelIds={view.models.map((entry) => entry.modelId)}
          targetCurrency={view.effectiveCustomCurrency}
          exchangeRates={effectiveRates}
          onImport={(models, options) => {
            onTemplateImport(models, options)
            setImportOpen(false)
          }}
          onClose={() => setImportOpen(false)}
        />
      )}
    </div>
  )
}

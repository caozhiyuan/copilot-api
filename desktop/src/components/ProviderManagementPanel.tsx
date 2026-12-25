import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { isPricingManagedProvider } from '@copilot-api/core/pricing'
import type { TokenUsagePricingConfig } from '@copilot-api/core/types/pricing'
import { useLanguage } from '../contexts/LanguageContext'
import { primaryButtonClass } from '../lib/button-styles'
import { getProviderLogo } from '../lib/provider-logo'
import type {
  ModelsDevPricingTemplateModel,
  ProviderManagementConfig,
  ProviderModelOptions,
  ProviderPricingSnapshot,
} from '../../shared/types/ipc'
import {
  buildProviderManagementUpdate,
  createProviderDrafts,
  effectiveCustomModels,
  type ModelSelectionMode,
  type ProviderDraft,
} from '../lib/provider-management-editor'
import {
  applyModelsDevTemplateImport,
  applyPricingDraftCurrencyUpdate,
  applyPricingDraftModelUpdate,
  buildEffectiveProviderPricing,
  hasPricingDraftChanges,
  type ProviderPricingDraft,
} from '../lib/provider-pricing-editor'
import {
  mergeProviderModelOptions,
  parseModelSelection,
} from '../lib/provider-model-options'
import { getProviderTypeLabel } from '../lib/provider-type-labels'
import ProviderModelPicker from './ProviderModelPicker'
import CustomModelsTab from './providers/CustomModelsTab'
import ModelPricingEditorModal from './providers/ModelPricingEditorModal'
import ProviderPricingTab from './providers/ProviderPricingTab'
import {
  CheckboxSwitch,
  formSelectClass,
  secondaryButtonClass,
} from './ui/FormControls'
import { PageLoadingSkeleton } from './ui/LoadingState'

interface Props {
  serverRunning?: boolean
  onOpenAuthConfig?: () => void
  onSavingChange?: (saving: boolean) => void
}

function ProviderIcon({ name }: { name: string }) {
  const logo = getProviderLogo(name)
  return logo ?
      <img src={logo} alt="" className="h-6 w-6 object-contain dark:invert" />
    : name.slice(0, 1).toUpperCase()
}

function getDefaultProviderName(
  providers: ProviderManagementConfig['providers'],
): string {
  return (
    (providers.find((provider) => provider.enabled) ?? providers[0])?.name ?? ''
  )
}

export default function ProviderManagementPanel({
  serverRunning,
  onOpenAuthConfig,
  onSavingChange,
}: Props) {
  const { t } = useLanguage()
  const strategyHelpId = useId()
  const deleteDialogTitleId = useId()
  const deleteDialogDescId = useId()
  const [config, setConfig] = useState<ProviderManagementConfig | null>(null)
  const [drafts, setDrafts] = useState<ProviderDraft[]>([])
  const [activeName, setActiveName] = useState('')
  const [activeDetailTab, setActiveDetailTab] = useState<
    'models' | 'pricing' | 'custom'
  >('models')
  const [modelOptions, setModelOptions] = useState<ProviderModelOptions>({})
  const [modelEditor, setModelEditor] = useState<string | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState(false)
  const [pricingSnapshot, setPricingSnapshot] =
    useState<ProviderPricingSnapshot | null>(null)
  const [pricingDrafts, setPricingDrafts] = useState<
    Record<string, ProviderPricingDraft>
  >({})
  const [pricingLoading, setPricingLoading] = useState(false)
  const [pricingError, setPricingError] = useState(false)
  const mountedRef = useRef(true)
  const pricingLoadSeqRef = useRef(0)
  const lastLoadedPricingConfigRef = useRef<ProviderManagementConfig | null>(
    null,
  )
  const [error, setError] = useState('')
  const [statusMessage, setStatusMessage] = useState<
    'saved' | 'deleted' | null
  >(null)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(
    null,
  )
  const [dirty, setDirty] = useState(false)
  const busy = saving || deleting

  useEffect(() => {
    let active = true
    window.electronAPI
      .getProviderManagementConfig()
      .then((result) => {
        if (!active) return
        setConfig(result)
        setDrafts(createProviderDrafts(result))
        setActiveName(getDefaultProviderName(result.providers))
      })
      .catch((reason: unknown) => {
        if (active) setError(String(reason))
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!config) return
    let active = true
    setModelsLoading(true)
    setModelsError(false)
    const loadModels = async () => {
      const [local, discovered] = await Promise.allSettled([
        window.electronAPI.getProviderModelOptions(),
        serverRunning ?
          window.electronAPI.fetchModels()
        : Promise.resolve(null),
      ])
      if (!active) return
      const options = Object.fromEntries(
        config.providers.map((provider) => [
          provider.name,
          local.status === 'fulfilled' ?
            (local.value[provider.name] ?? [])
          : [],
        ]),
      )
      setModelOptions(
        mergeProviderModelOptions(
          options,
          discovered.status === 'fulfilled' ? discovered.value : null,
        ),
      )
      setModelsError(local.status === 'rejected')
      setModelsLoading(false)
    }
    void loadModels()
    return () => {
      active = false
    }
  }, [config, serverRunning])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const reloadPricingSnapshot = useCallback(
    async (targetConfig?: ProviderManagementConfig | null) => {
      const loadPricing = window.electronAPI.getProviderPricing
      if (!loadPricing) return
      if (targetConfig !== undefined) {
        lastLoadedPricingConfigRef.current = targetConfig
      }
      const requestSeq = ++pricingLoadSeqRef.current
      setPricingLoading(true)
      setPricingError(false)
      try {
        const snapshot = await loadPricing()
        if (!mountedRef.current || pricingLoadSeqRef.current !== requestSeq) {
          return
        }
        setPricingSnapshot(snapshot)
      } catch {
        if (!mountedRef.current || pricingLoadSeqRef.current !== requestSeq) {
          return
        }
        setPricingSnapshot(null)
        setPricingError(true)
      } finally {
        if (mountedRef.current && pricingLoadSeqRef.current === requestSeq) {
          setPricingLoading(false)
        }
      }
    },
    [],
  )

  useEffect(() => {
    if (!config || lastLoadedPricingConfigRef.current === config) return
    void reloadPricingSnapshot(config)
  }, [config, reloadPricingSnapshot])

  useEffect(() => {
    if (!confirmDeleteName) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deleting) {
        setConfirmDeleteName(null)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [confirmDeleteName, deleting])

  const editProvider = (name: string, update: Partial<ProviderDraft>) => {
    setDrafts((previous) =>
      previous.map((draft) =>
        draft.name === name ? { ...draft, ...update } : draft,
      ),
    )
    setStatusMessage(null)
    setDirty(true)
  }

  const updatePricingDraft = (
    name: string,
    updater: (
      previous: ProviderPricingDraft | undefined,
    ) => ProviderPricingDraft,
  ) => {
    setPricingDrafts((previous) => {
      const nextDraft = updater(previous[name])
      const updated = { ...previous }
      if (hasPricingDraftChanges(nextDraft)) {
        updated[name] = nextDraft
      } else {
        delete updated[name]
      }
      return updated
    })
    setStatusMessage(null)
    setDirty(true)
  }

  const editProviderCurrency = (name: string, currency: string | null) => {
    const baseInfo = pricingSnapshot?.providers[name]
    updatePricingDraft(name, (prev) =>
      applyPricingDraftCurrencyUpdate(baseInfo, prev, currency),
    )
  }

  const editProviderModelPricing = (
    name: string,
    modelId: string,
    pricing: TokenUsagePricingConfig | null,
  ) => {
    if (current?.customModels?.[modelId.trim()] === null) {
      setError(t('customModel.saveRemovalFirst'))
      return
    }
    const baseInfo = pricingSnapshot?.providers[name]
    updatePricingDraft(name, (prev) =>
      applyPricingDraftModelUpdate(baseInfo, prev, modelId, pricing),
    )
  }

  const importProviderPricingTemplates = (
    name: string,
    models: ModelsDevPricingTemplateModel[],
    options: { multiplier: number; mode: 'fill-missing' | 'overwrite' },
  ) => {
    const baseInfo = pricingSnapshot?.providers[name]
    updatePricingDraft(
      name,
      (prev) =>
        applyModelsDevTemplateImport(
          baseInfo,
          prev,
          models.filter(
            ({ id }) => current?.customModels?.[id.trim()] !== null,
          ),
          options,
        ).draft,
    )
  }

  const save = async () => {
    if (!config) return
    setSaving(true)
    onSavingChange?.(true)
    setError('')
    setStatusMessage(null)
    try {
      const result = await window.electronAPI.saveProviderManagementConfig(
        buildProviderManagementUpdate(drafts, config, pricingDrafts),
      )
      await reloadPricingSnapshot(result)
      setConfig(result)
      setDrafts(createProviderDrafts(result))
      setPricingDrafts({})
      setActiveName((name) => {
        const previous = result.providers.find(
          (provider) => provider.name === name,
        )
        return previous?.enabled ?
            previous.name
          : getDefaultProviderName(result.providers)
      })
      setDirty(false)
      setStatusMessage('saved')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
      onSavingChange?.(false)
    }
  }

  const confirmDelete = async () => {
    if (!config || !confirmDeleteName) return
    setDeleting(true)
    onSavingChange?.(true)
    setError('')
    setStatusMessage(null)
    try {
      const result = await window.electronAPI.deleteProviderManagementConfig(
        confirmDeleteName,
        config.revision,
      )
      await reloadPricingSnapshot(result)
      setConfig(result)
      setDrafts(createProviderDrafts(result))
      setPricingDrafts({})
      setActiveName(getDefaultProviderName(result.providers))
      setConfirmDeleteName(null)
      setDirty(false)
      setStatusMessage('deleted')
    } catch (reason) {
      setConfirmDeleteName(null)
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setDeleting(false)
      onSavingChange?.(false)
    }
  }

  const current = drafts.find((draft) => draft.name === activeName)
  const persistedCurrent = config?.providers.find(
    (provider) => provider.name === current?.name,
  )
  const isLastProvider = (config?.providers.length ?? 0) <= 1
  const deleteDisabledReason =
    !current ? undefined
    : isLastProvider ? t('providers.deleteMinOneHint')
    : current.removable === false ? t('providers.deleteExternalHint')
    : current.enabled ? t('providers.deleteDisabledOnlyHint')
    : persistedCurrent?.enabled !== false ?
      t('providers.deleteSaveDisableFirstHint')
    : undefined
  const canDeleteCurrent = Boolean(current) && !deleteDisabledReason
  const confirmTarget =
    confirmDeleteName ?
      drafts.find((draft) => draft.name === confirmDeleteName)
    : undefined
  const strategyControl =
    current?.apiKeyStrategy !== undefined ?
      {
        label: t('providers.apiKeyStrategy'),
        help: t('providers.apiKeyStrategyHelp'),
        value: current.apiKeyStrategy,
        options: [
          { value: 'failover', label: t('routingStrategy.failover') },
          {
            value: 'session-balanced',
            label: t('routingStrategy.sessionBalanced'),
          },
          {
            value: 'client-key-balanced',
            label: t('routingStrategy.clientKeyBalanced'),
          },
        ],
        onChange: (value: string) => {
          editProvider(current.name, {
            apiKeyStrategy:
              value === 'session-balanced' || value === 'client-key-balanced' ?
                value
              : 'failover',
          })
        },
      }
    : current?.accountStrategy !== undefined ?
      {
        label: t('providers.accountStrategy'),
        help: t('providers.accountStrategyHelp'),
        value: current.accountStrategy,
        options: [
          { value: 'default', label: t('routingStrategy.defaultAccount') },
          {
            value: 'session-balanced',
            label: t('routingStrategy.sessionBalanced'),
          },
          {
            value: 'client-key-balanced',
            label: t('routingStrategy.clientKeyBalanced'),
          },
        ],
        onChange: (value: string) => {
          editProvider(current.name, {
            accountStrategy:
              value === 'session-balanced' || value === 'client-key-balanced' ?
                value
              : 'default',
          })
        },
      }
    : null
  const orderedDrafts = [...drafts].sort(
    (left, right) => Number(right.enabled) - Number(left.enabled),
  )
  const canManagePricing =
    current !== undefined && isPricingManagedProvider(current.name)
  const tabs = (['models', 'pricing', 'custom'] as const).filter(
    (tab) =>
      tab === 'models'
      || (tab === 'pricing' ? canManagePricing : current?.customModels),
  )
  const tabNames = {
    models: t('providers.tabModels'),
    pricing: t('providers.tabPricing'),
    custom: t('customModel.tab'),
  }
  const effectiveDetailTab =
    tabs.includes(activeDetailTab) ? activeDetailTab : 'models'
  const saved = persistedCurrent?.customModelDetails ?? {}
  const details = effectiveCustomModels(saved, current?.customModels)
  const removedIds = Object.keys(current?.customModels ?? {}).filter(
    (id) => current?.customModels?.[id] === null,
  )
  const selected =
    current?.mode === 'selected' ? parseModelSelection(current.models) : []
  const removeModel = (id: string, deselect: boolean) => {
    if (!current?.customModels) return
    const customModels = { ...current.customModels }
    if (Object.hasOwn(saved, id)) customModels[id] = null
    else delete customModels[id]
    const remaining = selected.filter((model) => model !== id)
    editProvider(current.name, {
      customModels,
      ...(deselect && current.mode === 'selected' ?
        {
          mode: remaining.length ? 'selected' : 'none',
          models: remaining.join('\n'),
        }
      : {}),
    })
    updatePricingDraft(current.name, (prev) => {
      if (Object.hasOwn(saved, id))
        return applyPricingDraftModelUpdate(
          pricingSnapshot?.providers[current.name],
          prev,
          id,
          null,
        )
      const modelPricing = { ...prev?.modelPricing }
      delete modelPricing[id]
      return { ...prev, modelPricing }
    })
  }
  const currentModelIds =
    current ?
      [
        ...new Set([
          ...(modelOptions[current.name] ?? []).filter(
            (id) =>
              !removedIds.includes(id) || saved[id]?.catalog !== 'missing',
          ),
          ...Object.keys(details),
        ]),
      ]
    : []
  const currentPricing =
    current && canManagePricing ?
      buildEffectiveProviderPricing(
        pricingSnapshot?.providers[current.name],
        pricingDrafts[current.name],
        currentModelIds,
      )
    : undefined
  const currentCustomPricingCount = currentPricing?.customCount ?? 0
  const modeDescriptions: Record<ModelSelectionMode, string> = {
    auto: t('providers.autoDescription'),
    selected: t('providers.selectedDescription'),
    none: t('providers.noneDescription'),
  }
  const modeLabel = (mode: ModelSelectionMode) =>
    t(
      mode === 'auto' ? 'providers.auto'
      : mode === 'selected' ? 'providers.selected'
      : 'providers.none',
    )

  return (
    <section className="flex h-full min-h-0 w-full flex-col overflow-hidden px-5 pb-5 pt-3 sm:px-6 sm:pb-6">
      <div className="mb-5 flex shrink-0 items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-ink">
            {t('providers.title')}
          </h2>
          <p className="mt-1 text-[13px] leading-5 text-ink-faint">
            {t('providers.description')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3 pt-1">
          {onOpenAuthConfig && (
            <button
              type="button"
              onClick={onOpenAuthConfig}
              disabled={busy}
              className="inline-flex h-9 items-center justify-center rounded-lg border border-line bg-surface px-4 text-[13px] font-medium text-ink-soft transition hover:bg-sunken disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t('header.changeAuth')}
            </button>
          )}
          {dirty && (
            <span className="hidden text-xs text-ink-faint sm:inline">
              {t('providers.unsaved')}
            </span>
          )}
          <button
            type="button"
            disabled={busy || !config}
            onClick={() => {
              void save()
            }}
            className={`inline-flex h-9 items-center justify-center gap-2 px-4 ${primaryButtonClass}`}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              aria-hidden="true"
            >
              <path d="m5 12 4 4L19 6" />
            </svg>
            {t(saving ? 'providers.saving' : 'providers.save')}
          </button>
        </div>
      </div>
      {error && (
        <p
          role="alert"
          className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-600 dark:border-red-500/25 dark:bg-red-500/10 dark:text-red-400"
        >
          {error}
        </p>
      )}
      {statusMessage && (
        <p
          role="status"
          className="mb-4 rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-[13px] text-green-700 dark:border-green-500/25 dark:bg-green-500/10 dark:text-green-400"
        >
          {t(
            statusMessage === 'deleted' ?
              serverRunning ? 'providers.deletedRefreshed'
              : 'providers.deleted'
            : serverRunning ? 'providers.savedRefreshed'
            : 'providers.saved',
          )}
        </p>
      )}
      {!config && !error && (
        <PageLoadingSkeleton compact cards={2} label={t('providers.loading')} />
      )}
      {config && drafts.length === 0 && (
        <div className="rounded-2xl border border-dashed border-line bg-surface px-6 py-16 text-center text-sm text-ink-faint">
          {t('providers.empty')}
        </div>
      )}
      {current && (
        <fieldset
          disabled={busy}
          className="grid min-h-0 min-w-0 flex-1 grid-rows-[auto_minmax(0,1fr)] gap-5 md:grid-cols-[220px_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)]"
        >
          <nav
            aria-label={t('providers.title')}
            className="max-h-32 min-h-0 space-y-1 self-start overflow-y-auto rounded-xl border border-line-soft bg-surface p-2 md:max-h-full"
          >
            <p className="px-3 pb-2 pt-2 text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
              {t('providers.configured')}
            </p>
            {orderedDrafts.map((draft) => (
              <button
                key={draft.name}
                type="button"
                aria-label={draft.name}
                aria-pressed={draft.name === activeName}
                onClick={() => setActiveName(draft.name)}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left transition-colors ${draft.name === activeName ? 'bg-sunken text-ink' : 'text-ink-soft hover:bg-sunken/60'}`}
              >
                <span
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border text-sm font-semibold ${draft.name === activeName ? 'border-blue-200 bg-blue-50 text-blue-600 dark:border-blue-500/20 dark:bg-blue-500/10 dark:text-blue-400' : 'border-line bg-canvas text-ink-faint'}`}
                >
                  <ProviderIcon name={draft.name} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-semibold">
                    {draft.name}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-ink-faint">
                    {draft.mode === 'selected' ?
                      t('providers.selectedCount').replace(
                        '{count}',
                        String(parseModelSelection(draft.models).length),
                      )
                    : modeLabel(draft.mode)}
                  </span>
                </span>
                <span
                  aria-label={t(
                    draft.enabled ? 'providers.enabled' : 'providers.disabled',
                  )}
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${draft.enabled ? 'bg-emerald-500' : 'bg-ink-faint/40'}`}
                />
              </button>
            ))}
          </nav>
          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border border-line-soft bg-surface shadow-sm">
            <div className="flex shrink-0 items-center justify-between gap-4 border-b border-line-soft px-5 py-3">
              <div className="min-w-0">
                <h3 className="truncate text-lg font-semibold text-ink">
                  {current.name}
                </h3>
                <span className="mt-1 inline-block rounded-md bg-sunken px-2 py-0.5 text-[11px] text-ink-soft">
                  {getProviderTypeLabel(current.type)}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <label className="inline-flex cursor-pointer items-center gap-2.5 text-[12px] font-medium text-ink-soft">
                  {t(
                    current.enabled ? 'providers.enabled' : (
                      'providers.disabled'
                    ),
                  )}
                  <CheckboxSwitch
                    ariaLabel={`${current.name}: ${t('providers.enabled')}`}
                    checked={current.enabled}
                    onChange={(enabled) =>
                      editProvider(current.name, { enabled })
                    }
                  />
                </label>
                <button
                  type="button"
                  disabled={!canDeleteCurrent || busy}
                  title={deleteDisabledReason}
                  aria-label={`${current.name}: ${t('providers.delete')}`}
                  onClick={() => setConfirmDeleteName(current.name)}
                  className="inline-flex h-7 items-center justify-center rounded-lg border border-red-200 px-2.5 text-[12px] font-medium text-red-600 transition hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-red-500/30 dark:text-red-400 dark:hover:bg-red-500/15"
                >
                  {t('providers.delete')}
                </button>
              </div>
            </div>
            {tabs.length > 1 && (
              <div
                role="tablist"
                aria-label={current.name}
                className="flex shrink-0 items-center gap-1 border-b border-line-soft bg-canvas/50 px-5 pt-2"
              >
                {tabs.map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={effectiveDetailTab === tab}
                    onClick={() => setActiveDetailTab(tab)}
                    className={`inline-flex items-center gap-1.5 border-b-2 px-3 pb-2.5 pt-1 text-[12px] font-medium transition-colors ${effectiveDetailTab === tab ? 'border-blue-500 text-ink' : 'border-transparent text-ink-faint hover:text-ink-soft'}`}
                  >
                    <span>{tabNames[tab]}</span>
                    {tab === 'pricing' && currentCustomPricingCount > 0 && (
                      <span className="rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-blue-700 dark:bg-blue-500/20 dark:text-blue-300">
                        {currentCustomPricingCount}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
              {effectiveDetailTab === 'custom' ?
                <CustomModelsTab
                  key={current.name}
                  models={details}
                  selected={selected}
                  savedIds={Object.keys(saved)}
                  pricingLoading={canManagePricing && pricingLoading}
                  onOpen={setModelEditor}
                  onRemove={removeModel}
                />
              : effectiveDetailTab === 'pricing' ?
                <ProviderPricingTab
                  key={current.name}
                  providerName={current.name}
                  pricingInfo={pricingSnapshot?.providers[current.name]}
                  catalogLoaded={pricingSnapshot?.catalogLoaded ?? false}
                  exchangeRates={pricingSnapshot?.exchangeRates}
                  loading={pricingLoading}
                  loadError={pricingError}
                  draft={pricingDrafts[current.name]}
                  discoveredModels={currentModelIds}
                  onRetryLoad={() => void reloadPricingSnapshot(config)}
                  onCurrencyChange={(currency) =>
                    editProviderCurrency(current.name, currency)
                  }
                  onModelPricingChange={(modelId, pricing) =>
                    editProviderModelPricing(current.name, modelId, pricing)
                  }
                  onTemplateImport={(models, options) =>
                    importProviderPricingTemplates(
                      current.name,
                      models,
                      options,
                    )
                  }
                />
              : <>
                  {strategyControl && (
                    <div className="mb-5 flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line-soft pb-4">
                      <div className="min-w-0 flex-1 basis-44">
                        <label
                          htmlFor={`${strategyHelpId}-select`}
                          className="text-[13px] font-semibold text-ink"
                        >
                          {strategyControl.label}
                        </label>
                        <p
                          id={strategyHelpId}
                          className="mt-1 text-[11px] text-ink-faint"
                        >
                          {strategyControl.help}
                        </p>
                      </div>
                      <select
                        id={`${strategyHelpId}-select`}
                        aria-describedby={strategyHelpId}
                        className={`${formSelectClass} max-w-52`}
                        value={strategyControl.value}
                        onChange={(event) =>
                          strategyControl.onChange(event.target.value)
                        }
                      >
                        {strategyControl.options.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="mb-3 flex shrink-0 items-center justify-between gap-3">
                    <h4 className="text-[13px] font-semibold text-ink">
                      {t('providers.selection')}
                    </h4>
                    {current.customModels && (
                      <button
                        type="button"
                        className={`shrink-0 px-3 py-1.5 text-xs font-medium ${secondaryButtonClass}`}
                        onClick={() => setModelEditor('')}
                      >
                        {t('customModel.add')}
                      </button>
                    )}
                  </div>
                  <div
                    role="radiogroup"
                    aria-label={t('providers.selection')}
                    className="grid shrink-0 grid-cols-3 gap-2"
                  >
                    {(['auto', 'selected', 'none'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        role="radio"
                        aria-checked={current.mode === mode}
                        onClick={() => editProvider(current.name, { mode })}
                        className={`rounded-xl border px-3 py-3 text-left transition-colors ${current.mode === mode ? 'border-blue-300 bg-blue-50/70 ring-1 ring-blue-300/30 dark:border-blue-500/50 dark:bg-blue-500/10' : 'border-line bg-canvas hover:border-line-soft hover:bg-sunken'}`}
                      >
                        <span
                          className={`block text-[12px] font-semibold ${current.mode === mode ? 'text-blue-700 dark:text-blue-300' : 'text-ink'}`}
                        >
                          {modeLabel(mode)}
                        </span>
                        <span className="mt-1 block text-[11px] leading-4 text-ink-faint">
                          {modeDescriptions[mode]}
                        </span>
                      </button>
                    ))}
                  </div>
                  {current.mode !== 'none' ?
                    <ProviderModelPicker
                      key={current.name}
                      provider={current.name}
                      options={currentModelIds}
                      value={current.models}
                      readOnly={current.mode === 'auto'}
                      loading={modelsLoading}
                      onChange={(models) =>
                        editProvider(current.name, { models })
                      }
                    />
                  : <div className="mt-5 rounded-xl border border-dashed border-line bg-canvas px-4 py-12 text-center">
                      <p className="text-[13px] font-medium text-ink-soft">
                        {t('providers.hiddenTitle')}
                      </p>
                      <p className="mt-1 text-xs text-ink-faint">
                        {t('providers.hiddenDescription')}
                      </p>
                    </div>
                  }
                </>
              }
            </div>
            <div className="shrink-0 border-t border-line-soft bg-canvas/60 px-5 py-3">
              <p className="text-[11px] leading-5 text-ink-faint">
                {effectiveDetailTab === 'custom' ?
                  t('customModel.tabHint')
                : effectiveDetailTab === 'pricing' ?
                  t('providerPricing.effectiveScopeHint')
                : t(
                    modelsError ?
                      'providers.modelsError'
                    : 'providers.modelSourceHint',
                  )
                }
              </p>
            </div>
          </div>
        </fieldset>
      )}
      {modelEditor !== null && current?.customModels && (
        <ModelPricingEditorModal
          currency={currentPricing?.effectiveCustomCurrency ?? null}
          suggestedModels={currentModelIds}
          entry={
            modelEditor ?
              currentPricing?.models.find(
                (entry) => entry.modelId === modelEditor,
              )
            : undefined
          }
          exchangeRates={pricingSnapshot?.exchangeRates}
          custom={{
            removedIds,
            editing:
              modelEditor ?
                { id: modelEditor, ...details[modelEditor] }
              : undefined,
            allowPricing:
              canManagePricing
              && !pricingLoading
              && !pricingError
              && !!pricingSnapshot?.providers[current.name]?.editable,
            onAdd: (id, metadata) => {
              if (Object.keys(metadata).length) {
                const previous = current.customModels?.[id]
                editProvider(current.name, {
                  customModels: {
                    ...current.customModels,
                    [id]: {
                      ...previous,
                      ...metadata,
                      ...(metadata.extraBody ?
                        {
                          extraBody: {
                            ...previous?.extraBody,
                            ...metadata.extraBody,
                          },
                        }
                      : {}),
                    },
                  },
                })
              }
              setModelEditor(null)
            },
          }}
          onApply={(id, pricing) =>
            editProviderModelPricing(current.name, id, pricing)
          }
          onClose={() => setModelEditor(null)}
        />
      )}
      {confirmTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
          onClick={(event) => {
            event.stopPropagation()
            if (!deleting) setConfirmDeleteName(null)
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={deleteDialogTitleId}
            aria-describedby={deleteDialogDescId}
            className="w-full max-w-md rounded-2xl border border-line bg-surface p-5 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <h3
              id={deleteDialogTitleId}
              className="text-base font-semibold text-ink"
            >
              {t('providers.deleteConfirmTitle')}
            </h3>
            <p
              id={deleteDialogDescId}
              className="mt-2 text-[13px] leading-5 text-ink-soft"
            >
              {t(
                confirmTarget.accountStrategy !== undefined ?
                  'providers.deleteConfirmOAuthBody'
                : 'providers.deleteConfirmBody',
              ).replace('{name}', confirmTarget.name)}
            </p>
            {dirty && (
              <p className="mt-2 text-[12px] text-amber-700 dark:text-amber-300">
                {t('providers.deleteConfirmUnsavedHint')}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setConfirmDeleteName(null)}
                className={`inline-flex h-9 items-center justify-center px-4 text-[13px] font-medium ${secondaryButtonClass}`}
              >
                {t('providers.cancel')}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  void confirmDelete()
                }}
                className="inline-flex h-9 items-center justify-center rounded-lg bg-red-600 px-4 text-[13px] font-semibold text-white transition hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t(
                  deleting ? 'providers.deleting' : (
                    'providers.deleteConfirmAction'
                  ),
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

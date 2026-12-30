import { useEffect, useMemo, useRef, useState } from 'react'
import ClientKeySelect from '../components/ClientKeySelect'
import {
  CheckboxSwitch,
  formFieldClass,
  primaryButtonClass,
  secondaryButtonClass,
} from '../components/ui/FormControls'
import { useLanguage } from '../contexts/LanguageContext'
import { useClientKey } from '../hooks/useClientKey'
import { copyTextToClipboard } from '../lib/browser-compat'
import {
  CLIENT_AGENT_LABELS,
  createDefaultWebClientInput,
  generateWebClientConfig,
  WEB_CLIENT_AGENTS,
  type ShellPlatform,
} from '../lib/web-client-config'
import type { LocaleKey } from '../../shared/locales'
import type { ClientIntegrationReply } from '../../shared/types/ipc'
import {
  CLAUDE_AUTO_COMPACT_WINDOW_DEFAULT,
  CLAUDE_AUTO_COMPACT_WINDOW_MIN,
  CLIENT_ERROR_CODES,
  CODEX_APPROVAL_POLICIES,
  CODEX_APPROVAL_REVIEWERS,
  CODEX_CLIENT_DEFAULTS,
  CODEX_REASONING_EFFORTS,
  CODEX_SANDBOX_MODES,
  CODEX_WEB_SEARCH_MODES,
  parseContextWindow,
  type ClientAgent,
  type ClientCommandFailure,
  type ClientId,
  type ClientIntegrationStatus,
  type ClientIntegrationsState,
  type ClientModelOption,
  type ClientPlugin,
} from '../../shared/client-integrations'

const fieldClass = `mt-1.5 block ${formFieldClass}`
const gatewayClass =
  'mt-1.5 flex min-w-0 w-full items-center break-all border-y border-transparent py-2 font-mono text-[13px] text-ink'
const buttonClass = `${secondaryButtonClass} px-3 py-2 text-xs`
const copyButtonClass = `${secondaryButtonClass} px-3 py-1.5 text-xs`
const primaryClass = `px-3 py-2 ${primaryButtonClass}`
const groupClass = 'space-y-4 rounded-lg border border-line-soft p-4'
const legendClass = 'px-1 text-xs font-medium text-ink-soft'
const agents: readonly ClientAgent[] = WEB_CLIENT_AGENTS
const agentNames: Record<ClientAgent, string> = CLIENT_AGENT_LABELS
const agentPreferenceKey = 'copilot-api-client-agent'
const initialClientStatuses: ClientIntegrationStatus[] = (
  ['codex', 'claude', 'opencode', 'harness'] as const
).map((client) => ({
  client,
  configPath: '',
  revision: '',
  state: 'unconfigured',
  canRestore: false,
  model: '',
  fableModel: '',
  opusModel: '',
  sonnetModel: '',
  smallModel: '',
  reviewModel: '',
  nativeToolSearch: false,
  agentContext: true,
  plugins: [],
}))
type ClientCheckState = 'checking' | 'error' | undefined
type Translate = ReturnType<typeof useLanguage>['t']

function detectInitialPlatform(): ShellPlatform {
  if (typeof window !== 'undefined' && window.electronAPI?.platform) {
    return window.electronAPI.platform === 'win32' ? 'powershell' : 'unix'
  }
  if (
    typeof navigator !== 'undefined'
    && /windows/iu.test(navigator.userAgent)
  ) {
    return 'powershell'
  }
  return 'unix'
}

function errorText(t: Translate, code: string) {
  const known =
    CLIENT_ERROR_CODES.find((value) => value === code) ?? 'operationFailed'
  return t(`clients.errors.${known}`)
}
function unwrap<T>(reply: ClientIntegrationReply<T>): T {
  if ('error' in reply) throw new Error(reply.error)
  return reply.data
}

export default function ClientIntegrationsPage({
  serverRunning,
  initialBaseUrl = '',
}: {
  serverRunning: boolean
  initialBaseUrl?: string
}) {
  const { t } = useLanguage()
  const [agent, setAgent] = useState<ClientAgent>(
    () =>
      agents.find(
        (value) => value === window.localStorage.getItem(agentPreferenceKey),
      ) ?? 'codex',
  )
  const [state, setState] = useState<ClientIntegrationsState>()
  const [modelResult, setModelResult] = useState<{
    scope: string
    reply: ClientIntegrationReply<ClientModelOption[]>
  }>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const {
    selectedKey,
    keysLoading,
    keyError,
    refreshTick: refresh,
    refreshKeys,
    keySelectProps,
  } = useClientKey()
  const apiKey = selectedKey?.key ?? 'dummy'
  const [agyIncludeStatusline, setAgyIncludeStatusline] = useState(true)
  const [shellPlatform, setShellPlatform] = useState<ShellPlatform>(
    detectInitialPlatform,
  )
  const displayState = state ?? {
    baseUrl: initialBaseUrl,
    clients: initialClientStatuses,
    harnessProfiles: [],
  }
  const checkState: ClientCheckState =
    loading || keysLoading ? 'checking'
    : state && !keyError ? undefined
    : 'error'
  const modelClient = agent === 'claude' || agent === 'codex'
  const selectedKeyId = selectedKey?.id
  const restrictModels = modelClient && selectedKey?.allowedModels !== undefined
  const canLoadModels =
    modelClient && serverRunning && !keysLoading && !keyError
  const modelScope = `${agent}:${selectedKeyId ?? ''}:${refresh}`
  const catalog =
    canLoadModels && modelResult?.scope === modelScope ?
      modelResult.reply
    : undefined
  const models = catalog && 'data' in catalog ? catalog.data : []
  const modelError = catalog && 'error' in catalog
  const noModelsForKey =
    restrictModels && catalog && !modelError && models.length === 0

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    setModelResult(undefined)
    void window.electronAPI
      .getClientIntegrations(agent)
      .then((reply) => {
        const value = unwrap(reply)
        if (!active) return
        setState(value)
      })
      .catch((error: unknown) => {
        if (active)
          setError(error instanceof Error ? error.message : 'operationFailed')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [agent, serverRunning, refresh])

  useEffect(() => {
    if (!canLoadModels || (agent !== 'claude' && agent !== 'codex')) return
    let active = true
    const request =
      selectedKeyId ?
        window.electronAPI.getClientModels(agent, selectedKeyId)
      : window.electronAPI.getClientModels(agent)
    void request
      .then((reply) => {
        if (active) setModelResult({ scope: modelScope, reply })
      })
      .catch(() => {
        if (active)
          setModelResult({
            scope: modelScope,
            reply: { error: 'modelsFailed' },
          })
      })
    return () => {
      active = false
    }
  }, [agent, canLoadModels, modelScope, selectedKeyId])

  const selectAgent = (next: ClientAgent) => {
    if (next === agent) return
    setAgent(next)
    window.localStorage.setItem(agentPreferenceKey, next)
    setState(undefined)
    setModelResult(undefined)
    setError('')
    setLoading(true)
  }
  const selectedStatus = displayState.clients.find(
    (item) => item.client === agent,
  )
  const updateStatus = (status: ClientIntegrationStatus) =>
    setState(
      (current) =>
        current && {
          ...current,
          clients: current.clients.map((item) =>
            item.client === status.client ? status : item,
          ),
        },
    )

  return (
    <div className="w-full space-y-5 px-5 pb-5 pt-3 sm:px-6 sm:pb-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-ink">
            {t('clients.title')}
          </h2>
          <p className="mt-1 text-[13px] leading-6 text-ink-faint">
            {t('clients.description')}
          </p>
        </div>
        <button
          className={buttonClass}
          disabled={loading}
          onClick={refreshKeys}
        >
          {t(loading ? 'clients.loading' : 'clients.refresh')}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-500">
          {errorText(t, error)}
        </p>
      )}
      <>
        <div className="space-y-4 rounded-xl border border-line bg-surface p-4">
          <div>
            <p className="text-xs font-medium text-ink-soft">
              {t('clients.agent')}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {agents.map((value) => {
                const active = agent === value
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectAgent(value)}
                    className={`rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors ${
                      active ?
                        'border-brand bg-brand/10 text-ink ring-1 ring-brand/30'
                      : 'border-line bg-canvas text-ink-soft hover:bg-sunken hover:text-ink'
                    }`}
                  >
                    {agentNames[value]}
                  </button>
                )
              })}
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="min-w-0 text-xs text-ink-soft">
              <p>{t('clients.gateway')}</p>
              <p className={gatewayClass}>{displayState.baseUrl || '—'}</p>
            </div>
            <div className="text-xs text-ink-soft">
              {t('clients.apiKey')}
              <ClientKeySelect {...keySelectProps} />
              {keyError && (
                <p
                  role="alert"
                  className="mt-2 text-amber-600 dark:text-amber-400"
                >
                  {t('apiKeys.loadError')}
                </p>
              )}
            </div>
          </div>
        </div>
        {!serverRunning && (agent === 'claude' || agent === 'codex') && (
          <p className="text-xs leading-5 text-ink-faint">
            {t('clients.stopped')}
          </p>
        )}
        {modelError && (
          <p
            role="alert"
            className="text-xs text-amber-600 dark:text-amber-400"
          >
            {t('clients.errors.modelsFailed')}
          </p>
        )}
        {noModelsForKey && (
          <p
            role="alert"
            className="text-xs text-amber-600 dark:text-amber-400"
          >
            {t('clients.noModelsForKey')}
          </p>
        )}
        {agent === 'agy' ?
          <AgyClientCard
            baseUrl={displayState.baseUrl}
            apiKey={apiKey}
            ready={!checkState && !error}
            includeStatusline={agyIncludeStatusline}
            onIncludeStatuslineChange={setAgyIncludeStatusline}
            platform={shellPlatform}
            onPlatformChange={setShellPlatform}
            t={t}
          />
        : selectedStatus && (
            <ClientCard
              key={agent}
              status={selectedStatus}
              checkState={checkState}
              apiKey={apiKey}
              models={models}
              restrictModels={restrictModels}
              profiles={displayState.harnessProfiles}
              onUpdate={updateStatus}
              t={t}
            />
          )
        }
      </>
    </div>
  )
}

function AgyClientCard({
  baseUrl,
  apiKey,
  ready,
  includeStatusline,
  onIncludeStatuslineChange,
  platform,
  onPlatformChange,
  t,
}: {
  baseUrl: string
  apiKey: string
  ready: boolean
  includeStatusline: boolean
  onIncludeStatuslineChange: (checked: boolean) => void
  platform: ShellPlatform
  onPlatformChange: (platform: ShellPlatform) => void
  t: Translate
}) {
  const [copiedCommand, setCopiedCommand] = useState<{
    id: string
    text: string
  }>()
  const feedbackTimer = useRef<ReturnType<typeof setTimeout>>()

  useEffect(
    () => () => {
      if (feedbackTimer.current) clearTimeout(feedbackTimer.current)
    },
    [],
  )

  const generated = useMemo(
    () =>
      ready ?
        generateWebClientConfig({
          ...createDefaultWebClientInput(baseUrl, apiKey),
          agent: 'agy',
          agyIncludeStatusline: includeStatusline,
        })
      : null,
    [apiKey, baseUrl, includeStatusline, ready],
  )

  const handleCopy = (id: string, text: string) => {
    void copyTextToClipboard(text)
      .then(() => {
        if (feedbackTimer.current) clearTimeout(feedbackTimer.current)
        setCopiedCommand({ id, text })
        feedbackTimer.current = setTimeout(() => {
          feedbackTimer.current = undefined
          setCopiedCommand(undefined)
        }, 1500)
      })
      .catch(() => {})
  }

  return (
    <div
      data-client="agy"
      className="grid gap-5 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]"
    >
      <div className="space-y-4 rounded-xl border border-line bg-surface p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold text-ink">{agentNames.agy}</h3>
          <p className="text-xs leading-5 text-ink-faint">
            {t('clients.web.agyDescription')}
          </p>
        </div>

        <fieldset className={groupClass}>
          <legend className={legendClass}>
            {t('clients.pluginsSettings')}
          </legend>
          <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
            <span>{t('clients.web.agyStatusline')}</span>
            <CheckboxSwitch
              ariaLabel={t('clients.web.agyStatusline')}
              checked={includeStatusline}
              onChange={onIncludeStatuslineChange}
            />
          </label>
          <p className="text-[11px] leading-5 text-ink-faint">
            {t('clients.web.agyStatuslineHint')}
          </p>
        </fieldset>
      </div>

      <div className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3">
          <h3 className="text-sm font-semibold text-ink">
            {t('clients.web.generatedConfig')}
          </h3>
          <div className="flex items-center gap-2">
            <span className="text-xs text-ink-soft">
              {t('clients.web.platformLabel')}
            </span>
            <div className="inline-flex rounded-lg border border-line bg-sunken p-0.5">
              <button
                type="button"
                aria-pressed={platform === 'unix'}
                onClick={() => onPlatformChange('unix')}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  platform === 'unix' ?
                    'bg-surface text-ink shadow-sm'
                  : 'text-ink-soft hover:text-ink'
                }`}
              >
                {t('clients.web.platformUnix')}
              </button>
              <button
                type="button"
                aria-pressed={platform === 'powershell'}
                onClick={() => onPlatformChange('powershell')}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  platform === 'powershell' ?
                    'bg-surface text-ink shadow-sm'
                  : 'text-ink-soft hover:text-ink'
                }`}
              >
                {t('clients.web.platformPowerShell')}
              </button>
            </div>
          </div>
        </div>

        {generated?.commands.map((block) => {
          const script =
            platform === 'powershell' ? block.powershell : block.unix
          const isCopied =
            copiedCommand?.id === block.id && copiedCommand.text === script
          return (
            <section
              key={block.id}
              className="overflow-hidden rounded-xl border border-line bg-surface"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft bg-sunken/70 px-4 py-2.5">
                <span className="text-xs font-semibold text-ink">
                  {t(`clients.web.commands.${block.kind}`)}
                </span>
                <button
                  type="button"
                  className={copyButtonClass}
                  onClick={() => handleCopy(block.id, script)}
                >
                  {isCopied ? t('auth.copied') : t('dashboard.copy')}
                </button>
              </div>
              <pre className="overflow-x-auto p-4 font-mono text-[12px] leading-5 text-ink">
                <code>{script}</code>
              </pre>
            </section>
          )
        })}
      </div>
    </div>
  )
}

function ClientCard({
  status,
  checkState,
  apiKey,
  models,
  restrictModels,
  profiles,
  onUpdate,
  t,
}: {
  status: ClientIntegrationStatus
  checkState: ClientCheckState
  apiKey: string
  models: ClientModelOption[]
  restrictModels: boolean
  profiles: string[]
  onUpdate: (status: ClientIntegrationStatus) => void
  t: Translate
}) {
  const [model, setModel] = useState(status.model)
  const [fableModel, setFableModel] = useState(status.fableModel)
  const [opusModel, setOpusModel] = useState(status.opusModel)
  const [sonnetModel, setSonnetModel] = useState(status.sonnetModel)
  const [smallModel, setSmallModel] = useState(status.smallModel)
  const [reviewModel, setReviewModel] = useState(status.reviewModel)
  const [sandboxMode, setSandboxMode] = useState(
    status.codex?.sandboxMode ?? CODEX_CLIENT_DEFAULTS.sandboxMode,
  )
  const storedPolicy = status.codex?.approvalPolicy
  const initialPolicy =
    storedPolicy === undefined ?
      CODEX_CLIENT_DEFAULTS.approvalPolicy
    : (storedPolicy ?? '')
  const [approvalPolicy, setApprovalPolicy] = useState(initialPolicy)
  const [approvalsReviewer, setApprovalsReviewer] = useState(
    status.codex?.approvalsReviewer ?? CODEX_CLIENT_DEFAULTS.approvalsReviewer,
  )
  const [webSearch, setWebSearch] = useState(
    status.codex?.webSearch ?? CODEX_CLIENT_DEFAULTS.webSearch,
  )
  const [reasoningEffort, setReasoningEffort] = useState(
    status.codex?.reasoningEffort ?? '',
  )
  const initialContextWindow = String(
    status.codex?.modelContextWindow
      ?? CODEX_CLIENT_DEFAULTS.modelContextWindow,
  )
  const initialAutoCompactWindow =
    status.claudeAutoCompactWindow ?? String(CLAUDE_AUTO_COMPACT_WINDOW_DEFAULT)
  const [contextWindow, setContextWindow] = useState(initialContextWindow)
  const [autoCompactWindow, setAutoCompactWindow] = useState(
    initialAutoCompactWindow,
  )
  const contextWindowValue = parseContextWindow(contextWindow)
  const autoCompactWindowValue = parseContextWindow(
    autoCompactWindow,
    CLAUDE_AUTO_COMPACT_WINDOW_MIN,
  )
  const contextWindowInvalid =
    status.client === 'codex'
    && contextWindow !== initialContextWindow
    && contextWindowValue === undefined
  const autoCompactWindowInvalid =
    status.client === 'claude'
    && autoCompactWindow !== initialAutoCompactWindow
    && autoCompactWindowValue === undefined
  const [daemonAutoStart, setDaemonAutoStart] = useState(
    status.codex?.daemonAutoStart ?? CODEX_CLIENT_DEFAULTS.daemonAutoStart,
  )
  const [defaultModeRequestUserInput, setDefaultModeRequestUserInput] =
    useState(
      status.codex?.defaultModeRequestUserInput
        ?? CODEX_CLIENT_DEFAULTS.defaultModeRequestUserInput,
    )
  const [preventIdleSleep, setPreventIdleSleep] = useState(
    status.codex?.preventIdleSleep ?? CODEX_CLIENT_DEFAULTS.preventIdleSleep,
  )
  const [showTurnDetails, setShowTurnDetails] = useState(
    status.codex?.showTurnDetails ?? CODEX_CLIENT_DEFAULTS.showTurnDetails,
  )
  const permittedModel = (value: string) =>
    !restrictModels || models.some((item) => item.id === value) ? value : ''
  const selectedModel =
    permittedModel(model) || (restrictModels ? (models[0]?.id ?? '') : '')
  const advertisedEfforts =
    models.find((item) => item.id === selectedModel)?.reasoningEfforts ?? []
  const effortChoices: readonly string[] =
    advertisedEfforts.length ? advertisedEfforts : CODEX_REASONING_EFFORTS
  const maximumEffort =
    [...CODEX_REASONING_EFFORTS].reverse().find(
      // Ultra also enables client-side orchestration; prefer the highest
      // ordinary reasoning level when the model advertises one.
      (effort) => effort !== 'ultra' && advertisedEfforts.includes(effort),
    )
    ?? advertisedEfforts.at(-1)
    ?? CODEX_CLIENT_DEFAULTS.reasoningEffort
  const selectedEffort =
    (
      reasoningEffort
      && (!advertisedEfforts.length
        || advertisedEfforts.includes(reasoningEffort))
    ) ?
      reasoningEffort
    : maximumEffort
  const [nativeToolSearch, setNativeToolSearch] = useState(
    status.nativeToolSearch,
  )
  const [agentContext, setAgentContext] = useState(
    status.state === 'unconfigured' || status.agentContext,
  )
  const [plugins, setPlugins] = useState(status.plugins)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [pluginError, setPluginError] = useState('')
  const [pluginFailure, setPluginFailure] = useState<ClientCommandFailure>()
  const [profile, setProfile] = useState(
    profiles.includes('web') ? 'web' : (profiles[0] ?? 'web'),
  )
  const profileInitialized = useRef(false)
  useEffect(() => {
    if (status.client !== 'harness' || checkState || profileInitialized.current)
      return
    profileInitialized.current = true
    setProfile(profiles.includes('web') ? 'web' : (profiles[0] ?? 'web'))
  }, [status.client, profiles, checkState])
  useEffect(() => {
    setModel(status.model)
    setFableModel(status.fableModel)
    setOpusModel(status.opusModel)
    setSonnetModel(status.sonnetModel)
    setSmallModel(status.smallModel)
    setReviewModel(status.reviewModel)
    setSandboxMode(
      status.codex?.sandboxMode ?? CODEX_CLIENT_DEFAULTS.sandboxMode,
    )
    setApprovalPolicy(initialPolicy)
    setApprovalsReviewer(
      status.codex?.approvalsReviewer
        ?? CODEX_CLIENT_DEFAULTS.approvalsReviewer,
    )
    setWebSearch(status.codex?.webSearch ?? CODEX_CLIENT_DEFAULTS.webSearch)
    setReasoningEffort(status.codex?.reasoningEffort ?? '')
    setContextWindow(initialContextWindow)
    setAutoCompactWindow(initialAutoCompactWindow)
    setDaemonAutoStart(
      status.codex?.daemonAutoStart ?? CODEX_CLIENT_DEFAULTS.daemonAutoStart,
    )
    setDefaultModeRequestUserInput(
      status.codex?.defaultModeRequestUserInput
        ?? CODEX_CLIENT_DEFAULTS.defaultModeRequestUserInput,
    )
    setPreventIdleSleep(
      status.codex?.preventIdleSleep ?? CODEX_CLIENT_DEFAULTS.preventIdleSleep,
    )
    setShowTurnDetails(
      status.codex?.showTurnDetails ?? CODEX_CLIENT_DEFAULTS.showTurnDetails,
    )
    setNativeToolSearch(status.nativeToolSearch)
    setAgentContext(status.state === 'unconfigured' || status.agentContext)
    setPlugins(status.plugins)
  }, [status, initialPolicy, initialContextWindow, initialAutoCompactWindow])
  const descriptions = {
    claude: 'clients.claudeDescription',
    opencode: 'clients.opencodeDescription',
    codex: 'clients.codexDescription',
    harness: 'clients.harnessDescription',
  } satisfies Record<ClientId, LocaleKey>
  const action = async (operation: 'setup' | 'restore' | 'open') => {
    setBusy(true)
    setError('')
    setNotice('')
    setPluginError('')
    setPluginFailure(undefined)
    try {
      if (operation === 'open')
        unwrap(await window.electronAPI.openClientConfig(status.client))
      else if (operation === 'restore') {
        const result = unwrap(
          await window.electronAPI.restoreClient(
            status.client,
            status.revision,
          ),
        )
        onUpdate(result)
        setNotice('restored')
        setPluginError(result.pluginError ?? '')
        setPluginFailure(result.pluginFailure)
      } else {
        const result = unwrap(
          await window.electronAPI.setupClient({
            client: status.client,
            revision: status.revision,
            apiKey,
            profile: status.client === 'harness' ? profile : undefined,
            model: selectedModel,
            fableModel: permittedModel(fableModel),
            opusModel: permittedModel(opusModel),
            sonnetModel: permittedModel(sonnetModel),
            smallModel: permittedModel(smallModel),
            reviewModel: permittedModel(reviewModel),
            nativeToolSearch,
            agentContext,
            plugins,
            ...((
              status.client === 'claude'
              && autoCompactWindow !== initialAutoCompactWindow
            ) ?
              { claudeAutoCompactWindow: autoCompactWindowValue }
            : {}),
            ...(status.client === 'codex' ?
              {
                codex: {
                  sandboxMode: CODEX_SANDBOX_MODES.find(
                    (value) => value === sandboxMode,
                  ),
                  approvalPolicy: CODEX_APPROVAL_POLICIES.find(
                    (value) => value === approvalPolicy,
                  ),
                  approvalsReviewer: CODEX_APPROVAL_REVIEWERS.find(
                    (value) => value === approvalsReviewer,
                  ),
                  webSearch: CODEX_WEB_SEARCH_MODES.find(
                    (value) => value === webSearch,
                  ),
                  reasoningEffort: selectedEffort,
                  ...(contextWindow !== initialContextWindow ?
                    { modelContextWindow: contextWindowValue }
                  : {}),
                  daemonAutoStart,
                  defaultModeRequestUserInput,
                  preventIdleSleep,
                  showTurnDetails,
                },
              }
            : {}),
          }),
        )
        onUpdate(result.status)
        setNotice('saved')
        setPluginError(result.pluginError ?? '')
        setPluginFailure(result.pluginFailure)
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : 'operationFailed')
    } finally {
      setBusy(false)
    }
  }
  const togglePlugin = (plugin: ClientPlugin, checked: boolean) => {
    setPlugins((current) =>
      checked ?
        [...current, plugin]
      : current.filter((item) => item !== plugin),
    )
  }
  const chooseOption = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    placeholder: string | null = t('clients.chooseModel'),
    choices = models,
    disabled = false,
  ) => {
    const available = [...choices]
    if (value && !available.some((item) => item.id === value))
      available.unshift({ id: value, name: value })
    return (
      <label className="block text-xs text-ink-soft">
        {label}
        <select
          aria-label={`${agentNames[status.client]}: ${label}`}
          className={fieldClass}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={busy || disabled}
        >
          {placeholder !== null && <option value="">{placeholder}</option>}
          {available.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name === item.id ? item.id : `${item.name} · ${item.id}`}
            </option>
          ))}
        </select>
      </label>
    )
  }
  return (
    <section
      data-client={status.client}
      className="flex min-w-0 flex-col rounded-xl border border-line bg-surface p-5"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-base font-semibold text-ink">
          {agentNames[status.client]}
        </h3>
        <span
          className={`rounded-full px-2.5 py-1 text-[11px] ${!checkState && status.state === 'configured' ? 'bg-green-500/10 text-green-600 dark:text-green-400' : 'bg-sunken text-ink-faint'}`}
        >
          {t(
            checkState === 'checking' ? 'clients.loading' : (
              `clients.${checkState ?? status.state}`
            ),
          )}
        </span>
      </div>
      <p className="mt-2 text-xs leading-5 text-ink-faint">
        {t(descriptions[status.client])}
      </p>
      <fieldset disabled={busy || !!checkState} className="mt-5 space-y-4">
        {(status.client === 'claude' || status.client === 'codex') && (
          <fieldset className={groupClass}>
            <legend className={legendClass}>
              {t('clients.modelSettings')}
            </legend>
            <div
              className={
                status.client === 'codex' ? 'grid gap-4 sm:grid-cols-2' : ''
              }
            >
              {chooseOption(
                t('clients.model'),
                selectedModel,
                (value) => {
                  setModel(value)
                  if (status.client === 'codex') setReasoningEffort('')
                },
                restrictModels ? null : t('clients.chooseModel'),
              )}
              {status.client === 'codex'
                && chooseOption(
                  t('clients.reasoningEffort'),
                  selectedEffort,
                  setReasoningEffort,
                  null,
                  effortChoices.map((id) => ({ id, name: id })),
                )}
            </div>
            {status.client === 'claude' && (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  {chooseOption(
                    t('clients.fableModel'),
                    permittedModel(fableModel),
                    setFableModel,
                    t('clients.sameModel'),
                  )}
                  {chooseOption(
                    t('clients.opusModel'),
                    permittedModel(opusModel),
                    setOpusModel,
                    t('clients.sameModel'),
                  )}
                  {chooseOption(
                    t('clients.sonnetModel'),
                    permittedModel(sonnetModel),
                    setSonnetModel,
                    t('clients.sameModel'),
                  )}
                  {chooseOption(
                    t('clients.smallModel'),
                    permittedModel(smallModel),
                    setSmallModel,
                    t('clients.sameModel'),
                  )}
                </div>
                {chooseOption(
                  t('clients.reviewModel'),
                  permittedModel(reviewModel),
                  setReviewModel,
                  t('clients.clientDefault'),
                  restrictModels ? models : (
                    [
                      { id: 'codex-auto-review', name: 'codex-auto-review' },
                      ...models.filter(
                        (item) => item.id !== 'codex-auto-review',
                      ),
                    ]
                  ),
                )}
              </>
            )}
            {status.client === 'codex' ?
              <label className="block text-xs text-ink-soft">
                {t('clients.modelContextWindow')}
                <input
                  aria-label={`Codex: ${t('clients.modelContextWindow')}`}
                  aria-invalid={contextWindowInvalid}
                  inputMode="numeric"
                  className={fieldClass}
                  value={contextWindow}
                  onChange={(event) => setContextWindow(event.target.value)}
                />
                {contextWindowInvalid && (
                  <span role="alert" className="mt-1 block text-red-500">
                    {t('clients.modelContextWindowInvalid')}
                  </span>
                )}
              </label>
            : <label className="block text-xs text-ink-soft">
                {t('clients.autoCompactWindow')}
                <input
                  aria-label={`Claude Code: ${t('clients.autoCompactWindow')}`}
                  aria-invalid={autoCompactWindowInvalid}
                  inputMode="numeric"
                  className={fieldClass}
                  value={autoCompactWindow}
                  onChange={(event) => setAutoCompactWindow(event.target.value)}
                />
                {autoCompactWindowInvalid && (
                  <span role="alert" className="mt-1 block text-red-500">
                    {t('clients.autoCompactWindowInvalid')}
                  </span>
                )}
              </label>
            }
          </fieldset>
        )}
        {status.client === 'codex' && (
          <>
            <fieldset className={groupClass}>
              <legend className={legendClass}>
                {t('clients.permissionsSettings')}
              </legend>
              <div className="grid gap-4 sm:grid-cols-2">
                {chooseOption(
                  t('clients.sandboxMode'),
                  sandboxMode,
                  setSandboxMode,
                  null,
                  CODEX_SANDBOX_MODES.map((id) => ({
                    id,
                    name: t(`clients.sandboxModes.${id}`),
                  })),
                )}
                {chooseOption(
                  t('clients.approvalPolicy'),
                  approvalPolicy,
                  setApprovalPolicy,
                  storedPolicy === null ?
                    t('clients.customApprovalPolicy')
                  : null,
                  CODEX_APPROVAL_POLICIES.map((id) => ({
                    id,
                    name: t(`clients.approvalPolicies.${id}`),
                  })),
                  storedPolicy === null,
                )}
                {chooseOption(
                  t('clients.approvalsReviewer'),
                  approvalsReviewer,
                  setApprovalsReviewer,
                  null,
                  CODEX_APPROVAL_REVIEWERS.map((id) => ({
                    id,
                    name: t(`clients.approvalReviewers.${id}`),
                  })),
                )}
              </div>
            </fieldset>
            <fieldset className={groupClass}>
              <legend className={legendClass}>
                {t('clients.searchSettings')}
              </legend>
              {chooseOption(
                t('clients.webSearch'),
                webSearch,
                setWebSearch,
                null,
                CODEX_WEB_SEARCH_MODES.map((id) => ({
                  id,
                  name: t(`clients.webSearchModes.${id}`),
                })),
              )}
            </fieldset>
            <fieldset className={groupClass}>
              <legend className={legendClass}>
                {t('clients.featuresSettings')}
              </legend>
              <label className="flex items-center gap-2 text-xs text-ink-soft">
                <input
                  type="checkbox"
                  checked={daemonAutoStart}
                  onChange={(event) => setDaemonAutoStart(event.target.checked)}
                />
                {t('clients.daemonAutoStart')}
              </label>
              <label className="flex items-center gap-2 text-xs text-ink-soft">
                <input
                  type="checkbox"
                  checked={defaultModeRequestUserInput}
                  onChange={(event) =>
                    setDefaultModeRequestUserInput(event.target.checked)
                  }
                />
                {t('clients.defaultModeRequestUserInput')}
              </label>
              <label className="flex items-center gap-2 text-xs text-ink-soft">
                <input
                  type="checkbox"
                  checked={preventIdleSleep}
                  onChange={(event) =>
                    setPreventIdleSleep(event.target.checked)
                  }
                />
                {t('clients.preventIdleSleep')}
              </label>
              <label className="flex items-center gap-2 text-xs text-ink-soft">
                <input
                  type="checkbox"
                  checked={showTurnDetails}
                  onChange={(event) => setShowTurnDetails(event.target.checked)}
                />
                {t('clients.showTurnDetails')}
              </label>
            </fieldset>
          </>
        )}
        {status.client === 'claude' && (
          <fieldset className={groupClass}>
            <legend className={legendClass}>
              {t('clients.toolsSettings')}
            </legend>
            <label className="flex items-center gap-2 text-xs text-ink-soft">
              <input
                type="checkbox"
                checked={nativeToolSearch}
                onChange={(event) => setNativeToolSearch(event.target.checked)}
              />
              {t('clients.nativeToolSearch')}
            </label>
            <details className="rounded-lg border border-line-soft p-3">
              <summary className="cursor-pointer text-xs text-ink-soft">
                {t('clients.optionalPlugins')}
              </summary>
              <div className="mt-3 space-y-3">
                <label className="flex items-center gap-2 text-xs text-ink-soft">
                  <input
                    type="checkbox"
                    checked={plugins.includes('agent-inject')}
                    onChange={(event) =>
                      togglePlugin('agent-inject', event.target.checked)
                    }
                  />
                  {t('clients.agentInject')}
                </label>
                <label className="flex items-center gap-2 text-xs text-ink-soft">
                  <input
                    type="checkbox"
                    checked={plugins.includes('tool-search')}
                    onChange={(event) =>
                      togglePlugin('tool-search', event.target.checked)
                    }
                  />
                  {t('clients.toolSearchBridge')}
                </label>
              </div>
            </details>
          </fieldset>
        )}
        {status.client === 'opencode' && (
          <fieldset className={groupClass}>
            <legend className={legendClass}>
              {t('clients.pluginsSettings')}
            </legend>
            <label className="flex items-center gap-2 text-xs text-ink-soft">
              <input
                type="checkbox"
                checked={agentContext}
                onChange={(event) => setAgentContext(event.target.checked)}
              />
              {t('clients.agentContext')}
            </label>
          </fieldset>
        )}
        {status.client === 'harness' && (
          <fieldset className={groupClass}>
            <legend className={legendClass}>
              {t('clients.connectionSettings')}
            </legend>
            <label className="block text-xs text-ink-soft">
              {t('clients.profile')}
              <input
                className={fieldClass}
                list="harness-profiles"
                value={profile}
                onChange={(event) => setProfile(event.target.value)}
              />
              <datalist id="harness-profiles">
                {profiles.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </label>
            <p className="text-xs leading-5 text-ink-faint">
              {t('clients.harnessHint')}
            </p>
          </fieldset>
        )}
      </fieldset>
      <div className="mt-5 flex flex-wrap gap-2">
        <button
          className={primaryClass}
          disabled={
            busy
            || !!checkState
            || ((status.client === 'claude' || status.client === 'codex')
              && !selectedModel)
            || (status.client === 'harness' && !/^[\w-]{1,80}$/.test(profile))
            || contextWindowInvalid
            || autoCompactWindowInvalid
            || status.state === 'error'
          }
          onClick={() => void action('setup')}
        >
          {t(
            busy ? 'clients.working'
            : status.state === 'configured' ? 'clients.update'
            : 'clients.configure',
          )}
        </button>
        <button
          className={buttonClass}
          disabled={busy || !!checkState || status.state === 'unconfigured'}
          onClick={() => void action('open')}
        >
          {t('clients.open')}
        </button>
        {status.canRestore && (
          <button
            className={buttonClass}
            disabled={busy || !!checkState}
            onClick={() => void action('restore')}
          >
            {t('clients.restore')}
          </button>
        )}
      </div>
      {notice && (
        <p
          role="status"
          className="mt-3 text-xs leading-5 text-green-600 dark:text-green-400"
        >
          {t(notice === 'saved' ? 'clients.saved' : 'clients.restored')}
        </p>
      )}
      {notice === 'saved' && status.client === 'codex' && (
        <p className="mt-2 text-xs leading-5 text-ink-faint">
          {t('clients.codexRestart')}
        </p>
      )}
      {(error || status.error) && (
        <p role="alert" className="mt-3 text-xs leading-5 text-red-500">
          {errorText(t, error || status.error!)}
        </p>
      )}
      {pluginError && (
        <p
          role="alert"
          className="mt-3 text-xs leading-5 text-amber-600 dark:text-amber-400"
        >
          {t(
            notice === 'restored' ?
              'clients.pluginUninstallFailed'
            : 'clients.pluginFailed',
          )}{' '}
          {errorText(t, pluginError)}
          {pluginFailure && (
            <>
              <code className="mt-2 block break-all whitespace-pre-wrap rounded-lg bg-sunken px-3 py-2 font-mono text-ink-soft">
                {pluginFailure.command}
              </code>
              {pluginFailure.exitCode && (
                <span className="mt-1 block">
                  {t('clients.commandExit', { code: pluginFailure.exitCode })}
                </span>
              )}
            </>
          )}
        </p>
      )}
    </section>
  )
}

import { useEffect, useMemo, useRef, useState } from 'react'

import {
  CLAUDE_AUTO_COMPACT_WINDOW_DEFAULT,
  CLAUDE_AUTO_COMPACT_WINDOW_MIN,
  CODEX_APPROVAL_POLICIES,
  CODEX_APPROVAL_REVIEWERS,
  CODEX_CLIENT_DEFAULTS,
  CODEX_REASONING_EFFORTS,
  CODEX_SANDBOX_MODES,
  CODEX_WEB_SEARCH_MODES,
  parseContextWindow,
  type ClientModelOption,
  type ClientPlugin,
} from '../../shared/client-integrations'
import ClientKeySelect from '../components/ClientKeySelect'
import {
  CheckboxSwitch,
  formFieldClass,
  secondaryButtonClass,
} from '../components/ui/FormControls'
import { useLanguage } from '../contexts/LanguageContext'
import { useClientKey } from '../hooks/useClientKey'
import { copyTextToClipboard, downloadTextFile } from '../lib/browser-compat'
import {
  CLIENT_AGENT_LABELS,
  createDefaultWebClientInput,
  generateWebClientConfig,
  WEB_CLIENT_AGENTS,
  type ShellPlatform,
  type WebClientAgent,
  type WebClientConfigInput,
} from '../lib/web-client-config'

const AGENT_PREF_KEY = 'copilot-api-web-client-agent'
type ClientModelReply = Awaited<
  ReturnType<Window['electronAPI']['getClientModels']>
>

const AGENT_LABELS = CLIENT_AGENT_LABELS

const fieldClass = `mt-1.5 block ${formFieldClass}`
const buttonClass = `${secondaryButtonClass} px-3 py-1.5 text-xs`
const groupClass = 'space-y-4 rounded-lg border border-line-soft p-4'
const legendClass = 'px-1 text-xs font-medium text-ink-soft'

function detectInitialPlatform(): ShellPlatform {
  if (
    typeof navigator !== 'undefined'
    && /windows/iu.test(navigator.userAgent)
  ) {
    return 'powershell'
  }
  return 'unix'
}

function defaultGatewayUrl(initialBaseUrl?: string): string {
  const trimmed = initialBaseUrl?.trim()
  if (trimmed) return trimmed.replace(/\/+$/u, '')
  if (
    typeof window !== 'undefined'
    && /^https?:\/\//iu.test(window.location.origin)
  ) {
    return window.location.origin
  }
  return 'http://localhost:4141'
}

function pickHighestEffort(efforts: string[] | undefined): string {
  if (!efforts?.length) return CODEX_CLIENT_DEFAULTS.reasoningEffort
  return (
    [...CODEX_REASONING_EFFORTS].reverse().find(
      // Ultra also enables client-side orchestration; prefer the highest
      // ordinary reasoning level when the model advertises one.
      (effort) => effort !== 'ultra' && efforts.includes(effort),
    )
    ?? efforts.at(-1)
    ?? CODEX_CLIENT_DEFAULTS.reasoningEffort
  )
}

function readInitialAgent(): WebClientAgent {
  try {
    const saved = window.localStorage.getItem(AGENT_PREF_KEY)
    const matched = WEB_CLIENT_AGENTS.find((value) => value === saved)
    if (matched) return matched
  } catch {
    // Ignore storage failures.
  }
  return 'codex'
}

export default function WebClientConfigPage({
  initialBaseUrl = '',
  usageClient,
}: {
  initialBaseUrl?: string
  usageClient?: {
    apiKey: string
    getClientModels: (agent: 'codex' | 'claude') => Promise<ClientModelReply>
  }
}) {
  const { t } = useLanguage()
  const [input, setInput] = useState<WebClientConfigInput>(() => ({
    ...createDefaultWebClientInput(defaultGatewayUrl(initialBaseUrl)),
    agent: readInitialAgent(),
  }))
  const [customApiKey, setCustomApiKey] = useState('')
  const [includeKey, setIncludeKey] = useState(true)
  const [modelResult, setModelResult] = useState<{
    scope: string
    reply: ClientModelReply
  } | null>(null)
  const [platform, setPlatform] = useState<ShellPlatform>(detectInitialPlatform)
  const [copiedId, setCopiedId] = useState('')
  const [downloadedId, setDownloadedId] = useState('')
  const feedbackTimer = useRef<ReturnType<typeof setTimeout>>()

  useEffect(
    () => () => {
      if (feedbackTimer.current) clearTimeout(feedbackTimer.current)
    },
    [],
  )

  const {
    selectedKey,
    usingCustomKey,
    keysLoading,
    keyError,
    refreshTick,
    refreshKeys,
    keySelectProps,
  } = useClientKey(customApiKey, !usageClient)
  const selectedKeyId = selectedKey?.id
  const keyRestrictsModels =
    Boolean(usageClient) || selectedKey?.allowedModels !== undefined
  const currentAgent = input.agent
  const modelClient = currentAgent === 'codex' || currentAgent === 'claude'
  const modelScope = `${currentAgent}:${selectedKeyId ?? ''}:${refreshTick}`
  const catalog = modelResult?.scope === modelScope ? modelResult.reply : null
  const models: ClientModelOption[] =
    catalog && 'data' in catalog ? catalog.data : []
  const modelError = catalog !== null && 'error' in catalog
  const modelsLoading =
    modelClient && (keysLoading || (!keyError && catalog === null))
  const noModelsForKey =
    modelClient
    && Boolean(usageClient || selectedKeyId)
    && catalog !== null
    && !modelError
    && models.length === 0
  const modelSelectionUnavailable =
    modelsLoading || noModelsForKey || (keyRestrictsModels && modelError)

  useEffect(() => {
    if (
      keysLoading
      || keyError
      || (currentAgent !== 'codex' && currentAgent !== 'claude')
    ) {
      return
    }

    let active = true
    const request =
      usageClient ?
        usageClient.getClientModels(currentAgent)
      : window.electronAPI.getClientModels(currentAgent, selectedKeyId)
    void request
      .then((reply) => {
        if (!active) return
        setModelResult({ scope: modelScope, reply })
        if ('error' in reply) return
        if (reply.data.length > 0) {
          setInput((current) => {
            if (current.agent !== currentAgent) return current
            const existing = reply.data.find((m) => m.id === current.model)
            const chosen = existing ?? reply.data[0]
            if (currentAgent === 'codex') {
              const keepCurrentEffort =
                Boolean(existing)
                && Boolean(current.codex.reasoningEffort)
                && (!chosen.reasoningEfforts?.length
                  || chosen.reasoningEfforts.includes(
                    current.codex.reasoningEffort,
                  ))
              return {
                ...current,
                model: chosen.id,
                codex: {
                  ...current.codex,
                  reasoningEffort:
                    keepCurrentEffort ?
                      current.codex.reasoningEffort
                    : pickHighestEffort(chosen.reasoningEfforts),
                },
              }
            }
            if (!keyRestrictsModels) return { ...current, model: chosen.id }

            const allowedModels = new Set(reply.data.map((model) => model.id))
            const keepAllowed = (model: string) =>
              allowedModels.has(model) ? model : ''
            return {
              ...current,
              model: chosen.id,
              fableModel: keepAllowed(current.fableModel),
              opusModel: keepAllowed(current.opusModel),
              sonnetModel: keepAllowed(current.sonnetModel),
              smallModel: keepAllowed(current.smallModel),
              reviewModel: keepAllowed(current.reviewModel),
            }
          })
        }
      })
      .catch(() => {
        if (active) {
          setModelResult({
            scope: modelScope,
            reply: { error: 'modelsFailed' },
          })
        }
      })

    return () => {
      active = false
    }
  }, [
    currentAgent,
    keyError,
    keyRestrictsModels,
    keysLoading,
    modelScope,
    selectedKeyId,
    usageClient,
  ])

  const effectiveApiKey =
    usageClient ?
      usageClient.apiKey && !includeKey ?
        'YOUR_API_KEY'
      : usageClient.apiKey
    : usingCustomKey ? customApiKey
    : (selectedKey?.key ?? 'dummy')

  const [contextWindow, setContextWindow] = useState(
    String(CODEX_CLIENT_DEFAULTS.modelContextWindow),
  )
  const [autoCompactWindow, setAutoCompactWindow] = useState(
    String(CLAUDE_AUTO_COMPACT_WINDOW_DEFAULT),
  )
  const contextWindowValue = parseContextWindow(contextWindow)
  const autoCompactWindowValue = parseContextWindow(
    autoCompactWindow,
    CLAUDE_AUTO_COMPACT_WINDOW_MIN,
  )
  const contextWindowInvalid =
    input.agent === 'codex' && contextWindowValue === undefined
  const autoCompactWindowInvalid =
    input.agent === 'claude' && autoCompactWindowValue === undefined

  const generated = useMemo(
    () =>
      (
        keysLoading
        || keyError
        || modelSelectionUnavailable
        || contextWindowInvalid
        || autoCompactWindowInvalid
      ) ?
        null
      : generateWebClientConfig({
          ...input,
          apiKey: effectiveApiKey,
          codex: {
            ...input.codex,
            modelContextWindow:
              contextWindowValue ?? CODEX_CLIENT_DEFAULTS.modelContextWindow,
          },
          claudeAutoCompactWindow:
            autoCompactWindowValue ?? CLAUDE_AUTO_COMPACT_WINDOW_DEFAULT,
        }),
    [
      effectiveApiKey,
      input,
      keyError,
      keysLoading,
      modelSelectionUnavailable,
      contextWindowInvalid,
      autoCompactWindowInvalid,
      contextWindowValue,
      autoCompactWindowValue,
    ],
  )

  const selectAgent = (next: WebClientAgent) => {
    if (next === input.agent) return
    try {
      window.localStorage.setItem(AGENT_PREF_KEY, next)
    } catch {
      // Ignore storage failures.
    }
    setModelResult(null)
    setInput((current) => ({ ...current, agent: next, model: '' }))
  }

  const handleCopy = (id: string, text: string) => {
    void copyTextToClipboard(text)
      .then(() => {
        if (feedbackTimer.current) clearTimeout(feedbackTimer.current)
        setCopiedId(id)
        setDownloadedId('')
        feedbackTimer.current = setTimeout(() => {
          feedbackTimer.current = undefined
          setCopiedId('')
        }, 1500)
      })
      .catch(() => {})
  }

  const handleDownload = (id: string, filename: string, content: string) => {
    try {
      downloadTextFile(filename, content)
      if (feedbackTimer.current) clearTimeout(feedbackTimer.current)
      setDownloadedId(id)
      setCopiedId('')
      feedbackTimer.current = setTimeout(() => {
        feedbackTimer.current = undefined
        setDownloadedId('')
      }, 1500)
    } catch {
      // Ignore download failure in restricted environments.
    }
  }

  const toggleClaudePlugin = (plugin: ClientPlugin, enabled: boolean) => {
    setInput((current) => {
      const next =
        enabled ?
          [...new Set([...current.claudePlugins, plugin])]
        : current.claudePlugins.filter((item) => item !== plugin)
      return { ...current, claudePlugins: next }
    })
  }

  const selectedCodexModel = models.find((item) => item.id === input.model)
  const reasoningEfforts =
    selectedCodexModel?.reasoningEfforts?.length ?
      selectedCodexModel.reasoningEfforts
    : [...CODEX_REASONING_EFFORTS]

  const agentDescription =
    input.agent === 'codex' ? t('clients.codexDescription')
    : input.agent === 'claude' ? t('clients.claudeDescription')
    : input.agent === 'opencode' ? t('clients.opencodeDescription')
    : input.agent === 'harness' ? t('clients.harnessDescription')
    : t('clients.web.agyDescription')

  return (
    <div
      className={
        usageClient ? 'w-full space-y-5' : (
          'w-full space-y-5 px-5 pb-6 pt-3 sm:px-6'
        )
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-ink">
            {t('clients.title')}
          </h2>
          <p className="mt-1 text-[13px] leading-6 text-ink-faint">
            {t('clients.web.description')}
          </p>
        </div>
        <button
          type="button"
          className={buttonClass}
          disabled={modelsLoading}
          onClick={refreshKeys}
        >
          {modelsLoading ? t('clients.loading') : t('clients.refresh')}
        </button>
      </div>

      {/* Agent selector + Gateway connection */}
      <div className="space-y-4 rounded-xl border border-line bg-surface p-4">
        <div>
          <p className="text-xs font-medium text-ink-soft">
            {t('clients.agent')}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {WEB_CLIENT_AGENTS.map((agentId) => {
              const active = input.agent === agentId
              return (
                <button
                  key={agentId}
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectAgent(agentId)}
                  className={`rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors ${
                    active ?
                      'border-brand bg-brand/10 text-ink ring-1 ring-brand/30'
                    : 'border-line bg-canvas text-ink-soft hover:bg-sunken hover:text-ink'
                  }`}
                >
                  {AGENT_LABELS[agentId]}
                </button>
              )
            })}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="text-xs text-ink-soft">
            {t('clients.gateway')}
            <input
              type="text"
              name="web-client-gateway-url"
              autoComplete="off"
              spellCheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              data-bwignore="true"
              data-form-type="other"
              className={`${fieldClass} font-mono`}
              value={input.baseUrl}
              onChange={(event) =>
                setInput((current) => ({
                  ...current,
                  baseUrl: event.target.value,
                }))
              }
            />
            <span className="mt-1 block text-[11px] text-ink-faint">
              {t('clients.web.gatewayHint')}
            </span>
          </label>

          <div className="space-y-2">
            {usageClient ?
              usageClient.apiKey ?
                <label className="block cursor-pointer space-y-2 text-xs text-ink-soft">
                  <span className="flex items-start justify-between gap-3">
                    {t('clients.web.includeKey')}
                    <CheckboxSwitch
                      ariaLabel={t('clients.web.includeKey')}
                      checked={includeKey}
                      onChange={setIncludeKey}
                    />
                  </span>
                  <span className="block leading-5 text-ink-faint">
                    {t('clients.web.includeKeyHint')}
                  </span>
                </label>
              : <p className="text-xs text-ink-soft">{t('clients.noAuth')}</p>
            : <div className="text-xs text-ink-soft">
                {t('clients.apiKey')}
                <ClientKeySelect {...keySelectProps} />
              </div>
            }
            {keyError && (
              <p
                role="alert"
                className="text-xs text-amber-600 dark:text-amber-400"
              >
                {t('apiKeys.loadError')}
              </p>
            )}

            {usingCustomKey && (
              <>
                <input
                  type="text"
                  name="web-client-custom-api-key"
                  aria-label={t('clients.web.customKeyPlaceholder')}
                  placeholder={t('clients.web.customKeyPlaceholder')}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-bwignore="true"
                  data-form-type="other"
                  className={`${formFieldClass} font-mono`}
                  value={customApiKey}
                  onChange={(event) => setCustomApiKey(event.target.value)}
                />
                <p className="text-[11px] text-ink-faint">
                  {t('clients.web.managedKeyHint')}
                </p>
              </>
            )}
          </div>
        </div>
      </div>

      {modelError && (input.agent === 'codex' || input.agent === 'claude') && (
        <p role="alert" className="text-xs text-amber-600 dark:text-amber-400">
          {t('clients.errors.modelsFailed')}
        </p>
      )}
      {noModelsForKey && (
        <p role="alert" className="text-xs text-amber-600 dark:text-amber-400">
          {t('clients.noModelsForKey')}
        </p>
      )}

      {/* Two-column layout: Options on left, live generated output on right */}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
        {/* Left: Agent options */}
        <div className="space-y-4 rounded-xl border border-line bg-surface p-4">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-ink">
              {AGENT_LABELS[input.agent]}
            </h3>
            <p className="text-xs leading-5 text-ink-faint">
              {agentDescription}
            </p>
          </div>

          {input.agent === 'codex' && (
            <div className="space-y-4">
              <fieldset className={groupClass}>
                <legend className={legendClass}>
                  {t('clients.modelSettings')}
                </legend>
                <label className="block text-xs text-ink-soft">
                  {t('clients.model')}
                  {models.length > 0 ?
                    <select
                      aria-label={t('clients.model')}
                      className={fieldClass}
                      value={input.model}
                      onChange={(event) => {
                        const nextModel = event.target.value
                        const option = models.find((m) => m.id === nextModel)
                        setInput((current) => ({
                          ...current,
                          model: nextModel,
                          codex: {
                            ...current.codex,
                            reasoningEffort: pickHighestEffort(
                              option?.reasoningEfforts,
                            ),
                          },
                        }))
                      }}
                    >
                      {models.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  : <input
                      type="text"
                      aria-label={t('clients.model')}
                      disabled={modelSelectionUnavailable}
                      placeholder={t('clients.web.manualModelPlaceholder')}
                      autoComplete="off"
                      className={`${fieldClass} font-mono`}
                      value={input.model}
                      onChange={(event) =>
                        setInput((current) => ({
                          ...current,
                          model: event.target.value,
                        }))
                      }
                    />
                  }
                </label>

                <label className="block text-xs text-ink-soft">
                  {t('clients.reasoningEffort')}
                  <select
                    aria-label={t('clients.reasoningEffort')}
                    className={fieldClass}
                    value={input.codex.reasoningEffort}
                    onChange={(event) =>
                      setInput((current) => ({
                        ...current,
                        codex: {
                          ...current.codex,
                          reasoningEffort: event.target.value,
                        },
                      }))
                    }
                  >
                    {reasoningEfforts.map((effort) => (
                      <option key={effort} value={effort}>
                        {effort}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-xs text-ink-soft">
                  {t('clients.modelContextWindow')}
                  <input
                    aria-label={t('clients.modelContextWindow')}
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
              </fieldset>

              <fieldset className={groupClass}>
                <legend className={legendClass}>
                  {t('clients.permissionsSettings')}
                </legend>
                <label className="block text-xs text-ink-soft">
                  {t('clients.sandboxMode')}
                  <select
                    aria-label={t('clients.sandboxMode')}
                    className={fieldClass}
                    value={input.codex.sandboxMode}
                    onChange={(event) =>
                      setInput((current) => ({
                        ...current,
                        codex: {
                          ...current.codex,
                          sandboxMode: event.target
                            .value as WebClientConfigInput['codex']['sandboxMode'],
                        },
                      }))
                    }
                  >
                    {CODEX_SANDBOX_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {t(`clients.sandboxModes.${mode}`)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block text-xs text-ink-soft">
                  {t('clients.approvalPolicy')}
                  <select
                    aria-label={t('clients.approvalPolicy')}
                    className={fieldClass}
                    value={input.codex.approvalPolicy}
                    onChange={(event) =>
                      setInput((current) => ({
                        ...current,
                        codex: {
                          ...current.codex,
                          approvalPolicy: event.target
                            .value as WebClientConfigInput['codex']['approvalPolicy'],
                        },
                      }))
                    }
                  >
                    {CODEX_APPROVAL_POLICIES.map((policy) => (
                      <option key={policy} value={policy}>
                        {t(`clients.approvalPolicies.${policy}`)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block text-xs text-ink-soft">
                  {t('clients.approvalsReviewer')}
                  <select
                    aria-label={t('clients.approvalsReviewer')}
                    className={fieldClass}
                    value={input.codex.approvalsReviewer}
                    onChange={(event) =>
                      setInput((current) => ({
                        ...current,
                        codex: {
                          ...current.codex,
                          approvalsReviewer: event.target
                            .value as WebClientConfigInput['codex']['approvalsReviewer'],
                        },
                      }))
                    }
                  >
                    {CODEX_APPROVAL_REVIEWERS.map((reviewer) => (
                      <option key={reviewer} value={reviewer}>
                        {t(`clients.approvalReviewers.${reviewer}`)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block text-xs text-ink-soft">
                  {t('clients.webSearch')}
                  <select
                    aria-label={t('clients.webSearch')}
                    className={fieldClass}
                    value={input.codex.webSearch}
                    onChange={(event) =>
                      setInput((current) => ({
                        ...current,
                        codex: {
                          ...current.codex,
                          webSearch: event.target
                            .value as WebClientConfigInput['codex']['webSearch'],
                        },
                      }))
                    }
                  >
                    {CODEX_WEB_SEARCH_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {t(`clients.webSearchModes.${mode}`)}
                      </option>
                    ))}
                  </select>
                </label>
              </fieldset>

              <fieldset className={groupClass}>
                <legend className={legendClass}>
                  {t('clients.featuresSettings')}
                </legend>
                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                  <span>{t('clients.daemonAutoStart')}</span>
                  <CheckboxSwitch
                    ariaLabel={t('clients.daemonAutoStart')}
                    checked={input.codex.daemonAutoStart}
                    onChange={(checked) =>
                      setInput((current) => ({
                        ...current,
                        codex: { ...current.codex, daemonAutoStart: checked },
                      }))
                    }
                  />
                </label>
                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                  <span>{t('clients.defaultModeRequestUserInput')}</span>
                  <CheckboxSwitch
                    ariaLabel={t('clients.defaultModeRequestUserInput')}
                    checked={input.codex.defaultModeRequestUserInput}
                    onChange={(checked) =>
                      setInput((current) => ({
                        ...current,
                        codex: {
                          ...current.codex,
                          defaultModeRequestUserInput: checked,
                        },
                      }))
                    }
                  />
                </label>
                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                  <span>{t('clients.preventIdleSleep')}</span>
                  <CheckboxSwitch
                    ariaLabel={t('clients.preventIdleSleep')}
                    checked={input.codex.preventIdleSleep}
                    onChange={(checked) =>
                      setInput((current) => ({
                        ...current,
                        codex: { ...current.codex, preventIdleSleep: checked },
                      }))
                    }
                  />
                </label>
                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                  <span>{t('clients.showTurnDetails')}</span>
                  <CheckboxSwitch
                    ariaLabel={t('clients.showTurnDetails')}
                    checked={input.codex.showTurnDetails}
                    onChange={(checked) =>
                      setInput((current) => ({
                        ...current,
                        codex: { ...current.codex, showTurnDetails: checked },
                      }))
                    }
                  />
                </label>
              </fieldset>
            </div>
          )}

          {input.agent === 'claude' && (
            <div className="space-y-4">
              <fieldset className={groupClass}>
                <legend className={legendClass}>
                  {t('clients.modelSettings')}
                </legend>
                {(
                  [
                    ['model', 'clients.model', ''],
                    ['fableModel', 'clients.fableModel', 'clients.sameModel'],
                    ['opusModel', 'clients.opusModel', 'clients.sameModel'],
                    ['sonnetModel', 'clients.sonnetModel', 'clients.sameModel'],
                    ['smallModel', 'clients.smallModel', 'clients.sameModel'],
                    [
                      'reviewModel',
                      'clients.reviewModel',
                      'clients.clientDefault',
                    ],
                  ] as const
                ).map(([fieldKey, labelKey, emptyOptionKey]) => {
                  const fieldModels =
                    (
                      fieldKey === 'reviewModel'
                      && !keyRestrictsModels
                      && models.length > 0
                    ) ?
                      [
                        { id: 'codex-auto-review', name: 'codex-auto-review' },
                        ...models.filter(
                          (item) => item.id !== 'codex-auto-review',
                        ),
                      ]
                    : models
                  return (
                    <label
                      key={fieldKey}
                      className="block text-xs text-ink-soft"
                    >
                      {t(labelKey)}
                      {fieldModels.length > 0 ?
                        <select
                          aria-label={t(labelKey)}
                          className={fieldClass}
                          value={input[fieldKey]}
                          onChange={(event) =>
                            setInput((current) => ({
                              ...current,
                              [fieldKey]: event.target.value,
                            }))
                          }
                        >
                          {emptyOptionKey && (
                            <option value="">{t(emptyOptionKey)}</option>
                          )}
                          {fieldModels.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.name}
                            </option>
                          ))}
                        </select>
                      : <input
                          type="text"
                          aria-label={t(labelKey)}
                          disabled={modelSelectionUnavailable}
                          placeholder={
                            emptyOptionKey ?
                              t(emptyOptionKey)
                            : t('clients.web.manualModelPlaceholder')
                          }
                          autoComplete="off"
                          className={`${fieldClass} font-mono`}
                          value={input[fieldKey]}
                          onChange={(event) =>
                            setInput((current) => ({
                              ...current,
                              [fieldKey]: event.target.value,
                            }))
                          }
                        />
                      }
                    </label>
                  )
                })}
                <label className="block text-xs text-ink-soft">
                  {t('clients.autoCompactWindow')}
                  <input
                    aria-label={t('clients.autoCompactWindow')}
                    aria-invalid={autoCompactWindowInvalid}
                    inputMode="numeric"
                    className={fieldClass}
                    value={autoCompactWindow}
                    onChange={(event) =>
                      setAutoCompactWindow(event.target.value)
                    }
                  />
                  {autoCompactWindowInvalid && (
                    <span role="alert" className="mt-1 block text-red-500">
                      {t('clients.autoCompactWindowInvalid')}
                    </span>
                  )}
                </label>
              </fieldset>

              <fieldset className={groupClass}>
                <legend className={legendClass}>
                  {t('clients.toolsSettings')}
                </legend>
                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                  <span>{t('clients.nativeToolSearch')}</span>
                  <CheckboxSwitch
                    ariaLabel={t('clients.nativeToolSearch')}
                    checked={input.nativeToolSearch}
                    onChange={(checked) =>
                      setInput((current) => ({
                        ...current,
                        nativeToolSearch: checked,
                      }))
                    }
                  />
                </label>
                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                  <span>{t('clients.agentInject')}</span>
                  <CheckboxSwitch
                    ariaLabel={t('clients.agentInject')}
                    checked={input.claudePlugins.includes('agent-inject')}
                    onChange={(checked) =>
                      toggleClaudePlugin('agent-inject', checked)
                    }
                  />
                </label>
                <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                  <span>{t('clients.toolSearchBridge')}</span>
                  <CheckboxSwitch
                    ariaLabel={t('clients.toolSearchBridge')}
                    checked={input.claudePlugins.includes('tool-search')}
                    onChange={(checked) =>
                      toggleClaudePlugin('tool-search', checked)
                    }
                  />
                </label>
              </fieldset>
            </div>
          )}

          {input.agent === 'opencode' && (
            <fieldset className={groupClass}>
              <legend className={legendClass}>
                {t('clients.pluginsSettings')}
              </legend>
              <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                <span>{t('clients.agentContext')}</span>
                <CheckboxSwitch
                  ariaLabel={t('clients.agentContext')}
                  checked={input.opencodeAgentContext}
                  onChange={(checked) =>
                    setInput((current) => ({
                      ...current,
                      opencodeAgentContext: checked,
                    }))
                  }
                />
              </label>
            </fieldset>
          )}

          {input.agent === 'harness' && (
            <fieldset className={groupClass}>
              <legend className={legendClass}>
                {t('clients.connectionSettings')}
              </legend>
              <label className="block text-xs text-ink-soft">
                {t('clients.profile')}
                <input
                  type="text"
                  aria-label={t('clients.profile')}
                  autoComplete="off"
                  className={`${fieldClass} font-mono`}
                  value={input.harnessProfile}
                  onChange={(event) =>
                    setInput((current) => ({
                      ...current,
                      harnessProfile: event.target.value,
                    }))
                  }
                />
              </label>
              <p className="text-[11px] leading-5 text-ink-faint">
                {t('clients.harnessHint')}
              </p>
            </fieldset>
          )}

          {input.agent === 'agy' && (
            <fieldset className={groupClass}>
              <legend className={legendClass}>
                {t('clients.pluginsSettings')}
              </legend>
              <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-ink">
                <span>{t('clients.web.agyStatusline')}</span>
                <CheckboxSwitch
                  ariaLabel={t('clients.web.agyStatusline')}
                  checked={input.agyIncludeStatusline}
                  onChange={(checked) =>
                    setInput((current) => ({
                      ...current,
                      agyIncludeStatusline: checked,
                    }))
                  }
                />
              </label>
              <p className="text-[11px] leading-5 text-ink-faint">
                {t('clients.web.agyStatuslineHint')}
              </p>
            </fieldset>
          )}
        </div>

        {/* Right: Live generated files & commands */}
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
                  onClick={() => setPlatform('unix')}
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
                  onClick={() => setPlatform('powershell')}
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

          {generated?.files.map((file) => {
            const displayPath =
              platform === 'powershell' ? file.windowsPath : file.targetPath
            return (
              <section
                key={file.id}
                className="overflow-hidden rounded-xl border border-line bg-surface"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft bg-sunken/70 px-4 py-2.5">
                  <div className="min-w-0">
                    <span className="text-xs font-semibold text-ink">
                      {file.filename}
                    </span>
                    <span className="ml-2 font-mono text-[11px] text-ink-faint">
                      {t('clients.web.targetPath')}: {displayPath}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className={buttonClass}
                      onClick={() => handleCopy(file.id, file.content)}
                    >
                      {copiedId === file.id ?
                        t('auth.copied')
                      : t('dashboard.copy')}
                    </button>
                    <button
                      type="button"
                      className={buttonClass}
                      onClick={() =>
                        handleDownload(file.id, file.filename, file.content)
                      }
                    >
                      {downloadedId === file.id ?
                        t('clients.web.downloaded')
                      : t('clients.web.download')}
                    </button>
                  </div>
                </div>
                <pre className="max-h-[420px] overflow-auto p-4 font-mono text-[12px] leading-5 text-ink">
                  <code>{file.content}</code>
                </pre>
              </section>
            )
          })}

          {generated?.commands.map((block) => {
            const script =
              platform === 'powershell' ? block.powershell : block.unix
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
                    className={buttonClass}
                    onClick={() => handleCopy(block.id, script)}
                  >
                    {copiedId === block.id ?
                      t('auth.copied')
                    : t('dashboard.copy')}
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
    </div>
  )
}

import { useEffect, useMemo, useRef, useState } from 'react'

import {
  CODEX_APPROVAL_REVIEWERS,
  CODEX_CLIENT_DEFAULTS,
  CODEX_REASONING_EFFORTS,
  CODEX_SANDBOX_MODES,
  CODEX_WEB_SEARCH_MODES,
  type ClientModelOption,
  type ClientPlugin,
} from '../../shared/client-integrations'
import {
  CheckboxSwitch,
  formFieldClass,
  secondaryButtonClass,
} from '../components/ui/FormControls'
import { useLanguage } from '../contexts/LanguageContext'
import { copyTextToClipboard, downloadTextFile } from '../lib/browser-compat'
import {
  createDefaultWebClientInput,
  generateWebClientConfig,
  WEB_CLIENT_AGENTS,
  type ShellPlatform,
  type WebClientAgent,
  type WebClientConfigInput,
} from '../lib/web-client-config'
import type { GatewayApiKeyConfig } from '../types/ipc'

const AGENT_PREF_KEY = 'copilot-api-web-client-agent'
const CUSTOM_KEY_SENTINEL = '__custom__'

const AGENT_LABELS: Record<WebClientAgent, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  opencode: 'OpenCode',
  harness: 'DeepSeek Harness',
  agy: 'AGY CLI',
}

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

function isKeyActive(key: GatewayApiKeyConfig): boolean {
  if (key.enabled === false) return false
  if (!key.expiresAt) return true
  const parsed = Date.parse(key.expiresAt)
  return Number.isNaN(parsed) || parsed > Date.now()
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
}: {
  initialBaseUrl?: string
}) {
  const { t } = useLanguage()
  const [input, setInput] = useState<WebClientConfigInput>(() => ({
    ...createDefaultWebClientInput(defaultGatewayUrl(initialBaseUrl)),
    agent: readInitialAgent(),
  }))
  const [activeKeys, setActiveKeys] = useState<GatewayApiKeyConfig[]>([])
  const [selectedKeyOption, setSelectedKeyOption] = useState<string>('dummy')
  const [customApiKey, setCustomApiKey] = useState<string>('')
  const [models, setModels] = useState<ClientModelOption[]>([])
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelError, setModelError] = useState(false)
  const [platform, setPlatform] = useState<ShellPlatform>(detectInitialPlatform)
  const [refreshTick, setRefreshTick] = useState(0)
  const [copiedId, setCopiedId] = useState('')
  const [downloadedId, setDownloadedId] = useState('')
  const feedbackTimer = useRef<ReturnType<typeof setTimeout>>()

  useEffect(
    () => () => {
      if (feedbackTimer.current) clearTimeout(feedbackTimer.current)
    },
    [],
  )

  // Load active gateway API keys for convenient selection.
  useEffect(() => {
    let active = true
    void window.electronAPI
      .getManagedApiKeys()
      .then((list) => {
        if (!active) return
        const usable = list.filter(isKeyActive)
        setActiveKeys(usable)
        setSelectedKeyOption((current) => {
          if (current === CUSTOM_KEY_SENTINEL) return current
          if (usable.some((entry) => entry.key === current)) return current
          return usable[0]?.key ?? 'dummy'
        })
      })
      .catch(() => {
        if (active) setActiveKeys([])
      })
    return () => {
      active = false
    }
  }, [refreshTick])

  // Load agent-specific models for Codex and Claude Code.
  const currentAgent = input.agent
  useEffect(() => {
    if (currentAgent !== 'codex' && currentAgent !== 'claude') {
      setModels([])
      setModelError(false)
      setModelsLoading(false)
      return
    }

    let active = true
    setModels([])
    setModelsLoading(true)
    setModelError(false)
    void window.electronAPI
      .getClientModels(currentAgent)
      .then((reply) => {
        if (!active) return
        if ('error' in reply) {
          setModels([])
          setModelError(true)
          return
        }
        setModels(reply.data)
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
            return { ...current, model: chosen.id }
          })
        }
      })
      .catch(() => {
        if (active) {
          setModels([])
          setModelError(true)
        }
      })
      .finally(() => {
        if (active) setModelsLoading(false)
      })

    return () => {
      active = false
    }
  }, [currentAgent, refreshTick])

  const effectiveApiKey =
    selectedKeyOption === CUSTOM_KEY_SENTINEL ? customApiKey : selectedKeyOption

  const effectiveInput = useMemo<WebClientConfigInput>(
    () => ({ ...input, apiKey: effectiveApiKey }),
    [input, effectiveApiKey],
  )

  const generated = useMemo(
    () => generateWebClientConfig(effectiveInput),
    [effectiveInput],
  )

  const selectAgent = (next: WebClientAgent) => {
    if (next === input.agent) return
    try {
      window.localStorage.setItem(AGENT_PREF_KEY, next)
    } catch {
      // Ignore storage failures.
    }
    setModels([])
    setModelError(false)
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
    <div className="w-full space-y-5 px-5 pb-6 pt-3 sm:px-6">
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
          onClick={() => setRefreshTick((value) => value + 1)}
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
            <label className="block text-xs text-ink-soft">
              {t('clients.apiKey')}
              <select
                aria-label={t('clients.apiKey')}
                className={fieldClass}
                value={selectedKeyOption}
                onChange={(event) => setSelectedKeyOption(event.target.value)}
              >
                {activeKeys.length > 0 ?
                  activeKeys.map((entry, index) => (
                    <option key={entry.id} value={entry.key}>
                      {entry.name?.trim()
                        || t('clients.keyNumber', { n: index + 1 })}
                    </option>
                  ))
                : <option value="dummy">{t('clients.noAuth')}</option>}
                <option value={CUSTOM_KEY_SENTINEL}>
                  {t('clients.web.customKeyOption')}
                </option>
              </select>
            </label>

            {selectedKeyOption === CUSTOM_KEY_SENTINEL && (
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
            )}
          </div>
        </div>
      </div>

      {modelError && (input.agent === 'codex' || input.agent === 'claude') && (
        <p role="alert" className="text-xs text-amber-600 dark:text-amber-400">
          {t('clients.errors.modelsFailed')}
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
                  <span className="mt-1 block text-[11px] text-ink-faint">
                    {t('clients.reasoningEffortHint')}
                  </span>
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
                    fieldKey === 'reviewModel' && models.length > 0 ?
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

          {generated.files.map((file) => {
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

          {generated.commands.map((block) => {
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

import { useEffect, useMemo, useState } from 'react'
import { ConsolePreferences } from '../components/WebConsoleLogin'
import { TOKEN_USAGE_PERIODS } from '../components/dashboard/dashboard-format'
import { TokenUsagePanel } from '../components/dashboard/TokenUsagePanel'
import { useLanguage } from '../contexts/LanguageContext'
import { useTokenUsage } from '../hooks/useTokenUsage'
import { primaryButtonClass } from '../lib/button-styles'
import { isRemoteHttpConsole } from '../lib/web-api/client'
import { createReadOnlyUsageAPI } from '../lib/web-api/usage'
import AvailableModels from '../components/dashboard/AvailableModels'
import SubscriptionsPage from './SubscriptionsPage'
import WebClientConfigPage from './WebClientConfigPage'

const storageKey = 'copilot-api.console.usage-key'
const contentClass = 'relative min-h-0 flex-1 overflow-auto p-4'

function readSessionKey() {
  try {
    return window.sessionStorage.getItem(storageKey) ?? ''
  } catch {
    return ''
  }
}

function initialPeriod() {
  const period = new URLSearchParams(window.location.search).get('period')
  if (period === 'week') return 'last_7_days'
  if (period === 'month') return 'last_30_days'
  return TOKEN_USAGE_PERIODS.find((value) => value === period) ?? 'today'
}

export default function UsageConsole() {
  const { t } = useLanguage()
  const [credential, setCredential] = useState<string | null>(readSessionKey)
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState(false)

  function disconnect(unauthorized: boolean) {
    setCredential(null)
    setDraft('')
    setInvalid(unauthorized)
    try {
      window.sessionStorage.removeItem(storageKey)
    } catch {
      // Storage may be disabled.
    }
  }

  return (
    <div className="flex h-dvh flex-col bg-canvas text-[13px] text-ink">
      <header className="flex shrink-0 flex-wrap items-center justify-between border-b border-line bg-surface">
        <div className="flex items-center gap-2.5 px-4 py-3">
          <span
            aria-hidden="true"
            className="flex h-6 w-6 items-center justify-center rounded-md bg-brand text-[9px] font-bold text-white"
          >
            CA
          </span>
          <span className="text-sm font-bold">Copilot API</span>
          <span className="rounded-md bg-sunken px-2 py-1 text-xs text-ink-soft">
            {t('webConsole.clientPortal')}
          </span>
        </div>
        <ConsolePreferences />
      </header>
      {credential === null ?
        <main className={contentClass}>
          <form
            className="mx-auto mt-16 max-w-md space-y-4 rounded-2xl border border-line bg-surface p-6 shadow-sm"
            onSubmit={(event) => {
              event.preventDefault()
              setCredential(draft.trim())
              setDraft('')
            }}
          >
            <h1 className="text-lg font-semibold">
              {t('webConsole.readOnlyUsage')}
            </h1>
            <p className="text-ink-soft">{t('webConsole.usageAccess')}</p>
            {isRemoteHttpConsole() && (
              <p className="text-amber-700 dark:text-amber-300">
                {t('webConsole.usageInsecure')}
              </p>
            )}
            <input
              type="password"
              autoComplete="off"
              aria-label="API Key"
              placeholder="API Key"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value)
                setInvalid(false)
              }}
              className="w-full rounded-lg border border-line bg-canvas px-3 py-2 focus:border-accent focus:outline-none"
            />
            {invalid && (
              <p role="alert" className="text-red-600 dark:text-red-400">
                {t('webConsole.usageAuthError')}
              </p>
            )}
            <button
              type="submit"
              className={`${primaryButtonClass} w-full py-2`}
            >
              {t('webConsole.readOnlyUsage')}
            </button>
          </form>
        </main>
      : <UsageReport credential={credential} disconnect={disconnect} />}
    </div>
  )
}

const tabs = [
  { key: 'usage', label: 'dashboard.tabTokenUsage' },
  { key: 'subscriptions', label: 'dashboard.tabSubscriptions' },
  { key: 'models', label: 'dashboard.availableModels' },
  { key: 'clients', label: 'clients.title' },
] as const

function UsageReport({
  credential,
  disconnect,
}: {
  credential: string
  disconnect: (unauthorized: boolean) => void
}) {
  const { t } = useLanguage()
  const [invalid, setInvalid] = useState(false)
  const [failed, setFailed] = useState(false)
  const [isolated, setIsolated] = useState<boolean>()
  const [tab, setTab] = useState(() => {
    const requested = new URLSearchParams(window.location.search).get('tab')
    return tabs.find((item) => item.key === requested)?.key ?? 'usage'
  })
  const [modelsRevision, setModelsRevision] = useState(0)
  const [revision, setRevision] = useState(0)
  const api = useMemo(
    () =>
      createReadOnlyUsageAPI(
        credential,
        () => setInvalid(true),
        setIsolated,
        () => setFailed(true),
      ),
    [credential],
  )
  const usage = useTokenUsage({
    serverActive: true,
    initialPeriod: initialPeriod(),
    api,
  })
  const showSubscriptions = tab === 'subscriptions' && isolated === false
  const showClients = tab === 'clients' && isolated !== undefined

  useEffect(() => {
    if (isolated && tab === 'subscriptions') {
      if (usage.tokenUsageSettled) usage.resetTokenUsageState()
      setTab('usage')
      return
    }
    if (
      tab !== 'models'
      && !usage.tokenUsageSettled
      && !usage.tokenUsageLoading
      && !invalid
    ) {
      void usage.fetchTokenUsageData()
    }
  }, [tab, isolated, invalid, usage])
  useEffect(() => {
    if (invalid) disconnect(Boolean(credential))
  }, [invalid, credential, disconnect])
  useEffect(() => {
    if (!credential || isolated === undefined || invalid) return
    try {
      window.sessionStorage.setItem(storageKey, credential)
    } catch {
      // Remain connected in memory.
    }
  }, [credential, isolated, invalid])
  useEffect(() => {
    const params = new URLSearchParams({ period: usage.tokenUsagePeriod })
    if (tab !== 'usage') params.set('tab', tab)
    window.history.replaceState(null, '', `?${params.toString()}`)
  }, [usage.tokenUsagePeriod, tab])

  return (
    <>
      <div className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-line-soft bg-surface px-3 py-1.5 sm:px-4">
        <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-full bg-sunken p-1">
          {tabs
            .filter(
              (item) => item.key !== 'subscriptions' || isolated === false,
            )
            .map(({ key, label }) => (
              <button
                type="button"
                key={key}
                aria-pressed={tab === key}
                onClick={() => {
                  if (tab === key) return
                  // A model response may reflect a changed key isolation policy.
                  if (tab === 'models' || tab === 'clients') {
                    usage.resetTokenUsageState()
                    setFailed(false)
                  }
                  setTab(key)
                }}
                className={`shrink-0 rounded-full px-3 py-1.5 ${tab === key ? 'bg-accent-strong font-semibold text-white' : 'text-ink-soft hover:bg-surface'}`}
              >
                {t(label)}
              </button>
            ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {isolated && (
            <span className="text-ink-faint">
              {t('webConsole.isolatedUsage')}
            </span>
          )}
          <button
            type="button"
            className="text-accent hover:underline"
            onClick={() => disconnect(false)}
          >
            {t('webConsole.changeKey')}
          </button>
          {!showClients && (
            <button
              type="button"
              disabled={tab === 'usage' && usage.isRefreshing}
              className="rounded-md border border-line bg-surface px-3 py-1.5 hover:bg-sunken disabled:opacity-50"
              onClick={() => {
                if (tab === 'models') setModelsRevision((value) => value + 1)
                else if (showSubscriptions) setRevision((value) => value + 1)
                else {
                  setFailed(false)
                  void usage.fetchTokenUsageData()
                }
              }}
            >
              {t(
                showSubscriptions ?
                  'dashboard.quotaRefreshAll'
                : 'dashboard.refresh',
              )}
            </button>
          )}
        </div>
      </div>
      <main key={tab} className={contentClass}>
        {tab === 'models' ?
          <AvailableModels
            fetchModels={api.fetchModels}
            revision={modelsRevision}
          />
        : showClients ?
          <WebClientConfigPage usageClient={api.clientConfig} />
        : showSubscriptions ?
          <SubscriptionsPage
            refreshKey={revision}
            fetchUsage={api.fetchSubscriptionUsage}
          />
        : failed ?
          <p role="alert" className="text-red-600 dark:text-red-400">
            {t('webConsole.usageError')}
          </p>
        : <TokenUsagePanel
            usage={usage}
            readOnly
            readOnlyFetch={credential ? api.fetchRequestTraces : undefined}
            t={t}
          />
        }
      </main>
    </>
  )
}

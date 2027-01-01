import { useCallback, useEffect, useState } from 'react'
import { subscriptionProviders } from '../lib/subscription-providers'
import SubscriptionQuotaCard from '../components/SubscriptionQuotaCard'
import { PageLoadingSkeleton } from '../components/ui/LoadingState'
import { useLanguage } from '../contexts/LanguageContext'
import type { OAuthAccountSummary } from '@copilot-api/core/types/oauth'
import type { SubscriptionProvider } from '../../shared/types/ipc'

const providerOrder: SubscriptionProvider[] = [
  'github-copilot',
  'codex',
  'xai',
  'opencode-go',
]

interface ProviderGroup {
  provider: SubscriptionProvider
  accounts?: OAuthAccountSummary[]
  failed?: boolean
}

async function loadAccounts(
  provider: SubscriptionProvider,
): Promise<ProviderGroup> {
  if (provider === 'opencode-go') return { provider }
  const api = window.electronAPI
  const list = {
    'github-copilot': api.getCopilotAccounts,
    codex: api.getCodexAccounts,
    xai: api.getXaiAccounts,
  }[provider]
  try {
    const accounts = await list()
    return {
      provider,
      accounts: accounts.sort((a, b) => Number(b.active) - Number(a.active)),
    }
  } catch {
    return { provider, failed: true }
  }
}

export default function SubscriptionsPage({
  refreshKey,
  onManageProviders,
  fetchUsage,
}: {
  fetchUsage?: Window['electronAPI']['fetchSubscriptionUsage']
  refreshKey: number
  onManageProviders?: () => void
}) {
  const { t } = useLanguage()
  const [providers, setProviders] = useState<ProviderGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [cardRefreshKey, setCardRefreshKey] = useState(0)
  // Read-only users discover available accounts without accessing provider config.
  const hideUnavailable = useCallback((provider: SubscriptionProvider) => {
    setProviders((current) =>
      current.filter((item) => item.provider !== provider),
    )
  }, [])
  useEffect(() => {
    if (fetchUsage) {
      setProviders(providerOrder.map((provider) => ({ provider })))
      setLoading(false)
      setCardRefreshKey(refreshKey)
      return
    }
    let active = true
    setLoading(true)
    setFailed(false)
    void window.electronAPI
      .getProviderManagementConfig()
      .then(async (config) => {
        if (!active) return
        const enabled = providerOrder.filter((provider) =>
          config.providers.some(
            (item) => item.name === provider && item.enabled,
          ),
        )
        const groups = await Promise.all(enabled.map(loadAccounts))
        if (!active) return
        setProviders(groups)
        setCardRefreshKey((value) => value + 1)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [refreshKey, revision, fetchUsage])
  const accountCount = providers.reduce(
    (count, group) => count + (group.accounts?.length ?? 0),
    0,
  )
  return (
    <div className="subscriptions-page">
      <div className="subscriptions-page-heading">
        <div>
          <p className="subscriptions-eyebrow">
            {t('dashboard.quotaAccountUsage')}
          </p>
          <h2>{t('dashboard.tabSubscriptions')}</h2>
          <p className="subscriptions-description">
            {t('dashboard.quotaPageDescription')}
          </p>
        </div>
        {!fetchUsage && !loading && providers.length > 0 && !failed && (
          <span className="subscriptions-count">
            <span />
            {t('dashboard.quotaProviderCount', { n: providers.length })}
            {providers.some((group) => (group.accounts?.length ?? 0) > 1)
              && t('dashboard.quotaAccountCount', { n: accountCount })}
          </span>
        )}
      </div>
      {loading ?
        <PageLoadingSkeleton compact cards={4} label={t('dashboard.loading')} />
      : failed ?
        <div className="subscriptions-empty">
          <h3>{t('dashboard.quotaLoadFailedShort')}</h3>
          <p>{t('dashboard.quotaLoadFailed')}</p>
          <button
            className="subscriptions-action"
            onClick={() => setRevision((value) => value + 1)}
          >
            {t('dashboard.refresh')}
          </button>
        </div>
      : providers.length === 0 ?
        <div className="subscriptions-empty">
          <h3>{t('dashboard.quotaEmptyTitle')}</h3>
          {onManageProviders ?
            <>
              <p>{t('dashboard.quotaEmptyDescription')}</p>
              <button
                className="subscriptions-action"
                onClick={onManageProviders}
              >
                {t('dashboard.providerOverviewManage')}
              </button>
            </>
          : <p>{t('dashboard.quotaAccountUnavailable')}</p>}
        </div>
      : <div className="subscriptions-grid">
          {providers.map(({ provider, accounts, failed: listFailed }) => {
            if (listFailed)
              return (
                <section
                  key={provider}
                  className="quota-provider-card"
                  role="alert"
                >
                  <h3>{subscriptionProviders[provider].name}</h3>
                  <p className="quota-card-message">
                    {t('dashboard.quotaLoadFailed')}
                  </p>
                  <button
                    className="subscriptions-action"
                    onClick={() => setRevision((value) => value + 1)}
                  >
                    {t('dashboard.refresh')}
                  </button>
                </section>
              )
            if (accounts && accounts.length > 1)
              return accounts.map((account) => (
                <SubscriptionQuotaCard
                  key={provider + ':' + account.accountId}
                  account={account}
                  provider={provider}
                  refreshKey={cardRefreshKey}
                />
              ))
            return (
              <SubscriptionQuotaCard
                key={provider}
                fetchUsage={fetchUsage}
                onUnavailable={fetchUsage ? hideUnavailable : undefined}
                provider={provider}
                refreshKey={cardRefreshKey}
              />
            )
          })}
        </div>
      }
    </div>
  )
}

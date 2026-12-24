import { useRef, useState } from 'react'
import { tokenUsageFilterArgs } from '../../shared/token-usage-filters'
import type {
  ClientKeyOption,
  TokenUsageDailySummary,
  TokenUsageEventsPage,
  TokenUsagePeriod,
  TokenUsageSessionsPage,
  TokenUsageSummary,
  TokenUsageUpstreamCredential,
} from '../../shared/types/ipc'

const TOKEN_USAGE_EVENTS_PAGE_SIZE = 10
const TOKEN_USAGE_SESSIONS_PAGE_SIZE = 5

interface UseTokenUsageOptions {
  serverActive: boolean
  initialPeriod?: TokenUsagePeriod
  api?: Pick<
    Window['electronAPI'],
    | 'fetchTokenUsage'
    | 'fetchTokenUsageDaily'
    | 'fetchTokenUsageEvents'
    | 'fetchTokenUsageSessions'
  >
}

export function useTokenUsage({
  serverActive,
  api = window.electronAPI,
  initialPeriod = 'today',
}: UseTokenUsageOptions) {
  const [tokenUsage, setTokenUsage] = useState<TokenUsageSummary | null>(null)
  const [tokenUsageDaily, setTokenUsageDaily] =
    useState<TokenUsageDailySummary | null>(null)
  const [tokenUsageEvents, setTokenUsageEvents] =
    useState<TokenUsageEventsPage | null>(null)
  const [tokenUsageEventsPage, setTokenUsageEventsPage] = useState(1)
  const [tokenUsageSessions, setTokenUsageSessions] =
    useState<TokenUsageSessionsPage | null>(null)
  const [tokenUsageSessionsPage, setTokenUsageSessionsPage] = useState(1)
  const [tokenUsagePeriod, setTokenUsagePeriod] =
    useState<TokenUsagePeriod>(initialPeriod)
  const [apiKeyFilter, setApiKeyFilter] = useState<ClientKeyOption>({ id: '' })
  const apiKeyFilterRef = useRef('')
  const [upstreamCredential, setUpstreamCredential] =
    useState<TokenUsageUpstreamCredential>()
  const upstreamCredentialRef = useRef<TokenUsageUpstreamCredential>()
  const [upstreamCredentials, setUpstreamCredentials] = useState<
    TokenUsageUpstreamCredential[]
  >([])
  const [tokenUsageLoading, setTokenUsageLoading] = useState(false)
  const [tokenUsageSettled, setTokenUsageSettled] = useState(false)
  const [tokenUsageEventsLoading, setTokenUsageEventsLoading] = useState(false)
  const [tokenUsageSessionsLoading, setTokenUsageSessionsLoading] =
    useState(false)
  const [tokenUsageSessionsError, setTokenUsageSessionsError] = useState(false)

  const tokenUsageRequestId = useRef(0)
  const tokenUsageEventsRequestId = useRef(0)
  const tokenUsageSessionsRequestId = useRef(0)

  const filterArgs = () =>
    tokenUsageFilterArgs(
      apiKeyFilterRef.current || undefined,
      upstreamCredentialRef.current,
    )

  const fetchTokenUsageEvents = async (
    period: TokenUsagePeriod,
    page: number,
  ) => {
    const requestId = ++tokenUsageEventsRequestId.current
    setTokenUsageEventsLoading(true)
    try {
      const tokenUsageEventsData = await api.fetchTokenUsageEvents(
        period,
        page,
        TOKEN_USAGE_EVENTS_PAGE_SIZE,
        ...filterArgs(),
      )
      if (
        requestId === tokenUsageEventsRequestId.current
        && tokenUsageEventsData
      ) {
        setTokenUsageEvents(tokenUsageEventsData as TokenUsageEventsPage)
      }
    } catch {
      // The server may still be initializing.
    } finally {
      if (requestId === tokenUsageEventsRequestId.current) {
        setTokenUsageEventsLoading(false)
      }
    }
  }

  const fetchTokenUsageSessions = async (
    period: TokenUsagePeriod,
    page: number,
  ) => {
    const requestId = ++tokenUsageSessionsRequestId.current
    setTokenUsageSessionsLoading(true)
    setTokenUsageSessionsError(false)
    try {
      const tokenUsageSessionsData = await api.fetchTokenUsageSessions(
        period,
        page,
        TOKEN_USAGE_SESSIONS_PAGE_SIZE,
        ...filterArgs(),
      )
      if (requestId === tokenUsageSessionsRequestId.current) {
        setTokenUsageSessions(
          tokenUsageSessionsData ?
            (tokenUsageSessionsData as TokenUsageSessionsPage)
          : null,
        )
        setTokenUsageSessionsError(!tokenUsageSessionsData)
      }
    } catch {
      if (requestId === tokenUsageSessionsRequestId.current) {
        setTokenUsageSessions(null)
        setTokenUsageSessionsError(true)
      }
    } finally {
      if (requestId === tokenUsageSessionsRequestId.current) {
        setTokenUsageSessionsLoading(false)
      }
    }
  }

  const fetchTokenUsageData = async (
    period: TokenUsagePeriod = tokenUsagePeriod,
    page: number = tokenUsageEventsPage,
    sessionsPage: number = tokenUsageSessionsPage,
  ) => {
    const requestId = ++tokenUsageRequestId.current
    const eventsRequestId = ++tokenUsageEventsRequestId.current
    setTokenUsageLoading(true)
    setTokenUsageEventsLoading(true)
    try {
      const [tokenUsageData, tokenUsageDailyData, tokenUsageEventsData] =
        await Promise.all([
          api.fetchTokenUsage(period, ...filterArgs()),
          api.fetchTokenUsageDaily(period, ...filterArgs()),
          api.fetchTokenUsageEvents(
            period,
            page,
            TOKEN_USAGE_EVENTS_PAGE_SIZE,
            ...filterArgs(),
          ),
          fetchTokenUsageSessions(period, sessionsPage),
        ])
      if (requestId === tokenUsageRequestId.current && tokenUsageData) {
        const summary = tokenUsageData as TokenUsageSummary
        setTokenUsage(summary)
        setUpstreamCredentials(summary.upstreamCredentials ?? [])
      }
      if (requestId === tokenUsageRequestId.current && tokenUsageDailyData) {
        setTokenUsageDaily(tokenUsageDailyData as TokenUsageDailySummary)
      }
      if (
        eventsRequestId === tokenUsageEventsRequestId.current
        && tokenUsageEventsData
      ) {
        setTokenUsageEvents(tokenUsageEventsData as TokenUsageEventsPage)
      }
    } catch {
      // The server may still be initializing.
    } finally {
      if (requestId === tokenUsageRequestId.current) {
        setTokenUsageLoading(false)
        setTokenUsageSettled(true)
      }
      if (eventsRequestId === tokenUsageEventsRequestId.current) {
        setTokenUsageEventsLoading(false)
      }
    }
  }

  const resetTokenUsageState = () => {
    setTokenUsage(null)
    setUpstreamCredentials([])
    setTokenUsageDaily(null)
    setTokenUsageEvents(null)
    setTokenUsageEventsPage(1)
    setTokenUsageSessions(null)
    setTokenUsageSessionsPage(1)
    setTokenUsageSessionsError(false)
    setTokenUsageLoading(false)
    setTokenUsageSettled(false)
    setTokenUsageEventsLoading(false)
    setTokenUsageSessionsLoading(false)
  }

  const refreshFilteredUsage = () => {
    setTokenUsageEventsPage(1)
    setTokenUsageSessionsPage(1)
    setTokenUsage(null)
    setTokenUsageDaily(null)
    setTokenUsageEvents(null)
    setTokenUsageSessions(null)
    if (serverActive) void fetchTokenUsageData(tokenUsagePeriod, 1, 1)
  }

  const handleApiKeyFilterChange = (value: ClientKeyOption) => {
    apiKeyFilterRef.current = value.id
    setApiKeyFilter(value)
    refreshFilteredUsage()
  }

  const handleUpstreamCredentialChange = (
    value?: TokenUsageUpstreamCredential,
  ) => {
    upstreamCredentialRef.current = value
    setUpstreamCredential(value)
    refreshFilteredUsage()
  }

  const handleTokenUsagePeriodChange = (nextPeriod: TokenUsagePeriod) => {
    setTokenUsagePeriod(nextPeriod)
    setTokenUsageEventsPage(1)
    tokenUsageSessionsRequestId.current += 1
    setTokenUsageSessions(null)
    setTokenUsageSessionsPage(1)
    setTokenUsageSessionsLoading(false)
    setTokenUsageSessionsError(false)
    if (serverActive) void fetchTokenUsageData(nextPeriod, 1, 1)
  }

  const handleTokenUsageEventsPageChange = (nextPage: number) => {
    setTokenUsageEventsPage(nextPage)
    if (serverActive) void fetchTokenUsageEvents(tokenUsagePeriod, nextPage)
  }

  const handleTokenUsageSessionsPageChange = (nextPage: number) => {
    setTokenUsageSessionsPage(nextPage)
    if (serverActive) void fetchTokenUsageSessions(tokenUsagePeriod, nextPage)
  }

  return {
    apiKeyFilter,
    fetchTokenUsageData,
    handleApiKeyFilterChange,
    handleUpstreamCredentialChange,
    handleTokenUsageEventsPageChange,
    handleTokenUsagePeriodChange,
    handleTokenUsageSessionsPageChange,
    isRefreshing:
      tokenUsageLoading || tokenUsageEventsLoading || tokenUsageSessionsLoading,
    resetTokenUsageState,
    tokenUsage,
    tokenUsageDaily,
    tokenUsageEvents,
    tokenUsageEventsLoading,
    tokenUsageEventsPage,
    tokenUsageLoading,
    tokenUsagePeriod,
    tokenUsageSessions,
    tokenUsageSessionsError,
    tokenUsageSessionsLoading,
    tokenUsageSettled,
    upstreamCredential,
    upstreamCredentials,
  }
}

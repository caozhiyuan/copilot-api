import { subscriptionUsagePath } from '../../../shared/subscription-usage'
import type { AdminDiagnosticsResponse } from '@copilot-api/core/types/admin'
import type {
  SubscriptionProvider,
  SubscriptionUsage,
} from '@copilot-api/core/types/subscription-usage'
import type {
  TokenUsagePeriod,
  TokenUsageUpstreamCredential,
} from '@copilot-api/core/types/token-usage'
import { isAdminDiagnosticsResponse } from '../../../shared/diagnostics'
import type { ClientModelOption } from '../../../shared/client-integrations'
import {
  setTokenUsageQueryFilters,
  tracePath,
  type TraceQuery,
} from '../../../shared/token-usage-filters'
import type { DashboardModel } from '../../components/dashboard/dashboard-format'
import { adminFetch, adminNullableJson } from './client'
import { clientModelPath } from './clients-media'

const TOKEN_USAGE_PERIODS = new Set([
  'today',
  'this_week',
  'last_7_days',
  'this_month',
  'last_30_days',
  'lifetime',
])

function normalizePeriod(period: TokenUsagePeriod): string {
  return TOKEN_USAGE_PERIODS.has(period) ? period : 'today'
}

function subscriptionReader(
  read: (path: string) => Promise<Response>,
  prefix = '',
) {
  return async (
    provider: SubscriptionProvider,
    accountId?: string,
  ): Promise<SubscriptionUsage | null> => {
    const path = subscriptionUsagePath(provider, prefix ? accountId : undefined)
    const response = await read(prefix + path)
    if (response.status === 404) return null
    if (!response.ok) throw new Error('Failed to fetch subscription usage')
    return (await response.json()) as SubscriptionUsage
  }
}

export function createReadOnlyUsageAPI(
  key: string,
  onUnauthorized: () => void,
  onIsolation: (isolated: boolean) => void,
  onFailure: () => void,
) {
  const bearer = /^(?:authorization\s*:\s*)?bearer\s+(.+)$/iu.exec(key)
  const apiKey = bearer?.[1] ?? key.replace(/^x-api-key\s*:\s*/iu, '')
  const read = async (path: string) => {
    const headers = new Headers()
    if (bearer) headers.set('Authorization', `Bearer ${apiKey}`)
    else if (key) headers.set('x-api-key', apiKey)
    const response = await fetch(path, {
      headers,
      cache: 'no-store',
      redirect: 'error',
    })
    if (response.status === 401) onUnauthorized()
    const isolated = response.headers.get('x-api-key-usage-isolated')
    if (response.ok || isolated === 'true') onIsolation(isolated === 'true')
    return response
  }
  return {
    clientConfig: {
      apiKey,
      getClientModels: async (client: 'claude' | 'codex') => {
        const response = await read(clientModelPath(client))
        if (!response.ok) throw new Error('Failed to load client models')
        const data: unknown = await response.json()
        if (!Array.isArray(data)) throw new Error('Invalid client model list')
        return { data: data as ClientModelOption[] }
      },
    },
    fetchModels: async (): Promise<DashboardModel[]> => {
      const response = await read('/models')
      if (!response.ok) throw new Error('Failed to load models')
      const payload = (await response.json()) as { data?: unknown }
      if (!Array.isArray(payload?.data)) throw new Error('Invalid model list')
      return payload.data.filter(
        (item: unknown): item is DashboardModel =>
          typeof item === 'object'
          && item !== null
          && 'id' in item
          && typeof item.id === 'string'
          && item.id.trim().length > 0,
      )
    },
    fetchSubscriptionUsage: subscriptionReader(read),
    fetchRequestTraces: async (query: TraceQuery) => {
      const response = await read(tracePath(query, true))
      return response.ok ? ((await response.json()) as unknown) : null
    },
    ...createTokenUsageAPI(async (path) => {
      try {
        const response = await read(path)
        if (response.ok) return (await response.json()) as unknown
        if (response.status === 401) return null
      } catch {
        // A failed request must not look like an empty report.
      }
      onFailure()
      return null
    }),
  }
}

export function createWebUsageAPI() {
  return {
    fetchUsage: () => adminNullableJson('/admin/usage'),
    fetchSubscriptionUsage: subscriptionReader(adminFetch, '/admin'),
    fetchModels: () => adminNullableJson('/admin/models'),
    fetchDiagnostics: async (): Promise<AdminDiagnosticsResponse | null> => {
      const result = await adminNullableJson('/admin/diagnostics')
      return isAdminDiagnosticsResponse(result) ? result : null
    },

    fetchRequestTraces: (query: TraceQuery) =>
      adminNullableJson(tracePath(query)),
    ...createTokenUsageAPI((path) => adminNullableJson(`/admin${path}`)),
  }
}

function createTokenUsageAPI(read: (path: string) => Promise<unknown>) {
  return {
    fetchTokenUsage: (
      period: TokenUsagePeriod,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({ period: normalizePeriod(period) })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return read(`/token-usage?${params.toString()}`)
    },
    fetchTokenUsageDaily: (
      period: TokenUsagePeriod,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({ period: normalizePeriod(period) })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return read(`/token-usage/daily?${params.toString()}`)
    },
    fetchTokenUsageEvents: (
      period: TokenUsagePeriod,
      page: number,
      pageSize: number,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({
        page: String(Number.isFinite(page) && page > 0 ? Math.floor(page) : 1),
        page_size: String(
          Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 20,
        ),
        period: normalizePeriod(period),
      })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return read(`/token-usage/events?${params.toString()}`)
    },
    fetchTokenUsageSessions: (
      period: TokenUsagePeriod,
      page: number,
      pageSize: number,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({
        page: String(Number.isFinite(page) && page > 0 ? Math.floor(page) : 1),
        page_size: String(
          Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 5,
        ),
        period: normalizePeriod(period),
      })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return read(`/token-usage/sessions?${params.toString()}`)
    },
  }
}

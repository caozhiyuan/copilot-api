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
import {
  setTokenUsageQueryFilters,
  tracePath,
  type TraceQuery,
} from '../../../shared/token-usage-filters'
import { adminFetch, adminNullableJson } from './client'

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

export function createWebUsageAPI() {
  return {
    fetchUsage: () => adminNullableJson('/admin/usage'),
    fetchSubscriptionUsage: async (
      provider: SubscriptionProvider,
    ): Promise<SubscriptionUsage | null> => {
      const response = await adminFetch(`/admin/usage/${provider}`)
      if (response.status === 404) return null
      if (!response.ok) throw new Error('Failed to fetch subscription usage')
      return (await response.json()) as SubscriptionUsage
    },
    fetchModels: () => adminNullableJson('/admin/models'),
    fetchDiagnostics: async (): Promise<AdminDiagnosticsResponse | null> => {
      const result = await adminNullableJson('/admin/diagnostics')
      return isAdminDiagnosticsResponse(result) ? result : null
    },

    fetchTokenUsage: (
      period: TokenUsagePeriod,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({ period: normalizePeriod(period) })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return adminNullableJson(`/admin/token-usage?${params.toString()}`)
    },
    fetchTokenUsageDaily: (
      period: TokenUsagePeriod,
      apiKeyId?: string,
      upstreamCredential?: TokenUsageUpstreamCredential,
    ) => {
      const params = new URLSearchParams({ period: normalizePeriod(period) })
      setTokenUsageQueryFilters(params, apiKeyId, upstreamCredential)
      return adminNullableJson(`/admin/token-usage/daily?${params.toString()}`)
    },
    fetchRequestTraces: (query: TraceQuery) =>
      adminNullableJson(tracePath(query)),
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
      return adminNullableJson(`/admin/token-usage/events?${params.toString()}`)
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
      return adminNullableJson(
        `/admin/token-usage/sessions?${params.toString()}`,
      )
    },
  }
}

export type ApiKeyQuotaPeriod = "day" | "month" | "lifetime"

export type ApiKeyQuotaCurrency = string

export interface ApiKeyRateLimitConfig {
  rpm?: number
  tpm?: number
  maxConcurrency?: number
}

export interface ApiKeyRateLimitUsage {
  requestsInWindow: number
  tokensInWindow: number
  activeRequests: number
  remainingRequests: number | null
  remainingTokens: number | null
  remainingConcurrency: number | null
  requestsResetAt: number | null
  tokensResetAt: number | null
}

export interface ApiKeyRateLimitLease {
  readonly apiKeyId: string
  settleTokens: (tokens: number) => void
  release: (options?: { refundRequest?: boolean }) => void
}

export interface SharedApiKeyRateLimitLease extends Omit<
  ApiKeyRateLimitLease,
  "release"
> {
  readonly lost?: AbortSignal
  release: (options?: { refundRequest?: boolean }) => void | Promise<void>
}

export type ApiKeyRateLimitReason = "concurrency" | "rpm" | "tpm"

export type ApiKeyRateLimitErrorCode =
  | "api_key_concurrency_exceeded"
  | "api_key_rpm_exceeded"
  | "api_key_tpm_exceeded"

export interface ApiKeyRateLimitHeaders {
  limitRequests?: number
  remainingRequests?: number
  resetRequestsSec?: number
  limitTokens?: number
  remainingTokens?: number
  resetTokensSec?: number
}

export type ApiKeyRateLimitDecision<Lease = SharedApiKeyRateLimitLease> =
  | {
      allowed: true
      lease: Lease
      headers: ApiKeyRateLimitHeaders
    }
  | {
      allowed: false
      reason: ApiKeyRateLimitReason
      code: ApiKeyRateLimitErrorCode
      message: string
      retryAfterSec: number
      headers: ApiKeyRateLimitHeaders
    }

export function hasApiKeyRateLimit(
  rateLimit: ApiKeyRateLimitConfig | undefined,
): rateLimit is ApiKeyRateLimitConfig {
  return Boolean(
    rateLimit
    && (rateLimit.rpm !== undefined
      || rateLimit.tpm !== undefined
      || rateLimit.maxConcurrency !== undefined),
  )
}

/** Shared admission boundary; file-backed deployments retain the in-process implementation. */
export interface RateLimitStore {
  acquire(
    key: GatewayApiKeyConfig,
  ): ApiKeyRateLimitDecision | null | Promise<ApiKeyRateLimitDecision | null>
  inspect(
    key: GatewayApiKeyConfig,
  ): ApiKeyRateLimitUsage | Promise<ApiKeyRateLimitUsage>
}

export interface GatewayApiKeyConfig {
  id: string
  key: string
  name?: string
  enabled?: boolean
  expiresAt?: string
  allowedModels?: Array<string>
  quota?: {
    period: ApiKeyQuotaPeriod
    amount: number
    currency?: ApiKeyQuotaCurrency
  }
  rateLimit?: ApiKeyRateLimitConfig
}

export interface ApiKeyQuotaBucket {
  api_key_id: string
  period: ApiKeyQuotaPeriod
  period_start_ms: number
  used_cost_nanos: number
}

export interface ApiKeyQuotaUsage {
  id: string
  currency?: ApiKeyQuotaCurrency
  usedAmount: number
  remainingAmount: number | null
  resetsAt: number | null
  rateLimit?: ApiKeyRateLimitUsage
}

export type ClientKeyOption = Pick<GatewayApiKeyConfig, "id" | "name">

export interface ClientKeyOptionsQuery {
  name: string
  limit: number
  after?: string
  activeOnly: boolean
}

export interface ClientKeyOptions {
  items: ClientKeyOption[]
  hasMore: boolean
}

export interface ClientKeyPageQuery {
  page: number
  pageSize: number
  name: string
}

export type ClientKeyListItem = Omit<GatewayApiKeyConfig, "key"> & {
  keyPreview: string
}

export function toClientKeyListItem({
  key,
  ...metadata
}: GatewayApiKeyConfig): ClientKeyListItem {
  return {
    ...metadata,
    keyPreview:
      key.length > 8 ?
        key.slice(0, 4) + "••••••••" + key.slice(-4)
      : "••••••••",
  }
}

export interface ClientKeyPage {
  items: Array<ClientKeyListItem>
  total: number
  usedCurrencies: Array<string>
  isolateApiKeyUsage?: boolean
  usageIsolationLocked?: boolean
  exchangeRates?: Record<string, number>
}

export function pageLocalClientKeys(
  keys: Array<GatewayApiKeyConfig>,
  { page, pageSize, name }: ClientKeyPageQuery,
): ClientKeyPage {
  const needle = name.trim().toLowerCase()
  const matches = keys.filter(
    (key) => !needle || key.name?.toLowerCase().includes(needle),
  )
  matches.sort((a, b) =>
    a.id < b.id ? -1
    : a.id > b.id ? 1
    : 0,
  )
  const start = (page - 1) * pageSize
  return {
    items: matches.slice(start, start + pageSize).map(toClientKeyListItem),
    total: matches.length,
    usedCurrencies: [
      ...new Set(
        keys.flatMap(({ quota }) => (quota?.currency ? [quota.currency] : [])),
      ),
    ].sort(),
  }
}

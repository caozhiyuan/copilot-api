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

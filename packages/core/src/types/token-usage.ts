import type { ApiKeyQuotaBucket } from "./api-key"

export type RequestOutcome = "completed" | "cancelled" | "error" | null

export interface RequestTimingSnapshot {
  id: string
  firstTokenMs: number | null
  durationMs: number | null
  safeguardDurationMs: number | null
  outcome: RequestOutcome
}

export interface RequestTiming extends RequestTimingSnapshot {
  protocolFailed?: boolean
  hasUsage: boolean
  recordFirstToken: () => void
  startSafeguard: () => () => void
}

export type TokenUsageSource = "copilot" | "provider"

export type TokenUsageEndpoint =
  | "alpha_search"
  | "chat_completions"
  | "decisions"
  | "embeddings"
  | "generate_content"
  | "images_generations"
  | "images_edits"
  | "messages"
  | "provider_messages"
  | "responses"
  | "videos_generations"

export type TokenUsagePeriod =
  | "today"
  | "this_week"
  | "last_7_days"
  | "this_month"
  | "last_30_days"
  | "lifetime"

export interface ImageTokenDetails {
  image_tokens?: number
  text_tokens?: number
}

export interface UsageTokens {
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
  cost?: number | null
  input_tokens?: number | null
  input_tokens_details?: ImageTokenDetails
  output_tokens?: number | null
  output_tokens_details?: ImageTokenDetails
  total_nano_aiu?: number | null
  total_tokens?: number | null
}

export interface TokenUsageCost {
  amount: number
  currency: string
  total_cost_nanos: number
}

export interface TokenUsageEventCost extends TokenUsageCost {
  source: string
}

export interface TokenUsageTiming {
  request_id: string | null
  first_token_ms: number | null
  duration_ms: number | null
  safeguard_duration_ms: number | null
  request_outcome: RequestOutcome
}

export interface PersistedTokenUsageEvent extends TokenUsageTiming {
  /** Stable across storage retries, distinct for each billable call. */
  usage_event_id?: string
  api_key_cost_nanos?: number | null
  api_key_id?: string | null
  api_key_name?: string | null
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
  cost_currency: string | null
  cost_source: string | null
  created_at_ms: number
  created_at_utc: string
  endpoint: TokenUsageEndpoint
  input_tokens: number
  model: string
  output_tokens: number
  provider_name: string | null
  root_session_id?: string | null
  session_id: string
  source: TokenUsageSource
  total_cost_nanos: number | null
  total_nano_aiu: number | null
  total_tokens: number
  trace_id: string
  user_agent: string
  user_id: string
  upstream_credential?: string | null
  upstream_request_id?: string | null
}

export interface TokenUsageTotals {
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
  costs: Array<TokenUsageCost>
  input_tokens: number
  output_tokens: number
  request_count: number
  total_nano_aiu: number | null
  total_tokens: number
}

export interface TokenUsageModelSummary extends TokenUsageTotals {
  average_first_token_ms: number | null
  output_tokens_per_second: number | null
  model: string
}

export interface TokenUsageSessionSummary extends TokenUsageTotals {
  session_id: string
}

export interface TokenUsageEventRecord extends TokenUsageTiming {
  api_key_id?: string | null
  api_key_name?: string | null
  output_tokens_per_second: number | null
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
  cost: TokenUsageEventCost | null
  created_at_ms: number
  created_at_utc: string
  endpoint: TokenUsageEndpoint
  id: number
  input_tokens: number
  model: string
  output_tokens: number
  provider_name: string | null
  root_session_id?: string | null
  session_id: string
  source: TokenUsageSource
  total_nano_aiu: number | null
  total_tokens: number
  trace_id: string
  user_agent: string
  user_id: string
  upstream_credential?: string | null
}

export interface TokenUsageSummary {
  byModel: Array<TokenUsageModelSummary>
  period: TokenUsagePeriod
  range: {
    end_ms: number
    end_utc: string
    start_ms: number
    start_utc: string
  }
  totals: TokenUsageTotals
  upstreamCredentials?: Array<TokenUsageUpstreamCredential>
}

export interface TokenUsageDailyBucket {
  byModel: Array<TokenUsageModelSummary>
  date: string
  end_ms: number
  start_ms: number
  totals: TokenUsageTotals
}

export interface TokenUsageDailySummary {
  byModel: Array<TokenUsageModelSummary>
  days: Array<TokenUsageDailyBucket>
  period: TokenUsagePeriod
  range: {
    end_ms: number
    end_utc: string
    start_ms: number
    start_utc: string
  }
  totals: TokenUsageTotals
}

export interface TokenUsagePage<T> {
  items: Array<T>
  page: number
  page_size: number
  period: TokenUsagePeriod
  range: {
    end_ms: number
    end_utc: string
    start_ms: number
    start_utc: string
  }
  total: number
  total_pages: number
}

export type TokenUsageEventsPage = TokenUsagePage<TokenUsageEventRecord>
export type TokenUsageSessionsPage = TokenUsagePage<TokenUsageSessionSummary>

export interface TokenUsageUpstreamCredential {
  provider: string
  credential: string
}

export interface TokenUsageFilter {
  apiKeyId?: string | null
  upstreamCredential?: TokenUsageUpstreamCredential
}

export interface TokenUsageQuery extends TokenUsageFilter {
  includeUpstreamCredentials?: boolean
}

export interface TokenUsagePageInput extends TokenUsageQuery {
  page: number
  pageSize: number
  period: TokenUsagePeriod
}

export interface VideoUsageJob {
  provider_name: string
  request_id: string
  api_key_id: string
  api_key_name: string | null
  upstream_credential?: string | null
  oauth_account_id?: string | null
  model: string
  trace_id: string
  root_session_id?: string | null
  session_id: string
  settled: number
  next_poll_at_ms: number | null
}

export type TraceAttempt = {
  target?: string
  provider?: string
  model?: string
  account?: string
  protocol?: TokenUsageEndpoint
  transport?: "http" | "websocket"
  startMs: number
  durationMs?: number
  status?: number
  failure?: string
  retry?: "model" | "credential"
  cooldownMs?: number
}

export type TraceDetail = {
  version: 1
  client: string
  protocol: TokenUsageEndpoint
  stream: boolean
  mapping?: { source: string; targets: string[] }
  attempts: TraceAttempt[]
  safeguardMs?: number
  safeguardStartMs?: number
  safeguardRequestId?: string
  failure?: string
}

export interface TraceSummary {
  request_id: string
  trace_id: string
  created_at_ms: number
  requested_model: string | null
  actual_model: string | null
  usage_models?: string[]
  provider_name: string | null
  outcome: NonNullable<RequestOutcome>
  status: number | null
  duration_ms: number
  first_token_ms: number | null
  attempt_count: number
}

export interface PersistedTrace extends TraceSummary {
  api_key_id: string | null
  detail: TraceDetail
}

export type TraceUsage = Pick<
  TokenUsageEventRecord,
  | "model"
  | "input_tokens"
  | "output_tokens"
  | "cache_read_input_tokens"
  | "cache_creation_input_tokens"
  | "cost"
  | "total_tokens"
  | "output_tokens_per_second"
>

export interface RequestTrace extends TraceSummary {
  detail: TraceDetail
  usage: TraceUsage[]
}

export interface TraceFilter {
  apiKeyId?: string | null
  includeUsageModels?: boolean
  traceId?: string
  outcome?: TraceSummary["outcome"]
  startMs: number
  page: number
  pageSize: number
}

export interface TracePage {
  items: TraceSummary[]
  total: number
}

// Persistent usage accounting and traces. Attachment caches and OAuth affinity are separate.
export interface UsageStore {
  writeRequestTrace: (trace: PersistedTrace) => Promise<void>
  getRequestTrace: (
    id: string,
    apiKeyId?: string | null,
  ) => Promise<RequestTrace | null>
  listRequestTraces: (filter: TraceFilter) => Promise<TracePage>
  pruneRequestTraces: (cutoffMs: number) => Promise<void>
  writeTokenUsageEvent: (event: PersistedTokenUsageEvent) => Promise<boolean>
  writeTokenUsageTiming: (timing: RequestTimingSnapshot) => Promise<void>
  getTokenUsageSummary: (
    period: TokenUsagePeriod,
    nowMs: number,
    query?: TokenUsageQuery,
  ) => Promise<TokenUsageSummary>
  getTokenUsageDailySummary: (
    period: TokenUsagePeriod,
    nowMs: number,
    query?: TokenUsageQuery,
  ) => Promise<TokenUsageDailySummary>
  getTokenUsageEventsPage: (
    input: TokenUsagePageInput,
    nowMs: number,
  ) => Promise<TokenUsageEventsPage>
  getTokenUsageSessionsPage: (
    input: TokenUsagePageInput,
    nowMs: number,
  ) => Promise<TokenUsageSessionsPage>
  pruneTokenUsageEvents: (cutoffMs: number) => Promise<number>
  flushApiKeyQuotas: () => Promise<void>
  readQuotaBuckets: (
    dayStartMs: number,
    monthStartMs: number,
    apiKeyId?: string | Array<string>,
  ) => Promise<Array<ApiKeyQuotaBucket>>
  getVideoUsageJob: (
    provider: string,
    requestId: string,
  ) => Promise<VideoUsageJob | undefined>
  saveVideoUsageJob: (
    job: Omit<VideoUsageJob, "settled" | "next_poll_at_ms">,
  ) => Promise<void>
  getDueVideoUsageJobs: (
    provider: string,
    now: number,
    limit: number,
  ) => Promise<Array<VideoUsageJob>>
  deferVideoUsageJob: (
    job: VideoUsageJob,
    nextPollAt: number,
  ) => Promise<boolean>
  stopPollingVideoUsageJob: (job: VideoUsageJob) => Promise<void>
}

export interface UpstreamQuotaTarget {
  model?: string
  serviceTier?: string
}

export interface UpstreamQuotaCooldown {
  credentialId: string
  retryAt: number
}

export interface CopilotChatAttachment {
  hash: string
  url: string
}

export interface UsageDatabaseOperations extends UsageStore {
  checkUsageDatabase: (mode?: "readiness") => Promise<void>
  readCopilotChatAttachments: (
    accountKey: string,
    hashes: Array<string>,
  ) => Promise<Array<CopilotChatAttachment>>
  saveCopilotChatAttachments: (
    accountKey: string,
    attachments: Array<CopilotChatAttachment>,
  ) => Promise<void>
  deleteCopilotChatAttachments: (
    accountKey: string,
    attachments: Array<CopilotChatAttachment>,
  ) => Promise<void>
  resolveOAuthSessionAccount: (
    provider: string,
    apiKeyId: string,
    sessionId: string | undefined,
    preferredAccountIds: Array<string>,
    target: UpstreamQuotaTarget,
    now: number,
    persist?: boolean,
  ) => Promise<{ accountId?: string; retryAt?: number }>
  readUpstreamQuotaCooldowns: (
    provider: string,
    target: UpstreamQuotaTarget,
    now: number,
  ) => Promise<Array<UpstreamQuotaCooldown>>
  writeUpstreamQuotaCooldown: (
    provider: string,
    credentialId: string,
    target: UpstreamQuotaTarget,
    retryAt: number,
    now: number,
  ) => Promise<void>
  closeUsageDatabase: () => Promise<void>
}

export type UsageQueryParameter = string | number | null
export type UsageQueryRow = Record<
  string,
  string | number | null | bigint | Uint8Array
>

export interface ScopedUsageQueryReader {
  traceTable?: string
  table: (alias?: string) => string
  all: (
    statement: string,
    ...parameters: Array<UsageQueryParameter>
  ) => Array<UsageQueryRow> | Promise<Array<UsageQueryRow>>
}

export interface UsageQueryReader {
  dayTuple: string
  scope: (filter: TokenUsageFilter) => ScopedUsageQueryReader
}

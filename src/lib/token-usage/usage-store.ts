import type { ApiKeyQuotaBucket } from "@copilot-api/core/types/api-key"
import type {
  PersistedTokenUsageEvent,
  RequestTimingSnapshot,
  TokenUsageDailySummary,
  TokenUsageEventsPage,
  TokenUsagePageInput,
  TokenUsagePeriod,
  TokenUsageQuery,
  TokenUsageSessionsPage,
  TokenUsageSummary,
  VideoUsageJob,
} from "@copilot-api/core/types/token-usage"

// Persistent usage accounting. Attachment caches and OAuth affinity are separate.
export interface UsageStore {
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
    apiKeyId?: string,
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

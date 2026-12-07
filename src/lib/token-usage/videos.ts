import type { ResolvedProviderConfig } from "@copilot-api/runtime/config"
import { getRequestOAuthSessionAccount } from "~/lib/auth/oauth-session-account"
import { requestContext } from "~/lib/http/request-context"
import { getProviderUpstreamCredential } from "@copilot-api/runtime/providers/upstream-credential"

import { recordTokenUsageEvent, resolveTokenUsageSessionId } from "./index"
import { xaiUsdTicksToCost } from "./pricing"
import type { VideoUsageJob } from "@copilot-api/core/types/token-usage"
import {
  saveVideoUsageJob,
  stopPollingVideoUsageJob,
} from "~/lib/video-settlement"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Reads the finite result JSON once for usage accounting and debug output. */
export async function recordVideoResultUsage(
  response: Response,
  options: {
    providerConfig: ResolvedProviderConfig
    requestId: string
    defaultModel: string
    operation?: "generations" | "result"
    job?: VideoUsageJob
    onBody?: (body: string) => void
  },
): Promise<void> {
  let body: string
  try {
    body = await response.clone().text()
  } catch {
    // Preserve upstream body errors instead of replacing the proxy response.
    return
  }
  if (options.operation !== "generations") options.onBody?.(body)
  const job = options.job
  if (!response.ok) {
    if (
      job
      && !job.settled
      && (response.status === 404 || response.status === 410)
    ) {
      await stopPollingVideoUsageJob(job)
    }
    return
  }

  let result: unknown
  try {
    result = JSON.parse(body) as unknown
  } catch {
    return
  }
  if (!isRecord(result)) return
  if (options.operation === "generations") {
    const context = requestContext.getStore()
    if (
      typeof result.request_id === "string"
      && result.request_id.trim()
      && context
    ) {
      const accountId = options.providerConfig.oauthAccountId
      const sessionAccount =
        accountId ? await getRequestOAuthSessionAccount("xai") : undefined
      await saveVideoUsageJob({
        provider_name: options.providerConfig.name,
        request_id: result.request_id,
        api_key_id: context.apiKey?.id ?? "",
        api_key_name: context.apiKey?.name ?? null,
        upstream_credential:
          context.upstreamCredentials?.get(options.providerConfig.name)
          ?? getProviderUpstreamCredential(options.providerConfig),
        oauth_account_id:
          sessionAccount === accountId ? sessionAccount : undefined,
        model: options.defaultModel,
        trace_id: context.traceId,
        root_session_id: context.rootSessionId?.trim() || null,
        session_id: resolveTokenUsageSessionId(undefined),
      })
    }
    return
  }
  if (job?.settled) return
  if (job && (result.status === "failed" || result.status === "expired")) {
    await stopPollingVideoUsageJob(job)
    return
  }
  if (result.status !== "done") return
  const cost =
    isRecord(result.usage) ?
      xaiUsdTicksToCost(result.usage.cost_in_usd_ticks)
    : undefined
  if (cost === undefined) {
    if (job) await stopPollingVideoUsageJob(job)
    return
  }

  recordTokenUsageEvent({
    apiKey:
      job?.api_key_id ?
        { id: job.api_key_id, name: job.api_key_name ?? undefined }
      : undefined,
    source: "provider",
    upstreamCredential: job?.upstream_credential ?? null,
    providerName: options.providerConfig.name,
    endpoint: "videos_generations",
    model:
      typeof result.model === "string" && result.model.trim() ?
        result.model
      : options.defaultModel,
    cost,
    upstreamRequestId: options.requestId,
    traceId: job?.trace_id,
    rootSessionId: job ? (job.root_session_id ?? null) : undefined,
    sessionId: job?.session_id,
  })
}

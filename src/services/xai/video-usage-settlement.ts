import consola from "consola"

import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { selectProviderConfigByUpstreamCredential } from "@copilot-api/runtime/providers/upstream-credential"
import {
  deferVideoUsageJob,
  getDueVideoUsageJobs,
} from "~/lib/video-settlement"
import { recordVideoResultUsage } from "~/lib/token-usage/videos"

import { forwardXaiVideos } from "./videos"

const VIDEO_USAGE_BATCH_SIZE = 4
const VIDEO_USAGE_RETRY_DELAY_MS = 30_000
const VIDEO_USAGE_REQUEST_TIMEOUT_MS = 10_000

export const videoUsageSettlementDependencies = { resolveProviderConfig }

export async function settlePendingVideoUsage(
  signal: AbortSignal,
  now = Date.now(),
): Promise<void> {
  const jobs = await getDueVideoUsageJobs("xai", now, VIDEO_USAGE_BATCH_SIZE)
  if (!jobs.length || signal.aborted) return
  const configs = new Map<string, ReturnType<typeof resolveProviderConfig>>()

  await Promise.all(
    jobs.map(async (job) => {
      try {
        // Reschedule before loading credentials so unavailable accounts do not hold the batch.
        if (
          !(await deferVideoUsageJob(job, now + VIDEO_USAGE_RETRY_DELAY_MS))
          || signal.aborted
        )
          return
        const accountId = job.oauth_account_id ?? ""
        let config = configs.get(accountId)
        if (!config) {
          config =
            accountId ?
              videoUsageSettlementDependencies.resolveProviderConfig(
                "xai",
                undefined,
                {
                  oauthAccountId: accountId,
                },
              )
            : videoUsageSettlementDependencies.resolveProviderConfig("xai")
          configs.set(accountId, config)
        }
        const resolvedConfig = await config
        if (!resolvedConfig || signal.aborted) return
        const providerConfig = selectProviderConfigByUpstreamCredential(
          resolvedConfig,
          job.upstream_credential,
        )
        const pollSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(VIDEO_USAGE_REQUEST_TIMEOUT_MS),
        ])
        const request = new Request("http://localhost/", {
          signal: pollSignal,
        })
        const response = await forwardXaiVideos(providerConfig, request, {
          operation: "result",
          requestId: job.request_id,
          signal: pollSignal,
        })
        try {
          await recordVideoResultUsage(response, {
            providerConfig,
            requestId: job.request_id,
            defaultModel: job.model,
            job,
          })
        } finally {
          await response.body?.cancel().catch(() => {})
        }
      } catch (error) {
        if (!signal.aborted) consola.warn("Failed to check video usage", error)
      }
    }),
  )
}

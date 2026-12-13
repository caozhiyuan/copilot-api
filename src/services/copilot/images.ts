import {
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from "undici"

import { DEFAULT_IMAGE_MODELS } from "@copilot-api/core/image-models"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import { assertGitHubCopilotEnabled } from "@copilot-api/runtime/providers/github-copilot-provider"
import { state, type State } from "@copilot-api/runtime/state"
import { createTimeoutDispatcher } from "~/lib/http/timeout-dispatcher"
import {
  createCopilotAgentHostHeaders,
  resolveCopilotAgentHostUrl,
} from "~/services/copilot/agent-host"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"

export const DEFAULT_COPILOT_IMAGE_MODEL =
  DEFAULT_IMAGE_MODELS["github-copilot"]

const COPILOT_IMAGES_TIMEOUT_MS = 15 * 60 * 1000
const copilotImagesDispatcher = createTimeoutDispatcher(
  COPILOT_IMAGES_TIMEOUT_MS,
)

export function resolveCopilotImagesUrl(
  requestUrl: string,
  operation: "generations" | "edits",
  runtime: State = state,
): string {
  return resolveCopilotAgentHostUrl(
    `/v1/images/${operation}`,
    runtime,
    new URL(requestUrl).search,
  )
}

export async function forwardCopilotImages(
  request: Request,
  operation: "generations" | "edits",
): Promise<Response> {
  assertGitHubCopilotEnabled()
  const runtime = await resolveCopilotRequestRuntime()
  const headers = await createCopilotAgentHostHeaders(runtime, {
    accept: request.headers.get("accept") ?? "application/json",
  })

  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers,
    body: request.body,
    duplex: "half",
    signal: AbortSignal.any([
      request.signal,
      AbortSignal.timeout(COPILOT_IMAGES_TIMEOUT_MS),
    ]),
  }
  const upstreamUrl = resolveCopilotImagesUrl(request.url, operation, runtime)
  const response =
    typeof Bun !== "undefined" ?
      await fetch(upstreamUrl, init)
    : ((await undiciFetch(upstreamUrl, {
        ...init,
        dispatcher: copilotImagesDispatcher,
      } as unknown as UndiciRequestInit)) as unknown as Response)
  logCopilotRateLimits(response.headers)
  await observeCopilotHttpQuota(response)
  return response
}

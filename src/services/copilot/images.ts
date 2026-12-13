import { randomUUID } from "node:crypto"
import {
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from "undici"

import {
  copilotBaseUrl,
  getCopilotBaseUrlOverride,
} from "@copilot-api/runtime/providers/api-config"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import { rememberCopilotCredential } from "@copilot-api/runtime/providers/upstream-credential"
import { HTTPError } from "~/lib/http/error"
import { assertGitHubCopilotEnabled } from "@copilot-api/runtime/providers/github-copilot-provider"
import { DEFAULT_IMAGE_MODELS } from "@copilot-api/core/image-models"
import { state, type State } from "@copilot-api/runtime/state"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { createTimeoutDispatcher } from "~/lib/http/timeout-dispatcher"
import { getVSCodeVersion } from "~/services/get-vscode-version"

export const DEFAULT_COPILOT_IMAGE_MODEL =
  DEFAULT_IMAGE_MODELS["github-copilot"]

const COPILOT_HARNESS_VERSION = "1.0.122-unstable.r48192117278.g64d038d"
const COPILOT_CLIENT_VERSION = `copilot/${COPILOT_HARNESS_VERSION}`
const COPILOT_IMAGES_TIMEOUT_MS = 15 * 60 * 1000
const copilotImagesDispatcher = createTimeoutDispatcher(
  COPILOT_IMAGES_TIMEOUT_MS,
)

export function resolveCopilotImagesUrl(
  requestUrl: string,
  operation: "generations" | "edits",
  runtime: State = state,
): string {
  const upstreamUrl = new URL(
    `${copilotBaseUrl(runtime).replace(/\/+$/u, "")}/v1/images/${operation}`,
  )
  if (
    upstreamUrl.hostname === "api.githubcopilot.com"
    && !getCopilotBaseUrlOverride()
  ) {
    upstreamUrl.hostname = `api.${runtime.accountType}.githubcopilot.com`
  }
  upstreamUrl.search = new URL(requestUrl).search
  return upstreamUrl.toString()
}

export async function forwardCopilotImages(
  request: Request,
  operation: "generations" | "edits",
): Promise<Response> {
  assertGitHubCopilotEnabled()
  const runtime = await resolveCopilotRequestRuntime()
  if (!runtime.githubToken) {
    throw new HTTPError(
      "GitHub token not found",
      Response.json(
        {
          error: {
            message: "GitHub token not found",
            type: "authentication_error",
          },
        },
        { status: 401 },
      ),
    )
  }

  rememberCopilotCredential(runtime.userName)
  const vsCodeVersion = runtime.vsCodeVersion ?? (await getVSCodeVersion())
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: {
      authorization: `Bearer ${runtime.githubToken}`,
      "content-type": "application/json",
      accept: request.headers.get("accept") ?? "application/json",
      "copilot-integration-id": "vscode-chat",
      "copilot-harness-id": "copilot-sdk",
      "copilot-harness-version": COPILOT_HARNESS_VERSION,
      "editor-version": `vscode/${vsCodeVersion}`,
      "user-agent": `${COPILOT_CLIENT_VERSION} (${process.platform} unknown) term/unknown client/vscode-agent-host`,
      "openai-intent": "conversation-agent",
      "x-initiator": "agent",
      "x-github-api-version": "2026-08-01",
      "x-client-machine-id": runtime.vsCodeDeviceId,
      "x-interaction-id": randomUUID(),
    },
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

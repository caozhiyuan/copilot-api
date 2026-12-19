import { getUpstreamTransportConfig } from "@copilot-api/runtime/config"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import {
  assertGitHubCopilotEnabled,
  GITHUB_COPILOT_PROVIDER,
} from "@copilot-api/runtime/providers/github-copilot-provider"
import { resolveCopilotDecisionRoute } from "~/lib/catalog/decision-models"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import { HTTPError } from "~/lib/http/error"
import { prepareUpstreamAttempt } from "~/lib/http/request-context"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import type { DecisionsRequest, DecisionsResponse } from "~/lib/types/decisions"
import { createUpstreamProtocolError } from "~/lib/http/protocol-errors"
import {
  hasDecisionInputImages,
  translateDecisionsToSystemOneRequest,
  translateSystemOneToDecisionsResponse,
} from "~/protocols/decisions/systemone"
import {
  createCopilotAgentHostHeaders,
  resolveCopilotAgentHostUrl,
} from "~/services/copilot/agent-host"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function normalizeCopilotDecisionModelId(model: string): string {
  const trimmed = model.trim()
  const alias = parseProviderModelAlias(trimmed)
  if (alias?.provider === GITHUB_COPILOT_PROVIDER) {
    return alias.model
  }
  return trimmed
}

export async function createDecisions(
  payload: DecisionsRequest,
  signal?: AbortSignal,
): Promise<DecisionsResponse> {
  assertGitHubCopilotEnabled()

  const modelId = normalizeCopilotDecisionModelId(payload.model)
  setRequestUpstreamQuotaTarget(modelId)

  const runtime = await resolveCopilotRequestRuntime()
  const target = resolveCopilotDecisionRoute(modelId, runtime.models?.data)
  prepareUpstreamAttempt(target.modelId, undefined, "decisions")

  const isSystemOne = target.protocol === "systemone"
  const upstreamBody =
    isSystemOne ?
      translateDecisionsToSystemOneRequest(payload, target.modelId)
    : { ...payload, model: target.modelId }
  const vision = !isSystemOne && hasDecisionInputImages(payload.input)

  const headers = await createCopilotAgentHostHeaders(runtime, { vision })
  const upstreamUrl = resolveCopilotAgentHostUrl(target.upstreamPath, runtime)

  const transportConfig = getUpstreamTransportConfig()
  const response = await fetchUpstreamWithLifecycle(
    upstreamUrl,
    {
      method: "POST",
      headers,
      body: JSON.stringify(upstreamBody),
      signal,
    },
    {
      clientSignal: signal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  logCopilotRateLimits(response.headers)

  if (!response.ok) {
    await observeCopilotHttpQuota(response, target.modelId)
    throw new HTTPError("Failed to create decisions", response)
  }

  let upstreamJson: unknown
  try {
    upstreamJson = await response.json()
  } catch {
    throw createUpstreamProtocolError(
      "Invalid upstream response: expected JSON body.",
    )
  }

  if (isSystemOne) {
    return translateSystemOneToDecisionsResponse(
      upstreamJson,
      payload,
      target.modelId,
    )
  }

  if (!isRecord(upstreamJson) || !Array.isArray(upstreamJson.answers)) {
    throw createUpstreamProtocolError(
      "Invalid Decisions response: expected a JSON object with an 'answers' array.",
    )
  }

  return upstreamJson as unknown as DecisionsResponse
}

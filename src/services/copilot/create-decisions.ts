import { getUpstreamTransportConfig } from "@copilot-api/runtime/config"
import {
  copilotBaseUrl,
  copilotHeaders,
} from "@copilot-api/runtime/providers/api-config"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import {
  assertGitHubCopilotEnabled,
  GITHUB_COPILOT_PROVIDER,
} from "@copilot-api/runtime/providers/github-copilot-provider"
import { resolveCopilotDecisionRoute } from "~/lib/catalog/decision-models"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import { HTTPError } from "~/lib/http/error"
import { setPluginRequestActualModel } from "~/lib/http/request-context"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import type { DecisionsRequest, DecisionsResponse } from "~/lib/types/decisions"
import {
  createUpstreamProtocolError,
  hasDecisionInputImages,
  translateDecisionsToSystemOneRequest,
  translateSystemOneToDecisionsResponse,
} from "~/routes/decisions/systemone-translation"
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
  if (!runtime.copilotToken) throw new Error("Copilot token not found")

  const target = resolveCopilotDecisionRoute(modelId, runtime.models?.data)
  setPluginRequestActualModel(target.modelId, undefined, "decisions")

  const isSystemOne = target.protocol === "systemone"
  const upstreamBody =
    isSystemOne ?
      translateDecisionsToSystemOneRequest(payload, target.modelId)
    : { ...payload, model: target.modelId }
  const vision = !isSystemOne && hasDecisionInputImages(payload.input)

  const headers = copilotHeaders(runtime, undefined, vision)
  headers["X-Initiator"] = "user"

  const transportConfig = getUpstreamTransportConfig()
  const response = await fetchUpstreamWithLifecycle(
    `${copilotBaseUrl(runtime)}${target.upstreamPath}`,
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

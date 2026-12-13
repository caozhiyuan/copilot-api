import type { Model } from "@copilot-api/core/types/models"

import { HTTPError } from "~/lib/http/error"

export type CopilotDecisionProtocol = "decisions" | "systemone"

export interface CopilotDecisionRoute {
  modelId: string
  protocol: CopilotDecisionProtocol
  upstreamPath: string
}

const DECISIONS_ENDPOINTS = ["/v1/decisions", "/decisions"] as const
const SYSTEMONE_ENDPOINTS = ["/v1/systemone", "/systemone"] as const
const ALL_DECISION_ENDPOINTS = new Set<string>([
  ...DECISIONS_ENDPOINTS,
  ...SYSTEMONE_ENDPOINTS,
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function getStringField(
  record: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const value = record?.[field]
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function getEndpointList(value: unknown): Array<string> {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string")
}

function isDecisionType(value: string | undefined): boolean {
  return value === "decisions" || value === "decision"
}

export function isDecisionModel(model: unknown): boolean {
  if (!isRecord(model)) return false
  if (isDecisionType(getStringField(model, "type"))) return true
  const capabilities =
    isRecord(model.capabilities) ? model.capabilities : undefined
  if (isDecisionType(getStringField(capabilities, "type"))) return true

  const endpoints = getEndpointList(model.supported_endpoints)
  return (
    endpoints.length > 0
    && endpoints.every((endpoint) => ALL_DECISION_ENDPOINTS.has(endpoint))
  )
}

function createUnsupportedDecisionModelError(modelId: string): HTTPError {
  const message = `Model '${modelId}' does not support the Decisions API.`
  return new HTTPError(
    message,
    Response.json(
      {
        error: {
          message,
          type: "invalid_request_error",
          code: "unsupported_model",
          param: "model",
        },
      },
      { status: 400 },
    ),
    { local: true },
  )
}

function inferDecisionRouteByModelId(
  modelId: string,
): CopilotDecisionRoute | null {
  if (modelId.includes("/")) {
    return null
  }
  if (modelId.startsWith("microsoft-decision")) {
    return {
      modelId,
      protocol: "systemone",
      upstreamPath: "/v1/systemone",
    }
  }
  if (modelId.endsWith("-decisions")) {
    return {
      modelId,
      protocol: "decisions",
      upstreamPath: "/v1/decisions",
    }
  }
  return null
}

export function resolveCopilotDecisionRoute(
  modelId: string,
  catalogModels?: ReadonlyArray<Model>,
): CopilotDecisionRoute {
  const models = catalogModels ?? []
  const matched = models.find((model) => model.id === modelId)

  if (matched) {
    const endpoints = matched.supported_endpoints ?? []
    for (const endpoint of DECISIONS_ENDPOINTS) {
      if (endpoints.includes(endpoint)) {
        return {
          modelId: matched.id,
          protocol: "decisions",
          upstreamPath: endpoint,
        }
      }
    }
    for (const endpoint of SYSTEMONE_ENDPOINTS) {
      if (endpoints.includes(endpoint)) {
        return {
          modelId: matched.id,
          protocol: "systemone",
          upstreamPath: endpoint,
        }
      }
    }

    if (isDecisionModel(matched)) {
      return (
        inferDecisionRouteByModelId(matched.id) ?? {
          modelId: matched.id,
          protocol: "decisions",
          upstreamPath: "/v1/decisions",
        }
      )
    }

    throw createUnsupportedDecisionModelError(modelId)
  }

  const inferred = inferDecisionRouteByModelId(modelId)
  if (inferred) return inferred

  if (models.length > 0) {
    throw createUnsupportedDecisionModelError(modelId)
  }

  return {
    modelId,
    protocol: "decisions",
    upstreamPath: "/v1/decisions",
  }
}

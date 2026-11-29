import { Hono } from "hono"

import { forwardError } from "~/lib/http/error"
import { handleClaudeModels } from "~/routes/models/claude-models"
import { handleCodexModels } from "~/routes/models/codex-models"

export interface AdminClientModelOption {
  id: string
  name: string
  reasoningEfforts?: Array<string>
}

const VALID_CODEX_REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
])

const CLIENT_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

export function createSanitizedClientModelsRequest(
  client: "claude" | "codex",
  rawClientVersion: string | undefined,
): Request {
  const url = new URL("http://localhost/v1/models")
  const trimmedVersion = rawClientVersion?.trim()
  if (
    client === "codex"
    && trimmedVersion
    && CLIENT_VERSION_PATTERN.test(trimmedVersion)
  ) {
    url.searchParams.set("client_version", trimmedVersion)
  }

  return new Request(url.toString(), {
    method: "GET",
    headers: {
      accept: "application/json",
      "user-agent":
        client === "claude" ?
          "claude-code/copilot-api-web"
        : "codex-cli/0.166.0 (copilot-api-web)",
    },
  })
}

const internalClientModelsApp = new Hono()
internalClientModelsApp.onError((error, c) => forwardError(c, error))
internalClientModelsApp.get("/v1/models", async (c) => {
  const userAgent = c.req.header("user-agent") ?? ""
  return userAgent.startsWith("claude-code/") ?
      await handleClaudeModels(c)
    : await handleCodexModels(c)
})

export function extractAdminClientModels(
  client: "claude" | "codex",
  payload: unknown,
): Array<AdminClientModelOption> | null {
  if (!isRecord(payload)) return null
  const list = client === "codex" ? payload.models : payload.data
  if (!Array.isArray(list)) return null

  const seen = new Map<string, AdminClientModelOption>()
  for (const item of list) {
    if (!isRecord(item)) continue
    const id = readString(client === "codex" ? item.slug : item.id)
    if (!id) continue

    const name = readString(item.display_name) || id
    const reasoningEfforts =
      client === "codex" && Array.isArray(item.supported_reasoning_levels) ?
        [
          ...new Set(
            item.supported_reasoning_levels.flatMap((level) => {
              if (!isRecord(level)) return []
              const effort = readString(level.effort)
              return VALID_CODEX_REASONING_EFFORTS.has(effort) ? [effort] : []
            }),
          ),
        ]
      : []

    seen.set(id, {
      id,
      name,
      ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
    })
  }

  return [...seen.values()]
}

export const clientsAdminRoutes = new Hono()

clientsAdminRoutes.get("/models", async (c) => {
  const client = c.req.query("client")
  if (client !== "claude" && client !== "codex") {
    return c.json(
      {
        error: {
          message: "Query parameter 'client' must be 'claude' or 'codex'",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  try {
    // Dispatch through an isolated synthetic request so browser headers
    // (Cookie, Origin, Referer, Sec-Fetch-*, browser UA) and admin query
    // parameters (client=...) are never forwarded upstream.
    const response = await internalClientModelsApp.fetch(
      createSanitizedClientModelsRequest(client, c.req.query("client_version")),
    )
    if (!response.ok) {
      return response
    }

    const payload: unknown = await response.json()
    const models = extractAdminClientModels(client, payload)
    if (!models) {
      return c.json(
        {
          error: {
            message: "Invalid client model catalog response",
            type: "api_error",
          },
        },
        502,
      )
    }

    return c.json(models)
  } catch (error) {
    return await forwardError(c, error)
  }
})

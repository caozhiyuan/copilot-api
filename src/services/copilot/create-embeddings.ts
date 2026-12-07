import { setPluginRequestActualModel } from "~/lib/http/request-context"
import {
  copilotHeaders,
  copilotBaseUrl,
} from "@copilot-api/runtime/providers/api-config"
import { HTTPError } from "~/lib/http/error"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"

export const createEmbeddings = async (payload: EmbeddingRequest) => {
  setRequestUpstreamQuotaTarget(payload.model)
  const runtime = await resolveCopilotRequestRuntime()
  if (!runtime.copilotToken) throw new Error("Copilot token not found")

  setPluginRequestActualModel(payload.model, undefined, "embeddings")
  const response = await fetch(`${copilotBaseUrl(runtime)}/embeddings`, {
    method: "POST",
    headers: copilotHeaders(runtime),
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    await observeCopilotHttpQuota(response, payload.model)
    throw new HTTPError("Failed to create embeddings", response)
  }

  return (await response.json()) as EmbeddingResponse
}

export interface EmbeddingRequest {
  input: Array<string>
  model: string
}

export interface Embedding {
  object: string
  embedding: Array<number>
  index: number
}

export interface EmbeddingResponse {
  object: string
  data: Array<Embedding>
  model: string
  usage: {
    prompt_tokens: number
    total_tokens: number
  }
}

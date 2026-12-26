import type { Model, ModelsResponse } from "@copilot-api/core/types/models"
import { getUpstreamTransportConfig } from "@copilot-api/runtime/config"
import { CODEX_API_BASE_URL } from "~/services/codex/constants"
import {
  buildCodexRequestHeaders,
  type CodexAuthContext,
} from "~/services/codex/create-responses"

interface CodexModelDefinition {
  contextWindow: number
  id: string
  input: Array<"text" | "image">
  maxTokens: number
  name: string
  reasoningEfforts: Array<string>
}

const CODEX_MODELS: Array<CodexModelDefinition> = [
  {
    contextWindow: 872_000,
    id: "gpt-5.6-sol",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-5.6 Sol",
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-5.6-terra",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-5.6 Terra",
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-5.6-luna",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-5.6 Luna",
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-6-astra",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-6 Astra",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-6-luna",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-6 Luna",
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-6-sol",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-6 Sol",
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-6.1-sol",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-6.1 Sol",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-6.1-terra",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-6.1 Terra",
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-6.2-sol",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-6.2 Sol",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-6.2-astra",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-6.2 Astra",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    contextWindow: 872_000,
    id: "gpt-6.3-astra",
    input: ["text", "image"],
    maxTokens: 128_000,
    name: "GPT-6.3 Astra",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  ...["codex-auto-review", "gpt-reserve"].map((id) => ({
    contextWindow: 872_000,
    id,
    input: ["text", "image"] as Array<"text" | "image">,
    maxTokens: 128_000,
    name: id,
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  })),
]

const promptLimits = new Map(
  CODEX_MODELS.map(({ id, contextWindow }) => [id, contextWindow]),
)

export function getCodexMaxPromptTokens(modelId: string): number | undefined {
  return promptLimits.get(modelId)
}

const CODEX_MODELS_URL = `${CODEX_API_BASE_URL}/codex/models`

export function resolveCodexModelsUrl(requestUrl: string): string {
  const upstreamUrl = new URL(CODEX_MODELS_URL)
  upstreamUrl.search = new URL(requestUrl, "http://localhost").search
  return upstreamUrl.toString()
}

export async function forwardCodexModels(
  requestUrl: string,
  requestHeaders: Headers,
  auth?: CodexAuthContext,
): Promise<Response> {
  const headers = buildCodexRequestHeaders(requestHeaders, auth)
  if (!headers.has("accept")) {
    headers.set("accept", "application/json")
  }

  return await fetch(resolveCodexModelsUrl(requestUrl), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(
      getUpstreamTransportConfig().codexCatalogTimeoutMs,
    ),
  })
}

function normalizeCodexModel(model: CodexModelDefinition): Model {
  const supportsVision = model.input.includes("image")

  return {
    capabilities: {
      family: "gpt",
      limits: {
        max_context_window_tokens: model.contextWindow,
        max_output_tokens: model.maxTokens,
        max_prompt_tokens: model.contextWindow,
      },
      object: "model_capabilities",
      supports: {
        adaptive_thinking: true,
        parallel_tool_calls: true,
        reasoning_effort: model.reasoningEfforts,
        streaming: true,
        tool_calls: true,
        vision: supportsVision,
      },
      tokenizer: "o200k_base",
      type: "chat",
    },
    id: model.id,
    model_picker_enabled: true,
    name: model.name,
    object: "model",
    preview: false,
    supported_endpoints: ["/v1/messages", "/v1/responses"],
    vendor: "openai",
    version: "chatgpt-codex",
  }
}

export function getModels(): ModelsResponse {
  return {
    object: "list",
    data: CODEX_MODELS.map((model) => normalizeCodexModel(model)),
  }
}

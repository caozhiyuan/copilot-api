import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { Model, ModelsResponse } from "@copilot-api/core/types/models"
import { invalidateConfigCache } from "@copilot-api/runtime/config/config-store"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { isRateLimitedRequest } from "~/lib/auth/api-key-rate-limit"
import {
  isDecisionModel,
  resolveCopilotDecisionRoute,
} from "~/lib/catalog/decision-models"
import { HTTPError } from "~/lib/http/error"
import { closeUsageStore, getTokenUsageEventsPage } from "~/lib/token-usage"
import { getTokenUsagePricingCurrency } from "~/lib/token-usage/pricing"
import type { DecisionsRequest, DecisionsResponse } from "~/lib/types/decisions"
import {
  hasDecisionInputImages,
  translateDecisionsToSystemOneRequest,
  translateSystemOneToDecisionsResponse,
  validateDecisionsRequest,
} from "~/routes/decisions/systemone-translation"
import { createServer } from "~/server"
import { filterCopilotModels } from "~/services/copilot/models-cache"

const originalFetch = globalThis.fetch
const originalConfigPath = PATHS.CONFIG_PATH
const originalSqliteDbPath = process.env.COPILOT_API_SQLITE_DB_PATH
let tempConfigDir: string | undefined

function writeTestConfig(config: Record<string, unknown>): void {
  if (!tempConfigDir) {
    tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-test-"))
  }
  PATHS.CONFIG_PATH = path.join(tempConfigDir, "config.json")
  fs.writeFileSync(PATHS.CONFIG_PATH, JSON.stringify(config))
  invalidateConfigCache()
}
const originalStateSnapshot = {
  accountType: state.accountType,
  copilotApiUrl: state.copilotApiUrl,
  copilotToken: state.copilotToken,
  githubToken: state.githubToken,
  models: state.models,
  userName: state.userName,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeVersion: state.vsCodeVersion,
}

function makeModel(overrides: Partial<Model> & { id: string }): Model {
  return {
    capabilities: {
      family: overrides.id,
      limits: {
        max_context_window_tokens: 128_000,
        max_prompt_tokens: 100_000,
      },
      object: "model_capabilities",
      supports: {},
      tokenizer: "o200k_base",
      type: "chat",
    },
    model_picker_enabled: true,
    name: overrides.id,
    object: "model",
    preview: false,
    vendor: "OpenAI",
    version: overrides.id,
    ...overrides,
  }
}

const LUNA_DECISIONS_MODEL = makeModel({
  id: "gpt-6-luna-decisions",
  name: "GPT-6 Luna Decisions",
  model_picker_enabled: false,
  vendor: "OpenAI",
  supported_endpoints: ["/v1/decisions"],
  capabilities: {
    family: "gpt-6-luna",
    limits: {
      max_context_window_tokens: 1_000_000,
      max_prompt_tokens: 872_000,
    },
    object: "model_capabilities",
    supports: {},
    tokenizer: "o200k_base",
    type: "decisions",
  },
})

const MICROSOFT_DECISION_MODEL = makeModel({
  id: "microsoft-decision-1-1",
  name: "Microsoft-Decision-1.1",
  model_picker_enabled: false,
  vendor: "Microsoft",
  supported_endpoints: ["/v1/systemone"],
  capabilities: {
    family: "microsoft-decision",
    limits: {
      max_context_window_tokens: 32_768,
      max_prompt_tokens: 32_768,
    },
    object: "model_capabilities",
    supports: {},
    tokenizer: "o200k_base",
    type: "decisions",
  },
})

const CHAT_MODEL = makeModel({
  id: "gpt-6-luna",
  name: "GPT-6 Luna",
  model_picker_enabled: true,
  vendor: "OpenAI",
  supported_endpoints: ["/responses", "ws:/responses"],
})

beforeEach(async () => {
  await closeUsageStore()
  process.env.COPILOT_API_SQLITE_DB_PATH = ":memory:"
  writeTestConfig({})
  state.accountType = "individual"
  state.copilotApiUrl = undefined
  state.githubToken = "gho_test_token"
  state.copilotToken = "copilot_test_token"
  state.userName = "test-user"
  state.vsCodeVersion = "1.120.0"
  state.vsCodeDeviceId = "device-test-id"
  state.models = {
    object: "list",
    data: [CHAT_MODEL, LUNA_DECISIONS_MODEL, MICROSOFT_DECISION_MODEL],
  }
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  Object.assign(state, originalStateSnapshot)
  await closeUsageStore().catch(() => {})
  PATHS.CONFIG_PATH = originalConfigPath
  if (originalSqliteDbPath === undefined) {
    delete process.env.COPILOT_API_SQLITE_DB_PATH
  } else {
    process.env.COPILOT_API_SQLITE_DB_PATH = originalSqliteDbPath
  }
  invalidateConfigCache()
  if (tempConfigDir) {
    fs.rmSync(tempConfigDir, { recursive: true, force: true })
    tempConfigDir = undefined
  }
})

describe("decision model catalog and caching", () => {
  test("isDecisionModel identifies decision models by type, capabilities, and endpoints", () => {
    expect(isDecisionModel(LUNA_DECISIONS_MODEL)).toBe(true)
    expect(isDecisionModel(MICROSOFT_DECISION_MODEL)).toBe(true)
    expect(isDecisionModel({ id: "x", type: "decision" })).toBe(true)
    expect(
      isDecisionModel({
        id: "x",
        capabilities: { type: "chat" },
        supported_endpoints: ["/v1/systemone"],
      }),
    ).toBe(true)
    expect(
      isDecisionModel({
        id: "x",
        capabilities: { type: "chat" },
        supported_endpoints: ["/responses", "/v1/decisions"],
      }),
    ).toBe(false)
    expect(isDecisionModel(CHAT_MODEL)).toBe(false)
    expect(isDecisionModel(null)).toBe(false)
  })

  test("filterCopilotModels keeps enabled decision models while dropping disabled and hidden chat models", () => {
    const raw: ModelsResponse = {
      object: "list",
      data: [
        CHAT_MODEL,
        LUNA_DECISIONS_MODEL,
        MICROSOFT_DECISION_MODEL,
        makeModel({
          id: "disabled-decision",
          model_picker_enabled: false,
          policy: { state: "disabled", terms: "disabled" },
          supported_endpoints: ["/v1/decisions"],
          capabilities: {
            family: "disabled",
            limits: {},
            object: "model_capabilities",
            supports: {},
            tokenizer: "o200k_base",
            type: "decisions",
          },
        }),
        makeModel({
          id: "hidden-chat",
          model_picker_enabled: false,
          supported_endpoints: ["/chat/completions"],
        }),
        makeModel({
          id: "text-embedding-3-small",
          model_picker_enabled: false,
          capabilities: {
            family: "text-embedding-3-small",
            limits: {},
            object: "model_capabilities",
            supports: {},
            tokenizer: "cl100k_base",
            type: "embeddings",
          },
        }),
      ],
    }

    const filtered = filterCopilotModels(raw)
    expect(filtered.data.map((m) => m.id)).toEqual([
      "gpt-6-luna",
      "gpt-6-luna-decisions",
      "microsoft-decision-1-1",
      "text-embedding-3-small",
    ])
  })

  test("resolveCopilotDecisionRoute resolves endpoints from catalog, inference, and errors on non-decision models", () => {
    const catalog = [CHAT_MODEL, LUNA_DECISIONS_MODEL, MICROSOFT_DECISION_MODEL]

    expect(
      resolveCopilotDecisionRoute("gpt-6-luna-decisions", catalog),
    ).toEqual({
      modelId: "gpt-6-luna-decisions",
      protocol: "decisions",
      upstreamPath: "/v1/decisions",
    })
    expect(
      resolveCopilotDecisionRoute("microsoft-decision-1-1", catalog),
    ).toEqual({
      modelId: "microsoft-decision-1-1",
      protocol: "systemone",
      upstreamPath: "/v1/systemone",
    })

    // Bare endpoint paths from catalog
    const bareSystemOne = makeModel({
      id: "custom-s1",
      model_picker_enabled: false,
      supported_endpoints: ["/systemone"],
      capabilities: {
        family: "custom-s1",
        limits: {},
        object: "model_capabilities",
        supports: {},
        tokenizer: "o200k_base",
        type: "decisions",
      },
    })
    expect(resolveCopilotDecisionRoute("custom-s1", [bareSystemOne])).toEqual({
      modelId: "custom-s1",
      protocol: "systemone",
      upstreamPath: "/systemone",
    })

    // Decision model without supported_endpoints falls back by ID/default
    const endpointlessDecision = makeModel({
      id: "custom-decision-model",
      model_picker_enabled: false,
      capabilities: {
        family: "custom",
        limits: {},
        object: "model_capabilities",
        supports: {},
        tokenizer: "o200k_base",
        type: "decisions",
      },
    })
    expect(
      resolveCopilotDecisionRoute("custom-decision-model", [
        endpointlessDecision,
      ]),
    ).toEqual({
      modelId: "custom-decision-model",
      protocol: "decisions",
      upstreamPath: "/v1/decisions",
    })

    // Non-decision model in catalog fails locally with 400
    expect(() => resolveCopilotDecisionRoute("gpt-6-luna", catalog)).toThrow(
      HTTPError,
    )

    // Uncached decision model IDs are inferred cleanly
    expect(
      resolveCopilotDecisionRoute("microsoft-decision-1", catalog),
    ).toEqual({
      modelId: "microsoft-decision-1",
      protocol: "systemone",
      upstreamPath: "/v1/systemone",
    })
    expect(
      resolveCopilotDecisionRoute("gpt-7-mini-decisions", catalog),
    ).toEqual({
      modelId: "gpt-7-mini-decisions",
      protocol: "decisions",
      upstreamPath: "/v1/decisions",
    })

    // Unknown model when catalog is loaded fails locally
    expect(() => resolveCopilotDecisionRoute("unknown-model", catalog)).toThrow(
      HTTPError,
    )

    // Empty catalog falls back to /v1/decisions
    expect(resolveCopilotDecisionRoute("unknown-model", [])).toEqual({
      modelId: "unknown-model",
      protocol: "decisions",
      upstreamPath: "/v1/decisions",
    })
  })
})

describe("model discovery visibility", () => {
  test("default /models returns decision models (Available models), while opencode, claude, codex, and deepseek exclude them", async () => {
    const app = createServer()

    const defaultRes = await app.request("/models", {
      headers: { "user-agent": "Mozilla/5.0" },
    })
    expect(defaultRes.status).toBe(200)
    const defaultBody = (await defaultRes.json()) as {
      data: Array<{ id: string }>
    }
    const defaultIds = defaultBody.data.map((m) => m.id)
    expect(defaultIds).toContain("gpt-6-luna-decisions")
    expect(defaultIds).toContain("microsoft-decision-1-1")

    const opencodeRes = await app.request("/v1/models", {
      headers: { "user-agent": "opencode/1.2.0" },
    })
    expect(opencodeRes.status).toBe(200)
    const opencodeBody = (await opencodeRes.json()) as {
      data: Array<{ id: string }>
    }
    const opencodeIds = opencodeBody.data.map((m) => m.id)
    expect(opencodeIds).toContain("gpt-6-luna")
    expect(opencodeIds).not.toContain("gpt-6-luna-decisions")
    expect(opencodeIds).not.toContain("microsoft-decision-1-1")

    const claudeRes = await app.request("/v1/models", {
      headers: { "user-agent": "claude-code/2.1.0" },
    })
    expect(claudeRes.status).toBe(200)
    const claudeBody = (await claudeRes.json()) as {
      data: Array<{ id: string }>
    }
    const claudeIds = claudeBody.data.map((m) => m.id)
    expect(claudeIds).not.toContain("gpt-6-luna-decisions")
    expect(claudeIds).not.toContain("microsoft-decision-1-1")

    const deepseekRes = await app.request("/v1/models", {
      headers: { "user-agent": "deepseek/1.0" },
    })
    expect(deepseekRes.status).toBe(200)
    const deepseekBody = (await deepseekRes.json()) as {
      data: Array<{ id: string }>
    }
    const deepseekIds = deepseekBody.data.map((m) => m.id)
    expect(deepseekIds).not.toContain("gpt-6-luna-decisions")
    expect(deepseekIds).not.toContain("microsoft-decision-1-1")

    const codexRes = await app.request("/v1/models", {
      headers: { "user-agent": "codex-cli/0.166.0" },
    })
    expect(codexRes.status).toBe(200)
    const codexBody = (await codexRes.json()) as {
      models: Array<{ slug: string }>
    }
    const codexSlugs = codexBody.models.map((m) => m.slug)
    expect(codexSlugs).not.toContain("gpt-6-luna-decisions")
    expect(codexSlugs).not.toContain("microsoft-decision-1-1")
  })
})

describe("decisions request validation and System One translation", () => {
  test("validateDecisionsRequest enforces required structure", () => {
    expect(() => validateDecisionsRequest("not-an-object")).toThrow(HTTPError)
    expect(() => validateDecisionsRequest({})).toThrow(HTTPError)
    expect(() =>
      validateDecisionsRequest({
        model: "gpt-6-luna-decisions",
        stream: true,
        input: "hi",
        questions: [{ name: "q", type: "predicate", instructions: "ok?" }],
      }),
    ).toThrow(HTTPError)
    expect(() =>
      validateDecisionsRequest({
        model: "gpt-6-luna-decisions",
        questions: [{ name: "q", type: "predicate", instructions: "ok?" }],
      }),
    ).toThrow(HTTPError)
    expect(() =>
      validateDecisionsRequest({
        model: "gpt-6-luna-decisions",
        input: "hi",
        questions: [],
      }),
    ).toThrow(HTTPError)
    expect(() =>
      validateDecisionsRequest({
        model: "gpt-6-luna-decisions",
        input: "hi",
        questions: ["bad"],
      }),
    ).toThrow(HTTPError)
    expect(() =>
      validateDecisionsRequest({
        model: "gpt-6-luna-decisions",
        input: "hi",
        questions: [{ type: "predicate" }],
      }),
    ).toThrow(HTTPError)
    expect(() =>
      validateDecisionsRequest({
        model: "gpt-6-luna-decisions",
        input: "hi",
        questions: [{ name: "q" }],
      }),
    ).toThrow(HTTPError)
    expect(() =>
      validateDecisionsRequest({
        model: "gpt-6-luna-decisions",
        input: "hi",
        questions: [
          { name: "dup", type: "predicate", instructions: "a?" },
          { name: "dup", type: "predicate", instructions: "b?" },
        ],
      }),
    ).toThrow(HTTPError)
  })

  test("hasDecisionInputImages detects multimodal image items without false positives", () => {
    expect(hasDecisionInputImages("plain text")).toBe(false)
    expect(hasDecisionInputImages({ type: "input_image" })).toBe(false)
    expect(
      hasDecisionInputImages([
        {
          role: "user",
          content: [
            { type: "input_text", text: "Look at this" },
            { type: "input_image", image_url: "data:image/png;base64,AAAA" },
          ],
        },
      ]),
    ).toBe(true)
    expect(
      hasDecisionInputImages([
        { type: "image_url", image_url: { url: "https://example.com/a.png" } },
      ]),
    ).toBe(true)
  })

  test("translateDecisionsToSystemOneRequest translates predicate, choice, score, and text inputs", () => {
    const request: DecisionsRequest = {
      model: "microsoft-decision-1-1",
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "Duplicate charge on order." }],
        },
      ],
      questions: [
        {
          type: "predicate",
          name: "refund",
          instructions: "Does the user want a refund?",
        },
        {
          type: "choice",
          name: "team",
          instructions: "Which team?",
          choices: [
            { value: "billing", description: "Payments and refunds" },
            { value: "support" },
          ],
        },
        {
          type: "score",
          name: "severity",
          instructions: "How severe?",
          levels: [
            "Low",
            { label: "Medium", description: "Noticeable impact" },
            { label: "High" },
          ],
        },
      ],
    }

    const translated = translateDecisionsToSystemOneRequest(
      request,
      "microsoft-decision-1-1",
    )

    expect(translated).toEqual({
      model: "microsoft-decision-1-1",
      state: "Duplicate charge on order.",
      questions: {
        refund: {
          type: "noul",
          instructions: "Does the user want a refund?",
        },
        team: {
          type: "choice",
          instructions: "Which team?",
          criteria: {
            billing: "Payments and refunds",
            support: "support",
          },
        },
        severity: {
          type: "score",
          instructions: "How severe?",
          criteria: ["Low", "Medium: Noticeable impact", "High"],
        },
      },
    })

    // Multi-turn messages and JSON object input are preserved cleanly
    const multiTurn = translateDecisionsToSystemOneRequest(
      {
        ...request,
        input: [
          { role: "system", content: "Context" },
          { role: "user", content: "Help me" },
        ],
        questions: [request.questions[0]],
      },
      "microsoft-decision-1-1",
    )
    expect(multiTurn.state).toBe("system: Context\n\nuser: Help me")

    const jsonState = translateDecisionsToSystemOneRequest(
      {
        ...request,
        input: { ticketId: 42, status: "open" },
        questions: [request.questions[0]],
      },
      "microsoft-decision-1-1",
    )
    expect(jsonState.state).toEqual({ ticketId: 42, status: "open" })
  })

  test("translateDecisionsToSystemOneRequest rejects images and invalid question details", () => {
    const base: DecisionsRequest = {
      model: "microsoft-decision-1-1",
      input: "hi",
      questions: [{ type: "predicate", name: "q", instructions: "yes?" }],
    }

    // Images rejected for System One
    expect(() =>
      translateDecisionsToSystemOneRequest(
        {
          ...base,
          input: [
            {
              role: "user",
              content: [{ type: "input_image", image_url: "https://a/b.png" }],
            },
          ],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)

    // Blank string input rejected
    expect(() =>
      translateDecisionsToSystemOneRequest(
        { ...base, input: "   " },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)

    // Missing instructions
    expect(() =>
      translateDecisionsToSystemOneRequest(
        { ...base, questions: [{ type: "predicate", name: "q" }] },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)

    // Invalid choices (<2, missing value, duplicate value)
    expect(() =>
      translateDecisionsToSystemOneRequest(
        {
          ...base,
          questions: [
            {
              type: "choice",
              name: "c",
              instructions: "pick",
              choices: [{ value: "only" }],
            },
          ],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateDecisionsToSystemOneRequest(
        {
          ...base,
          questions: [
            {
              type: "choice",
              name: "c",
              instructions: "pick",
              choices: [{ value: "a" }, { value: "" }],
            },
          ],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateDecisionsToSystemOneRequest(
        {
          ...base,
          questions: [
            {
              type: "choice",
              name: "c",
              instructions: "pick",
              choices: [{ value: "a" }, { value: "a" }],
            },
          ],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)

    // Invalid score levels and unsupported question type
    expect(() =>
      translateDecisionsToSystemOneRequest(
        {
          ...base,
          questions: [
            {
              type: "score",
              name: "s",
              instructions: "rate",
              levels: ["one"],
            },
          ],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateDecisionsToSystemOneRequest(
        {
          ...base,
          questions: [
            {
              type: "score",
              name: "s",
              instructions: "rate",
              levels: ["low", { label: "" }],
            },
          ],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateDecisionsToSystemOneRequest(
        {
          ...base,
          questions: [{ type: "ranking", name: "r", instructions: "rank" }],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)
  })

  test("translateSystemOneToDecisionsResponse converts noul, choice, score, refusal, and usage", () => {
    const request: DecisionsRequest = {
      model: "microsoft-decision-1-1",
      input: "ticket",
      questions: [
        { type: "predicate", name: "urgent", instructions: "urgent?" },
        {
          type: "choice",
          name: "team",
          instructions: "team?",
          choices: [
            { value: "billing", description: "billing" },
            { value: "engineering", description: "eng" },
          ],
        },
        {
          type: "score",
          name: "severity",
          instructions: "severity?",
          levels: ["Low", "Medium", "High"],
        },
        { type: "predicate", name: "blocked", instructions: "unsafe?" },
      ],
    }

    const translated = translateSystemOneToDecisionsResponse(
      {
        answers: {
          urgent: { type: "noul", noul: 0.92, confidence: 0.84 },
          team: {
            type: "choice",
            choice: "engineering",
            confidence: 0.9,
            probabilities: { engineering: 0.9, billing: 0.08, extra: 0.02 },
          },
          severity: {
            type: "score",
            score: 1.75,
            confidence: 0.8,
            probabilities: { "2": 0.75, "0": 0.05, "1": 0.2 },
          },
          blocked: { type: "refusal", reason: "policy" },
        },
        usage: {
          input_tokens: 60,
          output_tokens: 2,
          cached_tokens: 10,
          cache_write_tokens: 4,
        },
      },
      request,
      "microsoft-decision-1-1",
    )

    expect(translated).toEqual({
      model: "microsoft-decision-1-1",
      answers: [
        {
          type: "predicate",
          name: "urgent",
          probability: 0.92,
          confidence: 0.84,
        },
        {
          type: "choice",
          name: "team",
          choice: "engineering",
          confidence: 0.9,
          probabilities: [
            { value: "billing", probability: 0.08 },
            { value: "engineering", probability: 0.9 },
            { value: "extra", probability: 0.02 },
          ],
        },
        {
          type: "score",
          name: "severity",
          score: 1.75,
          confidence: 0.8,
          probabilities: [
            { value: 0, label: "Low", probability: 0.05 },
            { value: 1, label: "Medium", probability: 0.2 },
            { value: 2, label: "High", probability: 0.75 },
          ],
        },
        {
          type: "refusal",
          name: "blocked",
          reason: "policy",
        },
      ],
      usage: {
        input_tokens: 60,
        input_tokens_details: {
          cached_tokens: 10,
          cache_write_tokens: 4,
        },
        output_tokens: 2,
        output_tokens_details: {
          reasoning_tokens: 0,
        },
        total_tokens: 62,
      },
    })
  })

  test("translateSystemOneToDecisionsResponse rejects malformed upstream payloads with 502", () => {
    const request: DecisionsRequest = {
      model: "microsoft-decision-1-1",
      input: "ticket",
      questions: [{ type: "predicate", name: "q", instructions: "q?" }],
    }

    expect(() =>
      translateSystemOneToDecisionsResponse(null, request, "m"),
    ).toThrow(HTTPError)
    expect(() =>
      translateSystemOneToDecisionsResponse({ answers: {} }, request, "m"),
    ).toThrow(HTTPError)
    expect(() =>
      translateSystemOneToDecisionsResponse(
        { answers: { q: { type: "noul", noul: "bad" } } },
        request,
        "m",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateSystemOneToDecisionsResponse(
        { answers: { q: { type: "choice", choice: 123, probabilities: {} } } },
        request,
        "m",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateSystemOneToDecisionsResponse(
        {
          answers: {
            q: { type: "choice", choice: "a", probabilities: "invalid" },
          },
        },
        request,
        "m",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateSystemOneToDecisionsResponse(
        {
          answers: {
            q: { type: "score", score: 1, probabilities: { bad: 0.5 } },
          },
        },
        request,
        "m",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateSystemOneToDecisionsResponse(
        { answers: { q: { type: "score", score: 1, probabilities: null } } },
        request,
        "m",
      ),
    ).toThrow(HTTPError)
    expect(() =>
      translateSystemOneToDecisionsResponse(
        { answers: { q: { type: "unknown" } } },
        request,
        "m",
      ),
    ).toThrow(HTTPError)
  })
})

function resolveFetchUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function parseJsonBody(body: RequestInit["body"]): unknown {
  return JSON.parse(typeof body === "string" ? body : "{}")
}

describe("POST /v1/decisions and POST /decisions routes", () => {
  test("passes native OpenAI Decisions requests through to Copilot /v1/decisions with vision header when needed", async () => {
    let capturedUrl = ""
    let capturedHeaders: Record<string, string> = {}
    let capturedBody: unknown

    globalThis.fetch = mock(
      (input: string | URL | Request, init?: RequestInit) => {
        capturedUrl = resolveFetchUrl(input)
        capturedHeaders = Object.fromEntries(
          new Headers(init?.headers).entries(),
        )
        capturedBody = parseJsonBody(init?.body)
        return Promise.resolve(
          Response.json({
            model: "gpt-6-luna",
            answers: [{ type: "predicate", name: "has_red", probability: 1.0 }],
            usage: {
              input_tokens: 210,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              output_tokens: 0,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: 210,
            },
          }),
        )
      },
    ) as unknown as typeof fetch

    const app = createServer()
    const res = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "github-copilot/gpt-6-luna-decisions",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "Check image" },
              {
                type: "input_image",
                image_url: "data:image/png;base64,iVBORw0KGgo=",
              },
            ],
          },
        ],
        questions: [
          {
            type: "predicate",
            name: "has_red",
            instructions: "Is there red?",
          },
        ],
      }),
    })

    expect(res.status).toBe(200)
    expect(capturedUrl).toBe(
      "https://api.individual.githubcopilot.com/v1/decisions",
    )
    expect(capturedHeaders.authorization).toBe("Bearer gho_test_token")
    expect(capturedHeaders["copilot-integration-id"]).toBe("vscode-chat")
    expect(capturedHeaders["copilot-harness-id"]).toBe("copilot-sdk")
    expect(capturedHeaders["copilot-harness-version"]).toBe(
      "1.0.122-unstable.r48192117278.g64d038d",
    )
    expect(capturedHeaders["editor-version"]).toBe("vscode/1.120.0")
    expect(capturedHeaders["user-agent"]).toBe(
      `copilot/1.0.122-unstable.r48192117278.g64d038d (${process.platform} unknown) term/unknown client/vscode-agent-host`,
    )
    expect(capturedHeaders["openai-intent"]).toBe("conversation-agent")
    expect(capturedHeaders["x-initiator"]).toBe("agent")
    expect(capturedHeaders["x-github-api-version"]).toBe("2026-08-01")
    expect(capturedHeaders["x-client-machine-id"]).toBe("device-test-id")
    expect(capturedHeaders["x-interaction-id"]).toMatch(
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u,
    )
    expect(capturedHeaders["copilot-vision-request"]).toBe("true")
    expect((capturedBody as { model: string }).model).toBe(
      "gpt-6-luna-decisions",
    )

    const body = (await res.json()) as DecisionsResponse
    expect(body.model).toBe("gpt-6-luna")
    expect(body.answers[0]).toEqual({
      type: "predicate",
      name: "has_red",
      probability: 1,
    })
  })

  test("adapts OpenAI Decisions requests to Copilot /v1/systemone and translates response back", async () => {
    let capturedUrl = ""
    let capturedBody: unknown

    globalThis.fetch = mock(
      (input: string | URL | Request, init?: RequestInit) => {
        capturedUrl = resolveFetchUrl(input)
        capturedBody = parseJsonBody(init?.body)
        return Promise.resolve(
          Response.json({
            model: "microsoft-decision-1-1",
            answers: {
              team: {
                type: "choice",
                choice: "billing",
                confidence: 0.96,
                probabilities: { billing: 0.96, support: 0.04 },
              },
              urgent: {
                type: "noul",
                noul: 0.85,
              },
            },
            usage: { input_tokens: 45, output_tokens: 1 },
          }),
        )
      },
    ) as unknown as typeof fetch

    const app = createServer()
    const res = await app.request("/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "microsoft-decision-1-1",
        input: "Double billed on invoice #99",
        questions: [
          {
            type: "choice",
            name: "team",
            instructions: "Route ticket",
            choices: [
              { value: "billing", description: "Invoices & refunds" },
              { value: "support", description: "General support" },
            ],
          },
          {
            type: "predicate",
            name: "urgent",
            instructions: "Needs immediate attention?",
          },
        ],
      }),
    })

    expect(res.status).toBe(200)
    expect(capturedUrl).toBe(
      "https://api.individual.githubcopilot.com/v1/systemone",
    )
    expect(capturedBody).toEqual({
      model: "microsoft-decision-1-1",
      state: "Double billed on invoice #99",
      questions: {
        team: {
          type: "choice",
          instructions: "Route ticket",
          criteria: {
            billing: "Invoices & refunds",
            support: "General support",
          },
        },
        urgent: {
          type: "noul",
          instructions: "Needs immediate attention?",
        },
      },
    })

    const body = (await res.json()) as DecisionsResponse
    expect(body).toEqual({
      model: "microsoft-decision-1-1",
      answers: [
        {
          type: "choice",
          name: "team",
          choice: "billing",
          confidence: 0.96,
          probabilities: [
            { value: "billing", probability: 0.96 },
            { value: "support", probability: 0.04 },
          ],
        },
        {
          type: "predicate",
          name: "urgent",
          probability: 0.85,
        },
      ],
      usage: {
        input_tokens: 45,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        output_tokens: 1,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 46,
      },
    })
  })

  test("returns 400 for invalid JSON, unsupported models, and forwards upstream errors", async () => {
    const app = createServer()

    const invalidJsonRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad-json",
    })
    expect(invalidJsonRes.status).toBe(400)

    const nonDecisionRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(nonDecisionRes.status).toBe(400)
    const nonDecisionBody = (await nonDecisionRes.json()) as {
      error: { code: string }
    }
    expect(nonDecisionBody.error.code).toBe("unsupported_model")

    globalThis.fetch = mock(() =>
      Promise.resolve(
        Response.json(
          {
            error: {
              message: "Too many questions",
              type: "invalid_request_error",
            },
          },
          { status: 422 },
        ),
      ),
    ) as unknown as typeof fetch

    const upstreamErrRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(upstreamErrRes.status).toBe(422)
    const upstreamErrBody = (await upstreamErrRes.json()) as {
      error: { message: string }
    }
    expect(upstreamErrBody.error.message).toBe("Too many questions")

    // Missing GitHub token returns 401
    state.githubToken = undefined
    const missingTokenRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(missingTokenRes.status).toBe(401)
  })

  test("applies rate limiting and unpriced Copilot currency rules to decisions endpoint", () => {
    expect(isRateLimitedRequest("POST", "/v1/decisions")).toBe(true)
    expect(isRateLimitedRequest("POST", "/decisions")).toBe(true)
    expect(isRateLimitedRequest("GET", "/v1/decisions")).toBe(false)
    expect(
      getTokenUsagePricingCurrency({
        source: "copilot",
        endpoint: "decisions",
        model: "gpt-6-luna-decisions",
      }),
    ).toBe("USD")
  })

  test("records normalized uncached input_tokens alongside cached and cache-write tokens", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        Response.json({
          model: "gpt-6-luna",
          answers: [{ type: "predicate", name: "urgent", probability: 0.7 }],
          usage: {
            input_tokens: 298,
            input_tokens_details: {
              cached_tokens: 200,
              cache_write_tokens: 8,
            },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 298,
          },
        }),
      ),
    ) as unknown as typeof fetch

    const app = createServer()
    const res = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "Urgent outage report",
        questions: [
          { type: "predicate", name: "urgent", instructions: "Urgent?" },
        ],
      }),
    })

    expect(res.status).toBe(200)
    const page = await getTokenUsageEventsPage({
      period: "today",
      page: 1,
      pageSize: 10,
    })
    const event = page.items.find((item) => item.endpoint === "decisions")
    expect(event).toBeDefined()
    expect(event?.model).toBe("gpt-6-luna-decisions")
    expect(event?.input_tokens).toBe(90)
    expect(event?.cache_read_input_tokens).toBe(200)
    expect(event?.cache_creation_input_tokens).toBe(8)
    expect(event?.output_tokens).toBe(0)
    expect(event?.total_tokens).toBe(298)
  })

  test("handles upstream timeouts (504), malformed 200 payloads (502), disabled Copilot (403), and foreign provider prefixes (400)", async () => {
    const app = createServer()

    // Non-Copilot provider prefix is rejected locally instead of inferred
    const foreignRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(foreignRes.status).toBe(400)
    expect(
      ((await foreignRes.json()) as { error: { code: string } }).error.code,
    ).toBe("unsupported_model")

    // Non-JSON HTTP 200 upstream response returns 502 invalid_upstream_response
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response("<html>oops</html>", { status: 200 })),
    ) as unknown as typeof fetch
    const nonJsonRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(nonJsonRes.status).toBe(502)
    expect(
      ((await nonJsonRes.json()) as { error: { code: string } }).error.code,
    ).toBe("invalid_upstream_response")

    // JSON null HTTP 200 native Decisions response returns 502 instead of 500
    globalThis.fetch = mock(() =>
      Promise.resolve(Response.json(null, { status: 200 })),
    ) as unknown as typeof fetch
    const nullJsonRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(nullJsonRes.status).toBe(502)
    expect(
      ((await nullJsonRes.json()) as { error: { code: string } }).error.code,
    ).toBe("invalid_upstream_response")

    // Upstream headers timeout surfaces 504 upstream_timeout
    writeTestConfig({
      upstreamTransport: {
        headersTimeoutMs: 25,
        streamInactivityTimeoutMs: 100,
      },
    })
    globalThis.fetch = mock(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(
              init.signal?.reason instanceof Error ?
                init.signal.reason
              : new Error("aborted"),
            )
          })
        }),
    ) as unknown as typeof fetch
    const timeoutRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(timeoutRes.status).toBe(504)
    expect(
      ((await timeoutRes.json()) as { error: { type: string } }).error.type,
    ).toBe("upstream_timeout")

    // Disabled GitHub Copilot fails with 403 before token lookup
    writeTestConfig({
      providers: {
        "github-copilot": { enabled: false },
      },
    })
    state.copilotToken = undefined
    const disabledRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(disabledRes.status).toBe(403)
  })

  test("enforces API key allowedModels and quota policies and isolates /admin, /v1beta, and agentsModels catalogs", async () => {
    writeTestConfig({
      auth: {
        adminApiKey: "admin-secret",
        apiKeyConfigs: [
          {
            id: "restricted-key",
            key: "restricted-secret",
            allowedModels: ["gpt-6-luna"],
          },
          {
            id: "quota-key",
            key: "quota-secret",
            quota: { amount: 10, period: "month" },
          },
        ],
      },
      providers: {
        "github-copilot": {
          enabled: true,
          agentsModels: ["gpt-6-luna", "gpt-6-luna-decisions"],
        },
      },
    })

    const app = createServer()

    // Restricted API key cannot call disallowed decision model
    const disallowedRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "restricted-secret",
      },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(disallowedRes.status).toBe(403)
    expect(
      ((await disallowedRes.json()) as { error: { code: string } }).error.code,
    ).toBe("model_not_allowed")

    // Quota-limited API key can call Copilot decision models (USD currency)
    globalThis.fetch = mock(() =>
      Promise.resolve(
        Response.json({
          model: "gpt-6-luna",
          answers: [{ type: "predicate", name: "q", probability: 0.5 }],
        }),
      ),
    ) as unknown as typeof fetch
    const quotaRes = await app.request("/v1/decisions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "quota-secret",
      },
      body: JSON.stringify({
        model: "gpt-6-luna-decisions",
        input: "hello",
        questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
      }),
    })
    expect(quotaRes.status).toBe(200)

    // /admin/models (Web Console Available Models) includes decision models
    const adminModelsRes = await app.request("/admin/models", {
      headers: {
        "x-api-key": "admin-secret",
        "user-agent": "Mozilla/5.0",
      },
    })
    expect(adminModelsRes.status).toBe(200)
    const adminIds = (
      (await adminModelsRes.json()) as { data: Array<{ id: string }> }
    ).data.map((m) => m.id)
    expect(adminIds).toContain("gpt-6-luna-decisions")
    expect(adminIds).toContain("microsoft-decision-1-1")

    // Google /v1beta/models and /admin/clients/models exclude decision models even when listed in agentsModels
    const googleRes = await app.request("/v1beta/models", {
      headers: { "x-api-key": "quota-secret" },
    })
    expect(googleRes.status).toBe(200)
    const googleNames = (
      (await googleRes.json()) as { models: Array<{ name: string }> }
    ).models.map((m) => m.name)
    expect(googleNames).not.toContain("models/gpt-6-luna-decisions")
    expect(googleNames).not.toContain("models/microsoft-decision-1-1")

    const claudeAdminRes = await app.request(
      "/admin/clients/models?client=claude",
      {
        headers: { "x-api-key": "admin-secret" },
      },
    )
    expect(claudeAdminRes.status).toBe(200)
    const claudeAdminIds = (
      (await claudeAdminRes.json()) as Array<{ id: string }>
    ).map((m) => m.id)
    expect(claudeAdminIds).not.toContain("gpt-6-luna-decisions")
    expect(claudeAdminIds).not.toContain("microsoft-decision-1-1")

    const opencodeRes = await app.request("/v1/models", {
      headers: {
        "x-api-key": "quota-secret",
        "user-agent": "opencode/1.2.0",
      },
    })
    expect(opencodeRes.status).toBe(200)
    const opencodeIds = (
      (await opencodeRes.json()) as { data: Array<{ id: string }> }
    ).data.map((m) => m.id)
    expect(opencodeIds).not.toContain("gpt-6-luna-decisions")
  })

  test("handles output_text, blank flattened messages, nested tool-output images, blank score keys, and __proto__ keys safely", () => {
    // Nested tool-output image detection
    expect(
      hasDecisionInputImages([
        {
          type: "function_call_output",
          output: [
            { type: "input_text", text: "screenshot" },
            { type: "input_image", image_url: "data:image/png;base64,AAAA" },
          ],
        },
      ]),
    ).toBe(true)

    // output_text flattened in multi-turn Responses transcript
    const transcriptReq: DecisionsRequest = {
      model: "microsoft-decision-1-1",
      input: [
        { role: "user", content: [{ type: "input_text", text: "Fix bug" }] },
        {
          role: "assistant",
          content: [{ type: "output_text", text: "Patched the handler." }],
        },
      ],
      questions: [
        {
          type: "choice",
          name: "__proto__",
          instructions: "Pick one",
          choices: [
            { value: "__proto__", description: "Proto option" },
            { value: "other", description: "Other option" },
          ],
        },
      ],
    }
    const translated = translateDecisionsToSystemOneRequest(
      transcriptReq,
      "microsoft-decision-1-1",
    )
    expect(translated.state).toBe(
      "user: Fix bug\n\nassistant: Patched the handler.",
    )
    expect(Object.hasOwn(translated.questions, "__proto__")).toBe(true)
    const serialized = JSON.stringify(translated)
    expect(serialized).toContain('"__proto__"')

    // Blank flattened message rejected on System One
    expect(() =>
      translateDecisionsToSystemOneRequest(
        {
          model: "microsoft-decision-1-1",
          input: [
            { role: "user", content: [{ type: "input_text", text: "   " }] },
          ],
          questions: [{ type: "predicate", name: "q", instructions: "ok?" }],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)

    // Blank score probability key ("") rejected instead of parsing to 0
    expect(() =>
      translateSystemOneToDecisionsResponse(
        {
          answers: {
            q: {
              type: "score",
              score: 0,
              probabilities: { "": 0.5, "1": 0.5 },
            },
          },
        },
        {
          model: "microsoft-decision-1-1",
          input: "text",
          questions: [
            {
              type: "score",
              name: "q",
              instructions: "rate",
              levels: ["a", "b"],
            },
          ],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)

    // Own-property check prevents reading inherited Object.prototype properties
    expect(() =>
      translateSystemOneToDecisionsResponse(
        { answers: {} },
        {
          model: "microsoft-decision-1-1",
          input: "text",
          questions: [
            { type: "predicate", name: "toString", instructions: "check?" },
          ],
        },
        "microsoft-decision-1-1",
      ),
    ).toThrow(HTTPError)
  })
})

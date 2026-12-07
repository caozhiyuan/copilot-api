import { afterEach, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { setupCopilotToken } from "@copilot-api/runtime/auth/token"
import { createFallbackModel } from "~/lib/catalog/provider-model"
import {
  type AppConfig,
  invalidateConfigCache,
} from "@copilot-api/runtime/config/config-store"
import { listEnabledProviders } from "@copilot-api/runtime/config/provider-config"
import { applyProviderManagementUpdate } from "@copilot-api/runtime/config/provider-management"
import {
  copilotHeaders,
  copilotModelsHeaders,
  copilotWebSocketHeaders,
} from "@copilot-api/runtime/providers/api-config"
import {
  isGitHubCopilotAvailable,
  isGitHubCopilotEnabled,
} from "@copilot-api/runtime/providers/github-copilot-provider"
import { state, type State } from "@copilot-api/runtime/state"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"
import { modelRoutes } from "~/routes/models/route"

const originalPaths = { ...PATHS }
const originalFetch = globalThis.fetch
const originalCopilotToken = state.copilotToken
const originalModels = state.models

afterEach(() => {
  globalThis.fetch = originalFetch
  state.copilotToken = originalCopilotToken
  state.models = originalModels
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
})

test.each<{
  name: string
  config: AppConfig
  runtime: Pick<State, "githubToken" | "copilotToken">
  expected: boolean
}>([
  {
    name: "missing config and credentials",
    config: {},
    runtime: {},
    expected: false,
  },
  {
    name: "missing config with ready credentials",
    config: {},
    runtime: {
      githubToken: "test-github-token",
      copilotToken: "test-copilot-token",
    },
    expected: true,
  },
  {
    name: "enabled without credentials",
    config: { providers: { "github-copilot": { enabled: true } } },
    runtime: {},
    expected: false,
  },
  {
    name: "enabled with only a GitHub token",
    config: { providers: { "github-copilot": { enabled: true } } },
    runtime: { githubToken: "test-github-token" },
    expected: false,
  },
  {
    name: "enabled with only a Copilot token",
    config: { providers: { "github-copilot": { enabled: true } } },
    runtime: { copilotToken: "test-copilot-token" },
    expected: false,
  },
  {
    name: "enabled with an empty token",
    config: { providers: { "github-copilot": { enabled: true } } },
    runtime: { githubToken: "test-github-token", copilotToken: "" },
    expected: false,
  },
  {
    name: "enabled with ready credentials",
    config: { providers: { "github-copilot": { enabled: true } } },
    runtime: {
      githubToken: "test-github-token",
      copilotToken: "test-copilot-token",
    },
    expected: true,
  },
  {
    name: "disabled with ready credentials",
    config: { providers: { "github-copilot": { enabled: false } } },
    runtime: {
      githubToken: "test-github-token",
      copilotToken: "test-copilot-token",
    },
    expected: false,
  },
])("Copilot availability: $name", ({ config, runtime, expected }) => {
  expect(isGitHubCopilotAvailable(config, runtime)).toBe(expected)
})

test("builtin Copilot defaults on, blocks all transports when disabled, and preserves other providers", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-provider-control-"),
  )
  try {
    reconfigurePaths({ homeDir: directory, oauthApp: "", enterpriseUrl: "" })
    let config: AppConfig = {
      providers: {
        custom: {
          type: "openai-compatible",
          baseUrl: "https://custom.test",
          apiKey: "retain-key",
        },
      },
    }
    const save = (next: AppConfig) => {
      config = next
      fs.writeFileSync(PATHS.CONFIG_PATH, JSON.stringify(config))
      invalidateConfigCache()
    }
    save(config)
    expect(isGitHubCopilotEnabled()).toBe(true)

    state.copilotToken = "test-token"
    expect(copilotHeaders(state).Authorization).toBe("Bearer test-token")
    expect(copilotModelsHeaders(state)).toBeTruthy()
    expect(copilotWebSocketHeaders({})).toBeTruthy()

    const model = createFallbackModel("copilot-test-model")
    model.supported_endpoints = ["/chat/completions"]
    state.models = { object: "list", data: [model] }

    globalThis.fetch = ((url: string | URL | Request) => {
      const href = url instanceof Request ? url.url : url.toString()
      expect(href.startsWith("https://custom.test")).toBe(true)
      return Promise.resolve(Response.json({ data: [{ id: "custom-model" }] }))
    }) as unknown as typeof fetch

    const models = async (codex = false) =>
      (await (
        await modelRoutes.request("http://local/", {
          headers:
            codex ? { "User-Agent": "codex/0.160.0", version: "0.160.0" } : {},
        })
      ).json()) as {
        data?: Array<{ id: string }>
        models?: Array<{ slug: string }>
      }

    expect(
      (await models()).data?.some((entry) => entry.id === "copilot-test-model"),
    ).toBe(true)

    save(
      applyProviderManagementUpdate(config, {
        providers: { "github-copilot": { enabled: false } },
      }),
    )
    expect(isGitHubCopilotEnabled()).toBe(false)
    expect(listEnabledProviders()).toEqual(["custom"])

    for (const build of [
      () => copilotHeaders(state),
      () => copilotModelsHeaders(state),
      () => copilotWebSocketHeaders({}),
    ]) {
      let caught: unknown
      try {
        build()
      } catch (error) {
        caught = error
      }
      expect(
        (caught as { response?: { status?: number } })?.response?.status,
      ).toBe(403)
    }

    let tokenCalls = 0
    let tokenError: unknown
    try {
      await setupCopilotToken({
        getCopilotToken: () => {
          tokenCalls += 1
          return Promise.reject(new Error("unexpected token fetch"))
        },
        getCopilotUsage: () =>
          Promise.reject(new Error("unexpected usage fetch")),
      })
    } catch (error) {
      tokenError = error
    }
    expect(
      (tokenError as { response?: { status?: number } })?.response?.status,
    ).toBe(403)
    expect(tokenCalls).toBe(0)

    expect((await models()).data?.map((entry) => entry.id)).toEqual([
      "custom/custom-model",
    ])
    const hiddenCatalog = await models(true)
    expect(
      hiddenCatalog.models?.every((entry) => entry.slug.startsWith("custom/")),
    ).toBe(true)

    save(
      applyProviderManagementUpdate(config, {
        providers: {
          "github-copilot": {
            enabled: true,
            agentsModels: ["copilot-test-model"],
          },
        },
      }),
    )
    const selected = await models(true)
    expect(
      selected.models?.some((entry) => entry.slug === "copilot-test-model"),
    ).toBe(true)
    expect(
      selected.models?.every(
        (entry) =>
          entry.slug === "copilot-test-model"
          || entry.slug.startsWith("custom/"),
      ),
    ).toBe(true)

    save(
      applyProviderManagementUpdate(config, {
        providers: { "github-copilot": { agentsModels: [] } },
      }),
    )
    expect(
      (await models()).data?.some((entry) => entry.id === "copilot-test-model"),
    ).toBe(true)
    expect(
      (await models(true)).models?.every((entry) =>
        entry.slug.startsWith("custom/"),
      ),
    ).toBe(true)
    expect(config.providers?.custom?.apiKey).toBe("retain-key")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

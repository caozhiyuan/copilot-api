import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Hono } from "hono"
import { existsSync } from "node:fs"

import type { ResolvedProviderConfig } from "@copilot-api/runtime/config"

const actualConfigModule = await import("@copilot-api/runtime/config")
const actualTokenModule = await import("@copilot-api/runtime/auth/token")

let codexProviderConfig: ResolvedProviderConfig | null = null
let openrouterProviderConfig: ResolvedProviderConfig | null = null
let xaiProviderConfig: ResolvedProviderConfig | null = null
let modelMappings: Record<string, string> = {}

await mock.module("@copilot-api/runtime/config", () => ({
  ...actualConfigModule,
  getProviderConfig: (provider: string) => {
    if (provider === "codex") return codexProviderConfig
    if (provider === "openrouter") return openrouterProviderConfig
    if (provider === "xai") return xaiProviderConfig
    return null
  },
  getRawProviderConfig: (provider: string) => {
    if (provider === "codex") return codexProviderConfig
    if (provider === "openrouter") return openrouterProviderConfig
    if (provider === "xai") return xaiProviderConfig
    return null
  },
  resolveMappedModel: (model: string) => modelMappings[model] ?? model,
}))

await mock.module("@copilot-api/runtime/auth/token", () => ({
  ...actualTokenModule,
  setupCodexToken: async () => {},
}))

const { state } = await import("@copilot-api/runtime/state")
const { forwardCodexImages, resolveCodexImagesUrl } = await import(
  "~/services/codex/images"
)
const { imageRouteDependencies, imageRoutes } = await import(
  "~/routes/images/route"
)
const { imageForwardDependencies } = await import(
  "~/routes/images/forward-provider-images"
)
const { providerImageRoutes } = await import("~/routes/provider/images/route")
const { multipartEditDependencies } = await import(
  "~/routes/images/multipart-edits"
)
const { createServer } = await import("~/server")
const server = createServer()
const { closeUsageStore, getTokenUsageEventsPage } = await import(
  "~/lib/token-usage"
)
const { GatewayPlugins } = await import("~/lib/plugins/gateway-plugins")
const { CODEX_CLI_VERSION, createMediaStudioClient } = await import(
  "../desktop/electron/media-studio"
)
const escapedCodexCliVersion = CODEX_CLI_VERSION.replaceAll(".", "\\.")
const codexCliUserAgentPattern = new RegExp(
  `^codex_cli_rs/${escapedCodexCliVersion} \\(.+; .+\\) unknown$`,
)

const originalDebugJsonAsync = imageForwardDependencies.debugJsonAsync
const originalResolveMappedModel = imageRouteDependencies.resolveMappedModel
const originalResolveProviderConfig =
  imageRouteDependencies.resolveProviderConfig
const originalCopilotAvailable = imageRouteDependencies.isGitHubCopilotAvailable
let debugValues: Array<unknown> = []
const debugJsonAsyncMock = mock(
  async (
    _logger: Parameters<typeof originalDebugJsonAsync>[0],
    _label: string,
    factory: Parameters<typeof originalDebugJsonAsync>[2],
  ) => {
    if (state.verbose) {
      debugValues.push(await factory())
    }
  },
)

const originalFetch = globalThis.fetch
const originalStageMultipart =
  multipartEditDependencies.stageMultipartBodyToDisk
let stagedUploads: Array<Awaited<ReturnType<typeof originalStageMultipart>>> =
  []
type StreamingRequestInit = RequestInit & { duplex?: "half" }
const fetchMock = mock(
  (_url: string | URL | Request, _init?: RequestInit): Promise<Response> =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          created: 1_784_000_000,
          data: [{ b64_json: "generated-image" }],
        }),
        {
          headers: {
            "content-type": "application/json",
            "x-upstream": "codex",
          },
          status: 200,
        },
      ),
    ),
)

function createApp() {
  const app = new Hono()
  app.route("/images", imageRoutes)
  app.route("/v1/images", imageRoutes)
  app.route("/:provider/v1/images", providerImageRoutes)
  app.route("/:provider/images", providerImageRoutes)
  return app
}

beforeEach(() => {
  codexProviderConfig = {
    apiKey: "unused-provider-key",
    authType: "oauth2",
    baseUrl: "https://chatgpt.com/backend-api",
    name: "codex",
    type: "openai-responses",
  }
  openrouterProviderConfig = {
    apiKey: "openrouter-key",
    authType: "authorization",
    baseUrl: "https://openrouter.example",
    name: "openrouter",
    type: "openai-compatible",
  }
  xaiProviderConfig = {
    apiKey: "xai-key",
    authType: "authorization",
    baseUrl: "https://api.x.ai",
    name: "xai",
    type: "openai-responses",
  }
  modelMappings = {}
  state.codexAccessToken = "codex-access-token"
  state.codexAccountId = "account-123"
  state.verbose = false
  fetchMock.mockClear()
  debugJsonAsyncMock.mockClear()
  debugValues = []
  stagedUploads = []
  multipartEditDependencies.stageMultipartBodyToDisk = async (...args) => {
    const staged = await originalStageMultipart(...args)
    stagedUploads.push(staged)
    return staged
  }
  imageForwardDependencies.debugJsonAsync = debugJsonAsyncMock
  imageRouteDependencies.resolveMappedModel = (model) =>
    modelMappings[model] ?? model
  imageRouteDependencies.isGitHubCopilotAvailable = () => false
  imageRouteDependencies.resolveProviderConfig = (provider) =>
    Promise.resolve(
      provider === "codex" ? codexProviderConfig
      : provider === "openrouter" ? openrouterProviderConfig
      : provider === "xai" ? xaiProviderConfig
      : null,
    )
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
    fetchMock as unknown as typeof fetch
})

afterEach(async () => {
  await Promise.all(stagedUploads.map((staged) => staged.cleanup()))
  multipartEditDependencies.stageMultipartBodyToDisk = originalStageMultipart
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  state.codexAccessToken = undefined
  state.codexAccountId = undefined
  state.verbose = false
  openrouterProviderConfig = null
  imageForwardDependencies.debugJsonAsync = originalDebugJsonAsync
  imageRouteDependencies.resolveMappedModel = originalResolveMappedModel
  imageRouteDependencies.isGitHubCopilotAvailable = originalCopilotAvailable
  imageRouteDependencies.resolveProviderConfig = originalResolveProviderConfig
})

describe("explicit image provider routing", () => {
  const postJson = (path: string, payload: Record<string, unknown>) =>
    createApp().request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })

  for (const operation of ["generations", "edits"] as const) {
    test(`routes the Create default through model mappings for ${operation}`, async () => {
      modelMappings = { "gpt-image-2": "xai/grok-imagine-image-2.0" }
      const response = await postJson(`/v1/images/${operation}`, {
        model: "gpt-image-2",
        prompt: "mapped Create default",
        ...(operation === "edits" ?
          { images: [{ image_url: "https://example.com/source.png" }] }
        : {}),
      })
      expect(response.status).toBe(200)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe(`https://api.x.ai/v1/images/${operation}`)
      expect(await new Response(init?.body).json()).toMatchObject({
        model: "grok-imagine-image-2.0",
        prompt: "mapped Create default",
      })
    })

    test.each(["alias", "mapped", "scoped"])(
      `forwards custom ${operation} through the %s target without xAI translation`,
      async (mode) => {
        const model = "black-forest-labs/future-image"
        modelMappings = { "my-image": `openrouter/${model}` }
        const payload = {
          model:
            mode === "mapped" ? "my-image"
            : mode === "alias" ? `openrouter/${model}`
            : model,
          prompt: "custom image",
          n: 2,
          response_format: "url",
          custom_option: "keep",
          ...(operation === "edits" ?
            {
              images: [{ file_id: "image-file" }],
              mask: { file_id: "mask-file" },
            }
          : {}),
        }
        const output = { data: [{ url: "https://example.com/result.png" }] }
        fetchMock.mockResolvedValueOnce(Response.json(output))
        const response = await postJson(
          `${mode === "scoped" ? "/openrouter" : ""}/v1/images/${operation}?test=1`,
          payload,
        )
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(output)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const [url, init] = fetchMock.mock.calls[0]
        expect(url).toBe(
          `https://openrouter.example/v1/images/${operation}?test=1`,
        )
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer openrouter-key",
        )
        expect(await new Response(init?.body).json()).toEqual({
          ...payload,
          model,
        })
      },
    )

    test.each(["gpt-image-1", "codex/gpt-image-2", "codex/future-image"])(
      `keeps the explicit Codex target for ${operation} model %s`,
      async (model) => {
        codexProviderConfig = null
        imageRouteDependencies.isGitHubCopilotAvailable = () => true
        const resolve = mock(imageRouteDependencies.resolveProviderConfig)
        imageRouteDependencies.resolveProviderConfig = resolve
        const response = await postJson(`/v1/images/${operation}`, {
          model,
          prompt: "fixed target",
        })
        expect(response.status).toBe(404)
        expect(await response.json()).toHaveProperty(
          "error.message",
          "Provider 'codex' not found or disabled",
        )
        expect(resolve.mock.calls.map(([name]) => name)).toEqual(["codex"])
        expect(fetchMock).not.toHaveBeenCalled()
      },
    )

    test.each(["xai/grok-imagine-image-2.0", "xai/future-image"])(
      `keeps the explicit xAI target for ${operation} model %s`,
      async (model) => {
        xaiProviderConfig = null
        const response = await postJson(`/v1/images/${operation}`, {
          model,
          prompt: "fixed target",
        })
        expect(response.status).toBe(404)
        expect(fetchMock).not.toHaveBeenCalled()
      },
    )

    test.each(["gpt-image-2.5-flare", "grok-imagine-image-2.0"])(
      `preserves bare model %s on the normal Codex ${operation} path`,
      async (model) => {
        const resolve = mock(imageRouteDependencies.resolveProviderConfig)
        const copilotAvailable = mock(() => true)
        imageRouteDependencies.resolveProviderConfig = resolve
        imageRouteDependencies.isGitHubCopilotAvailable = copilotAvailable
        const response = await postJson(`/v1/images/${operation}`, {
          model,
          prompt: "preserve the raw model",
        })
        expect(response.status).toBe(200)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const [url, init] = fetchMock.mock.calls[0]
        expect(url).toBe(
          `https://chatgpt.com/backend-api/codex/images/${operation}`,
        )
        expect(await new Response(init?.body).json()).toEqual({
          model,
          prompt: "preserve the raw model",
        })
        expect(resolve.mock.calls.map(([name]) => name)).toEqual(["codex"])
        expect(copilotAvailable).not.toHaveBeenCalled()
      },
    )

    test.each(["codex", "xai"])(
      `preserves unlisted models on scoped %s ${operation} requests`,
      async (provider) => {
        for (const requested of ["future-image", `${provider}/future-image`]) {
          const response = await postJson(
            `/${provider}/v1/images/${operation}`,
            {
              model: requested,
              prompt: "future model",
            },
          )
          expect(response.status).toBe(200)
          const [, init] = fetchMock.mock.calls.at(-1)!
          expect(await new Response(init?.body).json()).toEqual({
            model: "future-image",
            prompt: "future model",
          })
        }
      },
    )
  }

  test("forwards mapped multipart images to a custom provider without conversion", async () => {
    modelMappings = { "my-image": "openrouter/black-forest-labs/future-image" }
    const form = new FormData()
    form.set("model", "my-image")
    form.set("prompt", "custom edit")
    form.set("n", "2")
    form.set("image", new File(["source"], "source.png", { type: "image/png" }))
    form.append("image[]", "https://example.com/second.png")
    form.set("mask", new File(["mask"], "mask.png", { type: "image/png" }))
    fetchMock.mockImplementationOnce(async (url, init) => {
      expect(url).toBe("https://openrouter.example/v1/images/edits")
      const headers = new Headers(init?.headers)
      expect(headers.get("content-type")).toStartWith("multipart/form-data;")
      const body = await new Response(init?.body, { headers }).formData()
      expect(body.get("model")).toBe("black-forest-labs/future-image")
      expect(body.get("n")).toBe("2")
      for (const [field, expected] of [
        ["image", "source"],
        ["mask", "mask"],
      ]) {
        const file = body.get(field)
        if (!file || typeof file === "string")
          throw new Error(`Expected ${field} upload`)
        expect(await file.text()).toBe(expected)
      }
      expect(body.get("image[]")).toBe("https://example.com/second.png")
      return Response.json({ data: [] })
    })
    const response = await createApp().request("/v1/images/edits", {
      method: "POST",
      body: form,
    })
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test.each([
    { path: "/codex/v1/images/edits", model: "gpt-image-2" },
    { path: "/xai/v1/images/edits", model: "grok-imagine-image-2.0" },
    { path: "/v1/images/edits", model: "xai/grok-imagine-image-2.0" },
  ])(
    "logs selected fields for converted multipart edits on $path",
    async ({ path, model }) => {
      state.verbose = true
      const form = new FormData()
      form.set("model", model)
      form.set("prompt", "edit this image")
      form.set(
        "image",
        new File(["private-image-data"], "image.png", { type: "image/png" }),
      )
      fetchMock.mockImplementationOnce(async (_url, init) => {
        await new Response(init?.body).json()
        return Response.json({ data: [] })
      })
      const response = await createApp().request(path, {
        method: "POST",
        body: form,
      })
      expect(response.status).toBe(200)
      expect(debugValues).toHaveLength(1)
      expect(debugValues[0]).toMatchObject({
        body: [
          { name: "model", value: model },
          { name: "prompt", value: "edit this image" },
        ],
      })
      expect(JSON.stringify(debugValues)).not.toContain("private-image-data")
    },
  )
})

describe("images route usage recording", () => {
  const pluginsToClose: Array<InstanceType<typeof GatewayPlugins>> = []
  const originalDbPath = process.env.COPILOT_API_SQLITE_DB_PATH
  const usage = {
    input_tokens: 14,
    input_tokens_details: { image_tokens: 0, text_tokens: 14 },
    output_tokens: 1372,
    output_tokens_details: { image_tokens: 1372, text_tokens: 0 },
    total_tokens: 1386,
  }
  beforeEach(async () => {
    process.env.COPILOT_API_SQLITE_DB_PATH = ":memory:"
    await closeUsageStore()
  })
  afterEach(async () => {
    await Promise.all(
      pluginsToClose.splice(0).map((plugins) => plugins.close()),
    )
    await closeUsageStore()
    if (originalDbPath === undefined)
      Reflect.deleteProperty(process.env, "COPILOT_API_SQLITE_DB_PATH")
    else process.env.COPILOT_API_SQLITE_DB_PATH = originalDbPath
  })

  test.each(
    ["/v1/images/edits", "/openrouter/v1/images/edits"].flatMap((path) =>
      [false, true].map((verbose) => ({ path, verbose })),
    ),
  )(
    "records the staged provider model and selected logs at $path, verbose=$verbose",
    async ({ path, verbose }) => {
      state.verbose = verbose
      const model = "my-image"
      openrouterProviderConfig = {
        ...openrouterProviderConfig!,
        pricingCurrency: "USD",
        models: { [model]: { pricing: { input: 1, output: 2 } } },
      }
      const form = new FormData()
      form.append(
        "image",
        new File(["private-image-data"], "source.png", { type: "image/png" }),
      )
      form.append(
        "model",
        path.startsWith("/v1") ? `openrouter/${model}` : model,
      )
      form.append("prompt", "make it blue")
      form.append("size", "1024x1024")
      form.append("quality", "high")
      form.append("n", "1")
      form.append("vendor_option", "do-not-log")
      fetchMock.mockImplementationOnce(async (_url, init) => {
        expect(stagedUploads).toHaveLength(1)
        expect(existsSync(stagedUploads[0].directory)).toBe(true)
        const headers = new Headers(init?.headers)
        const forwarded = await new Response(init?.body, { headers }).formData()
        expect(forwarded.get("model")).toBe(model)
        expect(forwarded.get("prompt")).toBe("make it blue")
        expect(forwarded.get("vendor_option")).toBe("do-not-log")
        const image = forwarded.get("image")
        expect(image).toBeInstanceOf(File)
        if (!image || typeof image === "string")
          throw new Error("Expected image")
        expect(await image.text()).toBe("private-image-data")
        return Response.json({ data: [], usage })
      })

      const response = await createApp().request(path, {
        method: "POST",
        body: form,
      })
      expect(response.status).toBe(200)
      await response.text()
      const events = await getTokenUsageEventsPage({
        page: 1,
        pageSize: 20,
        period: "today",
      })
      expect(events.items).toHaveLength(1)
      expect(events.items[0]).toMatchObject({
        endpoint: "images_edits",
        provider_name: "openrouter",
        model,
        cost: { amount: 0.002758, currency: "USD", source: "config" },
      })
      if (verbose) {
        expect(debugValues).toHaveLength(1)
        const logged = debugValues[0] as { body: Array<unknown> }
        expect(logged.body).toHaveLength(5)
        expect(logged.body).toEqual([
          { name: "model", value: model },
          { name: "prompt", value: "make it blue" },
          { name: "size", value: "1024x1024" },
          { name: "quality", value: "high" },
          { name: "n", value: "1" },
        ])
        expect(JSON.stringify(logged)).not.toContain("private-image-data")
        expect(JSON.stringify(logged)).not.toContain("do-not-log")
      } else {
        expect(debugValues).toHaveLength(0)
      }
    },
  )

  for (const format of ["json", "multipart"] as const) {
    test.each(["/v1/images/edits", "/codex/v1/images/edits"])(
      `records the Codex default model and cost for model-less ${format} at %s`,
      async (url) => {
        // Default selection keeps Codex priority even if its model has a mapping.
        modelMappings = { "gpt-image-2": "openrouter/other-image-model" }
        fetchMock.mockResolvedValueOnce(
          Response.json({ data: [{ b64_json: "image" }], usage }),
        )
        const form = new FormData()
        form.set("prompt", "edit")
        form.set(
          "image",
          new File(["image"], "image.png", { type: "image/png" }),
        )
        const response = await createApp().request(url, {
          method: "POST",
          ...(format === "json" ?
            { headers: { "content-type": "application/json" } }
          : {}),
          body:
            format === "json" ?
              JSON.stringify({
                prompt: "edit",
                images: [{ file_id: "file-image" }],
              })
            : form,
        })
        expect(response.status).toBe(200)
        await response.text()
        const [upstreamUrl, init] = fetchMock.mock.calls[0] ?? []
        expect(upstreamUrl).toBe(
          "https://chatgpt.com/backend-api/codex/images/edits",
        )
        const forwardedBody: unknown = await new Response(init?.body).json()
        expect(forwardedBody).toHaveProperty("model", "gpt-image-2")
        const events = await getTokenUsageEventsPage({
          page: 1,
          pageSize: 20,
          period: "today",
        })
        expect(events.items).toHaveLength(1)
        expect(events.items[0]).toMatchObject({
          endpoint: "images_edits",
          provider_name: "codex",
          model: "gpt-image-2",
          input_tokens: 14,
          output_tokens: 1372,
          total_tokens: 1386,
          cost: { amount: 0.04123, currency: "USD", source: "builtin" },
        })
      },
    )
  }

  const cases = [
    { mode: "default", url: "/v1/images/generations", provider: "codex" },
    { mode: "scoped", url: "/codex/v1/images/generations", provider: "codex" },
    { mode: "mapped", url: "/v1/images/generations", provider: "codex" },
    { mode: "scoped", url: "/xai/v1/images/generations", provider: "xai" },
    { mode: "mapped", url: "/v1/images/generations", provider: "xai" },
    { mode: "multipart", url: "/v1/images/edits", provider: "codex" },
    { mode: "multipart", url: "/codex/v1/images/edits", provider: "codex" },
  ]
  for (const { mode, url, provider } of cases) {
    test(`records ${provider} usage and cost without plugin events via ${mode} ${url}`, async () => {
      const model =
        provider === "xai" ? "grok-imagine-image-2.0" : "gpt-image-2"
      const reportedUsage =
        provider === "xai" ? { cost_in_usd_ticks: 400_000_000 } : usage
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({
            created: 123,
            data: [{ b64_json: "image-bytes" }],
            usage: reportedUsage,
          }),
        ),
      )
      if (mode === "mapped")
        modelMappings = { "image-alias": `${provider}/${model}` }
      const form = new FormData()
      form.append("model", model)
      form.append("prompt", "make it green")
      form.append(
        "image",
        new File(["image"], "cat.png", { type: "image/png" }),
      )
      const plugins = new GatewayPlugins(5000)
      pluginsToClose.push(plugins)
      const lifecycle: Array<{ name: string; value: unknown }> = []
      await plugins.register("image-test", ({ on }) => {
        for (const name of [
          "request.start",
          "request.model",
          "request.actual_model",
          "request.session",
          "request.first_token",
          "request.end",
          "usage.recorded",
        ] as const)
          on(name, (value) => {
            lifecycle.push({ name, value })
          })
      })
      const app = createServer({ plugins, port: 5000, getApiKeys: () => [] })
      const response = await app.request(url, {
        method: "POST",
        headers: {
          ...(mode === "multipart" ?
            {}
          : { "content-type": "application/json" }),
          "x-trace-id": "images-route-trace",
          "user-agent": "images-client",
        },
        body:
          mode === "multipart" ? form : (
            JSON.stringify({
              model: mode === "mapped" ? "image-alias" : model,
              prompt: "cat",
            })
          ),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ usage: reportedUsage })
      const events = await getTokenUsageEventsPage({
        page: 1,
        pageSize: 20,
        period: "today",
      })
      expect(events.items).toHaveLength(1)
      expect(events.items[0]).toMatchObject({
        endpoint: mode === "multipart" ? "images_edits" : "images_generations",
        model,
        provider_name: provider,
        trace_id: "images-route-trace",
        user_agent: "images-client",
        input_tokens: provider === "xai" ? 0 : 14,
        output_tokens: provider === "xai" ? 0 : 1372,
        total_tokens: provider === "xai" ? 0 : 1386,
        cost: {
          amount: provider === "xai" ? 0.04 : 0.04123,
          currency: "USD",
          source: provider === "xai" ? "upstream" : "builtin",
        },
        request_outcome: "completed",
      })
      const event = events.items[0]
      expect(event.request_id).toBeString()
      expect(event.duration_ms).toBeNumber()
      await plugins.flush()
      expect(lifecycle).toEqual([])
    })
  }

  test.each([
    "/images/generations",
    "/v1/images/edits",
    "/codex/v1/images/generations",
    "/xai/images/edits",
  ])(
    "records cancelled image usage without plugin events on %s",
    async (path) => {
      const plugins = new GatewayPlugins(5000)
      pluginsToClose.push(plugins)
      const ended: Array<unknown> = []
      const recorded: Array<unknown> = []
      await plugins.register("image-cancel-test", ({ on }) => {
        on("request.end", (event) => {
          ended.push(event)
        })
        on("usage.recorded", (event) => {
          recorded.push(event)
        })
      })
      const cancel = mock(() => {})
      fetchMock.mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    data: [],
                    usage:
                      path.startsWith("/xai") ?
                        { cost_in_usd_ticks: 400000000 }
                      : usage,
                  }),
                ),
              )
            },
            cancel,
          }),
          { headers: { "content-type": "application/json" } },
        ),
      )
      const app = createServer({ plugins, port: 5000, getApiKeys: () => [] })
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-image-2",
          prompt: "edit",
          images: [],
        }),
      })
      const reader = response.body!.getReader()
      await reader.read()
      await reader.cancel("client stopped")
      expect(cancel).toHaveBeenCalledTimes(1)
      const events = await getTokenUsageEventsPage({
        period: "today",
        page: 1,
        pageSize: 20,
      })
      expect(events.items).toHaveLength(1)
      expect(events.items[0]?.request_outcome).toBe("cancelled")
      expect(events.items[0]?.duration_ms).toBeNumber()
      await plugins.flush()
      expect(ended).toEqual([])
      expect(recorded).toEqual([])
    },
  )
})

describe("Codex images URL", () => {
  test("builds the generations URL and preserves query parameters", () => {
    expect(
      resolveCodexImagesUrl(
        "http://localhost/v1/images/generations?client=codex&format=png",
        "generations",
      ),
    ).toBe(
      "https://chatgpt.com/backend-api/codex/images/generations?client=codex&format=png",
    )
  })

  test("builds the edits URL", () => {
    expect(resolveCodexImagesUrl("/images/edits", "edits")).toBe(
      "https://chatgpt.com/backend-api/codex/images/edits",
    )
  })
})

describe("Codex images forwarding", () => {
  test.each([
    { provider: "default", mode: "generate", outputFormat: "png" },
    { provider: "default", mode: "generate", outputFormat: "gif" },
    { provider: "default", mode: "edit", outputFormat: "png" },
    { provider: "codex", mode: "generate", outputFormat: "png" },
    { provider: "codex", mode: "generate", outputFormat: "gif" },
    { provider: "codex", mode: "edit", outputFormat: "png" },
  ] as const)(
    "sends desktop images with Codex CLI headers through an HTTP gateway %#",
    async ({ provider, mode, outputFormat }) => {
      const app = createApp()
      const gateway = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => app.fetch(request),
      })
      try {
        let upstreamPayload: unknown
        fetchMock.mockImplementationOnce(async (_url, init) => {
          upstreamPayload = await new Response(init?.body).json()
          return Response.json({
            data: [
              { b64_json: outputFormat === "gif" ? "R0lGODlh" : "iVBORw==" },
            ],
          })
        })
        const client = createMediaStudioClient({
          getBaseUrl: () => gateway.url.origin,
          getHeaders: () => Promise.resolve({ "x-api-key": "gateway-key" }),
          fetch: originalFetch,
        })
        const result = await client.createImages("desktop-image", {
          provider,
          mode,
          outputFormat,
          model: "gpt-image-2",
          prompt: "make the sky purple",
          n: 1,
          size: "auto",
          quality: "auto",
          images:
            mode === "edit" ?
              [
                {
                  name: "source.png",
                  type: "image/png",
                  bytes: new Uint8Array([137, 80, 78, 71]),
                },
              ]
            : [],
        })
        expect(result[0]?.url).toBe(
          outputFormat === "gif" ?
            "data:image/gif;base64,R0lGODlh"
          : "data:image/png;base64,iVBORw==",
        )
        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe(
          `https://chatgpt.com/backend-api/codex/images/${mode === "edit" ? "edits" : "generations"}`,
        )
        const headers = new Headers(init?.headers)
        expect(headers.get("content-type")).toBe("application/json")
        expect(headers.get("authorization")).toBe("Bearer codex-access-token")
        expect(headers.get("chatgpt-account-id")).toBe("account-123")
        expect(headers.get("x-api-key")).toBeNull()
        expect(headers.get("originator")).toBe("codex_cli_rs")
        expect(headers.get("version")).toBe(CODEX_CLI_VERSION)
        expect(headers.get("user-agent")).toMatch(codexCliUserAgentPattern)
        expect(upstreamPayload).toEqual({
          model: "gpt-image-2",
          prompt: "make the sky purple",
          n: 1,
          size: "auto",
          quality: "auto",
          ...(mode === "edit" && {
            images: [{ image_url: "data:image/png;base64,iVBORw==" }],
          }),
          ...(outputFormat === "gif" && {
            output_format: "gif",
            frame_count: 9,
            frame_duration_ms: 200,
          }),
        })
      } finally {
        await gateway.stop(true)
      }
    },
  )

  test("forwards a JSON generation request and Codex auth headers", async () => {
    const payload = {
      model: "gpt-image-2",
      prompt: "A small robot watering a plant",
      quality: "high",
      size: "1024x1024",
    }

    const response = await createApp().request(
      "/images/generations?output=base64",
      {
        method: "POST",
        headers: {
          accept: "*/*",
          authorization: "Bearer client-token",
          "content-type": "application/json",
          cookie: "session=test-cookie",
          originator: "codex-tui",
          "user-agent": "codex-tui/test",
          "x-client-header": "kept",
        },
        body: JSON.stringify(payload),
      },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("x-upstream")).toBe("codex")
    expect(await response.json()).toEqual({
      created: 1_784_000_000,
      data: [{ b64_json: "generated-image" }],
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(
      "https://chatgpt.com/backend-api/codex/images/generations?output=base64",
    )
    expect(init?.method).toBe("POST")
    expect((init as StreamingRequestInit | undefined)?.duplex).toBe("half")
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer codex-access-token")
    expect(headers.get("chatgpt-account-id")).toBe("account-123")
    expect(headers.get("accept")).toBe("*/*")
    expect(headers.get("content-type")).toBe("application/json")
    expect(headers.get("cookie")).toBe("session=test-cookie")
    expect(headers.get("originator")).toBe("codex-tui")
    expect(headers.get("user-agent")).toBe("codex-tui/test")
    expect(headers.get("x-client-header")).toBe("kept")
    expect(await new Response(init?.body).json()).toEqual(payload)
  })

  test("rewrites a mapped JSON generation model before forwarding to Codex", async () => {
    modelMappings = {
      "image-model": "gpt-image-2",
    }

    const response = await createApp().request("/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "image-model",
        prompt: "mapped Codex image",
      }),
    })

    expect(response.status).toBe(200)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/generations")
    expect(await new Response(init?.body).json()).toEqual({
      model: "gpt-image-2",
      prompt: "mapped Codex image",
    })
  })

  test("routes a mapped JSON generation model to the enabled xAI provider", async () => {
    codexProviderConfig = null
    modelMappings = {
      "image-model": "xai/grok-imagine-image-2.0",
    }

    const response = await createApp().request(
      "/v1/images/generations?output=base64",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "image-model",
          prompt: "mapped provider image",
        }),
      },
    )

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe("https://api.x.ai/v1/images/generations?output=base64")
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer xai-key")
    expect(headers.has("chatgpt-account-id")).toBe(false)
    expect(await new Response(init?.body).json()).toEqual({
      model: "grok-imagine-image-2.0",
      prompt: "mapped provider image",
      response_format: "b64_json",
    })
  })

  test("returns an error when the mapped provider is unavailable", async () => {
    openrouterProviderConfig = null
    modelMappings = {
      "image-model": "openrouter/black-forest-labs/flux-1.1-pro",
    }

    const response = await createApp().request("/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "image-model",
        prompt: "keep the explicit target",
      }),
    })

    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await response.json()).toMatchObject({
      error: { message: "Provider 'openrouter' not found or disabled" },
    })
  })

  test.each(["/images/edits", "/v1/images/edits", "/codex/v1/images/edits"])(
    "forwards desktop JSON image edits unchanged on %s",
    async (path) => {
      state.verbose = true
      const payload = {
        model: "gpt-image-2",
        prompt: "make the sky purple",
        n: 1,
        size: "auto",
        quality: "auto",
        images: [{ image_url: "data:image/png;base64,cG5n" }],
      }
      const body = JSON.stringify(payload, null, 2)
      const response = await createApp().request(`${path}?output=base64`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-client-request-id": "edit-request",
        },
        body,
      })

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        data: [{ b64_json: "generated-image" }],
      })
      const [url, init] = fetchMock.mock.calls[0] ?? []
      expect(url).toBe(
        "https://chatgpt.com/backend-api/codex/images/edits?output=base64",
      )
      const headers = new Headers(init?.headers)
      expect(headers.get("content-type")).toBe("application/json")
      expect(headers.get("x-client-request-id")).toBe("edit-request")
      expect(await new Response(init?.body).text()).toBe(body)
      expect(debugValues).toEqual([
        {
          contentType: "application/json",
          contentLength: null,
          body: {
            ...payload,
            images: [{ image_url: "[image base64 omitted]" }],
          },
        },
      ])
    },
  )

  test.each(["/v1/images/edits", "/codex/v1/images/edits"])(
    "forwards Codex CLI edits with image data before a late model on %s",
    async (path) => {
      const payload = {
        images: [{ image_url: `data:image/png;base64,${"A".repeat(100_000)}` }],
        prompt: "add a red hat",
        model: "gpt-image-2",
      }
      const body = JSON.stringify(payload)
      expect(body.indexOf('"model"')).toBeGreaterThan(64 * 1024)
      const response = await createApp().request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
      expect(response.status).toBe(200)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe("https://chatgpt.com/backend-api/codex/images/edits")
      const headers = new Headers(init?.headers)
      expect(headers.get("authorization")).toBe("Bearer codex-access-token")
      expect(headers.get("chatgpt-account-id")).toBe("account-123")
      expect(await new Response(init?.body).text()).toBe(body)
      await response.text()
    },
  )

  test.each([
    { requested: "edit-model", mapped: "gpt-image-2", expected: "gpt-image-2" },
    {
      requested: "edit-model",
      mapped: "codex/gpt-image-2",
      expected: "gpt-image-2",
    },
    {
      requested: "codex/gpt-image-2",
      mapped: "codex/gpt-image-2",
      expected: "gpt-image-2",
    },
    { requested: "edit-model", mapped: "gpt-image-1", expected: "gpt-image-1" },
  ])(
    "applies JSON edit model mappings and provider aliases %j",
    async ({ requested, mapped, expected }) => {
      modelMappings = { [requested]: mapped }
      const payload = {
        model: requested,
        prompt: "mapped edit",
        images: [{ image_url: "https://example.com/source.png" }],
        mask: { file_id: "file-mask" },
        stream: true,
      }
      const response = await createApp().request("/v1/images/edits", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(JSON.stringify(payload).length),
        },
        body: JSON.stringify(payload),
      })

      expect(response.status).toBe(200)
      const [url, init] = fetchMock.mock.calls[0] ?? []
      expect(url).toBe("https://chatgpt.com/backend-api/codex/images/edits")
      expect(new Headers(init?.headers).get("content-type")).toBe(
        "application/json",
      )
      expect(new Headers(init?.headers).get("content-length")).toBeNull()
      expect(await new Response(init?.body).json()).toEqual({
        ...payload,
        model: expected,
      })
    },
  )

  test.each(["/v1/images/edits", "/codex/v1/images/edits"])(
    "preserves image ordering, masks and typed JSON options on %s",
    async (path) => {
      const payload = {
        model: "gpt-image-2",
        prompt: "combine images",
        images: [
          { image_url: "data:image/png;base64,Zmlyc3Q=" },
          { image_url: "https://example.com/second.png" },
          { file_id: "file-third" },
        ],
        mask: { image_url: "data:image/png;base64,bWFzaw==" },
        n: 2,
        stream: true,
        partial_images: 1,
        output_compression: 85,
        output_format: "webp",
        input_fidelity: "high",
        response_format: "b64_json",
        background: "transparent",
        safety_identifier: "safety-id",
        user: "user-id",
      }
      const response = await createApp().request(path, {
        method: "POST",
        headers: { "content-type": "Application/JSON; charset=UTF-8" },
        body: JSON.stringify(payload),
      })
      expect(response.status).toBe(200)
      const [, init] = fetchMock.mock.calls[0] ?? []
      expect(await new Response(init?.body).json()).toEqual(payload)
    },
  )

  test("returns an error for an unavailable mapped image edit provider", async () => {
    modelMappings = {
      "edit-model": "unsupported/image-model",
    }
    const payload = {
      model: "edit-model",
      prompt: "mapped provider edit",
      images: [{ image_url: "data:image/png;base64,cG5n" }],
    }
    const response = await createApp().request("/v1/images/edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })

    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await response.json()).toMatchObject({
      error: { message: "Provider 'unsupported' not found or disabled" },
    })
  })

  test("forwards a JSON edit without a model to Codex", async () => {
    const payload = {
      prompt: "no model field",
      images: [{ file_id: "file-image" }],
    }
    const response = await createApp().request("/v1/images/edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    expect(response.status).toBe(200)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/edits")
    expect(await new Response(init?.body).json()).toEqual({
      ...payload,
      model: "gpt-image-2",
    })
  })

  test.each([
    "/images/edits",
    "/v1/images/edits",
    "/codex/images/edits",
    "/codex/v1/images/edits",
  ])("converts multipart image edits to Codex JSON on %s", async (path) => {
    const form = new FormData()
    form.set("model", "gpt-image-2")
    form.set("image[]", new File(["png"], "source.png", { type: "image/png" }))
    const response = await createApp().request(`${path}?output=base64`, {
      method: "POST",
      headers: { "x-client-request-id": "multipart-edit" },
      body: form,
    })
    expect(response.status).toBe(200)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(
      "https://chatgpt.com/backend-api/codex/images/edits?output=base64",
    )
    const headers = new Headers(init?.headers)
    expect(headers.get("content-type")).toBe("application/json")
    expect(headers.get("content-length")).toBeNull()
    expect(headers.get("x-client-request-id")).toBe("multipart-edit")
    expect(await new Response(init?.body).json()).toEqual({
      model: "gpt-image-2",
      images: [{ image_url: "data:image/png;base64,cG5n" }],
    })
    expect(stagedUploads).toHaveLength(1)
    expect(existsSync(stagedUploads[0].directory)).toBe(false)
  })

  test.each(["/v1/images/edits", "/codex/v1/images/edits"])(
    "rejects non-JSON image edit content types on %s",
    async (path) => {
      const response = await createApp().request(path, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "raw-bytes",
      })
      expect(response.status).toBe(415)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([
    "/v1/images/edits",
    "/codex/v1/images/edits",
    "/xai/v1/images/edits",
    "/github-copilot/v1/images/edits",
    "/openrouter/v1/images/edits",
    "/v1/images/generations",
    "/codex/v1/images/generations",
    "/xai/v1/images/generations",
    "/github-copilot/v1/images/generations",
    "/openrouter/v1/images/generations",
  ])("rejects invalid image JSON locally on %s", async (path) => {
    for (const body of ["not-json", "null", "[]", '{"model":3}', ""]) {
      const response = await createApp().request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: { type: "invalid_request_error" },
      })
      expect(fetchMock).not.toHaveBeenCalled()
    }
  })

  test("reports edit request body read failures", async () => {
    const request = new Request("http://localhost/v1/images/edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          controller.error(new Error("upload interrupted"))
        },
      }),
      duplex: "half",
    } as StreamingRequestInit)
    const response = await createApp().request(request)
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({
      error: { message: "upload interrupted" },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test.each(
    [
      "/v1/images/edits",
      "/codex/v1/images/edits",
      "/xai/v1/images/edits",
      "/github-copilot/v1/images/edits",
      "/openrouter/v1/images/edits",
    ].flatMap((path) => [
      { path, wrapped: false },
      { path, wrapped: true },
    ]),
  )(
    "returns 400 for a malformed streaming body on $path (Node wrapper: $wrapped)",
    async ({ path, wrapped }) => {
      const originalGithubToken = state.githubToken
      state.githubToken = "github-image-token"
      fetchMock.mockImplementationOnce(async (_url, init) => {
        try {
          await new Response(init?.body).text()
        } catch (error) {
          if (wrapped) throw new TypeError("fetch failed", { cause: error })
          throw error
        }
        return Response.json({ data: [] })
      })
      try {
        const response = await createApp().request(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              const encoder = new TextEncoder()
              controller.enqueue(
                encoder.encode('{"model":"gpt-image-2","images":["'),
              )
              controller.enqueue(encoder.encode("A".repeat(100000)))
              controller.enqueue(encoder.encode('"]'))
              controller.close()
            },
          }),
          duplex: "half",
        } as StreamingRequestInit)
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({
          error: { type: "invalid_request_error" },
        })
        expect(fetchMock).toHaveBeenCalledTimes(1)
      } finally {
        state.githubToken = originalGithubToken
      }
    },
  )

  test.each(["/v1/images/edits", "/codex/v1/images/edits"])(
    "preserves Codex JSON edit errors on %s",
    async (path) => {
      fetchMock.mockResolvedValueOnce(
        Response.json({ detail: "Invalid image reference" }, { status: 400 }),
      )
      const response = await createApp().request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-image-2",
          prompt: "edit",
          images: [],
        }),
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        detail: "Invalid image reference",
      })
    },
  )

  test.each(["/v1/images/edits", "/codex/v1/images/edits"])(
    "reports Codex edit network failures on %s",
    async (path) => {
      fetchMock.mockRejectedValueOnce(new Error("Codex unavailable"))
      const response = await createApp().request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
      expect(response.status).toBe(500)
      expect(await response.json()).toMatchObject({
        error: { message: "Codex unavailable" },
      })
    },
  )

  test("rejects non-UTF8 generation bytes before forwarding", async () => {
    const body = new Uint8Array([0xff, 0x00, 0x7b, 0x7d])

    const response = await createApp().request("/v1/images/generations", {
      method: "POST",
      body,
    })

    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("rejects JSON-shaped generation bodies with invalid UTF-8", async () => {
    modelMappings = {
      "image-model": "gpt-image-2",
    }
    const encoder = new TextEncoder()
    const body = new Uint8Array([
      ...encoder.encode('{"model":"image-model","prompt":"'),
      0xff,
      ...encoder.encode('"}'),
    ])

    const response = await createApp().request("/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })

    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("keeps the JSON default when rebuilding a headerless generation", async () => {
    const body = new TextEncoder().encode(
      JSON.stringify({ model: "gpt-image-2", prompt: "headerless JSON" }),
    )

    const response = await createApp().request("/v1/images/generations", {
      method: "POST",
      body,
    })

    expect(response.status).toBe(200)
    const [, init] = fetchMock.mock.calls[0] ?? []
    const headers = new Headers(init?.headers)
    expect(headers.get("content-type")).toBe("application/json")
    expect(await new Response(init?.body).json()).toEqual({
      model: "gpt-image-2",
      prompt: "headerless JSON",
    })
  })

  test("adds JSON defaults when request headers are absent", async () => {
    await forwardCodexImages(
      new Request("http://localhost/images/generations", {
        method: "POST",
        body: new Uint8Array([123, 125]),
      }),
      "generations",
    )

    const [, init] = fetchMock.mock.calls[0] ?? []
    const headers = new Headers(init?.headers)
    expect(headers.get("accept")).toBe("application/json")
    expect(headers.get("content-type")).toBe("application/json")
  })

  test("does not label an edit request as JSON when content type is absent", async () => {
    await forwardCodexImages(
      new Request("http://localhost/images/edits", {
        method: "POST",
        body: new Uint8Array([1, 2, 3]),
      }),
      "edits",
    )

    const [, init] = fetchMock.mock.calls[0] ?? []
    expect(new Headers(init?.headers).has("content-type")).toBe(false)
  })

  test("logs only the generation request body when debug logging is enabled", async () => {
    state.verbose = true
    const payload = { prompt: "debug body" }

    const response = await createApp().request("/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })

    const [, init] = fetchMock.mock.calls[0] ?? []
    await new Response(init?.body).text()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      created: 1_784_000_000,
      data: [{ b64_json: "generated-image" }],
    })
    expect(debugJsonAsyncMock).toHaveBeenCalledTimes(1)
    expect(debugJsonAsyncMock.mock.calls[0]?.[1]).toBe(
      "images.generations.codex.request",
    )
    expect(debugValues).toEqual([
      {
        contentType: "application/json",
        contentLength: null,
        body: { ...payload, model: "gpt-image-2" },
      },
    ])
  })

  test("does not expose image endpoints over GET", async () => {
    const response = await createApp().request("/images/generations")

    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("returns 404 when all image providers are unavailable", async () => {
    codexProviderConfig = null
    xaiProviderConfig = null

    const response = await createApp().request("/images/edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: {
        message: "No enabled image provider is available",
        type: "invalid_request_error",
      },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("supports the provider-scoped images generations route", async () => {
    const payload = { prompt: "provider path" }

    const response = await createApp().request(
      "/codex/v1/images/generations?output=base64",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
    )

    expect(response.status).toBe(200)
    const [url] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(
      "https://chatgpt.com/backend-api/codex/images/generations?output=base64",
    )
  })

  test("returns 404 when the provider-scoped Codex provider is disabled", async () => {
    codexProviderConfig = null
    const response = await createApp().request("/codex/v1/images/edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: {
        message: "Provider 'codex' not found or disabled",
        type: "invalid_request_error",
      },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("proxies non-codex providers on the provider-scoped images route", async () => {
    const payload = { prompt: "generic provider image" }

    const response = await createApp().request(
      "/openrouter/v1/images/generations?output=base64",
      {
        method: "POST",
        headers: {
          accept: "*/*",
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      },
    )

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(
      "https://openrouter.example/v1/images/generations?output=base64",
    )
    expect(init?.method).toBe("POST")
    expect((init as StreamingRequestInit | undefined)?.duplex).toBe("half")
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer openrouter-key")
    expect(headers.get("content-type")).toBe("application/json")
    expect(await new Response(init?.body).json()).toEqual(payload)
  })

  test("preserves multipart content-type for non-codex provider image edits", async () => {
    const formData = new FormData()
    formData.set("model", "gpt-image-2")
    formData.set("prompt", "generic edit")
    formData.set(
      "image",
      new Blob(["source-image-bytes"], { type: "image/png" }),
      "source.png",
    )

    const response = await createApp().request("/openrouter/v1/images/edits", {
      method: "POST",
      body: formData,
    })

    expect(response.status).toBe(200)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe("https://openrouter.example/v1/images/edits")
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer openrouter-key")
    expect(headers.get("content-type")).toStartWith(
      "multipart/form-data; boundary=",
    )
  })
})

test("server registers unversioned, v1, and provider Codex media routes", () => {
  const postPaths = new Set(
    server.routes
      .filter((route) => route.method === "POST")
      .map((route) => route.path),
  )

  const expectedPaths = [
    "/alpha/search",
    "/v1/alpha/search",
    "/images/generations",
    "/images/edits",
    "/v1/images/generations",
    "/v1/images/edits",
    "/:provider/v1/alpha/search",
    "/:provider/v1/images/generations",
    "/:provider/v1/images/edits",
    "/:provider/v1/responses",
  ]
  for (const path of expectedPaths) {
    expect(postPaths.has(path)).toBe(true)
  }
})

describe("multipart image edit routing", () => {
  function editForm(model?: string) {
    const form = new FormData()
    if (model !== undefined) form.set("model", model)
    form.set("prompt", "make it blue")
    form.set("image", new File(["source"], "source.png", { type: "image/png" }))
    return form
  }

  test.each([
    {
      path: "/v1/images/edits",
      model: "gpt-image-2",
      upstream: "https://chatgpt.com/backend-api/codex/images/edits",
    },
    {
      path: "/xai/v1/images/edits",
      model: "grok-imagine-image-2.0",
      upstream: "https://api.x.ai/v1/images/edits",
    },
  ])(
    "accepts multipart uploads over HTTP on $path",
    async ({ path, model, upstream }) => {
      const app = createApp()
      const gateway = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: app.fetch,
      })
      try {
        const response = await originalFetch(
          `http://127.0.0.1:${gateway.port}${path}`,
          { method: "POST", body: editForm(model) },
        )
        expect(response.status).toBe(200)
        await response.arrayBuffer()
        const [url, init] = fetchMock.mock.calls[0] ?? []
        expect(url).toBe(upstream)
        expect(new Headers(init?.headers).get("content-type")).toBe(
          "application/json",
        )
        expect(await new Response(init?.body).json()).toMatchObject({
          model,
          prompt: "make it blue",
        })
        expect(stagedUploads).toHaveLength(1)
        expect(existsSync(stagedUploads[0].directory)).toBe(false)
      } finally {
        await gateway.stop(true)
      }
    },
  )

  test.each([
    {
      requested: "image-model",
      mapped: "gpt-image-2",
      expected: "gpt-image-2",
      provider: "codex",
    },
    {
      requested: "image-model",
      mapped: "codex/gpt-image-2",
      expected: "gpt-image-2",
      provider: "codex",
    },
    {
      requested: "codex/gpt-image-2",
      mapped: "codex/gpt-image-2",
      expected: "gpt-image-2",
      provider: "codex",
    },
    {
      requested: "image-model",
      mapped: "codex/future-image-model",
      expected: "future-image-model",
      provider: "codex",
    },
    {
      requested: "image-model",
      mapped: "xai/grok-imagine-image-2.0",
      expected: "grok-imagine-image-2.0",
      provider: "xai",
    },
    {
      requested: "xai/grok-imagine-image-2.0",
      mapped: "xai/grok-imagine-image-2.0",
      expected: "grok-imagine-image-2.0",
      provider: "xai",
    },
  ])(
    "routes multipart model mappings $mapped to $provider",
    async ({ requested, mapped, expected, provider }) => {
      modelMappings = { [requested]: mapped }
      const response = await createApp().request("/v1/images/edits", {
        method: "POST",
        body: editForm(requested),
      })
      expect(response.status).toBe(200)
      const [url, init] = fetchMock.mock.calls[0] ?? []
      expect(url).toBe(
        provider === "codex" ?
          "https://chatgpt.com/backend-api/codex/images/edits"
        : "https://api.x.ai/v1/images/edits",
      )
      const payload: unknown = await new Response(init?.body).json()
      expect(payload).toEqual(
        provider === "codex" ?
          {
            model: expected,
            prompt: "make it blue",
            images: [{ image_url: "data:image/png;base64,c291cmNl" }],
          }
        : {
            model: expected,
            prompt: "make it blue",
            image: { type: "image_url", url: "data:image/png;base64,c291cmNl" },
            response_format: "b64_json",
          },
      )
      expect(stagedUploads).toHaveLength(1)
      expect(existsSync(stagedUploads[0].directory)).toBe(false)
    },
  )

  test("forwards multipart without a model to Codex JSON", async () => {
    const response = await createApp().request("/v1/images/edits", {
      method: "POST",
      body: editForm(),
    })
    expect(response.status).toBe(200)
    const [, init] = fetchMock.mock.calls[0] ?? []
    expect(await new Response(init?.body).json()).toEqual({
      model: "gpt-image-2",
      prompt: "make it blue",
      images: [{ image_url: "data:image/png;base64,c291cmNl" }],
    })
  })

  test("rejects unavailable multipart targets and cleans up the upload", async () => {
    modelMappings = { "image-model": "unsupported/image-model" }
    const response = await createApp().request("/v1/images/edits", {
      method: "POST",
      body: editForm("image-model"),
    })
    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await response.json()).toMatchObject({
      error: { message: "Provider 'unsupported' not found or disabled" },
    })
    expect(existsSync(stagedUploads[0].directory)).toBe(false)
  })

  test.each(["/xai/images/edits", "/xai/v1/images/edits"])(
    "converts provider-scoped multipart xAI edits on %s",
    async (path) => {
      const form = editForm("grok-imagine-image-2.0")
      form.append("image[]", "https://example.com/second.png")
      const response = await createApp().request(`${path}?client=test`, {
        method: "POST",
        body: form,
      })
      expect(response.status).toBe(200)
      const [url, init] = fetchMock.mock.calls[0] ?? []
      expect(url).toBe("https://api.x.ai/v1/images/edits?client=test")
      const headers = new Headers(init?.headers)
      expect(headers.get("authorization")).toBe("Bearer xai-key")
      expect(headers.get("content-type")).toBe("application/json")
      expect(await new Response(init?.body).json()).toEqual({
        model: "grok-imagine-image-2.0",
        prompt: "make it blue",
        response_format: "b64_json",
        images: [
          { type: "image_url", url: "data:image/png;base64,c291cmNl" },
          { type: "image_url", url: "https://example.com/second.png" },
        ],
      })
      expect(existsSync(stagedUploads[0].directory)).toBe(false)
    },
  )

  test("preserves native provider-scoped xAI JSON unchanged", async () => {
    const body = JSON.stringify(
      {
        model: "grok-imagine-image-2.0",
        prompt: "edit",
        image: { type: "image_url", url: "https://example.com/source.png" },
        response_format: "url",
        custom: "value",
      },
      null,
      2,
    )
    const response = await createApp().request("/xai/v1/images/edits", {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    })
    expect(response.status).toBe(200)
    const [, init] = fetchMock.mock.calls[0] ?? []
    expect(await new Response(init?.body).text()).toBe(body)
    expect(stagedUploads).toHaveLength(0)
  })

  test.each(["mapped", "scoped"])(
    "rejects multipart masks for %s xAI edits",
    async (mode) => {
      if (mode === "mapped")
        modelMappings = {
          "grok-imagine-image-2.0": "xai/grok-imagine-image-2.0",
        }
      const form = editForm("grok-imagine-image-2.0")
      form.set("mask", new File(["mask"], "mask.png", { type: "image/png" }))
      const response = await createApp().request(
        mode === "scoped" ? "/xai/v1/images/edits" : "/v1/images/edits",
        { method: "POST", body: form },
      )
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: {
          type: "invalid_request_error",
          message: "xAI image edits do not support mask",
        },
      })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(existsSync(stagedUploads[0].directory)).toBe(false)
    },
  )

  test.each([
    "/v1/images/edits",
    "/codex/v1/images/edits",
    "/xai/v1/images/edits",
    "/openrouter/v1/images/edits",
  ])(
    "rejects oversized and malformed multipart uploads on %s",
    async (path) => {
      multipartEditDependencies.stageMultipartBodyToDisk = (
        body,
        type,
        _limits,
        signal,
      ) => originalStageMultipart(body, type, { maxBodySizeBytes: 16 }, signal)
      let response = await createApp().request(path, {
        method: "POST",
        body: editForm("gpt-image-2"),
      })
      expect(response.status).toBe(413)
      expect(await response.json()).toMatchObject({
        error: { type: "invalid_request_error" },
      })
      multipartEditDependencies.stageMultipartBodyToDisk =
        originalStageMultipart
      response = await createApp().request(path, {
        method: "POST",
        body: "broken",
        headers: { "content-type": "multipart/form-data" },
      })
      expect(response.status).toBe(400)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test("cleans staged provider uploads when forwarding fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("upstream failed"))
    const response = await createApp().request("/openrouter/v1/images/edits", {
      method: "POST",
      body: editForm("my-image"),
    })
    expect(response.status).toBe(500)
    expect(stagedUploads).toHaveLength(1)
    expect(existsSync(stagedUploads[0].directory)).toBe(false)
  })

  test("cancels the Codex upstream request after multipart conversion", async () => {
    const controller = new AbortController()
    let upstreamSignal: AbortSignal | null | undefined
    fetchMock.mockImplementationOnce((_url, init) => {
      expect(existsSync(stagedUploads[0].directory)).toBe(false)
      upstreamSignal = init?.signal
      const reason = new Error("edit cancelled")
      reason.name = "AbortError"
      controller.abort(reason)
      return Promise.reject(reason)
    })
    const response = await createApp().request(
      new Request("http://localhost/v1/images/edits", {
        method: "POST",
        body: editForm("gpt-image-2"),
        signal: controller.signal,
      }),
    )
    expect(response.status).toBe(499)
    expect(upstreamSignal?.aborted).toBe(true)
  })
})

describe("xAI image routes", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  )

  test.each([
    { operation: "generations", imageCount: 0, mapped: false },
    { operation: "generations", imageCount: 0, mapped: true },
    { operation: "edits", imageCount: 1, mapped: false },
    { operation: "edits", imageCount: 1, mapped: true },
    { operation: "edits", imageCount: 2, mapped: false },
    { operation: "edits", imageCount: 2, mapped: true },
  ] as const)(
    "translates OpenAI JSON options for an xAI model alias: %j",
    async ({ operation, imageCount, mapped }) => {
      const alias = "xai/grok-imagine-image-2.0"
      if (mapped) modelMappings = { "image-model": alias }
      const images = [
        { image_url: "data:image/png;base64," + png.toString("base64") },
        { image_url: "https://example.com/second.png" },
      ].slice(0, imageCount)
      const response = await createApp().request(
        `/v1/images/${operation}?client=desktop`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: mapped ? "image-model" : alias,
            prompt: "make it blue",
            n: 2,
            size: "1536x1024",
            quality: "high",
            ...(imageCount ? { images } : {}),
          }),
        },
      )
      expect(response.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0] ?? []
      expect(url).toBe(`https://api.x.ai/v1/images/${operation}?client=desktop`)
      const headers = new Headers(init?.headers)
      expect(headers.get("authorization")).toBe("Bearer xai-key")
      expect(headers.get("content-type")).toBe("application/json")
      expect(await new Response(init?.body).json()).toEqual({
        model: "grok-imagine-image-2.0",
        prompt: "make it blue",
        n: 2,
        aspect_ratio: "3:2",
        resolution: "2k",
        quality: "medium",
        response_format: "b64_json",
        ...(imageCount === 1 ?
          { image: { type: "image_url", url: images[0].image_url } }
        : imageCount > 1 ?
          {
            images: images.map((image) => ({
              type: "image_url",
              url: image.image_url,
            })),
          }
        : {}),
      })
      expect(await response.json()).toMatchObject({
        data: [{ b64_json: "generated-image" }],
      })
    },
  )

  test("sends desktop default xAI image edits through an HTTP gateway", async () => {
    const gateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createApp().fetch,
    })
    try {
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({ data: [{ b64_json: png.toString("base64") }] }),
        ),
      )
      const client = createMediaStudioClient({
        getBaseUrl: () => gateway.url.origin,
        getHeaders: () => Promise.resolve({ "x-api-key": "gateway-key" }),
        fetch: originalFetch,
      })
      const result = await client.createImages("desktop-xai-edit", {
        provider: "default",
        mode: "edit",
        model: "xai/grok-imagine-image-2.0",
        prompt: "make it blue",
        n: 1,
        size: "1024x1024",
        quality: "high",
        images: [{ name: "source.png", type: "image/png", bytes: png }],
      })
      expect(result[0]?.url).toBe(
        "data:image/png;base64," + png.toString("base64"),
      )
      const [url, init] = fetchMock.mock.calls[0] ?? []
      expect(url).toBe("https://api.x.ai/v1/images/edits")
      expect(new Headers(init?.headers).get("x-api-key")).toBeNull()
      expect(await new Response(init?.body).json()).toEqual({
        model: "grok-imagine-image-2.0",
        prompt: "make it blue",
        n: 1,
        aspect_ratio: "1:1",
        resolution: "1k",
        quality: "medium",
        response_format: "b64_json",
        image: {
          type: "image_url",
          url: "data:image/png;base64," + png.toString("base64"),
        },
      })
    } finally {
      await gateway.stop(true)
    }
  })

  test.each(["generations", "edits"] as const)(
    "normalizes URL-only output for an xAI model alias on %s",
    async (operation) => {
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({ data: [{ url: "https://imgen.x.ai/output.png" }] }),
        ),
      )
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(
          new Response(png, { headers: { "content-type": "image/png" } }),
        ),
      )
      const response = await createApp().request(`/v1/images/${operation}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "xai/grok-imagine-image-2.0",
          prompt: "make it blue",
          ...(operation === "edits" ?
            { image: "https://example.com/source.png" }
          : {}),
        }),
      })
      expect(response.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(await response.json()).toMatchObject({
        data: [{ b64_json: png.toString("base64") }],
      })
      const [url, init] = fetchMock.mock.calls[1] ?? []
      expect(url).toBe("https://imgen.x.ai/output.png")
      expect(new Headers(init?.headers).get("authorization")).toBeNull()
    },
  )

  test.each([
    {
      operation: "generations",
      options: { n: 0 },
      message: "n must be an integer from 1 to 10",
    },
    {
      operation: "edits",
      options: {
        image: "https://example.com/source.png",
        mask: "https://example.com/mask.png",
      },
      message: "xAI image edits do not support mask",
    },
  ])(
    "validates OpenAI JSON requests to an xAI model alias: %j",
    async ({ operation, options, message }) => {
      const response = await createApp().request(`/v1/images/${operation}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "xai/grok-imagine-image-2.0",
          prompt: "make it blue",
          ...options,
        }),
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: { type: "invalid_request_error", message },
      })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([
    { operation: "generations", option: "n" },
    { operation: "generations", option: "response_format" },
    { operation: "edits", option: "n" },
    { operation: "edits", option: "response_format" },
  ] as const)(
    "treats nullable image options as omitted: %j",
    async ({ operation, option }) => {
      modelMappings = { "image-model": "xai/grok-imagine-image-2.0" }
      const imageUrl = "https://example.com/source.png"
      const response = await createApp().request(`/v1/images/${operation}`, {
        body: JSON.stringify({
          model: "image-model",
          prompt: "ok",
          [option]: null,
          ...(operation === "edits" ? { image: imageUrl } : {}),
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0] ?? []
      expect(url).toBe(`https://api.x.ai/v1/images/${operation}`)
      expect(await new Response(init?.body).json()).toEqual({
        model: "grok-imagine-image-2.0",
        prompt: "ok",
        response_format: "b64_json",
        ...(operation === "edits" ?
          { image: { type: "image_url", url: imageUrl } }
        : {}),
      })
      expect(await response.json()).toMatchObject({
        data: [{ b64_json: "generated-image" }],
      })
    },
  )

  test("keeps requested URL output without a second upstream request", async () => {
    modelMappings = { "image-model": "xai/grok-imagine-image-2.0" }
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({
          created: null,
          data: [{ url: "https://imgen.x.ai/output.png" }],
        }),
      ),
    )
    const response = await createApp().request("/v1/images/generations", {
      body: JSON.stringify({
        model: "image-model",
        prompt: "ok",
        response_format: "url",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await response.json()).toMatchObject({
      data: [{ url: "https://imgen.x.ai/output.png" }],
    })
  })

  test("normalizes URL-only edit output to base64 and strips upstream credentials from the download", async () => {
    modelMappings = { "image-model": "xai/grok-imagine-image-2.0" }
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({ data: [{ url: "https://imgen.x.ai/output.png" }] }),
      ),
    )
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(png, { headers: { "content-type": "image/png" } }),
      ),
    )
    const response = await createApp().request("/v1/images/edits", {
      body: JSON.stringify({
        model: "image-model",
        images: [
          { image_url: "data:image/png;base64," + png.toString("base64") },
        ],
        prompt: "ok",
      }),
      headers: {
        authorization: "Bearer client-token",
        "content-type": "application/json",
      },
      method: "POST",
    })
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[1] ?? []
    expect(url).toBe("https://imgen.x.ai/output.png")
    expect(new Headers(init?.headers).has("authorization")).toBe(false)
    const [, editInit] = fetchMock.mock.calls[0] ?? []
    expect(await new Response(editInit?.body).json()).toMatchObject({
      image: {
        type: "image_url",
        url: "data:image/png;base64," + png.toString("base64"),
      },
      model: "grok-imagine-image-2.0",
    })
    expect(await response.json()).toMatchObject({
      data: [{ b64_json: png.toString("base64") }],
    })
  })

  test("returns 502 when a requested base64 image cannot be retrieved", async () => {
    modelMappings = { "image-model": "xai/grok-imagine-image-2.0" }
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json({ data: [{ url: "https://imgen.x.ai/output.png" }] }),
      ),
    )
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(new Response(null, { status: 404 })),
    )
    const response = await createApp().request("/v1/images/generations", {
      body: JSON.stringify({ model: "image-model", prompt: "ok" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({
      error: { type: "upstream_error" },
    })
  })

  test("propagates cancellation to provider image generation", async () => {
    const controller = new AbortController()
    let upstreamSignal: AbortSignal | null | undefined
    modelMappings = { "image-model": "xai/grok-imagine-image-2.0" }
    fetchMock.mockImplementationOnce((_url, init) => {
      upstreamSignal = init?.signal
      const reason = new Error("The operation was aborted")
      reason.name = "AbortError"
      controller.abort(reason)
      return Promise.reject(reason)
    })
    const response = await createApp().request(
      new Request("http://localhost/v1/images/generations", {
        body: JSON.stringify({ model: "image-model", prompt: "ok" }),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: controller.signal,
      }),
    )
    expect(response.status).toBe(499)
    expect(upstreamSignal?.aborted).toBe(true)
  })

  test("translates generation to the mapped xAI model", async () => {
    modelMappings = { "image-model": "xai/grok-imagine-image-2.0" }
    xaiProviderConfig = {
      ...xaiProviderConfig!,
      baseUrl: "https://cli-chat-proxy.grok.com",
    }

    const response = await createApp().request(
      "/v1/images/generations?output=base64",
      {
        method: "POST",
        headers: {
          authorization: "Bearer client-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "image-model",
          background: "transparent",
          prompt: "a red apple",
          quality: "high",
          size: "1024x1024",
        }),
      },
    )

    expect(response.status).toBe(200)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe(
      "https://cli-chat-proxy.grok.com/v1/images/generations?output=base64",
    )
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer xai-key")
    expect(headers.get("content-type")).toBe("application/json")
    expect(await new Response(init?.body).json()).toEqual({
      aspect_ratio: "1:1",
      model: "grok-imagine-image-2.0",
      prompt: "a red apple",
      quality: "medium",
      resolution: "1k",
      response_format: "b64_json",
    })
  })

  test("returns 404 when the xAI provider is not configured", async () => {
    xaiProviderConfig = null
    modelMappings = { "image-model": "xai/grok-imagine-image-2.0" }

    const response = await createApp().request("/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "image-model", prompt: "a red apple" }),
    })

    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("translates a JSON edit into the mapped xAI protocol", async () => {
    modelMappings = { "image-model": "xai/grok-imagine-image" }
    const imageUrl = "data:image/png;base64," + png.toString("base64")
    const response = await createApp().request("/v1/images/edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "image-model",
        prompt: "make it blue",
        images: [{ image_url: imageUrl }],
      }),
    })
    expect(response.status).toBe(200)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe("https://api.x.ai/v1/images/edits")
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer xai-key")
    expect(headers.get("content-type")).toBe("application/json")
    expect(await new Response(init?.body).json()).toEqual({
      image: { type: "image_url", url: imageUrl },
      model: "grok-imagine-image",
      prompt: "make it blue",
      response_format: "b64_json",
    })
  })

  test("converts multipart edits through an xAI model mapping", async () => {
    modelMappings = { "image-model": "xai/grok-imagine-image" }
    const form = new FormData()
    form.set("prompt", "edit this image")
    form.set("model", "image-model")
    form.set("image", "https://example.com/source.png")
    const response = await createApp().request("/v1/images/edits", {
      method: "POST",
      body: form,
    })
    expect(response.status).toBe(200)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe("https://api.x.ai/v1/images/edits")
    expect(await new Response(init?.body).json()).toEqual({
      model: "grok-imagine-image",
      prompt: "edit this image",
      image: { type: "image_url", url: "https://example.com/source.png" },
      response_format: "b64_json",
    })
  })

  test("translates a JSON edit and rejects a mask", async () => {
    modelMappings = { "image-model": "xai/grok-imagine-image-2.0" }

    const jsonResponse = await createApp().request("/images/edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "image-model",
        image: { url: "https://example.com/cat.png" },
        prompt: "paint it",
      }),
    })
    expect(jsonResponse.status).toBe(200)
    const [, jsonInit] = fetchMock.mock.calls[0] ?? []
    expect(await new Response(jsonInit?.body).json()).toEqual({
      image: { type: "image_url", url: "https://example.com/cat.png" },
      model: "grok-imagine-image-2.0",
      prompt: "paint it",
      response_format: "b64_json",
    })

    fetchMock.mockClear()
    const maskResponse = await createApp().request("/v1/images/edits", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "image-model",
        prompt: "cut it",
        images: [{ image_url: "https://example.com/cat.png" }],
        mask: { image_url: "https://example.com/mask.png" },
      }),
    })
    expect(maskResponse.status).toBe(400)
    expect(await maskResponse.json()).toEqual({
      error: {
        message: "xAI image edits do not support mask",
        type: "invalid_request_error",
      },
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

import { describe, expect, spyOn, test } from "bun:test"
import consola from "consola"
import type { Dispatcher } from "undici"

import {
  createProxyEnvDispatcher,
  initProxyFromEnv,
  type ProxyEnvDispatcher,
  type ProxyTargetDispatcher,
} from "~/lib/http/proxy"

interface FakeAgent extends ProxyTargetDispatcher {
  dispatched: Array<Dispatcher.DispatchOptions>
  closeCount: number
  destroyErrors: Array<Error | null>
}

const noopLog = Object.assign(() => {}, { raw: () => {} })

function createFakeAgent(overrides?: {
  onClose?: () => Promise<void>
  onDestroy?: (err: Error | null) => Promise<void>
}): FakeAgent {
  const agent: FakeAgent = {
    dispatched: [],
    closeCount: 0,
    destroyErrors: [],
    dispatch(options) {
      agent.dispatched.push(options)
      return true
    },
    close() {
      agent.closeCount += 1
      return overrides?.onClose ? overrides.onClose() : Promise.resolve()
    },
    destroy(err) {
      agent.destroyErrors.push(err)
      return overrides?.onDestroy ? overrides.onDestroy(err) : Promise.resolve()
    },
  }
  return agent
}

const dummyHandler = {} as Dispatcher.DispatchHandler

describe("createProxyEnvDispatcher", () => {
  test("routes direct when no proxy is configured and caches proxy agents per URL", () => {
    const debugSpy = spyOn(consola, "debug").mockImplementation(noopLog)
    const direct = createFakeAgent()
    const createdProxies = new Map<string, FakeAgent>()
    const createdOrder: Array<string> = []

    try {
      const dispatcher = createProxyEnvDispatcher({
        createDirectAgent: () => direct,
        createProxyAgent: (proxyUrl) => {
          createdOrder.push(proxyUrl)
          const agent = createFakeAgent()
          createdProxies.set(proxyUrl, agent)
          return agent
        },
        resolveProxyForUrl: (url) => {
          if (url.startsWith("https://direct.example")) return ""
          if (url.startsWith("https://proxied.example")) {
            return "http://user:secret@proxy-a.local:8080"
          }
          if (url.startsWith("https://raw-proxy.example")) {
            return "not a valid url"
          }
          return undefined
        },
      })

      dispatcher.dispatch(
        { origin: "https://direct.example", path: "/v1", method: "GET" },
        dummyHandler,
      )
      dispatcher.dispatch(
        {
          origin: new URL("https://proxied.example"),
          path: "/a",
          method: "POST",
        },
        dummyHandler,
      )
      dispatcher.dispatch(
        { origin: "https://proxied.example", path: "/b", method: "POST" },
        dummyHandler,
      )
      dispatcher.dispatch(
        { origin: "https://raw-proxy.example", path: "/c", method: "GET" },
        dummyHandler,
      )

      expect(direct.dispatched).toHaveLength(1)
      expect(createdOrder).toEqual([
        "http://user:secret@proxy-a.local:8080",
        "not a valid url",
      ])
      expect(
        createdProxies.get("http://user:secret@proxy-a.local:8080")?.dispatched,
      ).toHaveLength(2)
      expect(createdProxies.get("not a valid url")?.dispatched).toHaveLength(1)

      const debugMessages = debugSpy.mock.calls.map((call) => String(call[0]))
      expect(debugMessages).toContain(
        "HTTP proxy route: proxied.example via http://proxy-a.local:8080",
      )
      expect(debugMessages.some((msg) => msg.includes("secret"))).toBe(false)
      expect(debugMessages).toContain(
        "HTTP proxy route: raw-proxy.example via not a valid url",
      )
    } finally {
      debugSpy.mockRestore()
    }
  })

  test("falls back to direct agent when origin or proxy lookup throws", () => {
    const direct = createFakeAgent()
    const dispatcher = createProxyEnvDispatcher({
      createDirectAgent: () => direct,
      resolveProxyForUrl: () => {
        throw new Error("lookup failed")
      },
    })

    dispatcher.dispatch(
      { origin: "not-a-valid-origin", path: "/", method: "GET" },
      dummyHandler,
    )
    dispatcher.dispatch(
      { origin: "https://example.com", path: "/", method: "GET" },
      dummyHandler,
    )

    expect(direct.dispatched).toHaveLength(2)
  })

  test("close() closes direct and all cached proxy agents and clears the cache", async () => {
    const direct = createFakeAgent()
    const created: Array<FakeAgent> = []
    const dispatcher = createProxyEnvDispatcher({
      createDirectAgent: () => direct,
      createProxyAgent: () => {
        const agent = createFakeAgent()
        created.push(agent)
        return agent
      },
      resolveProxyForUrl: (url) =>
        url.includes("one.example") ?
          "http://proxy1.local:8080"
        : "http://proxy2.local:8080",
    })

    dispatcher.dispatch(
      { origin: "https://one.example", path: "/", method: "GET" },
      dummyHandler,
    )
    dispatcher.dispatch(
      { origin: "https://two.example", path: "/", method: "GET" },
      dummyHandler,
    )
    expect(created).toHaveLength(2)

    await dispatcher.close()

    expect(direct.closeCount).toBe(1)
    expect(created[0]?.closeCount).toBe(1)
    expect(created[1]?.closeCount).toBe(1)

    // Subsequent dispatch recreates a fresh ProxyAgent because the map was cleared.
    dispatcher.dispatch(
      { origin: "https://one.example", path: "/", method: "GET" },
      dummyHandler,
    )
    expect(created).toHaveLength(3)
  })

  test("destroy() destroys direct and all cached proxy agents even if one rejects", async () => {
    const direct = createFakeAgent()
    const failingClose = new Error("proxy destroy boom")
    const firstProxy = createFakeAgent({
      onDestroy: () => Promise.reject(failingClose),
    })
    const secondProxy = createFakeAgent()
    let proxyIndex = 0
    const dispatcher = createProxyEnvDispatcher({
      createDirectAgent: () => direct,
      createProxyAgent: () => (proxyIndex++ === 0 ? firstProxy : secondProxy),
      resolveProxyForUrl: (url) =>
        url.includes("a.example") ?
          "http://proxy-a.local:8080"
        : "http://proxy-b.local:8080",
    })

    dispatcher.dispatch(
      { origin: "https://a.example", path: "/", method: "GET" },
      dummyHandler,
    )
    dispatcher.dispatch(
      { origin: "https://b.example", path: "/", method: "GET" },
      dummyHandler,
    )

    const shutdownError = new Error("shutting down")
    const caught = await dispatcher
      .destroy(shutdownError)
      .then(() => null)
      .catch((error: unknown) => error)
    expect(caught).toBe(failingClose)

    expect(direct.destroyErrors).toEqual([shutdownError])
    expect(firstProxy.destroyErrors).toEqual([shutdownError])
    expect(secondProxy.destroyErrors).toEqual([shutdownError])

    // Default null argument when destroy() is called without an error.
    await dispatcher.destroy()
    expect(direct.destroyErrors).toEqual([shutdownError, null])
  })

  test("default factories resolve proxy env and close cleanly", async () => {
    const direct = createFakeAgent()
    const dispatcher = createProxyEnvDispatcher({
      createDirectAgent: () => direct,
    })
    const prevHttp = process.env.http_proxy
    const prevHttps = process.env.https_proxy
    const prevUpperHttp = process.env.HTTP_PROXY
    const prevUpperHttps = process.env.HTTPS_PROXY
    const prevAll = process.env.all_proxy
    const prevUpperAll = process.env.ALL_PROXY
    delete process.env.http_proxy
    delete process.env.https_proxy
    delete process.env.HTTP_PROXY
    delete process.env.HTTPS_PROXY
    delete process.env.all_proxy
    delete process.env.ALL_PROXY

    try {
      dispatcher.dispatch(
        { origin: "https://example.com", path: "/", method: "GET" },
        dummyHandler,
      )
      expect(direct.dispatched).toHaveLength(1)
    } finally {
      if (prevHttp === undefined) delete process.env.http_proxy
      else process.env.http_proxy = prevHttp
      if (prevHttps === undefined) delete process.env.https_proxy
      else process.env.https_proxy = prevHttps
      if (prevUpperHttp === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = prevUpperHttp
      if (prevUpperHttps === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = prevUpperHttps
      if (prevAll === undefined) delete process.env.all_proxy
      else process.env.all_proxy = prevAll
      if (prevUpperAll === undefined) delete process.env.ALL_PROXY
      else process.env.ALL_PROXY = prevUpperAll
    }

    const defaultDispatcher = createProxyEnvDispatcher({
      resolveProxyForUrl: () => "http://127.0.0.1:8080",
    })
    await defaultDispatcher.close()
    await defaultDispatcher.destroy()
  })
})

describe("initProxyFromEnv", () => {
  test("returns early on Bun without allocating agents or registering a global dispatcher", () => {
    const debugSpy = spyOn(consola, "debug").mockImplementation(noopLog)
    let directCreated = false
    let registered = false

    try {
      initProxyFromEnv()
      initProxyFromEnv({
        isBunRuntime: () => true,
        createDirectAgent: () => {
          directCreated = true
          return createFakeAgent()
        },
        setDispatcher: () => {
          registered = true
        },
      })

      expect(directCreated).toBe(false)
      expect(registered).toBe(false)
      expect(debugSpy).toHaveBeenCalledWith(
        "HTTP proxy env dispatcher skipped on Bun (handled natively)",
      )
    } finally {
      debugSpy.mockRestore()
    }
  })

  test("registers dispatcher on Node runtime and catches setup errors", async () => {
    const debugSpy = spyOn(consola, "debug").mockImplementation(noopLog)
    const direct = createFakeAgent()
    let registeredDispatcher: ProxyEnvDispatcher | undefined

    try {
      initProxyFromEnv({
        isBunRuntime: () => false,
        createDirectAgent: () => direct,
        setDispatcher: (dispatcher) => {
          registeredDispatcher = dispatcher as unknown as ProxyEnvDispatcher
        },
      })

      expect(registeredDispatcher).toBeDefined()
      await registeredDispatcher?.close()
      expect(direct.closeCount).toBe(1)

      initProxyFromEnv({
        isBunRuntime: () => false,
        createDirectAgent: () => {
          throw new Error("boom")
        },
      })
      expect(
        debugSpy.mock.calls.some((call) => call[0] === "Proxy setup skipped:"),
      ).toBe(true)
    } finally {
      debugSpy.mockRestore()
    }
  })
})

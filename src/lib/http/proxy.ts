import consola from "consola"
import { getProxyForUrl } from "proxy-from-env"
import { Agent, ProxyAgent, setGlobalDispatcher, type Dispatcher } from "undici"

export interface ProxyTargetDispatcher {
  dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean
  close(): Promise<void>
  destroy(err: Error | null): Promise<void>
}

export interface ProxyEnvDispatcher extends Omit<
  ProxyTargetDispatcher,
  "destroy"
> {
  destroy(err?: Error | null): Promise<void>
}

export interface ProxyEnvDispatcherOptions {
  createDirectAgent?: () => ProxyTargetDispatcher
  createProxyAgent?: (proxyUrl: string) => ProxyTargetDispatcher
  resolveProxyForUrl?: (url: string) => string | undefined
}

export interface InitProxyFromEnvOptions extends ProxyEnvDispatcherOptions {
  isBunRuntime?: () => boolean
  setDispatcher?: (dispatcher: Dispatcher) => void
}

async function shutdownDispatchers(
  dispatchers: Array<ProxyTargetDispatcher>,
  action: (dispatcher: ProxyTargetDispatcher) => Promise<void>,
): Promise<void> {
  const results = await Promise.allSettled(
    dispatchers.map((dispatcher) =>
      Promise.resolve().then(() => action(dispatcher)),
    ),
  )
  const firstFailure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  )
  if (firstFailure) {
    throw firstFailure.reason
  }
}

export function createProxyEnvDispatcher(
  options: ProxyEnvDispatcherOptions = {},
): ProxyEnvDispatcher {
  const direct = (options.createDirectAgent ?? (() => new Agent()))()
  const createProxyAgent =
    options.createProxyAgent ?? ((proxyUrl: string) => new ProxyAgent(proxyUrl))
  const resolveProxyForUrl =
    options.resolveProxyForUrl ?? ((url: string) => getProxyForUrl(url))
  const proxies = new Map<string, ProxyTargetDispatcher>()

  const takeAllDispatchers = (): Array<ProxyTargetDispatcher> => {
    const all = [direct, ...proxies.values()]
    proxies.clear()
    return all
  }

  return {
    dispatch(
      dispatchOptions: Dispatcher.DispatchOptions,
      handler: Dispatcher.DispatchHandler,
    ) {
      try {
        const origin =
          typeof dispatchOptions.origin === "string" ?
            new URL(dispatchOptions.origin)
          : (dispatchOptions.origin as URL)
        const raw = resolveProxyForUrl(origin.toString())
        const proxyUrl = raw && raw.length > 0 ? raw : undefined
        if (!proxyUrl) {
          consola.debug(`HTTP proxy bypass: ${origin.hostname}`)
          return direct.dispatch(dispatchOptions, handler)
        }
        let agent = proxies.get(proxyUrl)
        if (!agent) {
          agent = createProxyAgent(proxyUrl)
          proxies.set(proxyUrl, agent)
        }
        let label = proxyUrl
        try {
          const u = new URL(proxyUrl)
          label = `${u.protocol}//${u.host}`
        } catch {
          /* noop */
        }
        consola.debug(`HTTP proxy route: ${origin.hostname} via ${label}`)
        return agent.dispatch(dispatchOptions, handler)
      } catch {
        return direct.dispatch(dispatchOptions, handler)
      }
    },
    close() {
      return shutdownDispatchers(takeAllDispatchers(), (dispatcher) =>
        typeof dispatcher.close === "function" ?
          dispatcher.close()
        : Promise.resolve(),
      )
    },
    destroy(err: Error | null = null) {
      return shutdownDispatchers(takeAllDispatchers(), (dispatcher) =>
        typeof dispatcher.destroy === "function" ?
          dispatcher.destroy(err)
        : Promise.resolve(),
      )
    },
  }
}

export function initProxyFromEnv(options: InitProxyFromEnvOptions = {}): void {
  const isBunRuntime =
    options.isBunRuntime ?? (() => typeof Bun !== "undefined")
  if (isBunRuntime()) {
    consola.debug("HTTP proxy env dispatcher skipped on Bun (handled natively)")
    return
  }

  try {
    // We only need a minimal dispatcher that implements `dispatch` at runtime.
    // Typing the object as `Dispatcher` forces TypeScript to require many
    // additional methods. Instead, keep a plain object and cast when passing
    // to `setGlobalDispatcher`.
    const dispatcher = createProxyEnvDispatcher(options)
    ;(options.setDispatcher ?? setGlobalDispatcher)(
      dispatcher as unknown as Dispatcher,
    )
    consola.debug("HTTP proxy configured from environment (per-URL)")
  } catch (err) {
    consola.debug("Proxy setup skipped:", err)
  }
}

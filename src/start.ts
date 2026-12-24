#!/usr/bin/env node

import { defineCommand } from "citty"
import consola from "consola"
import { setTimeout as delay } from "node:timers/promises"
import { serve } from "srvx"

import { runProviderSetup } from "./auth"
import { isGitHubCopilotEnabled } from "@copilot-api/runtime/providers/github-copilot-provider"
import {
  listEnabledProviders,
  mergeConfigWithDefaults,
} from "@copilot-api/runtime/config"
import {
  hasSharedClientKeys,
  startSharedConfig,
  stopSharedConfig,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import {
  setupCopilotRuntime,
  setupSharedCopilotModels,
} from "~/services/copilot/runtime"
import { readSelectedGitHubToken } from "@copilot-api/runtime/auth/copilot-accounts"
import {
  GITHUB_TOKEN_ENV,
  readGitHubTokenFromEnv,
} from "@copilot-api/runtime/auth/credential-store"
import { startModelsDevCache } from "@copilot-api/runtime/catalog/models-dev-cache"
import { initOpencodeVersion } from "@copilot-api/runtime/providers/opencode"
import { ensurePaths, PATHS } from "@copilot-api/runtime/storage/paths"
import { initProxyFromEnv } from "./lib/http/proxy"
import {
  getConfiguredAdminApiKeys,
  getConfiguredApiKeys,
  getMissingApiKeysMessage,
} from "./lib/auth/request-auth"
import {
  DEFAULT_SERVER_HOST,
  formatServerUrl,
  resolveServerBinding,
} from "@copilot-api/runtime/http/server-host"
import { state } from "@copilot-api/runtime/state"
import { defaultOAuthLoginSessionManager } from "~/services/auth/oauth-login-session"
import { loadGatewayPlugins } from "./lib/plugins/gateway-plugins"
import {
  registerProcessCleanup,
  registerProcessShutdownDrain,
} from "./lib/process-cleanup"

interface RunServerOptions {
  host: string
  port: number
  verbose: boolean
  githubToken?: string
  showToken: boolean
  proxyEnv: boolean
  consoleSetup?: boolean
}

export interface ConsoleSetupModeInput {
  consoleSetup: boolean
  hasBuiltConsoleWeb: boolean
  isInteractiveTerminal: boolean
  hasAdminApiKey: boolean
}

export function shouldStartInConsoleSetupMode(
  input: ConsoleSetupModeInput,
): boolean {
  if (!input.hasAdminApiKey) return false
  if (input.consoleSetup) return true
  return !input.isInteractiveTerminal && input.hasBuiltConsoleWeb
}

type GitHubTokenSource = "cli" | "env" | "file"

// The environment is preferred over the token file so the token never has to
// travel through the process list; --github-token stays first for callers that
// opt in explicitly.
async function resolveGitHubToken(
  cliToken: string | undefined,
): Promise<{ token: string; source: GitHubTokenSource } | null> {
  if (cliToken) return { token: cliToken, source: "cli" }

  const envToken = readGitHubTokenFromEnv()
  if (envToken) return { token: envToken, source: "env" }

  const fileToken = await readSelectedGitHubToken()
  if (fileToken) return { token: fileToken, source: "file" }

  return null
}

async function setupCopilotMode(
  githubToken: string,
  source: GitHubTokenSource,
): Promise<void> {
  consola.info(
    source === "cli" ? "Using provided GitHub token"
    : source === "env" ?
      `Using GitHub token from the ${GITHUB_TOKEN_ENV} environment variable`
    : "Using GitHub token from local file",
  )

  await setupCopilotRuntime(githubToken, source)
}

async function setupProviderMode(options: {
  allowConsoleSetup: boolean
  serverUrl: string
}): Promise<void> {
  const enabledProviders = listEnabledProviders()

  if (enabledProviders.length > 0) {
    consola.info(`Using enabled providers: ${enabledProviders.join(", ")}`)
    return
  }

  if (options.allowConsoleSetup) {
    consola.info(
      `No enabled providers configured. Starting in Web Console setup mode. Open ${options.serverUrl}/console and sign in with auth.adminApiKey from ${usesSharedConfig() ? "the shared configuration" : PATHS.CONFIG_PATH}.`,
    )
    return
  }

  if (usesSharedConfig())
    throw new Error(
      "No enabled provider configured. Use --console-setup or provision shared config before startup.",
    )
  if (!isGitHubCopilotEnabled()) {
    throw new Error(
      "No enabled providers found. Enable GitHub Copilot with `copilot-api provider enable github-copilot`, or enable another configured provider.",
    )
  }

  consola.info("No enabled providers found. Setting one up...")
  await runProviderSetup()

  const credentials = await resolveGitHubToken(undefined)
  if (credentials && isGitHubCopilotEnabled()) {
    await setupCopilotMode(credentials.token, credentials.source)
    return
  }

  const providersAfterSetup = listEnabledProviders()
  if (providersAfterSetup.length === 0) {
    throw new Error(
      "Failed to configure any provider. Run `copilot-api auth login` to set one up.",
    )
  }
  consola.info(`Configured providers: ${providersAfterSetup.join(", ")}`)
}

export async function runServer(options: RunServerOptions): Promise<void> {
  const tlsModule = await import("./lib/http/tls")
  tlsModule.enableSystemCACompat()

  const { attachConsolaLogBuffer } =
    await import("./lib/logs/server-log-buffer")
  attachConsolaLogBuffer()

  consola.options.throttle = 0

  const { usesSharedOAuth, startSharedOAuth, stopSharedOAuth } =
    await import("@copilot-api/runtime/auth/shared-oauth")
  if (usesSharedOAuth()) {
    if (!usesSharedConfig() || options.showToken)
      throw new Error(
        "Shared OAuth requires shared configuration and prohibits --show-token.",
      )
    await startSharedOAuth()
    registerProcessCleanup(stopSharedOAuth)
  }
  if (usesSharedConfig()) {
    await startSharedConfig()
    registerProcessCleanup(stopSharedConfig)
  }
  const config =
    usesSharedConfig() ?
      mergeConfigWithDefaults()
    : await withConfigMutation(mergeConfigWithDefaults)

  const hasApiKeys =
    usesSharedConfig() ?
      await hasSharedClientKeys()
    : getConfiguredApiKeys().length > 0
  const binding = resolveServerBinding(options.host, hasApiKeys)

  const missingApiKeysMessage = hasApiKeys ? null : getMissingApiKeysMessage()
  if (missingApiKeysMessage) {
    consola.info(missingApiKeysMessage)
  }

  await initOpencodeVersion()

  if (options.proxyEnv) {
    initProxyFromEnv()
  }

  state.verbose = options.verbose
  if (options.verbose) {
    consola.level = 5
    consola.info("Verbose logging enabled")
  }

  state.showToken = options.showToken

  await ensurePaths()
  await startModelsDevCache()

  const serverUrl = formatServerUrl(binding.clientHostname, options.port)
  const { hasBuiltConsoleWebDir } = await import("./routes/console/route")
  const hasBuiltConsoleWeb = hasBuiltConsoleWebDir()
  const allowConsoleSetup = shouldStartInConsoleSetupMode({
    consoleSetup: Boolean(options.consoleSetup),
    hasBuiltConsoleWeb,
    isInteractiveTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    hasAdminApiKey: getConfiguredAdminApiKeys().length > 0,
  })

  const sharedOAuth = usesSharedOAuth()
  if (sharedOAuth && (options.githubToken || readGitHubTokenFromEnv())) {
    throw new Error("Do not set a GitHub token override in shared OAuth mode.")
  }
  const sharedCopilotReady =
    sharedOAuth
    && isGitHubCopilotEnabled()
    && (await setupSharedCopilotModels())
  const resolvedGitHubToken =
    !sharedOAuth && isGitHubCopilotEnabled() ?
      await resolveGitHubToken(options.githubToken)
    : null
  if (resolvedGitHubToken && isGitHubCopilotEnabled()) {
    await setupCopilotMode(
      resolvedGitHubToken.token,
      resolvedGitHubToken.source,
    )
  } else if (!sharedCopilotReady) {
    await setupProviderMode({ allowConsoleSetup, serverUrl })
  }

  consola.box(formatStartupLinks(serverUrl, hasBuiltConsoleWeb).join("\n"))

  const { createServer } = await import("./server")
  const plugins = await loadGatewayPlugins(process.env.COPILOT_API_PLUGINS, {
    port: options.port,
    baseDir: PATHS.APP_DIR,
  })
  registerProcessCleanup(() => defaultOAuthLoginSessionManager.cancelAll())
  if (plugins) registerProcessCleanup(() => plugins.close())
  const redisUrl = process.env.COPILOT_API_REDIS_URL
  if (redisUrl !== undefined) {
    const { RedisRateLimitStore } =
      await import("@copilot-api/cluster/rate-limit/redis-rate-limit-store")
    const { setSharedRateLimitStore } =
      await import("./lib/auth/api-key-rate-limit")
    const store = new RedisRateLimitStore(redisUrl)
    setSharedRateLimitStore(store)
    registerProcessCleanup(() => store.close())
  }
  const server = createServer({
    networkExposed: binding.networkExposed,
    port: options.port,
    plugins,
  })

  const { initializeApiKeyQuotas } =
    await import("./lib/auth/api-key-quota-runtime")
  const { startTokenUsageRetention } =
    await import("./lib/token-usage/retention")
  const { startVideoUsageSettlement } = await import("./lib/video-settlement")
  const { settlePendingVideoUsage } =
    await import("./services/xai/video-usage-settlement")
  if (process.env.COPILOT_API_POSTGRES_URL !== undefined) {
    const { startLedgerAdmission, isTokenUsageStorageEnabled } =
      await import("./lib/token-usage/runtime")
    if (!isTokenUsageStorageEnabled())
      throw new Error(
        "PostgreSQL usage requires a supported SQLite runtime for local gateway state",
      )
    await startLedgerAdmission()
  }
  await startTokenUsageRetention()
  if (config.auth?.apiKeyConfigs?.some((key) => key.quota)) {
    try {
      await initializeApiKeyQuotas()
    } catch (error) {
      consola.warn("Failed to load API key quotas", error)
    }
  }
  startVideoUsageSettlement(settlePendingVideoUsage)

  const listener = serve({
    fetch: server.fetch,
    hostname: binding.hostname,
    port: options.port,
    // The process cleanup runtime drains the listener before closing storage.
    gracefulShutdown: false,
    bun: {
      idleTimeout: 0,
    },
  })
  registerProcessShutdownDrain(async () => {
    const timeoutMs =
      (Number.parseInt(process.env.SERVER_SHUTDOWN_TIMEOUT ?? "", 10) || 5)
      * 1000
    const timer = new AbortController()
    try {
      const drained = await Promise.race([
        listener.close().then(() => true),
        delay(timeoutMs, false, { signal: timer.signal }),
      ])
      if (!drained) await listener.close(true)
    } finally {
      timer.abort()
    }
  })
}

export const start = defineCommand({
  meta: {
    name: "start",
    description: "Start the Copilot API server",
  },
  args: {
    host: {
      type: "string",
      default: process.env.HOST?.trim() || DEFAULT_SERVER_HOST,
      description: "Host to listen on",
    },
    port: {
      alias: "p",
      type: "string",
      default: "4141",
      description: "Port to listen on (1-65535)",
    },
    verbose: {
      alias: "v",
      type: "boolean",
      default: false,
      description: "Enable verbose logging",
    },
    "github-token": {
      alias: "g",
      type: "string",
      description:
        "Provide GitHub token directly (must be generated using the `auth` subcommand)",
    },
    "show-token": {
      type: "boolean",
      default: false,
      description: "Show GitHub and Copilot tokens on fetch and refresh",
    },
    "proxy-env": {
      type: "boolean",
      default: false,
      description: "Initialize proxy from environment variables",
    },
    "console-setup": {
      type: "boolean",
      default: false,
      description:
        "Start without configured providers so initial authorization can be completed in the Web Console",
    },
  },
  async run({ args }) {
    const port = parseServerPort(args.port)
    if (port === null) {
      return
    }

    return runServer({
      host: args.host,
      port,
      verbose: args.verbose,
      githubToken: args["github-token"],
      showToken: args["show-token"],
      proxyEnv: args["proxy-env"],
      consoleSetup: args["console-setup"],
    })
  },
})

export function formatStartupLinks(
  serverUrl: string,
  includeWebConsole: boolean,
): Array<string> {
  if (!includeWebConsole) return [`🌐 Gateway: ${serverUrl}`]
  return [
    `💻 Web Console:     ${serverUrl}/console`,
    `📊 Read-only usage: ${serverUrl}/console/usage`,
  ]
}

export function parseServerPort(value: string): number | null {
  const trimmed = value.trim()
  if (!/^[0-9]+$/.test(trimmed)) {
    rejectServerPort(value)
    return null
  }

  const port = Number(trimmed)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    rejectServerPort(value)
    return null
  }

  return port
}

function rejectServerPort(value: string): void {
  process.stderr.write(
    `Invalid port ${JSON.stringify(value)}. Usage: copilot-api start --port <1-65535>\n`,
  )
  process.exitCode = 1
}

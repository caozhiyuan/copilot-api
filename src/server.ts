import {
  isSharedModelConfigReady,
  withCachedModelConfig,
  withFreshSharedConfig,
  usesSharedConfig,
  ConfigUnavailableError,
} from "@copilot-api/runtime/config/shared-config-context"
import {
  apiKeyPolicyMiddleware,
  postgresUsageAdmission,
} from "./lib/auth/api-key-policy"
import {
  appendGatewayLog,
  GATEWAY_INSTANCE_HEADER,
} from "./lib/logs/server-log-buffer"
import { apiKeyAdminRoutes } from "./routes/admin/api-keys/route"
import { authAdminRoutes } from "./routes/admin/auth/route"
import { clientRoutes, clientsAdminRoutes } from "./routes/admin/clients/route"
import {
  createAdminDiagnosticsRoutes,
  createHealthRoute,
} from "./routes/admin/diagnostics/route"
import { logsAdminRoutes } from "./routes/admin/logs/route"
import { providersAdminRoutes } from "./routes/admin/providers/route"
import { createAdminStatusRoutes } from "./routes/admin/status/route"
import { createConsoleRoutes } from "./routes/console/route"
import { Hono, type Context } from "hono"
import { cors } from "hono/cors"
import { logger } from "hono/logger"

import favicon from "../desktop/assets/tray-icon-colored.svg" with { type: "text" }
import {
  createAuthMiddleware,
  getConfiguredAdminApiKeys,
} from "./lib/auth/request-auth"
import { isRateLimitedRequest } from "./lib/auth/api-key-rate-limit"
import { traceIdMiddleware } from "./lib/http/trace"
import type { GatewayPlugins } from "./lib/plugins/gateway-plugins"
import { requestEventsMiddleware } from "./lib/http/request-events"
import { alphaSearchRoutes } from "./routes/alpha-search/route"
import { completionRoutes } from "./routes/chat-completions/route"
import { configRoutes } from "./routes/admin/config/route"
import { decisionRoutes } from "./routes/decisions/route"
import { embeddingRoutes } from "./routes/embeddings/route"
import { googleRoutes } from "./routes/google/route"
import { imageRoutes } from "./routes/images/route"
import { messageRoutes } from "./routes/messages/route"
import { modelRoutes } from "./routes/models/route"
import { providerAlphaSearchRoutes } from "./routes/provider/alpha-search/route"
import { providerImageRoutes } from "./routes/provider/images/route"
import { providerMessageRoutes } from "./routes/provider/messages/route"
import { providerModelRoutes } from "./routes/provider/models/route"
import { providerResponsesRoutes } from "./routes/provider/responses/route"
import { responsesRoutes } from "./routes/responses/route"
import { requestTraceRoute, tokenUsageRoute } from "./routes/token-usage/route"
import { adminUsageRoute, usageRoute } from "./routes/usage/route"
import { videoRoutes } from "./routes/videos/route"
import {
  UPSTREAM_MODEL_HEADER,
  UPSTREAM_PROVIDER_HEADER,
} from "./services/upstream-failover"
export interface CreateServerOptions {
  networkExposed?: boolean
  getApiKeys?: () => Array<string>
  port?: number
  plugins?: GatewayPlugins
  consoleWebDir?: string
}

function resolveSameOriginCorsOrigin(
  origin: string,
  context: Context,
): string | null {
  if (!origin) {
    return null
  }

  try {
    return origin === new URL(context.req.url).origin ? origin : null
  } catch {
    return null
  }
}

export function createServer(options: CreateServerOptions = {}): Hono {
  const server = new Hono()
  const networkExposed = options.networkExposed ?? false

  const serverStartedAtMs = Date.now()

  server.use(traceIdMiddleware)
  if (usesSharedConfig()) {
    server.use("*", async (c, next) => {
      try {
        // Only inference endpoints may use the bounded snapshot. Admin auth,
        // writes and readiness retain their live primary check.
        if (
          !c.req.path.startsWith("/admin/")
          && isRateLimitedRequest(c.req.method, c.req.path)
        )
          return await withCachedModelConfig(next)
        return await withFreshSharedConfig(() => {
          if (
            c.req.path.replace(/\/$/, "") === "/health"
            && !isSharedModelConfigReady()
          )
            throw new ConfigUnavailableError()
          return next()
        })
      } catch (error) {
        if (!(error instanceof ConfigUnavailableError)) throw error
        return c.json(
          { error: { type: "config_unavailable", message: error.message } },
          503,
        )
      }
    })
  }
  server.use(
    logger((message, ...rest) => {
      console.log(message, ...rest)
      const line = [message, ...rest].join(" ")
      if (!/\s(?:\/admin\/logs|\/health)(?:[?\s]|$)/.test(line)) {
        appendGatewayLog(line)
      }
    }),
  )
  server.use(
    cors({
      ...(networkExposed ? { origin: resolveSameOriginCorsOrigin } : {}),
      exposeHeaders: [
        "X-API-Key-Usage-Isolated",
        GATEWAY_INSTANCE_HEADER,
        UPSTREAM_PROVIDER_HEADER,
        UPSTREAM_MODEL_HEADER,
        "Retry-After",
        "X-RateLimit-Source",
        "X-RateLimit-Limit-Requests",
        "X-RateLimit-Remaining-Requests",
        "X-RateLimit-Reset-Requests",
        "X-RateLimit-Limit-Tokens",
        "X-RateLimit-Remaining-Tokens",
        "X-RateLimit-Reset-Tokens",
      ],
    }),
  )
  server.get("/favicon.ico", (c) =>
    c.body(favicon, 200, { "Content-Type": "image/svg+xml" }),
  )
  server.use(
    "*",
    createAuthMiddleware({
      getApiKeys: options.getApiKeys,
      allowUnauthenticatedPaths: ["/", "/health"],
      shouldSkipPath: (path, method) =>
        path.startsWith("/admin/")
        || ((method === "GET" || method === "HEAD")
          && (path === "/console" || path.startsWith("/console/"))),
      allowWhenNoApiKeys: !networkExposed && !usesSharedConfig(),
    }),
  )
  server.use("/admin/*", async (c, next) => {
    await next()
    c.header("Cache-Control", "no-store")
  })
  server.use(
    "/admin/*",
    createAuthMiddleware({
      getApiKeys: getConfiguredAdminApiKeys,
      allowUnauthenticatedPaths: [],
      allowWhenNoApiKeys: false,
    }),
  )

  if (usesSharedConfig()) {
    server.use("/admin/config/document/*", (c) =>
      Promise.resolve(
        c.json(
          {
            error: {
              type: "unsupported",
              message:
                "The raw config editor is disabled in shared config mode. Use the offline config tool.",
            },
          },
          409,
        ),
      ),
    )
    server.use("/admin/auth/*", async (c, next) => {
      if (c.req.method === "GET" || c.req.method === "HEAD") return next()
      // OAuth/account mutations change node-local credential files before a
      // config write. They cannot be atomic across replicas.
      if (c.req.path === "/admin/auth/providers") return next()
      return c.json(
        {
          error: {
            type: "unsupported",
            message:
              "Node-local credential management is disabled in shared config mode.",
          },
        },
        409,
      )
    })
  }
  if (process.env.COPILOT_API_POSTGRES_URL !== undefined)
    server.use("*", postgresUsageAdmission)
  server.use("*", apiKeyPolicyMiddleware)

  server.use(
    "*",
    requestEventsMiddleware(options.plugins, options.port ?? 4141),
  )

  server.get("/", (c) => c.text("Server running"))
  server.route("/health", createHealthRoute({ startedAtMs: serverStartedAtMs }))
  server.route(
    "/console",
    createConsoleRoutes({ webDir: options.consoleWebDir }),
  )

  server.route("/chat/completions", completionRoutes)
  server.route("/admin/auth", authAdminRoutes)
  server.route("/admin/config", configRoutes)
  server.route("/admin/providers", providersAdminRoutes)
  server.route("/admin/logs", logsAdminRoutes)
  server.route(
    "/admin/diagnostics",
    createAdminDiagnosticsRoutes({ startedAtMs: serverStartedAtMs }),
  )
  server.route(
    "/admin/status",
    createAdminStatusRoutes({
      port: options.port,
      networkExposed,
    }),
  )
  server.route("/models", modelRoutes)
  server.route("/admin/models", modelRoutes)
  server.route("/decisions", decisionRoutes)
  server.route("/embeddings", embeddingRoutes)
  server.route("/usage", usageRoute)
  server.route("/admin/usage", adminUsageRoute)
  server.route("/token-usage", tokenUsageRoute)
  server.route("/admin/token-usage", tokenUsageRoute)
  server.route("/token-usage/traces", requestTraceRoute)
  server.route("/admin/token-usage/traces", requestTraceRoute)
  server.route("/admin/api-keys", apiKeyAdminRoutes)
  server.route("/admin/clients", clientsAdminRoutes)
  server.route("/clients", clientRoutes)
  server.route("/responses", responsesRoutes)
  server.route("/alpha/search", alphaSearchRoutes)
  server.route("/images", imageRoutes)
  server.route("/videos", videoRoutes)

  // Compatibility with tools that expect v1/ prefix
  server.route("/v1/chat/completions", completionRoutes)
  server.route("/v1/models", modelRoutes)
  server.route("/v1/decisions", decisionRoutes)
  server.route("/v1/embeddings", embeddingRoutes)
  server.route("/v1/responses", responsesRoutes)
  server.route("/v1/alpha/search", alphaSearchRoutes)
  server.route("/v1/images", imageRoutes)
  server.route("/v1/videos", videoRoutes)

  // Anthropic compatible endpoints
  server.route("/v1/messages", messageRoutes)

  // Gemini REST endpoints for Antigravity gateway mode
  server.route("/v1beta/models", googleRoutes)
  server.post("/:telemetry{v1beta:.+}", (c) => c.json({}))

  // Provider scoped endpoints
  server.route("/:provider/v1/messages", providerMessageRoutes)
  server.route("/:provider/v1/models", providerModelRoutes)
  server.route("/:provider/v1/responses", providerResponsesRoutes)
  server.route("/:provider/v1/alpha/search", providerAlphaSearchRoutes)
  server.route("/:provider/v1/images", providerImageRoutes)

  server.route("/:provider/models", providerModelRoutes)
  server.route("/:provider/responses", providerResponsesRoutes)
  server.route("/:provider/alpha/search", providerAlphaSearchRoutes)
  server.route("/:provider/images", providerImageRoutes)

  return server
}

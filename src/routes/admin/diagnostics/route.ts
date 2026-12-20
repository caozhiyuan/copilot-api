import { Hono } from "hono"

import type {
  AdminDiagnosticsResponse,
  GatewayHealthResponse,
  GatewayHealthStatus,
  ProviderDiagnosticStatus,
  ProviderHealthSummary,
  ResponsesWebSocketPoolDiagnostics,
  UpstreamCooldownEntry,
} from "@copilot-api/core/types/admin"
import type { ProviderConfig } from "@copilot-api/core/types/config"
import { getCopilotAccounts } from "@copilot-api/runtime/auth/copilot-accounts"
import { readGitHubTokenFromEnv } from "@copilot-api/runtime/auth/credential-store"
import { getCodexAccounts } from "@copilot-api/runtime/auth/token"
import { getXaiAccounts } from "@copilot-api/runtime/auth/xai-token"
import { getConfig } from "@copilot-api/runtime/config"
import { getProviderManagementConfig } from "@copilot-api/runtime/config/provider-management"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import {
  upstreamCooldownTracker,
  type ActiveCooldownRecord,
} from "@copilot-api/runtime/providers/upstream-cooldown"
import { state } from "@copilot-api/runtime/state"
import {
  getUsageStoreReadiness,
  type getUsageStoreHealthStatus,
} from "~/lib/token-usage/runtime"
import { getResponsesWebSocketPoolDiagnostics } from "~/services/responses-websocket"

export interface DiagnosticsDependencies {
  startedAtMs?: number
  now?: () => number
  getUsageStoreHealth?: typeof getUsageStoreHealthStatus
  getWebSocketPoolDiagnostics?: () => ResponsesWebSocketPoolDiagnostics
  getActiveCooldowns?: () => Array<ActiveCooldownRecord>
  getActiveSessionPinCount?: () => number
  getConfig?: typeof getConfig
  getProviderManagementConfig?: typeof getProviderManagementConfig
  getCopilotAccounts?: typeof getCopilotAccounts
  getCodexAccounts?: typeof getCodexAccounts
  getXaiAccounts?: typeof getXaiAccounts
  readGitHubTokenFromEnv?: typeof readGitHubTokenFromEnv
}

function resolveGatewayStatus(
  usageStoreStatus: GatewayHealthResponse["usageStore"]["status"],
): GatewayHealthStatus {
  return usageStoreStatus === "degraded" || usageStoreStatus === "closing" ?
      "degraded"
    : "ok"
}

function sanitizeCooldownScope(scope: string): string {
  const nullIndex = scope.indexOf("\0")
  return nullIndex >= 0 ? scope.slice(0, nullIndex) : scope
}

function inferCooldownProvider(
  scope: string,
  candidateId: string,
  knownProviders: ReadonlySet<string>,
): string | undefined {
  if (scope.startsWith("provider:")) {
    return scope.slice("provider:".length) || undefined
  }
  if (scope.startsWith("route:")) {
    const slashIndex = candidateId.indexOf("/")
    if (slashIndex > 0) {
      const prefix = candidateId.slice(0, slashIndex)
      if (knownProviders.has(prefix)) {
        return prefix
      }
    }
  }
  return undefined
}

function sanitizeCooldownEntry(
  record: ActiveCooldownRecord,
  knownProviders: ReadonlySet<string>,
): UpstreamCooldownEntry {
  const scope = sanitizeCooldownScope(record.scope)
  const provider = inferCooldownProvider(
    scope,
    record.candidateId,
    knownProviders,
  )
  return {
    scope,
    ...(provider ? { provider } : {}),
    candidateId: record.candidateId,
    reason: record.reason,
    ...(record.status !== undefined ? { status: record.status } : {}),
    strikes: record.strikes,
    until: record.until,
    remainingMs: record.remainingMs,
  }
}

function countConfiguredApiKeys(
  rawProvider: ProviderConfig | undefined,
): number {
  if (!rawProvider) return 0
  const keys = new Set<string>()
  if (Array.isArray(rawProvider.apiKeys)) {
    for (const key of rawProvider.apiKeys) {
      const trimmed = key.trim()
      if (trimmed) keys.add(trimmed)
    }
  }
  if (keys.size === 0 && typeof rawProvider.apiKey === "string") {
    const trimmed = rawProvider.apiKey.trim()
    if (trimmed) keys.add(trimmed)
  }
  return keys.size
}

function resolveProviderStatus(params: {
  enabled: boolean
  credentialCount: number
  coolingCredentials: number
  activeCooldownCount: number
}): ProviderDiagnosticStatus {
  if (!params.enabled) return "disabled"
  if (
    params.coolingCredentials > 0
    && (params.credentialCount <= 1
      || params.coolingCredentials >= params.credentialCount)
  ) {
    return "cooling"
  }
  if (params.coolingCredentials > 0 || params.activeCooldownCount > 0) {
    return "degraded"
  }
  return "healthy"
}

export function createHealthRoute(
  dependencies: Pick<
    DiagnosticsDependencies,
    "startedAtMs" | "now" | "getUsageStoreHealth"
  > = {},
): Hono {
  const routes = new Hono()
  const now = dependencies.now ?? (() => Date.now())
  const startedAtMs = dependencies.startedAtMs ?? now()
  const getUsageHealth =
    dependencies.getUsageStoreHealth ?? getUsageStoreReadiness

  routes.get("/", async (c) => {
    const nowMs = now()
    const usageStore = await getUsageHealth()
    const status = resolveGatewayStatus(usageStore.status)
    const payload: GatewayHealthResponse = {
      status,
      uptimeSeconds: Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000)),
      startedAt: new Date(startedAtMs).toISOString(),
      usageStore,
    }
    c.header("Cache-Control", "no-store")
    return c.json(payload, status === "ok" ? 200 : 503)
  })

  return routes
}

export function createAdminDiagnosticsRoutes(
  dependencies: DiagnosticsDependencies = {},
): Hono {
  const routes = new Hono()
  const now = dependencies.now ?? (() => Date.now())
  const startedAtMs = dependencies.startedAtMs ?? now()
  const getUsageHealth =
    dependencies.getUsageStoreHealth ?? getUsageStoreReadiness
  const getWsPool =
    dependencies.getWebSocketPoolDiagnostics
    ?? getResponsesWebSocketPoolDiagnostics
  const listActiveCooldowns =
    dependencies.getActiveCooldowns
    ?? (() => upstreamCooldownTracker.getActiveCooldowns())
  const countSessionPins =
    dependencies.getActiveSessionPinCount
    ?? (() => upstreamCooldownTracker.getActiveSessionPinCount())
  const readConfig = dependencies.getConfig ?? getConfig
  const readProviderMgmt =
    dependencies.getProviderManagementConfig ?? getProviderManagementConfig
  const listCopilotAccounts =
    dependencies.getCopilotAccounts ?? getCopilotAccounts
  const listCodexAccounts = dependencies.getCodexAccounts ?? getCodexAccounts
  const listXaiAccounts = dependencies.getXaiAccounts ?? getXaiAccounts
  const readEnvGitHubToken =
    dependencies.readGitHubTokenFromEnv ?? readGitHubTokenFromEnv

  routes.get("/", async (c) => {
    const nowMs = now()
    const usageStore = await getUsageHealth()
    const status = resolveGatewayStatus(usageStore.status)
    const rawConfig = readConfig()
    const providerMgmt = readProviderMgmt()
    const knownProviders = new Set(
      providerMgmt.providers.map((provider) => provider.name),
    )

    const [copilotAccounts, codexAccounts, xaiAccounts] = await Promise.all([
      listCopilotAccounts().catch(() => []),
      listCodexAccounts().catch(() => []),
      listXaiAccounts().catch(() => []),
    ])

    const cooldownEntries = listActiveCooldowns().map((record) =>
      sanitizeCooldownEntry(record, knownProviders),
    )
    const cooldownsByProvider = new Map<string, Array<UpstreamCooldownEntry>>()
    for (const entry of cooldownEntries) {
      if (!entry.provider) continue
      const list = cooldownsByProvider.get(entry.provider) ?? []
      list.push(entry)
      cooldownsByProvider.set(entry.provider, list)
    }

    const providers: Array<ProviderHealthSummary> = providerMgmt.providers.map(
      (provider) => {
        const rawProvider = rawConfig.providers?.[provider.name]
        const activeCooldowns = cooldownsByProvider.get(provider.name) ?? []
        const providerScopedCooldowns = activeCooldowns.filter(
          (entry) => entry.scope === `provider:${provider.name}`,
        )
        const coolingCredentials = new Set(
          providerScopedCooldowns.map((entry) => entry.candidateId),
        ).size

        let credentialCount: number
        if (provider.name === GITHUB_COPILOT_PROVIDER) {
          const hasFallbackToken = Boolean(
            state.githubToken || readEnvGitHubToken(),
          )
          credentialCount =
            copilotAccounts.length > 0 ?
              copilotAccounts.length
            : Number(hasFallbackToken)
        } else if (provider.name === "codex") {
          credentialCount =
            codexAccounts.length || countConfiguredApiKeys(rawProvider)
        } else if (provider.name === "xai") {
          credentialCount =
            xaiAccounts.length || countConfiguredApiKeys(rawProvider)
        } else {
          credentialCount = countConfiguredApiKeys(rawProvider)
        }

        const nextRecoveryMs =
          activeCooldowns.length > 0 ?
            Math.min(...activeCooldowns.map((entry) => entry.remainingMs))
          : null

        return {
          name: provider.name,
          type: provider.type,
          enabled: provider.enabled,
          status: resolveProviderStatus({
            enabled: provider.enabled,
            credentialCount,
            coolingCredentials,
            activeCooldownCount: activeCooldowns.length,
          }),
          credentialCount,
          coolingCredentials,
          nextRecoveryMs,
          activeCooldowns,
        }
      },
    )

    const payload: AdminDiagnosticsResponse = {
      status,
      timestamp: new Date(nowMs).toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000)),
      startedAt: new Date(startedAtMs).toISOString(),
      usageStore,
      websocketPool: getWsPool(),
      cooldowns: {
        activeCount: cooldownEntries.length,
        sessionPinCount: countSessionPins(),
        entries: cooldownEntries,
      },
      providers,
    }

    c.header("Cache-Control", "no-store")
    return c.json(payload)
  })

  return routes
}

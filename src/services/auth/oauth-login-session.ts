import { randomUUID } from "node:crypto"

import { saveCopilotAccount } from "@copilot-api/runtime/auth/copilot-accounts"
import {
  loginCodex,
  parseCodexAuthorizationInput,
} from "@copilot-api/runtime/auth/oauth/codex"
import { loginXai, type XaiAuthInfo } from "@copilot-api/runtime/auth/oauth/xai"
import { readProviderOAuthRevision } from "@copilot-api/runtime/auth/provider-oauth-revision"
import { persistCodexCredentials } from "@copilot-api/runtime/auth/token"
import { persistXaiCredentials } from "@copilot-api/runtime/auth/xai-token"
import { listEnabledProviders } from "@copilot-api/runtime/config"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import { reloadServerConfig } from "~/services/config-reload"
import {
  getDeviceCode,
  type DeviceCodeResponse,
} from "@copilot-api/runtime/auth/github/get-device-code"
import { pollAccessToken } from "@copilot-api/runtime/auth/github/poll-access-token"

export type OAuthLoginProvider = "copilot" | "codex" | "xai"

export type OAuthLoginSessionStatus =
  | "starting"
  | "pending"
  | "saving"
  | "succeeded"
  | "failed"
  | "cancelled"

export interface OAuthLoginResult {
  success: boolean
  mode?: "copilot" | "provider" | "none"
  providers?: Array<string>
  error?: string
  cancelled?: boolean
}

export interface CopilotAuthSessionInfo {
  user_code: string
  verification_uri: string
}

export interface CodexAuthSessionInfo {
  url: string
  callbackMode: "local-or-manual" | "manual-only"
}

export interface OAuthLoginSessionSnapshot {
  id: string
  provider: OAuthLoginProvider
  status: OAuthLoginSessionStatus
  copilotAuth?: CopilotAuthSessionInfo
  codexAuth?: CodexAuthSessionInfo
  xaiAuth?: XaiAuthInfo
  result?: OAuthLoginResult
  error?: string
}

export type OAuthLoginSessionErrorCode =
  | "in_progress"
  | "not_found"
  | "invalid_request"
  | "invalid_state"
  | "invalid_callback"

export class OAuthLoginSessionError extends Error {
  readonly code: OAuthLoginSessionErrorCode

  constructor(code: OAuthLoginSessionErrorCode, message: string) {
    super(message)
    this.name = "OAuthLoginSessionError"
    this.code = code
  }
}

export interface OAuthLoginSessionDependencies {
  getDeviceCode?: (signal?: AbortSignal) => Promise<DeviceCodeResponse>
  pollAccessToken?: typeof pollAccessToken
  saveCopilotAccount?: typeof saveCopilotAccount
  loginCodex?: typeof loginCodex
  persistCodexCredentials?: typeof persistCodexCredentials
  loginXai?: typeof loginXai
  persistXaiCredentials?: typeof persistXaiCredentials
  listEnabledProviders?: typeof listEnabledProviders
  reloadServerConfig?: () => Promise<void>
  now?: () => number
  completedSessionTtlMs?: number
  codexManualTimeoutMs?: number
}

interface InternalSession {
  id: string
  provider: OAuthLoginProvider
  providerRevision: string | null
  status: OAuthLoginSessionStatus
  controller: AbortController
  copilotAuth?: CopilotAuthSessionInfo
  codexAuth?: CodexAuthSessionInfo
  xaiAuth?: XaiAuthInfo
  codexState?: string
  manualCode?: ReturnType<typeof Promise.withResolvers<string>>
  manualCodeSubmitted?: boolean
  result?: OAuthLoginResult
  error?: string
  completedAt?: number
}

const DEFAULT_COMPLETED_TTL_MS = 5 * 60_000
const IN_PROGRESS_MESSAGES: Record<OAuthLoginProvider, string> = {
  copilot: "GitHub sign-in is already in progress.",
  codex: "Codex sign-in is already in progress.",
  xai: "xAI sign-in is already in progress.",
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted
    && (error === signal.reason
      || (error instanceof Error && error.name === "AbortError"))
  )
}

function extractUrlState(url: string): string | undefined {
  try {
    return new URL(url).searchParams.get("state") ?? undefined
  } catch {
    return undefined
  }
}

function toSnapshot(session: InternalSession): OAuthLoginSessionSnapshot {
  return {
    id: session.id,
    provider: session.provider,
    status: session.status,
    ...(session.copilotAuth ? { copilotAuth: { ...session.copilotAuth } } : {}),
    ...(session.codexAuth ? { codexAuth: { ...session.codexAuth } } : {}),
    ...(session.xaiAuth ? { xaiAuth: { ...session.xaiAuth } } : {}),
    ...(session.result ?
      {
        result: {
          ...session.result,
          ...(session.result.providers ?
            { providers: [...session.result.providers] }
          : {}),
        },
      }
    : {}),
    ...(session.error ? { error: session.error } : {}),
  }
}

function isActiveStatus(status: OAuthLoginSessionStatus): boolean {
  return status === "starting" || status === "pending" || status === "saving"
}

export function createOAuthLoginSessionManager(
  dependencies: OAuthLoginSessionDependencies = {},
) {
  const fetchDeviceCode = dependencies.getDeviceCode ?? getDeviceCode
  const pollToken = dependencies.pollAccessToken ?? pollAccessToken
  const persistCopilot = dependencies.saveCopilotAccount ?? saveCopilotAccount
  const runCodexLogin = dependencies.loginCodex ?? loginCodex
  const persistCodex =
    dependencies.persistCodexCredentials ?? persistCodexCredentials
  const runXaiLogin = dependencies.loginXai ?? loginXai
  const persistXai = dependencies.persistXaiCredentials ?? persistXaiCredentials
  const getEnabledProviders =
    dependencies.listEnabledProviders ?? listEnabledProviders
  const reloadConfig =
    dependencies.reloadServerConfig ?? (() => reloadServerConfig())
  const now = dependencies.now ?? (() => Date.now())
  const completedSessionTtlMs =
    dependencies.completedSessionTtlMs ?? DEFAULT_COMPLETED_TTL_MS

  const sessions = new Map<string, InternalSession>()
  const activeByProvider = new Map<OAuthLoginProvider, string>()
  const lastTaskByProvider = new Map<OAuthLoginProvider, Promise<void>>()

  const cleanupExpired = () => {
    const cutoff = now() - completedSessionTtlMs
    for (const [id, session] of sessions) {
      if (session.completedAt !== undefined && session.completedAt <= cutoff) {
        sessions.delete(id)
      }
    }
  }

  const releaseActive = (session: InternalSession) => {
    if (activeByProvider.get(session.provider) === session.id) {
      activeByProvider.delete(session.provider)
    }
  }

  const markCancelled = (session: InternalSession) => {
    if (!isActiveStatus(session.status)) return
    session.status = "cancelled"
    session.result = { success: false, mode: "none", cancelled: true }
    session.completedAt = now()
    releaseActive(session)
  }

  const markFailed = (session: InternalSession, error: unknown) => {
    if (session.status === "cancelled") return
    const message = error instanceof Error ? error.message : String(error)
    session.status = "failed"
    session.error = message
    session.result = { success: false, mode: "none", error: message }
    session.completedAt = now()
    releaseActive(session)
  }

  const markSucceeded = (
    session: InternalSession,
    result: OAuthLoginResult,
  ) => {
    if (session.status === "cancelled") return
    session.status = "succeeded"
    session.result = result
    session.completedAt = now()
    releaseActive(session)
  }

  const runSession = async (
    session: InternalSession,
    alias: string | undefined,
    ready: ReturnType<typeof Promise.withResolvers<void>>,
    previousTask?: Promise<void>,
  ): Promise<void> => {
    const signal = session.controller.signal
    let saving = false
    try {
      await previousTask
      signal.throwIfAborted()
      if (session.provider === "copilot") {
        const deviceCode = await fetchDeviceCode(signal)
        signal.throwIfAborted()
        session.copilotAuth = {
          user_code: deviceCode.user_code,
          verification_uri: deviceCode.verification_uri,
        }
        session.status = "pending"
        ready.resolve()

        const token = await pollToken(deviceCode, undefined, { signal })
        signal.throwIfAborted()

        saving = true
        session.status = "saving"
        const account = await persistCopilot(token, {
          alias,
          providerRevision: session.providerRevision,
        })
        if (account.active) {
          await reloadConfig()
        }
        markSucceeded(session, {
          success: true,
          mode: account.active ? "copilot" : "none",
        })
        return
      }

      if (session.provider === "codex") {
        const manualCode = Promise.withResolvers<string>()
        session.manualCode = manualCode
        const credentials = await runCodexLogin({
          signal,
          manualCode: manualCode.promise,
          manualTimeoutMs: dependencies.codexManualTimeoutMs,
          onAuth: (info) => {
            if (signal.aborted) return
            session.codexState = extractUrlState(info.url)
            session.codexAuth = {
              url: info.url,
              callbackMode: "local-or-manual",
            }
            session.status = "pending"
            ready.resolve()
          },
          onPrompt: () => Promise.resolve(""),
          onCallbackListenerUnavailable: () => {
            if (session.codexAuth && session.status === "pending") {
              session.codexAuth = {
                ...session.codexAuth,
                callbackMode: "manual-only",
              }
            }
          },
        })
        signal.throwIfAborted()

        saving = true
        session.status = "saving"
        await persistCodex(credentials, {
          activateAccount: true,
          alias,
          enableProvider: true,
          providerRevision: session.providerRevision,
        })
        await reloadConfig()
        markSucceeded(session, {
          success: true,
          mode: "provider",
          providers: getEnabledProviders(),
        })
        return
      }

      const credentials = await runXaiLogin({
        signal,
        onAuth: (info) => {
          if (signal.aborted) return
          session.xaiAuth = info
          session.status = "pending"
          ready.resolve()
        },
      })
      signal.throwIfAborted()

      saving = true
      session.status = "saving"
      await persistXai(credentials, {
        alias,
        providerRevision: session.providerRevision,
      })
      await reloadConfig()
      markSucceeded(session, {
        success: true,
        mode: "provider",
        providers: getEnabledProviders(),
      })
    } catch (error) {
      if (!saving && isAbortError(error, signal)) {
        markCancelled(session)
      } else {
        markFailed(session, error)
      }
    } finally {
      session.manualCode = undefined
      ready.resolve()
    }
  }

  return {
    async start(
      provider: OAuthLoginProvider,
      input: { alias?: string } = {},
    ): Promise<OAuthLoginSessionSnapshot> {
      cleanupExpired()
      if (input.alias !== undefined && typeof input.alias !== "string") {
        throw new OAuthLoginSessionError(
          "invalid_request",
          "The account alias must be a string",
        )
      }

      const { session, ready } = await withConfigMutation(() => {
        const providerRevision = readProviderOAuthRevision(
          provider === "copilot" ? "github-copilot" : provider,
        )
        const activeId = activeByProvider.get(provider)
        const active = activeId ? sessions.get(activeId) : undefined
        if (active && isActiveStatus(active.status)) {
          if (
            active.providerRevision === providerRevision
            || active.status === "saving"
          ) {
            throw new OAuthLoginSessionError(
              "in_progress",
              IN_PROGRESS_MESSAGES[provider],
            )
          }
          markCancelled(active)
          active.controller.abort(new Error("The provider was deleted"))
        }

        const session: InternalSession = {
          id: randomUUID(),
          provider,
          providerRevision,
          status: "starting",
          controller: new AbortController(),
        }
        sessions.set(session.id, session)
        activeByProvider.set(provider, session.id)

        const alias = input.alias?.trim() || undefined
        const ready = Promise.withResolvers<void>()
        const previousTask = lastTaskByProvider.get(provider)
        const settledTask = runSession(
          session,
          alias,
          ready,
          previousTask,
        ).catch(() => {})
        lastTaskByProvider.set(provider, settledTask)
        void settledTask.finally(() => {
          if (lastTaskByProvider.get(provider) === settledTask) {
            lastTaskByProvider.delete(provider)
          }
        })
        return { session, ready }
      })
      await ready.promise
      return toSnapshot(session)
    },

    getActive(provider: OAuthLoginProvider): OAuthLoginSessionSnapshot | null {
      cleanupExpired()
      const activeId = activeByProvider.get(provider)
      if (!activeId) return null
      const session = sessions.get(activeId)
      if (!session || session.provider !== provider) return null
      return toSnapshot(session)
    },

    cancelActive(provider: OAuthLoginProvider): {
      cancelled: boolean
      session: OAuthLoginSessionSnapshot | null
    } {
      cleanupExpired()
      const activeId = activeByProvider.get(provider)
      if (!activeId) return { cancelled: false, session: null }
      const session = sessions.get(activeId)
      if (!session || session.provider !== provider) {
        return { cancelled: false, session: null }
      }
      if (session.status === "saving") {
        return { cancelled: false, session: toSnapshot(session) }
      }
      if (!isActiveStatus(session.status)) {
        return {
          cancelled: session.status === "cancelled",
          session: toSnapshot(session),
        }
      }
      markCancelled(session)
      session.controller.abort(new Error("Login cancelled"))
      return { cancelled: true, session: toSnapshot(session) }
    },

    get(
      provider: OAuthLoginProvider,
      sessionId: string,
    ): OAuthLoginSessionSnapshot | null {
      cleanupExpired()
      const session = sessions.get(sessionId)
      if (!session || session.provider !== provider) return null
      return toSnapshot(session)
    },

    submitCodexCallback(
      sessionId: string,
      callbackUrlOrCode: string,
    ): OAuthLoginSessionSnapshot {
      cleanupExpired()
      const session = sessions.get(sessionId)
      if (!session || session.provider !== "codex") {
        throw new OAuthLoginSessionError(
          "not_found",
          "Codex authorization session was not found.",
        )
      }
      if (
        session.status !== "pending"
        || !session.manualCode
        || session.manualCodeSubmitted
      ) {
        throw new OAuthLoginSessionError(
          "invalid_state",
          "Codex authorization session is no longer waiting for a callback.",
        )
      }
      if (typeof callbackUrlOrCode !== "string" || !callbackUrlOrCode.trim()) {
        throw new OAuthLoginSessionError(
          "invalid_callback",
          "Paste the Codex callback URL or authorization code.",
        )
      }
      const parsed = parseCodexAuthorizationInput(callbackUrlOrCode)
      if (!parsed.code) {
        throw new OAuthLoginSessionError(
          "invalid_callback",
          "Could not find an authorization code in the pasted callback URL.",
        )
      }
      if (
        parsed.state
        && session.codexState
        && parsed.state !== session.codexState
      ) {
        throw new OAuthLoginSessionError(
          "invalid_callback",
          "Codex OAuth state mismatch. Paste the callback URL from the current login attempt.",
        )
      }

      session.manualCodeSubmitted = true
      session.manualCode.resolve(callbackUrlOrCode.trim())
      return toSnapshot(session)
    },

    cancel(
      provider: OAuthLoginProvider,
      sessionId: string,
    ): { cancelled: boolean; session: OAuthLoginSessionSnapshot } {
      cleanupExpired()
      const session = sessions.get(sessionId)
      if (!session || session.provider !== provider) {
        throw new OAuthLoginSessionError(
          "not_found",
          "Authorization session was not found.",
        )
      }
      if (session.status === "saving") {
        return { cancelled: false, session: toSnapshot(session) }
      }
      if (!isActiveStatus(session.status)) {
        return {
          cancelled: session.status === "cancelled",
          session: toSnapshot(session),
        }
      }
      markCancelled(session)
      session.controller.abort(new Error("Login cancelled"))
      return { cancelled: true, session: toSnapshot(session) }
    },

    async cancelAll(): Promise<void> {
      const pendingTasks = [...lastTaskByProvider.values()]
      for (const session of sessions.values()) {
        if (isActiveStatus(session.status) && session.status !== "saving") {
          markCancelled(session)
          session.controller.abort(new Error("Server shutting down"))
        }
      }
      await Promise.allSettled(pendingTasks)
    },

    resetForTest(): void {
      for (const session of sessions.values()) {
        if (isActiveStatus(session.status)) {
          session.controller.abort(new Error("Reset"))
        }
      }
      sessions.clear()
      activeByProvider.clear()
      lastTaskByProvider.clear()
    },
  }
}

export const defaultOAuthLoginSessionManager = createOAuthLoginSessionManager()

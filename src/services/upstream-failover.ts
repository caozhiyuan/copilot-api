import consola from "consola"

import { getCodexSessionAccount } from "~/lib/auth/codex-session-auth"
import { getXaiSessionAccount } from "~/lib/auth/oauth-session-account"
import { findEndpointModel } from "~/lib/catalog/models"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import {
  getConfig,
  getProviderConfig,
  isReservedProviderName,
  resolveProviderConfigForModel,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import {
  getApiKeyModelAccessError,
  requestContext,
} from "~/lib/http/request-context"
import type { UpstreamQuotaTarget } from "@copilot-api/runtime/http/request-context-store"
import {
  decodedResponsesEvent,
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { getCopilotSessionAccount } from "~/services/copilot/runtime"
import {
  classifyUpstreamError,
  classifyUpstreamResponse,
  getCredentialSlotId,
  hashSessionCandidate,
  resolveActiveSessionId,
  upstreamCooldownTracker,
  upstreamClientKeyAffinity,
  type FailoverCandidate,
  type UpstreamCooldownTracker,
} from "@copilot-api/runtime/providers/upstream-cooldown"
import {
  attachResponseQuotaCredential,
  getRequestUpstreamQuotaTarget,
  managedOAuthQuotaCredential,
  observeHttpQuota,
  quotaCooldownResponse,
  readQuotaCooldowns,
  setRequestUpstreamQuotaTarget,
} from "~/lib/providers/upstream-quota-cooldown"
import { state } from "@copilot-api/runtime/state"
import type { ProviderApiKeyStrategy } from "@copilot-api/core/types/config"
import type {
  ResponseErrorEvent,
  ResponseStreamEvent,
  ResponsesStream,
} from "~/lib/types/responses"

export const DEFAULT_MAX_FAILOVER_ATTEMPTS = 3
export const UPSTREAM_PROVIDER_HEADER = "X-Upstream-Provider"
export const UPSTREAM_MODEL_HEADER = "X-Upstream-Model"

export interface EarlyStreamHttpError {
  error?: ResponseErrorEvent["error"]
  headers: Headers
  message: string
  statusCode: number
}

export function extractEarlyStreamHttpError(
  event: ResponseStreamEvent | null | undefined,
): EarlyStreamHttpError | null {
  if (event?.type !== "error") {
    return null
  }

  const rawEvent = event as ResponseErrorEvent & {
    status?: unknown
    error?: ResponseErrorEvent["error"] & {
      status?: unknown
      status_code?: unknown
    }
  }
  const rawStatus =
    typeof rawEvent.status_code === "number" ? rawEvent.status_code
    : typeof rawEvent.status === "number" ? rawEvent.status
    : typeof rawEvent.error?.status_code === "number" ?
      rawEvent.error.status_code
    : typeof rawEvent.error?.status === "number" ? rawEvent.error.status
    : undefined

  const message =
    (typeof rawEvent.error?.message === "string" && rawEvent.error.message)
    || (typeof rawEvent.message === "string" && rawEvent.message)
    || "Upstream stream error"
  const code =
    typeof rawEvent.error?.code === "string" ? rawEvent.error.code
    : typeof rawEvent.code === "string" ? rawEvent.code
    : ""
  const errorType =
    typeof rawEvent.error?.type === "string" ? rawEvent.error.type : ""
  const codeAndType = `${code} ${errorType}`.toLowerCase()

  let statusCode: number | undefined
  if (rawStatus !== undefined && rawStatus >= 400 && rawStatus <= 599) {
    statusCode = rawStatus
  } else if (
    codeAndType.includes("rate_limit")
    || codeAndType.includes("usage_limit")
    || codeAndType.includes("insufficient_quota")
  ) {
    statusCode = 429
  } else if (
    codeAndType.includes("invalid_api_key")
    || codeAndType.includes("token_expired")
    || codeAndType.includes("authentication")
  ) {
    statusCode = 401
  } else if (
    codeAndType.includes("server_error")
    || codeAndType.includes("overloaded")
  ) {
    statusCode = 503
  } else if (
    (message.startsWith("Failed to create ") && message.includes("websocket"))
    || message.startsWith("Responses websocket did not open within ")
  ) {
    statusCode = 502
  }

  if (statusCode === undefined) {
    return null
  }

  const headers = new Headers()
  if (rawEvent.headers && typeof rawEvent.headers === "object") {
    for (const [name, value] of Object.entries(rawEvent.headers)) {
      if (typeof value === "string") {
        try {
          headers.set(name, value)
        } catch {
          // Ignore invalid header entries.
        }
      }
    }
  }

  return {
    error: rawEvent.error,
    headers,
    message,
    statusCode,
  }
}

export function toEarlyStreamHttpError(
  event: ResponseStreamEvent | null | undefined,
  fallbackMessage?: string,
): HTTPError | null {
  const earlyError = extractEarlyStreamHttpError(event)
  if (!earlyError) {
    return null
  }
  const message =
    earlyError.message || fallbackMessage || "Upstream stream error"
  const headers = new Headers(earlyError.headers)
  headers.set("content-type", "application/json; charset=UTF-8")
  return new HTTPError(
    message,
    new Response(
      JSON.stringify({
        error: {
          message,
          ...earlyError.error,
        },
      }),
      {
        status: earlyError.statusCode,
        headers,
      },
    ),
  )
}

async function* replayResponsesStream(
  prefetched: Array<ResponsesStreamChunk>,
  iterator?: AsyncIterator<ResponsesStreamChunk>,
): ResponsesStream {
  try {
    yield* prefetched
    if (!iterator) return
    for (
      let next = await iterator.next();
      !next.done;
      next = await iterator.next()
    ) {
      yield next.value
    }
  } finally {
    await iterator?.return?.()
  }
}

export async function peekResponsesStreamForFailover(
  source: ResponsesStream,
  {
    parseEvent = readResponsesStreamEvent,
    forwardNonResponseEvents = true,
  }: {
    parseEvent?: typeof readResponsesStreamEvent
    forwardNonResponseEvents?: boolean
  } = {},
): Promise<{ stream: ResponsesStream } | { error: EarlyStreamHttpError }> {
  const iterator = source[Symbol.asyncIterator]()
  const prefetched: Array<ResponsesStreamChunk> = []

  try {
    while (true) {
      const next = await iterator.next()
      if (next.done) return { stream: replayResponsesStream(prefetched) }

      const chunk = next.value
      if (chunk.event === "ping" || !chunk.data || chunk.data === "[DONE]") {
        prefetched.push(chunk)
        if (chunk.data === "[DONE]") break
        continue
      }

      let event: ResponseStreamEvent | null
      try {
        event = parseEvent(chunk)
      } catch {
        prefetched.push(chunk)
        break
      }
      if (!event && !forwardNonResponseEvents) continue

      const error = extractEarlyStreamHttpError(event)
      if (error) {
        await iterator.return?.()
        return { error }
      }

      const informational =
        typeof event?.type === "string"
        && event.type !== "error"
        && !event.type.startsWith("response.")
      if (!informational || forwardNonResponseEvents) {
        prefetched.push({ ...chunk, [decodedResponsesEvent]: event })
      }
      if (!informational) break
    }
  } catch (error) {
    await iterator.return?.()
    throw error
  }

  return { stream: replayResponsesStream(prefetched, iterator) }
}

function cancelHttpErrorBody(error: unknown): void {
  const httpError =
    error instanceof HTTPError ? error
    : error instanceof TypeError && error.cause instanceof HTTPError ?
      error.cause
    : undefined
  if (httpError) {
    void httpError.response.body?.cancel().catch(() => undefined)
  }
}

export interface FailoverOptions {
  clientSignal?: AbortSignal
  sessionId?: string
  maxAttempts?: number
  tracker?: UpstreamCooldownTracker
  quotaTarget?: UpstreamQuotaTarget
}

function encodeUpstreamHeaderValue(value: string): string {
  return /^[\x20-\x7E]*$/u.test(value) ? value : (
      encodeURIComponent(value.toWellFormed())
    )
}

export function withUpstreamResponseHeaders(
  response: Response,
  provider: string,
  model: string,
): Response {
  const headers = new Headers(response.headers)
  headers.set(UPSTREAM_PROVIDER_HEADER, encodeUpstreamHeaderValue(provider))
  headers.set(UPSTREAM_MODEL_HEADER, encodeUpstreamHeaderValue(model))
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function getProviderApiKeyCandidates(
  providerConfig: ResolvedProviderConfig,
): Array<FailoverCandidate<string>> {
  if (
    providerConfig.authType === "azure-entra"
    || providerConfig.authType === "oauth2"
  ) {
    return []
  }

  const keys =
    providerConfig.apiKeys && providerConfig.apiKeys.length > 0 ?
      providerConfig.apiKeys
    : providerConfig.apiKey ? [providerConfig.apiKey]
    : []
  return keys.map((apiKey) => ({
    id: getCredentialSlotId(apiKey),
    value: apiKey,
  }))
}

function rankUpstreamCandidates(
  candidates: Array<FailoverCandidate<string>>,
  strategy: ProviderApiKeyStrategy | undefined,
  options: Pick<FailoverOptions, "sessionId" | "tracker">,
) {
  const tracker = options.tracker ?? upstreamCooldownTracker
  const balance =
    strategy === "session-balanced" || strategy === "client-key-balanced"
  // Balanced routing prefers the request's gateway session ID (root session or
  // session affinity, where x-client-request-id is Codex CLI's thread ID) over
  // caller-supplied fallbacks like prompt_cache_key, so sibling subagents hash
  // together even when prompt_cache_key is shared.
  const requestSessionId =
    balance ?
      (resolveActiveSessionId() ?? options.sessionId)
    : (options.sessionId ?? resolveActiveSessionId())
  const sessionId =
    strategy === "client-key-balanced" ?
      upstreamClientKeyAffinity(
        requestContext.getStore()?.apiKey?.id,
        requestSessionId,
      )
    : requestSessionId
  // Rendezvous hashing ranks each candidate consistently for a session.
  const ranked =
    balance && sessionId ?
      candidates
        .map((candidate) => ({
          candidate,
          score: hashSessionCandidate(sessionId, candidate.id),
        }))
        .sort((left, right) => right.score.compare(left.score))
        .map(({ candidate }) => candidate)
    : candidates

  return { tracker, sessionId, ranked }
}

function orderUpstreamCandidates(
  scope: string,
  candidates: Array<FailoverCandidate<string>>,
  strategy: ProviderApiKeyStrategy | undefined,
  options: Pick<FailoverOptions, "sessionId" | "tracker">,
) {
  const { tracker, sessionId, ranked } = rankUpstreamCandidates(
    candidates,
    strategy,
    options,
  )
  return {
    tracker,
    sessionId,
    ordered: tracker.orderCandidates(scope, ranked, sessionId),
  }
}

export function selectPreferredProviderConfig(
  providerConfig: ResolvedProviderConfig,
  options: Pick<FailoverOptions, "sessionId" | "tracker"> = {},
): ResolvedProviderConfig {
  const candidates = getProviderApiKeyCandidates(providerConfig)
  if (candidates.length <= 1) {
    return providerConfig
  }

  const {
    ordered: [selected],
  } = orderUpstreamCandidates(
    `provider:${providerConfig.name}`,
    candidates,
    providerConfig.apiKeyStrategy,
    options,
  )
  return selected.value === providerConfig.apiKey ?
      providerConfig
    : { ...providerConfig, apiKey: selected.value }
}

export async function executeWithProviderKeyFailover(
  providerConfig: ResolvedProviderConfig,
  execute: (attemptConfig: ResolvedProviderConfig) => Promise<Response>,
  options: FailoverOptions = {},
): Promise<Response> {
  const candidates = getProviderApiKeyCandidates(providerConfig)
  const target = options.quotaTarget ?? getRequestUpstreamQuotaTarget()
  const usesKeyPool =
    candidates.length > 1
    || (candidates.length === 1
      && (providerConfig.apiKeyStrategy === "session-balanced"
        || providerConfig.apiKeyStrategy === "client-key-balanced"))
  if (!usesKeyPool) {
    const response = await execute(providerConfig)
    const { name, oauthAccountId } = providerConfig
    const credential = managedOAuthQuotaCredential(name, oauthAccountId, target)
    if (credential) {
      attachResponseQuotaCredential(response, credential)
      await observeHttpQuota(credential, response)
    }
    return response
  }

  const cooling = await readQuotaCooldowns(providerConfig.name, target)
  const available = candidates.filter((candidate) => !cooling.has(candidate.id))
  if (!available.length) {
    const retryAt = Math.min(
      ...candidates.map(({ id }) => cooling.get(id) ?? Infinity),
    )
    return quotaCooldownResponse(retryAt)
  }

  const scope = `provider:${providerConfig.name}`
  const { tracker, sessionId, ordered } = orderUpstreamCandidates(
    scope,
    available,
    providerConfig.apiKeyStrategy,
    options,
  )
  const maxAttempts = Math.min(
    ordered.length,
    Math.max(1, options.maxAttempts ?? DEFAULT_MAX_FAILOVER_ATTEMPTS),
  )

  for (let index = 0; index < maxAttempts; index++) {
    const candidate = ordered[index]
    const hasNextAttempt = index + 1 < maxAttempts
    const attemptConfig =
      candidate.value === providerConfig.apiKey ?
        providerConfig
      : { ...providerConfig, apiKey: candidate.value }
    const credential = {
      provider: providerConfig.name,
      credentialId: candidate.id,
      target,
    }

    try {
      const response = await execute(attemptConfig)
      if (response.ok) {
        attachResponseQuotaCredential(response, credential)
        tracker.recordSuccess(scope, candidate.id, sessionId)
        return response
      }

      const failure = classifyUpstreamResponse(response)
      if (!failure) {
        return response
      }

      const quotaRetryAt = await observeHttpQuota(credential, response)
      const cooldownMs =
        quotaRetryAt === undefined ?
          tracker.recordFailure(scope, candidate.id, failure)
        : quotaRetryAt - Date.now()
      if (!hasNextAttempt || options.clientSignal?.aborted) {
        return response
      }

      void response.body?.cancel().catch(() => undefined)
      consola.warn(
        `Provider '${providerConfig.name}' credential ${candidate.id} failed (${failure.kind}${failure.status ? ` ${failure.status}` : ""}), cooling down ${Math.round(cooldownMs / 1000)}s and trying next key`,
      )
    } catch (error) {
      const failure = classifyUpstreamError(error, options.clientSignal)
      if (!failure) {
        throw error
      }

      const httpError = error instanceof TypeError ? error.cause : error
      const quotaRetryAt =
        httpError instanceof HTTPError ?
          await observeHttpQuota(credential, httpError.response)
        : undefined
      const cooldownMs =
        quotaRetryAt === undefined ?
          tracker.recordFailure(scope, candidate.id, failure)
        : quotaRetryAt - Date.now()
      if (!hasNextAttempt || options.clientSignal?.aborted) {
        throw error
      }

      cancelHttpErrorBody(error)
      consola.warn(
        `Provider '${providerConfig.name}' credential ${candidate.id} errored (${failure.kind}), cooling down ${Math.round(cooldownMs / 1000)}s and trying next key`,
      )
    }
  }

  throw new Error(
    `Exhausted upstream credentials for provider '${providerConfig.name}'`,
  )
}

function resolveTargetProviderModel(target: string): {
  model: string
  provider: string | ResolvedProviderConfig
} {
  const alias = parseProviderModelAlias(target)
  if (alias && !isReservedProviderName(alias.provider)) {
    const configuredProvider = getProviderConfig(alias.provider)
    if (configuredProvider) {
      return {
        model: alias.model,
        provider: resolveProviderConfigForModel(
          configuredProvider,
          alias.model,
        ),
      }
    }
  }
  const copilotModel =
    (
      alias?.provider === GITHUB_COPILOT_PROVIDER
      && requestContext.getStore()?.safeguardsReview
    ) ?
      alias.model
    : target
  const endpointModel = findEndpointModel(copilotModel)
  return {
    model: endpointModel?.id ?? copilotModel,
    provider: GITHUB_COPILOT_PROVIDER,
  }
}

function filterModelTargetsForApiKey(targets: Array<string>): Array<string> {
  const apiKey = requestContext.getStore()?.apiKey
  if (!apiKey || (apiKey.allowedModels === undefined && !apiKey.quota)) {
    return targets
  }

  const eligibleTargets: Array<string> = []
  let firstAccessError: HTTPError | undefined
  for (const target of targets) {
    const { model, provider } = resolveTargetProviderModel(target)
    const accessError = getApiKeyModelAccessError(apiKey, model, provider)
    if (!accessError) {
      eligibleTargets.push(target)
    } else {
      firstAccessError ??= accessError
    }
  }

  if (eligibleTargets.length === 0 && firstAccessError) {
    throw firstAccessError
  }

  return eligibleTargets
}

export async function executeWithModelTargetFailover(
  options: {
    requestedModel: string
    mappingSource?: string
    targets: Array<string>
    execute: (targetModel: string) => Promise<Response>
  } & FailoverOptions,
): Promise<{ response: Response; targetModel: string }> {
  const { requestedModel, targets, execute } = options
  const serviceTier = options.quotaTarget?.serviceTier
  const executeTarget = (target: string) => {
    setRequestUpstreamQuotaTarget(
      resolveTargetProviderModel(target).model,
      serviceTier,
    )
    return execute(target)
  }
  if (targets.length <= 1) {
    const targetModel = targets[0] ?? requestedModel
    return { response: await executeTarget(targetModel), targetModel }
  }

  const eligibleTargets = filterModelTargetsForApiKey(targets)
  const candidates = eligibleTargets.map((target) => ({
    id: target,
    value: target,
  }))
  const strategy =
    getConfig().modelMappingStrategies?.[
      options.mappingSource ?? requestedModel
    ]
  const { tracker, sessionId, ranked } = rankUpstreamCandidates(
    candidates,
    strategy,
    options,
  )
  const resolved = ranked.map((candidate) =>
    resolveTargetProviderModel(candidate.value),
  )
  const copilotTarget = resolved.find(
    ({ provider }) => provider === GITHUB_COPILOT_PROVIDER,
  )
  const codexTarget = resolved.find(
    ({ provider }) => typeof provider !== "string" && provider.name === "codex",
  )
  const xaiTarget = resolved.find(
    ({ provider }) =>
      typeof provider !== "string"
      && provider.name === "xai"
      && provider.authType === "oauth2",
  )
  // Peek identity before ordering without persisting a session binding or
  // caching across targets. Credential loading and binding stay with the
  // attempted target so each model uses its own quota scope.
  const peekAccount = (
    target: { model: string } | undefined,
    load: (options?: { persist?: boolean }) => Promise<string | undefined>,
  ) => {
    if (!target) return
    setRequestUpstreamQuotaTarget(target.model, serviceTier)
    return load({ persist: false }).catch(() => undefined)
  }
  const [copilotAccount, codexAccount, xaiAccount] = await Promise.all([
    peekAccount(copilotTarget, getCopilotSessionAccount),
    peekAccount(codexTarget, getCodexSessionAccount),
    peekAccount(xaiTarget, getXaiSessionAccount),
  ])
  const { githubToken } = state
  const copilotScope =
    copilotTarget && githubToken && !copilotAccount ?
      `\0${getCredentialSlotId(githubToken)}`
    : ""
  const oauthScope =
    copilotAccount || codexAccount || xaiAccount ?
      `\0${JSON.stringify([copilotAccount, codexAccount, xaiAccount])}`
    : ""
  // The route prefix also lets mapping edits clear all of its account scopes.
  const scope = `route:${requestedModel}${copilotScope}${oauthScope}`
  const ordered = tracker.orderCandidates(scope, ranked, sessionId)
  const maxAttempts = Math.min(
    ordered.length,
    Math.max(1, options.maxAttempts ?? DEFAULT_MAX_FAILOVER_ATTEMPTS),
  )

  for (let index = 0; index < maxAttempts; index++) {
    const candidate = ordered[index]
    const hasNextAttempt = index + 1 < maxAttempts

    try {
      const response = await executeTarget(candidate.value)
      if (response.ok) {
        tracker.recordSuccess(scope, candidate.id, sessionId)
        return { response, targetModel: candidate.value }
      }

      const failure = classifyUpstreamResponse(response)
      if (!failure) {
        return { response, targetModel: candidate.value }
      }

      const cooldownMs = tracker.recordFailure(scope, candidate.id, failure)
      if (!hasNextAttempt || options.clientSignal?.aborted) {
        return { response, targetModel: candidate.value }
      }

      void response.body?.cancel().catch(() => undefined)
      consola.warn(
        `Model target '${candidate.value}' failed (${failure.kind}${failure.status ? ` ${failure.status}` : ""}), cooling down ${Math.round(cooldownMs / 1000)}s and trying fallback target`,
      )
    } catch (error) {
      const failure = classifyUpstreamError(error, options.clientSignal)
      if (!failure) {
        throw error
      }

      const cooldownMs = tracker.recordFailure(scope, candidate.id, failure)
      if (!hasNextAttempt || options.clientSignal?.aborted) {
        throw error
      }

      cancelHttpErrorBody(error)
      consola.warn(
        `Model target '${candidate.value}' errored (${failure.kind}), cooling down ${Math.round(cooldownMs / 1000)}s and trying fallback target`,
      )
    }
  }

  throw new Error(`Exhausted fallback targets for model '${requestedModel}'`)
}

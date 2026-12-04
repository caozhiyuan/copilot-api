import consola from "consola"

import type { ResolvedProviderConfig } from "~/lib/config"
import { HTTPError } from "~/lib/http/http-error"
import {
  classifyUpstreamError,
  classifyUpstreamResponse,
  getCredentialSlotId,
  resolveActiveSessionId,
  upstreamCooldownTracker,
  type FailoverCandidate,
  type UpstreamCooldownTracker,
} from "~/lib/providers/upstream-cooldown"

export const DEFAULT_MAX_FAILOVER_ATTEMPTS = 3
export const UPSTREAM_PROVIDER_HEADER = "X-Upstream-Provider"
export const UPSTREAM_MODEL_HEADER = "X-Upstream-Model"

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
}

export function resolveEffectiveModelTargets(
  requestedModel: string,
  resolvePrimary: (model: string) => string,
  resolveTargets: (model: string) => Array<string>,
): Array<string> {
  const primary = resolvePrimary(requestedModel)
  const targets = resolveTargets(requestedModel)
  return targets[0] === primary ? targets : [primary]
}

export function withUpstreamResponseHeaders(
  response: Response,
  provider: string,
  model: string,
): Response {
  const headers = new Headers(response.headers)
  headers.set(UPSTREAM_PROVIDER_HEADER, provider)
  headers.set(UPSTREAM_MODEL_HEADER, model)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function getProviderApiKeyCandidates(
  providerConfig: ResolvedProviderConfig,
): Array<FailoverCandidate<string>> {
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

export function selectPreferredProviderConfig(
  providerConfig: ResolvedProviderConfig,
  options: Pick<FailoverOptions, "sessionId" | "tracker"> = {},
): ResolvedProviderConfig {
  const candidates = getProviderApiKeyCandidates(providerConfig)
  if (candidates.length <= 1) {
    return providerConfig
  }

  const tracker = options.tracker ?? upstreamCooldownTracker
  const sessionId = options.sessionId ?? resolveActiveSessionId()
  const [selected] = tracker.orderCandidates(
    `provider:${providerConfig.name}`,
    candidates,
    sessionId,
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
  if (candidates.length <= 1) {
    return await execute(providerConfig)
  }

  const tracker = options.tracker ?? upstreamCooldownTracker
  const sessionId = options.sessionId ?? resolveActiveSessionId()
  const scope = `provider:${providerConfig.name}`
  const ordered = tracker.orderCandidates(scope, candidates, sessionId)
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

    try {
      const response = await execute(attemptConfig)
      if (response.ok) {
        tracker.recordSuccess(scope, candidate.id, sessionId)
        return response
      }

      const failure = classifyUpstreamResponse(response)
      if (!failure) {
        return response
      }

      const cooldownMs = tracker.recordFailure(scope, candidate.id, failure)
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

      const cooldownMs = tracker.recordFailure(scope, candidate.id, failure)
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

export async function executeWithModelTargetFailover(
  options: {
    requestedModel: string
    targets: Array<string>
    execute: (targetModel: string) => Promise<Response>
  } & FailoverOptions,
): Promise<{ response: Response; targetModel: string }> {
  const { requestedModel, targets, execute } = options
  if (targets.length <= 1) {
    const targetModel = targets[0] ?? requestedModel
    return { response: await execute(targetModel), targetModel }
  }

  const tracker = options.tracker ?? upstreamCooldownTracker
  const sessionId = options.sessionId ?? resolveActiveSessionId()
  const scope = `route:${requestedModel}`
  const candidates = targets.map((target) => ({ id: target, value: target }))
  const ordered = tracker.orderCandidates(scope, candidates, sessionId)
  const maxAttempts = Math.min(
    ordered.length,
    Math.max(1, options.maxAttempts ?? DEFAULT_MAX_FAILOVER_ATTEMPTS),
  )

  for (let index = 0; index < maxAttempts; index++) {
    const candidate = ordered[index]
    const hasNextAttempt = index + 1 < maxAttempts

    try {
      const response = await execute(candidate.value)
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

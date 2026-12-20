import consola from "consola"

import { getRawProviderConfig } from "@copilot-api/runtime/config"
import type { ProviderAccountStrategy } from "@copilot-api/core/types/config"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import {
  requestContext,
  type UpstreamQuotaTarget,
} from "@copilot-api/runtime/http/request-context-store"
import {
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import {
  getUsageWorker,
  isTokenUsageStorageEnabled,
} from "~/lib/token-usage/runtime"

const QUOTA_RECHECK_MS = 60_000
const MAX_ERROR_BODY_BYTES = 16_384
const ERROR_BODY_TIMEOUT_MS = 1_000
const QUOTA_CODES = new Set([
  "usage_limit_reached",
  "quota_exceeded",
  "insufficient_quota",
  "billing_hard_limit_reached",
  "credit_balance_exhausted",
  "api_key_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
])

export function isBalancedAccountStrategy(
  strategy: ProviderAccountStrategy | undefined,
): boolean {
  return strategy === "session-balanced" || strategy === "client-key-balanced"
}

export interface UpstreamQuotaCredential {
  provider: string
  credentialId: string
  target?: UpstreamQuotaTarget
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ?
      (value as Record<string, unknown>)
    : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined
}

function normalizeTier(value: unknown): string | undefined {
  const tier = nonEmptyString(value)?.toLowerCase()
  return tier === "fast" ? "priority" : tier
}

export function getRequestUpstreamQuotaTarget(): UpstreamQuotaTarget {
  return requestContext.getStore()?.upstreamQuotaTarget ?? {}
}

export function setRequestUpstreamQuotaTarget(
  model: unknown,
  serviceTier?: unknown,
): void {
  const request = requestContext.getStore()
  if (request) {
    request.upstreamQuotaTarget = {
      model: nonEmptyString(model),
      serviceTier: normalizeTier(serviceTier),
    }
  }
}

export function oauthQuotaCredential(
  provider: string,
  accountId: string,
  target?: UpstreamQuotaTarget,
): UpstreamQuotaCredential {
  return { provider, credentialId: `oauth:${accountId}`, target }
}

export function managedOAuthQuotaCredential(
  provider: string,
  accountId: string | undefined,
  target?: UpstreamQuotaTarget,
): UpstreamQuotaCredential | undefined {
  if (
    accountId
    && isBalancedAccountStrategy(
      getRawProviderConfig(provider)?.accountStrategy,
    )
  ) {
    return oauthQuotaCredential(provider, accountId, target)
  }
  return undefined
}

function normalizeTarget(target: UpstreamQuotaTarget): UpstreamQuotaTarget {
  return {
    model: nonEmptyString(target.model),
    serviceTier: normalizeTier(target.serviceTier),
  }
}

export async function readQuotaCooldowns(
  provider: string,
  target: UpstreamQuotaTarget,
): Promise<Map<string, number>> {
  if (!isTokenUsageStorageEnabled()) return new Map()
  try {
    const rows = await getUsageWorker().execute(
      "readUpstreamQuotaCooldowns",
      provider,
      normalizeTarget(target),
      Date.now(),
    )
    return new Map(
      rows.map(({ credentialId, retryAt }) => [credentialId, retryAt]),
    )
  } catch (error) {
    if (process.env.COPILOT_API_COOLDOWN_REDIS_URL !== undefined) {
      const message = "Shared upstream quota cooldowns unavailable"
      throw new HTTPError(
        message,
        Response.json(
          { error: { message, type: "service_unavailable" } },
          { status: 503 },
        ),
        { local: true },
      )
    }
    consola.warn("Failed to read upstream quota cooldowns", error)
    return new Map()
  }
}

export function quotaCooldownResponse(retryAt: number): Response {
  const message = "Upstream quota is exhausted. Retry after the quota resets."
  return Response.json(
    { error: { type: "usage_limit_reached", message } },
    {
      status: 429,
      headers: {
        "Retry-After": String(
          Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)),
        ),
      },
    },
  )
}

const responseQuotaCredentials = new WeakMap<
  Response,
  UpstreamQuotaCredential
>()

export function attachResponseQuotaCredential(
  response: Response,
  credential: UpstreamQuotaCredential,
): void {
  responseQuotaCredentials.set(response, credential)
}

export function observeProviderResponsesQuota<T extends ResponsesStreamChunk>(
  source: AsyncGenerator<T, void, unknown>,
  response: Response,
): AsyncGenerator<T, void, unknown> {
  const credential = responseQuotaCredentials.get(response)
  return credential ? observeResponsesQuota(source, credential) : source
}

export class UpstreamQuotaCooldownError extends HTTPError {
  readonly retryAt: number

  constructor(retryAt: number) {
    super("Upstream quota is exhausted", quotaCooldownResponse(retryAt))
    this.name = "UpstreamQuotaCooldownError"
    this.retryAt = retryAt
  }
}

export function quotaCooldownError(retryAt: number): HTTPError {
  return new UpstreamQuotaCooldownError(retryAt)
}

export function isQuotaCooldownError(
  error: unknown,
): error is UpstreamQuotaCooldownError {
  return error instanceof UpstreamQuotaCooldownError
}

function positiveSeconds(value: unknown): number | undefined {
  const seconds =
    typeof value === "number" || typeof value === "string" ? Number(value) : NaN
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

function quotaRetryAt(
  error: Record<string, unknown>,
  headers: Headers,
  now: number,
): number {
  const resetAt = positiveSeconds(error.resets_at)
  const resetIn = positiveSeconds(error.resets_in_seconds)
  const retryAfter = headers.get("retry-after")
  const retrySeconds = positiveSeconds(retryAfter)
  for (const candidate of [
    resetAt === undefined ? NaN : resetAt * 1000,
    resetIn === undefined ? NaN : now + resetIn * 1000,
    retrySeconds === undefined ?
      Date.parse(retryAfter ?? "")
    : now + retrySeconds * 1000,
  ]) {
    if (candidate > now && Number.isSafeInteger(Math.ceil(candidate)))
      return Math.ceil(candidate)
  }
  return now + QUOTA_RECHECK_MS
}

function quotaScope(
  credential: UpstreamQuotaCredential,
  error: Record<string, unknown>,
  headers: Headers,
): UpstreamQuotaTarget | undefined {
  const activeLimit =
    credential.provider === "codex" ? headers.get("x-codex-active-limit") : null
  const modelLimited =
    error.param === "model"
    || Boolean(
      activeLimit && activeLimit !== "codex" && activeLimit !== "premium",
    )
  const tierLimited = error.param === "service_tier"
  const model =
    nonEmptyString(error.model)
    ?? (modelLimited ? credential.target?.model : undefined)
  const serviceTier =
    normalizeTier(error.service_tier)
    ?? (tierLimited ? normalizeTier(credential.target?.serviceTier) : undefined)
  if ((modelLimited && !model) || (tierLimited && !serviceTier)) return
  return normalizeTarget({ model, serviceTier })
}

async function recordQuota(
  credential: UpstreamQuotaCredential,
  body: unknown,
  headers: Headers,
): Promise<number | undefined> {
  const payload = object(body)
  const error =
    object(payload?.error)
    ?? object(object(payload?.response)?.error)
    ?? payload
  if (
    !error
    || ![error.type, error.code].some(
      (code) => typeof code === "string" && QUOTA_CODES.has(code),
    )
  )
    return
  const scope = quotaScope(credential, error, headers)
  if (!scope || !isTokenUsageStorageEnabled()) return
  const now = Date.now()
  const retryAt = quotaRetryAt(error, headers, now)
  try {
    await getUsageWorker().execute(
      "writeUpstreamQuotaCooldown",
      credential.provider,
      credential.credentialId,
      scope,
      retryAt,
      now,
    )
    return retryAt
  } catch (error) {
    consola.warn("Failed to save upstream quota cooldown", error)
  }
  return undefined
}

async function readQuotaErrorBody(response: Response): Promise<unknown> {
  const body = response.clone().body as ReadableStream<Uint8Array> | null
  const reader = body?.getReader()
  if (!reader) return
  const timeout = setTimeout(() => {
    void reader.cancel().catch(() => {})
  }, ERROR_BODY_TIMEOUT_MS)
  const decoder = new TextDecoder()
  let size = 0
  let text = ""
  try {
    while (size <= MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode()) as unknown
      size += value.byteLength
      if (size > MAX_ERROR_BODY_BYTES) return
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    // The original response is still available to forward.
  } finally {
    clearTimeout(timeout)
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return undefined
}

export async function observeHttpQuota(
  credential: UpstreamQuotaCredential,
  response: Response,
): Promise<number | undefined> {
  if (response.status !== 429 && response.status !== 402) return
  const body = await readQuotaErrorBody(response).catch(() => undefined)
  return await recordQuota(credential, body, response.headers)
}

function readErrorEvent(
  chunk: ResponsesStreamChunk,
): Record<string, unknown> | undefined {
  try {
    return object(readResponsesStreamEvent(chunk))
  } catch {
    return undefined
  }
}

export function observeResponsesQuota<T extends ResponsesStreamChunk>(
  source: AsyncIterable<T>,
  credential: UpstreamQuotaCredential,
): AsyncGenerator<T, void, unknown> {
  return (async function* () {
    try {
      for await (const chunk of source) {
        const event =
          (
            !chunk.event
            || chunk.event === "message"
            || chunk.event === "error"
            || chunk.event === "response.failed"
          ) ?
            readErrorEvent(chunk)
          : undefined
        if (event?.type === "error" || event?.type === "response.failed") {
          const status = event.status ?? event.status_code
          if (status === undefined || status === 429 || status === 402) {
            const headers = new Headers()
            for (const [name, value] of Object.entries(
              object(event.headers) ?? {},
            )) {
              if (typeof value === "string") {
                try {
                  headers.set(name, value)
                } catch {
                  // Ignore malformed headers from the stream.
                }
              }
            }
            await recordQuota(credential, event, headers)
          }
        }
        yield chunk
      }
    } catch (error) {
      const httpError = error instanceof TypeError ? error.cause : error
      if (httpError instanceof HTTPError)
        await observeHttpQuota(credential, httpError.response)
      throw error
    }
  })()
}

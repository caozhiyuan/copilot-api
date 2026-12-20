import { getRawProviderConfig } from "@copilot-api/runtime/config"
import { readXaiCredentialStore } from "@copilot-api/runtime/auth/xai-token"
import {
  sharedOAuth,
  usesSharedOAuth,
} from "@copilot-api/runtime/auth/shared-oauth"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import {
  requestContext,
  type RequestContext,
} from "@copilot-api/runtime/http/request-context-store"
import {
  hashSessionCandidate,
  resolveActiveSessionId,
  upstreamClientKeyAffinity,
} from "@copilot-api/runtime/providers/upstream-cooldown"
import {
  getRequestUpstreamQuotaTarget,
  isBalancedAccountStrategy,
  quotaCooldownError,
} from "~/lib/providers/upstream-quota-cooldown"
import { getUsageWorker } from "~/lib/token-usage/runtime"

type OAuthProvider = "github-copilot" | "codex" | "xai"

interface CachedRequestAccount {
  targetKey: string | undefined
  pending: Promise<string | undefined>
}

const requestAccounts = new WeakMap<
  RequestContext,
  Map<OAuthProvider, CachedRequestAccount>
>()

export function getOAuthRequestCacheKey(): string | undefined {
  if (resolveActiveSessionId()) return undefined
  const { model, serviceTier } = getRequestUpstreamQuotaTarget()
  return `${model ?? ""}\0${serviceTier ?? ""}`
}

export function getRequestOAuthSessionAccount(provider: OAuthProvider) {
  const request = requestContext.getStore()
  return request && requestAccounts.get(request)?.get(provider)?.pending
}

export function getXaiSessionAccount(options?: { persist?: boolean }) {
  return resolveOAuthSessionAccount(
    "xai",
    async () =>
      usesSharedOAuth() ?
        await sharedOAuth().list("xai")
      : ((await readXaiCredentialStore())?.accounts.map(
          ({ accountId }) => accountId,
        ) ?? []),
    options,
  )
}

export function unavailableOAuthSessionAccount(provider: OAuthProvider) {
  const message = `The account bound to this ${provider} session is unavailable. Sign in to the same account or start a new session.`
  return new HTTPError(
    message,
    Response.json(
      { error: { message, type: "authentication_error" } },
      { status: 401 },
    ),
  )
}

export async function resolveOAuthSessionAccount(
  provider: OAuthProvider,
  listAccountIds: () => Promise<Array<string>>,
  options?: { persist?: boolean },
): Promise<string | undefined> {
  const request = requestContext.getStore()
  if (!request) return
  const sessionId = resolveActiveSessionId()
  const targetKey = sessionId ? undefined : getOAuthRequestCacheKey()
  const accounts = requestAccounts.get(request)
  const cached = accounts?.get(provider)
  if (cached && cached.targetKey === targetKey) return await cached.pending

  const config = getRawProviderConfig(provider)
  const clientKeyId = request.apiKey?.id
  const affinityKey =
    config?.accountStrategy === "client-key-balanced" ?
      upstreamClientKeyAffinity(clientKeyId, sessionId)
    : sessionId
  if (
    !affinityKey
    || !isBalancedAccountStrategy(config?.accountStrategy)
    || config?.enabled === false
  ) {
    return
  }

  const persist = options?.persist !== false
  const target = getRequestUpstreamQuotaTarget()
  const pending = (async () => {
    const ids = await listAccountIds()
    const ranked = ids
      .map((id) => ({ id, score: hashSessionCandidate(affinityKey, id) }))
      .sort((left, right) => right.score.compare(left.score))
      .map(({ id }) => id)
    const { accountId, retryAt } = await getUsageWorker().execute(
      "resolveOAuthSessionAccount",
      provider,
      clientKeyId ?? "",
      sessionId,
      ranked,
      target,
      Date.now(),
      persist,
    )
    if (retryAt !== undefined) throw quotaCooldownError(retryAt)
    return accountId
  })()
  if (!persist) return await pending
  const entry: CachedRequestAccount = { targetKey, pending }
  if (accounts) accounts.set(provider, entry)
  else requestAccounts.set(request, new Map([[provider, entry]]))
  try {
    return await pending
  } catch (error) {
    if (requestAccounts.get(request)?.get(provider) === entry) {
      requestAccounts.get(request)?.delete(provider)
    }
    throw error
  }
}

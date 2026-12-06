import { getRawProviderConfig } from "~/lib/config"
import { readXaiCredentialStore } from "~/lib/auth/xai-token"
import { HTTPError } from "~/lib/http/http-error"
import {
  requestContext,
  type RequestContext,
} from "~/lib/http/request-context-store"
import {
  hashSessionCandidate,
  resolveActiveSessionId,
  upstreamClientKeyAffinity,
} from "~/lib/providers/upstream-cooldown"
import {
  getRequestUpstreamQuotaTarget,
  isBalancedAccountStrategy,
  quotaCooldownError,
} from "~/lib/providers/upstream-quota-cooldown"
import { getUsageWorker } from "~/lib/token-usage/runtime"

type OAuthProvider = "github-copilot" | "codex" | "xai"

const requestAccounts = new WeakMap<
  RequestContext,
  Map<OAuthProvider, Promise<string | undefined>>
>()

export function getRequestOAuthSessionAccount(provider: OAuthProvider) {
  const request = requestContext.getStore()
  return request && requestAccounts.get(request)?.get(provider)
}

export function getXaiSessionAccount(options?: { persist?: boolean }) {
  return resolveOAuthSessionAccount(
    "xai",
    async () =>
      (await readXaiCredentialStore())?.accounts.map(
        ({ accountId }) => accountId,
      ) ?? [],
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
  const accounts = requestAccounts.get(request)
  const cached = accounts?.get(provider)
  if (cached) return await cached

  const sessionId = resolveActiveSessionId()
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
  if (accounts) accounts.set(provider, pending)
  else requestAccounts.set(request, new Map([[provider, pending]]))
  try {
    return await pending
  } catch (error) {
    requestAccounts.get(request)?.delete(provider)
    throw error
  }
}

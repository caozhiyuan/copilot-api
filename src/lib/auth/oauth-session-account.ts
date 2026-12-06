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
} from "~/lib/providers/upstream-cooldown"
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

export function getXaiSessionAccount() {
  return resolveOAuthSessionAccount(
    "xai",
    async () =>
      (await readXaiCredentialStore())?.accounts.map(
        ({ accountId }) => accountId,
      ) ?? [],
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
): Promise<string | undefined> {
  const request = requestContext.getStore()
  if (!request) return
  const accounts = requestAccounts.get(request)
  const cached = accounts?.get(provider)
  if (cached) return await cached

  const sessionId = resolveActiveSessionId()
  const config = getRawProviderConfig(provider)
  if (
    !sessionId
    || config?.accountStrategy !== "session-balanced"
    || config.enabled === false
  ) {
    return
  }

  const pending = (async () => {
    const ids = await listAccountIds()
    let preferred: { id: string; score: Buffer } | undefined
    for (const id of ids) {
      const score = hashSessionCandidate(sessionId, id)
      if (!preferred || score.compare(preferred.score) > 0) {
        preferred = { id, score }
      }
    }
    return await getUsageWorker().execute(
      "resolveOAuthSessionAccount",
      provider,
      request.apiKey?.id ?? "",
      sessionId,
      preferred?.id,
    )
  })()
  if (accounts) accounts.set(provider, pending)
  else requestAccounts.set(request, new Map([[provider, pending]]))
  return await pending
}

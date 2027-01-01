import {
  readCodexCredentialStore,
  readCodexCredentials,
  withCredentialFileLock,
} from "@copilot-api/runtime/auth/credential-store"
import {
  isCodexCredentialsExpired,
  type CodexCredentials,
} from "@copilot-api/runtime/auth/oauth/codex"
import {
  getSharedCodexCredentials,
  refreshCodexCredentialsOnce,
} from "@copilot-api/runtime/auth/token"
import {
  sharedOAuth,
  usesSharedOAuth,
} from "@copilot-api/runtime/auth/shared-oauth"
import {
  requestContext,
  type RequestContext,
} from "@copilot-api/runtime/http/request-context-store"
import { PATHS } from "@copilot-api/runtime/storage/paths"

import {
  getOAuthRequestCacheKey,
  resolveOAuthSessionAccount,
  unavailableOAuthSessionAccount,
} from "./oauth-session-account"

type CodexAccess = Pick<
  CodexCredentials,
  "accountId" | "accessToken" | "expiresAt"
>

const requestCredentials = new WeakMap<
  RequestContext,
  {
    targetKey: string | undefined
    pending: Promise<CodexAccess | undefined>
  }
>()

export function getCodexSessionAccount(options?: { persist?: boolean }) {
  return resolveOAuthSessionAccount(
    "codex",
    async () =>
      usesSharedOAuth() ?
        await sharedOAuth().list("codex")
      : ((await readCodexCredentialStore())?.accounts.map(
          ({ accountId }) => accountId,
        ) ?? []),
    options,
  )
}

export async function getCodexSessionCredentials(options?: {
  oauthAccountId?: string
  skipOAuthSession?: boolean
}): Promise<CodexAccess | undefined> {
  const request = requestContext.getStore()
  const shared = usesSharedOAuth()
  if (
    shared
    && (!request || options?.skipOAuthSession || options?.oauthAccountId)
  ) {
    return await getSharedCodexCredentials(options?.oauthAccountId)
  }
  if (options?.oauthAccountId) {
    return await getLocalCodexCredentials(options.oauthAccountId)
  }
  if (!request) return
  const targetKey = getOAuthRequestCacheKey()
  const cached = requestCredentials.get(request)
  if (cached && cached.targetKey === targetKey) return await cached.pending

  const pending = (async () => {
    const accountId = await getCodexSessionAccount()
    if (shared) {
      const sharedCredentials = await getSharedCodexCredentials(accountId)
      if (accountId && !sharedCredentials) {
        throw unavailableOAuthSessionAccount("codex")
      }
      return sharedCredentials
    }
    if (!accountId) return
    return await getLocalCodexCredentials(accountId)
  })()
  const entry = { targetKey, pending }
  requestCredentials.set(request, entry)
  try {
    return await pending
  } catch (error) {
    if (requestCredentials.get(request) === entry) {
      requestCredentials.delete(request)
    }
    throw error
  }
}

async function getLocalCodexCredentials(accountId: string) {
  const credentials = await readCodexCredentials(accountId)
  if (!credentials) throw unavailableOAuthSessionAccount("codex")
  if (!isCodexCredentialsExpired(credentials)) return credentials

  return await withCredentialFileLock(
    `${PATHS.CODEX_CREDENTIAL_PATH}.refresh`,
    async () => {
      const current = await readCodexCredentials(accountId)
      if (!current) throw unavailableOAuthSessionAccount("codex")
      return isCodexCredentialsExpired(current) ?
          await refreshCodexCredentialsOnce(current)
        : current
    },
  )
}

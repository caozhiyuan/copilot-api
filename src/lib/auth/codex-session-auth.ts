import {
  readCodexCredentialStore,
  readCodexCredentials,
  withCredentialFileLock,
} from "@copilot-api/runtime/auth/credential-store"
import {
  isCodexCredentialsExpired,
  type CodexCredentials,
} from "@copilot-api/runtime/auth/oauth/codex"
import { refreshCodexCredentialsOnce } from "@copilot-api/runtime/auth/token"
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

const requestCredentials = new WeakMap<
  RequestContext,
  {
    targetKey: string | undefined
    pending: Promise<CodexCredentials | undefined>
  }
>()

export function getCodexSessionAccount(options?: { persist?: boolean }) {
  return resolveOAuthSessionAccount(
    "codex",
    async () =>
      (await readCodexCredentialStore())?.accounts.map(
        ({ accountId }) => accountId,
      ) ?? [],
    options,
  )
}

export async function getCodexSessionCredentials(): Promise<
  CodexCredentials | undefined
> {
  const request = requestContext.getStore()
  if (!request) return
  const targetKey = getOAuthRequestCacheKey()
  const cached = requestCredentials.get(request)
  if (cached && cached.targetKey === targetKey) return await cached.pending

  const pending = (async () => {
    const accountId = await getCodexSessionAccount()
    if (!accountId) return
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

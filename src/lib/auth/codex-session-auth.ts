import {
  readCodexCredentialStore,
  readCodexCredentials,
  withCredentialFileLock,
} from "~/lib/auth/credential-store"
import {
  isCodexCredentialsExpired,
  type CodexCredentials,
} from "~/lib/auth/oauth/codex"
import { refreshCodexCredentialsOnce } from "~/lib/auth/token"
import {
  requestContext,
  type RequestContext,
} from "~/lib/http/request-context-store"
import { PATHS } from "~/lib/storage/paths"

import {
  resolveOAuthSessionAccount,
  unavailableOAuthSessionAccount,
} from "./oauth-session-account"

const requestCredentials = new WeakMap<
  RequestContext,
  Promise<CodexCredentials | undefined>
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
  const cached = requestCredentials.get(request)
  if (cached) return await cached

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
  requestCredentials.set(request, pending)
  try {
    return await pending
  } catch (error) {
    requestCredentials.delete(request)
    throw error
  }
}

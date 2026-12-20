import { sharedOAuth, usesSharedOAuth } from "./shared-oauth"
import { assertLocalOAuthManagement } from "./shared-rotating-auth"
import { readEditableConfigFromDisk } from "../config"
import { withConfigMutation } from "../config/config-mutation"
import {
  createOAuthCredentialStore,
  withCredentialFileLock,
} from "./credential-store"
import type {
  OAuthAccountSummary,
  OAuthCredentials,
} from "@copilot-api/core/types/oauth"

export function createOAuthAccountManager(options: {
  provider: "codex" | "xai"
  label: string
  credentialPath: () => string
  selectAccount: (accountId: string) => void
}) {
  const store = createOAuthCredentialStore(
    options.label,
    options.credentialPath,
  )
  const withMutationLock = async <T>(operation: () => Promise<T>) => {
    assertLocalOAuthManagement()
    return await withCredentialFileLock(
      `${options.credentialPath()}.accounts`,
      operation,
    )
  }
  const activeId = (accounts: Array<Pick<OAuthCredentials, "accountId">>) =>
    readEditableConfigFromDisk().providers?.[
      options.provider
    ]?.accountId?.trim()
    || (accounts.length === 1 ? accounts[0].accountId : undefined)
  const summarize = (
    account: { accountId: string; alias?: string },
    active: boolean,
  ): OAuthAccountSummary => ({
    accountId: account.accountId,
    ...(account.alias ? { alias: account.alias } : {}),
    active,
  })

  async function findAccount(selector: string) {
    const normalized = selector.trim()
    if (!normalized)
      throw new Error(
        `${options.label} account selector must be a non-empty string`,
      )
    const accounts = (await store.readStore())?.accounts ?? []
    const account =
      accounts.find((candidate) => candidate.accountId === normalized)
      ?? accounts.find(
        (candidate) =>
          candidate.alias?.toLowerCase() === normalized.toLowerCase(),
      )
    if (!account)
      throw new Error(`${options.label} account '${normalized}' was not found`)
    return { account, accounts }
  }

  return {
    store,
    withMutationLock,
    list: async () => {
      if (usesSharedOAuth()) {
        const ids = await sharedOAuth().list(options.provider)
        const active = activeId(ids.map((accountId) => ({ accountId })))
        const entries = await Promise.all(
          ids.map(async (accountId) => {
            const account = await sharedOAuth().read(
              options.provider,
              accountId,
            )
            return account && summarize(account, accountId === active)
          }),
        )
        return entries.filter((account) => account !== null)
      }
      return await withMutationLock(async () => {
        const accounts = (await store.readStore())?.accounts ?? []
        const active = activeId(accounts)
        return accounts.map((account) =>
          summarize(account, account.accountId === active),
        )
      })
    },
    select: (selector: string) =>
      withConfigMutation(() =>
        withMutationLock(async () => {
          const { account } = await findAccount(selector)
          options.selectAccount(account.accountId)
          return summarize(account, true)
        }),
      ),
    remove: (selector: string) =>
      withMutationLock(async () => {
        const { account, accounts } = await findAccount(selector)
        if (account.accountId === activeId(accounts))
          throw new Error(
            `${options.label} account '${account.accountId}' is currently in use; switch to another account before removing it`,
          )
        const removed = await store.removeCredentials(account.accountId)
        return summarize(removed, false)
      }),
    clear: () => withMutationLock(() => store.clearCredentials()),
  }
}

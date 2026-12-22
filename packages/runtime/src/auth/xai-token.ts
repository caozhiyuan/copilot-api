import {
  getRawProviderConfig,
  readEditableConfigFromDisk,
  setProviderConfig,
  type ProviderConfig,
} from "../config"
import { withConfigMutation } from "../config/config-mutation"
import { withCredentialFileLock } from "./credential-store"
import { sharedOAuth, usesSharedOAuth } from "./shared-oauth"
import {
  assertLocalOAuthManagement,
  getSharedOAuthAccountId,
} from "./shared-rotating-auth"
import { createOAuthAccountManager } from "./oauth-accounts"
import { assertProviderOAuthRevision } from "./provider-oauth-revision"
import {
  isXaiCredentialsExpired,
  refreshXaiCredentials,
  XAI_API_BASE_URL,
  type XaiCredentials,
} from "./oauth/xai"
import { PATHS } from "../storage/paths"
import {
  requestContext,
  type RequestContext,
} from "../http/request-context-store"

function syncXaiProviderConfig(accountId: string, enable = false): void {
  const {
    apiKey: _apiKey,
    modelsDevProviderId: _catalog,
    ...existing
  } = readEditableConfigFromDisk().providers?.xai ?? {}
  setProviderConfig("xai", {
    ...existing,
    type: "openai-responses",
    enabled: enable ? true : existing.enabled,
    baseUrl: XAI_API_BASE_URL,
    authType: "oauth2",
    accountId,
    pricingCurrency: "USD",
  })
}

const xaiAccounts = createOAuthAccountManager({
  provider: "xai",
  label: "xAI",
  credentialPath: () => PATHS.XAI_CREDENTIAL_PATH,
  selectAccount: (accountId) => syncXaiProviderConfig(accountId),
})
export const getXaiAccounts = xaiAccounts.list
export const readXaiCredentialStore = xaiAccounts.store.readStore
export const selectXaiAccount = xaiAccounts.select
export const removeXaiAccount = xaiAccounts.remove
export const clearXaiAccounts = xaiAccounts.clear

export async function readXaiCredentials(
  accountId = getRawProviderConfig("xai")?.accountId,
): Promise<XaiCredentials | null> {
  if (usesSharedOAuth()) {
    const id = await getSharedOAuthAccountId("xai", accountId)
    return id ? await sharedOAuth().read("xai", id) : null
  }
  return await xaiAccounts.store.readCredentials(accountId)
}

export async function persistXaiCredentials(
  credentials: XaiCredentials,
  options: { alias?: string; providerRevision?: string | null } = {},
): Promise<void> {
  assertLocalOAuthManagement()
  return await withConfigMutation(() =>
    xaiAccounts.withMutationLock(async () => {
      assertProviderOAuthRevision("xai", options.providerRevision)
      await xaiAccounts.store.writeCredentials(credentials, {
        alias: options.alias,
      })
      syncXaiProviderConfig(credentials.accountId, true)
    }),
  )
}

const refreshInFlight = new Map<string, Promise<string | null>>()
const pendingPersistence = new Map<string, XaiCredentials>()
type XaiAuthContext = Pick<XaiCredentials, "accessToken" | "accountId">
const requestAuthContexts = new WeakMap<
  RequestContext,
  {
    accountId?: string
    config: ProviderConfig | null
    auth: Promise<XaiAuthContext | null>
  }
>()

export async function getXaiAccessToken(): Promise<string | null> {
  return (await getXaiAuthContext())?.accessToken ?? null
}

export async function getXaiAuthContext(
  accountId?: string,
): Promise<XaiAuthContext | null> {
  const request = requestContext.getStore()
  if (!request) return await loadXaiAuthContext(accountId)

  const config = getRawProviderConfig("xai")
  const cached = requestAuthContexts.get(request)
  if (cached?.config === config && cached.accountId === accountId)
    return cached.auth

  const auth = loadXaiAuthContext(accountId)
  requestAuthContexts.set(request, { accountId, config, auth })
  try {
    return await auth
  } catch (error) {
    if (requestAuthContexts.get(request)?.auth === auth)
      requestAuthContexts.delete(request)
    throw error
  }
}

async function loadXaiAuthContext(
  accountId?: string,
): Promise<XaiAuthContext | null> {
  if (usesSharedOAuth()) {
    const id = await getSharedOAuthAccountId("xai", accountId)
    if (!id) return null
    const credentials = await sharedOAuth().resolveAccess(
      "xai",
      id,
      (current) => !isXaiCredentialsExpired(current),
      async (current) => ({
        ...current,
        ...(await refreshXaiCredentials(current)),
      }),
    )
    return credentials ?
        {
          accessToken: credentials.accessToken,
          accountId: credentials.accountId,
        }
      : null
  }
  const credentials = await readXaiCredentials(accountId)
  if (!credentials) return null
  const accessToken =
    isXaiCredentialsExpired(credentials) ?
      await refreshXaiAccessToken(credentials)
    : credentials.accessToken
  return accessToken ? { accessToken, accountId: credentials.accountId } : null
}

async function refreshXaiAccessToken(
  credentials: XaiCredentials,
): Promise<string | null> {
  const key = `${credentials.accountId}:${credentials.refreshToken}`
  const inFlight = refreshInFlight.get(key)
  if (inFlight) return await inFlight

  const refresh = withCredentialFileLock(
    `${PATHS.XAI_CREDENTIAL_PATH}.refresh`,
    async () => {
      const current = await readXaiCredentials(credentials.accountId)
      if (!current) return null
      if (!isXaiCredentialsExpired(current)) return current.accessToken
      const currentKey = `${current.accountId}:${current.refreshToken}`
      const refreshed =
        pendingPersistence.get(currentKey)
        ?? (await refreshXaiCredentials(current))
      pendingPersistence.set(currentKey, refreshed)
      await xaiAccounts.store.writeCredentials(refreshed, {
        insertIfMissing: false,
        expectedRefreshToken: current.refreshToken,
      })
      pendingPersistence.delete(currentKey)
      return (
        (await readXaiCredentials(credentials.accountId))?.accessToken ?? null
      )
    },
  ).finally(() => {
    refreshInFlight.delete(key)
  })
  refreshInFlight.set(key, refresh)
  return await refresh
}

import { decodeJwtClaims } from "../auth/oauth/jwt"
import { requestContext } from "../http/request-context-store"
import type { ResolvedProviderConfig } from "@copilot-api/core/types/config"
import { GITHUB_COPILOT_PROVIDER } from "./github-copilot-provider"
import { getCredentialSlotId } from "./upstream-cooldown"

const entraObjectIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

function entraId(value: unknown): string | undefined {
  return typeof value === "string" && entraObjectIdPattern.test(value) ?
      value.toLowerCase()
    : undefined
}

function getAzureEntraCredential(accessToken: string): string {
  const claims = decodeJwtClaims(accessToken)
  const objectId = entraId(claims?.oid)
  if (!objectId) return "azure-entra"
  const tenantId = entraId(claims?.tid)
  return tenantId ?
      `azure-entra:${tenantId}/${objectId}`
    : `azure-entra:${objectId}`
}

export function getProviderUpstreamCredential(
  provider: ResolvedProviderConfig,
): string | undefined {
  if (provider.authType === "azure-entra")
    return getAzureEntraCredential(provider.apiKey)
  if (provider.authType === "oauth2") return provider.oauthAccountId
  const key = provider.apiKey
  if (!key) return undefined
  const fingerprint = getCredentialSlotId(key)
  const suffix = key.slice(-4)
  return key.length >= 16 && /^[\w-]{4}$/u.test(suffix) ?
      `****${suffix} (${fingerprint})`
    : fingerprint
}

export function selectProviderConfigByUpstreamCredential(
  providerConfig: ResolvedProviderConfig,
  credential: string | null | undefined,
): ResolvedProviderConfig {
  if (
    !credential
    || providerConfig.authType === "oauth2"
    || providerConfig.authType === "azure-entra"
  ) {
    return providerConfig
  }
  const keys = [
    ...(providerConfig.apiKey ? [providerConfig.apiKey] : []),
    ...(providerConfig.apiKeys ?? []),
  ]
  const matchedKey = keys.find(
    (apiKey) =>
      getProviderUpstreamCredential({ ...providerConfig, apiKey })
      === credential,
  )
  return matchedKey && matchedKey !== providerConfig.apiKey ?
      { ...providerConfig, apiKey: matchedKey }
    : providerConfig
}

export function rememberUpstreamCredential(
  provider: string,
  credential: string | undefined,
): void {
  const context = requestContext.getStore()
  if (!context) return
  if (credential === undefined) {
    context.upstreamCredentials?.delete(provider)
  } else {
    context.upstreamCredentials ??= new Map()
    context.upstreamCredentials.set(provider, credential)
    const attempt = context.trace?.attempts.at(-1)
    if (attempt?.provider === provider)
      attempt.account = getCredentialSlotId(credential)
  }
}

export function rememberCopilotCredential(userName?: string): void {
  const login = userName?.trim()
  rememberUpstreamCredential(
    GITHUB_COPILOT_PROVIDER,
    login ? `github:${login}` : undefined,
  )
}

import consola from "consola"

import {
  getRawProviderConfig,
  getProviderConfig,
  type ResolvedProviderConfig,
} from "~/lib/config"
import {
  parseProviderModelAlias,
  type ProviderModelAlias,
} from "~/lib/catalog/provider-model"
import { HTTPError } from "~/lib/http/http-error"
import { upstreamCooldownTracker } from "~/lib/providers/upstream-cooldown"
import { state } from "~/lib/state"
import { listCodexFailoverAccountIds, setupCodexToken } from "~/lib/auth/token"
import { getXaiAccessToken } from "~/lib/auth/xai-token"
import { XAI_API_BASE_URL } from "~/lib/auth/oauth/xai"

const AZURE_OPENAI_SCOPE = "https://cognitiveservices.azure.com/.default"
const CODEX_ACCOUNT_POOL_SCOPE = "codex:accounts"

type AzureAccessTokenProvider = () => Promise<string>

let cachedAzureAccessTokenProvider: Promise<AzureAccessTokenProvider> | null =
  null

/**
 * Lazily creates the Entra token provider on first use and reuses it
 * afterwards. Importing @azure/identity eagerly adds ~0.5s to every process
 * startup, and constructing a new DefaultAzureCredential per call would drop
 * the token cache, so both the import and the credential are singletons.
 */
async function getAzureAccessTokenProvider(): Promise<AzureAccessTokenProvider> {
  cachedAzureAccessTokenProvider ??= (async () => {
    try {
      const { DefaultAzureCredential, getBearerTokenProvider } = await import(
        "@azure/identity"
      )
      return getBearerTokenProvider(
        new DefaultAzureCredential(),
        AZURE_OPENAI_SCOPE,
      )
    } catch (error) {
      cachedAzureAccessTokenProvider = null
      throw error
    }
  })()
  return cachedAzureAccessTokenProvider
}

async function getDefaultAzureAccessToken(): Promise<string> {
  return (await getAzureAccessTokenProvider())()
}

function isMissingCodexCredentialsError(error: unknown): boolean {
  return (
    error instanceof Error
    && error.message
      === "Codex credentials not found. Run `copilot-api auth login --provider codex` first."
  )
}

function parseCodexRefreshFailureStatus(error: unknown): number | null {
  if (!(error instanceof Error)) {
    return null
  }
  if (error.message.startsWith("Codex token refresh timed out")) {
    return 503
  }
  const match = /^Codex token refresh failed \((\d{3})\)/u.exec(error.message)
  if (!match) {
    return null
  }
  const parsed = Number(match[1])
  if (parsed === 400) {
    return 401
  }
  return parsed >= 400 && parsed <= 599 ? parsed : 503
}

function wrapCodexRefreshError(error: Error, status: number): HTTPError {
  return new HTTPError(
    error.message,
    Response.json(
      {
        error: {
          message: error.message,
          type: status >= 500 ? "upstream_error" : "authentication_error",
        },
      },
      { status },
    ),
  )
}

export async function resolveProviderConfig(
  providerName: string,
  getAzureAccessToken: () => Promise<string> = getDefaultAzureAccessToken,
): Promise<ResolvedProviderConfig | null> {
  const normalizedProviderName = providerName.trim()
  if (!normalizedProviderName) {
    return null
  }

  if (normalizedProviderName === "codex") {
    const rawProviderConfig = getRawProviderConfig(normalizedProviderName)
    if (rawProviderConfig?.enabled === false) {
      return null
    }

    const configuredAccountId = rawProviderConfig?.accountId?.trim()
    let skipPrimarySetup = false
    if (
      configuredAccountId
      && upstreamCooldownTracker.getCooldownRemainingMs(
        CODEX_ACCOUNT_POOL_SCOPE,
        configuredAccountId,
      ) > 0
    ) {
      const failoverAccounts = await listCodexFailoverAccountIds().catch(
        () => [],
      )
      skipPrimarySetup = failoverAccounts.length > 1
    }

    if (!skipPrimarySetup) {
      try {
        await setupCodexToken()
      } catch (error) {
        if (isMissingCodexCredentialsError(error)) {
          return null
        }
        const refreshStatus = parseCodexRefreshFailureStatus(error)
        if (refreshStatus !== null && error instanceof Error) {
          const failoverAccounts = await listCodexFailoverAccountIds().catch(
            () => [],
          )
          if (configuredAccountId && failoverAccounts.length > 1) {
            const failureKind = refreshStatus >= 500 ? "transient" : "auth"
            const cooldownMs = upstreamCooldownTracker.recordFailure(
              CODEX_ACCOUNT_POOL_SCOPE,
              configuredAccountId,
              { kind: failureKind, status: refreshStatus },
            )
            consola.warn(
              `Primary Codex account '${configuredAccountId}' token refresh failed (${refreshStatus}), cooling down ${Math.round(cooldownMs / 1000)}s and deferring to failover accounts`,
            )
          } else {
            throw wrapCodexRefreshError(error, refreshStatus)
          }
        } else {
          throw error
        }
      }
    }

    const providerConfig = getProviderConfig(normalizedProviderName)
    if (!providerConfig) {
      return null
    }

    return {
      ...providerConfig,
      apiKey: state.codexAccessToken ?? providerConfig.apiKey,
    }
  }

  const providerConfig = getProviderConfig(normalizedProviderName)
  if (providerConfig?.name === "xai" && providerConfig.authType === "oauth2") {
    const accessToken = await getXaiAccessToken()
    return accessToken ?
        {
          ...providerConfig,
          baseUrl:
            providerConfig.baseUrl === "https://api.x.ai" ?
              XAI_API_BASE_URL
            : providerConfig.baseUrl,
          apiKey: accessToken,
        }
      : null
  }
  if (providerConfig?.authType !== "azure-entra") {
    return providerConfig
  }

  try {
    return { ...providerConfig, apiKey: await getAzureAccessToken() }
  } catch (error) {
    throw new Error(
      `Failed to acquire Azure Entra token for provider '${normalizedProviderName}': ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    )
  }
}

export type ProviderConfigResolver = typeof resolveProviderConfig

/**
 * Returns the parsed "provider/model" alias only when that provider is
 * actually configured, otherwise null so the caller falls through to its
 * default flow. GitHub Copilot enterprise models can ship with namespaced ids
 * such as "org/family/model": without this check the first segment is
 * misrouted to a non-existent provider and surfaced as a 400/404.
 */
export async function ensureConfiguredProviderModelAlias(
  alias: ProviderModelAlias | null,
  resolveConfig: ProviderConfigResolver = resolveProviderConfig,
): Promise<ProviderModelAlias | null> {
  if (!alias) {
    return null
  }

  return (await resolveConfig(alias.provider)) ? alias : null
}

/** parseProviderModelAlias + ensureConfiguredProviderModelAlias. */
export async function resolveConfiguredProviderModelAlias(
  model: string,
  resolveConfig: ProviderConfigResolver = resolveProviderConfig,
): Promise<ProviderModelAlias | null> {
  return ensureConfiguredProviderModelAlias(
    parseProviderModelAlias(model),
    resolveConfig,
  )
}

import {
  getRawProviderConfig,
  getProviderConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import {
  parseProviderModelAlias,
  type ProviderModelAlias,
} from "~/lib/catalog/provider-model"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import { state } from "@copilot-api/runtime/state"
import { getCodexSessionCredentials } from "~/lib/auth/codex-session-auth"
import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import { setupCodexToken } from "@copilot-api/runtime/auth/token"
import { getXaiAuthContext } from "@copilot-api/runtime/auth/xai-token"
import {
  getXaiSessionAccount,
  unavailableOAuthSessionAccount,
} from "~/lib/auth/oauth-session-account"
import { XAI_API_BASE_URL } from "@copilot-api/runtime/auth/oauth/xai"
import {
  getRequestUpstreamQuotaTarget,
  setRequestUpstreamQuotaTarget,
} from "~/lib/providers/upstream-quota-cooldown"

const AZURE_OPENAI_SCOPE = "https://cognitiveservices.azure.com/.default"
const AZURE_FOUNDRY_SCOPE = "https://ai.azure.com/.default"

type AzureAccessTokenProvider = () => Promise<string>

let azureCredential:
  import("@azure/identity").DefaultAzureCredential | undefined
const azureTokenProviders = new Map<string, AzureAccessTokenProvider>()

/**
 * Lazily creates the Entra token provider on first use and reuses it
 * afterwards. Importing @azure/identity eagerly adds ~0.5s to every process
 * startup, and constructing a new DefaultAzureCredential per call would drop
 * the token cache, so both the import and the credential are singletons.
 */
async function getDefaultAzureAccessToken(scope: string): Promise<string> {
  const { DefaultAzureCredential, getBearerTokenProvider } =
    await import("@azure/identity")
  let provider = azureTokenProviders.get(scope)
  if (!provider) {
    azureCredential ??= new DefaultAzureCredential()
    provider = getBearerTokenProvider(azureCredential, scope)
    azureTokenProviders.set(scope, provider)
  }
  return provider()
}

function isMissingCodexCredentialsError(error: unknown): boolean {
  return (
    error instanceof Error
    && error.message
      === "Codex credentials not found. Run `copilot-api auth login --provider codex` first."
  )
}

function toCodexRefreshHttpError(error: unknown): HTTPError | null {
  if (!(error instanceof Error)) return null

  const match = /^Codex token refresh failed \((\d{3})\)/u.exec(error.message)
  if (!match && !error.message.startsWith("Codex token refresh timed out")) {
    return null
  }
  const upstreamStatus = match ? Number(match[1]) : 503
  const status =
    upstreamStatus === 400 ? 401
    : upstreamStatus >= 400 && upstreamStatus <= 599 ? upstreamStatus
    : 503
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
  getAzureAccessToken: (
    scope: string,
  ) => Promise<string> = getDefaultAzureAccessToken,
  options?: { oauthAccountId?: string; skipOAuthSession?: boolean },
): Promise<ResolvedProviderConfig | null> {
  const normalizedProviderName = providerName.trim()
  if (!normalizedProviderName) {
    return null
  }

  if (normalizedProviderName === "codex") {
    const rawProviderConfig = getRawProviderConfig(normalizedProviderName)
    const shared = usesSharedOAuth()
    if (
      rawProviderConfig?.enabled === false
      || (shared && !rawProviderConfig)
    ) {
      return null
    }

    let credentials: Awaited<ReturnType<typeof getCodexSessionCredentials>>
    try {
      credentials =
        !shared && options?.skipOAuthSession ?
          undefined
        : await getCodexSessionCredentials(options)
      if (!credentials) {
        if (shared) return null
        await setupCodexToken()
      }
    } catch (error) {
      if (isMissingCodexCredentialsError(error)) {
        return null
      }
      throw toCodexRefreshHttpError(error) ?? error
    }

    const providerConfig = getProviderConfig(normalizedProviderName)
    if (!providerConfig) {
      return null
    }

    if (shared && credentials) {
      return {
        ...providerConfig,
        apiKey: credentials.accessToken,
        oauthAccountId: credentials.accountId,
      }
    }
    return {
      ...providerConfig,
      apiKey:
        credentials?.accessToken
        ?? state.codexAccessToken
        ?? providerConfig.apiKey,
      oauthAccountId: credentials?.accountId ?? state.codexAccountId,
    }
  }

  const providerConfig = getProviderConfig(normalizedProviderName)
  if (providerConfig?.name === "xai" && providerConfig.authType === "oauth2") {
    const accountId =
      options?.oauthAccountId
      ?? (options?.skipOAuthSession ? undefined : await getXaiSessionAccount())
    const auth = await getXaiAuthContext(accountId)
    if (accountId && !auth) throw unavailableOAuthSessionAccount("xai")
    return auth ?
        {
          ...providerConfig,
          baseUrl:
            providerConfig.baseUrl === "https://api.x.ai" ?
              XAI_API_BASE_URL
            : providerConfig.baseUrl,
          apiKey: auth.accessToken,
          oauthAccountId: auth.accountId,
        }
      : null
  }
  if (options?.oauthAccountId) return null
  if (providerConfig?.authType !== "azure-entra") {
    return providerConfig
  }

  try {
    const scope =
      providerConfig.modelsDevProviderId === "azure" ?
        AZURE_FOUNDRY_SCOPE
      : AZURE_OPENAI_SCOPE
    return { ...providerConfig, apiKey: await getAzureAccessToken(scope) }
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

  setRequestUpstreamQuotaTarget(
    alias.model,
    getRequestUpstreamQuotaTarget().serviceTier,
  )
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

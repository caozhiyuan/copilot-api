import {
  AZURE_OPENAI_EXAMPLE,
  AZURE_OPENAI_TYPES,
  normalizeAzureEndpoint,
} from "@copilot-api/core/azure-openai"
import type {
  CustomProviderAuthType,
  ProviderAuthInput,
  ProviderAuthTypeInput,
} from "@copilot-api/core/types/admin"

import {
  isSupportedProviderType,
  listEnabledProviders,
  normalizeProviderBaseUrl,
  readEditableConfigFromDisk,
  setProviderConfig,
  type ProviderAuthType,
  type ProviderConfig,
  type ProviderType,
} from "./index"
import {
  QUICK_PROVIDER_CONFIGS,
  type QuickProviderName,
} from "./quick-providers"

export type { ProviderAuthInput, ProviderAuthTypeInput }

const CUSTOM_PROVIDER_AUTH_TYPES: ReadonlyArray<CustomProviderAuthType> = [
  "x-api-key",
  "x-goog-api-key",
  "authorization",
]

export interface ProviderAuthResult {
  success: true
  mode: "provider"
  providers: Array<string>
}

export interface ProviderAuthDependencies {
  getEnabledProviders?: () => Array<string>
  getRawProviderConfig?: (name: string) => ProviderConfig | null
  setProviderConfig?: (name: string, provider: ProviderConfig) => ProviderConfig
}

function isCustomProviderAuthType(value: string): value is ProviderAuthType {
  return CUSTOM_PROVIDER_AUTH_TYPES.includes(
    value as (typeof CUSTOM_PROVIDER_AUTH_TYPES)[number],
  )
}

export function isQuickProviderAuthName(
  value: string,
): value is QuickProviderName {
  return Object.hasOwn(QUICK_PROVIDER_CONFIGS, value)
}

export function assertCustomProviderName(providerName: string): void {
  if (!providerName) {
    throw new Error("Provider name must be a non-empty string")
  }

  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(providerName)) {
    throw new Error(
      "Provider name must start with a letter or number and contain only letters, numbers, underscores, or hyphens",
    )
  }

  const normalized = providerName.toLowerCase()
  if (
    normalized === "copilot"
    || normalized === "github-copilot"
    || normalized === "codex"
  ) {
    throw new Error(
      `Provider name '${providerName}' is reserved for a builtin provider`,
    )
  }

  if (normalized === "console" || normalized === "admin") {
    throw new Error(
      `Provider name '${providerName}' is reserved for a gateway route`,
    )
  }
}

function resolveInputAuthType(
  authType: string | undefined,
  azure: boolean,
): ProviderAuthType | undefined {
  if (azure) {
    if (authType && authType !== "__default__" && authType !== "azure-entra") {
      throw new Error("Azure requires Microsoft Entra ID")
    }
    return "azure-entra"
  }
  if (!authType || authType === "__default__") {
    return undefined
  }

  if (isCustomProviderAuthType(authType)) {
    return authType
  }

  throw new Error("No provider auth type selected")
}

function normalizeRequiredApiKeys(apiKey: string | undefined): Array<string> {
  if (typeof apiKey !== "string") {
    throw new Error("apiKey must be a non-empty string")
  }
  const keys: Array<string> = []
  const seen = new Set<string>()
  for (const line of apiKey.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    keys.push(trimmed)
  }
  if (keys.length === 0) {
    throw new Error("apiKey must be a non-empty string")
  }
  return keys
}

function normalizeRequiredBaseUrl(baseUrl: string): string {
  if (typeof baseUrl !== "string") {
    throw new Error("baseUrl must be a non-empty string")
  }
  const normalizedBaseUrl = normalizeProviderBaseUrl(baseUrl)
  if (!normalizedBaseUrl) {
    throw new Error("baseUrl must be a non-empty string")
  }
  return normalizedBaseUrl
}

function normalizeProviderType(type: string): ProviderType {
  if (typeof type !== "string" || !isSupportedProviderType(type)) {
    throw new Error("No provider type selected")
  }
  return type
}

function buildProviderConfig(
  existingProviderConfig: ProviderConfig,
  options: {
    apiKeys: Array<string>
    authType?: ProviderAuthType
    baseUrl: string
    pricingCurrency?: string
    type: ProviderType
    modelsDevProviderId?: string
  },
): ProviderConfig {
  return {
    type: options.type,
    enabled: true,
    baseUrl: options.baseUrl,
    ...(options.modelsDevProviderId ?
      { modelsDevProviderId: options.modelsDevProviderId }
    : {}),
    ...(options.apiKeys.length ? { apiKey: options.apiKeys[0] } : {}),
    ...(options.apiKeys.length > 1 ? { apiKeys: options.apiKeys } : {}),
    ...(options.apiKeys.length && existingProviderConfig.apiKeyStrategy ?
      { apiKeyStrategy: existingProviderConfig.apiKeyStrategy }
    : {}),
    ...(options.authType ? { authType: options.authType } : {}),
    pricingCurrency:
      options.pricingCurrency ?? existingProviderConfig.pricingCurrency,
    ...(existingProviderConfig.agentsModels !== undefined ?
      { agentsModels: existingProviderConfig.agentsModels }
    : {}),
    ...(existingProviderConfig.models ?
      { models: existingProviderConfig.models }
    : {}),
  }
}

export function configureProviderAuth(
  input: ProviderAuthInput,
  dependencies: ProviderAuthDependencies = {},
): ProviderAuthResult {
  const readProviderConfig =
    dependencies.getRawProviderConfig
    ?? ((name: string) =>
      readEditableConfigFromDisk().providers?.[name] ?? null)
  const writeProviderConfig =
    dependencies.setProviderConfig ?? setProviderConfig
  const getEnabledProviders =
    dependencies.getEnabledProviders ?? listEnabledProviders

  if (input.provider === "custom") {
    const providerName = typeof input.name === "string" ? input.name.trim() : ""
    assertCustomProviderName(providerName)

    const type = normalizeProviderType(input.type)
    const existingProviderConfig = readProviderConfig(providerName) ?? {}
    const modelsDevProviderId =
      (
        typeof input.modelsDevProviderId === "string"
        && input.modelsDevProviderId.trim()
      ) ?
        input.modelsDevProviderId.trim()
      : undefined

    const azure = modelsDevProviderId === "azure"
    const authType = resolveInputAuthType(input.authType, azure)
    const baseUrl = normalizeRequiredBaseUrl(input.baseUrl)
    const endpoint =
      azure ? normalizeAzureEndpoint(baseUrl, type === "anthropic") : baseUrl
    if (!endpoint)
      throw new Error(
        `Expected an Azure OpenAI URL such as ${AZURE_OPENAI_EXAMPLE}`,
      )
    if (azure && !AZURE_OPENAI_TYPES.some((value) => value === type)) {
      throw new Error("Unsupported Azure provider type")
    }

    writeProviderConfig(
      providerName,
      buildProviderConfig(existingProviderConfig, {
        apiKeys:
          authType === "azure-entra" ?
            []
          : normalizeRequiredApiKeys(input.apiKey),
        authType,
        baseUrl: endpoint,
        modelsDevProviderId,
        type,
      }),
    )

    return {
      success: true,
      mode: "provider",
      providers: getEnabledProviders(),
    }
  }

  if (
    typeof input.provider !== "string"
    || !isQuickProviderAuthName(input.provider)
  ) {
    throw new Error("Unsupported provider")
  }

  const quickProviderConfig = QUICK_PROVIDER_CONFIGS[input.provider]
  const type =
    quickProviderConfig.editableType ?
      normalizeProviderType(input.type ?? quickProviderConfig.type)
    : quickProviderConfig.type
  const baseUrl = normalizeRequiredBaseUrl(
    (typeof input.baseUrl === "string" ? input.baseUrl.trim() : "")
      || quickProviderConfig.baseUrl,
  )
  const existingProviderConfig = readProviderConfig(input.provider) ?? {}

  writeProviderConfig(
    input.provider,
    buildProviderConfig(existingProviderConfig, {
      apiKeys: normalizeRequiredApiKeys(input.apiKey),
      baseUrl,
      pricingCurrency: quickProviderConfig.pricingCurrency,
      type,
    }),
  )

  return {
    success: true,
    mode: "provider",
    providers: getEnabledProviders(),
  }
}

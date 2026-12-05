import type { ProviderApiKeyStrategy } from "./config"

export type ProviderModelOptions = Record<string, Array<string>>

export interface ProviderManagementConfig {
  configPath: string
  providers: Array<{
    name: string
    type: string
    enabled: boolean
    agentsModels?: Array<string>
    apiKeyStrategy?: ProviderApiKeyStrategy
  }>
}

export interface ProviderManagementUpdate {
  providers?: Record<
    string,
    {
      enabled?: boolean
      agentsModels?: Array<string> | null
      apiKeyStrategy?: ProviderApiKeyStrategy
    }
  >
}

import type { ProviderAccountStrategy, ProviderApiKeyStrategy } from "./config"

export type ProviderModelOptions = Record<string, Array<string>>

export interface ProviderManagementConfig {
  configPath: string
  revision?: string
  providers: Array<{
    name: string
    type: string
    enabled: boolean
    agentsModels?: Array<string>
    apiKeyStrategy?: ProviderApiKeyStrategy
    accountStrategy?: ProviderAccountStrategy
    removable?: boolean
  }>
}

export interface ProviderManagementUpdate {
  revision?: string
  providers?: Record<
    string,
    {
      enabled?: boolean
      agentsModels?: Array<string> | null
      apiKeyStrategy?: ProviderApiKeyStrategy
      accountStrategy?: ProviderAccountStrategy
    }
  >
}

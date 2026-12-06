import { Hono } from "hono"

import { readSelectedGitHubToken } from "~/lib/auth/copilot-accounts"
import { readGitHubTokenFromEnv } from "~/lib/auth/credential-store"
import { loadProviderModelOptions } from "~/lib/catalog/provider-model-options"
import {
  readEditableConfigFromDisk,
  writeConfigToDisk,
  type AppConfig,
} from "~/lib/config"
import { reloadServerConfig } from "~/lib/config/config-reload"
import {
  applyProviderManagementDelete,
  applyProviderManagementUpdate,
  clearRemovedProviderCredentials,
  getProviderManagementConfig,
  type ProviderManagementConfig,
} from "~/lib/config/provider-management"
import { forwardError } from "~/lib/http/error"
import { GITHUB_COPILOT_PROVIDER } from "~/lib/providers/github-copilot-provider"
import { state } from "~/lib/state"

function isCopilotManagedExternally(): boolean {
  return state.githubTokenSource === "cli" || Boolean(readGitHubTokenFromEnv())
}

async function hasAvailableGitHubCopilot(): Promise<boolean> {
  return Boolean(
    state.githubToken
      ?? readGitHubTokenFromEnv()
      ?? (await readSelectedGitHubToken()),
  )
}

async function filterAvailableProviders(
  config: ProviderManagementConfig,
): Promise<ProviderManagementConfig> {
  const hasCopilotToken = await hasAvailableGitHubCopilot()
  if (!hasCopilotToken) {
    return {
      ...config,
      providers: config.providers.filter(
        (provider) => provider.name !== GITHUB_COPILOT_PROVIDER,
      ),
    }
  }

  if (!isCopilotManagedExternally()) return config

  return {
    ...config,
    providers: config.providers.map((provider) =>
      provider.name === GITHUB_COPILOT_PROVIDER ?
        { ...provider, removable: false }
      : provider,
    ),
  }
}

export const providersAdminRoutes = new Hono()

providersAdminRoutes.get("/", async (c) => {
  try {
    return c.json(await filterAvailableProviders(getProviderManagementConfig()))
  } catch (error) {
    return forwardError(c, error)
  }
})

providersAdminRoutes.put("/", async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json(
      {
        error: {
          message: "Invalid JSON request body.",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  let currentConfig: AppConfig
  try {
    currentConfig = readEditableConfigFromDisk()
  } catch (error) {
    return forwardError(c, error)
  }

  let updatedConfig: AppConfig
  try {
    updatedConfig = applyProviderManagementUpdate(currentConfig, body)
  } catch (error) {
    return c.json(
      {
        error: {
          message: error instanceof Error ? error.message : String(error),
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  try {
    // Persist without invalidating the in-memory cache first so reloadServerConfig()
    // compares the previous cached config against the new disk state (for example,
    // re-enabling github-copilot restarts its token and model refresh loops).
    writeConfigToDisk(updatedConfig)
    await reloadServerConfig()
    return c.json(
      await filterAvailableProviders(
        getProviderManagementConfig(updatedConfig),
      ),
    )
  } catch (error) {
    return forwardError(c, error)
  }
})

providersAdminRoutes.delete("/:name", async (c) => {
  const name = c.req.param("name")

  let currentConfig: AppConfig
  let hasCopilotToken: boolean
  try {
    currentConfig = readEditableConfigFromDisk()
    hasCopilotToken = await hasAvailableGitHubCopilot()
  } catch (error) {
    return forwardError(c, error)
  }

  let deleted: ReturnType<typeof applyProviderManagementDelete>
  try {
    deleted = applyProviderManagementDelete(currentConfig, name, {
      hasGitHubCopilot: hasCopilotToken,
      copilotRemovable: !isCopilotManagedExternally(),
    })
  } catch (error) {
    return c.json(
      {
        error: {
          message: error instanceof Error ? error.message : String(error),
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  try {
    await clearRemovedProviderCredentials(deleted.removedOAuthProvider)
    writeConfigToDisk(deleted.config)
    await reloadServerConfig()
    return c.json(
      await filterAvailableProviders(
        getProviderManagementConfig(deleted.config),
      ),
    )
  } catch (error) {
    return forwardError(c, error)
  }
})

providersAdminRoutes.get("/model-options", async (c) => {
  try {
    return c.json(await loadProviderModelOptions())
  } catch (error) {
    return forwardError(c, error)
  }
})

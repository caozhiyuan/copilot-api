import { ipcMain } from 'electron'

import {
  getCopilotAccounts,
  removeCopilotAccount,
  saveCopilotAccount,
  selectCopilotAccount,
} from '@copilot-api/runtime/auth/copilot-accounts'
import { CodexOAuthError } from '@copilot-api/runtime/auth/oauth/codex'
import { readProviderOAuthRevision } from '@copilot-api/runtime/auth/provider-oauth-revision'
import {
  XaiOAuthError,
  type XaiAuthInfo,
} from '@copilot-api/runtime/auth/oauth/xai'
import {
  getXaiAccounts,
  removeXaiAccount,
  selectXaiAccount,
} from '@copilot-api/runtime/auth/xai-token'
import { loadModelsDevProviderOptions } from '@copilot-api/runtime/catalog/models-dev-cache'
import { withConfigMutation } from '@copilot-api/runtime/config/config-mutation'
import {
  removeConfiguredApiKey,
  upsertConfiguredApiKey,
} from '@copilot-api/runtime/config/config-store'
import {
  clearToken,
  getCopilotAccountType,
  getDeviceCode,
  getGitHubUser,
  pollAccessToken,
  saveToken,
} from '../auth'
import {
  createDeviceFlowStarter,
  createDeviceFlowTokenHandler,
} from '../device-flow'
import { tMain } from '../i18n'
import { createOAuthLoginFlow } from '../oauth-login'
import {
  configureProviderWithAuthStatus,
  getDesktopAuthStatus,
  getDesktopCodexAccounts,
  loginCodexForDesktop,
  loginXaiForDesktop,
  removeCodexAccountForDesktop,
  selectCodexAccountForDesktop,
  updateDesktopAccount,
} from '../provider-auth'
import {
  parseApiKeyQuotaUsage,
  readManagedApiKeys,
  readManagedApiKeyOptions,
  readManagedApiKeyPage,
  readServerKeysConfig,
  writeServerKeysConfig,
} from '../server-auth-config'
import { getServerBaseUrl, isRunning } from '../server-manager'
import { readSettings, writeSettings } from '../settings-store'
import type {
  AuthResult,
  CodexLoginInput,
  ClientKeyOptionsQuery,
  ClientKeyPageQuery,
  CopilotDeviceCodeInfo,
  CopilotLoginInput,
  GatewayApiKeyConfig,
  ProviderAuthInput,
  ServerKeysConfigUpdate,
  XaiLoginInput,
} from '../../shared/types/ipc'

import { getServerRequestHeaders, type IpcHandlerContext } from './shared'

export function registerAuthIpcHandlers({
  getMainWindow,
  onMainWindowClosed,
  saveAndRefreshConfig,
  saveCredentialsAndRefresh,
  switchCopilotAccount,
}: IpcHandlerContext): void {
  const sendToMainWindow = (channel: string, ...args: unknown[]): void => {
    const win = getMainWindow()
    if (win) {
      win.webContents.send(channel, ...args)
    }
  }

  ipcMain.handle('auth:get-status', async () => getDesktopAuthStatus())

  // Auth: Start the OAuth device flow. The token is polled in the background
  // and the renderer is notified when it arrives; starting a new flow aborts
  // polling and finalization so a superseded flow cannot report a late result.
  const startDeviceFlow = createDeviceFlowStarter({
    getDeviceCode,
    pollAccessToken: (deviceCode, signal) =>
      pollAccessToken(deviceCode, undefined, { signal }),
    onToken: createDeviceFlowTokenHandler({
      getGitHubUser,
      getCopilotAccountType,
      readSettings,
      saveToken: (token, signal) =>
        saveCredentialsAndRefresh(() => {
          signal.throwIfAborted()
          return saveToken(token)
        }),
      writeSettings,
      onSuccess: () => {
        sendToMainWindow('auth:success', {
          success: true,
          mode: 'copilot',
        })
      },
    }),
    onError: (err) => {
      sendToMainWindow('auth:success', {
        success: false,
        error: err.message,
      })
    },
  })
  ipcMain.handle('auth:get-device-code', () => startDeviceFlow())

  ipcMain.handle('auth:get-copilot-accounts', () => getCopilotAccounts())
  ipcMain.handle(
    'auth:switch-copilot-account',
    async (_event, accountId: string): Promise<AuthResult> => {
      try {
        if (typeof accountId !== 'string' || !accountId.trim())
          throw new Error('Select a GitHub Copilot account')
        await switchCopilotAccount(accountId, () =>
          selectCopilotAccount(accountId),
        )
        return { success: true, mode: 'copilot' }
      } catch (error) {
        return { success: false, error: (error as Error).message }
      }
    },
  )
  ipcMain.handle(
    'auth:remove-copilot-account',
    async (_event, accountId: string): Promise<AuthResult> => {
      try {
        await removeCopilotAccount(accountId)
        return { success: true, mode: 'copilot' }
      } catch (error) {
        return { success: false, error: (error as Error).message }
      }
    },
  )

  const saveCopilotCredentials = async (
    token: string,
    input: Parameters<typeof saveCopilotAccount>[1] = {},
  ): Promise<AuthResult> => {
    const providerRevision =
      input.providerRevision === undefined ?
        readProviderOAuthRevision('github-copilot')
      : input.providerRevision
    const account = await saveCopilotAccount(token, {
      ...input,
      providerRevision,
    })
    if (account.active) {
      await saveCredentialsAndRefresh(() => Promise.resolve())
      const settings = await readSettings()
      await writeSettings({ ...settings, accountType: account.accountType })
    }
    return { success: true, mode: account.active ? 'copilot' : 'none' }
  }

  const copilotLogin = createOAuthLoginFlow<
    CopilotLoginInput,
    CopilotDeviceCodeInfo
  >({
    login: async (input, { signal, onAuth, onSaving }) => {
      if (input.alias !== undefined && typeof input.alias !== 'string')
        throw new Error('The account alias must be a string')
      const providerRevision = await withConfigMutation(() =>
        readProviderOAuthRevision('github-copilot'),
      )
      const code = await getDeviceCode(signal)
      signal.throwIfAborted()
      onAuth({
        user_code: code.user_code,
        verification_uri: code.verification_uri,
      })
      const token = await pollAccessToken(code, undefined, { signal })
      signal.throwIfAborted()
      onSaving()
      return await saveCopilotCredentials(token, {
        alias: input.alias,
        signal,
        providerRevision,
      })
    },
    onAuth: (info) => sendToMainWindow('auth:copilot-code', info),
    onSaving: () => sendToMainWindow('auth:copilot-saving'),
    inProgressError: () => tMain('auth.copilotLoginInProgress'),
    formatError: (error) =>
      Promise.resolve(error instanceof Error ? error.message : String(error)),
  })
  ipcMain.handle(
    'auth:start-copilot-login',
    (_event, input: CopilotLoginInput = {}) => copilotLogin.start(input),
  )
  ipcMain.handle('auth:cancel-copilot-login', () => copilotLogin.cancel())

  // Auth: Save token directly
  ipcMain.handle('auth:save-token', async (_event, token: string) => {
    try {
      return await saveCopilotCredentials(token)
    } catch (err) {
      return { success: false, error: (err as Error).message }
    }
  })

  // Auth: Check the saved token
  ipcMain.handle('auth:check-saved', async () => getDesktopAuthStatus())

  ipcMain.handle(
    'auth:configure-provider',
    async (_event, input: ProviderAuthInput) => {
      try {
        return await saveAndRefreshConfig(() =>
          configureProviderWithAuthStatus(input),
        )
      } catch (err) {
        return { success: false, mode: 'none', error: (err as Error).message }
      }
    },
  )

  ipcMain.handle(
    'auth:get-models-dev-providers',
    async () => await loadModelsDevProviderOptions(),
  )

  ipcMain.handle(
    'auth:get-codex-accounts',
    async () => await getDesktopCodexAccounts(),
  )

  ipcMain.handle(
    'auth:switch-codex-account',
    async (_event, accountId: string) => {
      try {
        return await saveAndRefreshConfig(() =>
          selectCodexAccountForDesktop(accountId),
        )
      } catch (err) {
        return { success: false, mode: 'none', error: (err as Error).message }
      }
    },
  )

  ipcMain.handle(
    'auth:remove-codex-account',
    async (_event, accountId: string) => {
      try {
        return await saveAndRefreshConfig(() =>
          removeCodexAccountForDesktop(accountId),
        )
      } catch (err) {
        return { success: false, mode: 'none', error: (err as Error).message }
      }
    },
  )

  const codexLogin = createOAuthLoginFlow<CodexLoginInput, string>({
    login: (input, callbacks) =>
      saveAndRefreshConfig(() =>
        loginCodexForDesktop({
          ...input,
          ...callbacks,
          onAuthUrl: callbacks.onAuth,
        }),
      ),
    onAuth: (url) => {
      sendToMainWindow('auth:codex-url', url)
    },
    onSaving: () => {
      sendToMainWindow('auth:codex-saving')
    },
    inProgressError: () => tMain('auth.codexLoginInProgress'),
    formatError: (error) =>
      error instanceof CodexOAuthError ?
        tMain(
          error.reason === 'callback_timeout' ?
            'auth.codexAuthTimeout'
          : 'auth.codexCallbackUnavailable',
        )
      : Promise.resolve(error instanceof Error ? error.message : String(error)),
  })
  ipcMain.handle('auth:cancel-codex-login', () => codexLogin.cancel())
  ipcMain.handle(
    'auth:start-codex-login',
    (_event, input: CodexLoginInput = {}) => codexLogin.start(input),
  )

  ipcMain.handle('auth:get-xai-accounts', () => getXaiAccounts())
  for (const [channel, operation] of [
    ['auth:switch-xai-account', selectXaiAccount],
    ['auth:remove-xai-account', removeXaiAccount],
  ] as const) {
    ipcMain.handle(
      channel,
      async (_event, accountId: string): Promise<AuthResult> => {
        try {
          return await saveAndRefreshConfig(() =>
            updateDesktopAccount(() => operation(accountId)),
          )
        } catch (error) {
          return {
            success: false,
            mode: 'none',
            error: error instanceof Error ? error.message : String(error),
          }
        }
      },
    )
  }

  const xaiLogin = createOAuthLoginFlow<XaiLoginInput, XaiAuthInfo>({
    login: (input, callbacks) =>
      saveAndRefreshConfig(() =>
        loginXaiForDesktop({ ...input, ...callbacks }),
      ),
    onAuth: (info) => {
      sendToMainWindow('auth:xai-code', info)
    },
    onSaving: () => {
      sendToMainWindow('auth:xai-saving')
    },
    inProgressError: () => tMain('auth.xaiLoginInProgress'),
    formatError: (error) =>
      error instanceof XaiOAuthError ?
        tMain(
          error.reason === 'authorization_expired' ?
            'auth.xaiAuthExpired'
          : 'auth.xaiAuthDenied',
        )
      : Promise.resolve(error instanceof Error ? error.message : String(error)),
  })
  ipcMain.handle('auth:start-xai-login', (_event, input: XaiLoginInput = {}) =>
    xaiLogin.start(input),
  )
  ipcMain.handle('auth:cancel-xai-login', () => xaiLogin.cancel())
  onMainWindowClosed(() => {
    copilotLogin.cancel()
    codexLogin.cancel()
    xaiLogin.cancel()
  })

  // Auth: Log out
  ipcMain.handle('auth:logout', async () => {
    await saveAndRefreshConfig(() => clearToken())
  })

  ipcMain.handle('auth:get-managed-api-keys', () => readManagedApiKeys())
  ipcMain.handle('auth:get-managed-api-key', (_event, id: string) => {
    const key = readManagedApiKeys().find((record) => record.id === id)
    if (!key) throw new Error('API key not found')
    return key
  })
  ipcMain.handle(
    'auth:get-managed-api-key-options',
    (_event, query: ClientKeyOptionsQuery) => readManagedApiKeyOptions(query),
  )
  ipcMain.handle(
    'auth:get-managed-api-key-page',
    (_event, query: ClientKeyPageQuery) => readManagedApiKeyPage(query),
  )
  ipcMain.handle(
    'auth:save-managed-api-key',
    async (_event, key: GatewayApiKeyConfig) => {
      await saveAndRefreshConfig(() =>
        withConfigMutation(() => upsertConfiguredApiKey(key)),
      )
      return []
    },
  )
  ipcMain.handle('auth:remove-managed-api-key', async (_event, id: string) => {
    await saveAndRefreshConfig(() =>
      withConfigMutation(() => removeConfiguredApiKey(id)),
    )
    return []
  })
  ipcMain.handle(
    'auth:get-api-key-quota-usage',
    async (_event, ids?: string[]) => {
      if (!isRunning()) return null
      const response = await fetch(
        getServerBaseUrl() + '/admin/api-keys/usage',
        {
          headers: {
            ...(await getServerRequestHeaders('admin')),
            ...(ids ? { 'content-type': 'application/json' } : {}),
          },
          ...(ids ? { method: 'POST', body: JSON.stringify({ ids }) } : {}),
          signal: AbortSignal.timeout(5000),
        },
      )
      if (!response.ok) throw new Error('Failed to load API key quotas')
      return parseApiKeyQuotaUsage(await response.json())
    },
  )
  ipcMain.handle('auth:get-server-keys', () => readServerKeysConfig())
  ipcMain.handle(
    'auth:save-server-keys',
    async (_event, keys: ServerKeysConfigUpdate) => {
      await saveAndRefreshConfig(() =>
        withConfigMutation(() => writeServerKeysConfig(keys)),
      )
      return await readServerKeysConfig()
    },
  )
}

import type { AdminStatusResponse } from '@copilot-api/core/types/admin'
import type { DesktopSettings, ServerStatus } from '../../shared/types/ipc'
import { setWebConsoleMode } from './runtime-mode'
import { adminJson } from './web-api/client'
import { createWebClientsAndMediaAPI } from './web-api/clients-media'
import { createWebConfigAndProvidersAPI } from './web-api/config-providers'
import { createWebLogsAPI } from './web-api/logs'
import { createWebAuthAPI } from './web-api/oauth'
import {
  disabledUpdateStatus,
  readWebSettings,
  unsupportedInWeb,
  writeWebSettings,
} from './web-api/settings'
import { createWebUsageAPI } from './web-api/usage'

export type { AdminStatusResponse } from '@copilot-api/core/types/admin'
export {
  AdminAuthError,
  clearStoredAdminKey,
  getStoredAdminKey,
  isRemoteHttpConsole,
  onWebUnauthorized,
  reloadGatewayConfig,
  setStoredAdminKey,
  verifyAdminKey,
} from './web-api/client'

const DEFAULT_OAUTH_POLL_INTERVAL_MS = 1000

export interface WebElectronAPIOptions {
  oauthPollIntervalMs?: number
}

export function createWebElectronAPI(
  options: WebElectronAPIOptions = {},
): Window['electronAPI'] {
  const oauthPollIntervalMs =
    options.oauthPollIntervalMs ?? DEFAULT_OAUTH_POLL_INTERVAL_MS
  const logs = createWebLogsAPI()
  const auth = createWebAuthAPI({
    oauthPollIntervalMs,
    onLogoutReset: logs.resetLogCursor,
  })
  const configAndProviders = createWebConfigAndProvidersAPI()
  const usage = createWebUsageAPI()
  const clientsAndMedia = createWebClientsAndMediaAPI()

  return {
    ...auth,

    startServer: async () => {
      const status = await adminJson<AdminStatusResponse>('/admin/status')
      return { running: status.running, port: status.port, host: '' }
    },
    stopServer: () => unsupportedInWeb('Stopping the server'),
    getServerStatus: async (): Promise<ServerStatus> => {
      try {
        const status = await adminJson<AdminStatusResponse>('/admin/status')
        return { running: status.running, port: status.port, host: '' }
      } catch {
        return { running: true, port: 4141, host: '' }
      }
    },

    getSettings: () => Promise.resolve(readWebSettings()),
    getBunRuntime: () => Promise.resolve({ available: false }),
    getAppUpdateStatus: () => Promise.resolve(disabledUpdateStatus()),
    checkAppUpdate: () => Promise.resolve(disabledUpdateStatus()),
    installAppUpdate: () => Promise.resolve(disabledUpdateStatus()),
    openAppUpdatePackage: () => unsupportedInWeb('App updates'),
    onAppUpdateStatus: () => () => {},
    saveSettings: (settings: DesktopSettings) => {
      writeWebSettings(settings)
      return Promise.resolve()
    },

    ...configAndProviders,

    openUrl: (url: string) => {
      if (/^https?:\/\//i.test(url)) {
        window.open(url, '_blank', 'noopener,noreferrer')
      }
      return Promise.resolve()
    },

    ...usage,
    ...clientsAndMedia,

    getLogs: logs.getLogs,
    clearLogs: logs.clearLogs,
    onAuthSuccess: () => () => {},
    onServerStatus: () => () => {},
    onServerLog: logs.onServerLog,

    platform: 'linux',
    windowReload: () => window.location.reload(),
    windowMinimize: () => {},
    windowMaximizeToggle: () => {},
    windowClose: () => {},
    windowQuit: () => {},
    windowZoomIn: () => {},
    windowZoomOut: () => {},
    windowZoomReset: () => {},
    windowIsMaximized: () => Promise.resolve(false),
    onWindowMaximizeChange: () => () => {},
  }
}

export function installWebElectronAPI(): void {
  if (typeof window === 'undefined' || window.electronAPI) return
  setWebConsoleMode(true)
  window.electronAPI = createWebElectronAPI()
}

export interface RuntimeCapabilities {
  isWeb: boolean
  isDesktop: boolean
  canManageServerLifecycle: boolean
  canManageClients: boolean
  canGenerateClientConfigs: boolean
  canManageDesktopSettings: boolean
  canCheckAppUpdates: boolean
  canChangeAuth: boolean
  canViewLogs: boolean
}

let webConsoleMode = false

export function setWebConsoleMode(enabled: boolean): void {
  webConsoleMode = enabled
}

export function isWebConsoleMode(): boolean {
  return webConsoleMode
}

export function getRuntimeCapabilities(): RuntimeCapabilities {
  const isWeb = isWebConsoleMode()
  return {
    isWeb,
    isDesktop: !isWeb,
    canManageServerLifecycle: !isWeb,
    canManageClients: !isWeb,
    canGenerateClientConfigs: isWeb,
    canManageDesktopSettings: !isWeb,
    canCheckAppUpdates: !isWeb,
    canChangeAuth: !isWeb,
    canViewLogs: true,
  }
}

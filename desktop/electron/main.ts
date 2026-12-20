import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  nativeTheme,
  ipcMain,
  net,
  shell,
} from 'electron'
import path from 'node:path'
import electronUpdater from 'electron-updater'

import { assertFileConfigMode } from '@copilot-api/runtime/config/shared-config-context'
import { bindElectronFetch } from '@copilot-api/runtime/http/electron-fetch'
import type {
  DesktopProxySettings,
  DesktopSettings,
  ThemePreference,
} from '../shared/types/ipc'
import { createBeforeQuitController, resolveLiveWindow } from './app-lifecycle'
import {
  applyElectronProxy,
  applyElectronProxyCommandLine,
} from './electron-proxy'
import {
  applyNoProxyServerOverride,
  hasNoProxyServerSwitch,
} from './electron-proxy-config'
import { tMain } from './i18n'
import {
  applyLaunchAtLogin,
  initializeLaunchAtLogin,
  LOGIN_ITEM_ARG,
  wasLaunchedAtLogin,
} from './login-item'
import {
  readSettings,
  readSettingsSync,
  setLaunchAtLoginFallback,
} from './settings-store'
import { applySettingsEnvOverrides } from './settings-env'
import { createUpdateManager } from './update-manager'
import { checkReleaseUpdate } from './release-update'
import { MacDmgUpdater } from './mac-dmg-updater'
import {
  attachWindowNavigationGuards,
  resolveRendererTarget,
} from './window-security'
import {
  beginMacUpdateStartup,
  canInstallMacUpdate,
  getMacApplicationPath,
  installMacUpdate,
  markMacUpdateReady,
} from './mac-update-install'

const macAppPath =
  process.platform === 'darwin' && app.isPackaged ?
    getMacApplicationPath(process.execPath)
  : null
const macUpdateStartup =
  macAppPath ?
    beginMacUpdateStartup(
      process.argv,
      app.getPath('userData'),
      macAppPath,
      app.getVersion(),
    )
  : Promise.resolve(null)

const CLI_ENV_FLAGS = {
  '--api-home': 'COPILOT_API_HOME',
  '--oauth-app': 'COPILOT_API_OAUTH_APP',
  '--enterprise-url': 'COPILOT_API_ENTERPRISE_URL',
} as const

function applyCliEnvOverrides(argv: string[]): void {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue

    for (const [flag, envName] of Object.entries(CLI_ENV_FLAGS)) {
      if (arg === flag) {
        const nextArg = argv[index + 1]?.trim()
        const value = nextArg?.startsWith('--') ? undefined : nextArg
        if (value) process.env[envName] = value
        break
      }

      const prefix = `${flag}=`
      if (!arg.startsWith(prefix)) continue

      const value = arg.slice(prefix.length).trim()
      if (value) process.env[envName] = value
      break
    }
  }
}

applyCliEnvOverrides(process.argv)
const noProxyServerOverride = hasNoProxyServerSwitch(process.argv)
const initialSettings = readSettingsSync()
applySettingsEnvOverrides(initialSettings)
// Desktop manages local credentials and config; use the Web Console for clusters.
assertFileConfigMode()
applyElectronProxyCommandLine(getEffectiveProxySettings(initialSettings))
// QUIC runs over UDP, which proxies and some networks cannot carry. Keep the
// Chromium network stack (used through bindElectronFetch) on TCP.
app.commandLine.appendSwitch('disable-quic')
bindElectronFetch()

let savedTheme: ThemePreference = initialSettings.theme

function resolveNativeThemeSource(
  theme: ThemePreference,
): 'system' | 'light' | 'dark' {
  return theme === 'auto' ? 'system' : theme
}

function resolveNativeBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#0a0a0c' : '#fafafa'
}

function applyNativeTheme(theme: ThemePreference): boolean {
  const nextSource = resolveNativeThemeSource(theme)
  if (nativeTheme.themeSource !== nextSource) {
    nativeTheme.themeSource = nextSource
  }
  getLiveMainWindow()?.setBackgroundColor(resolveNativeBackgroundColor())
  return nativeTheme.shouldUseDarkColors
}

function resolveTitleBarOptions(): Electron.BaseWindowConstructorOptions {
  if (process.platform === 'darwin') {
    return { titleBarStyle: 'hiddenInset' as const }
  }
  return { frame: false }
}

interface RuntimeDependencies {
  registerIpcHandlers: typeof import('./ipc-handlers').registerIpcHandlers
  stopServer: typeof import('./server-manager').stopServer
  onStatusChange: typeof import('./server-manager').onStatusChange
  onLog: typeof import('./server-manager').onLog
  clearCallbacks: typeof import('./server-manager').clearCallbacks
  readSettings: typeof readSettings
}

function getEffectiveProxySettings(
  settings: DesktopSettings,
): DesktopProxySettings {
  return applyNoProxyServerOverride(settings.proxy, noProxyServerOverride)
}

let runtimeDependenciesPromise: Promise<RuntimeDependencies> | null = null

function warmOpencodeVersion(): void {
  void import('@copilot-api/runtime/providers/opencode')
    .then(({ initOpencodeVersion }) => initOpencodeVersion())
    .catch(() => {})
}

function getRuntimeDependencies(): Promise<RuntimeDependencies> {
  runtimeDependenciesPromise ??= (async () => {
    applySettingsEnvOverrides(await readSettings())
    warmOpencodeVersion()

    const [
      { registerIpcHandlers },
      { stopServer, onStatusChange, onLog, clearCallbacks },
    ] = await Promise.all([
      import('./ipc-handlers'),
      import('./server-manager'),
    ])

    return {
      registerIpcHandlers,
      stopServer,
      onStatusChange,
      onLog,
      clearCallbacks,
      readSettings,
    }
  })()

  return runtimeDependenciesPromise
}

let tray: Tray | null = null
let mainWindow: BrowserWindow | null = null
let showWindowWhenReady = false
const windowClosedListeners = new Set<() => void>()
const quitLifecycle = createBeforeQuitController({
  stopServer: async () => {
    const { clearCallbacks, stopServer } = await getRuntimeDependencies()
    clearCallbacks()
    await stopServer()
  },
  quit: () => app.quit(),
  onError: (error) => {
    console.error('Failed to stop server during quit:', error)
  },
})

function getLiveMainWindow(): BrowserWindow | null {
  return resolveLiveWindow(() => mainWindow)
}

function showOrCreateMainWindow(): void {
  const win = getLiveMainWindow()
  if (win) {
    showWindow(win)
  } else {
    createWindow()
  }
}

function createTrayNativeImage(): Electron.NativeImage {
  // macOS uses a template image so the system adapts it for light and dark mode.
  // Windows and Linux use the colored icon variant.
  const isMac = process.platform === 'darwin'
  const baseName = isMac ? 'tray-iconTemplate.png' : 'tray-icon.png'
  const iconDir =
    app.isPackaged ?
      process.resourcesPath
    : path.join(app.getAppPath(), 'assets')
  const iconPath = path.join(iconDir, baseName)

  const image = nativeImage.createFromPath(iconPath)
  if (isMac) {
    image.setTemplateImage(true)
  }
  return image
}

function getWindowIconPath(): string {
  return app.isPackaged ?
      path.join(process.resourcesPath, 'icon.png')
    : path.join(app.getAppPath(), 'assets', 'icon.png')
}

function showWindow(win: BrowserWindow): void {
  // Restore the Dock icon before showing the window on macOS.
  if (process.platform === 'darwin') {
    void app.dock?.show()
  }
  if (win.isMinimized()) {
    win.restore()
  }
  win.show()
  win.focus()
}

async function quitApplication(): Promise<void> {
  quitLifecycle.markQuitting()
  const { clearCallbacks, stopServer } = await getRuntimeDependencies()
  clearCallbacks()
  await stopServer()
  quitLifecycle.markServerStopped()
  app.quit()
}

async function refreshTrayContextMenu(): Promise<void> {
  if (!tray) return

  const [showWindowLabel, quitLabel] = await Promise.all([
    tMain('tray.showWindow'),
    tMain('tray.quit'),
  ])

  const contextMenu = Menu.buildFromTemplate([
    {
      label: showWindowLabel,
      click: () => showOrCreateMainWindow(),
    },
    { type: 'separator' },
    {
      label: quitLabel,
      click: () => {
        void quitApplication()
      },
    },
  ])

  tray.setContextMenu(contextMenu)
}

async function createTray(): Promise<void> {
  if (tray) return

  const icon = createTrayNativeImage()
  tray = new Tray(icon)
  tray.setToolTip('Copilot API')
  await refreshTrayContextMenu()
  tray.on('double-click', () => showOrCreateMainWindow())
  // On macOS, a single tray click should also show the window.
  if (process.platform === 'darwin') {
    tray.on('click', () => showOrCreateMainWindow())
  }
}

function destroyTray(): void {
  if (tray) {
    tray.destroy()
    tray = null
  }
  // Restore the Dock icon when destroying the tray on macOS.
  if (process.platform === 'darwin') {
    void app.dock?.show()
  }
}

function createWindow(startHidden = false): BrowserWindow {
  const win = new BrowserWindow({
    width: 1000,
    height: 650,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    ...resolveTitleBarOptions(),
    icon: process.platform === 'darwin' ? undefined : getWindowIconPath(),
    backgroundColor: resolveNativeBackgroundColor(),
    show: false,
  })

  win.removeMenu()

  mainWindow = win
  if (startHidden) win.once('show', () => win.maximize())
  else win.maximize()

  win.once('ready-to-show', () => {
    void macUpdateStartup
      .then(markMacUpdateReady)
      .catch((error) =>
        console.error('Cannot acknowledge macOS update:', error),
      )
    if (!startHidden) {
      win.show()
    }
  })

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
    }
    for (const listener of windowClosedListeners) {
      listener()
    }
  })

  win.on('maximize', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:maximize-changed', true)
    }
  })

  win.on('unmaximize', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:maximize-changed', false)
    }
  })

  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      applyNativeTheme(savedTheme)
    }
  })

  win.on('close', async (e) => {
    // Allow the close event to proceed when quitting from the menu or system.
    if (quitLifecycle.isQuitting()) return

    e.preventDefault()
    const { readSettings } = await getRuntimeDependencies()
    const settings = await readSettings()
    if (settings.minimizeToTray) {
      win.hide()
      // Hide the Dock icon on macOS so the app runs from the tray only.
      if (process.platform === 'darwin') {
        app.dock?.hide()
      }
    } else {
      await quitApplication()
    }
  })

  const rendererTarget = resolveRendererTarget({
    isPackaged: app.isPackaged,
    rendererUrl: process.env.ELECTRON_RENDERER_URL,
    rendererFilePath: path.join(__dirname, '../renderer/index.html'),
  })
  attachWindowNavigationGuards(win.webContents, rendererTarget)

  if (rendererTarget.type === 'url') {
    void win.loadURL(rendererTarget.url)
  } else {
    void win.loadFile(rendererTarget.filePath)
  }

  return win
}

async function initializeApplication(): Promise<void> {
  try {
    setLaunchAtLoginFallback(await initializeLaunchAtLogin(app))
  } catch (error) {
    console.error('Failed to read launch-at-login setting:', error)
  }

  const { registerIpcHandlers, readSettings, onStatusChange, onLog } =
    await getRuntimeDependencies()
  const settings = await readSettings()
  savedTheme = settings.theme
  nativeTheme.themeSource = resolveNativeThemeSource(savedTheme)
  nativeTheme.on('updated', () => {
    getLiveMainWindow()?.setBackgroundColor(resolveNativeBackgroundColor())
  })
  await applyElectronProxy(getEffectiveProxySettings(settings))

  const macUpdater =
    macAppPath ? new MacDmgUpdater(app.getPath('downloads')) : null
  const autoUpdater = macUpdater ?? electronUpdater.autoUpdater
  const macCanInstall =
    macAppPath ?
      !process.argv.includes('--copilot-api-update-failed')
      && (await canInstallMacUpdate(macAppPath))
    : false
  const beforeInstall = async () => {
    const { stopServer } = await getRuntimeDependencies()
    await stopServer()
    quitLifecycle.markQuitting()
    quitLifecycle.markServerStopped()
  }
  const updateManager = createUpdateManager(autoUpdater, {
    currentVersion: app.getVersion(),
    enabled: app.isPackaged,
    nativeUpdates:
      process.platform === 'win32'
      || Boolean(macAppPath)
      || (process.platform === 'linux' && Boolean(process.env.APPIMAGE)),
    packageUpdates: Boolean(macAppPath),
    installPackage:
      macAppPath && macUpdater && macCanInstall ?
        async (file, version) => {
          await macUpdater.verifyPackage(file)
          await installMacUpdate({
            appPath: macAppPath,
            dmgPath: file,
            version,
            userData: app.getPath('userData'),
            beforeQuit: beforeInstall,
            quit: () => app.quit(),
          })
        }
      : undefined,
    checkRelease: () =>
      checkReleaseUpdate(
        (url, options) => net.fetch(url, options),
        app.getVersion(),
        process.platform,
        process.arch,
      ),
    beforeInstall,
    onStatus: (status) => {
      if (status.phase === 'downloaded' && status.error) {
        quitLifecycle.resetForRetry()
      }
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed())
          window.webContents.send('update:status', status)
      }
    },
  })
  ipcMain.handle('update:get-status', () => updateManager.getStatus())
  ipcMain.handle('update:check', () => updateManager.check())
  ipcMain.handle('update:install', () => updateManager.install())
  ipcMain.handle(
    'update:open-package',
    async (_event, showInFolder: unknown) => {
      const file = updateManager.getDownloadedFile()
      if (!macAppPath || !file)
        throw new Error('No downloaded macOS update package')
      if (showInFolder === true) shell.showItemInFolder(file)
      else {
        await macUpdater?.verifyPackage(file)
        const error = await shell.openPath(file)
        if (error) throw new Error(error)
      }
    },
  )
  if (app.isPackaged) {
    const startupCheck = setTimeout(() => void updateManager.check(), 15_000)
    const periodicCheck = setInterval(
      () => void updateManager.check(),
      6 * 60 * 60 * 1000,
    )
    app.once('before-quit', () => {
      clearTimeout(startupCheck)
      clearInterval(periodicCheck)
    })
  }

  const launchedAtLogin = wasLaunchedAtLogin(app)

  const startHidden =
    settings.minimizeToTray && launchedAtLogin && !showWindowWhenReady
  showWindowWhenReady = false
  createWindow(startHidden)

  registerIpcHandlers(getLiveMainWindow, {
    getEffectiveProxySettings,
    onQuit: quitApplication,
    onWindowClosed: (listener) => {
      windowClosedListeners.add(listener)
    },
    onBeforeSettingsSave: async (settings, prevSettings) => {
      if (settings.launchAtLogin !== prevSettings.launchAtLogin) {
        await applyLaunchAtLogin(app, settings)
      }
      await applyElectronProxy(getEffectiveProxySettings(settings))
    },
    onPreviewTheme: applyNativeTheme,
    onSettingsChange: async (settings, prevSettings) => {
      const liveWindow = getLiveMainWindow()
      savedTheme = settings.theme
      applyNativeTheme(savedTheme)

      if (settings.minimizeToTray) {
        await createTray()
        await refreshTrayContextMenu()
        return
      }

      if (prevSettings.minimizeToTray) {
        destroyTray()
        // Restore the window if it was hidden when this setting is turned off.
        if (liveWindow && !liveWindow.isVisible()) {
          showWindow(liveWindow)
        }
      }
    },
  })

  // Only create the tray when minimize-to-tray is enabled.
  if (settings.minimizeToTray) {
    await createTray()
    if (startHidden && process.platform === 'darwin') {
      app.dock?.hide()
    }
  }

  onStatusChange((status) => {
    getLiveMainWindow()?.webContents.send('server:status', status)
  })

  onLog((log) => {
    getLiveMainWindow()?.webContents.send('server:log', log)
  })

  app.on('activate', () => {
    showOrCreateMainWindow()
  })
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes(LOGIN_ITEM_ARG)) return

    const liveWindow = getLiveMainWindow()
    if (liveWindow) {
      showWindow(liveWindow)
    } else {
      showWindowWhenReady = true
    }
  })

  void app.whenReady().then(initializeApplication)

  app.on('before-quit', (event) => {
    quitLifecycle.handleBeforeQuit(event)
  })

  // This will not fire in the macOS tray flow because the close event is intercepted.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
} else {
  app.quit()
}

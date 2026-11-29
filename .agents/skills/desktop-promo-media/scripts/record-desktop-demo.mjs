#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  findElectronBinary,
  defaultRepoRoot,
} from "./render-social-preview.mjs"

export function parseDemoArgs(argv) {
  const opts = {
    theme: "light",
    lang: "en",
    port: /** @type {number | undefined} */ (undefined),
    ffmpeg: "ffmpeg",
    out: path.join(os.tmpdir(), "copilot-api-promo", "copilot-api-demo.mp4"),
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--theme" && argv[i + 1]) {
      const value = argv[++i]
      if (value === "light" || value === "dark") opts.theme = value
    } else if (arg === "--lang" && argv[i + 1]) {
      const value = argv[++i]
      if (value === "en" || value === "zh") opts.lang = value
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i])
    } else if (arg === "--ffmpeg" && argv[i + 1]) {
      opts.ffmpeg = argv[++i]
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = path.resolve(argv[++i])
    }
  }
  return opts
}

export function resolveClientDataDir(home, platform = process.platform) {
  if (platform === "win32") {
    return path.join(
      home,
      "AppData",
      "Roaming",
      "Copilot API",
      "client-integrations",
    )
  }
  if (platform === "darwin") {
    return path.join(
      home,
      "Library",
      "Application Support",
      "Copilot API",
      "client-integrations",
    )
  }
  return path.join(home, ".config", "Copilot API", "client-integrations")
}

export function maskPathsDeep(value, home = os.homedir()) {
  const homePattern = new RegExp(
    home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "gi",
  )
  const userName = path.basename(home)
  const userPattern = new RegExp(
    userName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "gi",
  )

  const walk = (item) => {
    if (typeof item === "string") {
      return item.replace(homePattern, "~").replace(userPattern, "user")
    }
    if (Array.isArray(item)) return item.map((entry) => walk(entry))
    if (item && typeof item === "object") {
      const out = {}
      for (const [k, v] of Object.entries(item)) {
        out[k] = walk(v)
      }
      return out
    }
    return item
  }

  return walk(value)
}

export function maskManagedKeys(rawApiKeys) {
  return rawApiKeys.map((entry, idx) => ({
    ...entry,
    name: entry.name || `key-${idx + 1}`,
    key: "••••••••••••••••",
  }))
}

export function maskProviderManagement(providerManagementRaw) {
  const rawProviders = providerManagementRaw?.providers
  return {
    ...providerManagementRaw,
    providers:
      Array.isArray(rawProviders) ?
        rawProviders.map((v) =>
          v && typeof v === "object" ?
            {
              ...v,
              ...("apiKey" in v && v.apiKey ? { apiKey: "••••••••" } : {}),
            }
          : v,
        )
      : rawProviders,
  }
}

export function sanitizeEvents(pageData) {
  if (!pageData || !Array.isArray(pageData.items)) return pageData
  return {
    ...pageData,
    items: pageData.items.map((ev, i) => ({
      ...ev,
      session_id:
        ev.session_id ? `session-${String(i + 1).padStart(2, "0")}` : "",
      user_id: "",
      trace_id: `trace-${i + 1}`,
      request_id: `req-${i + 1}`,
    })),
  }
}

export function sanitizeSessions(pageData) {
  if (!pageData || !Array.isArray(pageData.items)) return pageData
  return {
    ...pageData,
    items: pageData.items.map((s, i) => ({
      ...s,
      session_id: `session-${String(i + 1).padStart(2, "0")}`,
    })),
  }
}

export function computeCacheHitRate(totals) {
  if (!totals) return null
  const denom = totals.input_tokens + totals.cache_read_input_tokens
  if (denom <= 0) return null
  return ((totals.cache_read_input_tokens / denom) * 100).toFixed(1)
}

async function importRepoModule(repoRoot, relativePath) {
  return import(pathToFileURL(path.join(repoRoot, relativePath)).href)
}

export async function collectSanitizedSnapshot(opts, deps = {}) {
  const repoRoot = deps.repoRoot ?? defaultRepoRoot
  const home = deps.home ?? os.homedir()
  const fetchFn = deps.fetch ?? fetch

  const stateDir = path.join(home, ".local", "share", "copilot-api")
  const desktopCfgPath = path.join(stateDir, "desktop-config.json")
  const appCfgPath = path.join(stateDir, "config.json")

  const desktopCfg =
    fs.existsSync(desktopCfgPath) ?
      JSON.parse(fs.readFileSync(desktopCfgPath, "utf8"))
    : {}
  const appCfg =
    fs.existsSync(appCfgPath) ?
      JSON.parse(fs.readFileSync(appCfgPath, "utf8"))
    : {}
  const desktopPkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "desktop", "package.json"), "utf8"),
  )

  const normalizeApiKeyRecords =
    deps.normalizeApiKeyRecords
    ?? (await importRepoModule(repoRoot, "src/lib/config/api-key-config.ts"))
      .normalizeApiKeyRecords
  const getDesktopProviderManagementConfig =
    deps.getDesktopProviderManagementConfig
    ?? (
      await importRepoModule(
        repoRoot,
        "desktop/electron/provider-management.ts",
      )
    ).getDesktopProviderManagementConfig
  const loadProviderModelOptions =
    deps.loadProviderModelOptions
    ?? (
      await importRepoModule(
        repoRoot,
        "desktop/electron/provider-model-options.ts",
      )
    ).loadProviderModelOptions
  const createClientIntegrations =
    deps.createClientIntegrations
    ?? (
      await importRepoModule(
        repoRoot,
        "desktop/electron/client-integrations.ts",
      )
    ).createClientIntegrations

  const port = opts.port || Number(desktopCfg.lastPort) || 4141
  const baseUrl = `http://127.0.0.1:${port}`

  const adminKey = appCfg.auth?.adminApiKey
  const rawApiKeys = normalizeApiKeyRecords(appCfg.auth?.apiKeyConfigs)
  const firstClientKey =
    rawApiKeys.find((k) => k.enabled !== false)?.key
    ?? appCfg.auth?.apiKeys?.[0]

  const adminHeaders = adminKey ? { "x-api-key": adminKey } : {}
  const clientHeaders = firstClientKey ? { "x-api-key": firstClientKey } : {}

  const getJson = async (url, headers) => {
    try {
      const res = await fetchFn(url, {
        headers,
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) return null
      return await res.json()
    } catch {
      return null
    }
  }

  const [
    models,
    usage30d,
    daily30d,
    events30d,
    sessions30d,
    usageToday,
    dailyToday,
    apiKeyQuotaUsage,
    subCopilot,
    subCodex,
    subXai,
    subOpencodeGo,
  ] = await Promise.all([
    getJson(`${baseUrl}/models`, clientHeaders),
    getJson(`${baseUrl}/admin/token-usage?period=last_30_days`, adminHeaders),
    getJson(
      `${baseUrl}/admin/token-usage/daily?period=last_30_days`,
      adminHeaders,
    ),
    getJson(
      `${baseUrl}/admin/token-usage/events?period=last_30_days&page=1&page_size=20`,
      adminHeaders,
    ),
    getJson(
      `${baseUrl}/admin/token-usage/sessions?period=last_30_days&page=1&page_size=5`,
      adminHeaders,
    ),
    getJson(`${baseUrl}/admin/token-usage?period=today`, adminHeaders),
    getJson(`${baseUrl}/admin/token-usage/daily?period=today`, adminHeaders),
    getJson(`${baseUrl}/admin/api-keys/usage`, adminHeaders),
    getJson(`${baseUrl}/admin/usage/github-copilot`, adminHeaders),
    getJson(`${baseUrl}/admin/usage/codex`, adminHeaders),
    getJson(`${baseUrl}/admin/usage/xai`, adminHeaders),
    getJson(`${baseUrl}/admin/usage/opencode-go`, adminHeaders),
  ])

  const maskedManagedKeys = maskManagedKeys(rawApiKeys)
  const providerManagement = maskProviderManagement(
    await Promise.resolve(getDesktopProviderManagementConfig()),
  )
  const providerModelOptions = await Promise.resolve(loadProviderModelOptions())

  const clients = createClientIntegrations({
    dataDir: resolveClientDataDir(home),
    resourceDir: repoRoot,
    getGateway: async () => ({
      baseUrl: `http://localhost:${port}`,
      apiKeys: firstClientKey ? [firstClientKey] : [],
    }),
  })

  let clientState = null
  let claudeModels = []
  let codexModels = []
  try {
    clientState = maskPathsDeep(await clients.getState(), home)
  } catch {
    clientState = null
  }
  try {
    claudeModels = await clients.getModels("claude")
  } catch {
    claudeModels = []
  }
  try {
    codexModels = await clients.getModels("codex")
  } catch {
    codexModels = []
  }

  const modelCount = Array.isArray(models?.data) ? models.data.length : 0
  const cacheRate = computeCacheHitRate(usage30d?.totals)

  return {
    version: desktopPkg.version || "latest",
    theme: opts.theme,
    lang: opts.lang,
    modelCount,
    cacheRate,
    port,
    settings: {
      serverRuntime: desktopCfg.serverRuntime || "bun",
      apiHome: "",
      sqliteDbPath: "",
      oauthApp: desktopCfg.oauthApp || "default",
      enterpriseUrl: "",
      host: "127.0.0.1",
      lastPort: port,
      launchAtLogin: Boolean(desktopCfg.launchAtLogin),
      autoStartServer: true,
      minimizeToTray: Boolean(desktopCfg.minimizeToTray),
      accountType: desktopCfg.accountType || "individual",
      verbose: false,
      showToken: false,
      showCreate: true,
      language: opts.lang === "zh" ? "zh" : "en",
      theme: opts.theme,
      proxy: { mode: "system", http_proxy: "", https_proxy: "", no_proxy: "" },
    },
    authStatus: {
      success: true,
      mode: "copilot",
      providers:
        Array.isArray(providerManagement.providers) ?
          providerManagement.providers.map((p) => p.name).filter(Boolean)
        : [],
    },
    serverStatus: { running: true, port, host: "127.0.0.1" },
    serverAuthInfo: {
      enabled: true,
      headerName: "x-api-key",
      headerValue: "********",
    },
    serverKeys: {
      apiKeys: ["********"],
      adminApiKey: "********",
      isolateApiKeyUsage: Boolean(appCfg.auth?.isolateApiKeyUsage),
    },
    managedApiKeys: maskedManagedKeys,
    apiKeyQuotaUsage: Array.isArray(apiKeyQuotaUsage) ? apiKeyQuotaUsage : [],
    models,
    usageByPeriod: {
      last_30_days: usage30d,
      today: usageToday || usage30d,
    },
    dailyByPeriod: {
      last_30_days: daily30d,
      today: dailyToday || daily30d,
    },
    eventsByPeriod: {
      last_30_days: sanitizeEvents(events30d),
      today: sanitizeEvents(events30d),
    },
    sessionsByPeriod: {
      last_30_days: sanitizeSessions(sessions30d),
      today: sanitizeSessions(sessions30d),
    },
    subscriptions: {
      "github-copilot": subCopilot,
      codex: subCodex,
      xai: subXai,
      "opencode-go": subOpencodeGo,
    },
    providerManagement,
    providerModelOptions,
    clientState,
    clientModels: {
      claude: claudeModels || [],
      codex: codexModels || [],
    },
    codexAccounts: [],
    xaiAccounts: [],
  }
}

export function buildElectronRecorderSource({
  snapshotPath,
  ffmpegPath,
  outMp4,
  rendererHtml,
  preloadJs,
  iconPng,
  userDataDir,
}) {
  return `
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const { app, BrowserWindow, ipcMain } = require('electron')

const WIDTH = 1280
const HEIGHT = 720
const FPS = 30
const data = JSON.parse(fs.readFileSync(${JSON.stringify(snapshotPath)}, 'utf8'))
const iconDataUri = 'data:image/png;base64,' + fs.readFileSync(${JSON.stringify(iconPng)}).toString('base64')
const isDark = data.theme === 'dark'
const isZh = data.lang === 'zh'

const labels = isZh
  ? {
      dashboard: '首页',
      tokenUsage: 'Token 用量',
      subscriptions: '订阅额度',
      apiKeys: 'API 密钥',
      clients: '客户端接入',
      create: '创作',
      introSub: '一个本地 AI 网关，打通所有编程助手',
      outroSub: '免费开源 (MIT) · macOS · Windows · Linux',
      capDashboard: \`本地统一网关 — 4 种协议 · \${data.modelCount || ''} 模型 · 多服务商聚合\`.replace('  ', ' '),
      capClients: '一键接入 Codex、Claude Code、OpenCode 与 DeepSeek Harness',
      capUsage: data.cacheRate
        ? \`实时 Token 用量、\${data.cacheRate}% 缓存命中率与成本趋势分析\`
        : '实时 Token 用量、缓存命中率与成本趋势分析',
      capSubs: '一站式查看 GitHub Copilot、Codex、xAI 与 OpenCode Go 订阅余量',
      capKeys: '多 API Key 隔离与美元消费预算上限控制',
      capCreate: '内置图片/视频创作台与可安装 Agent Skills',
    }
  : {
      dashboard: 'Dashboard',
      tokenUsage: 'Token usage',
      subscriptions: 'Subscriptions',
      apiKeys: 'API Keys',
      clients: 'Client integrations',
      create: 'Create',
      introSub: 'One Local AI Gateway. Every Coding Agent.',
      outroSub: 'Free & Open Source (MIT) · macOS · Windows · Linux',
      capDashboard: data.modelCount
        ? \`One local gateway — 4 protocols, \${data.modelCount} models, multiple AI providers\`
        : 'One local gateway — 4 protocols, multiple AI providers',
      capClients: 'One-click setup for Codex, Claude Code, OpenCode & DeepSeek Harness',
      capUsage: data.cacheRate
        ? \`Real-time token usage, \${data.cacheRate}% cache hit rate & USD cost analytics\`
        : 'Real-time token usage, cache hit rate & USD cost analytics',
      capSubs: 'Monitor GitHub Copilot, Codex, xAI & OpenCode Go quotas in one view',
      capKeys: 'Per-key USD spending caps & usage isolation for coding agents',
      capCreate: 'Built-in image & video studio + installable Agent Skills',
    }

app.disableHardwareAcceleration()
app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.setPath('userData', ${JSON.stringify(userDataDir)})

function registerReadOnlyIpc() {
  ipcMain.handle('auth:get-status', () => data.authStatus)
  ipcMain.handle('auth:check-saved', () => data.authStatus)
  ipcMain.handle('auth:get-codex-accounts', () => data.codexAccounts || [])
  ipcMain.handle('auth:get-xai-accounts', () => data.xaiAccounts || [])
  ipcMain.handle('auth:get-models-dev-providers', () => [])
  ipcMain.handle('auth:get-managed-api-keys', () => data.managedApiKeys || [])
  ipcMain.handle('auth:get-api-key-quota-usage', () => data.apiKeyQuotaUsage || [])
  ipcMain.handle('auth:get-server-keys', () => data.serverKeys)

  ipcMain.handle('server:get-status', () => data.serverStatus)
  ipcMain.handle('server:start', () => data.serverStatus)
  ipcMain.handle('server:stop', () => undefined)
  ipcMain.handle('server:get-auth-info', () => data.serverAuthInfo)
  ipcMain.handle('server:fetch-models', () => data.models)
  ipcMain.handle('server:fetch-usage', () => data.subscriptions['github-copilot'] || null)
  ipcMain.handle('server:fetch-subscription-usage', (_e, provider) => data.subscriptions?.[provider] ?? null)
  ipcMain.handle('server:fetch-token-usage', (_e, period) => data.usageByPeriod?.[period] ?? data.usageByPeriod?.last_30_days ?? null)
  ipcMain.handle('server:fetch-token-usage-daily', (_e, period) => data.dailyByPeriod?.[period] ?? data.dailyByPeriod?.last_30_days ?? null)
  ipcMain.handle('server:fetch-token-usage-events', (_e, period) => data.eventsByPeriod?.[period] ?? data.eventsByPeriod?.last_30_days ?? null)
  ipcMain.handle('server:fetch-token-usage-sessions', (_e, period) => data.sessionsByPeriod?.[period] ?? data.sessionsByPeriod?.last_30_days ?? null)
  ipcMain.handle('server:get-logs', () => [])
  ipcMain.handle('server:clear-logs', () => 0)

  ipcMain.handle('settings:get', () => data.settings)
  ipcMain.handle('settings:save', () => undefined)
  ipcMain.handle('settings:preview-theme', () => false)
  ipcMain.handle('settings:get-bun-runtime', () => ({ available: true, version: '1.4.4', path: 'bun' }))

  ipcMain.handle('update:get-status', () => ({
    phase: 'idle',
    currentVersion: data.version,
    manualInstall: false,
    releaseUrl: 'https://github.com/caozhiyuan/copilot-api/releases',
  }))
  ipcMain.handle('update:check', () => ({
    phase: 'not-available',
    currentVersion: data.version,
    manualInstall: false,
    releaseUrl: 'https://github.com/caozhiyuan/copilot-api/releases',
  }))

  ipcMain.handle('config:get-provider-management', () => data.providerManagement)
  ipcMain.handle('config:get-provider-model-options', () => data.providerModelOptions)
  ipcMain.handle('config:get-model-mappings', () => ({ configPath: '~/.local/share/copilot-api/config.json', modelMappings: {} }))
  ipcMain.handle('config:get-document', () => ({ data: { configPath: '~/.local/share/copilot-api/config.json', content: '{}', revision: '1', defaultContent: '{}' } }))

  ipcMain.handle('clients:get-state', (_e, agent) => {
    if (!data.clientState) return { error: 'unavailable' }
    return { data: agent ? { ...data.clientState, selectedAgent: agent } : data.clientState }
  })
  ipcMain.handle('clients:get-models', (_e, client) => ({ data: data.clientModels?.[client] ?? [] }))

  ipcMain.handle('window:is-maximized', () => false)
  ipcMain.handle('shell:open-url', () => undefined)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

app.whenReady().then(async () => {
  registerReadOnlyIpc()

  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    show: false,
    frame: false,
    backgroundColor: isDark ? '#0f172a' : '#ffffff',
    webPreferences: {
      preload: ${JSON.stringify(preloadJs)},
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: true,
      backgroundThrottling: false,
    },
  })

  win.webContents.setFrameRate(FPS)
  let latestFrame = null
  win.webContents.on('paint', (_event, _dirty, image) => {
    const size = image.getSize()
    if (size.width === WIDTH && size.height === HEIGHT) {
      latestFrame = image.toBitmap()
    } else if (size.width > 0 && size.height > 0) {
      latestFrame = image.resize({ width: WIDTH, height: HEIGHT }).toBitmap()
    }
  })

  await win.loadFile(${JSON.stringify(rendererHtml)})
  await sleep(1800)

  const cardBg = isDark
    ? 'radial-gradient(circle at 50% 30%, #172554 0%, #0f172a 55%, #020617 100%)'
    : 'radial-gradient(circle at 50% 30%, #f0f9ff 0%, #f8fafc 48%, #eef2ff 100%)'
  const titleColor = isDark ? '#f8fafc' : '#0f172a'
  const subColor = isDark ? '#cbd5e1' : '#475569'
  const pillBg = isDark ? '#1e293b' : '#ffffff'
  const pillText = isDark ? '#e2e8f0' : '#1e293b'
  const pillBorder = isDark ? '#334155' : '#cbd5e1'

  await win.webContents.executeJavaScript(\`
    (() => {
      document.documentElement.classList.toggle('dark', \${JSON.stringify(isDark)});
      document.documentElement.dataset.theme = \${JSON.stringify(data.theme)};

      const style = document.createElement('style');
      style.textContent = \\\`
        #demo-overlay-root { position: fixed; inset: 0; pointer-events: none; z-index: 999999; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Helvetica, Arial, sans-serif; }
        #demo-caption { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%) translateY(10px); background: rgba(15, 23, 42, 0.90); backdrop-filter: blur(12px); color: #f8fafc; padding: 11px 22px; border-radius: 999px; font-size: 16px; font-weight: 600; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(255,255,255,0.12); opacity: 0; transition: opacity 280ms ease, transform 280ms ease; display: flex; align-items: center; gap: 10px; white-space: nowrap; }
        #demo-caption.show { opacity: 1; transform: translateX(-50%) translateY(0); }
        #demo-caption .dot { width: 9px; height: 9px; border-radius: 50%; background: #38bdf8; box-shadow: 0 0 10px #38bdf8; }
        #demo-cursor { position: fixed; left: 640px; top: 360px; width: 24px; height: 24px; transform: translate(-3px, -2px); transition: left 520ms cubic-bezier(0.22, 1, 0.36, 1), top 520ms cubic-bezier(0.22, 1, 0.36, 1), opacity 250ms ease; opacity: 0; filter: drop-shadow(0 3px 6px rgba(15, 23, 42, 0.32)); }
        #demo-ripple { position: fixed; width: 36px; height: 36px; margin-left: -18px; margin-top: -18px; border-radius: 50%; border: 2.5px solid #0284c7; background: rgba(56, 189, 248, 0.22); transform: scale(0.2); opacity: 0; pointer-events: none; }
        @keyframes demoRippleAnim { 0% { transform: scale(0.25); opacity: 0.95; } 100% { transform: scale(1.45); opacity: 0; } }
        #demo-ripple.pop { animation: demoRippleAnim 420ms ease-out forwards; }
        .demo-card { position: fixed; inset: 0; background: \${cardBg}; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; opacity: 0; transition: opacity 420ms ease; }
        .demo-card.show { opacity: 1; }
        .demo-logo { width: 86px; height: 86px; border-radius: 22px; box-shadow: 0 18px 40px rgba(2, 132, 199, 0.25); }
        .demo-title { font-size: 50px; font-weight: 800; color: \${titleColor}; letter-spacing: -0.025em; line-height: 1.05; }
        .demo-sub { font-size: 22px; font-weight: 500; color: \${subColor}; }
        .demo-pills { display: flex; gap: 12px; margin-top: 8px; flex-wrap: wrap; justify-content: center; }
        .demo-pill { padding: 8px 16px; border-radius: 999px; font-size: 14px; font-weight: 600; background: \${pillBg}; color: \${pillText}; border: 1px solid \${pillBorder}; box-shadow: 0 2px 8px rgba(15, 23, 42, 0.05); }
        .demo-cmd { margin-top: 8px; padding: 14px 26px; border-radius: 14px; background: #0f172a; color: #38bdf8; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 18px; font-weight: 600; box-shadow: 0 14px 32px rgba(15, 23, 42, 0.18); border: 1px solid rgba(56, 189, 248, 0.25); }
        .demo-link { font-size: 18px; font-weight: 600; color: #0284c7; margin-top: 2px; }
      \\\`;
      document.head.appendChild(style);

      const root = document.createElement('div');
      root.id = 'demo-overlay-root';
      root.innerHTML = \\\`
        <div id="demo-intro" class="demo-card">
          <img class="demo-logo" src="\${iconDataUri}" alt="Copilot API" />
          <div class="demo-title">Copilot API</div>
          <div class="demo-sub">\${labels.introSub}</div>
          <div class="demo-pills">
            <span class="demo-pill">OpenAI Chat &amp; Responses WS</span>
            <span class="demo-pill">Anthropic Messages</span>
            <span class="demo-pill">Gemini REST</span>
            <span class="demo-pill">Desktop App</span>
          </div>
        </div>
        <div id="demo-outro" class="demo-card">
          <img class="demo-logo" src="\${iconDataUri}" alt="Copilot API" />
          <div class="demo-title">Copilot API</div>
          <div class="demo-sub">\${labels.outroSub}</div>
          <div class="demo-cmd">npx @jeffreycao/copilot-api@latest start</div>
          <div class="demo-link">github.com/caozhiyuan/copilot-api</div>
        </div>
        <div id="demo-caption"><span class="dot"></span><span id="demo-caption-text"></span></div>
        <div id="demo-ripple"></div>
        <svg id="demo-cursor" viewBox="0 0 24 24" fill="none">
          <path d="M5 3L19 12.2L12.1 13.7L9.2 20.5L5 3Z" fill="#0f172a" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
        </svg>
      \\\`;
      document.body.appendChild(root);

      window.__demo = {
        setIntro(show) { document.getElementById('demo-intro').classList.toggle('show', !!show); },
        setOutro(show) { document.getElementById('demo-outro').classList.toggle('show', !!show); },
        setCaption(text) {
          const box = document.getElementById('demo-caption');
          const span = document.getElementById('demo-caption-text');
          if (!text) { box.classList.remove('show'); return; }
          span.textContent = text;
          box.classList.add('show');
        },
        showCursor(show) { document.getElementById('demo-cursor').style.opacity = show ? '1' : '0'; },
        moveCursorTo(x, y) { const c = document.getElementById('demo-cursor'); c.style.left = x + 'px'; c.style.top = y + 'px'; },
        rippleAt(x, y) {
          const r = document.getElementById('demo-ripple');
          r.classList.remove('pop'); r.style.left = x + 'px'; r.style.top = y + 'px'; void r.offsetWidth; r.classList.add('pop');
        },
        findButtonByText(label) {
          const buttons = Array.from(document.querySelectorAll('button'));
          const norm = (s) => (s || '').trim().replace(/\\\\s+/g, ' ');
          return buttons.find((b) => norm(b.textContent) === label)
            || buttons.find((b) => norm(b.textContent).toLowerCase() === label.toLowerCase());
        },
        getTabCenter(label) {
          const btn = window.__demo.findButtonByText(label);
          if (!btn) return null;
          const rect = btn.getBoundingClientRect();
          return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
        },
        clickTab(label) {
          const btn = window.__demo.findButtonByText(label);
          if (!btn) return false;
          btn.click();
          return true;
        },
        getAgentSelectCenter() {
          const sel = document.querySelector('select');
          if (!sel) return null;
          const rect = sel.getBoundingClientRect();
          return { x: Math.round(rect.left + rect.width * 0.45), y: Math.round(rect.top + rect.height / 2) };
        },
        selectOptionValue(val) {
          const selects = Array.from(document.querySelectorAll('select'));
          const sel = selects.find((s) => Array.from(s.options).some((o) => o.value === val));
          if (!sel) return false;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
          setter.call(sel, val);
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        },
        smoothScrollMain(targetY, durationMs) {
          const candidates = Array.from(document.querySelectorAll('main, [class*="overflow-y-auto"]'));
          const scroller = candidates.find((el) => el.scrollHeight > el.clientHeight + 20) || document.scrollingElement;
          if (!scroller) return;
          const start = scroller.scrollTop;
          const delta = targetY - start;
          const t0 = performance.now();
          function step(now) {
            const p = Math.min(1, (now - t0) / durationMs);
            const ease = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
            scroller.scrollTop = start + delta * ease;
            if (p < 1) requestAnimationFrame(step);
          }
          requestAnimationFrame(step);
        },
        resetScroll() {
          for (const el of document.querySelectorAll('main, [class*="overflow-y-auto"]')) el.scrollTop = 0;
          window.scrollTo(0, 0);
        }
      };
    })();
  \`)

  const warmupTabs = [labels.clients, labels.tokenUsage, labels.subscriptions, labels.apiKeys, labels.create, labels.dashboard]
  for (const label of warmupTabs) {
    await win.webContents.executeJavaScript(\`window.__demo.clickTab(\${JSON.stringify(label)})\`)
    await sleep(750)
    if (label === labels.tokenUsage) {
      await win.webContents.executeJavaScript(\`window.__demo.selectOptionValue('last_30_days')\`)
      await sleep(700)
    }
    if (label === labels.clients) {
      await win.webContents.executeJavaScript(\`window.__demo.selectOptionValue('codex')\`)
      await sleep(500)
    }
  }
  await win.webContents.executeJavaScript('window.__demo.resetScroll()')
  await sleep(600)

  await win.webContents.executeJavaScript(\`
    window.__demo.setIntro(true);
    window.__demo.showCursor(false);
    window.__demo.setCaption('');
  \`)
  await sleep(500)

  const ffmpeg = spawn(
    ${JSON.stringify(ffmpegPath)},
    [
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'bgra',
      '-s', \`\${WIDTH}x\${HEIGHT}\`,
      '-r', String(FPS),
      '-i', 'pipe:0',
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '18',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      ${JSON.stringify(outMp4)},
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )

  let ffmpegErr = ''
  ffmpeg.stderr.on('data', (chunk) => { ffmpegErr += chunk.toString() })

  win.webContents.invalidate()
  await sleep(250)
  if (!latestFrame) {
    const cap = await win.webContents.capturePage({ x: 0, y: 0, width: WIDTH, height: HEIGHT })
    const sz = cap.getSize()
    latestFrame = (sz.width === WIDTH && sz.height === HEIGHT ? cap : cap.resize({ width: WIDTH, height: HEIGHT })).toBitmap()
  }

  let framesWritten = 0
  let recording = true
  const frameIntervalMs = 1000 / FPS

  const pumpPromise = (async () => {
    const startTime = Date.now()
    while (recording) {
      if (latestFrame) {
        const ok = ffmpeg.stdin.write(latestFrame)
        framesWritten++
        if (!ok) await new Promise((r) => ffmpeg.stdin.once('drain', r))
      }
      const nextTarget = startTime + (framesWritten + 1) * frameIntervalMs
      await sleep(Math.max(8, nextTarget - Date.now()))
    }
  })()

  async function moveAndClickTab(label, caption) {
    const pos = await win.webContents.executeJavaScript(\`window.__demo.getTabCenter(\${JSON.stringify(label)})\`)
    if (pos) {
      await win.webContents.executeJavaScript(\`window.__demo.moveCursorTo(\${pos.x}, \${pos.y})\`)
      await sleep(580)
      await win.webContents.executeJavaScript(\`
        window.__demo.rippleAt(\${pos.x}, \${pos.y});
        window.__demo.clickTab(\${JSON.stringify(label)});
        window.__demo.resetScroll();
        window.__demo.setCaption(\${JSON.stringify(caption)});
      \`)
    } else {
      await win.webContents.executeJavaScript(\`
        window.__demo.clickTab(\${JSON.stringify(label)});
        window.__demo.setCaption(\${JSON.stringify(caption)});
      \`)
    }
  }

  await sleep(2200)

  await win.webContents.executeJavaScript(\`
    window.__demo.clickTab(\${JSON.stringify(labels.dashboard)});
    window.__demo.resetScroll();
    window.__demo.setIntro(false);
    window.__demo.setCaption(\${JSON.stringify(labels.capDashboard)});
    window.__demo.moveCursorTo(640, 390);
    window.__demo.showCursor(true);
  \`)
  await sleep(4200)

  await moveAndClickTab(labels.clients, labels.capClients)
  await sleep(2300)
  const selPos = await win.webContents.executeJavaScript('window.__demo.getAgentSelectCenter()')
  if (selPos) {
    await win.webContents.executeJavaScript(\`window.__demo.moveCursorTo(\${selPos.x}, \${selPos.y})\`)
    await sleep(550)
    await win.webContents.executeJavaScript(\`
      window.__demo.rippleAt(\${selPos.x}, \${selPos.y});
      window.__demo.selectOptionValue('claude');
    \`)
    await sleep(2400)
  } else {
    await sleep(2600)
  }

  await moveAndClickTab(labels.tokenUsage, labels.capUsage)
  await win.webContents.executeJavaScript(\`window.__demo.selectOptionValue('last_30_days')\`)
  await sleep(2100)
  await win.webContents.executeJavaScript('window.__demo.smoothScrollMain(260, 1100)')
  await sleep(2200)

  await moveAndClickTab(labels.subscriptions, labels.capSubs)
  await sleep(3200)

  await moveAndClickTab(labels.apiKeys, labels.capKeys)
  await sleep(3200)

  await moveAndClickTab(labels.create, labels.capCreate)
  await sleep(2800)

  await win.webContents.executeJavaScript(\`
    window.__demo.showCursor(false);
    window.__demo.setCaption('');
    window.__demo.setOutro(true);
  \`)
  await sleep(2800)

  recording = false
  await pumpPromise
  ffmpeg.stdin.end()

  const exitCode = await new Promise((resolve) => ffmpeg.on('close', resolve))
  const stat = fs.existsSync(${JSON.stringify(outMp4)}) ? fs.statSync(${JSON.stringify(outMp4)}) : null
  console.log(JSON.stringify({
    exitCode,
    framesWritten,
    durationSec: +(framesWritten / FPS).toFixed(2),
    sizeMB: stat ? +(stat.size / (1024 * 1024)).toFixed(2) : 0,
    outMp4: ${JSON.stringify(outMp4)},
  }))
  if (exitCode !== 0) console.error(ffmpegErr.slice(-1500))
  win.destroy()
  app.quit()
})
`
}

export async function runDesktopDemo(argv = process.argv.slice(2), deps = {}) {
  const repoRoot = deps.repoRoot ?? defaultRepoRoot
  const runSpawn = deps.spawnSync ?? spawnSync
  const resolveElectron = deps.findElectronBinary ?? findElectronBinary
  const collect = deps.collectSnapshot ?? collectSanitizedSnapshot

  const opts = parseDemoArgs(argv)
  const rendererHtml = path.join(
    repoRoot,
    "desktop",
    "out",
    "renderer",
    "index.html",
  )
  const preloadJs = path.join(repoRoot, "desktop", "out", "preload", "index.js")
  const iconPng = path.join(repoRoot, "desktop", "assets", "icon.png")

  if (!fs.existsSync(rendererHtml) || !fs.existsSync(preloadJs)) {
    throw new Error(
      "Desktop build output not found. Run 'bun run --cwd desktop build' first.",
    )
  }

  fs.mkdirSync(path.dirname(opts.out), { recursive: true })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-demo-"))
  const snapshotPath = path.join(tempDir, "snapshot.json")
  const runnerPath = path.join(tempDir, "recorder.cjs")
  const userDataDir = path.join(tempDir, "userdata")

  try {
    const snapshot = await collect(opts, { repoRoot, ...deps })
    fs.writeFileSync(snapshotPath, JSON.stringify(snapshot), "utf8")
    fs.writeFileSync(
      runnerPath,
      buildElectronRecorderSource({
        snapshotPath,
        ffmpegPath: opts.ffmpeg,
        outMp4: opts.out,
        rendererHtml,
        preloadJs,
        iconPng,
        userDataDir,
      }),
      "utf8",
    )

    const electronBin = resolveElectron(repoRoot)
    const res = runSpawn(electronBin, [runnerPath], {
      stdio: "inherit",
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" },
    })
    if (res.status !== 0) {
      throw new Error(`Desktop demo recording failed with code ${res.status}`)
    }
    return { out: opts.out, theme: opts.theme, lang: opts.lang }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

const isMain =
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  await runDesktopDemo()
}

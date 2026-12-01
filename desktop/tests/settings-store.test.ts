import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  normalizeSettings,
  readSettings,
  readSettingsSync,
  setLaunchAtLoginFallback,
  writeSettings,
} from '../electron/settings-store'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE

function setTempHome(home: string): void {
  process.env.HOME = home
  process.env.USERPROFILE = home
}

afterEach(() => {
  setLaunchAtLoginFallback(false)
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
})

test('uses new installation defaults and OS login state without a settings file', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-api-settings-'))
  try {
    setTempHome(home)
    setLaunchAtLoginFallback(true)
    const syncSettings = readSettingsSync()
    const asyncSettings = await readSettings()

    expect([
      syncSettings.launchAtLogin,
      asyncSettings.launchAtLogin,
      syncSettings.serverRuntime,
      asyncSettings.serverRuntime,
    ]).toEqual([true, true, 'bun', 'bun'])
  } finally {
    await fs.rm(home, { force: true, recursive: true })
  }
})

test('preserves legacy system proxy settings and persists an explicit runtime selection', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-api-settings-'))
  const settingsPath = path.join(
    home,
    '.local',
    'share',
    'copilot-api',
    'desktop-config.json',
  )
  const proxy = {
    mode: 'system' as const,
    http_proxy: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    no_proxy: 'localhost,127.0.0.1',
  }

  try {
    setTempHome(home)
    await fs.mkdir(path.dirname(settingsPath), { recursive: true })
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ proxy, autoStartServer: true }),
    )
    const original = await fs.readFile(settingsPath, 'utf8')
    const syncSettings = readSettingsSync()
    const asyncSettings = await readSettings()
    const unchangedAfterRead =
      (await fs.readFile(settingsPath, 'utf8')) === original
    await writeSettings({ ...asyncSettings, verbose: true })
    const persisted = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as {
      serverRuntime: string
      proxy: typeof proxy
    }
    await writeSettings({ ...asyncSettings, serverRuntime: 'bun' })

    expect({
      legacyRuntimes: [syncSettings.serverRuntime, asyncSettings.serverRuntime],
      proxy: asyncSettings.proxy,
      autoStartServer: asyncSettings.autoStartServer,
      unchangedAfterRead,
      persistedRuntime: persisted.serverRuntime,
      persistedProxy: persisted.proxy,
      selectedRuntimes: [
        readSettingsSync().serverRuntime,
        (await readSettings()).serverRuntime,
      ],
    }).toEqual({
      legacyRuntimes: ['node', 'node'],
      proxy,
      autoStartServer: true,
      unchangedAfterRead: true,
      persistedRuntime: 'node',
      persistedProxy: proxy,
      selectedRuntimes: ['bun', 'bun'],
    })
  } finally {
    await fs.rm(home, { force: true, recursive: true })
  }
})

test('trims the configured listening host', () => {
  expect([
    normalizeSettings({ host: '  0.0.0.0  ' }).host,
    normalizeSettings({ host: '' }).host,
    normalizeSettings(null).host,
    normalizeSettings({ host: 42 as unknown as string }).host,
  ]).toEqual(['0.0.0.0', '', '', ''])
})

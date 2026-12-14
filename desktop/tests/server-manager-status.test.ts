import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { normalizeSettings } from '../electron/settings-store'
import { createUpdateManager } from '../electron/update-manager'
import type { ServerStatus } from '../shared/types/ipc'

interface FakeProcess extends EventEmitter {
  stdout: PassThrough | null
  stderr: PassThrough | null
  exitCode?: number | null
  kill: (signal?: NodeJS.Signals) => boolean
}

const desktopRoot = fileURLToPath(new URL('../', import.meta.url))
const originalFetch = globalThis.fetch
const originalSetTimeout = globalThis.setTimeout
const originalNodeUseSystemCa = process.env.NODE_USE_SYSTEM_CA
const originalResourcesPathDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'resourcesPath',
)

let stopExitCode = 0
let forkError: Error | undefined
let startupExitCode: number | undefined
let bunRuntime: { available: boolean; version?: string; path?: string } = {
  available: false,
}
let spawnError: Error | undefined
let spawnOptions:
  | [
      string,
      readonly string[] | undefined,
      childProcess.SpawnOptions | undefined,
    ]
  | undefined
let forkOptions:
  | [
      string,
      string[] | undefined,
      { env?: Record<string, string | undefined> } | undefined,
    ]
  | undefined
let captureLogStreams = false
const electronApp = { isPackaged: false, getAppPath: () => desktopRoot }
const processes: FakeProcess[] = []
const events: ServerStatus[] = []

function createProcess(): FakeProcess {
  const proc = Object.assign(new EventEmitter(), {
    stdout: captureLogStreams ? new PassThrough() : null,
    stderr: captureLogStreams ? new PassThrough() : null,
    kill() {
      queueMicrotask(() => proc.emit('exit', stopExitCode))
      return true
    },
  }) as FakeProcess
  processes.push(proc)
  if (spawnError) queueMicrotask(() => proc.emit('error', spawnError))
  else if (startupExitCode !== undefined)
    queueMicrotask(() => proc.emit('exit', startupExitCode))
  return proc
}

await mock.module('../electron/bun-runtime', () => ({
  detectBunRuntime: () => Promise.resolve(bunRuntime),
}))
await mock.module('electron', () => ({
  app: electronApp,
  utilityProcess: {
    fork(
      modulePath: string,
      args?: string[],
      options?: { env?: Record<string, string | undefined> },
    ) {
      forkOptions = [modulePath, args, options]
      if (forkError) throw forkError
      return createProcess()
    },
  },
}))
await mock.module('../electron/i18n', () => ({
  tMain: (key: string, vars?: Record<string, unknown>) =>
    Promise.resolve(key + (vars ? `:${JSON.stringify(vars)}` : '')),
}))

const manager = await import('../electron/server-manager')

beforeEach(() => {
  stopExitCode = 0
  forkError = undefined
  startupExitCode = undefined
  bunRuntime = { available: false }
  spawnError = undefined
  spawnOptions = undefined
  forkOptions = undefined
  captureLogStreams = false
  electronApp.isPackaged = false
  processes.length = 0
  events.length = 0
  manager.clearLogs()
  manager.clearCallbacks()
  manager.onStatusChange((status) => events.push(status))

  spyOn(childProcess, 'spawn').mockImplementation(((
    command: string,
    args?: readonly string[],
    options?: childProcess.SpawnOptions,
  ) => {
    spawnOptions = [command, args, options]
    return createProcess() as unknown as childProcess.ChildProcess
  }) as unknown as typeof childProcess.spawn)

  // Keep health polling asynchronous without waiting 500ms per start.
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) =>
    originalSetTimeout(
      callback,
      delay === 500 ? 0 : delay,
      ...args,
    )) as unknown as typeof setTimeout
  globalThis.fetch = (() =>
    Promise.resolve(new Response('ready'))) as unknown as typeof fetch
})

afterEach(async () => {
  manager.clearCallbacks()
  await manager.stopServer()
  manager.clearLogs()
  mock.restore()
  globalThis.setTimeout = originalSetTimeout
  globalThis.fetch = originalFetch
  if (originalNodeUseSystemCa === undefined)
    delete process.env.NODE_USE_SYSTEM_CA
  else process.env.NODE_USE_SYSTEM_CA = originalNodeUseSystemCa
  if (originalResourcesPathDescriptor) {
    Object.defineProperty(
      process,
      'resourcesPath',
      originalResourcesPathDescriptor,
    )
  } else {
    Reflect.deleteProperty(process, 'resourcesPath')
  }
})

test.each([0, 1])(
  'broadcasts a planned proxy restart when termination exits with code %i',
  async (exitCode) => {
    stopExitCode = exitCode
    const initial = await manager.startServer(0, { host: '127.0.0.1' })
    expect(initial.running).toBe(true)
    expect(events).toEqual([initial])
    events.length = 0
    const restarted = await manager.startServer(0, {
      host: '0.0.0.0',
      proxy: { mode: 'direct', http_proxy: '', https_proxy: '', no_proxy: '' },
    })
    expect(manager.isRunning()).toBe(true)
    expect(events).toEqual([{ running: false, restarting: true }, restarted])
    expect(restarted).toEqual({ running: true, port: 0, host: '0.0.0.0' })
  },
)

test('broadcasts the startup failure after an automatic restart', async () => {
  await manager.startServer(0)
  events.length = 0
  startupExitCode = 7
  const status = await manager.startServer(0)
  expect(status.running).toBe(false)
  expect(status.error).toBe('server.startFailed:{"code":7}')
  expect(manager.isRunning()).toBe(false)
  expect(events).toEqual([{ running: false, restarting: true }, status])
})

test('broadcasts a terminal failure if launching the replacement process throws', async () => {
  await manager.startServer(0)
  events.length = 0
  forkError = new Error('cannot launch server')
  await expect(manager.startServer(0)).rejects.toThrow('cannot launch server')
  expect(manager.isRunning()).toBe(false)
  expect(events).toEqual([
    { running: false, restarting: true },
    { running: false, error: 'cannot launch server' },
  ])
})

test('stops deliberately without reporting a nonzero exit as a crash', async () => {
  await manager.startServer(0)
  events.length = 0
  stopExitCode = 1
  await manager.stopServer()
  expect(manager.isRunning()).toBe(false)
  expect(events).toEqual([{ running: false, intentional: true }])
})

test('marks the update installer shutdown as intentional before quitting', async () => {
  await manager.startServer(0)
  events.length = 0
  let installed = false
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    allowDowngrade: true,
    checkForUpdates: () => Promise.resolve(null),
    downloadUpdate: () => Promise.resolve([]),
    quitAndInstall() {
      expect(manager.isRunning()).toBe(false)
      expect(events).toEqual([{ running: false, intentional: true }])
      installed = true
    },
  })
  const updates = createUpdateManager(
    updater as unknown as Parameters<typeof createUpdateManager>[0],
    {
      currentVersion: '2.6.30',
      enabled: true,
      nativeUpdates: true,
      checkRelease: () => Promise.resolve(null),
      beforeInstall: () => manager.stopServer(),
      onStatus: () => {},
    },
  )
  updater.emit('update-downloaded', { version: '2.6.31' })
  await updates.install()
  expect(installed).toBe(true)
})

test.each([0, 9])(
  'still broadcasts an unexpected exit with code %i',
  async (code) => {
    await manager.startServer(0)
    events.length = 0
    processes.at(-1)!.emit('exit', code)
    await new Promise((resolve) => setImmediate(resolve))
    expect(manager.isRunning()).toBe(false)
    expect(events).toEqual(
      code === 0 ?
        [{ running: false }]
      : [{ running: false, error: 'server.processExit:{"code":"9"}' }],
    )
  },
)

test('rejects an invalid host without stopping the healthy server', async () => {
  await manager.startServer(0)
  events.length = 0
  const status = await manager.startServer(0, { host: 'http://bad-host' })
  expect(status.running).toBe(false)
  expect(status.error).toBe('server.invalidHost')
  expect(manager.isRunning()).toBe(true)
  expect(events).toEqual([])
})

test('probes a changed host before stopping to reuse the port', async () => {
  await manager.startServer(0, { host: '127.0.0.1' })
  events.length = 0
  const probe = Object.assign(new EventEmitter(), {
    listen(port: number, hostname: string) {
      expect(port).toBe(0)
      expect(hostname).toBe('192.0.2.123')
      probe.emit('error', { code: 'EADDRNOTAVAIL' })
    },
  })
  spyOn(net, 'createServer').mockReturnValue(probe as unknown as net.Server)
  const status = await manager.startServer(0, { host: '192.0.2.123' })
  expect(status).toEqual({ running: false, error: 'server.invalidHost' })
  expect(manager.isRunning()).toBe(true)
  expect(manager.getHost()).toBe('127.0.0.1')
  expect(events).toEqual([])
})

test('starts the packaged JavaScript directly with supported Bun and preserves proxy flags', async () => {
  delete process.env.NODE_USE_SYSTEM_CA
  bunRuntime = { available: true, version: '1.4.4', path: '/local/bun' }
  electronApp.isPackaged = true
  Object.defineProperty(process, 'resourcesPath', {
    value: '/app resources',
    configurable: true,
  })
  const status = await manager.startServer(0, {
    runtime: 'bun',
    verbose: true,
    showToken: true,
    proxy: {
      mode: 'custom',
      http_proxy: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      no_proxy: 'localhost',
    },
  })
  expect(status.running).toBe(true)
  expect(spawnOptions?.[0]).toBe('/local/bun')
  expect(spawnOptions?.[1]?.[0]).toBe('--no-orphans')
  expect(spawnOptions?.[1]?.[1]).toBe('--no-install')
  expect(spawnOptions?.[1]?.[2]).toBe(
    path.join(process.resourcesPath, 'server', 'main.js'),
  )
  expect(spawnOptions?.[1]?.slice(3)).toEqual([
    'start',
    '--port',
    '0',
    '--proxy-env',
    '--verbose',
    '--show-token',
  ])
  expect(spawnOptions?.[2]?.env?.HTTPS_PROXY).toBe('http://127.0.0.1:7890/')
  expect(spawnOptions?.[2]?.env?.NODE_USE_SYSTEM_CA).toBe('1')
  expect(spawnOptions?.[2]?.env?.COPILOT_API_GITHUB_TOKEN).toBeUndefined()
  expect(spawnOptions?.[2]?.windowsHide).toBe(true)
  expect(spawnOptions?.[2]?.stdio).toEqual(['ignore', 'pipe', 'pipe'])
  expect(
    manager.getLogs().some((entry) => entry.text.includes('Bun 1.4.4')),
  ).toBe(true)
})

test('uses bundled Node when Bun is unavailable or explicitly disabled', async () => {
  delete process.env.NODE_USE_SYSTEM_CA
  await manager.startServer(0)
  expect(spawnOptions).toBeUndefined()
  expect(forkOptions?.[2]?.env?.NODE_USE_SYSTEM_CA).toBe('1')
  expect(
    manager
      .getLogs()
      .some((entry) => entry.text.includes('server.bunFallback')),
  ).toBe(true)
  bunRuntime = { available: true, version: '1.4.4', path: '/local/bun' }
  await manager.startServer(0, { runtime: 'node' })
  expect(spawnOptions).toBeUndefined()
  expect(forkOptions?.[2]?.env?.NODE_USE_SYSTEM_CA).toBe('1')
  expect(
    manager
      .getLogs()
      .some((entry) => entry.text.includes('server.bunFallback')),
  ).toBe(false)
})

test('keeps log sequence numbers monotonic across server restarts', async () => {
  await manager.startServer(0)
  const previousLast = manager.getLogs().at(-1)!.sequence
  await manager.startServer(0)
  const logs = manager.getLogs()
  expect(logs.length).toBeGreaterThan(0)
  expect(logs[0].sequence).toBeGreaterThan(previousLast)
  expect(new Set(logs.map((entry) => entry.sequence)).size).toBe(logs.length)
})

test('keeps the newest 2000 console lines without truncating a long line', async () => {
  captureLogStreams = true
  await manager.startServer(0)
  const proc = processes.at(-1)!
  const longLine = 'H'.repeat(40_000)
  proc.stdout!.write(longLine)
  expect(manager.getLogs().at(-1)?.text).toBe(longLine)
  for (let i = 0; i < 2000; i++) proc.stdout!.write(`line ${i}\n`)
  const logs = manager.getLogs()
  expect(logs.length).toBe(2000)
  expect(logs[0].text).toBe('line 0\n')
  expect(logs.at(-1)?.text).toBe('line 1999\n')
  expect(logs.at(-1)!.sequence).toBeGreaterThan(logs[0].sequence)
  expect(logs.some((entry) => entry.text === longLine)).toBe(false)
  expect(logs.some((entry) => entry.text.includes('server.bunFallback'))).toBe(
    false,
  )
  const copy = manager.getLogs()
  copy.push({ sequence: 1, text: 'mutated' })
  expect(manager.getLogs().some((entry) => entry.text === 'mutated')).toBe(
    false,
  )
})

test('clearing stored logs drops history and keeps later sequences', async () => {
  await manager.startServer(0)
  const watermark = manager.clearLogs()
  expect(manager.getLogs().length).toBe(0)
  await manager.startServer(0)
  const logs = manager.getLogs()
  expect(logs.length).toBeGreaterThan(0)
  expect(logs.every((entry) => entry.sequence > watermark)).toBe(true)
})

test('keeps migrated system proxy settings on bundled Node when Bun is available', async () => {
  bunRuntime = { available: true, version: '1.4.4', path: '/local/bun' }
  const settings = normalizeSettings({
    proxy: { mode: 'system', http_proxy: '', https_proxy: '', no_proxy: '' },
  })
  const status = await manager.startServer(0, {
    runtime: settings.serverRuntime,
    proxy: settings.proxy,
  })
  expect(settings.serverRuntime).toBe('node')
  expect(status.running).toBe(true)
  expect(spawnOptions).toBeUndefined()
  expect(forkOptions).toBeTruthy()
  expect(forkOptions?.[1]?.includes('--proxy-env')).toBe(false)
  expect(
    manager
      .getLogs()
      .some((entry) => entry.text.includes('Node.js (Electron)')),
  ).toBe(true)
})

test('reports a Bun spawn error without an unhandled error event', async () => {
  bunRuntime = { available: true, version: '1.4.4', path: '/removed/bun' }
  spawnError = new Error('spawn ENOENT')
  const status = await manager.startServer(0)
  expect(status.running).toBe(false)
  expect(status.error).toBe('server.spawnFailed:{"message":"spawn ENOENT"}')
  expect(manager.isRunning()).toBe(false)
})

test('forces an unresponsive external process to exit before completing a stop', async () => {
  bunRuntime = { available: true, version: '1.4.4', path: '/local/bun' }
  await manager.startServer(0)
  const proc = processes.at(-1)!
  proc.exitCode = null
  const signals: string[] = []
  proc.kill = (signal) => {
    signals.push(signal ?? 'SIGTERM')
    if (signal === 'SIGKILL') queueMicrotask(() => proc.emit('exit', null))
    return true
  }
  const previousSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) =>
    previousSetTimeout(
      callback,
      delay === 7000 ? 1 : delay,
      ...args,
    )) as unknown as typeof setTimeout
  try {
    await manager.stopServer()
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(manager.isRunning()).toBe(false)
  } finally {
    globalThis.setTimeout = previousSetTimeout
  }
})

test('serializes overlapping startServer calls so superseded processes are stopped', async () => {
  const killed: FakeProcess[] = []
  const firstHealthStarted = Promise.withResolvers<void>()
  const releaseFirstHealth = Promise.withResolvers<Response>()
  let healthChecks = 0
  globalThis.fetch = (() => {
    healthChecks += 1
    if (healthChecks === 1) {
      firstHealthStarted.resolve()
      return releaseFirstHealth.promise
    }
    return Promise.resolve(new Response('ready'))
  }) as unknown as typeof fetch

  const firstPromise = manager.startServer(0, { host: '127.0.0.1' })
  const secondPromise = manager.startServer(0, { host: '0.0.0.0' })

  await firstHealthStarted.promise
  expect(processes.length).toBe(1)
  const firstProc = processes[0]
  const originalKill = firstProc.kill.bind(firstProc)
  firstProc.kill = (...args) => {
    killed.push(firstProc)
    return originalKill(...args)
  }

  releaseFirstHealth.resolve(new Response('ready'))
  const [firstStatus, secondStatus] = await Promise.all([
    firstPromise,
    secondPromise,
  ])
  expect(firstStatus).toEqual({ running: true, port: 0, host: '127.0.0.1' })
  expect(secondStatus).toEqual({ running: true, port: 0, host: '0.0.0.0' })
  expect(processes.length).toBe(2)
  expect(killed).toEqual([firstProc])
  expect(manager.isRunning()).toBe(true)
  expect(manager.getHost()).toBe('0.0.0.0')
})

test('serializes stopServer behind an in-flight startServer', async () => {
  const healthStarted = Promise.withResolvers<void>()
  const releaseHealth = Promise.withResolvers<Response>()
  globalThis.fetch = (() => {
    healthStarted.resolve()
    return releaseHealth.promise
  }) as unknown as typeof fetch

  const startPromise = manager.startServer(0)
  const stopPromise = manager.stopServer()

  await healthStarted.promise
  expect(processes.length).toBe(1)
  releaseHealth.resolve(new Response('ready'))

  const status = await startPromise
  await stopPromise
  expect(status.running).toBe(true)
  expect(manager.isRunning()).toBe(false)
  expect(events.at(-1)).toEqual({ running: false, intentional: true })
})

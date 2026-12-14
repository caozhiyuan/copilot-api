import { execFile } from 'node:child_process'
import { readdir, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import type { BunRuntimeStatus } from '../shared/types/ipc'

const execFileAsync = promisify(execFile)

const MINIMUM_BUN_VERSION = [1, 4, 4] as const

export function isSupportedBunVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version.trim())
  if (!match) return false
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])]
  for (const [index, minimum] of MINIMUM_BUN_VERSION.entries()) {
    const part = parts[index] ?? 0
    if (part > minimum) return true
    if (part < minimum) return false
  }
  return true
}

interface BunDetectionOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  getVersion?: (executable: string) => Promise<string>
  readDirectory?: (directory: string) => Promise<string[]>
  resolveDirectory?: (directory: string) => Promise<string>
}

async function getNvmBinDirectories({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  readDirectory = readdir,
}: BunDetectionOptions): Promise<string[]> {
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  const roots =
    windows ?
      [
        env.NVM_HOME,
        env.NVM_HOME && paths.isAbsolute(env.NVM_HOME) ?
          paths.join(env.NVM_HOME, 'installs')
        : undefined,
        paths.join(
          env.APPDATA ?? paths.join(homeDir, 'AppData', 'Roaming'),
          'nvm',
        ),
        paths.join(
          env.LOCALAPPDATA ?? paths.join(homeDir, 'AppData', 'Local'),
          'nvm',
        ),
        // nvm-windows 2 stores Node versions below this location by default.
        paths.join(
          env.LOCALAPPDATA ?? paths.join(homeDir, 'AppData', 'Local'),
          'Author Software',
          'nvm',
          'installs',
        ),
      ]
    : [
        env.NVM_DIR,
        env.XDG_CONFIG_HOME && paths.join(env.XDG_CONFIG_HOME, 'nvm'),
        paths.join(homeDir, '.nvm'),
        paths.join(homeDir, '.config', 'nvm'),
      ]
  const directories: string[] = []
  for (const root of new Set(roots)) {
    if (!root || !paths.isAbsolute(root)) continue
    const versionsRoot = windows ? root : paths.join(root, 'versions', 'node')
    try {
      // GUI launches need not inherit nvm's shell initialization or active PATH.
      const versions = (await readDirectory(versionsRoot))
        .filter((version) => /^v\d+\.\d+\.\d+$/.test(version))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      for (const version of versions) {
        const prefix = paths.join(versionsRoot, version)
        directories.push(windows ? prefix : paths.join(prefix, 'bin'))
      }
    } catch {
      // A missing or inaccessible nvm installation must not prevent fallback.
    }
  }
  return directories
}

function isNvmWindowsShimDirectory(directory: string): boolean {
  // The NVM2 shim starts the real Bun as a grandchild.
  const normalized = path.win32.normalize(directory)
  const parent = path.win32.dirname(normalized)
  return (
    path.win32.basename(normalized).toLowerCase() === '.shim'
    && path.win32.basename(parent).toLowerCase() === 'nvm'
  )
}

export async function getBunCandidates({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  readDirectory,
}: BunDetectionOptions = {}): Promise<string[]> {
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  const executable = windows ? 'bun.exe' : 'bun'
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH')
  const directories = (env[pathKey ?? 'PATH'] ?? '')
    .split(windows ? ';' : ':')
    .map((directory) => directory.replace(/^"(.*)"$/, '$1'))
    .filter((directory) => paths.isAbsolute(directory))

  const candidates: string[] = []
  const addBinDirectory = (directory: string | undefined) => {
    if (!directory || !paths.isAbsolute(directory)) return
    if (windows && isNvmWindowsShimDirectory(directory)) return
    candidates.push(paths.join(directory, executable))
    if (windows) {
      // npm exposes bun.cmd here; execFile/spawn need the package's native exe.
      candidates.push(
        paths.join(directory, 'node_modules', 'bun', 'bin', 'bun.exe'),
      )
    }
  }
  directories.forEach(addBinDirectory)
  addBinDirectory(env.NVM_BIN)
  if (windows) addBinDirectory(env.NVM_SYMLINK)
  const npmPrefix = env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX
  if (npmPrefix && paths.isAbsolute(npmPrefix)) {
    addBinDirectory(windows ? npmPrefix : paths.join(npmPrefix, 'bin'))
  }
  if (env.BUN_INSTALL && paths.isAbsolute(env.BUN_INSTALL)) {
    candidates.push(paths.join(env.BUN_INSTALL, 'bin', executable))
  }
  candidates.push(paths.join(homeDir, '.bun', 'bin', executable))
  if (windows) {
    if (env.APPDATA) {
      addBinDirectory(paths.join(env.APPDATA, 'npm'))
    }
    if (env.LOCALAPPDATA && paths.isAbsolute(env.LOCALAPPDATA)) {
      candidates.push(
        paths.join(
          env.LOCALAPPDATA,
          'Microsoft',
          'WinGet',
          'Links',
          executable,
        ),
      )
    }
  } else {
    // Finder and desktop launchers often omit user-installed binaries from PATH.
    candidates.push(
      '/opt/homebrew/bin/bun',
      '/usr/local/bin/bun',
      '/usr/bin/bun',
    )
  }
  const nvmDirectories = await getNvmBinDirectories({
    env,
    platform,
    homeDir,
    readDirectory,
  })
  nvmDirectories.forEach(addBinDirectory)
  return [
    ...new Map(
      candidates.map((candidate) => [
        windows ? candidate.toLowerCase() : candidate,
        candidate,
      ]),
    ).values(),
  ]
}

async function* getBunRuntimeCandidates(
  options: BunDetectionOptions,
): AsyncGenerator<string, void, unknown> {
  const env = options.env ?? process.env
  const windows = (options.platform ?? process.platform) === 'win32'
  const paths = windows ? path.win32 : path.posix
  const directory = env.COPILOT_API_BUN_DIR?.trim().replace(/^"(.*)"$/, '$1')
  if (directory && paths.isAbsolute(directory)) {
    const executable = paths.join(directory, windows ? 'bun.exe' : 'bun')
    if (!windows || !isNvmWindowsShimDirectory(paths.dirname(executable))) {
      yield executable
    }
  }
  yield* await getBunCandidates(options)
}

async function readBunVersion(executable: string): Promise<string> {
  const { stdout } = await execFileAsync(executable, ['--version'], {
    timeout: 2000,
    killSignal: 'SIGKILL',
    windowsHide: true,
    maxBuffer: 1024,
  })
  return stdout.trim()
}

export async function detectBunRuntime(
  options: BunDetectionOptions = {},
): Promise<BunRuntimeStatus> {
  const getVersion = options.getVersion ?? readBunVersion
  const resolveDirectory = options.resolveDirectory ?? realpath
  const windows = (options.platform ?? process.platform) === 'win32'
  let unsupported: BunRuntimeStatus | undefined
  for await (const executable of getBunRuntimeCandidates(options)) {
    try {
      // In NVM's shim mode, .nodejs exposes the same proxy as .shim.
      if (windows && executable.toLowerCase().endsWith('\\.nodejs\\bun.exe')) {
        const target = await resolveDirectory(path.win32.dirname(executable))
        if (path.win32.basename(target).toLowerCase() === '.shim') continue
      }
      const version = (await getVersion(executable)).trim()
      if (isSupportedBunVersion(version)) {
        return { available: true, version, path: executable }
      }
      unsupported ??= { available: false, version, path: executable }
    } catch {
      // Missing, inaccessible, or unresponsive candidates are not usable.
    }
  }
  return unsupported ?? { available: false }
}

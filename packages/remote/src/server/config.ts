import { randomUUID } from "node:crypto"
import {
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises"
import { homedir } from "node:os"
import { basename, isAbsolute, join, resolve } from "node:path"

import type { Project } from "./codex"

export interface RemoteConfig {
  port: number
  origin: string
  codexPath: string
  passwordHash: string
  projects: Project[]
}

export function remoteHome(
  env = process.env,
  platform = process.platform,
): string {
  if (env.COPILOT_REMOTE_HOME) return resolve(env.COPILOT_REMOTE_HOME)
  if (platform === "win32") {
    return join(
      env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
      "copilot-remote",
    )
  }
  if (platform === "darwin")
    return join(homedir(), "Library", "Application Support", "copilot-remote")
  return join(
    env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
    "copilot-remote",
  )
}

function validateOrigin(origin: string, port: number): string {
  const url = new URL(origin)
  if (url.href !== url.origin + "/" || url.username || url.password) {
    throw new Error("Origin must contain only scheme, host and optional port.")
  }
  if (
    url.protocol !== "https:"
    && !(
      url.protocol === "http:"
      && ["localhost", "127.0.0.1"].includes(url.hostname)
      && Number(url.port || "80") === port
    )
  ) {
    throw new Error(
      "Use a loopback HTTP origin on the configured port, or an HTTPS reverse proxy origin.",
    )
  }
  return url.origin
}

async function canonicalProject(path: string): Promise<string> {
  const canonical = await realpath(path)
  if (!(await stat(canonical)).isDirectory())
    throw new Error("A project must be a directory.")
  return canonical
}

export async function validateConfig(value: unknown): Promise<RemoteConfig> {
  if (!value || typeof value !== "object")
    throw new Error("Invalid remote configuration.")
  const config = value as Partial<RemoteConfig>
  if (
    typeof config.port !== "number"
    || !Number.isInteger(config.port)
    || config.port < 1024
    || config.port > 65535
  ) {
    throw new Error("Port must be between 1024 and 65535.")
  }
  if (typeof config.origin !== "string") throw new Error("Invalid origin.")
  if (
    typeof config.codexPath !== "string"
    || !config.codexPath.trim()
    || config.codexPath.includes("\0")
    || (config.codexPath !== "codex" && !isAbsolute(config.codexPath))
  ) {
    throw new Error(
      "Codex executable must be codex or an absolute executable path.",
    )
  }
  if (
    typeof config.passwordHash !== "string"
    || !/^scrypt:[a-f\d]{32}:[a-f\d]{128}$/.test(config.passwordHash)
  ) {
    throw new Error("Invalid password hash. Run copilot-remote init or passwd.")
  }
  if (
    !Array.isArray(config.projects)
    || !config.projects.length
    || config.projects.length > 100
  ) {
    throw new Error("Register between 1 and 100 projects.")
  }
  const ids = new Set<string>()
  const paths = new Set<string>()
  const projects: Project[] = []
  for (const entry of config.projects) {
    if (
      !entry
      || typeof entry !== "object"
      || typeof entry.id !== "string"
      || !/^[a-zA-Z0-9_-]{1,100}$/.test(entry.id)
      || ids.has(entry.id)
      || typeof entry.name !== "string"
      || !entry.name.trim()
      || entry.name.length > 200
      || typeof entry.path !== "string"
      || !isAbsolute(entry.path)
    ) {
      throw new Error("Invalid or duplicate project registration.")
    }
    const path = await canonicalProject(entry.path)
    // Never silently retarget an already-registered project if a symlink/junction changes.
    if (path !== entry.path || paths.has(path)) {
      throw new Error(
        "A registered project path changed or is duplicated. Review the local configuration.",
      )
    }
    ids.add(entry.id)
    paths.add(path)
    projects.push({ id: entry.id, name: entry.name, path })
  }
  return {
    port: config.port,
    origin: validateOrigin(config.origin, config.port),
    codexPath: config.codexPath,
    passwordHash: config.passwordHash,
    projects,
  }
}

export async function loadConfig(home: string): Promise<RemoteConfig> {
  return validateConfig(
    JSON.parse(await readFile(join(home, "config.json"), "utf8")) as unknown,
  )
}

export async function createConfig(
  home: string,
  options: {
    paths: string[]
    origin?: string
    port?: number
    codexPath?: string
    passwordHash: string
  },
) {
  const port = options.port ?? 4747
  const projects = await Promise.all(
    options.paths.map(async (entry) => {
      const path = await canonicalProject(resolve(entry))
      return { id: randomUUID(), name: basename(path) || path, path }
    }),
  )
  const config = await validateConfig({
    port,
    origin: options.origin ?? `http://127.0.0.1:${port}`,
    codexPath: options.codexPath ?? "codex",
    passwordHash: options.passwordHash,
    projects,
  })
  await mkdir(home, { recursive: true, mode: 0o700 })
  const handle = await open(join(home, "config.json"), "wx", 0o600)
  try {
    await handle.writeFile(JSON.stringify(config, null, 2) + "\n")
  } finally {
    await handle.close()
  }
  return config
}

export async function changePassword(home: string, passwordHash: string) {
  const config = await validateConfig({
    ...(await loadConfig(home)),
    passwordHash,
  })
  const file = join(home, "config.json")
  const temporary = join(home, `config-${randomUUID()}.tmp`)
  const handle = await open(temporary, "wx", 0o600)
  try {
    await handle.writeFile(JSON.stringify(config, null, 2) + "\n")
    await handle.close()
    await rename(temporary, file)
  } finally {
    await handle.close().catch(() => {})
    await unlink(temporary).catch(() => {})
  }
}

// Hold an exclusive local lock for the lifetime of the process. Do not guess
// whether an existing PID has been reused; stale-lock recovery is manual.
export async function acquireLock(home: string): Promise<() => Promise<void>> {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const file = join(home, "remote.lock")
  const handle = await open(file, "wx", 0o600).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        "Remote is already running, or a stale remote.lock exists. Stop Remote before editing or restarting.",
      )
    }
    throw error
  })
  try {
    await handle.writeFile(String(process.pid) + "\n")
  } finally {
    await handle.close()
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    await unlink(file)
  }
}

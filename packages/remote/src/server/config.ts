import { randomUUID } from "node:crypto"
import {
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises"
import { isIP } from "node:net"
import { homedir } from "node:os"
import { basename, isAbsolute, join, resolve } from "node:path"

import type { Project } from "./codex/controller"
import { generateTls, loadTls, type TlsFiles } from "./security/tls"

export interface RemoteConfig {
  host: string
  tls?: TlsFiles
  loopbackHttp?: true
  publicOrigin?: string
  port: number
  origin: string
  codexPath: string
  passwordHash: string
  projects: Project[]
  importCodexProjects: boolean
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

function validDnsName(hostname: string): boolean {
  return (
    hostname.length <= 253
    && hostname
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  )
}

// An authorized local TLS-terminating proxy may supply one exact external
// origin. The listen address and protocol remain independently validated.
export function validatePublicOrigin(value: unknown, loopbackHttp: boolean) {
  if (value === undefined) return undefined
  if (!loopbackHttp)
    throw new Error("publicOrigin requires loopback HTTP mode.")
  const url = typeof value === "string" ? URL.parse(value) : null
  if (
    !url
    || url.protocol !== "https:"
    || value !== url.origin
    || url.hostname === "0.0.0.0"
    || url.port === "0"
    || (isIP(url.hostname) !== 4 && !validDnsName(url.hostname))
  ) {
    throw new Error(
      "publicOrigin must be a single canonical HTTPS origin, with no path or credentials.",
    )
  }
  return url.origin
}

function validateEndpoint(
  host: unknown,
  port: unknown,
  origin: unknown,
  loopbackHttp: boolean,
  clientAuth = false,
) {
  if (typeof host !== "string" || isIP(host) !== 4) {
    throw new Error(
      "An explicit loopback, private LAN or Tailscale IPv4 host is required.",
    )
  }
  const [a, b] = host.split(".").map(Number)
  const privateHost =
    host === "127.0.0.1"
    || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
  if (!privateHost) {
    throw new Error(
      "Public and wildcard listeners are not allowed. Use loopback, private LAN or Tailscale IPv4.",
    )
  }
  if (
    typeof port !== "number"
    || !Number.isInteger(port)
    || port < 1024
    || port > 65535
  ) {
    throw new Error("Port must be between 1024 and 65535.")
  }
  if (loopbackHttp) {
    if (host !== "127.0.0.1" || origin !== `http://127.0.0.1:${port}`) {
      throw new Error(
        "Loopback HTTP requires the literal 127.0.0.1 listener and matching HTTP origin.",
      )
    }
    return { host, port, origin }
  }
  if (typeof origin !== "string")
    throw new Error("An HTTPS origin is required.")
  const url = new URL(origin)
  // A loopback-only HTTPS listener can accept one different public origin
  // when every connection must authenticate with a trusted client certificate.
  const loopbackMtls = host === "127.0.0.1" && clientAuth
  if (
    url.protocol !== "https:"
    || url.href !== url.origin + "/"
    || url.username
    || url.password
    || url.hostname === "0.0.0.0"
    || url.port === "0"
    || (!loopbackMtls && Number(url.port || "443") !== port)
  ) {
    throw new Error(
      "Use an HTTPS origin with the configured listener port and no path.",
    )
  }
  const hostname = url.hostname
  if (isIP(hostname) === 4) {
    if (hostname !== host && !loopbackMtls)
      throw new Error("Origin IP must match the listener IP.")
  } else if (!validDnsName(hostname)) {
    throw new Error(
      "Origin must use the listener IPv4 or a valid DNS hostname.",
    )
  }
  return { host, port, origin: url.origin }
}

async function canonicalProject(path: string): Promise<string> {
  const canonical = await realpath(path)
  if (!(await stat(canonical)).isDirectory())
    throw new Error("A project must be a directory.")
  return canonical
}

export async function validateConfig(
  value: unknown,
  verifyProjects = true,
): Promise<RemoteConfig> {
  if (!value || typeof value !== "object")
    throw new Error("Invalid remote configuration.")
  const config = value as Partial<RemoteConfig>
  if (config.loopbackHttp !== undefined && config.loopbackHttp !== true)
    throw new Error("Omit loopbackHttp or explicitly set it to true.")
  const loopbackHttp = config.loopbackHttp === true
  const publicOrigin = validatePublicOrigin(config.publicOrigin, loopbackHttp)
  let tls: TlsFiles | undefined
  if (loopbackHttp) {
    if (config.tls !== undefined)
      throw new Error("Loopback HTTP does not accept TLS configuration.")
  } else if (
    !config.tls
    || typeof config.tls !== "object"
    || typeof config.tls.cert !== "string"
    || !isAbsolute(config.tls.cert)
    || typeof config.tls.key !== "string"
    || !isAbsolute(config.tls.key)
  ) {
    throw new Error(
      "HTTPS requires absolute TLS certificate and private key paths. Initialize Remote with TLS.",
    )
  } else {
    const clientCa = config.tls.clientCa
    if (
      clientCa !== undefined
      && (typeof clientCa !== "string" || !isAbsolute(clientCa))
    ) {
      throw new Error("Client CA certificate path must be absolute.")
    }
    tls = {
      cert: config.tls.cert,
      key: config.tls.key,
      ...(clientCa === undefined ? {} : { clientCa }),
    }
  }
  const endpoint = validateEndpoint(
    config.host,
    config.port,
    config.origin,
    loopbackHttp,
    tls?.clientCa !== undefined,
  )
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
    config.importCodexProjects !== undefined
    && typeof config.importCodexProjects !== "boolean"
  ) {
    throw new Error("importCodexProjects must be a boolean.")
  }
  const importCodexProjects = config.importCodexProjects === true
  if (
    !Array.isArray(config.projects)
    || config.projects.length > 100
    || (!config.projects.length && !importCodexProjects)
  ) {
    throw new Error(
      "Register 1–100 projects, or explicitly enable Codex project import.",
    )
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
    const path =
      verifyProjects ? await canonicalProject(entry.path) : entry.path
    // Never silently retarget an already-registered project if a symlink/junction changes.
    if ((verifyProjects && path !== entry.path) || paths.has(path)) {
      throw new Error(
        "A registered project path changed or is duplicated. Review the local configuration.",
      )
    }
    ids.add(entry.id)
    paths.add(path)
    projects.push({ id: entry.id, name: entry.name, path })
  }
  return {
    ...endpoint,
    ...(tls ? { tls } : { loopbackHttp: true }),
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
    codexPath: config.codexPath,
    passwordHash: config.passwordHash,
    projects,
    importCodexProjects,
  }
}

export async function loadConfig(
  home: string,
  verifyProjects = true,
): Promise<RemoteConfig> {
  return validateConfig(
    JSON.parse(await readFile(join(home, "config.json"), "utf8")) as unknown,
    verifyProjects,
  )
}

export async function createConfig(
  home: string,
  options: {
    paths: string[]
    importCodexProjects?: boolean
    host: string
    origin?: string
    loopbackHttp?: boolean
    publicOrigin?: string
    port?: number
    cert?: string
    key?: string
    clientCa?: string
    mtlsPassword?: string
    codexPath?: string
    passwordHash: string
  },
) {
  const port = options.port ?? 4151
  const host = options.host
  const loopbackHttp = options.loopbackHttp === true
  const publicOrigin = validatePublicOrigin(options.publicOrigin, loopbackHttp)
  if (options.mtlsPassword !== undefined) {
    if (
      loopbackHttp
      || options.clientCa !== undefined
      || options.cert !== undefined
      || options.key !== undefined
    )
      throw new Error(
        "--mtls generates native HTTPS credentials; do not combine it with --loopback-http or custom TLS files.",
      )
    // Printable ASCII avoids device-specific PKCS#12 password encodings.
    if (!/^[!-~]{12,128}$/.test(options.mtlsPassword))
      throw new Error(
        "Choose a phone import password of 12–128 printable ASCII characters without spaces.",
      )
  }
  if (loopbackHttp && options.clientCa !== undefined)
    throw new Error("--client-ca requires HTTPS.")
  if (options.clientCa !== undefined && !options.clientCa.trim())
    throw new Error("Supply a client CA certificate path.")
  const clientCa =
    options.clientCa === undefined ? undefined : resolve(options.clientCa)
  const endpoint = validateEndpoint(
    host,
    port,
    options.origin ?? `${loopbackHttp ? "http" : "https"}://${host}:${port}`,
    loopbackHttp,
    clientCa !== undefined || options.mtlsPassword !== undefined,
  )
  const file = join(home, "config.json")
  // Avoid issuing another certificate for an already configured installation.
  const existing = await stat(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  })
  if (existing)
    throw new Error(
      "Remote is already configured. Stop it before changing local configuration.",
    )
  if (
    loopbackHttp
    && (options.cert !== undefined || options.key !== undefined)
  ) {
    throw new Error("--loopback-http cannot be combined with --cert or --key.")
  }
  if ((options.cert === undefined) !== (options.key === undefined)) {
    throw new Error(
      "Supply both --cert and --key, or omit both to generate a private CA and certificate.",
    )
  }
  const projects = await Promise.all(
    options.paths.map(async (entry) => {
      const path = await canonicalProject(resolve(entry))
      return { id: randomUUID(), name: basename(path) || path, path }
    }),
  )
  await mkdir(home, { recursive: true, mode: 0o700 })
  const generated =
    !loopbackHttp && options.cert === undefined && options.key === undefined ?
      await generateTls(home, endpoint.origin, host, options.mtlsPassword)
    : undefined
  let created = false
  try {
    const serverTls =
      generated ? { cert: generated.cert, key: generated.key }
      : options.cert && options.key ?
        { cert: resolve(options.cert), key: resolve(options.key) }
      : undefined
    const trustedClientCa = generated?.clientCa ?? clientCa
    const tls = serverTls && {
      ...serverTls,
      ...(trustedClientCa === undefined ? {} : { clientCa: trustedClientCa }),
    }
    const config = await validateConfig({
      ...endpoint,
      ...(loopbackHttp ? { loopbackHttp: true } : { tls }),
      publicOrigin,
      codexPath: options.codexPath ?? "codex",
      passwordHash: options.passwordHash,
      projects,
      importCodexProjects: options.importCodexProjects === true,
    })
    if (config.tls) await loadTls(config.tls, config.origin)
    const handle = await open(file, "wx", 0o600)
    created = true
    try {
      await handle.writeFile(JSON.stringify(config, null, 2) + "\n")
    } finally {
      await handle.close()
    }
    return { config, generated }
  } catch (error) {
    if (created) await unlink(file).catch(() => {})
    // Only clean the new directory generated for this initialization.
    if (generated)
      await rm(generated.directory, { recursive: true, force: true })
    throw error
  }
}

export async function changePassword(home: string, passwordHash: string) {
  const config = await validateConfig(
    {
      ...(await loadConfig(home, false)),
      passwordHash,
    },
    false,
  )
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

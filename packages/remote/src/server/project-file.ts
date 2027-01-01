import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { maxImageBytes } from "../composer"
import { bareFile, localPath, locationOf, previewKind } from "../file-preview"
import type { Message, Options } from "./codex-types"
import { assertProjectPath, samePath } from "./codex-values"

function imageType(path: string, bytes: Buffer) {
  const ext = path.split(".").at(-1)?.toLowerCase()
  if (
    ext === "png"
    && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
  )
    return "image/png"
  if (
    (ext === "jpg" || ext === "jpeg")
    && bytes.subarray(0, 3).toString("hex") === "ffd8ff"
  )
    return "image/jpeg"
  if (ext === "gif" && /^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6)))
    return "image/gif"
  if (
    ext === "webp"
    && bytes.toString("latin1", 0, 4) === "RIFF"
    && bytes.toString("latin1", 8, 12) === "WEBP"
  )
    return "image/webp"
}

function inside(root: string, path: string) {
  const local = relative(root, path)
  return !isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep)
}

// Check the actual assistant message. A substring (such as a prefix of a
// longer filename) must never grant access to an unrelated temporary file.
export function mentionsFile(message: Message | undefined, path: string) {
  if (message?.role !== "assistant") return false
  const matches = (value: string, encoded = false) => {
    const ref = localPath(value, encoded)
    return ref && locationOf(ref).path === path
  }
  for (const match of message.text.matchAll(bareFile))
    if (matches(match[0])) return true
  for (const match of message.text.matchAll(
    /`([^`\r\n]+)`|\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))/g,
  ))
    if (matches(match[1] ?? match[2] ?? match[3], !match[1])) return true
  return false
}

// macOS exposes these system paths through aliases. Normalize only the
// system prefix, never an untrusted descendant that could be a symlink.
function hostPath(path: string) {
  return process.platform === "darwin" && /^\/(?:tmp|var)\//.test(path + "/") ?
      "/private" + path
    : path
}

async function previewLocation(
  project: string,
  path: string,
  env: NodeJS.ProcessEnv,
) {
  const win = process.platform === "win32"
  const temp = (win ? env.TEMP || env.TMP : env.TMPDIR) || tmpdir()
  const defaults = join(homedir(), ".codex")
  const codex = env.CODEX_HOME || defaults
  const expanded = path
    .replace(/^~(?=[\\/])/, () => homedir())
    .replace(/^\$CODEX_HOME(?=[\\/])/, () => codex)
    .replace(/^(?:%TEMP%|\$TMPDIR)(?=[\\/])/i, () => temp)
    .replace(/^%TMP%(?=[\\/])/i, () => (win && env.TMP) || temp)
  const target = hostPath(resolve(project, expanded))
  const homes = [codex, defaults].filter(isAbsolute).map(hostPath)
  const home = homes.find((dir) => inside(dir, target))
  if (inside(project, target) && (!home || inside(home, project)))
    return { root: project, target }
  const roots =
    home ?
      previewKind(path) === "image" ?
        [join(home, "generated_images")]
      : []
    : [temp, tmpdir(), win ? env.TMP : "/tmp"]
  for (const dir of new Set(roots)) {
    if (!dir || !isAbsolute(dir) || /^[\\/]{2}/.test(dir)) continue
    const alias = hostPath(resolve(dir))
    // Windows commonly gives TEMP as an 8.3 path while Codex reports the
    // full user directory. Resolve only the configured root, not the file.
    const root = win && !home ? await realpath(alias).catch(() => null) : alias
    if (!root || root === dirname(root) || /^[\\/]{2}/.test(root)) continue
    if (inside(root, target)) return { root, target }
    if (inside(alias, target))
      return { root, target: join(root, relative(alias, target)) }
  }
}

export async function readProjectFile(
  project: string,
  path: string,
  { dataDir, env = process.env }: Pick<Options, "dataDir" | "env">,
  referenced: () => Promise<boolean> | undefined,
) {
  const kind = previewKind(path)
  if (
    !kind
    || /^[\\/]{2}/.test(path)
    || path.replace(/^[a-z]:[\\/]/i, "").includes(":")
    || path.split(/[\\/]/).includes("..")
  )
    return null

  const location = await previewLocation(project, path, env)
  if (!location || inside(hostPath(dataDir), location.target)) return null
  const { root, target } = location
  const privateRoot = await realpath(dataDir).catch(() => null)
  if (privateRoot && inside(privateRoot, target)) return null
  await assertProjectPath(project)
  if (root !== project) {
    if (!(await referenced())) return null
    await assertProjectPath(root)
  }

  // Walk from the registered root. Never follow links or Windows junctions.
  let file = root
  for (const part of relative(root, target).split(sep)) {
    if (
      part.startsWith(".")
      || /(?:^|[_.-])(?:secrets?|credentials?|passwords?|tokens?|id_rsa|id_ed25519|private[-_]?key|api[-_]?key)(?:[_.-]|$)/i.test(
        part,
      )
      || (process.platform === "win32"
        && /[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))
    )
      return null
    file = join(file, part)
    if ((await lstat(file)).isSymbolicLink()) return null
  }
  const limit = kind === "image" ? maxImageBytes : 512 * 1024
  const before = await lstat(file, { bigint: true })
  if (!before.isFile() || before.size > limit) return null
  if (!samePath(await realpath(file), file)) return null
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const info = await handle.stat({ bigint: true })
    if (
      !info.isFile()
      || info.nlink > 1
      || info.dev !== before.dev
      || info.ino !== before.ino
      || info.size > limit
    )
      return null
    const bytes = Buffer.alloc(Number(info.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (!bytesRead) return null
      offset += bytesRead
    }
    if (kind === "text") {
      if (bytes.includes(0)) return null
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      if (/-----BEGIN [^-\r\n]*PRIVATE KEY-----/.test(text)) return null
      return { type: "text/plain; charset=utf-8", bytes }
    }
    const type = imageType(file, bytes)
    return type ? { type, bytes } : null
  } finally {
    await handle.close()
  }
}

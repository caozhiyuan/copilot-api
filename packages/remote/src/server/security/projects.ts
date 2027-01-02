import { createHash } from "node:crypto"
import { open, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, isAbsolute, join } from "node:path"

import type { Project } from "../codex/controller"

const MAX_CONFIG_BYTES = 1024 * 1024
const MAX_PROJECTS = 500

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : {}
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path
}

/** Import only explicitly trusted local project directories, never credentials or other settings. */
export async function readCodexProjects(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Project[]> {
  const userHome =
    (process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME)
    || (env === process.env ? homedir() : "")
  const home = env.CODEX_HOME || (userHome ? join(userHome, ".codex") : "")
  if (!isAbsolute(home)) return []
  try {
    const filename = join(home, "config.toml")
    const info = await stat(filename)
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return []
    const handle = await open(filename, "r")
    let text: string
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.size > MAX_CONFIG_BYTES) return []
      // Limit the actual read as well as the stat, in case the file changes.
      const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1)
      let offset = 0
      while (offset < bytes.length) {
        const result = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        )
        if (!result.bytesRead) break
        offset += result.bytesRead
      }
      if (offset > MAX_CONFIG_BYTES) return []
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, offset),
      )
    } finally {
      await handle.close()
    }
    const config = record(Bun.TOML.parse(text))
    const projects = new Map<string, Project>()
    for (const [name, settings] of Object.entries(record(config.projects))) {
      if (record(settings).trust_level !== "trusted" || !isAbsolute(name))
        continue
      try {
        const path = await realpath(name)
        if (!(await stat(path)).isDirectory()) continue
        const normalized = pathKey(path)
        const id =
          "codex-"
          + createHash("sha256").update(normalized).digest("hex").slice(0, 32)
        if (!projects.has(normalized)) {
          projects.set(normalized, {
            id,
            name: basename(path) || "Project",
            path,
          })
        }
        if (projects.size >= MAX_PROJECTS) break
      } catch {
        // Missing or inaccessible projects are not allowed.
      }
    }
    return [...projects.values()]
  } catch {
    // Invalid, missing, unreadable or temporarily replaced config revokes imported access.
    return []
  }
}

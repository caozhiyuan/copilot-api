import { promises as fs } from "node:fs"
import type { RecordValue, RpcId } from "./types"
import { RemoteActionError } from "./errors"

export function object(value: unknown): RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value) ?
      (value as RecordValue)
    : {}
}
export function string(value: unknown): string {
  return typeof value === "string" ? value : ""
}
export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
export function spawnedParentId(thread: RecordValue): string {
  const spawn = object(object(object(thread.source).subAgent).thread_spawn)
  return string(spawn.parent_thread_id)
}
export function preview(value: unknown, max: number): string | null {
  const text = string(value).trim()
  if (!text) return null
  return text.length > max ? text.slice(0, max - 1) + "…" : text
}
export function rpcId(value: unknown): value is RpcId {
  return typeof value === "string" || typeof value === "number"
}
export function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ?
      a.toLowerCase() === b.toLowerCase()
    : a === b
}

export async function assertProjectPath(path: string): Promise<void> {
  let actual: string
  try {
    actual = await fs.realpath(path)
  } catch {
    throw new RemoteActionError("project_changed", "Project path changed")
  }
  if (!samePath(actual, path))
    throw new RemoteActionError("project_changed", "Project path changed")
}

export const MAX_THREADS = 500

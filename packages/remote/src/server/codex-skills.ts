import { createHash } from "node:crypto"
import { isAbsolute } from "node:path"
import type { RemoteSkill } from "../composer"
import { RemoteActionError } from "./codex-errors"
import { array, object, samePath, string } from "./codex-values"

export type NativeSkill = RemoteSkill & { path: string }

export function unavailableSkill() {
  return new RemoteActionError("skill_unavailable", "Codex skill unavailable")
}

export function normalizeSkills(result: unknown, cwd: string): NativeSkill[] {
  const group = array(object(result).data)
    .map(object)
    .find((item) => samePath(string(item.cwd), cwd))
  if (!group || !Array.isArray(group.skills)) throw unavailableSkill()
  const skills = new Map<string, NativeSkill>()
  for (const item of group.skills.map(object)) {
    const name = string(item.name)
    const path = string(item.path)
    if (
      item.enabled !== true
      || !name.trim()
      || name.length > 128
      || [...name].some(
        (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
      )
      || path.length > 4096
      || path.includes("\0")
      || !isAbsolute(path)
    )
      continue
    // The browser receives an opaque project-scoped handle, never a path.
    const id = createHash("sha256")
      .update(JSON.stringify([cwd, name, path]))
      .digest("hex")
    skills.set(id, {
      id,
      name,
      path,
      description: string(item.description).slice(0, 512),
    })
    if (skills.size >= 500) break
  }
  return [...skills.values()]
}

import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import { join } from "node:path"
import { RemoteActionError } from "./codex-errors"
import { clip } from "./codex-messages"
import type { SavedThread } from "./codex-types"
import { MAX_THREADS, object, string } from "./codex-values"

const MAX_INDEX_BYTES = 1024 * 1024

export class CodexThreadIndex {
  private readonly path: string
  private queue: Promise<void> = Promise.resolve()
  threads: SavedThread[] = []

  constructor(dataDir: string) {
    this.path = join(dataDir, "threads.json")
  }

  // Only index mutation/read-modify-write is serialized, never a model turn.
  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release!: () => void
    this.queue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async load() {
    this.threads = []
    try {
      const stat = await fs.stat(this.path)
      if (stat.size > MAX_INDEX_BYTES) throw new Error("Thread index too large")
      const parsed: unknown = JSON.parse(await fs.readFile(this.path, "utf8"))
      if (!Array.isArray(parsed)) throw new Error("Invalid thread index")
      this.threads = parsed.slice(0, MAX_THREADS).flatMap((entry: unknown) => {
        const t = object(entry)
        const projectId = string(t.projectId)
        const id = string(t.id)
        const path = string(t.path)
        // Preserve opaque entries even when project access has been revoked.
        return projectId && id && path ?
            [
              {
                id,
                path,
                projectId,
                title: clip(string(t.title), 120),
                ...(t.pinned === true && { pinned: true }),
                ...(Array.isArray(t.taskToolTokenHashes) && {
                  taskToolTokenHashes: t.taskToolTokenHashes
                    .filter(
                      (hash: unknown): hash is string =>
                        typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
                    )
                    .slice(0, 2),
                }),
              },
            ]
          : []
      })
    } catch (err) {
      if (object(err).code !== "ENOENT")
        throw new Error("Cannot read Remote thread index")
    }
  }

  // Callers may need to recheck access before publishing a saved list in memory.
  async save(threads = this.threads) {
    const temp = this.path + "." + randomUUID() + ".tmp"
    try {
      const text = JSON.stringify(threads)
      if (Buffer.byteLength(text) > MAX_INDEX_BYTES)
        throw new Error("Thread index too large")
      await fs.writeFile(temp, text, {
        flag: "wx",
        mode: 0o600,
      })
      await fs.rename(temp, this.path)
    } catch {
      await fs.unlink(temp).catch(() => {})
      throw new RemoteActionError(
        "index_failed",
        "Cannot save Remote thread index",
      )
    }
  }

  remove(threadId: string) {
    return this.runExclusive(async () => {
      const remaining = this.threads.filter((thread) => thread.id !== threadId)
      await this.save(remaining)
      this.threads = remaining
    })
  }
}

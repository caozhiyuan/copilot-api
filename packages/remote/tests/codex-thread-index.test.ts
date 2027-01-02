import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CodexThreadIndex } from "../src/server/codex/thread-index"

test("refuses to save a thread index larger than the load limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "remote-index-"))
  try {
    const index = new CodexThreadIndex(directory)
    const original = [
      {
        id: "safe",
        projectId: "p",
        title: "Safe conversation",
        path: join(directory, "project"),
      },
    ]
    await index.save(original)
    const oversized = Array.from({ length: 500 }, (_, i) => ({
      id: "thread-" + i,
      projectId: "p",
      title: "Conversation",
      path: "/" + "a".repeat(2200),
    }))
    await expect(index.save(oversized)).rejects.toMatchObject({
      code: "index_failed",
    })
    await index.load()
    expect(index.threads).toEqual(original)
    expect(
      JSON.parse(await readFile(join(directory, "threads.json"), "utf8")),
    ).toEqual(original)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

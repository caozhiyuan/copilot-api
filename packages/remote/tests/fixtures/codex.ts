import { afterEach, beforeEach } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CodexController } from "../../src/server/codex"
import type { Options } from "../../src/server/codex/types"
import { mockCodex } from "./mock-codex"

export async function until(predicate: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("Timed out waiting for fixture")
}

class CodexFixture {
  root!: string
  project!: string
  data!: string
  controller!: CodexController
  readonly changes: [string | undefined, string | null | undefined][] = []

  async start() {
    this.changes.length = 0
    this.root = await realpath(await mkdtemp(join(tmpdir(), "remote-codex-")))
    this.project = join(this.root, "project")
    this.data = join(this.root, "data")
    await mkdir(this.project)
    await writeFile(this.script, mockCodex)
    await this.startController({
      onChange: (id, draft) => this.changes.push([id, draft]),
    })
  }

  async startController(
    options: Partial<
      Pick<
        Options,
        "projects" | "getProjects" | "onChange" | "env" | "taskTools"
      >
    > = {},
  ) {
    this.controller = new CodexController({
      codexPath: process.execPath,
      codexArgs: [this.script],
      dataDir: this.data,
      projects: options.projects ?? [
        { id: "p", name: "Project", path: this.project },
      ],
      getProjects: options.getProjects,
      taskTools: options.taskTools,
      onChange: options.onChange ?? (() => {}),
      env: { ...process.env, FIXTURE_PROJECT: this.project, ...options.env },
    })
    await this.controller.start()
  }

  async close() {
    await this.controller.close()
    await rm(this.root, { recursive: true, force: true })
  }

  // Explicit argv preserves a path containing spaces on every OS, without
  // relying on executable permissions, a .cmd shim, or a shell.
  private get script() {
    return join(this.root, "mock codex.js")
  }

  draftId() {
    const draft = this.controller.snapshot().draft
    if (!draft) throw new Error("Expected local draft")
    return draft.id
  }

  injectNative(
    threadId: string,
    method: string,
    fields: Record<string, unknown>,
  ) {
    // Deterministic synthetic native notifications for state-machine edge cases.
    const receiver = this.controller as unknown as {
      receive: (message: Record<string, unknown>) => void
    }
    receiver.receive({ method, params: { threadId, ...fields } })
  }

  injectChild(
    method: string,
    fields: Record<string, unknown>,
    childId = "detail-v2",
  ) {
    this.injectNative(childId, method, { turnId: "synthetic-turn", ...fields })
  }

  scopedTexts(threadId: string) {
    return this.controller
      .snapshot(threadId)
      .messages.map((message) => message.text)
  }

  async parallelTask(
    tag: string,
    projectId = "p",
    model?: string,
    effort?: string,
    options?: Parameters<CodexController["send"]>[5],
  ) {
    const draft = await this.controller.createThread(projectId)
    await this.controller.send(
      draft,
      tag,
      model,
      effort,
      "request-" + tag,
      options,
    )
    const state = this.controller.snapshot(draft)
    if (!state.activeThreadId || !state.activeTurnId)
      throw new Error("Expected a live materialized scoped turn")
    return { draft, id: state.activeThreadId, turn: state.activeTurnId }
  }
}

export function setupCodex() {
  const fixture = new CodexFixture()
  beforeEach(() => fixture.start())
  afterEach(() => fixture.close())
  return fixture
}

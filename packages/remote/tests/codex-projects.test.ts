import { expect, test } from "bun:test"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { readCodexProjects } from "../src/server/security/projects"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("refreshes imported project access and preserves only stop ability after in-flight revocation", async () => {
  await remote.controller.close()
  let allow = true
  const imported = { id: "imported", name: "Imported", path: remote.project }
  await remote.startController({
    projects: [],
    getProjects: async () => (allow ? [imported] : []),
  })
  expect(remote.controller.snapshot().projects).toEqual([
    { id: "imported", name: "Imported" },
  ])
  await remote.controller.createThread("imported")
  await remote.controller.send(
    remote.draftId(),
    "hold",
    undefined,
    undefined,
    "1",
  )
  allow = false
  await expect(
    remote.controller.send(
      "remote-thread",
      "revoked",
      undefined,
      undefined,
      "2",
    ),
  ).rejects.toThrow("Unknown thread")
  const revoked = remote.controller.snapshot()
  expect(revoked.projects).toEqual([])
  expect(revoked.threads).toEqual([])
  expect(revoked.messages).toEqual([])
  expect(revoked.activeThreadId).toBe("remote-thread")
  expect(revoked.busy).toBe(true)
  await remote.controller.interrupt("remote-thread")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().activeThreadId).toBeNull()
  await expect(remote.controller.selectThread("remote-thread")).rejects.toThrow(
    "Unknown thread",
  )
  await expect(
    remote.controller.archiveThread("remote-thread"),
  ).rejects.toThrow("Unknown thread")
  await expect(remote.controller.createThread("imported")).rejects.toThrow(
    "Unknown project",
  )
  allow = true
  await remote.controller.selectThread("remote-thread")
  expect(remote.controller.snapshot().messages[0]?.text).toBe("Saved reply")
})

test("declines pending approval when a fresh project check detects revoked access", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "approval",
    undefined,
    undefined,
    "1",
  )
  await until(() => remote.controller.snapshot().approvals.length === 1)
  const pending = remote.controller.snapshot().approvals[0]
  allow = false
  await expect(
    remote.controller.approve("remote-thread", pending.id, "accept"),
  ).rejects.toThrow("Unknown thread")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().approvals).toEqual([])
  expect(remote.controller.snapshot().messages).toEqual([])
})

test("manual projects win over imported aliases and hidden persisted entries survive restart", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "persist",
    undefined,
    undefined,
    "1",
  )
  await until(() => !remote.controller.snapshot().busy)
  await remote.controller.close()
  await remote.startController({
    projects: [],
    getProjects: async () => [],
  })
  expect(remote.controller.snapshot().threads).toEqual([])
  await remote.controller.close()
  await remote.startController({
    projects: [{ id: "p", name: "Manual", path: remote.project }],
    getProjects: async () => [
      { id: "alias", name: "Imported alias", path: remote.project },
    ],
  })
  expect(remote.controller.snapshot().projects).toEqual([
    { id: "p", name: "Manual" },
  ])
  expect(remote.controller.snapshot().threads).toHaveLength(1)
  await remote.controller.selectThread("remote-thread")
  expect(remote.controller.snapshot().messages[0]?.text).toBe("Saved reply")
})

test("polls and revokes the imported project list without a browser action", async () => {
  await checkProjectRevocation(false)
}, 12_000)

test("revokes cached imported conversations after Codex disconnects", async () => {
  await checkProjectRevocation(true)
}, 12_000)

async function checkProjectRevocation(disconnect: boolean) {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  await remote.controller.createThread("p")
  if (disconnect) {
    await remote.controller.send(
      remote.draftId(),
      "context-disconnected",
      undefined,
      undefined,
      "disconnect",
    )
    await until(() => !!remote.controller.snapshot().error)
    expect(remote.controller.snapshot().messages.length).toBeGreaterThan(0)
  }
  allow = false
  // Allow a real periodic refresh without any write or read action triggering it.
  const deadline = Date.now() + 8000
  while (remote.controller.snapshot().projects.length && Date.now() < deadline)
    await Bun.sleep(50)
  expect(remote.controller.snapshot().projects).toEqual([])
  expect(remote.controller.snapshot().threads).toEqual([])
  expect(remote.controller.snapshot().messages).toEqual([])
  expect(remote.controller.snapshot().activeThreadId).toBeNull()
}

test("a malformed Codex configuration immediately revokes imports on action", async () => {
  await remote.controller.close()
  const codexHome = join(remote.root, "codex-home")
  await mkdir(codexHome)
  const config = join(codexHome, "config.toml")
  await writeFile(
    config,
    `[projects.${JSON.stringify(remote.project)}]\ntrust_level = "trusted"\n`,
  )
  await remote.startController({
    projects: [],
    getProjects: () => readCodexProjects({ CODEX_HOME: codexHome }),
  })
  const id = remote.controller.snapshot().projects[0].id
  await writeFile(config, "invalid = [")
  await expect(remote.controller.createThread(id)).rejects.toThrow(
    "Unknown project",
  )
  expect(remote.controller.snapshot().projects).toEqual([])
})

test("revoking the active project's trust clears context usage and compaction metadata", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
  })
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "context",
    undefined,
    undefined,
    "ctx",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().contextUsage?.usedTokens).toBe(35000)
  allow = false
  await expect(
    remote.controller.send(
      "remote-thread",
      "revoked",
      undefined,
      undefined,
      "blocked",
    ),
  ).rejects.toThrow("Unknown thread")
  expect(remote.controller.snapshot().contextUsage).toBeNull()
  expect(remote.controller.snapshot().messages).toEqual([])
})

test("dropping project trust while restored token usage is buffered never exposes the pending native context", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
    env: {
      FIXTURE_DELAY_HISTORY: "1",
    },
  })
  await remote.controller.listHistory("p")
  const pending = remote.controller.resumeHistory("p", "history-desktop")
  const observed = pending.then(
    () => "unexpected",
    (error: unknown) => String(error),
  )
  for (let i = 0; i < 100; i++) {
    const trace = await readFile(
      join(remote.project, "fixture-rpc.log"),
      "utf8",
    )
    if (trace.includes("thread/resume")) break
    await Bun.sleep(10)
  }
  expect(remote.controller.snapshot().contextUsage).toBeNull()
  allow = false
  expect(await observed).toContain("Unknown project")
  expect(remote.controller.snapshot().contextUsage).toBeNull()
  expect(remote.controller.snapshot().threads).toEqual([])
})

test("reads only authorized native project defaults without opening threads", async () => {
  await remote.controller.close()
  const other = join(remote.root, "other")
  await mkdir(other)
  await remote.startController({
    projects: [
      { id: "p", name: "Configured", path: remote.project },
      { id: "q", name: "Unconfigured", path: other },
    ],
    env: { FIXTURE_PROJECT_DEFAULTS: "1" },
  })
  expect(await remote.controller.projectDefaults("p")).toEqual({
    model: "m",
    effort: "high",
  })
  expect(await remote.controller.projectDefaults("q")).toEqual({
    model: null,
    effort: null,
  })
  const trace = await readFile(join(remote.project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("thread/start")
  expect(remote.controller.snapshot().activeThreadId).toBeNull()
  await expect(
    remote.controller.projectDefaults("foreign"),
  ).rejects.toMatchObject({ code: "unknown_project" })
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_PROJECT_DEFAULTS: "error" } })
  expect(await remote.controller.projectDefaults("p")).toEqual({
    model: null,
    effort: null,
  })
  await remote.controller.close()
  await expect(remote.controller.projectDefaults("p")).rejects.toMatchObject({
    code: "disconnected",
  })
})

test("rechecks project scope before returning delayed native default metadata", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
    env: { FIXTURE_PROJECT_DEFAULTS: "delay" },
  })
  const request = remote.controller.projectDefaults("p")
  const rejected = expect(request).rejects.toMatchObject({
    code: "unknown_project",
  })
  await until(() =>
    readFileSync(join(remote.project, "fixture-rpc.log"), "utf8").includes(
      "config/read",
    ),
  )
  allow = false
  await rejected
  expect(remote.controller.snapshot().projects).toEqual([])
})

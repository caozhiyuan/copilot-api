import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  realpath,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CodexController, RemoteActionError } from "../src/server/codex"
import { readCodexProjects } from "../src/server/projects"

let root: string
let project: string
let data: string
let controller: CodexController
const fixture = String.raw`
#!/usr/bin/env node
const readline = require("node:readline")
const fs = require("node:fs")
const path = require("node:path")
const historyPath = path.join(process.env.FIXTURE_PROJECT, "fixture-history.json")
let persisted = {}
try { persisted = JSON.parse(fs.readFileSync(historyPath, "utf8")) } catch {}
const live = new Map()
let current, prompt, n=0, next=0
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n")
const respond = (id, result) => send({ id, result })
const errorResponse = (id, message, code=-32600) => send({id,error:{code,message}})
const persist = (thread) => { persisted[thread.id] = thread; fs.writeFileSync(historyPath,JSON.stringify(persisted)) }
const metadata = (thread, turns=[]) => ({id:thread.id,cwd:thread.cwd,turns,status:{type:thread.active?"active":"idle"}})
const event = (method, params) => send({ method, params: { threadId: current.id, ...params } })
const finish = (status) => {
  current.active=false; persist(current)
  event("turn/completed", { turn: { id:"turn", status } })
}
readline.createInterface({input:process.stdin}).on("line", line => {
  const { id, method, params, result, error } = JSON.parse(line)
  switch(method) {
    case "initialize": return respond(id, {})
    case "model/list": return respond(id, { data: [{id:"m",model:"m",displayName:"Model",supportedReasoningEfforts:[{reasoningEffort:"high"}]}] })
    case "thread/start": {
      let threadId
      do { next++; threadId=next===1?"remote-thread":"remote-thread-"+next } while (persisted[threadId])
      current={id:threadId,cwd:params.cwd,active:false}
      live.set(threadId,current)
      return respond(id,{thread:metadata(current)})
    }
    case "thread/read": {
      if(params.threadId==="broken-read") return errorResponse(id,"failed to read persisted history",-32603)
      const found=live.get(params.threadId)||persisted[params.threadId]
      if(!found) return errorResponse(id,"thread not loaded: "+params.threadId)
      // Some real Codex builds reject even metadata-only reads of blank
      // threads. The controller must not depend on either read or resume.
      if(!persisted[params.threadId]) return errorResponse(id,"failed to load pending thread metadata",-32603)
      return respond(id,{thread:metadata(found)})
    }
    case "thread/resume": {
      // Match real Codex: an empty loaded thread has no persisted rollout.
      if(!persisted[params.threadId]) return errorResponse(id,"no rollout found for thread id "+params.threadId)
      current=persisted[params.threadId]
      live.set(current.id,current)
      return respond(id,{thread:metadata(current,[{id:"done",status:"completed",items:[{type:"agentMessage",id:"a",text:"Saved reply"}]}])})
    }
    case "thread/archive": {
      const found=live.get(params.threadId)||persisted[params.threadId]
      if(!found||found.active||found.failArchive) return errorResponse(id,"failed to archive session",-32603)
      persist({...found,archived:true})
      live.delete(found.id)
      return respond(id,{})
    }
    case "turn/start":
      current=live.get(params.threadId)
      if(!current) return errorResponse(id,"thread not loaded: "+params.threadId)
      current.active=true
      prompt=params.input[0].text;
      current.failArchive=prompt==="archive-fail"
      persist(current)
      event("turn/started",{turn:{id:"turn"}});
      respond(id,{turn:{id:"turn"}});
      event("item/started",{item:{type:"userMessage",id:"u"+(++n),content:params.input}});
      event("item/agentMessage/delta",{itemId:"a"+n,delta:"Hello "});
      event("item/agentMessage/delta",{itemId:"a"+n,delta:"world"});
      if(prompt==="approval") return eventApproval();
      if(prompt==="unsupported") return send({id:"server-request",method:"item/permissions/requestApproval",params:{threadId:current.id,turnId:"turn"}});
      if(prompt==="file") {
        event("item/started",{item:{type:"fileChange",id:"file",changes:[{path:"hello.txt",kind:{type:"add"},diff:"+hello"}],status:"inProgress"}});
        return send({id:"file-approval",method:"item/fileChange/requestApproval",params:{threadId:current.id,turnId:"turn",itemId:"file"}});
      }
      if(prompt==="hold") return;
      event("item/completed",{item:{type:"agentMessage",id:"a"+n,text:"Hello world"}});
      finish("completed");
      break;
    case "turn/interrupt":
      respond(id,{});finish("interrupted");break;
    case undefined:
      if (id === "approval" || id === "file-approval" || id === "server-request") {
        event("item/completed",{item:{type:"agentMessage",id:"approval-result",text:result?.decision || (error ? "unsupported" : "missing")}});
        finish("completed")
      }
  }
})
function eventApproval() {
  return send({ id:"approval",method:"item/commandExecution/requestApproval",params:{threadId:current.id,turnId:"turn",itemId:"cmd",command:"echo hi",cwd:current.cwd} })
}
`.trimStart()
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("Timed out waiting for fixture")
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "remote-codex-")))
  project = join(root, "project")
  data = join(root, "data")
  await mkdir(project)
  const codexPath = join(root, "codex")
  await writeFile(codexPath, fixture, { mode: 0o700 })
  controller = new CodexController({
    codexPath,
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
})
afterEach(async () => {
  await controller.close()
  await rm(root, { recursive: true, force: true })
})
test("lists models, whitelists projects, persists only the created thread, streams text", async () => {
  expect(controller.snapshot().models).toEqual([
    { id: "m", name: "Model", efforts: ["high"] },
  ])
  await expect(controller.createThread("not-allowed")).rejects.toThrow(
    "Unknown project",
  )
  await controller.createThread("p")
  try {
    await controller.selectThread("unknown")
    throw new Error("Expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteActionError)
    expect((error as RemoteActionError).code).toBe("unknown_thread")
  }
  await expect(
    controller.send("remote-thread", "Hi", "other", undefined, "bad"),
  ).rejects.toThrow("Unsupported model")
  await controller.send("remote-thread", "Hi", "m", "high", "first")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  expect(controller.snapshot().threads[0]?.title).toBe("Hi")
  expect(
    (
      JSON.parse(await readFile(join(data, "threads.json"), "utf8")) as {
        id: string
      }[]
    )[0].id,
  ).toBe("remote-thread")
  await controller.send(
    "remote-thread",
    "Repeated",
    undefined,
    undefined,
    "first",
  )
  expect(controller.snapshot().messages.map((m) => m.text)).not.toContain(
    "Repeated",
  )
})
test("accepts one native command approval and rejects duplicate resolution", async () => {
  await controller.createThread("p")
  await controller.send("remote-thread", "approval", undefined, undefined, "1")
  await until(() => controller.snapshot().approvals.length === 1)
  const approval = controller.snapshot().approvals[0]
  expect(approval.description).toContain("echo hi")
  await expect(
    controller.approve("unknown", approval.id, "accept"),
  ).rejects.toThrow()
  await controller.approve("remote-thread", approval.id, "accept")
  await expect(
    controller.approve("remote-thread", approval.id, "accept"),
  ).rejects.toThrow()
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain("accept")
})
test("file change approval shows complete patch; unsupported permissions are rejected", async () => {
  await controller.createThread("p")
  await controller.send("remote-thread", "file", undefined, undefined, "1")
  await until(() => controller.snapshot().approvals.length === 1)
  const approval = controller.snapshot().approvals[0]
  expect(approval.description).toContain("+hello")
  await controller.approve("remote-thread", approval.id, "decline")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain("decline")
  await controller.send(
    "remote-thread",
    "unsupported",
    undefined,
    undefined,
    "2",
  )
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().approvals).toEqual([])
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "unsupported",
  )
})
test("interrupts a turn without allowing overlapping turns", async () => {
  await controller.createThread("p")
  await controller.send("remote-thread", "hold", undefined, undefined, "1")
  await expect(
    controller.send("remote-thread", "overlap", undefined, undefined, "2"),
  ).rejects.toThrow()
  await expect(controller.archiveThread("remote-thread")).rejects.toThrow(
    "in progress",
  )
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Turn interrupted",
  )
})
test("restarts and restores only Remote-owned threads", async () => {
  await controller.createThread("p")
  await controller.send("remote-thread", "persist", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.close()
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().messages[0]?.text).toBe("Saved reply")
  await expect(controller.selectThread("foreign-id")).rejects.toThrow()
})

test("refreshes imported project access and preserves only stop ability after in-flight revocation", async () => {
  await controller.close()
  let allow = true
  const imported = { id: "imported", name: "Imported", path: project }
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [],
    getProjects: async () => (allow ? [imported] : []),
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().projects).toEqual([
    { id: "imported", name: "Imported" },
  ])
  await controller.createThread("imported")
  await controller.send("remote-thread", "hold", undefined, undefined, "1")
  allow = false
  await expect(
    controller.send("remote-thread", "revoked", undefined, undefined, "2"),
  ).rejects.toThrow("Unknown thread")
  const revoked = controller.snapshot()
  expect(revoked.projects).toEqual([])
  expect(revoked.threads).toEqual([])
  expect(revoked.messages).toEqual([])
  expect(revoked.activeThreadId).toBe("remote-thread")
  expect(revoked.busy).toBe(true)
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().activeThreadId).toBeNull()
  await expect(controller.selectThread("remote-thread")).rejects.toThrow(
    "Unknown thread",
  )
  await expect(controller.archiveThread("remote-thread")).rejects.toThrow(
    "Unknown thread",
  )
  await expect(controller.createThread("imported")).rejects.toThrow(
    "Unknown project",
  )
  allow = true
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().messages[0]?.text).toBe("Saved reply")
})
test("declines pending approval when a fresh project check detects revoked access", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await controller.send("remote-thread", "approval", undefined, undefined, "1")
  await until(() => controller.snapshot().approvals.length === 1)
  const pending = controller.snapshot().approvals[0]
  allow = false
  await expect(
    controller.approve("remote-thread", pending.id, "accept"),
  ).rejects.toThrow("Unknown thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().approvals).toEqual([])
  expect(controller.snapshot().messages).toEqual([])
})
test("manual projects win over imported aliases and hidden persisted entries survive restart", async () => {
  await controller.createThread("p")
  await controller.send("remote-thread", "persist", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.close()
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [],
    getProjects: async () => [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().threads).toEqual([])
  await controller.close()
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [{ id: "p", name: "Manual", path: project }],
    getProjects: async () => [
      { id: "alias", name: "Imported alias", path: project },
    ],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().projects).toEqual([{ id: "p", name: "Manual" }])
  expect(controller.snapshot().threads).toHaveLength(1)
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().messages[0]?.text).toBe("Saved reply")
})
test("polls and revokes the imported project list without a browser action", async () => {
  await controller.close()
  let allow = true
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: project }] : [],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  allow = false
  // Allow a real periodic refresh without any write or read action triggering it.
  const deadline = Date.now() + 8000
  while (controller.snapshot().projects.length && Date.now() < deadline)
    await Bun.sleep(50)
  expect(controller.snapshot().projects).toEqual([])
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().activeThreadId).toBeNull()
}, 12_000)

test("a malformed Codex configuration immediately revokes imports on action", async () => {
  await controller.close()
  const codexHome = join(root, "codex-home")
  await mkdir(codexHome)
  const config = join(codexHome, "config.toml")
  await writeFile(
    config,
    `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`,
  )
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [],
    getProjects: () => readCodexProjects({ CODEX_HOME: codexHome }),
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  const id = controller.snapshot().projects[0].id
  await writeFile(config, "invalid = [")
  await expect(controller.createThread(id)).rejects.toThrow("Unknown project")
  expect(controller.snapshot().projects).toEqual([])
})

test("switches from existing A to empty B and back even when both read and resume reject B", async () => {
  await controller.createThread("p")
  await controller.send("remote-thread", "First A", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.createThread("p")
  const b = controller.snapshot().activeThreadId!
  expect(b).not.toBe("remote-thread")
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().messages[0]?.text).toBe("Saved reply")
  await controller.selectThread(b)
  expect(controller.snapshot().activeThreadId).toBe(b)
  expect(controller.snapshot().messages).toEqual([])
  await controller.send(b, "First B", undefined, undefined, "2")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  expect(controller.snapshot().threads).toHaveLength(2)
})
test("does not resurrect empty drafts after Remote's app-server restarts", async () => {
  await controller.createThread("p")
  await controller.close()
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().threads).toEqual([])
})
test("archives drafts and completed threads using native archive, preserving Codex history", async () => {
  await controller.createThread("p")
  await controller.send("remote-thread", "Persist A", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.createThread("p")
  const b = controller.snapshot().activeThreadId!
  expect(await controller.archiveThread(b)).toEqual({ archived: true })
  expect(controller.snapshot().activeThreadId).toBeNull()
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "remote-thread",
  ])
  await controller.selectThread("remote-thread")
  expect(await controller.archiveThread("remote-thread")).toEqual({
    archived: true,
  })
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().messages).toEqual([])
  expect(controller.snapshot().activeThreadId).toBeNull()
  const actualHistory = JSON.parse(
    await readFile(join(project, "fixture-history.json"), "utf8"),
  ) as Record<string, { archived: boolean }>
  expect(actualHistory[b].archived).toBe(true)
  expect(actualHistory["remote-thread"].archived).toBe(true)
  await controller.close()
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  expect(controller.snapshot().threads).toEqual([])
  await expect(controller.archiveThread("remote-thread")).rejects.toThrow(
    "Unknown thread",
  )
})
test("removes only an explicitly missing stale index entry and retains ambiguous failures", async () => {
  await controller.close()
  await writeFile(
    join(data, "threads.json"),
    JSON.stringify(
      ["stale", "broken-read"].map((id) => ({
        id,
        projectId: "p",
        path: project,
        title: "New conversation",
      })),
    ),
  )
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  try {
    await controller.archiveThread("broken-read")
    throw new Error("Expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteActionError)
    expect((error as RemoteActionError).code).toBe("read_rejected")
  }
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "stale",
    "broken-read",
  ])
  expect(await controller.archiveThread("stale")).toEqual({ archived: false })
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "broken-read",
  ])
  const saved = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(saved.map((t) => t.id)).toEqual(["broken-read"])
})
test("does not remove local index when Codex archive itself rejects the request", async () => {
  await controller.createThread("p")
  await controller.send(
    "remote-thread",
    "archive-fail",
    undefined,
    undefined,
    "1",
  )
  await until(() => !controller.snapshot().busy)
  await expect(controller.archiveThread("remote-thread")).rejects.toThrow(
    "Codex rejected",
  )
  expect(controller.snapshot().threads).toHaveLength(1)
  const saved = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(saved[0].id).toBe("remote-thread")
})

test("a revoked project after draft index write but before dispatch does not persist an unsent draft", async () => {
  await controller.close()
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [],
    getProjects: async () => {
      const indexExists = await readFile(
        join(data, "threads.json"),
        "utf8",
      ).then(
        () => true,
        () => false,
      )
      return indexExists ? [] : [{ id: "p", name: "Project", path: project }]
    },
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project },
  })
  await controller.start()
  await controller.createThread("p")
  await expect(
    controller.send("remote-thread", "Never sent", undefined, undefined, "1"),
  ).rejects.toThrow("Unknown thread")
  expect(
    JSON.parse(await readFile(join(data, "threads.json"), "utf8")),
  ).toEqual([])
  await expect(
    readFile(join(project, "fixture-history.json"), "utf8"),
  ).rejects.toThrow()
})

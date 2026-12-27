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
import { CodexController } from "../src/server/codex"
import { readCodexProjects } from "../src/server/projects"

let root: string
let project: string
let data: string
let controller: CodexController
const fixture = String.raw`
#!/usr/bin/env node
const readline = require("node:readline")
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n")
const respond = (id, result) => send({ id, result })
let cwd, prompt, n=0;
const messages=[]
const thread = () => ({ id: "remote-thread", cwd, turns: messages })
const event = (method, params) => send({ method, params: { threadId: "remote-thread", ...params } })
const finish = (status) => {
  event("turn/completed", { turn: { id:"turn", status } })
}
readline.createInterface({input:process.stdin}).on("line", line => {
  const { id, method, params, result, error } = JSON.parse(line)
  switch(method) {
    case "initialize": return respond(id, {})
    case "model/list": return respond(id, { data: [{id:"m",model:"m",displayName:"Model",supportedReasoningEfforts:[{reasoningEffort:"high"}]}] })
    case "thread/start":
      cwd=params.cwd;
      return respond(id, {thread:thread()})
    case "thread/resume":
      cwd=process.env.FIXTURE_PROJECT;
      messages.push({id:"done",status:"completed",items:[{type:"agentMessage",id:"a",text:"Saved reply"}]});
      return respond(id, {thread:thread()})
    case "turn/start":
      prompt=params.input[0].text;
      event("turn/started",{turn:{id:"turn"}});
      respond(id,{turn:{id:"turn"}});
      event("item/started",{item:{type:"userMessage",id:"u"+(++n),content:params.input}});
      event("item/agentMessage/delta",{itemId:"a"+n,delta:"Hello "});
      event("item/agentMessage/delta",{itemId:"a"+n,delta:"world"});
      if(prompt==="approval") return eventApproval();
      if(prompt==="unsupported") return send({id:"server-request",method:"item/permissions/requestApproval",params:{threadId:"remote-thread",turnId:"turn"}});
      if(prompt==="file") {
        event("item/started",{item:{type:"fileChange",id:"file",changes:[{path:"hello.txt",kind:{type:"add"},diff:"+hello"}],status:"inProgress"}});
        return send({id:"file-approval",method:"item/fileChange/requestApproval",params:{threadId:"remote-thread",turnId:"turn",itemId:"file"}});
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
  return send({ id:"approval",method:"item/commandExecution/requestApproval",params:{threadId:"remote-thread",turnId:"turn",itemId:"cmd",command:"echo hi",cwd} })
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
  await expect(controller.selectThread("unknown")).rejects.toThrow(
    "Unknown thread",
  )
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
  await controller.interrupt("remote-thread")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Turn interrupted",
  )
})
test("restarts and restores only Remote-owned threads", async () => {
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

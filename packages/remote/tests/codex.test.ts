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
const tracePath = path.join(process.env.FIXTURE_PROJECT, "fixture-rpc.log")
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
  if (method) fs.appendFileSync(tracePath, method+"\n")
  switch(method) {
    case "initialize": return respond(id, {})
    case "model/list": return respond(id, { data: [{id:"m",model:"m",displayName:"Model",supportedReasoningEfforts:[{reasoningEffort:"high"}]}] })
    case "thread/start": {
      if(process.env.FIXTURE_FAIL_START==="1") return errorResponse(id,"failed to create native thread",-32603)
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
      return respond(id,{thread:metadata(current,[{id:"done",status:"completed",items:[{type:"agentMessage",id:"a",text:"Saved reply"},...(current.subagentItems||[])]}])})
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
      prompt=params.input[0].text;
      if(prompt==="missing-turn") return errorResponse(id,"thread not found: "+params.threadId)
      current.active=true
      current.failArchive=prompt==="archive-fail"
      persist(current)
      if(prompt==="turn-uncertain") return errorResponse(id,"turn dispatch failed",-32603)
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
      if(prompt==="subagents") {
        const spawn = (id,receiver,model,reasoningEffort,status,prompt)=>({
          id,type:"collabAgentToolCall",tool:"spawnAgent",status:"completed",senderThreadId:current.id,
          receiverThreadIds:[receiver],model,reasoningEffort,prompt,
          agentsStates:{[receiver]:{status,message:"PRIVATE_CHILD_RESULT"}}
        })
        const v2=(id,agentThreadId,kind,agentPath,model=null,reasoningEffort=null)=>({
          id,type:"subAgentActivity",kind,agentThreadId,agentPath,model,reasoningEffort
        })
        event("item/started",{item:{id:"begin",type:"collabAgentToolCall",tool:"spawnAgent",status:"inProgress",senderThreadId:current.id,receiverThreadIds:[],agentsStates:{},model:"model-a",reasoningEffort:"high",prompt:"Check code"}})
        current.subagentItems=[
          spawn("spawn-v1","child-v1","model-a","high","running","Check code"),
          {id:"wait-v1",type:"collabAgentToolCall",tool:"wait",status:"completed",senderThreadId:current.id,receiverThreadIds:["child-v1"],agentsStates:{"child-v1":{status:"completed",message:"PRIVATE_CHILD_RESULT"}},prompt:null,model:null,reasoningEffort:null},
          {id:"tool-completed-only",type:"collabAgentToolCall",tool:"sendInput",status:"completed",senderThreadId:current.id,receiverThreadIds:["child-unknown"],agentsStates:{},prompt:"Parent assignment"},
          spawn("spawn-running","child-running","model-b",null,"running","Keep running"),
          v2("v2-start","child-v2","started","/root/worker","model-c","xhigh"),
          {...spawn("late-v1","child-v2","requested-model","low","running",null),prompt:null},
          v2("v2-complete","child-v2","completed","/root/worker"),
          v2("v2-mailbox","child-v2","interacted","/root/worker"),
          v2("v2-stop","child-stopped","interrupted","/root/halted",null,null),
          {...spawn("nested","not-our-agent","wrong","high","running","FOREIGN_ASSIGNMENT"),senderThreadId:"foreign-parent"},
          v2("self",current.id,"started","/root/self","hidden","high")
        ]
        for(const item of current.subagentItems) event("item/completed",{item})
        send({method:"item/completed",params:{threadId:"foreign-parent",turnId:"other",item:v2("foreign","foreign-id","started","/root/foreign","wrong","high")}})
      }
      if(prompt==="bounded-agents") {
        current.subagentItems=Array.from({length:70},(_,i)=>({
          id:"call-"+i,type:"collabAgentToolCall",tool:"spawnAgent",status:"completed",senderThreadId:current.id,
          receiverThreadIds:["child-bounded-"+i],model:"x".repeat(2000),reasoningEffort:"y".repeat(200),prompt:"z".repeat(2000),
          agentsStates:{["child-bounded-"+i]:{status:"running",message:"PRIVATE_CHILD_RESULT"}}
        }))
        for(const item of current.subagentItems) event("item/completed",{item})
      }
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
function draftId() {
  const draft = controller.snapshot().draft
  if (!draft) throw new Error("Expected local draft")
  return draft.id
}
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
  const originalDraft = draftId()
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().activeThreadId).toBe(originalDraft)
  const before = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(before).not.toContain("thread/start")
  try {
    await controller.selectThread("unknown")
    throw new Error("Expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteActionError)
    expect((error as RemoteActionError).code).toBe("unknown_thread")
  }
  await expect(
    controller.send(draftId(), "Hi", "other", undefined, "bad"),
  ).rejects.toThrow("Unsupported model")
  await controller.send(draftId(), "Hi", "m", "high", "first")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  expect(controller.snapshot().threads[0]?.title).toBe("Hi")
  expect(controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().materializedDraftId).toBe(originalDraft)
  await controller.send(
    originalDraft,
    "Repeated draft",
    undefined,
    undefined,
    "first",
  )
  expect(controller.snapshot().messages.map((m) => m.text)).not.toContain(
    "Repeated draft",
  )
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
  await controller.send(draftId(), "approval", undefined, undefined, "1")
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
  await controller.send(draftId(), "file", undefined, undefined, "1")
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
  await controller.send(draftId(), "hold", undefined, undefined, "1")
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
  await controller.send(draftId(), "persist", undefined, undefined, "1")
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
  await controller.send(draftId(), "hold", undefined, undefined, "1")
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
  await controller.send(draftId(), "approval", undefined, undefined, "1")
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
  await controller.send(draftId(), "persist", undefined, undefined, "1")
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

test("new local draft never appears in Recent; selecting A discards it without Codex RPC", async () => {
  await controller.createThread("p")
  const firstDraft = draftId()
  expect(controller.snapshot().threads).toEqual([])
  await controller.send(firstDraft, "First A", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.createThread("p")
  const b = draftId()
  expect(b).not.toBe(firstDraft)
  expect(controller.snapshot().threads.map((t) => t.id)).toEqual([
    "remote-thread",
  ])
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(controller.snapshot().messages[0]?.text).toBe("Saved reply")
  await expect(controller.selectThread(b)).rejects.toThrow("Unknown thread")
  await controller.createThread("p")
  expect(draftId()).not.toBe(b)
  await controller.send(draftId(), "First B", undefined, undefined, "2")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().messages.map((m) => m.text)).toContain(
    "Hello world",
  )
  expect(controller.snapshot().threads).toHaveLength(2)
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/start")).toHaveLength(2)
  expect(trace).not.toContain("thread/read")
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
  expect(controller.snapshot().draft).toBeNull()
})
test("archives completed threads using native archive, preserving Codex history", async () => {
  await controller.createThread("p")
  await controller.send(draftId(), "Persist A", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  await controller.createThread("p")
  await expect(controller.archiveThread(draftId())).rejects.toThrow(
    "Unknown thread",
  )
  await controller.send(draftId(), "Persist B", undefined, undefined, "2")
  await until(() => !controller.snapshot().busy)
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
  await controller.createThread("p")
  const stillDraft = draftId()
  await expect(controller.selectThread("stale")).rejects.toThrow(
    "Codex conversation not found",
  )
  expect(controller.snapshot().draft?.id).toBe(stillDraft)
  expect(await controller.archiveThread("stale")).toEqual({ archived: false })
  expect(controller.snapshot().draft?.id).toBe(stillDraft)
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
  await controller.send(draftId(), "archive-fail", undefined, undefined, "1")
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
    controller.send(draftId(), "Never sent", undefined, undefined, "1"),
  ).rejects.toThrow("Unknown thread")
  expect(
    JSON.parse(await readFile(join(data, "threads.json"), "utf8")),
  ).toEqual([])
  await expect(
    readFile(join(project, "fixture-history.json"), "utf8"),
  ).rejects.toThrow()
})

test("native thread/start failure retains the same local draft and creates no recent history", async () => {
  await controller.close()
  controller = new CodexController({
    codexPath: join(root, "codex"),
    dataDir: data,
    projects: [{ id: "p", name: "Project", path: project }],
    onChange: () => {},
    env: { ...process.env, FIXTURE_PROJECT: project, FIXTURE_FAIL_START: "1" },
  })
  await controller.start()
  await controller.createThread("p")
  const id = draftId()
  await expect(
    controller.send(id, "Failed first send", undefined, undefined, "1"),
  ).rejects.toThrow("Codex rejected")
  expect(controller.snapshot().draft?.id).toBe(id)
  expect(controller.snapshot().activeThreadId).toBe(id)
  expect(controller.snapshot().threads).toEqual([])
  await expect(readFile(join(data, "threads.json"), "utf8")).rejects.toThrow()
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace).not.toContain("turn/start")
})
test("uncertain dispatch retains materialized native index and deduplicates draft/native retries", async () => {
  await controller.createThread("p")
  const id = draftId()
  await expect(
    controller.send(id, "turn-uncertain", undefined, undefined, "1"),
  ).rejects.toThrow("Codex rejected")
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().materializedDraftId).toBe(id)
  expect(controller.snapshot().activeThreadId).toBe("remote-thread")
  expect(controller.snapshot().threads[0]?.id).toBe("remote-thread")
  await controller.send(id, "turn-uncertain", undefined, undefined, "1")
  await controller.send(
    "remote-thread",
    "turn-uncertain",
    undefined,
    undefined,
    "1",
  )
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "turn/start")).toHaveLength(1)
  const stored = JSON.parse(
    await readFile(join(data, "threads.json"), "utf8"),
  ) as { id: string }[]
  expect(stored[0].id).toBe("remote-thread")
})

test("definite missing native handle rolls back pre-dispatch history and preserves the local draft for retry", async () => {
  await controller.createThread("p")
  const id = draftId()
  await expect(
    controller.send(id, "missing-turn", undefined, undefined, "1"),
  ).rejects.toThrow("Codex dropped the new conversation")
  expect(controller.snapshot().threads).toEqual([])
  expect(controller.snapshot().draft?.id).toBe(id)
  expect(controller.snapshot().activeThreadId).toBe(id)
  expect(
    JSON.parse(await readFile(join(data, "threads.json"), "utf8")),
  ).toEqual([])
  await controller.send(id, "actual send", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().draft).toBeNull()
  expect(controller.snapshot().threads).toHaveLength(1)
  expect(controller.snapshot().threads[0].title).toBe("actual send")
})
test("invalid first input and index persistence failure keep only a local draft", async () => {
  await controller.createThread("p")
  const id = draftId()
  await expect(
    controller.send(id, "   ", undefined, undefined, "1"),
  ).rejects.toThrow("Invalid message")
  const before = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(before).not.toContain("thread/start")
  // Force the atomic index rename to fail without touching any real files.
  await mkdir(join(data, "threads.json"))
  await expect(
    controller.send(id, "Hello", undefined, undefined, "2"),
  ).rejects.toThrow("Cannot save")
  expect(controller.snapshot().draft?.id).toBe(id)
  expect(controller.snapshot().threads).toEqual([])
  const after = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(after).not.toContain("turn/start")
})

test("shows last observed parent-thread V1 and V2 subagent metadata without child results", async () => {
  await controller.createThread("p")
  expect(controller.snapshot().subagents).toEqual([])
  await controller.send(draftId(), "subagents", undefined, undefined, "agents")
  await until(() => !controller.snapshot().busy)
  const agents = controller.snapshot().subagents
  expect(agents.map((agent) => agent.id)).toEqual([
    "child-v1",
    "child-unknown",
    "child-running",
    "child-v2",
    "child-stopped",
  ])
  expect(agents.find((agent) => agent.id === "child-v1")).toEqual({
    id: "child-v1",
    name: "child-v1",
    status: "completed",
    model: "model-a",
    effort: "high",
    prompt: "Check code",
  })
  expect(agents.find((agent) => agent.id === "child-unknown")?.status).toBe(
    "unknown",
  )
  expect(agents.find((agent) => agent.id === "child-running")?.status).toBe(
    "running",
  )
  expect(agents.find((agent) => agent.id === "child-v2")).toEqual({
    id: "child-v2",
    name: "worker",
    status: "completed",
    model: "model-c",
    effort: "xhigh",
    prompt: null,
  })
  expect(agents.find((agent) => agent.id === "child-stopped")).toEqual({
    id: "child-stopped",
    name: "halted",
    status: "interrupted",
    model: null,
    effort: null,
    prompt: null,
  })
  const snapshot = JSON.stringify(controller.snapshot())
  expect(snapshot).not.toContain("PRIVATE_CHILD_RESULT")
  expect(snapshot).not.toContain("FOREIGN_ASSIGNMENT")
  expect(snapshot).not.toContain("/root/worker")
  // A new draft clears the parent state. Native parent history replay rebuilds it.
  await controller.createThread("p")
  expect(controller.snapshot().subagents).toEqual([])
  await controller.selectThread("remote-thread")
  expect(controller.snapshot().subagents).toEqual(agents)
  const trace = await readFile(join(project, "fixture-rpc.log"), "utf8")
  expect(trace.split("\n").filter((m) => m === "thread/start")).toHaveLength(1)
  expect(trace.split("\n").filter((m) => m === "thread/resume")).toHaveLength(1)
  expect(trace).not.toContain("thread/read")
  await controller.archiveThread("remote-thread")
  expect(controller.snapshot().subagents).toEqual([])
})

test("bounds last-observed agents and parent-issued metadata sizes", async () => {
  await controller.createThread("p")
  await controller.send(
    draftId(),
    "bounded-agents",
    undefined,
    undefined,
    "agents",
  )
  await until(() => !controller.snapshot().busy)
  const agents = controller.snapshot().subagents
  expect(agents).toHaveLength(50)
  expect(agents.some((a) => a.id === "child-bounded-0")).toBe(false)
  expect(agents.some((a) => a.id === "child-bounded-69")).toBe(true)
  for (const agent of agents) {
    expect(agent.model?.length).toBeLessThanOrEqual(128)
    expect(agent.effort?.length).toBeLessThanOrEqual(32)
    expect(agent.prompt?.length).toBeLessThanOrEqual(256)
  }
  expect(JSON.stringify(agents)).not.toContain("PRIVATE_CHILD_RESULT")
})

test("revoking a trusted project hides its subagent metadata", async () => {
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
  await controller.send(draftId(), "subagents", undefined, undefined, "1")
  await until(() => !controller.snapshot().busy)
  expect(controller.snapshot().subagents).toHaveLength(5)
  allow = false
  await expect(
    controller.send("remote-thread", "revoked", undefined, undefined, "2"),
  ).rejects.toThrow("Unknown thread")
  expect(controller.snapshot().subagents).toEqual([])
})

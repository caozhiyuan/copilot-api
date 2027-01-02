import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncReturns,
} from "node:child_process"
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { once } from "node:events"
import assert from "node:assert/strict"
import { applySnapshotPatch, type SnapshotPatch } from "../src/snapshot-patch"
import type {
  HistoryPage,
  HistoryView,
  Snapshot,
  SubagentDetail,
  SubagentLiveUpdate,
} from "../src/server/codex"

// Uses the installed npm artifact with a synthetic local stdio child.
// It deliberately sets an isolated HOME/CODEX_HOME and never calls an upstream model.
const root = await realpath(await mkdtemp(join(tmpdir(), "remote-pack-smoke-")))
let processHandle: ChildProcess | undefined
const abort = new AbortController()
const password = "local-fixture-password"

async function stopRemote() {
  if (processHandle && processHandle.exitCode === null) {
    const exit = once(processHandle, "exit")
    processHandle.kill("SIGTERM")
    const timer = setTimeout(() => processHandle?.kill("SIGKILL"), 5000)
    try {
      await exit
    } finally {
      clearTimeout(timer)
    }
  }
  processHandle = undefined
}
try {
  const project = join(root, "project")
  const data = join(root, "remote")
  await mkdir(project)
  const mock = join(root, "codex")
  await writeFile(
    mock,
    `#!/usr/bin/env bun
const { createInterface } = require("node:readline")
const fs = require("node:fs")
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
const threads = new Map()
const fixtureProject = process.env.HOME + "/project"
const fixtureHistory = (id, source, extra = {}) => ({
  id, cwd: fixtureProject, source, parentThreadId: null, ephemeral: false,
  name: id === "history-cli" ? "Saved CLI task" : "Saved desktop task",
  updatedAt: 1798336800, status: { type: "notLoaded" },
  turns: [{ id: id + "-turn", status: "completed", items: [{ type: "agentMessage", id: id + "-reply", text: "Previously saved history " + id }] }],
  ...extra,
})
for (const thread of [fixtureHistory("history-cli", "cli"), fixtureHistory("history-desktop", "vscode"), fixtureHistory("history-app-server", "appServer"),
  fixtureHistory("history-exec", "exec", { name: "Saved exec task" }), fixtureHistory("history-unknown", "unknown", { name: "Saved unknown-source task" }),
  fixtureHistory("history-foreign-exec", "exec", { cwd: process.env.HOME + "/not-explicitly-registered", name: "Private exec history" }),
  fixtureHistory("history-child-unknown", "unknown", { parentThreadId: "history-cli" }),
  fixtureHistory("history-active-unknown", "unknown", { status: { type: "active" } }),
  fixtureHistory("history-archived-exec", "exec", { archived: true }),
  fixtureHistory("history-foreign", "cli", { cwd: process.env.HOME + "/not-explicitly-registered", name: "Private other history" }),
  fixtureHistory("history-child", "cli", { parentThreadId: "history-cli" }),
  fixtureHistory("history-active", "cli", { status: { type: "active" }, historyMode: "paginated", turns: [{ id: "history-active-turn", status: "completed", items: [{type:"agentMessage",id:"history-active-reply",text:"Previously saved history history-active"},{type:"commandExecution",id:"history-active-command",command:'rg -n "saved phrase" "src/path with spaces" --glob "*.ts"',status:"completed",exitCode:0,durationMs:40,aggregatedOutput:"PRIVATE_EXTERNAL_INITIAL_OUTPUT"},{type:"webSearch",id:"history-active-search",query:"saved web query",action:{type:"search",query:"saved web query",queries:null},completedAtMs:1798336800000,results:[{text:"PRIVATE_EXTERNAL_WEB_RESULT"}]}] }] }),
  fixtureHistory("history-archived", "cli", { archived: true })]) threads.set(thread.id, thread)
let sequence = 0
let rejectedBeforeDispatch = false
const activeTurns = new Map()
const childMetadataReads = new Map()
createInterface({ input: process.stdin }).on("line", (line) => {
  // This separate process rereads the external fixture's durable progress for
  // every RPC, just as native read-only history looks up persisted state.
  try { Object.assign(threads.get("history-active"),JSON.parse(fs.readFileSync(fixtureProject + "/external-progress.json","utf8"))) } catch {}
  const { id, method, params } = JSON.parse(line)
  const respond = (result) => out({ id, result })
  const reject = (message) => out({ id, error: { code: -32602, message } })
  const event = (method, threadId, values) => out({ method, params: { threadId, ...values } })
  const thread = threads.get(params?.threadId)
  if (method === "initialize") respond({})
  if (method === "model/list") respond({ data: [{ id: "fixture-model", model: "fixture-model", inputModalities: ["text","image"], serviceTiers: [{id:"priority"}] }] })
  if (method === "config/read") respond({config:{model:"fixture-model"}})
  if (method === "thread/start") {
    const fresh = {
      id: "fixture-thread-" + (++sequence), cwd: params.cwd, source: "vscode",
      parentThreadId: null, ephemeral: false, updatedAt: 1798336800 + sequence,
      status: { type: "idle" }, turns: [],
    }
    threads.set(fresh.id, fresh)
    respond({ thread: fresh })
  }
  if (method === "thread/list") {
    if (params.cwd !== fixtureProject || params.modelProviders !== undefined || typeof params.archived !== "boolean" || params.useStateDbOnly !== true || params.sortKey !== "updated_at" || params.sortDirection !== "desc" || JSON.stringify(params.sourceKinds) !== JSON.stringify(["cli", "appServer", "vscode", "exec", "unknown"])) return reject("Unsafe history filter")
    const metadata = (id) => ({ ...threads.get(id), turns: [] })
    if (params.includedThreadIds) {
      const exact = threads.get(params.includedThreadIds[0])
      return respond({ data: exact && !!exact.archived === params.archived ? [metadata(exact.id)] : [], nextCursor: null })
    }
    if (params.archived) return reject("Expected exact archived query")
    if (params.cursor === undefined) {
      // Native Codex lists materialized Remote-created threads with the vscode
      // source too, but never an unsaved draft, archived thread or child.
      const remote = [...threads.values()].filter((candidate) =>
        candidate.source === "vscode" &&
        candidate.id.startsWith("fixture-thread-") &&
        candidate.cwd === fixtureProject &&
        candidate.parentThreadId === null &&
        !candidate.archived &&
        candidate.turns.length > 0
      ).sort((a, b) => b.updatedAt - a.updatedAt).map((candidate) => candidate.id)
      return respond({ data: [...remote, "history-cli", "history-exec", "history-foreign", "history-foreign-exec", "history-child", "history-active"].map(metadata), nextCursor: "fixture-native-cursor" })
    }
    if (params.cursor === "fixture-native-cursor") return respond({ data: ["history-desktop", "history-app-server", "history-unknown", "history-child-unknown", "history-active-unknown", "history-archived", "history-archived-exec"].map(metadata), nextCursor: null })
    return reject("Unexpected native cursor")
  }
  if (method === "thread/read") {
    if (!thread || thread.archived) return reject("Unknown thread")
    if (!thread.turns.length) return reject("Empty thread history is not materialized")
    respond({ thread: { ...thread, turns: params.includeTurns ? thread.turns : [] } })
    if (thread.id.endsWith("-v2-agent") && params.includeTurns === false) {
      const reads = (childMetadataReads.get(thread.id) || 0) + 1
      childMetadataReads.set(thread.id, reads)
      // The installed smoke opens one read-only feed after the existing detail
      // read. Native notifications, not persisted history, deliver these deltas.
      if (reads === 4) setTimeout(() => {
        const childTurn = { id: thread.id + "-live-turn", status: "completed", items: [] }
        const childItem = { type: "agentMessage", id: thread.id + "-live-item", text: "" }
        const commandItem = { type: "commandExecution", id: thread.id + "-live-command", command: 'git log --oneline -- "src/sample file.ts"', status: "inProgress", aggregatedOutput: "PRIVATE_COMMAND_OUTPUT" }
        const childSearch = {type:"webSearch",id:thread.id+"-live-search",query:"child web query",action:{type:"search",query:"child web query",queries:null},results:null}
        event("turn/started", thread.id, { turn: { id: childTurn.id } })
        const childReasoning = {type:"reasoning",id:"PRIVATE_CHILD_REASONING_ID",summary:["PRIVATE_CHILD_REASONING_SUMMARY"],content:["PRIVATE_CHILD_REASONING_BODY"]}
        setTimeout(() => {
          event("item/started",thread.id,{turnId:childTurn.id,item:{...childReasoning,summary:[],content:[]}})
          event("item/reasoning/textDelta",thread.id,{turnId:childTurn.id,itemId:childReasoning.id,contentIndex:0,delta:"PRIVATE_CHILD_REASONING_DELTA"})
        }, 250)
        setTimeout(() => {
          event("item/completed",thread.id,{turnId:childTurn.id,item:childReasoning})
          event("item/completed",thread.id,{turnId:childTurn.id,item:childReasoning})
          event("item/started", thread.id, { turnId: childTurn.id, item: commandItem })
          event("item/started", thread.id, { turnId: childTurn.id, item: childSearch })
        }, 550)
        setTimeout(() => {
        event("item/started", thread.id, { turnId: childTurn.id, item: childItem })
        event("item/agentMessage/delta", thread.id, { turnId: childTurn.id, itemId: childItem.id, delta: "Streaming child" })
        event("item/agentMessage/delta", "unrelated-child", { turnId: "unrelated-turn", itemId: "unrelated-item", delta: "PRIVATE_UNRELATED_STREAM" })
        event("item/commandExecution/outputDelta", thread.id, { turnId: childTurn.id, itemId: "private-tool", delta: "PRIVATE_TOOL_STREAM" })
        setTimeout(() => {
          const complete = { ...childItem, text: "Streaming child reply" }
          const completedCommand = { ...commandItem, status: "completed", exitCode: 0, durationMs: 275 }
          const completedSearch = {...childSearch,completedAtMs:1798336800000,results:[{text:"PRIVATE_CHILD_SEARCH_RESULT"}]}
          childTurn.items.push(completedCommand, completedSearch, complete)
          thread.turns.push(childTurn)
          event("item/agentMessage/delta", thread.id, { turnId: childTurn.id, itemId: childItem.id, delta: " reply" })
          event("item/completed", thread.id, { turnId: childTurn.id, item: completedCommand })
          event("item/completed", thread.id, { turnId: childTurn.id, item: completedSearch })
          event("item/completed", thread.id, { turnId: childTurn.id, item: complete })
          event("turn/completed", thread.id, { turn: { id: childTurn.id, status: "completed" } })
        }, 350)
        }, 850)
      }, 300)
    }
  }
  if (method === "thread/resume") {
    if (!thread || thread.archived || !thread.turns.length || thread.parentThreadId) return reject("Cannot resume an empty, unknown, archived, or child thread")
    if (thread.fixtureTokenUsage) event("thread/tokenUsage/updated", thread.id, { turnId: thread.turns.at(-1).id, tokenUsage: thread.fixtureTokenUsage })
    if (!params.excludeTurns) return reject("Expected metadata only")
    respond({ thread: { ...thread, turns: [] } })
  }
  if (method === "thread/items/list") {
    if (!thread || thread.historyMode !== "paginated" || !params.limit || params.limit > 50 || params.sortDirection !== "desc") return reject("Unsupported item page")
    if (thread.id === "history-active" && params.deferImages !== true) return reject("Expected deferred history images")
    const data = thread.turns.flatMap((turn) => turn.items.map((item) => ({ turnId: turn.id, item }))).reverse().slice(0, params.limit)
    if (thread.fixtureDeferImages && params.deferImages) for (const entry of data) {
      if (entry.item.type === "userMessage") entry.item = { ...entry.item, content: entry.item.content.map((part) => part.type === "image" ? { type: "image", imageRef: { id: "PRIVATE_DEFERRED_REF", byteSize: part.url.length } } : part) }
    }
    respond({ data, nextCursor: null, backwardsCursor: null })
  }
  if (method === "thread/turns/list") {
    if (!thread || (thread.parentThreadId && thread.historyMode !== "legacy") || params.itemsView !== "full" || !params.limit || params.limit > (thread.parentThreadId ? 3 : 20) || params.sortDirection !== "desc") return reject("Unsupported turn page")
    respond({ data: thread.turns.slice().reverse().slice(0, params.limit), nextCursor: null, backwardsCursor: null })
  }
  if (method === "thread/archive") {
    if (!thread || thread.archived) return reject("Unknown thread")
    thread.archived = true
    respond({})
  }
  if (method === "thread/unsubscribe") respond({})
  if (method === "thread/goal/get") respond({goal:null})
  if (method === "thread/compact/start") {
    if (!thread || thread.archived) return reject("Unknown thread")
    const turn = {id:"manual",status:"completed"}
    const item = {id:"manual-item",type:"contextCompaction"}
    event("turn/started", thread.id, {turn:{id:turn.id}})
    event("item/started", thread.id, {turnId:turn.id,item})
    event("item/completed", thread.id, {turnId:turn.id,item})
    event("turn/completed", thread.id, {turn})
    return respond({})
  }
  if (method === "turn/steer") {
    const turn = activeTurns.get(params.threadId)
    if (!turn || !thread || params.expectedTurnId !== turn.id)
      return out({ id, error: { code: -32600, message: "no active turn to steer" } })
    if (params.clientUserMessageId !== "fixture-steer-request" ||
        JSON.stringify(params.input) !== JSON.stringify([{type:"text",text:"steer in the same turn",text_elements:[]}]))
      return reject("Invalid steer input")
    if (turn.steered) return reject("Duplicate native steer")
    turn.steered = true
    const user = { type: "userMessage", id: params.clientUserMessageId, content: params.input }
    turn.items.push(user)
    event("item/started", thread.id, {turnId:turn.id,item:user})
    event("item/completed", thread.id, {turnId:turn.id,item:user})
    respond({turnId:turn.id})
    setTimeout(() => {
      for (const item of turn.items) {
        if (item.type === "webSearch") {
          item.completedAtMs = 1798336800000
          item.results = [{text:"PRIVATE_PARENT_SEARCH_RESULT"}]
          event("item/completed", thread.id, { turnId: turn.id, item })
          continue
        }
        if (item.type !== "mcpToolCall" && item.type !== "dynamicToolCall" && item.type !== "commandExecution") continue
        item.status = item.type === "dynamicToolCall" ? "failed" : "completed"
        if (item.type === "commandExecution") { item.exitCode = 0; item.aggregatedOutput = "PRIVATE_PARENT_COMMAND_OUTPUT" }
        item.durationMs = 250
        item.result = { content: [{ type: "text", text: "PRIVATE_PARENT_TOOL_RESULT" }] }
        event("item/completed", thread.id, { turnId: turn.id, item })
      }
      const reply = {type:"agentMessage",id:turn.id + "-steered-reply",text:"fixture finished after steer"}
      turn.items.push(reply)
      event("item/completed", thread.id, {turnId:turn.id,item:reply})
      activeTurns.delete(thread.id)
      thread.status = {type:"idle"}
      turn.status = "completed"
      thread.turns.push(turn)
      event("turn/completed", thread.id, {turn:{id:turn.id,status:"completed"}})
    }, 700)
    return
  }
  if (method === "turn/interrupt") {
    const turn=activeTurns.get(params.threadId)
    if(!turn || params.turnId!==turn.id) return reject("Wrong active turn")
    activeTurns.delete(params.threadId)
    thread.status={type:"idle"}
    turn.status="interrupted"
    thread.turns.push(turn)
    respond({})
    event("turn/completed",thread.id,{turn:{id:turn.id,status:turn.status}})
    return
  }
  if (method === "turn/start") {
    if (activeTurns.has(params.threadId)) return reject("Turn already running")
    if (params.input[0].text === "inspect" &&
      (params.serviceTier !== "priority" || params.collaborationMode?.mode !== "plan" ||
       params.input[1]?.type !== "image" || !params.input[1].url.startsWith("data:image/png;base64,") ||
       params.input[1].url.length <= 131072)) return reject("Invalid turn options")
    if (!thread || thread.archived) return reject("Unknown thread")
    if (params.input[0].text === "hello" && !rejectedBeforeDispatch) {
      rejectedBeforeDispatch = true
      return out({ id, error: { code: -32600, message: "thread not found: " + thread.id } })
    }
    const turnId = thread.id + "-turn-" + (thread.turns.length + 1)
    const message = { type: "agentMessage", id: turnId + "-message", text: "fixture reply: " + params.input[0].text }
    const turn = {
      id: turnId, status: "completed",
      items: [{ type: "userMessage", id: turnId + "-user", content: params.input }, message],
    }
    event("turn/started", thread.id, { turn: { id: turnId } })
    respond({ turn: { id: turnId } })
    if (params.input[0].text === "hello") {
      thread.status = {type:"active"}
      event("item/completed", thread.id, {turnId,item:turn.items[0]})
      const reasoning = {type:"reasoning",id:"PRIVATE_PARENT_REASONING_ID",summary:["PRIVATE_PARENT_REASONING_SUMMARY"],content:["PRIVATE_PARENT_REASONING_BODY"]}
      const command = {type:"commandExecution",id:turnId+"-stream-command",command:"echo fixture",status:"inProgress"}
      setTimeout(() => {
        event("item/started", thread.id, {turnId,item:{...reasoning,summary:[],content:[]}})
        event("item/reasoning/summaryTextDelta", thread.id, {turnId,itemId:reasoning.id,summaryIndex:0,delta:"PRIVATE_PARENT_REASONING_DELTA"})
        event("item/reasoning/textDelta", thread.id, {turnId,itemId:reasoning.id,contentIndex:0,delta:"PRIVATE_PARENT_REASONING_TEXT_DELTA"})
      }, 500)
      setTimeout(() => {
        event("item/completed", thread.id, {turnId,item:reasoning})
        event("item/completed", thread.id, {turnId,item:reasoning})
        event("item/started", thread.id, {turnId,item:command})
      }, 850)
      setTimeout(() => {
        event("item/completed", thread.id, {turnId,item:{...command,status:"completed",exitCode:0}})
        event("item/started", thread.id, {turnId,item:{...message,text:""}})
        event("item/agentMessage/delta", thread.id, {turnId,itemId:message.id,delta:"fixture"})
        event("item/agentMessage/delta", "unrelated-parent", {turnId,itemId:"PRIVATE_FOREIGN_PARENT_ID",delta:"PRIVATE_FOREIGN_PARENT_DELTA"})
      }, 1200)
      setTimeout(() => {
        event("item/agentMessage/delta", thread.id, {turnId,itemId:message.id,delta:" reply"})
      }, 2400)
      setTimeout(() => {
        event("item/agentMessage/delta", thread.id, {turnId,itemId:message.id,delta:": hello"})
        event("item/completed", thread.id, {turnId,item:message})
        thread.name = params.input[0].text
        thread.turns.push(turn)
        thread.status = {type:"idle"}
        event("turn/completed", thread.id, {turn:{id:turnId,status:"completed"}})
      }, 3600)
      return
    }
    if (params.input[0].text === "steer-base" || params.input[0].text === "parallel-hold") {
      thread.status = {type:"active"}
      turn.status = "inProgress"
      turn.items.pop() // The turn is running, not yet persisted as completed.
      activeTurns.set(thread.id, turn)
      event("item/completed", thread.id, {turnId,item:turn.items[0]})
      if (params.input[0].text === "steer-base") {
        for (const item of [
          {type:"commandExecution",id:turnId+"-command",command:'rg -n "example phrase" src --glob "*.ts"',status:"inProgress",aggregatedOutput:"PRIVATE_PARENT_COMMAND_OUTPUT"},
          {type:"mcpToolCall",id:turnId+"-mcp",server:"fixture",tool:"search_files",status:"inProgress",arguments:{secret:"PRIVATE_PARENT_TOOL_ARGUMENT"}},
          {type:"dynamicToolCall",id:turnId+"-dynamic",tool:"run_check",status:"inProgress",arguments:{secret:"PRIVATE_PARENT_DYNAMIC_ARGUMENT"}},
          {type:"webSearch",id:turnId+"-search",query:"fixture web query",action:{type:"search",query:null,queries:["fixture web query","fixture web query two"]},results:null}
        ]) {
          turn.items.push(item)
          event("item/started",thread.id,{turnId,item})
        }
      }
      return
    }
    if (params.input[0].text === "second") {
      const v1 = thread.id + "-v1-agent"
      const v2 = thread.id + "-v2-agent"
      const compact = { type: "contextCompaction", id: turnId + "-compact" }
      event("item/started", thread.id, { turnId, item: compact })
      event("thread/tokenUsage/updated", thread.id, { turnId, tokenUsage: { total: { totalTokens: 900000 }, last: { totalTokens: 380000 }, modelContextWindow: 400000 } })
      turn.items.push(compact)
      event("item/completed", thread.id, { turnId, item: compact })
      thread.fixtureTokenUsage = { total: { totalTokens: 1200000 }, last: { totalTokens: 120000 }, modelContextWindow: 400000 }
      event("thread/tokenUsage/updated", thread.id, { turnId, tokenUsage: thread.fixtureTokenUsage })
      event("thread/tokenUsage/updated", v1, { turnId, tokenUsage: { last: { totalTokens: 1 }, modelContextWindow: 400000 } })
      const spawn = { type: "collabAgentToolCall", id: turnId + "-spawn", tool: "spawnAgent", status: "completed", senderThreadId: thread.id, receiverThreadIds: [v1], prompt: "Review the fixture", model: "fixture-model", reasoningEffort: "high", agentsStates: { [v1]: { status: "running", message: null } } }
      const wait = { ...spawn, id: turnId + "-wait", tool: "wait", prompt: null, model: null, reasoningEffort: null, agentsStates: { [v1]: { status: "completed", message: "private child output fixture" } } }
      const activity = { type: "subAgentActivity", id: turnId + "-activity", kind: "started", agentThreadId: v2, agentPath: "/root/fixture-review", model: "fixture-model", reasoningEffort: "medium" }
      const complete = { ...activity, id: turnId + "-complete", kind: "completed", model: null, reasoningEffort: null }
      for (const [id, historyMode] of [[v1, "legacy"], [v2, "paginated"]]) {
        const childTurn = { id: id + "-turn", status: "completed", items: [
          { type: "userMessage", id: id + "-input", content: [{ type: "text", text: "Inspect the fixture" }] },
          { type: "plan", id: id + "-plan", text: "Review fixture tests" },
          { type: "commandExecution", id: id + "-command", command: 'bun test --isolate --coverage "tests/sample suite.test.ts"', aggregatedOutput: "private result fixture", status: "completed", exitCode: 0, durationMs: 1800 },
          { type: "fileChange", id: id + "-files", changes: [{ path: process.env.HOME + "/private-directory/config.ts", kind: {type:"update"}, diff: "PRIVATE_FILE_DIFF" }], status: "completed" },
          { type: "mcpToolCall", id: id + "-mcp", server: "fixture", tool: "search_files", arguments: { value: "PRIVATE_TOOL_ARG" }, result: "PRIVATE_TOOL_RESULT", status: "completed" },
          { type: "agentMessage", id: id + "-reply", text: "Fixture child reply" },
        ] }
        threads.set(id, { id, cwd: thread.cwd, parentThreadId: thread.id, historyMode, ephemeral: false, status: { type: "idle" }, turns: [childTurn] })
      }
      for (const item of [spawn, activity, wait, complete]) {
        turn.items.push(item)
        event("item/completed", thread.id, { item })
      }
      event("item/completed", "unrelated-parent", { item: { ...complete, agentThreadId: "unrelated-child", agentPath: "/root/private-other" } })
    }
    event("item/agentMessage/delta", thread.id, { itemId: message.id, delta: message.text })
    event("item/completed", thread.id, { item: message })
    if (!thread.turns.length) thread.name = params.input[0].text
    thread.turns.push(turn)
    event("turn/completed", thread.id, { turn: { id: turnId, status: "completed" } })
  }
})`,
    { mode: 0o700 },
  )
  const verifyKeepAwake = process.argv.includes("--keep-awake")
  assert.ok(
    !verifyKeepAwake || process.platform === "linux",
    "The keep-awake CLI smoke fixture requires Linux.",
  )
  const helperDir = join(root, "fixture-bin")
  const helperLog = join(root, "helper-log.jsonl")
  await mkdir(helperDir)
  await writeFile(helperLog, "", { mode: 0o600 })
  // Only a synthetic binary on the isolated PATH is ever used by this test.
  // It records the idle inhibitor arguments and releases on stdin EOF.
  await writeFile(
    join(helperDir, "systemd-inhibit"),
    `#!/usr/bin/env bun
const { appendFileSync } = require("node:fs")
const record = (event, args) => appendFileSync(process.env.REMOTE_SMOKE_HELPER_LOG, JSON.stringify({ event, args }) + "\\n")
record("start", process.argv.slice(2))
if (process.env.REMOTE_SMOKE_HELPER_MODE === "fail") {
  record("failed")
  process.exit(1)
}
process.on("exit", () => record("exit"))
process.stdout.write("COPILOT_REMOTE_AWAKE\\n")
process.stdin.on("end", () => {
  record("release")
  process.exit(0)
})
process.stdin.resume()
`,
    { mode: 0o700 },
  )
  const expectedHelperArgs = [
    "--what=idle",
    "--mode=block",
    "--who=Copilot Remote",
    "--why=Remote coding session",
    "/bin/sh",
    "-c",
    "printf 'COPILOT_REMOTE_AWAKE\\n'; exec cat >/dev/null",
  ]
  async function helperRecords(): Promise<
    Array<{ event: string; args?: string[] }>
  > {
    return (await readFile(helperLog, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; args?: string[] })
  }
  const env = {
    PATH: helperDir + delimiter + (process.env.PATH ?? ""),
    REMOTE_SMOKE_HELPER_LOG: helperLog,
    REMOTE_SMOKE_HELPER_MODE: "ok",
    HOME: root,
    CODEX_HOME: join(root, "codex-home"),
    COPILOT_REMOTE_HOME: data,
  }
  const importProjects = process.argv.includes("--import-codex-projects")
  const otherProject = join(root, "not-explicitly-registered")
  await mkdir(otherProject)
  await mkdir(env.CODEX_HOME)
  const codexConfig = join(env.CODEX_HOME, "config.toml")
  const trustedPath = importProjects ? project : otherProject
  const trustedConfig = `model = "fixture-model"\nsecret_fixture = "never-expose-test"\n[projects.${JSON.stringify(trustedPath)}]\ntrust_level = "trusted"\n`
  await writeFile(codexConfig, trustedConfig)
  const projectArgs =
    importProjects ? ["--import-codex-projects"] : ["--project", project]
  const portProbe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  })
  const port = portProbe.port!
  await portProbe.stop(true)
  const origin = `https://127.0.0.1:${port}`
  const cli = resolve(process.argv[2] || "./dist/cli.js")
  const missingHost = spawnSync(
    process.execPath,
    [
      cli,
      "init",
      "--project",
      project,
      "--port",
      String(port),
      "--password-stdin",
    ],
    { env, input: password + "\n", encoding: "utf8", timeout: 15_000 },
  )
  assert.notEqual(missingHost.status, 0)
  assert.match(missingHost.stderr, /host/i)
  const init = spawnSync(
    process.execPath,
    [
      cli,
      "init",
      ...projectArgs,
      "--codex",
      mock,
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--password-stdin",
    ],
    {
      env,
      input: password + "\n",
      encoding: "utf8",
      timeout: 15_000,
    },
  )
  assert.equal(init.status, 0, init.stderr)
  const config = JSON.parse(
    await readFile(join(data, "config.json"), "utf8"),
  ) as {
    host: string
    port: number
    origin: string
    tls: { cert: string; key: string }
    importCodexProjects: boolean
  }
  assert.equal(config.host, "127.0.0.1")
  assert.equal(config.port, port)
  assert.equal(config.origin, origin)
  assert.equal(config.importCodexProjects, importProjects)
  assert.ok(config.tls.cert)
  assert.ok(config.tls.key)
  const ca = await readFile(join(dirname(config.tls.cert), "ca.crt"), "utf8")
  const request = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (!headers.has("Host")) headers.set("Host", new URL(origin).host)
    return fetch(origin + path, { ...init, headers, tls: { ca } })
  }
  // Exercise generated mTLS using the independently installed artifact. The
  // OpenSSL test tool parses PKCS#12; it is not used by the production CLI.
  if (!importProjects && !process.argv.includes("--provided-cert")) {
    const mtlsHome = join(root, "mtls")
    const importPassword = "phone-import-fixture-secret"
    const mtlsEnv = { ...env, COPILOT_REMOTE_HOME: mtlsHome }
    const generated = spawnSync(
      process.execPath,
      [
        cli,
        "init",
        ...projectArgs,
        "--codex",
        mock,
        "--port",
        String(port),
        "--host",
        "127.0.0.1",
        "--mtls",
        "--password-stdin",
      ],
      {
        // Deliberately exclude openssl from the CLI's PATH during generation.
        env: { ...mtlsEnv, PATH: helperDir },
        input: password + "\n" + importPassword + "\n",
        encoding: "utf8",
        timeout: 30_000,
      },
    )
    assert.equal(generated.status, 0, generated.stderr)
    assert.match(generated.stdout, /phone\.p12/)
    assert.ok(!generated.stdout.includes(importPassword))
    assert.ok(!generated.stderr.includes(importPassword))
    assert.ok(!generated.stdout.includes(password))
    const mtlsConfig = JSON.parse(
      await readFile(join(mtlsHome, "config.json"), "utf8"),
    ) as { tls: { cert: string; key: string; clientCa: string } }
    const credentialsDir = dirname(mtlsConfig.tls.cert)
    const mtlsCa = await readFile(join(credentialsDir, "ca.crt"), "utf8")
    const bundle = join(credentialsDir, "phone.p12")
    function extractIdentity(passphrase: string) {
      return spawnSync(
        "openssl",
        ["pkcs12", "-in", bundle, "-nodes", "-clcerts", "-passin", "stdin"],
        { input: passphrase + "\n", encoding: "utf8", timeout: 15_000 },
      )
    }
    assert.notEqual(extractIdentity(password).status, 0)
    const extracted = extractIdentity(importPassword)
    assert.equal(extracted.status, 0, extracted.stderr)
    const cert = extracted.stdout.match(
      /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/,
    )?.[0]
    const key = extracted.stdout.match(
      /-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA )?PRIVATE KEY-----/,
    )?.[0]
    assert.ok(cert && key, "Generated PKCS#12 must contain a client identity")
    for (const purpose of ["sslclient", "sslserver"]) {
      const verified: SpawnSyncReturns<string> = spawnSync(
        "openssl",
        ["verify", "-CAfile", mtlsConfig.tls.clientCa, "-purpose", purpose],
        { input: cert, encoding: "utf8", timeout: 10_000 },
      )
      if (purpose === "sslclient") assert.equal(verified.status, 0)
      else assert.notEqual(verified.status, 0)
    }
    const child = spawn(process.execPath, [cli, "start"], {
      env: mtlsEnv,
      stdio: ["ignore", "pipe", "pipe"],
    })
    processHandle = child
    let ready = false
    try {
      const authenticatedClient = (path: string, init?: RequestInit) =>
        fetch(origin + path, {
          ...init,
          keepalive: false,
          tls: { ca: mtlsCa, cert, key },
        })
      for (let i = 0; i < 160; i++) {
        if (child.exitCode !== null)
          throw new Error("mTLS CLI exited before listening")
        try {
          ready = (await authenticatedClient("/")).status === 200
          if (ready) break
        } catch {
          await Bun.sleep(50)
        }
      }
      assert.ok(ready, "Generated mTLS identity must authenticate")
      // Neither the absence of a client certificate nor a server identity
      // from the separate server CA can satisfy client authentication.
      await assert.rejects(
        fetch(origin + "/", {
          keepalive: false,
          tls: { ca: mtlsCa },
          signal: AbortSignal.timeout(3000),
        }),
      )
      await assert.rejects(
        fetch(origin + "/", {
          keepalive: false,
          tls: {
            ca: mtlsCa,
            cert: await readFile(mtlsConfig.tls.cert, "utf8"),
            key: await readFile(mtlsConfig.tls.key, "utf8"),
          },
          signal: AbortSignal.timeout(3000),
        }),
      )
      // Installing Remote does not create a way around mutual TLS.
      await assert.rejects(
        fetch(origin + "/manifest.webmanifest", {
          keepalive: false,
          tls: { ca: mtlsCa },
          signal: AbortSignal.timeout(3000),
        }),
      )
      assert.equal(
        (await authenticatedClient("/manifest.webmanifest")).status,
        200,
      )
      assert.equal((await authenticatedClient("/sw.js")).status, 200)
      assert.equal((await authenticatedClient("/api/state")).status, 401)
      const login = await authenticatedClient("/api/login", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      })
      assert.equal(login.status, 200)
      const cookie = login.headers.get("set-cookie")?.split(";")[0]
      assert.ok(cookie)
      assert.equal(
        (
          await authenticatedClient("/api/state", {
            headers: { Cookie: cookie },
          })
        ).status,
        200,
      )
      console.log(
        "Generated mTLS package, encrypted PKCS#12, TLS and password authentication: OK",
      )
    } finally {
      await stopRemote()
    }
  }
  // The second mode imports an explicit certificate and its key. The first
  // initialization above provisions temporary test fixtures; no system trust
  // store is read or modified.
  const provided = process.argv.includes("--provided-cert")
  if (provided) {
    const imported = join(root, "imported")
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "init",
        ...projectArgs,
        "--codex",
        mock,
        "--port",
        String(port),
        "--host",
        "127.0.0.1",
        "--origin",
        origin,
        "--cert",
        config.tls.cert,
        "--key",
        config.tls.key,
        "--password-stdin",
      ],
      {
        env: { ...env, COPILOT_REMOTE_HOME: imported },
        input: password + "\n",
        encoding: "utf8",
        timeout: 15_000,
      },
    )
    assert.equal(result.status, 0, result.stderr)
    env.COPILOT_REMOTE_HOME = imported
  }
  const configFile = join(env.COPILOT_REMOTE_HOME, "config.json")
  const configText = await readFile(configFile, "utf8")
  const validConfig = JSON.parse(configText) as Record<string, unknown>
  // A startup with missing TLS files, or a mismatched SAN, must fail closed
  // before spawning a Codex session or creating any listener.
  try {
    for (const invalidConfig of [
      { ...validConfig, tls: undefined },
      { ...validConfig, origin: `https://localhost:${port}` },
    ]) {
      await writeFile(configFile, JSON.stringify(invalidConfig))
      const failed = spawnSync(process.execPath, [cli, "start"], {
        env,
        encoding: "utf8",
        timeout: 10_000,
      })
      assert.notEqual(failed.status, 0)
      assert.match(failed.stderr, /TLS|Subject Alternative Name/i)
    }
  } finally {
    await writeFile(configFile, configText)
  }
  let cliOutput = ""
  function launchRemote(mode: "off" | "ok" | "fail") {
    cliOutput = ""
    const child = spawn(
      process.execPath,
      [cli, "start", ...(mode === "off" ? [] : ["--keep-awake"])],
      {
        env: { ...env, REMOTE_SMOKE_HELPER_MODE: mode },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    child.stdout.on("data", (chunk: Buffer) => {
      cliOutput += chunk.toString()
    })
    child.stderr.on("data", (chunk: Buffer) => {
      cliOutput += chunk.toString()
    })
    processHandle = child
  }
  async function waitForPage(): Promise<Response> {
    for (let i = 0; i < 160; i++) {
      if (!processHandle || processHandle.exitCode !== null)
        throw new Error("Remote exited before listening: " + cliOutput)
      try {
        return await request("/")
      } catch {
        await new Promise((done) => setTimeout(done, 50))
      }
    }
    throw new Error("Remote did not listen: " + cliOutput)
  }
  async function waitForOutput(expected: string) {
    for (let i = 0; i < 240 && !cliOutput.includes(expected); i++)
      await new Promise((done) => setTimeout(done, 25))
    assert.ok(
      cliOutput.includes(expected),
      "Expected fixed CLI status: " + expected,
    )
  }
  launchRemote(verifyKeepAwake ? "ok" : "off")
  const page = await waitForPage()
  assert.equal(page.status, 200)
  if (verifyKeepAwake) {
    await waitForOutput(
      "Keep-awake enabled while Remote runs (idle sleep only).",
    )
    assert.deepEqual(await helperRecords(), [
      { event: "start", args: expectedHelperArgs },
    ])
  } else {
    assert.deepEqual(await helperRecords(), [])
  }
  // A client without the locally generated CA must not trust the server.
  await assert.rejects(
    fetch(origin + "/", {
      keepalive: false,
      signal: AbortSignal.timeout(3000),
    }),
    /certificate|issuer|self.signed|TLS/i,
  )
  // There is no plaintext listener or HTTP login pathway, even on loopback.
  const plaintext = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${port}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ password }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => undefined)
  if (plaintext) {
    assert.ok(plaintext.status >= 400)
    assert.equal(plaintext.headers.get("set-cookie"), null)
  }
  const html = await page.text()
  assert.match(html, /Copilot Remote/)
  const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  assert.ok(asset)
  const builtAsset = await request(asset)
  assert.equal(builtAsset.status, 200)
  assert.equal(builtAsset.headers.get("x-remote-public-asset"), "1")
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/)
  const manifest = await request("/manifest.webmanifest")
  assert.equal(manifest.status, 200)
  assert.equal(manifest.headers.get("cache-control"), "no-store")
  const install = (await manifest.json()) as {
    display: string
    icons: { src: string }[]
  }
  assert.equal(install.display, "standalone")
  const worker = await request("/sw.js")
  assert.equal(worker.status, 200)
  assert.equal(worker.headers.get("cache-control"), "no-store")
  assert.ok((await worker.text()).includes(asset))
  for (const icon of new Set(install.icons.map(({ src }) => src))) {
    const image = await request(icon)
    assert.equal(image.status, 200)
    assert.equal(image.headers.get("content-type"), "image/png")
    assert.equal(image.headers.get("x-remote-public-asset"), "1")
  }
  assert.equal((await request("/api/state")).status, 401)
  assert.equal(
    (await request("/", { headers: { Host: "unexpected.example.test" } }))
      .status,
    403,
  )
  assert.equal(
    (
      await request("/api/login", {
        method: "POST",
        headers: {
          Origin: "https://unexpected.example.test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password }),
      })
    ).status,
    403,
  )
  let viewThreadId: string | null = null
  const scopedPath = (path: string, selected = viewThreadId) =>
    selected ? path + "?threadId=" + encodeURIComponent(selected) : path
  const post = async (
    endpoint: string,
    body: object,
    auth?: { cookie: string; csrf: string },
  ) => {
    const response = await request("/api/" + endpoint, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...(auth && { Cookie: auth.cookie, "X-CSRF-Token": auth.csrf }),
      },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 200, endpoint)
    if (
      ["threads", "threads/select", "history/resume", "messages"].includes(
        endpoint,
      )
    ) {
      const view = (await response.clone().json()) as Snapshot
      viewThreadId = view.activeThreadId
    }
    return response
  }
  const login = await post("login", { password })
  const setCookie = login.headers.get("set-cookie")
  assert.ok(setCookie)
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /SameSite=Strict/i)
  assert.equal(/(?:^|; )Secure(?:;|$)/i.test(setCookie), true)
  const cookie = setCookie.split(";")[0]
  const csrf = ((await login.json()) as { csrf: string }).csrf
  const auth = { cookie, csrf }
  const getState = (selected = viewThreadId, viewer = cookie) =>
    request(scopedPath("/api/state", selected), {
      headers: { Cookie: viewer ?? "" },
    }).then(async (r) => (await r.json()) as Snapshot)
  const initial = await getState()
  // A trusted Codex project is not implicitly Remote-authorized without the flag.
  assert.equal(initial.projects.length, 1)
  assert.equal(initial.projects[0].name, "project")
  assert.ok(!JSON.stringify(initial).includes("never-expose-test"))
  assert.ok(!JSON.stringify(initial).includes(project))
  assert.equal(
    (
      await request("/api/threads", {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          Cookie: cookie,
        },
        body: JSON.stringify({ projectId: initial.projects[0].id }),
      })
    ).status,
    403,
  )
  const events = await request("/api/events", {
    headers: { Cookie: cookie ?? "" },
    signal: abort.signal,
  })
  assert.equal(events.status, 200)
  assert.ok(events.body)
  assert.match(
    new TextDecoder().decode((await events.body.getReader().read()).value),
    /event: state/,
  )
  const projectId = initial.projects[0].id
  const createThread = async () => {
    const response = await post("threads", { projectId }, auth)
    const created = (await response.json()) as Snapshot
    assert.ok(created.activeThreadId)
    assert.equal(created.draft?.id, created.activeThreadId)
    assert.ok(
      !created.threads.some((thread) => thread.id === created.activeThreadId),
    )
    assert.equal(created.messages.length, 0)
    assert.deepEqual(created.subagents, [])
    assert.equal(created.contextUsage, null)
    return created.activeThreadId
  }
  const send = async (threadId: string, text: string, requestId: string) => {
    await post("messages", { threadId, text, requestId }, auth)
    let snapshot: Snapshot | undefined
    const reply = "fixture reply: " + text
    for (let i = 0; i < 50; i++) {
      snapshot = await getState()
      if (!snapshot.busy && snapshot.messages.some((m) => m.text === reply))
        break
      await new Promise((done) => setTimeout(done, 50))
    }
    assert.ok(snapshot)
    assert.ok(snapshot.activeThreadId)
    assert.equal(snapshot.draft, null)
    assert.ok(
      snapshot.threads.some((thread) => thread.id === snapshot.activeThreadId),
    )
    assert.equal(snapshot.busy, false)
    assert.ok(snapshot.messages.some((m) => m.text === reply))
    return snapshot.activeThreadId
  }
  const firstDraft = await createThread()
  assert.equal((await getState()).threads.length, 0)
  const definitiveFailure = await request("/api/messages", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({
      threadId: firstDraft,
      text: "hello",
      requestId: "fixture-request-1",
    }),
  })
  assert.equal(definitiveFailure.status, 409)
  assert.equal(
    ((await definitiveFailure.json()) as { code: string }).code,
    "draft_start_rejected",
  )
  const afterFailure = await getState()
  assert.equal(afterFailure.activeThreadId, firstDraft)
  assert.equal(afterFailure.draft?.id, firstDraft)
  assert.equal(afterFailure.threads.length, 0)
  // Keep the original draft view subscribed through native materialization.
  // Delayed stdio events prove the installed HTTPS stream actually emits
  // incremental content (not just the final snapshot or a GET-state poll).
  const parentStreamAbort = new AbortController()
  const parentStreamTimeout = setTimeout(
    () => parentStreamAbort.abort(),
    10_000,
  )
  const stream = await request(
    scopedPath("/api/events", firstDraft) + "&patch=1",
    {
      headers: { Cookie: cookie, "Accept-Encoding": "gzip, deflate, br" },
      signal: parentStreamAbort.signal,
    },
  )
  assert.equal(stream.status, 200)
  assert.equal(stream.headers.get("cache-control"), "no-store")
  assert.equal(stream.headers.get("x-accel-buffering"), "no")
  assert.equal(stream.headers.get("content-encoding"), null)
  const parentReader = stream.body!.getReader()
  const parentDecoder = new TextDecoder()
  let parentBuffer = ""
  let firstThread: string
  try {
    const dispatched = post(
      "messages",
      {
        threadId: firstDraft,
        text: "hello",
        requestId: "fixture-request-1",
      },
      auth,
    )
    let initialWait = false
    let thinking = false
    let workingAfterThinking = false
    let base: Snapshot | null = null
    let sequence = 0
    let firstPartial = false
    let secondPartial = false
    let finished = false
    while (!finished) {
      const boundary = parentBuffer.indexOf("\n\n")
      if (boundary < 0) {
        const chunk = await parentReader.read()
        assert.equal(chunk.done, false, "SSE closed before the final state")
        parentBuffer += parentDecoder.decode(chunk.value, { stream: true })
        continue
      }
      const frame = parentBuffer.slice(0, boundary)
      parentBuffer = parentBuffer.slice(boundary + 2)
      const data = /^data: (.+)$/m.exec(frame)?.[1]
      if (!data) continue
      if (frame.startsWith("event: heartbeat\n")) {
        assert.equal(data, "{}")
        continue
      }
      assert.ok(
        !data.includes("PRIVATE_"),
        "Private reasoning or foreign data leaked",
      )
      const incremental = frame.startsWith("event: patch\n")
      if (incremental) {
        assert.ok(base)
        base = applySnapshotPatch(
          base,
          JSON.parse(data) as SnapshotPatch,
          ++sequence,
        )
        assert.ok(base)
      } else {
        assert.ok(frame.startsWith("event: state\n"))
        base = JSON.parse(data) as Snapshot
        sequence = 0
      }
      const snapshot: Snapshot = base
      if (snapshot.activeThreadId === firstDraft) {
        assert.equal(snapshot.materializedDraftId, null)
        continue
      }
      assert.equal(snapshot.activeThreadId, "fixture-thread-2")
      assert.equal(snapshot.materializedDraftId, firstDraft)
      const assistant = snapshot.messages.filter(
        (message) => message.role === "assistant",
      )
      assert.ok(assistant.length <= 1, "Duplicate assistant item")
      const thoughts = snapshot.messages.filter(
        (message) => message.role === "status" && message.text === "Thought",
      )
      assert.ok(thoughts.length <= 1, "Duplicate completed reasoning status")
      if (thoughts.length) assert.ok(thoughts[0]?.id)
      if (
        snapshot.busy
        && snapshot.activity === "working"
        && !snapshot.messages.some((message) => message.role === "tool")
        && !assistant[0]?.text
        && !thinking
      )
        initialWait = true
      if (snapshot.activity === "thinking") {
        assert.equal(
          thoughts.length,
          0,
          "Thought shown before reasoning completion",
        )
        assert.ok(snapshot.busy)
        assert.ok(
          initialWait,
          "Model wait incorrectly inferred Thinking without a reasoning event",
        )
        thinking = true
      }
      if (
        thinking
        && snapshot.activity === "working"
        && snapshot.messages.some(
          (message) =>
            message.role === "tool" && message.text.includes("inProgress"),
        )
      ) {
        assert.equal(thoughts.length, 1)
        workingAfterThinking = true
      }
      if (assistant[0]?.text === "fixture" && snapshot.busy) {
        assert.equal(snapshot.activity, "responding")
        assert.ok(thinking && workingAfterThinking)
        firstPartial = true
      }
      if (assistant[0]?.text === "fixture reply" && snapshot.busy) {
        assert.equal(snapshot.activity, "responding")
        assert.ok(firstPartial)
        assert.ok(incremental)
        assert.ok(data.includes('"append":" reply"'))
        assert.ok(!data.includes("fixture reply"))
        secondPartial = true
      }
      if (!snapshot.busy && assistant[0]?.text === "fixture reply: hello") {
        assert.equal(thoughts.length, 1)
        assert.equal(snapshot.activity, undefined)
        assert.ok(secondPartial, "The stream skipped an incremental update")
        finished = true
      }
    }
    await dispatched
    const settled = await getState(firstDraft)
    assert.equal(settled.busy, false)
    assert.equal(settled.activity, undefined)
    assert.equal(
      settled.messages.filter(
        (message) => message.role === "status" && message.text === "Thought",
      ).length,
      1,
    )
    assert.ok(!JSON.stringify(settled).includes("PRIVATE_"))
    assert.equal(settled.draft, null)
    assert.ok(settled.activeThreadId)
    firstThread = settled.activeThreadId
    assert.ok(settled.threads.some((thread) => thread.id === firstThread))
  } finally {
    clearTimeout(parentStreamTimeout)
    parentStreamAbort.abort()
    await parentReader.cancel().catch(() => {})
  }
  assert.equal(firstThread, "fixture-thread-2") // Retry creates one new native thread.
  // The installed HTTPS service dispatches a steer to the exact native turn.
  // The fixture produces the correlated user item through native notifications;
  // an ordinary second turn/start cannot pass this check.
  await post(
    "messages",
    { threadId: firstThread, text: "steer-base", requestId: "fixture-base" },
    auth,
  )
  const running = await getState()
  assert.equal(running.busy, true)
  assert.equal(running.activeThreadId, firstThread)
  assert.equal(running.activeTurnId, firstThread + "-turn-2")
  // Another independently authenticated browser starts a native parent while
  // the first is running, without changing the first browser's SSE selection.
  const secondLogin = await post("login", { password })
  const secondCookie = secondLogin.headers.get("set-cookie")!.split(";")[0]
  const secondCsrf = ((await secondLogin.json()) as { csrf: string }).csrf
  const otherAuth = { cookie: secondCookie, csrf: secondCsrf }
  const aScope = firstThread
  const bDraft = (
    (await (await post("threads", { projectId }, otherAuth)).json()) as Snapshot
  ).activeThreadId!
  const bRunning = (await (
    await post(
      "messages",
      { threadId: bDraft, text: "parallel-hold", requestId: "parallel-b" },
      otherAuth,
    )
  ).json()) as Snapshot
  const bId = bRunning.activeThreadId!
  assert.notEqual(bId, aScope)
  assert.ok(bRunning.activeTurnId)
  assert.equal(bRunning.activity, "working") // No native reasoning notifications.
  assert.ok(
    !bRunning.messages.some(
      (message) => message.role === "status" && message.text === "Thought",
    ),
  )
  const aView = await getState(aScope, cookie)
  const bView = await getState(bId, secondCookie)
  assert.equal(aView.runningCount, 2)
  assert.equal(bView.runningCount, 2)
  assert.equal(aView.activeTurnId, running.activeTurnId)
  assert.ok(aView.messages.some((m) => m.text === "steer-base"))
  assert.ok(!aView.messages.some((m) => m.text === "parallel-hold"))
  assert.ok(bView.messages.some((m) => m.text === "parallel-hold"))
  assert.ok(!bView.messages.some((m) => m.text === "steer-base"))
  const aEvents = await request(scopedPath("/api/events", aScope), {
    headers: { Cookie: cookie },
    signal: abort.signal,
  })
  const bEvents = await request(scopedPath("/api/events", bId), {
    headers: { Cookie: secondCookie },
    signal: abort.signal,
  })
  assert.equal(aEvents.status, 200)
  assert.equal(bEvents.status, 200)
  const aReader = aEvents.body!.getReader(),
    bReader = bEvents.body!.getReader()
  const aFrame = new TextDecoder().decode((await aReader.read()).value)
  const bFrame = new TextDecoder().decode((await bReader.read()).value)
  assert.match(aFrame, /"activeThreadId":"fixture-thread-2"/)
  assert.match(bFrame, new RegExp('"activeThreadId":"' + bId + '"'))
  assert.match(aFrame, /steer-base/)
  assert.match(aFrame, /MCP tool: inProgress\\nfixture \/ search_files/)
  assert.match(aFrame, /Dynamic tool: inProgress\\nrun_check/)
  assert.match(
    aFrame,
    /Web search: inProgress\\nfixture web query\\nfixture web query two/,
  )
  assert.equal(
    aView.messages.filter((m) => m.id === aView.activeTurnId + "-search")
      .length,
    1,
  )
  assert.equal(
    aView.messages.find((m) => m.id === aView.activeTurnId + "-search")?.text,
    "Web search: inProgress\nfixture web query\nfixture web query two",
  )
  assert.ok(
    aView.messages.some(
      (m) =>
        m.text
        === 'Command execution: inProgress\nrg -n "example phrase" src --glob "*.ts"',
    ),
  )
  assert.ok(
    aFrame.includes(
      JSON.stringify(
        'Command execution: inProgress\nrg -n "example phrase" src --glob "*.ts"',
      ).slice(1, -1),
    ),
  )
  assert.ok(!aFrame.includes("PRIVATE_PARENT_"))
  assert.match(bFrame, /parallel-hold/)
  assert.ok(!bFrame.includes("Command execution"))
  assert.ok(!bFrame.includes("MCP tool"))
  assert.ok(!bFrame.includes("Dynamic tool"))
  assert.ok(!bFrame.includes("Web search"))
  const historyBody = { projectId, threadId: "history-active" }
  const view = (await (
    await post("history/view", historyBody, auth)
  ).json()) as HistoryView
  assert.equal(view.entry.status, "active")
  assert.ok(
    view.messages.some(
      (m) => m.text === "Previously saved history history-active",
    ),
  )
  assert.ok(
    view.messages.some(
      (m) =>
        m.text
        === 'Command execution: completed · Exit 0 · 40 ms\nrg -n "saved phrase" "src/path with spaces" --glob "*.ts"',
    ),
  )
  assert.ok(
    view.messages.some(
      (m) =>
        m.id === "history-active-search"
        && m.role === "tool"
        && m.text === "Web search: completed\nsaved web query",
    ),
  )
  assert.ok(!JSON.stringify(view).includes("PRIVATE_EXTERNAL_"))
  const externalChange = {
    updatedAt: 1798336900,
    turns: [
      {
        id: "external-turn",
        status: "inProgress",
        items: [
          {
            id: "saved-reply",
            type: "agentMessage",
            text: "Latest saved external progress",
          },
          {
            id: "saved-command",
            type: "commandExecution",
            command: 'git log --oneline -n 5 -- "src/example file.ts"',
            status: "completed",
            exitCode: 0,
            durationMs: 75,
            aggregatedOutput: "PRIVATE_EXTERNAL_COMMAND_OUTPUT",
          },
          {
            id: "saved-mcp",
            type: "mcpToolCall",
            server: "fixture",
            tool: "search_files",
            status: "completed",
            durationMs: 25,
            arguments: { token: "PRIVATE_EXTERNAL_ARG" },
            result: "PRIVATE_EXTERNAL_RESULT",
          },
        ],
      },
    ],
  }
  const writer = Bun.spawn(
    [
      process.execPath,
      "-e",
      "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0));",
      join(project, "external-progress.json"),
    ],
    {
      stdin: Buffer.from(JSON.stringify(externalChange)),
      stdout: "ignore",
      stderr: "pipe",
    },
  )
  assert.equal(await writer.exited, 0)
  const latest = (await (
    await post("history/view", historyBody, auth)
  ).json()) as HistoryView
  assert.equal(latest.entry.updatedAt, 1798336900)
  assert.deepEqual(
    latest.messages.map((m) => m.text),
    [
      "Latest saved external progress",
      'Command execution: completed · Exit 0 · 75 ms\ngit log --oneline -n 5 -- "src/example file.ts"',
      "MCP tool: completed\nfixture / search_files\n25 ms",
    ],
  )
  assert.ok(!JSON.stringify(latest).includes("PRIVATE_EXTERNAL_"))
  const pureImage = {
    id: "external-pure-image",
    type: "userMessage",
    content: [
      { type: "image", url: "data:image/png;base64,PRIVATE_IMAGE_DATA" },
    ],
  }
  const mixedImage = {
    id: "external-mixed-image",
    type: "userMessage",
    content: [
      { type: "text", text: "Inspect this image" },
      { type: "localImage", path: "/private/PRIVATE_LOCAL_IMAGE.png" },
    ],
  }
  const saveExternalItems = (items: unknown[], fixtureDeferImages = false) =>
    writeFile(
      join(project, "external-progress.json"),
      JSON.stringify({
        updatedAt: 1798336900,
        fixtureDeferImages,
        turns: [{ id: "external-images", status: "inProgress", items }],
      }),
    )
  const deferredReference = {
    id: "external-deferred-image",
    type: "userMessage",
    content: [{ type: "image", imageRef: { id: "PRIVATE_DEFERRED_REF" } }],
  }
  await saveExternalItems([pureImage, mixedImage, deferredReference])
  const imageView = (await (
    await post("history/view", historyBody, auth)
  ).json()) as HistoryView
  assert.deepEqual(
    imageView.messages.map((m) => m.text),
    ["[Image]", "Inspect this image\n[Image]", "[Image]"],
  )
  assert.ok(!JSON.stringify(imageView).includes("PRIVATE_"))
  assert.ok(!JSON.stringify(imageView).includes("data:image"))
  // This deliberately large synthetic base64 payload exercises the bounded
  // native read transport, not image decoding or a real upload.
  const largeImage = {
    ...pureImage,
    id: "external-large-image",
    content: [
      {
        type: "image",
        url:
          "data:image/png;base64,"
          + Buffer.alloc(2 * 1024 * 1024, 42).toString("base64"),
      },
    ],
  }
  const latestText = {
    id: "latest-after-image",
    type: "agentMessage",
    text: "Latest text after large image",
  }
  // A native server honoring deferImages can safely describe even the newest
  // large image without ever sending its base64 payload over stdio.
  await saveExternalItems([latestText, largeImage], true)
  const deferredView = (await (
    await post("history/view", historyBody, auth)
  ).json()) as HistoryView
  assert.deepEqual(
    deferredView.messages.map((m) => m.text),
    [latestText.text, "[Image]"],
  )
  assert.ok(!JSON.stringify(deferredView).includes("PRIVATE_DEFERRED_REF"))
  assert.ok(!JSON.stringify(deferredView).includes("imageRef"))
  assert.ok(!JSON.stringify(deferredView).includes("data:image"))
  // Older native behavior ignores deferImages: keep the adaptive fallback
  // and bounded error tests using the deliberately unprojected mock response.
  await saveExternalItems([largeImage, latestText])
  const adaptive = (await (
    await post("history/view", historyBody, auth)
  ).json()) as HistoryView
  assert.deepEqual(
    adaptive.messages.map((m) => m.text),
    [latestText.text],
  )
  assert.ok(!JSON.stringify(adaptive).includes("data:image"))
  // The newest item now exceeds 2 MiB even by itself. A safe typed error
  // is required without disconnecting either unrelated active parent.
  await saveExternalItems([latestText, largeImage])
  const oversized = await request("/api/history/view", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify(historyBody),
  })
  assert.equal(oversized.status, 409)
  assert.equal(
    ((await oversized.json()) as { code: string }).code,
    "history_too_large",
  )
  const sameA = await getState(aScope, cookie)
  const sameB = await getState(bId, secondCookie)
  assert.equal(sameA.activeTurnId, aView.activeTurnId)
  assert.equal(sameB.activeTurnId, bView.activeTurnId)
  assert.equal(sameA.runningCount, 2)
  assert.equal(sameB.runningCount, 2)
  assert.ok(!sameA.threads.some((entry) => entry.id === "history-active"))
  assert.ok(
    !sameA.messages.some((m) => m.text === "Latest saved external progress"),
  )
  await bReader.cancel()
  await post(
    "interrupt",
    { threadId: bId, expectedTurnId: bRunning.activeTurnId },
    otherAuth,
  )
  for (let i = 0; i < 50 && (await getState(bId, secondCookie)).busy; i++)
    await Bun.sleep(20)
  assert.equal((await getState(bId, secondCookie)).busy, false)
  assert.equal(
    (await getState(aScope, cookie)).activeTurnId,
    running.activeTurnId,
  )
  await post("threads/archive", { threadId: bId }, otherAuth)
  assert.equal((await getState(aScope, cookie)).busy, true)
  assert.equal((await getState(bId, secondCookie)).activeThreadId, null)
  await post("logout", {}, otherAuth)
  viewThreadId = aScope
  const steerBody = {
    threadId: firstThread,
    expectedTurnId: running.activeTurnId,
    text: "steer in the same turn",
    requestId: "fixture-steer-request",
  }
  const steerResponse = (await (
    await post("steer", steerBody, auth)
  ).json()) as Snapshot
  assert.equal(steerResponse.activeTurnId, running.activeTurnId)
  assert.equal(steerResponse.busy, true)
  assert.equal(
    steerResponse.messages.filter(
      (m) => m.role === "user" && m.text === steerBody.text,
    ).length,
    1,
  )
  await post("steer", steerBody, auth) // Same request must not dispatch twice.
  for (let i = 0; i < 100 && (await getState()).busy; i++) await Bun.sleep(25)
  const finished = await getState()
  assert.equal(finished.busy, false)
  assert.equal(finished.activeTurnId, null)
  assert.equal(
    finished.messages.filter(
      (m) => m.role === "user" && m.text === steerBody.text,
    ).length,
    1,
  )
  assert.ok(
    finished.messages.some((m) => m.text === "fixture finished after steer"),
  )
  assert.deepEqual(
    finished.messages.filter((m) => m.role === "tool").map((m) => m.text),
    [
      "Command execution: completed · Exit 0\necho fixture",
      'Command execution: completed · Exit 0 · 250 ms\nrg -n "example phrase" src --glob "*.ts"',
      "MCP tool: completed\nfixture / search_files\n250 ms",
      "Dynamic tool: failed\nrun_check\n250 ms",
      "Web search: completed\nfixture web query\nfixture web query two",
    ],
  )
  assert.equal(
    finished.messages.filter((m) => m.id === running.activeTurnId + "-search")
      .length,
    1,
  )
  assert.ok(!JSON.stringify(finished).includes("PRIVATE_PARENT_"))
  // The already-open parent SSE must carry the terminal tool states, not
  // just a new snapshot after reconnecting.
  const toolTimeout = setTimeout(() => void aReader.cancel(), 5000)
  const toolDecoder = new TextDecoder()
  let toolsFrame = ""
  try {
    const mcpDone = /MCP tool: completed\\nfixture \/ search_files\\n250 ms/
    const dynamicDone = /Dynamic tool: failed\\nrun_check\\n250 ms/
    const commandDone = JSON.stringify(
      'Command execution: completed · Exit 0 · 250 ms\nrg -n "example phrase" src --glob "*.ts"',
    ).slice(1, -1)
    const searchDone = JSON.stringify(
      "Web search: completed\nfixture web query\nfixture web query two",
    ).slice(1, -1)
    while (
      !toolsFrame.includes(searchDone)
      || !mcpDone.test(toolsFrame)
      || !dynamicDone.test(toolsFrame)
      || !toolsFrame.includes(commandDone)
    ) {
      const { done, value } = await aReader.read()
      assert.ok(
        !done,
        "Parent SSE closed before terminal MCP/dynamic tool state",
      )
      toolsFrame += toolDecoder.decode(value, { stream: true })
      assert.ok(!toolsFrame.includes("PRIVATE_PARENT_"))
    }
  } finally {
    clearTimeout(toolTimeout)
    await aReader.cancel()
  }
  const stale = await request("/api/steer", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({ ...steerBody, requestId: "fixture-stale" }),
  })
  assert.equal(stale.status, 409)
  assert.equal(((await stale.json()) as { code: string }).code, "stale_turn")
  assert.equal((await getState()).activeTurnId, null)
  const abandonedDraft = await createThread()
  assert.notEqual(firstThread, abandonedDraft)
  assert.deepEqual(
    (await getState()).threads.map((thread) => thread.id),
    [firstThread],
  )

  // Switching abandons the unsent local draft. It neither calls Codex nor
  // creates a recent conversation. Existing history is still resumable.
  const selectedFirst = await post(
    "threads/select",
    { threadId: firstThread },
    auth,
  )
  const firstSnapshot = (await selectedFirst.json()) as Snapshot
  assert.equal(firstSnapshot.activeThreadId, firstThread)
  assert.ok(
    firstSnapshot.messages.some((m) => m.text === "fixture reply: hello"),
  )
  assert.equal(firstSnapshot.draft, null)
  assert.deepEqual(
    firstSnapshot.threads.map((thread) => thread.id),
    [firstThread],
  )
  const abandoned = await getState(abandonedDraft)
  assert.equal(abandoned.draft?.id, abandonedDraft)
  assert.ok(!abandoned.threads.some((thread) => thread.id === abandonedDraft))
  const secondDraft = await createThread()
  const secondThread = await send(secondDraft, "second", "fixture-request-2")
  assert.equal(secondThread, "fixture-thread-4") // Transient concurrent B consumed ID 3; abandoned draft did not.
  const withAgents = await getState()
  assert.deepEqual(withAgents.contextUsage, {
    usedTokens: 120000,
    windowTokens: 400000,
  })
  assert.equal(
    withAgents.messages.filter(
      (message) => message.text === "Context compaction completed",
    ).length,
    1,
  )
  assert.ok(
    !withAgents.messages.some(
      (message) => message.text === "Compacting context…",
    ),
  )
  assert.equal(withAgents.subagents.length, 2)
  const v1 = withAgents.subagents.find(
    (agent) => agent.id === secondThread + "-v1-agent",
  )
  const v2 = withAgents.subagents.find(
    (agent) => agent.id === secondThread + "-v2-agent",
  )
  assert.equal(v1?.status, "completed")
  assert.equal(v1?.model, "fixture-model")
  assert.equal(v1?.effort, "high")
  assert.equal(v1?.prompt, "Review the fixture")
  assert.equal(v2?.name, "fixture-review")
  assert.equal(v2?.status, "completed")
  assert.equal(v2?.effort, "medium")
  assert.ok(
    !JSON.stringify(withAgents).includes("private child output fixture"),
  )
  assert.ok(!JSON.stringify(withAgents).includes("unrelated-child"))
  for (const agent of withAgents.subagents) {
    const child = await post(
      "subagents/read",
      { parentThreadId: secondThread, childId: agent.id },
      auth,
    )
    const detail = (await child.json()) as SubagentDetail
    assert.equal(detail.parentThreadId, secondThread)
    assert.equal(detail.agent.id, agent.id)
    assert.equal(detail.available, true)
    assert.ok(
      detail.messages.some((message) => message.text === "Fixture child reply"),
    )
    assert.ok(
      detail.messages.some(
        (message) =>
          message.role === "tool"
          && message.text
            === 'Command execution: completed · Exit 0 · 1800 ms\nbun test --isolate --coverage "tests/sample suite.test.ts"',
      ),
    )
    assert.ok(
      detail.messages.some(
        (message) =>
          message.role === "tool" && message.text.includes("config.ts"),
      ),
    )
    assert.ok(
      detail.messages.some(
        (message) =>
          message.role === "tool" && message.text.includes("search_files"),
      ),
    )
    assert.ok(!JSON.stringify(detail).includes("private-directory"))
    assert.ok(!JSON.stringify(detail).includes("PRIVATE_"))
    assert.ok(!JSON.stringify(detail).includes("private result fixture"))
  }
  const forbiddenRead = await request("/api/subagents/read", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({
      parentThreadId: secondThread,
      childId: "unrelated-child",
    }),
  })
  assert.equal(forbiddenRead.status, 409)
  assert.ok(v2)
  const liveQuery = (childId: string) =>
    "/api/subagents/events?"
    + new URLSearchParams({ parentThreadId: secondThread, childId }).toString()
  assert.equal(
    (
      await request(liveQuery("unrelated-child"), {
        headers: { Cookie: cookie ?? "" },
      })
    ).status,
    409,
  )
  const childAbort = new AbortController()
  const childTimeout = setTimeout(() => childAbort.abort(), 10_000)
  const childEvents = await request(liveQuery(v2.id), {
    headers: { Cookie: cookie ?? "" },
    signal: childAbort.signal,
  })
  assert.equal(childEvents.status, 200)
  assert.ok(childEvents.body)
  const childReader = childEvents.body.getReader()
  const childDecoder = new TextDecoder()
  let childBuffer = ""
  async function childFrame(): Promise<{ event: string; data: unknown }> {
    for (;;) {
      const boundary = childBuffer.indexOf("\n\n")
      if (boundary >= 0) {
        const frame = childBuffer.slice(0, boundary)
        childBuffer = childBuffer.slice(boundary + 2)
        const kind = /^event: (.+)$/m.exec(frame)?.[1]
        const data = /^data: (.+)$/m.exec(frame)?.[1]
        if (kind) return { event: kind, data: data ? JSON.parse(data) : null }
        continue
      }
      const { done, value } = await childReader.read()
      if (done) throw new Error("Subagent stream closed before expected event")
      childBuffer += childDecoder.decode(value, { stream: true })
    }
  }
  const childInitial = await childFrame()
  assert.equal(childInitial.event, "detail")
  const childDetail = childInitial.data as SubagentDetail
  assert.equal(childDetail.agent.id, v2.id)
  assert.ok(childDetail.messages.some((m) => m.text === "Fixture child reply"))
  let sawPartial = false
  let sawChildWait = false
  let sawChildThinking = false
  let sawChildToolWorking = false
  let sawToolStart = false
  let sawSearchStart = false
  let sawSettled = false
  for (let i = 0; i < 20; i++) {
    const frame = await childFrame()
    if (frame.event !== "activity") continue
    const activity = frame.data as SubagentLiveUpdate
    assert.equal(activity.parentThreadId, secondThread)
    assert.equal(activity.childId, v2.id)
    assert.ok(!JSON.stringify(activity).includes("PRIVATE_"))
    const message = activity.items.find((m) => m.id === v2.id + "-live-item")
    const tool = activity.items.find((m) => m.id === v2.id + "-live-command")
    const search = activity.items.find((m) => m.id === v2.id + "-live-search")
    if (
      search?.text === "Web search: inProgress\nchild web query"
      && !search.complete
    )
      sawSearchStart = true
    const thoughts = activity.items.filter(
      (message) => message.role === "status" && message.text === "Thought",
    )
    assert.ok(thoughts.length <= 1, "Duplicate child reasoning status")
    if (thoughts.length) {
      assert.ok(thoughts[0]?.id)
      assert.ok(thoughts[0]?.complete)
    }
    if (
      activity.activity === "working"
      && !tool
      && !message?.text
      && !sawChildThinking
    )
      sawChildWait = true
    if (activity.activity === "thinking") {
      assert.equal(thoughts.length, 0)
      assert.ok(sawChildWait, "Child model wait must not infer Thinking")
      sawChildThinking = true
    }
    if (
      sawChildThinking
      && activity.activity === "working"
      && tool
      && !tool.complete
    ) {
      assert.equal(thoughts.length, 1)
      sawChildToolWorking = true
    }
    if (message?.text === "Streaming child" && !message.complete) {
      assert.equal(activity.activity, "responding")
      assert.ok(sawChildThinking && sawChildToolWorking)
      sawPartial = true
    }
    if (
      tool?.text
        === 'Command execution: inProgress\ngit log --oneline -- "src/sample file.ts"'
      && !tool.complete
    )
      sawToolStart = true
    if (activity.settled > 0) {
      assert.equal(search?.text, "Web search: completed\nchild web query")
      assert.equal(search?.complete, true)
      assert.equal(
        activity.items.filter((m) => m.id === v2.id + "-live-search").length,
        1,
      )
      assert.equal(thoughts.length, 1)
      assert.equal(activity.activity, undefined)
      assert.equal(
        tool?.text,
        'Command execution: completed · Exit 0 · 275 ms\ngit log --oneline -- "src/sample file.ts"',
      )
      assert.ok(tool?.complete)
      assert.equal(
        activity.items.filter((m) => m.id === v2.id + "-live-command").length,
        1,
      )
      assert.equal(message?.text, "Streaming child reply")
      assert.equal(message?.complete, true)
      sawSettled = true
      break
    }
  }
  assert.ok(sawPartial)
  assert.ok(sawChildThinking)
  assert.ok(sawToolStart)
  assert.ok(sawSearchStart)
  assert.ok(sawSettled)
  const finalChild = (await (
    await post(
      "subagents/read",
      { parentThreadId: secondThread, childId: v2.id },
      auth,
    )
  ).json()) as SubagentDetail
  assert.ok(finalChild.messages.some((m) => m.text === "Streaming child reply"))
  assert.ok(
    finalChild.messages.some(
      (m) =>
        m.role === "tool"
        && m.text
          === 'Command execution: completed · Exit 0 · 275 ms\ngit log --oneline -- "src/sample file.ts"',
    ),
  )
  assert.ok(
    finalChild.messages.some(
      (m) =>
        m.id === v2.id + "-live-search"
        && m.role === "tool"
        && m.text === "Web search: completed\nchild web query",
    ),
  )
  assert.ok(!JSON.stringify(finalChild).includes("PRIVATE_"))
  assert.deepEqual((await getState()).messages, withAgents.messages)
  await post(
    "messages",
    { threadId: secondDraft, text: "second", requestId: "fixture-request-2" },
    auth,
  )
  assert.equal((await getState()).threads.length, 2)
  assert.equal(
    (await getState()).messages.filter(
      (message) => message.text === "fixture reply: second",
    ).length,
    1,
  )
  const selectedSecond = await post(
    "threads/select",
    { threadId: firstThread },
    auth,
  )
  const restoredFirst = (await selectedSecond.json()) as Snapshot
  assert.equal(restoredFirst.activeThreadId, firstThread)
  // A browser changing its selected view cannot close another browser's
  // authorized child feed. The viewer closes its own stream when leaving.
  try {
    const stillParent = await getState(secondThread)
    assert.equal(stillParent.activeThreadId, secondThread)
    assert.deepEqual(stillParent.subagents, withAgents.subagents)
  } finally {
    clearTimeout(childTimeout)
    childAbort.abort()
  }
  assert.deepEqual(restoredFirst.subagents, [])
  assert.equal(restoredFirst.contextUsage, null)
  const resumedSecond = await post(
    "threads/select",
    { threadId: secondThread },
    auth,
  )
  const secondSnapshot = (await resumedSecond.json()) as Snapshot
  assert.equal(secondSnapshot.activeThreadId, secondThread)
  assert.deepEqual(secondSnapshot.subagents, withAgents.subagents)
  assert.deepEqual(secondSnapshot.contextUsage, withAgents.contextUsage)
  assert.ok(
    secondSnapshot.messages.some(
      (message) => message.text === "Context compaction completed",
    ),
  )
  assert.ok(
    secondSnapshot.messages.some(
      (message) => message.text === "fixture reply: second",
    ),
  )

  const archived = await post(
    "threads/archive",
    { threadId: firstThread },
    auth,
  )
  const archivedSnapshot = (await archived.json()) as Snapshot
  assert.equal(archivedSnapshot.activeThreadId, null)
  assert.equal((await getState()).activeThreadId, secondThread)
  assert.deepEqual(
    archivedSnapshot.threads.map((thread) => thread.id),
    [secondThread],
  )
  const rejectedSelect = await request("/api/threads/select", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({ threadId: firstThread }),
  })
  assert.equal(rejectedSelect.status, 409)
  const reconnected = await request(scopedPath("/api/events"), {
    headers: { Cookie: cookie },
    signal: abort.signal,
  })
  assert.equal(reconnected.status, 200)
  assert.ok(reconnected.body)
  const replay = new TextDecoder().decode(
    (await reconnected.body.getReader().read()).value,
  )
  assert.match(replay, /event: state/)
  assert.match(replay, /fixture reply: second/)

  const historyFirst = (await (
    await post("history/list", { projectId }, auth)
  ).json()) as HistoryPage
  assert.deepEqual(
    historyFirst.entries.map((entry) => entry.id),
    [secondThread, "history-cli", "history-exec", "history-active"],
  )
  const ownedHistory = historyFirst.entries[0]
  assert.equal(ownedHistory.source, "vscode")
  assert.equal(ownedHistory.title, "second")
  assert.ok(!historyFirst.entries.some((entry) => entry.id === firstThread))
  assert.ok(
    !historyFirst.entries.some((entry) => entry.id === "fixture-thread-1"),
  )
  assert.ok(historyFirst.nextCursor)
  assert.notEqual(historyFirst.nextCursor, "fixture-native-cursor")
  assert.ok(!JSON.stringify(historyFirst).includes(project))
  assert.ok(!JSON.stringify(historyFirst).includes("Private other history"))
  const historySecond = (await (
    await post(
      "history/list",
      { projectId, cursor: historyFirst.nextCursor },
      auth,
    )
  ).json()) as HistoryPage
  assert.deepEqual(
    historySecond.entries.map((entry) => entry.id),
    [
      "history-desktop",
      "history-app-server",
      "history-unknown",
      "history-active-unknown",
    ],
  )
  assert.deepEqual(
    historySecond.entries.map((entry) => entry.source),
    ["vscode", "appServer", "unknown", "unknown"],
  )
  assert.equal(historySecond.nextCursor, null)
  assert.equal(
    historyFirst.entries.find((entry) => entry.id === "history-exec")?.source,
    "exec",
  )
  assert.ok(!JSON.stringify(historyFirst).includes("Private exec history"))
  const arbitraryImport = await request("/api/history/resume", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({ projectId, threadId: "history-foreign" }),
  })
  assert.equal(arbitraryImport.status, 409)
  const foreignView = await request("/api/history/view", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    },
    body: JSON.stringify({ projectId, threadId: "history-foreign" }),
  })
  assert.equal(foreignView.status, 409)
  assert.equal((await getState()).activeThreadId, secondThread)
  const imported = (await (
    await post(
      "history/resume",
      { projectId, threadId: "history-desktop" },
      auth,
    )
  ).json()) as Snapshot
  assert.equal(imported.activeThreadId, "history-desktop")
  assert.equal(imported.contextUsage, null)
  assert.ok(
    imported.messages.some(
      (message) => message.text === "Previously saved history history-desktop",
    ),
  )
  assert.deepEqual(
    imported.threads.map((thread) => thread.id),
    ["history-desktop", secondThread],
  )
  await post("history/resume", { projectId, threadId: "history-desktop" }, auth)
  assert.equal((await getState()).threads.length, 2)

  // Importing native history does not hide it from History. Both the adopted
  // native thread and the Remote-created thread remain selectable from it.
  const refreshedFirst = (await (
    await post("history/list", { projectId }, auth)
  ).json()) as HistoryPage
  assert.ok(refreshedFirst.entries.some((entry) => entry.id === secondThread))
  assert.ok(refreshedFirst.nextCursor)
  const refreshedSecond = (await (
    await post(
      "history/list",
      { projectId, cursor: refreshedFirst.nextCursor },
      auth,
    )
  ).json()) as HistoryPage
  assert.ok(
    refreshedSecond.entries.some((entry) => entry.id === "history-desktop"),
  )
  const resumedOwned = (await (
    await post("history/resume", { projectId, threadId: secondThread }, auth)
  ).json()) as Snapshot
  assert.equal(resumedOwned.activeThreadId, secondThread)
  assert.equal(resumedOwned.threads.length, 2)
  assert.equal(
    resumedOwned.threads.filter((thread) => thread.id === secondThread).length,
    1,
  )
  assert.ok(
    resumedOwned.messages.some(
      (message) => message.text === "fixture reply: second",
    ),
  )
  assert.deepEqual(resumedOwned.subagents, withAgents.subagents)
  assert.deepEqual(resumedOwned.contextUsage, withAgents.contextUsage)
  await post("threads/select", { threadId: "history-desktop" }, auth)
  assert.ok(
    (await getState()).messages.some(
      (message) => message.text === "Previously saved history history-desktop",
    ),
  )
  // Exercise the packaged HTTPS body limit above the old 128 KiB ceiling.
  const attachment = Buffer.alloc(150 * 1024)
  attachment.write("89504e470d0a1a0a", 0, "hex")
  await post(
    "messages",
    {
      threadId: "history-desktop",
      requestId: "with-image",
      text: "inspect",
      images: ["data:image/png;base64," + attachment.toString("base64")],
      model: "fixture-model",
      plan: true,
      fast: true,
    },
    auth,
  )
  for (let i = 0; i < 50 && (await getState()).busy; i++) await Bun.sleep(20)
  const sent = await getState()
  assert.ok(sent.plan && sent.fast && !sent.busy)
  assert.ok(!JSON.stringify(sent).includes("data:image/"))
  const compacted = (await (
    await post("compact", { threadId: "history-desktop" }, auth)
  ).json()) as Snapshot
  assert.ok(!compacted.busy)
  assert.ok(
    compacted.messages.some(
      (m) =>
        m.id === "manual-item" && m.text === "Context compaction completed",
    ),
  )
  // Exec and unknown are eligible native parent sources, but they never
  // bypass the same project, parent, archived and idle eligibility checks.
  for (const id of ["history-exec", "history-unknown"]) {
    const resumed = (await (
      await post("history/resume", { projectId, threadId: id }, auth)
    ).json()) as Snapshot
    assert.equal(resumed.activeThreadId, id)
    assert.equal(resumed.threads.filter((thread) => thread.id === id).length, 1)
    assert.ok(
      resumed.messages.some(
        (message) => message.text === "Previously saved history " + id,
      ),
    )
    assert.deepEqual(resumed.subagents, [])
  }
  for (const id of [
    "history-foreign-exec",
    "history-child-unknown",
    "history-active-unknown",
    "history-archived-exec",
  ]) {
    const rejected = await request("/api/history/resume", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        Cookie: cookie,
        "X-CSRF-Token": csrf,
      },
      body: JSON.stringify({ projectId, threadId: id }),
    })
    assert.equal(rejected.status, 409, id)
  }
  assert.equal((await getState()).activeThreadId, "history-unknown")
  assert.equal((await getState()).threads.length, 4)

  if (importProjects) {
    await writeFile(
      codexConfig,
      trustedConfig.replace(
        'trust_level = "trusted"',
        'trust_level = "untrusted"',
      ),
    )
    const headers = {
      Origin: origin,
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    }
    for (const [path, body] of [
      ["/api/threads", { projectId: initial.projects[0].id }],
      ["/api/history/list", { projectId }],
      ["/api/history/resume", { projectId, threadId: "history-cli" }],
      ["/api/history/view", { projectId, threadId: "history-active" }],
      ["/api/threads/select", { threadId: secondThread }],
      ["/api/compact", { threadId: "history-desktop" }],
      [
        "/api/messages",
        {
          threadId: secondThread,
          text: "revoked",
          requestId: "revoked-request",
        },
      ],
    ] as const) {
      const revoked = await request(path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      })
      assert.equal(revoked.status, 409, path)
    }
    const revokedState = await getState()
    assert.equal(revokedState.projects.length, 0)
    assert.deepEqual(revokedState.subagents, [])
    assert.equal(revokedState.contextUsage, null)
  }
  await post("logout-all", {}, auth)
  assert.equal(
    (await request("/api/state", { headers: { Cookie: cookie ?? "" } })).status,
    401,
  )
  // Default runs never spawn a helper. Opt-in runs prove actual CLI shutdown
  // closes the helper's input, then prove a failed inhibitor is nonfatal.
  abort.abort()
  await stopRemote()
  if (verifyKeepAwake) {
    assert.deepEqual(await helperRecords(), [
      { event: "start", args: expectedHelperArgs },
      { event: "release" },
      { event: "exit" },
    ])
    await writeFile(helperLog, "")
    if (importProjects) await writeFile(codexConfig, trustedConfig)
    launchRemote("fail")
    const failedHelperPage = await waitForPage()
    assert.equal(failedHelperPage.status, 200)
    await waitForOutput(
      "Keep-awake unavailable; Remote will continue without preventing idle sleep.",
    )
    assert.deepEqual(await helperRecords(), [
      { event: "start", args: expectedHelperArgs },
      { event: "failed" },
    ])
    await stopRemote()
    // An abrupt termination is distinct from the normal signal handler. The
    // synthetic inhibitor must observe EOF even when shutdown cannot run.
    await writeFile(helperLog, "")
    launchRemote("ok")
    assert.equal((await waitForPage()).status, 200)
    await waitForOutput(
      "Keep-awake enabled while Remote runs (idle sleep only).",
    )
    const crashed = processHandle
    assert.ok(crashed)
    const exited = once(crashed, "exit")
    crashed.kill("SIGKILL")
    await exited
    processHandle = undefined
    for (let i = 0; i < 120; i++) {
      if ((await helperRecords()).some(({ event }) => event === "exit")) break
      await new Promise((done) => setTimeout(done, 25))
    }
    assert.deepEqual(await helperRecords(), [
      { event: "start", args: expectedHelperArgs },
      { event: "release" },
      { event: "exit" },
    ])
    console.log(
      "Keep-awake CLI opt-in, idle-only arguments, graceful and abrupt EOF release, nonfatal failure: OK",
    )
  } else {
    assert.deepEqual(await helperRecords(), [])
  }
  console.log(
    `Installed Bun Remote CLI (${
      importProjects ? "imported Codex projects"
      : provided ? "provided certificate"
      : "generated certificate"
    }), auth, assets, SSE, conversation switching and archive: OK`,
  )
} finally {
  abort.abort()
  try {
    await stopRemote()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

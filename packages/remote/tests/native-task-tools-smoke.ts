/**
 * Opt-in native Codex 0.180+ integration, with a completely isolated CODEX_HOME
 * and local mock Responses provider (no real credentials).
 * CODEX_BIN=/absolute/path/to/codex bun packages/remote/tests/native-task-tools-smoke.ts
 */
import assert from "node:assert/strict"
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { CodexController } from "../src/server/codex"

const codex = process.env.CODEX_BIN
assert.ok(codex && isAbsolute(codex), "Set CODEX_BIN to native executable")
const root = await realpath(
  await mkdtemp(join(homedir(), ".remote-task-tools-")),
)
await chmod(root, 0o700)
const project = join(root, "project")
const home = join(root, "home")
await mkdir(home)
await mkdir(project)
const namespace = "mcp__codex_tui"
const listName = namespace + "__list_threads"
const readName = namespace + "__read_thread"
const seed = "FIXTURE_SEED_TASK_MESSAGE"
const answer = "FIXTURE_SEED_TASK_ANSWER"

type Item = Record<string, unknown>
const itemEvent = (item: Item) => ({ type: "response.output_item.done", item })
const message = (text: string) =>
  itemEvent({
    type: "message",
    role: "assistant",
    id: "msg-" + text,
    content: [{ type: "output_text", text, annotations: [] }],
  })
const code = (id: string, input: string) =>
  itemEvent({
    type: "custom_tool_call",
    call_id: id,
    namespace: "functions",
    name: "exec",
    input,
  })
const call = (id: string, name: string, args: object) =>
  itemEvent({
    type: "function_call",
    call_id: id,
    namespace,
    name,
    arguments: JSON.stringify(args),
  })

async function smoke(codeMode: boolean) {
  const codeHome = join(root, codeMode ? "code-only" : "ordinary")
  const data = join(codeHome, "remote")
  await mkdir(codeHome, { mode: 0o700 })
  await mkdir(join(codeHome, "app-server-control"), { mode: 0o700 })
  await mkdir(join(codeHome, "app-server-daemon"), { mode: 0o700 })
  let targetId = ""
  let stage = 0
  let requests = 0
  let searched = false
  let providerError: unknown
  function next(body: Item) {
    // Native 0.180 Responses Lite carries its catalog in an input
    // additional_tools item, not the top-level tools array; the default
    // functions namespace contains custom tools such as exec.
    const inputItems = Array.isArray(body.input) ? (body.input as Item[]) : []
    const declarations = inputItems.filter(
      (item) => item.type === "additional_tools",
    )
    const tools: Item[] =
      Array.isArray(body.tools) ?
        (body.tools as Item[])
      : declarations.flatMap((item) =>
          Array.isArray(item.tools) ? (item.tools as Item[]) : [],
        )
    const input = JSON.stringify(body.input)
    const catalog = JSON.stringify(tools)
    const hasNamespace = tools.some(
      (tool) => tool.type === "namespace" && tool.name === namespace,
    )
    if (stage === 0) {
      stage++
      return message(answer)
    }
    if (stage === 1) {
      stage++
      console.log(
        (codeMode ? "code_mode_only" : "ordinary")
          + " initial tool catalog: "
          + JSON.stringify(
            tools.map((tool) => ({
              type: tool.type,
              name: tool.name,
              defer_loading: tool.defer_loading,
            })),
          ),
      )
      assert.ok(
        !/Bearer [a-f0-9]{64}/.test(JSON.stringify(body)),
        "MCP transport credential entered model payload",
      )
      if (codeMode) {
        assert.ok(
          !body.tools && declarations.length > 0,
          "Native Responses Lite additional_tools missing",
        )
        const functions = tools.find(
          (tool) => tool.type === "namespace" && tool.name === "functions",
        )
        const members =
          Array.isArray(functions?.tools) ? (functions.tools as Item[]) : []
        const exec = members.find(
          (tool) => tool.name === "exec" && tool.type === "custom",
        )
        assert.ok(exec, "Native functions.exec missing")
        console.log(
          "Native code-mode additional_tools namespaces: "
            + JSON.stringify(
              tools.map((tool) => ({ name: tool.name, type: tool.type })),
            ),
        )
        assert.ok(
          !catalog.includes('"name":"list_threads"'),
          "Task tool was eagerly attached",
        )
        return code(
          "discover-list",
          "const matches = ALL_TOOLS.filter(t => t.name.startsWith('"
            + namespace
            + "__')); text(matches.map(t=>t.name)); const result = await tools['"
            + listName
            + "']({}); text(JSON.stringify(result));",
        )
      }
      if (!hasNamespace) {
        assert.ok(
          tools.some(
            (tool) =>
              tool.type === "tool_search" || tool.name === "tool_search",
          ),
          "Ordinary task tools absent and no deferred discovery tool",
        )
        searched = true
        return itemEvent({
          type: "tool_search_call",
          call_id: "discover",
          execution: "client",
          arguments: {
            query: "list recent Codex tasks and read thread task history",
          },
        })
      }
      return call("list", "list_threads", {})
    }
    if (searched && stage === 2) {
      stage++
      assert.ok(
        input.includes(namespace) && input.includes("list_threads"),
        "Search did not discover task namespace",
      )
      return call("list", "list_threads", {})
    }
    if (stage === (searched ? 3 : 2)) {
      stage++
      assert.ok(
        input.includes(targetId),
        "List output missing expected native thread: " + input.slice(-3000),
      )
      if (codeMode) {
        assert.ok(
          input.includes(listName) && input.includes(readName),
          "ALL_TOOLS discovery missing names",
        )
        return code(
          "read",
          "const result=await tools['"
            + readName
            + "']({threadId:"
            + JSON.stringify(targetId)
            + "}); text(JSON.stringify(result));",
        )
      }
      return call("read", "read_thread", { threadId: targetId })
    }
    if (stage === (searched ? 4 : 3)) {
      stage++
      assert.ok(
        input.includes(seed) && input.includes(answer),
        "Read result missing actual history: " + input.slice(-3000),
      )
      return message("TASK_TOOL_SMOKE_DONE")
    }
    throw new Error("Unexpected extra model request")
  }
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
        return Response.json({ data: [] })
      if (
        req.method !== "POST"
        || !new URL(req.url).pathname.endsWith("/responses")
      )
        return new Response("Unexpected provider request", { status: 400 })
      try {
        const body = (await req.json()) as Item
        const event = next(body)
        const id = "resp-" + ++requests
        const events = [
          { type: "response.created", response: { id } },
          event,
          {
            type: "response.completed",
            response: {
              id,
              usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
            },
          },
        ]
        return new Response(
          events
            .map(
              (e, n) =>
                "data: "
                + JSON.stringify({ ...e, sequence_number: n })
                + "\n\n",
            )
            .join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        )
      } catch (error) {
        providerError = error
        console.error(error)
        return new Response("Fixture assertion failed", { status: 400 })
      }
    },
  })
  await writeFile(
    join(codeHome, "config.toml"),
    `
model = "${codeMode ? "gpt-6.2-astra" : "gpt-5.5"}"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
check_for_update_on_startup = false
[features]
code_mode = ${codeMode}
code_mode_only = ${codeMode}
non_prefixed_mcp_tool_names = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${provider.port}/v1"
env_key = "FIXTURE_API_KEY"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
`,
  )
  const controller = new CodexController({
    codexPath: codex!,
    taskTools: true,
    projects: [{ id: "p", name: "fixture", path: project }],
    dataDir: data,
    onChange: () => {},
    env: {
      HOME: home,
      CODEX_HOME: codeHome,
      PATH: dirname(process.execPath) + ":" + (process.env.PATH ?? ""),
      LANG: "C.UTF-8",
      FIXTURE_API_KEY: "fixture-only-not-a-secret",
      NO_PROXY: "*",
    },
  })
  async function done(text: string) {
    for (let i = 0; i < 400; i++) {
      if (providerError)
        throw new Error("Mock provider failed", { cause: providerError })
      const snapshot = controller.snapshot()
      if (!snapshot.busy && JSON.stringify(snapshot.messages).includes(text))
        return snapshot
      await Bun.sleep(100)
    }
    throw new Error(
      "Timed out: " + JSON.stringify(controller.snapshot()).slice(-2000),
    )
  }
  try {
    await controller.start()
    const first = await controller.createThread("p")
    await controller.send(first, seed, undefined, undefined, "seed")
    const completed = await done(answer)
    assert.ok(completed.activeThreadId)
    targetId = completed.activeThreadId
    await controller.removeThread(targetId)
    assert.ok(
      !controller.snapshot().threads.some((t) => t.id === targetId),
      "Seed should be unimported",
    )
    const second = await controller.createThread("p")
    await controller.send(
      second,
      "Find my recent Codex sessions and read the other session without opening it.",
      undefined,
      undefined,
      "find-and-read",
    )
    await done("TASK_TOOL_SMOKE_DONE")
    console.log(
      "PASS: native "
        + (codeMode ? "code_mode_only" : "ordinary")
        + " discovery/list/read of an unimported thread, "
        + requests
        + " model requests",
    )
  } finally {
    await controller.close()
    await provider.stop(true)
  }
}

try {
  await smoke(false)
  await smoke(true)
} finally {
  await rm(root, { recursive: true, force: true })
}

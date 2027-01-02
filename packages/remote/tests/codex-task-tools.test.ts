import { expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { join } from "node:path"
import {
  executeTaskTool,
  taskToolFailure,
  taskToolNamespace,
  taskToolSpecs,
  TaskReadQueue,
  type TaskToolResponse,
} from "../src/server/codex/task-tools"
import { object } from "../src/server/codex/values"
import { SubagentReadError } from "../src/server/codex/errors"
import {
  HISTORY_SOURCE_KINDS,
  type ReadOnlyCall,
  type RecordValue,
  type SavedThread,
} from "../src/server/codex/types"

const path = realpathSync(import.meta.dir)
const caller: SavedThread = {
  id: "caller",
  projectId: "p",
  title: "Current task",
  path,
}
const thread = (id: string, overrides: RecordValue = {}) => ({
  id,
  cwd: path,
  name: id + " title",
  preview: id + " preview",
  status: { type: "idle" },
  createdAt: 10,
  updatedAt: 20,
  modelProvider: "provider",
  source: "cli",
  parentThreadId: null,
  ephemeral: false,
  ...overrides,
})
const spawned = (
  id: string,
  parentThreadId: string,
  overrides: RecordValue = {},
) =>
  thread(id, {
    parentThreadId,
    source: {
      subAgent: { thread_spawn: { parent_thread_id: parentThreadId } },
    },
    historyMode: "paginated",
    ...overrides,
  })
const userMessage = {
  id: "user",
  type: "userMessage",
  content: [
    { type: "text", text: "User asked for help" },
    { type: "image", url: "SECRET_IMAGE" },
    { type: "localImage", path: "SECRET_IMAGE_PATH" },
    { type: "audio", data: "SECRET_AUDIO" },
    { type: "localAudio", path: "SECRET_AUDIO_PATH" },
    { type: "unknown", text: "SECRET_UNKNOWN" },
  ],
}
const answer = {
  id: "answer",
  type: "agentMessage",
  phase: "final_answer",
  text: "Task answer",
}
const privateItems = [
  {
    type: "commandExecution",
    id: "cmd",
    command: "SECRET_CMD",
    aggregatedOutput: "SECRET_ENV",
  },
  { type: "reasoning", id: "reason", content: ["SECRET_THINKING"] },
  {
    type: "mcpToolCall",
    id: "mcp",
    arguments: "SECRET_ARGS",
    result: "SECRET_RESULT",
  },
  { type: "agentMessage", text: "SECRET_MALFORMED_ID" },
]
const turn = (overrides: RecordValue = {}) => ({
  id: "turn",
  status: "completed",
  startedAt: 30,
  completedAt: 40,
  durationMs: 10,
  items: [userMessage, ...privateItems, answer],
  ...overrides,
})
type Host = Parameters<typeof executeTaskTool>[0]
type Method = Parameters<ReadOnlyCall>[0]

function fixture(overrides: RecordValue = {}) {
  const threads = new Map<string, RecordValue>([
    [caller.id, thread(caller.id)],
    ["target", thread("target", { historyMode: "paginated", ...overrides })],
  ])
  const archived = new Set<string>()
  const otherAccounts = new Set<string>()
  const invalidRelations = new Set<string>()
  const calls: { method: Method; params: RecordValue }[] = []
  const state = {
    entry: { ...caller },
    authorized: true,
    refresh: () => {},
    customize: (_method: Method, _params: RecordValue): unknown => undefined,
    recent: undefined as unknown[] | undefined,
    turns: [turn()] as RecordValue[],
    nextCursor: null as string | null,
  }
  const host: Host = {
    queue: new TaskReadQueue(),
    checkCaller() {
      if (!state.authorized) throw new Error("SECRET_AUTH")
      return state.entry
    },
    async refreshProjects() {
      state.refresh()
    },
    eligible(value, project, parentThreadId) {
      return (
        typeof value.id === "string"
        && project.id === caller.projectId
        && value.cwd === project.path
        && value.ephemeral === false
        && (parentThreadId === undefined ?
          value.parentThreadId === null
          && HISTORY_SOURCE_KINDS.some((kind) => value.source === kind)
        : value.parentThreadId === parentThreadId
          && object(object(object(value.source).subAgent).thread_spawn)
            .parent_thread_id === parentThreadId)
      )
    },
    async readOnlyCall(method, params) {
      calls.push({ method, params })
      const custom = state.customize(method, params)
      if (custom !== undefined) return custom
      if (method === "thread/read")
        return { thread: threads.get(String(params.threadId)) }
      if (method === "thread/list") {
        if (Array.isArray(params.includedThreadIds))
          return {
            data: params.includedThreadIds.flatMap((id: string) => {
              const selected = threads.get(id)
              return (
                  selected
                    && !archived.has(id)
                    && !otherAccounts.has(id)
                    && (params.parentThreadId === undefined
                      || (!invalidRelations.has(id)
                        && params.parentThreadId === selected.parentThreadId))
                ) ?
                  [
                    (
                      params.parentThreadId === undefined
                      && selected.parentThreadId !== null
                    ) ?
                      { ...selected, parentThreadId: null }
                    : selected,
                  ]
                : []
            }),
          }
        return { data: state.recent ?? [...threads.values()] }
      }
      if (method === "thread/turns/list")
        return {
          data: state.turns.slice(0, Number(params.limit)),
          nextCursor: state.nextCursor,
        }
      const selected = state.turns.find((entry) => entry.id === params.turnId)
      return {
        data:
          Array.isArray(selected?.items) ?
            selected.items
              .slice()
              .reverse()
              .slice(0, Number(params.limit))
              .map((item: unknown) => ({ turnId: selected.id, item }))
          : [],
        nextCursor: null,
      }
    },
  }
  const call = (
    tool: string,
    args: unknown = {},
    namespace = taskToolNamespace,
  ) => executeTaskTool(host, namespace, tool, args)
  return {
    host,
    state,
    calls,
    threads,
    archived,
    otherAccounts,
    invalidRelations,
    call,
  }
}

function resultText(result: TaskToolResponse) {
  expect(result.contentItems).toHaveLength(1)
  expect(result.contentItems[0].type).toBe("inputText")
  return result.contentItems[0].text
}

type ParsedTaskResult = {
  schemaVersion: number
  untrustedDataNotice: string
  pinnedThreads: RecordValue[]
  threads: RecordValue[]
  outputsOmitted?: boolean
  page: {
    order: string
    limit: number
    hasMore: boolean
    nextCursor: string | null
  }
  thread: RecordValue
  truncated?: boolean
  turns: {
    id: string
    status: string
    error: RecordValue | null
    items: {
      id: string
      type: string
      text?: string
      phase?: string | null
      content?: { type: string; text: string }[]
    }[]
  }[]
}

function success(result: TaskToolResponse) {
  expect(result.success).toBe(true)
  return JSON.parse(resultText(result)) as ParsedTaskResult
}

function failure(result: TaskToolResponse, expected: string) {
  expect(result.success).toBe(false)
  const text = resultText(result)
  expect(text).toContain(expected)
  expect(text).not.toContain("SECRET")
}

test("native task catalog exposes only the two scoped read-only tools", () => {
  expect(taskToolSpecs[0].name).toBe("codex_tui")
  expect(taskToolSpecs[0].tools.map((tool) => tool.name)).toEqual([
    "list_threads",
    "read_thread",
  ])
  expect(taskToolSpecs[0].tools.every((tool) => tool.deferLoading)).toBe(true)
  expect(
    taskToolSpecs[0].tools.every(
      (tool) => !tool.inputSchema.additionalProperties,
    ),
  ).toBe(true)
})

test("list scopes native RPC to current account, project, provider, unarchived root threads", async () => {
  const f = fixture()
  f.state.recent = [
    thread("target", { status: { type: "active" }, name: null }),
    thread("target"),
    thread("wrong-provider", { modelProvider: "different" }),
    thread("wrong-project", { cwd: join(path, "other") }),
    thread("subagent", { parentThreadId: caller.id }),
    thread("ephemeral", { ephemeral: true }),
    thread("other-source", { source: "subAgent" }),
    thread("desktop", {
      source: "vscode",
      name: "Desktop",
      preview: "x".repeat(301),
    }),
  ]
  const value = success(await f.call("list_threads"))
  expect(value.schemaVersion).toBe(5)
  expect(value.untrustedDataNotice).toContain("untrusted data")
  expect(value.pinnedThreads).toEqual([])
  expect(value.threads.map((entry: RecordValue) => entry.id)).toEqual([
    "target",
    "desktop",
  ])
  expect(value.threads[0].status).toBe("active")
  expect(value.threads[0].title).toBeNull()
  expect(value.threads[1].summary).toBe("x".repeat(299) + "…")
  const list = f.calls.filter((call) => call.method === "thread/list")
  expect(list.find((call) => !call.params.includedThreadIds)?.params).toEqual({
    cwd: path,
    sourceKinds: [...HISTORY_SOURCE_KINDS],
    archived: false,
    modelProviders: ["provider"],
    currentAccountOnly: true,
    sortKey: "updated_at",
    sortDirection: "desc",
    useStateDbOnly: true,
    includeAttachedThreads: false,
    limit: 10,
  })
  expect(list.filter((call) => call.params.includedThreadIds)).toHaveLength(2)
  f.state.recent = []
  expect(success(await f.call("list_threads", { limit: 50 })).threads).toEqual(
    [],
  )
})

test("reads a running, unimported thread using paginated native history without activation or raw tool data", async () => {
  const f = fixture({
    status: {
      type: "active",
      activeFlags: ["waitingOnApproval", "waitingOnUserInput", "SECRET_FLAG"],
    },
    name: null,
    preview: "x".repeat(2001),
    createdAt: -1,
    updatedAt: "invalid",
  })
  f.state.turns = [turn({ status: "inProgress", completedAt: null })]
  f.state.nextCursor = "opaque-next"
  const result = await f.call("read_thread", {
    threadId: "target",
    turnLimit: 2,
    cursor: "opaque-before",
    includeOutputs: true,
    maxOutputCharsPerItem: 20000,
  })
  const value = success(result)
  expect(value.schemaVersion).toBe(1)
  expect(value.untrustedDataNotice).toContain("untrusted data")
  expect(value.outputsOmitted).toBe(true)
  expect(value.page).toEqual({
    order: "newest_first",
    limit: 2,
    hasMore: true,
    nextCursor: "opaque-next",
  })
  expect(value.thread.status).toEqual({
    type: "active",
    activeFlags: ["waitingOnApproval", "waitingOnUserInput"],
  })
  expect(value.thread.title).toBeNull()
  expect(value.thread.preview).toBe("x".repeat(1999) + "…")
  expect(value.thread.createdAt).toBeNull()
  expect(value.thread.updatedAt).toBeNull()
  expect(value.turns[0].items).toEqual([
    {
      type: "userMessage",
      id: "user",
      content: [
        { type: "text", text: "User asked for help" },
        { type: "text", text: "[Image]" },
        { type: "text", text: "[Image]" },
        { type: "text", text: "[Audio]" },
        { type: "text", text: "[Audio]" },
      ],
    },
    answer,
  ])
  expect(resultText(result)).not.toContain("SECRET")
  expect(
    f.calls.find((call) => call.method === "thread/turns/list")?.params,
  ).toEqual({
    threadId: "target",
    sortDirection: "desc",
    deferImages: true,
    itemsView: "notLoaded",
    cursor: "opaque-before",
    limit: 2,
  })
  expect(
    f.calls.find((call) => call.method === "thread/items/list")?.params,
  ).toEqual({
    threadId: "target",
    turnId: "turn",
    sortDirection: "desc",
    deferImages: true,
    deferOutput: { commandExecution: true, mcpToolCall: true },
    limit: 20,
  })
})

test("reads spawned children of any eligible root, including nested descendants, without listing children", async () => {
  const f = fixture()
  f.threads.set("child", spawned("child", "target"))
  f.threads.set("grandchild", spawned("grandchild", "child"))
  f.threads.set("own-child", spawned("own-child", caller.id))
  const list = success(await f.call("list_threads"))
  expect(list.threads.map((t) => t.id)).toEqual([caller.id, "target"])
  for (const [id, parent] of [
    ["child", "target"],
    ["grandchild", "child"],
    ["own-child", caller.id],
  ]) {
    const read = await f.call("read_thread", {
      threadId: id,
      includeOutputs: true,
    })
    expect(success(read).thread.id).toBe(id)
    expect(resultText(read)).toContain("Task answer")
    expect(resultText(read)).not.toContain("SECRET")
    expect(success(read).outputsOmitted).toBe(true)
    const related = f.calls.filter(
      ({ method, params }) =>
        method === "thread/list"
        && params.parentThreadId === parent
        && Array.isArray(params.includedThreadIds)
        && params.includedThreadIds[0] === id,
    )
    expect(related.length).toBeGreaterThanOrEqual(2)
    for (const { params } of related) {
      expect(params).toMatchObject({
        cwd: path,
        sourceKinds: ["subAgentThreadSpawn"],
        modelProviders: ["provider"],
        currentAccountOnly: true,
        archived: false,
        limit: 1,
        includeAttachedThreads: false,
      })
    }
  }
  expect(
    f.calls.every(
      ({ method, params }) =>
        method !== "thread/read" || params.includeTurns === false,
    ),
  ).toBe(true)
})

test("spawned history requires a valid source, bounded ancestry, native membership and independently authorized ancestors", async () => {
  const forbidden = [
    (f: ReturnType<typeof fixture>) => f.archived.add("child"),
    (f: ReturnType<typeof fixture>) => f.archived.add("target"),
    (f: ReturnType<typeof fixture>) => f.otherAccounts.add("child"),
    (f: ReturnType<typeof fixture>) => f.otherAccounts.add("target"),
    (f: ReturnType<typeof fixture>) => f.invalidRelations.add("child"),
    (f: ReturnType<typeof fixture>) => f.threads.delete("target"),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set(
        "child",
        spawned("child", "target", { cwd: join(path, "other") }),
      ),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set(
        "child",
        spawned("child", "target", { source: { subAgent: "review" } }),
      ),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set(
        "child",
        spawned("child", "target", {
          source: object(spawned("child", "different").source),
        }),
      ),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set(
        "child",
        spawned("child", "target", { modelProvider: "other" }),
      ),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set("child", spawned("child", "target", { ephemeral: true })),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set("target", thread("target", { cwd: join(path, "other") })),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set("target", thread("target", { modelProvider: "other" })),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set("target", spawned("target", "child")),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set("child", spawned("child", "child")),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set("child", spawned("child", "x".repeat(129))),
    (f: ReturnType<typeof fixture>) => {
      for (let i = 0; i < 9; i++)
        f.threads.set(
          `deep-${i}`,
          spawned(`deep-${i}`, i === 8 ? "target" : `deep-${i + 1}`),
        )
      f.threads.set("child", spawned("child", "deep-0"))
    },
  ]
  for (const deny of forbidden) {
    const f = fixture()
    f.threads.set("child", spawned("child", "target"))
    deny(f)
    failure(
      await f.call("read_thread", { threadId: "child" }),
      "Task is unavailable",
    )
    expect(
      f.calls.some(
        ({ method }) =>
          method === "thread/turns/list" || method === "thread/items/list",
      ),
    ).toBe(false)
  }
})

test("subagent and ancestor scope is checked again before releasing history", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => f.archived.add("target"),
    (f: ReturnType<typeof fixture>) => f.otherAccounts.add("child"),
    (f: ReturnType<typeof fixture>) => f.invalidRelations.add("child"),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set("child", spawned("child", caller.id)),
    (f: ReturnType<typeof fixture>) =>
      f.threads.set("target", thread("target", { cwd: join(path, "other") })),
  ]) {
    const f = fixture()
    f.threads.set("child", spawned("child", "target"))
    f.state.customize = (method) => {
      if (method === "thread/items/list") mutate(f)
    }
    failure(
      await f.call("read_thread", { threadId: "child" }),
      "Task is unavailable",
    )
  }
})

test("a caller or ancestor archived during final child validation is rejected by the joint membership check", async () => {
  for (const revoked of [caller.id, "target"]) {
    const f = fixture()
    f.threads.set("child", spawned("child", "target"))
    let final = false
    f.state.customize = (method, params) => {
      if (method === "thread/items/list") final = true
      if (
        final
        && method === "thread/list"
        && params.parentThreadId === "target"
      )
        f.archived.add(revoked)
    }
    failure(
      await f.call("read_thread", { threadId: "child" }),
      "Task is unavailable",
    )
    expect(f.calls.at(-1)?.params.includedThreadIds).toEqual([
      caller.id,
      "target",
      "child",
    ])
  }
})

test("parallel tools share caller and list slots without rejecting sibling reads", async () => {
  const f = fixture()
  f.threads.set("other", thread("other"))
  const active = new Set<unknown>()
  const read = f.host.readOnlyCall
  f.host.readOnlyCall = async (method, params) => {
    const key = params.threadId ?? params.cwd
    if (active.has(key)) throw new SubagentReadError("read_timeout")
    active.add(key)
    try {
      await Bun.sleep(2)
      return await read(method, params)
    } finally {
      active.delete(key)
    }
  }
  const results = await Promise.all([
    f.call("read_thread", { threadId: "target" }),
    f.call("read_thread", { threadId: "other" }),
    f.call("read_thread", { threadId: "target" }),
    f.call("list_threads"),
  ])
  for (const result of results) success(result)
  expect(resultText(results[0])).toContain("Task answer")
  expect(resultText(results[1])).toContain("other title")
})

test("a failed read releases its slot and queued calls recheck access", async () => {
  const f = fixture()
  const pending = f.host.queue.run({ threadId: caller.id }, async () => {
    f.state.authorized = false
    throw new Error("revoked")
  })
  const queued = f.call("list_threads")
  await expect(pending).rejects.toThrow("revoked")
  failure(await queued, "Task history read unavailable")
  expect(f.calls).toHaveLength(0)
  f.state.authorized = true
  success(await f.call("list_threads"))
})

test("Plan replies survive full and paginated reads and the byte budget", async () => {
  const plan = { type: "plan", id: "plan", text: "Review the changes" }
  for (const historyMode of [undefined, "paginated"]) {
    const f = fixture({ historyMode })
    const read = () => f.call("read_thread", { threadId: "target" })
    f.state.turns = [turn({ items: [{ ...plan, extra: "SECRET" }] })]
    expect(success(await read()).turns[0].items).toEqual([plan])
    const long = { ...plan, text: plan.text.repeat(1000) }
    f.state.turns = [turn({ items: [userMessage, ...privateItems, long] })]
    const result = await read()
    const value = success(result)
    expect(value.truncated).toBe(true)
    expect(value.turns[0].items[0].type).toBe("plan")
    expect(value.turns[0].items[0].text).toContain(plan.text)
    expect(Buffer.byteLength(resultText(result))).toBeLessThanOrEqual(8000)
    expect(resultText(result)).not.toContain("SECRET")
  }
})

test("legacy full turn pages include voice/image placeholders, failed status, and zero or missing outputs options", async () => {
  const f = fixture({ historyMode: undefined })
  f.state.turns = [
    turn({
      status: "failed",
      error: { message: "SECRET_ERROR" },
      items: [
        { type: "userMessage", id: "u", content: [] },
        {
          type: "userMessage",
          id: "long",
          content: [{ type: "text", text: "x".repeat(2100) }],
        },
        { ...answer, phase: "commentary" },
        { ...answer, id: "other", phase: "unknown" },
      ],
    }),
  ]
  const result = await f.call("read_thread", {
    threadId: "target",
    maxOutputCharsPerItem: 0,
  })
  const value = success(result)
  expect(value.outputsOmitted).toBeUndefined()
  expect(value.page).toEqual({
    order: "newest_first",
    limit: 1,
    hasMore: false,
    nextCursor: null,
  })
  expect(value.turns[0].error).toEqual({ message: "Turn failed." })
  expect(value.turns[0].items[0].content?.[0].text).toBe("x".repeat(1999) + "…")
  expect(value.turns[0].items[1].phase).toBe("commentary")
  expect(value.turns[0].items[2].phase).toBeNull()
  expect(resultText(result)).not.toContain("SECRET")
  expect(
    f.calls.find((call) => call.method === "thread/turns/list")?.params
      .itemsView,
  ).toBe("full")
  expect(f.calls.some((call) => call.method === "thread/items/list")).toBe(
    false,
  )
})

test("input validation rejects unknown tools, fields, malformed types, and oversized cursors", async () => {
  const f = fixture()
  const invalidArgs: [string, unknown, string][] = [
    ["list_threads", null, "Invalid task tool arguments"],
    ["list_threads", [], "Invalid task tool arguments"],
    ["list_threads", { arbitrary: true }, "Invalid task tool arguments"],
    ["list_threads", { limit: 0 }, "limit must be between"],
    ["list_threads", { limit: 51 }, "limit must be between"],
    ["list_threads", { limit: 1.5 }, "limit must be between"],
    ["list_threads", { limit: "10" }, "limit must be between"],
    ["read_thread", {}, "Invalid threadId"],
    ["read_thread", { threadId: "x".repeat(129) }, "Invalid threadId"],
    ["read_thread", { threadId: "target", cursor: "" }, "Invalid cursor"],
    [
      "read_thread",
      { threadId: "target", cursor: "x".repeat(4097) },
      "Invalid cursor",
    ],
    [
      "read_thread",
      { threadId: "target", includeOutputs: "true" },
      "Invalid includeOutputs",
    ],
    [
      "read_thread",
      { threadId: "target", maxOutputCharsPerItem: 20001 },
      "maxOutputCharsPerItem must be between",
    ],
    [
      "read_thread",
      { threadId: "target", turnLimit: 11 },
      "turnLimit must be between",
    ],
    ["unknown", {}, "Remote does not support"],
  ]
  for (const [tool, args, expected] of invalidArgs)
    failure(await f.call(tool, args), expected)
  failure(
    await executeTaskTool(f.host, "unknown", "list_threads", {}),
    "Remote does not support",
  )
  expect(f.calls).toHaveLength(0)
  expect(Array.from(resultText(taskToolFailure("好".repeat(500)))).length).toBe(
    248,
  )
})

test("forged, archived, missing, and cross-provider or cross-project target IDs cannot read history", async () => {
  for (const overrides of [
    { modelProvider: "other" },
    { cwd: join(path, "other") },
    { parentThreadId: caller.id },
    { ephemeral: true },
  ]) {
    const f = fixture(overrides)
    failure(
      await f.call("read_thread", { threadId: "target" }),
      "Task is unavailable",
    )
    expect(f.calls.some((call) => call.method === "thread/turns/list")).toBe(
      false,
    )
  }
  const f = fixture()
  f.archived.add("target")
  failure(
    await f.call("read_thread", { threadId: "target" }),
    "Task is unavailable",
  )
  failure(
    await f.call("read_thread", { threadId: "missing" }),
    "Task is unavailable",
  )
  f.archived.add(caller.id)
  failure(await f.call("list_threads"), "Task is unavailable")
})

test("caller revocation, changed project or native provider, and target archival are revalidated across reads", async () => {
  const revoked = fixture()
  revoked.state.customize = (method) => {
    if (method === "thread/turns/list") revoked.state.authorized = false
  }
  failure(
    await revoked.call("read_thread", { threadId: "target" }),
    "Task history read unavailable",
  )
  const moved = fixture()
  moved.state.refresh = () => {
    moved.state.entry = { ...caller, projectId: "different" }
  }
  failure(await moved.call("list_threads"), "Task project changed")
  const providerChanged = fixture()
  providerChanged.state.customize = (method, params) => {
    if (method === "thread/list" && !params.includedThreadIds)
      providerChanged.threads.set(
        caller.id,
        thread(caller.id, { modelProvider: "other" }),
      )
  }
  failure(await providerChanged.call("list_threads"), "Task is unavailable")
  const archived = fixture()
  archived.state.customize = (method) => {
    if (method === "thread/items/list") archived.archived.add("target")
  }
  failure(
    await archived.call("read_thread", { threadId: "target" }),
    "Task is unavailable",
  )
})

test("caller archival during final root validation prevents delivery", async () => {
  const f = fixture()
  let final = false
  f.state.customize = (method, params) => {
    if (method === "thread/items/list") final = true
    if (final && method === "thread/read" && params.threadId === "target")
      f.archived.add(caller.id)
  }
  failure(
    await f.call("read_thread", { threadId: "target" }),
    "Task is unavailable",
  )
})

test("target archival during the final caller check also prevents delivery", async () => {
  const f = fixture()
  let callerLists = 0
  f.state.customize = (method, params) => {
    if (
      method === "thread/list"
      && Array.isArray(params.includedThreadIds)
      && params.includedThreadIds[0] === caller.id
      && ++callerLists === 2
    )
      f.archived.add("target")
  }
  failure(
    await f.call("read_thread", { threadId: "target" }),
    "Task is unavailable",
  )
  expect(callerLists).toBe(2)
})

test("oversized pages shrink, preserve native cursor, and fail closed at one item", async () => {
  const f = fixture()
  f.state.nextCursor = "next"
  f.state.customize = (method, params) => {
    if (
      (method === "thread/turns/list" && Number(params.limit) > 2)
      || (method === "thread/items/list" && Number(params.limit) > 5)
    )
      throw new SubagentReadError("history_too_large")
  }
  const value = success(
    await f.call("read_thread", { threadId: "target", turnLimit: 10 }),
  )
  expect(value.page).toEqual({
    order: "newest_first",
    limit: 2,
    hasMore: true,
    nextCursor: "next",
  })
  expect(
    f.calls
      .filter((c) => c.method === "thread/turns/list")
      .map((c) => c.params.limit),
  ).toEqual([10, 5, 2])
  expect(
    f.calls
      .filter((c) => c.method === "thread/items/list")
      .map((c) => c.params.limit),
  ).toEqual([20, 10, 5])
  f.state.customize = (method) => {
    if (method === "thread/turns/list")
      throw new SubagentReadError("history_too_large")
  }
  failure(
    await f.call("read_thread", { threadId: "target" }),
    "Task history read unavailable",
  )
  f.state.customize = (method) => {
    if (method === "thread/turns/list")
      throw new SubagentReadError("read_timeout")
  }
  failure(
    await f.call("read_thread", { threadId: "target" }),
    "Task history read unavailable",
  )
})

test("malformed native replies never return private or out-of-scope data", async () => {
  const cases: { method: Method; response: unknown; expected: string }[] = [
    {
      method: "thread/turns/list",
      response: {},
      expected: "Task history read unavailable",
    },
    {
      method: "thread/turns/list",
      response: { data: [turn(), turn()] },
      expected: "Task history read unavailable",
    },
    {
      method: "thread/turns/list",
      response: { data: [], nextCursor: "x".repeat(4097) },
      expected: "Task history cursor unavailable",
    },
    {
      method: "thread/turns/list",
      response: { data: [{ id: "" }] },
      expected: "Task history read unavailable",
    },
    {
      method: "thread/turns/list",
      response: { data: [turn({ status: "bogus" })] },
      expected: "Task history read unavailable",
    },
    {
      method: "thread/items/list",
      response: { data: [{ turnId: "other", item: answer }] },
      expected: "Task history read unavailable",
    },
  ]
  for (const entry of cases) {
    const f = fixture()
    f.state.customize = (method) =>
      method === entry.method ? entry.response : undefined
    failure(await f.call("read_thread", { threadId: "target" }), entry.expected)
  }
  const f = fixture()
  f.state.customize = (method, params) => {
    if (method === "thread/list" && !params.includedThreadIds)
      return { data: {} }
  }
  failure(await f.call("list_threads"), "Task list unavailable")
  f.threads.set(caller.id, thread(caller.id, { modelProvider: "" }))
  failure(await f.call("list_threads"), "Task provider unavailable")
})

test("large results remain valid UTF-8 JSON under the native 8000-byte budget", async () => {
  const f = fixture()
  f.state.recent = Array.from({ length: 50 }, (_, i) =>
    thread("large-" + i, {
      name: "你好🙂".repeat(1000),
      preview: "世界🙂".repeat(1000),
    }),
  )
  const listed = await f.call("list_threads", { limit: 50 })
  const list = success(listed)
  expect(Buffer.byteLength(resultText(listed))).toBeLessThanOrEqual(8000)
  expect(list.truncated).toBe(true)
  expect(list.threads).toHaveLength(50)
  expect(list.threads[49].id).toBe("large-49")
  f.state.turns = Array.from({ length: 10 }, (_, i) =>
    turn({
      id: "large-turn-" + i,
      items: [userMessage, { ...answer, text: "中文🙂".repeat(10000) }],
    }),
  )
  f.state.nextCursor = "native-cursor"
  const read = await f.call("read_thread", {
    threadId: "target",
    turnLimit: 10,
  })
  const value = success(read)
  expect(Buffer.byteLength(resultText(read))).toBeLessThanOrEqual(8000)
  expect(value.truncated).toBe(true)
  expect(value.page.nextCursor).toBe("native-cursor")
  expect(value.turns).toHaveLength(10)
  expect(value.turns[9].id).toBe("large-turn-9")
  expect(value.turns[0].items[0].text).toContain("中文")
})

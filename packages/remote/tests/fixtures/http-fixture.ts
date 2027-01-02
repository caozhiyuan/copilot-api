import { expect } from "bun:test"

import {
  RemoteActionError,
  type HistoryPage,
  type HistoryView,
  type Snapshot,
  type SubagentDetail,
  type SubagentFeed,
  type SubagentLiveUpdate,
} from "../../src/server/codex"
import type { RemoteSkill } from "../../src/composer"
import { createApp, hashPassword } from "../../src/server/http"

export const origin = "https://remote.example.test"
export const password = "a-private-local-password"
export const passwordHash = await hashPassword(password)

export const childDetail: SubagentDetail = {
  parentThreadId: "parent",
  agent: {
    id: "child",
    name: "Worker",
    status: "completed",
    model: "fixture-model",
    effort: "high",
    prompt: null,
  },
  available: true,
  legacyTurnId: "child-turn",
  messages: [{ id: "m1", role: "assistant", text: "Fixture child reply" }],
}

export const childPath =
  "/api/subagents/events?parentThreadId=parent&childId=child"

export function liveFixture(
  parentThreadId: string,
  childId: string,
  notify = () => {},
) {
  const detail = {
    ...childDetail,
    parentThreadId,
    agent: { ...childDetail.agent, id: childId },
    raw: "private metadata",
  }
  let update: SubagentLiveUpdate | null = {
    parentThreadId,
    childId,
    revision: 1,
    settled: 0,
    items: [],
  }
  let closed = 0
  const feed: SubagentFeed = {
    detail,
    snapshot: () => update,
    close: () => {
      closed++
    },
  }
  return {
    feed,
    change(revision: number, text: string) {
      const activity = {
        parentThreadId,
        childId,
        revision,
        settled: 0,
        items: [
          {
            id: "live-item",
            turnId: "child-turn",
            role: "assistant" as const,
            text,
            partial: true,
            complete: false,
            revision,
            raw: "private RPC fields",
          },
        ],
        raw: "private RPC envelope",
      }
      update = activity
      notify()
    },
    invalidate() {
      update = null
      notify()
    },
    closed: () => closed,
  }
}

export async function sseEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
) {
  const result = await reader.read()
  expect(result.done).toBe(false)
  const text = new TextDecoder().decode(result.value)
  const match = /^event: ([^\n]+)\ndata: (.*)\n\n$/.exec(text)
  if (!match) throw new Error("Expected SSE event")
  return { event: match[1], data: JSON.parse(match[2]) as unknown }
}

export const historyCursor = "11111111-1111-4111-8111-111111111111"
export const historyPage: HistoryPage = {
  entries: [
    {
      id: "old-thread",
      projectId: "p1",
      title: "Fixture saved conversation",
      updatedAt: 123456789,
      source: "cli",
      status: "notLoaded",
    },
  ],
  nextCursor: historyCursor,
}

export const historyView: HistoryView = {
  entry: { ...historyPage.entries[0], status: "active" },
  messages: [
    { id: "saved-reply", role: "assistant", text: "Fixture saved reply" },
  ],
}

export async function fixture(
  configuredOrigin = origin,
  loopbackHttp = false,
  publicOrigin?: string,
  hash = passwordHash,
  webDir = "/nonexistent",
  lifetimeMs = 1000,
) {
  let now = 1000
  let selectError: Error | undefined
  let readChild = (): Promise<SubagentDetail> => Promise.resolve(childDetail)
  let watchChild = (
    _parentId: string,
    _childId: string,
    _notify: () => void,
  ): Promise<SubagentFeed> =>
    Promise.reject(new RemoteActionError("unknown_thread", "Unknown child"))

  let listSkills = (): Promise<RemoteSkill[]> => Promise.resolve([])
  let listHistory = (): Promise<HistoryPage> => Promise.resolve(historyPage)
  let viewHistory = (): Promise<HistoryView> => Promise.resolve(historyView)
  let resumeHistory = (): Promise<void> => Promise.resolve()
  let steerAction = (): Promise<void> => Promise.resolve()
  let dispatchMutation = (): Promise<void> => Promise.resolve()
  const calls: Array<unknown> = []
  const views = new Map<string, Partial<Snapshot>>()
  const scopes: Array<string | null> = []
  const snapshot: Snapshot = {
    projects: [{ id: "p1", name: "Project 1" }],
    threads: [],
    runningCount: 0,
    maxActiveThreads: 4,
    draft: null,
    activeThreadId: null,
    activeTurnId: null,
    activeModel: null,
    activeEffort: null,
    plan: false,
    fast: false,
    models: [],
    messages: [],
    subagents: [],
    contextUsage: null,
    approvals: [],
    busy: false,
    error: null,
  }
  const retained = new Set<{ id: string }>()
  const controller = {
    retainView(id: string) {
      const view = { id }
      retained.add(view)
      return () => {
        retained.delete(view)
      }
    },
    promotedThreadId: (id: string) => (id === "draft" ? "native" : null),
    snapshot: (threadId: string | null = null) => {
      scopes.push(threadId)
      return { ...snapshot, ...(threadId ? views.get(threadId) : undefined) }
    },
    projectDefaults: async (id: string) => {
      calls.push(["project-defaults", id])
      await dispatchMutation()
      return { model: "fixture-model", effort: "high" }
    },
    createThread: async (id: string) => {
      calls.push(id)
      await dispatchMutation()
      return "new-draft"
    },
    selectThread: async (id: string) => {
      calls.push(id)
      if (selectError) throw selectError
      await dispatchMutation()
    },
    archiveThread: async (id: string) => {
      calls.push(["archive", id])
      await dispatchMutation()
    },
    pinThread: async (id: string, pinned: boolean) => {
      calls.push(["pin", id, pinned])
      await dispatchMutation()
    },
    removeThread: async (id: string) => {
      calls.push(["remove", id])
      await dispatchMutation()
    },
    readSubagent: async (parentThreadId: string, childId: string) => {
      calls.push(["subagent", parentThreadId, childId])
      return readChild()
    },
    watchSubagent(parentId: string, childId: string, notify: () => void) {
      calls.push(["watch-subagent", parentId, childId])
      return watchChild(parentId, childId, notify)
    },
    changeGoal: async (...args: unknown[]) => {
      calls.push(["goal", ...args])
      await dispatchMutation()
    },
    readPreview: async (projectId: string, path: string) => {
      calls.push(["preview", projectId, path])
      await dispatchMutation()
      if (projectId !== "p1") throw new Error("private path")
      if (path === "code.ts")
        return {
          type: "text/plain; charset=utf-8",
          bytes: Buffer.from("<b>text</b>"),
        }
      return path === "a.png" ?
          { type: "image/png", bytes: Buffer.from([137, 80, 78, 71]) }
        : null
    },
    readDiff: async (threadId: string, messageId: string) => {
      calls.push(["diff", threadId, messageId])
      await dispatchMutation()
      return { diff: "+private change", revision: 2 }
    },
    listProjectSkills: async (projectId: string) => {
      calls.push(["project-skills-list", projectId])
      return listSkills()
    },
    listSkills: async (threadId: string) => {
      calls.push(["skills-list", threadId])
      return listSkills()
    },
    listHistory: async (projectId: string, cursor?: string) => {
      calls.push(["history-list", projectId, cursor])
      return listHistory()
    },
    viewHistory: async (projectId: string, threadId: string) => {
      calls.push(["history-view", projectId, threadId])
      return viewHistory()
    },
    resumeHistory: async (projectId: string, threadId: string) => {
      calls.push(["history-resume", projectId, threadId])
      await resumeHistory()
    },
    send: async (...args: unknown[]) => {
      calls.push(args)
      await dispatchMutation()
    },
    steer: async (
      threadId: string,
      expectedTurnId: string,
      text: string,
      requestId: string,
    ) => {
      calls.push(["steer", threadId, expectedTurnId, text, requestId])
      await steerAction()
    },
    compact: async (id: string) => {
      calls.push(["compact", id])
      await dispatchMutation()
    },
    takeControl: async (id: string, expectedTurnId: string) => {
      calls.push(["takeover", id, expectedTurnId])
      await dispatchMutation()
    },
    interrupt: async (id: string, expectedTurnId: string) => {
      calls.push(["interrupt", id, expectedTurnId])
      await dispatchMutation()
    },
    approve: async (...args: unknown[]) => {
      calls.push(args)
      await dispatchMutation()
    },
  }
  const server = createApp({
    controller,
    origin: configuredOrigin,
    loopbackHttp,
    publicOrigin,
    passwordHash: hash,
    webDir,
    now: () => now,
    lifetimeMs,
  })
  function request(
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ) {
    return server.app.request(configuredOrigin + path, {
      signal,
      headers: {
        host: new URL(publicOrigin ?? configuredOrigin).host,
        origin: publicOrigin ?? configuredOrigin,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  async function login(headers: Record<string, string> = {}) {
    const response = await request("/api/login", { password }, headers)
    expect(response.status).toBe(200)
    const attrs = response.headers.get("set-cookie") ?? ""
    expect(attrs).toContain("HttpOnly")
    expect(attrs).toContain("SameSite=Strict")
    expect(attrs).toContain("Secure")
    expect(attrs.toLowerCase()).not.toContain("domain=")
    const payload = (await response.json()) as { csrf: string }
    return { cookie: attrs.split(";")[0], "x-csrf-token": payload.csrf }
  }
  return Promise.resolve({
    ...server,
    retained: () => [...retained].map((view) => view.id),
    request,
    login,
    calls,
    snapshot,
    scopes,
    setView(threadId: string, view: Partial<Snapshot>) {
      views.set(threadId, view)
    },
    setSelectError(error: Error) {
      selectError = error
    },
    setReadSubagent(read: () => Promise<SubagentDetail>) {
      readChild = read
    },
    setWatchSubagent(
      watch: (
        parentId: string,
        childId: string,
        notify: () => void,
      ) => Promise<SubagentFeed>,
    ) {
      watchChild = watch
    },
    setListSkills(read: () => Promise<RemoteSkill[]>) {
      listSkills = read
    },
    setListHistory(read: () => Promise<HistoryPage>) {
      listHistory = read
    },
    setViewHistory(view: () => Promise<HistoryView>) {
      viewHistory = view
    },
    setResumeHistory(resume: () => Promise<void>) {
      resumeHistory = resume
    },
    setSteer(steer: () => Promise<void>) {
      steerAction = steer
    },
    setDispatchMutation(dispatch: () => Promise<void>) {
      dispatchMutation = dispatch
    },
    expire: () => {
      now += 1001
    },
  })
}

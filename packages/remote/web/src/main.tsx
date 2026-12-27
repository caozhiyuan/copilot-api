import {
  StrictMode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import type { FormEvent, ReactNode } from "react"
import { createRoot } from "react-dom/client"

import type {
  HistoryEntry,
  HistoryPage,
  HistoryView,
  Snapshot,
  TurnActivity,
  Subagent,
  SubagentDetail,
  SubagentLiveUpdate,
  SubagentLiveItem,
  SubagentStatus,
} from "../../src/server/codex"

import {
  imageTypes,
  maxImageBytes,
  maxImages,
  type Question,
} from "../../src/composer"
import {
  applySnapshotPatch,
  type SnapshotPatch,
} from "../../src/snapshot-patch"
import { mergeToolMetrics, replayedItems } from "../../src/subagent-history"
import "./style.css"

interface Session {
  authenticated: boolean
  csrf?: string
}

class HttpError extends Error {
  status: number

  code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

function uncertainDelivery(reason: unknown) {
  return (
    !(reason instanceof HttpError)
    || reason.status >= 500
    || reason.code === "dispatch_unknown"
  )
}

async function api<T>(
  path: string,
  payload?: object,
  csrf?: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api/" + path, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
    ...(payload && {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(csrf && { "X-CSRF-Token": csrf }),
      },
      body: JSON.stringify(payload),
    }),
  })
  const data = (await response.json().catch(() => null)) as
    | T
    | {
        error?: string
      }
    | null
  if (!response.ok) {
    const message =
      data && typeof data === "object" && "error" in data ?
        data.error
      : undefined
    const code =
      (
        data
        && typeof data === "object"
        && "code" in data
        && typeof data.code === "string"
      ) ?
        data.code
      : undefined
    throw new HttpError(response.status, message ?? "Request failed", code)
  }
  return data as T
}

type VisibleTurnActivity = Exclude<TurnActivity, "working">

function turnActivity(value: unknown): VisibleTurnActivity | null {
  return value === "thinking" || value === "responding" ? value : null
}

const activityLabels: Record<VisibleTurnActivity, string> = {
  thinking: "Thinking…",
  responding: "Responding…",
}

function ActivityIndicator({ activity }: { activity: VisibleTurnActivity }) {
  return (
    <div className="turn-activity" role="status" aria-live="polite">
      <span className="activity-dot" aria-hidden="true" />
      {activityLabels[activity]}
    </div>
  )
}

function ThoughtMarker({ detail = false }: { detail?: boolean }) {
  return (
    <article className={"message status" + (detail ? " detail-message" : "")}>
      Thought
    </article>
  )
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [working, setWorking] = useState(false)
  const [steering, setSteering] = useState(false)
  const steerPending = useRef(false)
  const [state, setState] = useState<Snapshot | null>(null)
  const [live, setLive] = useState(false)
  const [project, setProject] = useState("")
  const [model, setModel] = useState("")
  const [effort, setEffort] = useState("")
  const [draft, setDraft] = useState("")
  const [planOverride, setPlan] = useState<boolean>()
  const [fastOverride, setFast] = useState<boolean>()
  const [images, setImages] = useState<string[]>([])
  const [reading, setReading] = useState(false)
  const imageInput = useRef<HTMLInputElement>(null)
  const imageRead = useRef(0)
  const tools = useRef<HTMLDetailsElement>(null)
  const clearDraft = useCallback(() => {
    imageRead.current++
    setReading(false)
    setImages([])
    setPlan(undefined)
    setFast(undefined)
    setDraft("")
    setModel("")
    setEffort("")
    if (tools.current) tools.current.open = false
  }, [])
  useEffect(() => {
    const dismiss = (event: Event) => {
      const menu = tools.current
      if (
        menu?.open
        && event.target instanceof Node
        && !menu.contains(event.target)
      )
        menu.open = false
    }
    document.addEventListener("pointerdown", dismiss)
    document.addEventListener("focusin", dismiss)
    return () => {
      document.removeEventListener("pointerdown", dismiss)
      document.removeEventListener("focusin", dismiss)
    }
  }, [])
  const [showThreads, setShowThreads] = useState(false)
  const [historyProjectId, setHistoryProjectId] = useState<string | null>(null)
  const historyButton = useRef<HTMLButtonElement>(null)
  const [selectedSubagent, setSelectedSubagent] = useState<{
    parentThreadId: string
    childId: string
  } | null>(null)
  const subagentTrigger = useRef<HTMLButtonElement | null>(null)
  const [archiveTarget, setArchiveTarget] = useState<{
    id: string
    title: string
  } | null>(null)
  const archiveTrigger = useRef<HTMLButtonElement | null>(null)
  const newThreadButton = useRef<HTMLButtonElement>(null)
  const actionPending = useRef(false)
  const composing = useRef(false)
  const retry = useRef<{
    threadId: string
    originalDraftId?: string
    payload: string
    requestId: string
    uncertain?: "transport" | "dispatch_unknown"
  } | null>(null)
  const steerRetry = useRef<{
    threadId: string
    expectedTurnId: string
    text: string
    requestId: string
    uncertain: boolean
  } | null>(null)
  const currentThread = useRef<string | null>(null)
  const [viewId, setViewId] = useState<string | null>(null)
  const [streamEpoch, setStreamEpoch] = useState(0)
  const selectedView = useRef<string | null>(null)
  const viewEpoch = useRef(0)
  const selectView = useCallback((id: string | null) => {
    if (selectedView.current !== id) {
      selectedView.current = id
      viewEpoch.current++
      setViewId(id)
      setLive(false)
    }
  }, [])
  const conversation = useRef<HTMLDivElement>(null)
  const keepBottom = useRef(true)

  const closeSubagent = useCallback(() => {
    setSelectedSubagent(null)
    requestAnimationFrame(() => {
      if (subagentTrigger.current?.isConnected) subagentTrigger.current.focus()
    })
  }, [])

  const resetSession = useCallback(() => {
    setSession({ authenticated: false })
    setState(null)
    setLive(false)
    clearDraft()
    setPassword("")
    setArchiveTarget(null)
    setHistoryProjectId(null)
    setSelectedSubagent(null)
    setShowThreads(false)
    retry.current = null
    steerRetry.current = null
    currentThread.current = null
    selectView(null)
    viewEpoch.current++
    composing.current = false
  }, [clearDraft, selectView])

  useEffect(() => {
    let cancelled = false
    void api<Session>("session").then(
      (value) => {
        if (!cancelled) setSession(value)
      },
      () => {
        if (!cancelled) {
          setSession({ authenticated: false })
          setError("Unable to reach Remote. Try again.")
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [])

  const authenticated = session?.authenticated === true

  const applySnapshot = useCallback(
    (received: Snapshot) => {
      if (currentThread.current !== received.activeThreadId) {
        setSelectedSubagent(null)
        steerRetry.current = null
        // A first send may promote our local draft to a native thread before
        // its HTTP response arrives. Preserve the exact retry ID and input
        // only for that server-confirmed promotion or its exact rollback,
        // never for a real conversation switch.
        const pending = retry.current
        if (
          pending
          && received.activeThreadId
          && pending.threadId === currentThread.current
          && ((received.materializedDraftId === pending.originalDraftId
            && pending.originalDraftId === currentThread.current)
            || (received.draft?.id === received.activeThreadId
              && received.activeThreadId === pending.originalDraftId))
        ) {
          retry.current = { ...pending, threadId: received.activeThreadId }
        } else {
          clearDraft()
          retry.current = null
        }
        keepBottom.current = true
        currentThread.current = received.activeThreadId
        composing.current = false
      }
      // Revocation may retain the exact active turn ID for Stop only. Do not
      // retain a private composer draft or uncertain retry for that view.
      if (
        received.activeThreadId
        && received.draft?.id !== received.activeThreadId
        && !received.threads.some(
          (thread) => thread.id === received.activeThreadId,
        )
      ) {
        clearDraft()
        retry.current = null
        steerRetry.current = null
        setSelectedSubagent(null)
      }
      setSelectedSubagent((selected) =>
        (
          selected
          && received.subagents?.some((agent) => agent.id === selected.childId)
          && received.activeThreadId === selected.parentThreadId
        ) ?
          selected
        : null,
      )
      setHistoryProjectId((id) =>
        id && received.projects.some((item) => item.id === id) ? id : null,
      )
      setState(received)
    },
    [clearDraft],
  )

  useEffect(() => {
    if (!authenticated) return
    let closed = false
    const epoch = viewEpoch.current
    const scopeIsCurrent = () =>
      !closed && viewEpoch.current === epoch && selectedView.current === viewId
    const query =
      viewId ?
        "?" + new URLSearchParams({ threadId: viewId, patch: "1" }).toString()
      : ""
    const connection = new EventSource("/api/events" + query)
    // Each new EventSource starts with a full snapshot. Keep its baseline
    // synchronous even when React batches several frames into one render.
    let base: Snapshot | null = null
    let sequence = 0
    connection.addEventListener("state", (event: MessageEvent<string>) => {
      if (!scopeIsCurrent()) return
      try {
        const received = JSON.parse(event.data) as Snapshot
        if (
          received.activeThreadId !== viewId
          && received.activeThreadId !== null
          && (!viewId || received.materializedDraftId !== viewId)
          && !(
            viewId
            && received.activeThreadId === currentThread.current
            && !received.draft
            && !received.threads.some(
              (thread) => thread.id === received.activeThreadId,
            )
          )
        ) {
          // An unexpected scope must never leave stale private details visible.
          setState(null)
          clearDraft()
          retry.current = null
          steerRetry.current = null
          currentThread.current = null
          setSelectedSubagent(null)
          selectView(null)
          setLive(false)
          return
        }
        base = received
        sequence = 0
        applySnapshot(received)
        if (viewId && received.activeThreadId === null) {
          // Revoked, archived or unavailable selection. Never keep its details.
          selectView(null)
          return
        }
        setLive(true)
      } catch {
        base = null
        setSelectedSubagent(null)
        setHistoryProjectId(null)
        setLive(false)
      }
    })
    connection.addEventListener("patch", (event: MessageEvent<string>) => {
      if (!scopeIsCurrent()) return
      try {
        const patch = JSON.parse(event.data) as SnapshotPatch
        const next = base && applySnapshotPatch(base, patch, sequence + 1)
        if (next && next.activeThreadId === currentThread.current) {
          base = next
          sequence++
          applySnapshot(next)
          return
        }
      } catch {
        // A malformed or out-of-sequence update requires a fresh baseline.
      }
      closed = true
      connection.close()
      setLive(false)
      setStreamEpoch((value) => value + 1)
    })
    connection.onerror = () => {
      if (!scopeIsCurrent()) return
      base = null
      setSelectedSubagent(null)
      setHistoryProjectId(null)
      setLive(false)
      void api<Session>("session").then(
        (value) => {
          if (scopeIsCurrent() && !value.authenticated) {
            resetSession()
            setError("Session expired. Sign in again.")
          }
        },
        (reason: unknown) => {
          if (
            scopeIsCurrent()
            && reason instanceof HttpError
            && reason.status === 401
          ) {
            resetSession()
          }
        },
      )
    }
    return () => {
      closed = true
      connection.close()
    }
  }, [
    authenticated,
    streamEpoch,
    resetSession,
    applySnapshot,
    viewId,
    selectView,
    clearDraft,
  ])

  useEffect(() => {
    const node = conversation.current
    if (node && keepBottom.current) node.scrollTop = node.scrollHeight
  }, [state])

  const selectedProject =
    state?.projects.find((item) => item.id === project)?.id
    ?? state?.projects[0]?.id
    ?? ""
  const historyProject =
    historyProjectId === selectedProject ?
      state?.projects.find((item) => item.id === historyProjectId)
    : null
  // Only send explicit overrides. The native thread owns its current settings.
  const selectedModel =
    state?.models.find((item) => item.id === (model || state.activeModel))
    ?? (!model && state?.draft ?
      state.models.find((m) => m.isDefault)
    : undefined)
  const plan = planOverride ?? state?.plan ?? false
  const fast = fastOverride ?? state?.fast ?? false
  const hasDraft = Boolean(draft || images.length || reading)
  const canSend =
    !reading
    && (!!draft.trim() || !!images.length)
    && !(images.length && selectedModel?.images === false)
  const selectedEffort = selectedModel?.efforts.includes(effort) ? effort : ""
  const active =
    state?.draft && state.draft.id === state.activeThreadId ?
      state.draft
    : state?.threads.find((item) => item.id === state.activeThreadId)
  const activity =
    (
      live
      && active
      && state?.busy
      && !state.approvals.some((item) => item.threadId === active.id)
      && !state.messages.some(
        (message) =>
          message.role === "status" && message.text === "Compacting context…",
      )
    ) ?
      turnActivity(state.activity)
    : null
  const activeChild =
    selectedSubagent && active?.id === selectedSubagent.parentThreadId ?
      state?.subagents?.find((agent) => agent.id === selectedSubagent.childId)
    : null
  const canWrite = live && !working
  const stopTurnId = state?.activeTurnId ?? state?.stopTurnId
  const canNavigate = canWrite && !steering
  const canSwitch = canNavigate && !state?.busy
  const canSteer = Boolean(
    canWrite
    && !steering
    && state?.busy
    && state.activeTurnId
    && state.activeThreadId
    && !state.draft
    && !reading
    && !images.length
    && draft.trim(),
  )

  async function action(
    path: string,
    data: object,
    onError: (message: string) => void = setError,
  ): Promise<boolean> {
    if (actionPending.current || working || !session?.csrf) return false
    actionPending.current = true
    setWorking(true)
    setError("")
    const epoch = viewEpoch.current
    const initiatedThread = currentThread.current
    try {
      const received = await api<Snapshot>(path, data, session.csrf)
      if (path === "logout-all") return true
      if (viewEpoch.current !== epoch) return false
      if (
        path === "threads"
        || path === "threads/select"
        || path === "history/resume"
      ) {
        if (
          !received?.activeThreadId
          || (path === "threads"
            && received.draft?.id !== received.activeThreadId)
          || (path !== "threads"
            && (!("threadId" in data)
              || data.threadId !== received.activeThreadId))
        ) {
          onError("Conversation is unavailable.")
          return false
        }
        applySnapshot(received)
        selectView(received.activeThreadId)
      } else if (
        path === "threads/archive"
        && "threadId" in data
        && data.threadId === initiatedThread
      ) {
        if (received) applySnapshot(received)
        selectView(null)
      } else if (
        path === "messages"
        && received?.activeThreadId
        && selectedView.current
        && received.materializedDraftId === selectedView.current
      ) {
        // Keep the draft-scoped stream throughout dispatch so an exact rollback
        // can be observed. After acceptance adopt the native thread ID.
        if (currentThread.current !== received.activeThreadId)
          applySnapshot(received)
        selectView(received.activeThreadId)
      }
      return true
    } catch (reason: unknown) {
      if (viewEpoch.current !== epoch) return false
      if (reason instanceof HttpError && reason.status === 401) resetSession()
      if (path === "messages" && uncertainDelivery(reason) && retry.current)
        retry.current.uncertain =
          reason instanceof HttpError && reason.code === "dispatch_unknown" ?
            "dispatch_unknown"
          : "transport"
      onError(reason instanceof Error ? reason.message : "Request failed")
      return false
    } finally {
      actionPending.current = false
      setWorking(false)
    }
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (working || !password) return
    setWorking(true)
    setError("")
    try {
      const value = await api<Session>("login", { password })
      setPassword("")
      setSession(value)
    } catch (reason: unknown) {
      setPassword("")
      setError(reason instanceof Error ? reason.message : "Login failed")
    } finally {
      setWorking(false)
    }
  }

  async function attach(files: File[]) {
    if (!active || reading || !canSwitch || !files.length) return
    if (
      selectedModel?.images === false
      || files.some((file) => !imageTypes.includes(file.type))
    ) {
      setError(
        "Choose a model with image support and a PNG, JPEG or WebP file.",
      )
      return
    }
    const total = images.reduce(
      (n, url) =>
        n + Math.floor((url.split(",")[1].replace(/=+$/, "").length * 3) / 4),
      0,
    )
    if (
      images.length + files.length > maxImages
      || files.reduce((n, f) => n + f.size, total) > maxImageBytes
    ) {
      setError("Attach up to 4 images, 8 MiB total.")
      return
    }
    const read = ++imageRead.current
    setReading(true)
    setError("")
    try {
      const urls = await Promise.all(
        files.map(
          (file) =>
            new Promise<string>((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () =>
                typeof reader.result === "string" ?
                  resolve(reader.result)
                : reject(new Error("Could not load image"))
              reader.onerror = () => reject(new Error("Could not load image"))
              reader.readAsDataURL(file)
            }),
        ),
      )
      if (imageRead.current === read)
        setImages((previous) => [...previous, ...urls])
    } catch {
      if (imageRead.current === read)
        setError("Could not read the selected images.")
    } finally {
      if (imageRead.current === read) setReading(false)
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (actionPending.current || steerPending.current || !state?.activeThreadId)
      return
    if (state.busy) {
      if (!canSteer || !state.activeTurnId) return
      // An SSE start may beat a lost HTTP response. Steer uses a different
      // request ID, so the normal message deduplication cannot protect it.
      if (
        retry.current?.uncertain
        && retry.current.threadId === state.activeThreadId
      ) {
        if (
          !window.confirm(
            "The previous message may already have run. Send this as an additional instruction?",
          )
        )
          return
        retry.current = null
      }
      await steer(state.activeThreadId, state.activeTurnId)
      return
    }
    if (!canSend || !canSwitch) return
    if (
      steerRetry.current?.uncertain
      && !window.confirm(
        "An earlier steering message may already have been delivered. Check the conversation. Send this as a new message?",
      )
    )
      return
    steerRetry.current = null
    const message = {
      threadId: state.activeThreadId,
      text: draft.trim() ? draft : "",
      ...(images.length && { images }),
      ...(planOverride !== undefined && { plan: planOverride }),
      ...(fastOverride !== undefined && { fast: fastOverride }),
      ...(model && selectedModel && { model: selectedModel.id }),
      ...(selectedEffort && { effort: selectedEffort }),
    }
    const { threadId, ...content } = message
    const payload = JSON.stringify(content)
    if (typeof crypto.randomUUID !== "function") {
      setError("Remote requires a secure browser context (HTTPS or loopback).")
      return
    }
    if (
      // A transport retry can reuse the same message ID. Only a confirmed
      // dispatch_unknown needs a new ID and explicit permission to replay.
      retry.current?.uncertain === "dispatch_unknown"
      && retry.current.payload === payload
      && retry.current.threadId === threadId
    ) {
      if (
        !window.confirm(
          "The previous message may already have run. Send it again?",
        )
      )
        return
      retry.current = null
    }
    if (
      retry.current?.payload !== payload
      || retry.current.threadId !== threadId
    ) {
      retry.current = {
        threadId,
        originalDraftId: state.draft?.id === threadId ? threadId : undefined,
        payload,
        requestId: crypto.randomUUID(),
      }
    }
    keepBottom.current = true
    if (
      await action("messages", {
        ...message,
        requestId: retry.current.requestId,
      })
    ) {
      clearDraft()
      retry.current = null
    }
  }

  async function steer(threadId: string, expectedTurnId: string) {
    if (steerPending.current || actionPending.current || !session?.csrf) return
    if (typeof crypto.randomUUID !== "function") {
      setError("Remote requires a secure browser context (HTTPS or loopback).")
      return
    }
    const previous = steerRetry.current
    const sameRequest =
      previous?.threadId === threadId
      && previous.expectedTurnId === expectedTurnId
      && previous.text === draft
    if (
      previous?.uncertain
      && !window.confirm(
        sameRequest ?
          "The steering message may already have been delivered. Retry the same request?"
        : "An earlier steering message may already have been delivered. Send this new instruction anyway?",
      )
    )
      return
    const pending =
      sameRequest ? previous : (
        {
          threadId,
          expectedTurnId,
          text: draft,
          requestId: crypto.randomUUID(),
          uncertain: false,
        }
      )
    steerRetry.current = pending
    keepBottom.current = true
    steerPending.current = true
    setSteering(true)
    setError("")
    try {
      await api(
        "steer",
        {
          threadId,
          expectedTurnId,
          text: pending.text,
          requestId: pending.requestId,
        },
        session.csrf,
      )
      if (steerRetry.current === pending) {
        setDraft("")
        steerRetry.current = null
      }
    } catch (reason: unknown) {
      if (steerRetry.current !== pending) return
      if (reason instanceof HttpError && reason.status === 401) {
        resetSession()
      } else {
        if (uncertainDelivery(reason)) {
          pending.uncertain = true
          setError(
            "Steering may already have been delivered. Check the conversation before retrying.",
          )
        } else if (
          reason instanceof HttpError
          && reason.code === "stale_turn"
        ) {
          setError(
            "That turn has ended or changed. Your message was kept; review it before sending again.",
          )
        } else {
          setError(reason instanceof Error ? reason.message : "Request failed")
        }
      }
    } finally {
      steerPending.current = false
      setSteering(false)
    }
  }

  async function signOut() {
    if (
      !window.confirm(
        "Sign out of Remote on all devices? Running tasks will continue.",
      )
    )
      return
    if (await action("logout-all", {})) resetSession()
  }

  if (!authenticated) {
    return (
      <main className="login-screen">
        <div className="login-card">
          <Brand />
          <div className="login-intro">
            <h1>Connect to your workspace</h1>
            <p>Sign in with the remote password configured on your computer.</p>
          </div>
          {session === null ?
            <p role="status">Connecting…</p>
          : <form onSubmit={(event) => void login(event)}>
              <label htmlFor="password">Remote password</label>
              <input
                id="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={working}
              />
              <button className="primary" disabled={working || !password}>
                Sign in
              </button>
            </form>
          }
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <small className="privacy-note">
            <Icon name="lock" /> Private access · Your computer runs Codex
          </small>
        </div>
      </main>
    )
  }

  return (
    <div className="shell">
      <header className="topbar">
        <button
          type="button"
          className="icon-button mobile-only menu-toggle"
          onClick={() => setShowThreads(!showThreads)}
          aria-label={showThreads ? "Close" : "Sessions"}
          aria-expanded={showThreads}
          aria-controls="threads-panel"
        >
          <Icon name={showThreads ? "close" : "menu"} />
        </button>
        <div className="header-title">
          <p className="eyebrow">
            {active ?
              (state?.projects.find((item) => item.id === active.projectId)
                ?.name ?? "Workspace")
            : "Workspace"}
          </p>
          <h1>{active?.title || "Your conversations"}</h1>
        </div>
        {state?.busy && (
          <span className="badge" role="status">
            Running
          </span>
        )}
        <div className="connection" role="status">
          <span className={live ? "dot online" : "dot"} />
          <span>{live ? "Connected" : "Reconnecting"}</span>
        </div>
      </header>
      {showThreads && (
        <button
          type="button"
          aria-label="Dismiss sessions"
          className="drawer-scrim mobile-only"
          onClick={() => setShowThreads(false)}
        />
      )}
      <aside
        id="threads-panel"
        className={"sidebar" + (showThreads ? " open" : "")}
      >
        <div className="sidebar-brand">
          <Brand />
        </div>
        <section className="project-picker">
          <h2>Workspace</h2>
          <label className="sr-only" htmlFor="project">
            Project
          </label>
          <div className="project-select">
            <Icon name="folder" />
            <select
              id="project"
              value={selectedProject}
              onChange={(event) => {
                setHistoryProjectId(null)
                setProject(event.target.value)
              }}
              disabled={!canNavigate}
            >
              {!state?.projects.length && <option value="">No projects</option>}
              {state?.projects.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </div>
          <button
            className="new-thread"
            ref={newThreadButton}
            disabled={!selectedProject || !canNavigate}
            onClick={() => {
              if (
                hasDraft
                && !window.confirm(
                  "Start a new conversation and discard your draft?",
                )
              )
                return
              void action("threads", { projectId: selectedProject }).then(
                (ok) => {
                  if (ok) setShowThreads(false)
                },
              )
            }}
          >
            <Icon name="plus" />
            New conversation
          </button>
          <button
            type="button"
            className="history-entry-button"
            ref={historyButton}
            disabled={!selectedProject || !canNavigate}
            onClick={() => setHistoryProjectId(selectedProject)}
          >
            <Icon name="history" />
            History
          </button>
        </section>
        <section className="thread-list">
          <h2 className="recent-heading">
            Recent conversations
            {!!state?.runningCount && (
              <span>
                {state.runningCount}/{state.maxActiveThreads} running
              </span>
            )}
          </h2>
          {state?.threads.length === 0 && (
            <p className="muted">No conversations yet.</p>
          )}
          {state?.threads.map((thread) => (
            <div className="thread-row" key={thread.id}>
              <button
                className={
                  thread.id === active?.id ? "thread selected" : "thread"
                }
                aria-current={thread.id === active?.id ? "true" : undefined}
                disabled={!canNavigate}
                onClick={() => {
                  if (thread.id === active?.id) {
                    setShowThreads(false)
                    return
                  }
                  if (
                    hasDraft
                    && !window.confirm(
                      "Switch conversations and discard your draft?",
                    )
                  )
                    return
                  keepBottom.current = true
                  void action("threads/select", { threadId: thread.id }).then(
                    (ok) => {
                      if (ok) setShowThreads(false)
                    },
                  )
                }}
              >
                <Icon name="chat" />
                <span className="thread-name">
                  <strong>{thread.title || "New conversation"}</strong>
                  <small className="thread-meta">
                    <span>
                      {
                        state.projects.find(
                          (item) => item.id === thread.projectId,
                        )?.name
                      }
                    </span>
                    {thread.approvalCount ?
                      <span className="thread-approval">
                        {thread.approvalCount} approval
                        {thread.approvalCount > 1 ? "s" : ""}
                      </span>
                    : thread.busy && (
                        <span className="thread-running">Running</span>
                      )
                    }
                  </small>
                </span>
              </button>
              <button
                type="button"
                className="archive-thread"
                aria-label={`Archive ${thread.title || "New conversation"}`}
                disabled={!canNavigate || thread.busy}
                onClick={(event) => {
                  archiveTrigger.current = event.currentTarget
                  setArchiveTarget({
                    id: thread.id,
                    title: thread.title || "New conversation",
                  })
                }}
              >
                <Icon name="archive" />
              </button>
            </div>
          ))}
        </section>
        <section className="account">
          <button disabled={working} onClick={() => void signOut()}>
            <Icon name="logout" /> Sign out
          </button>
        </section>
      </aside>
      <main
        className={
          "workspace"
          + (active && state?.subagents?.length ? " has-subagents" : "")
        }
      >
        {active && !!state?.subagents?.length && (
          <SubagentPanel
            key={active.id}
            agents={state.subagents}
            disabled={!live}
            onSelect={(agent, trigger) => {
              subagentTrigger.current = trigger
              setSelectedSubagent({
                parentThreadId: active.id,
                childId: agent.id,
              })
            }}
          />
        )}
        <div
          className="conversation"
          ref={conversation}
          onScroll={(event) => {
            const node = event.currentTarget
            keepBottom.current =
              node.scrollHeight - node.scrollTop - node.clientHeight < 100
          }}
        >
          {!active && (
            <div className="empty">
              <div className="empty-icon">
                <Icon name="terminal" />
              </div>
              <h2>
                {state ? "Your workspace, anywhere." : "Connecting to Codex…"}
              </h2>
              <p>
                {state ?
                  "Start a new conversation or pick up where you left off."
                : "Waiting for the workspace to connect."}
              </p>
              {state && (
                <button
                  className="primary mobile-only"
                  onClick={() => setShowThreads(true)}
                >
                  Choose a session
                </button>
              )}
            </div>
          )}
          {active && state?.messages.length === 0 && (
            <div className="empty">
              <div className="empty-icon">
                <Icon name="terminal" />
              </div>
              <h2>What are we working on?</h2>
              <p>Send your first message to Codex.</p>
            </div>
          )}
          {active
            && state?.messages.map((message) =>
              message.role === "status" && message.text === "Thought" ?
                <ThoughtMarker key={message.id} />
              : <article className={"message " + message.role} key={message.id}>
                  {message.role !== "user" && (
                    <div className="message-label">
                      <Icon
                        name={
                          message.role === "assistant" ? "terminal"
                          : message.role === "tool" ?
                            "command"
                          : "status"
                        }
                      />
                      {
                        {
                          user: "You",
                          assistant: "Codex",
                          tool: "Tool activity",
                          status: "Status",
                        }[message.role]
                      }
                    </div>
                  )}
                  <div className="message-content">
                    {message.role === "assistant" ?
                      <MessageText text={message.text} />
                    : message.text}
                  </div>
                </article>,
            )}
          {state?.approvals
            .filter((item) => item.threadId === active?.id)
            .map((item) =>
              item.questions ?
                <Questions
                  key={item.id}
                  questions={item.questions}
                  disabled={!canWrite}
                  onAnswer={(answers) =>
                    void action("answers", {
                      threadId: item.threadId,
                      approvalId: item.id,
                      answers,
                    })
                  }
                />
              : <section className="approval" key={item.id}>
                  <div className="approval-heading">
                    <Icon name="lock" /> <h2>Approval required</h2>
                  </div>
                  <p>{item.kind}</p>
                  <pre>{item.description}</pre>
                  <div className="actions">
                    <button
                      disabled={!canWrite}
                      className="primary"
                      onClick={() =>
                        void action("approval", {
                          threadId: item.threadId,
                          approvalId: item.id,
                          decision: "accept",
                        })
                      }
                    >
                      Allow once
                    </button>
                    <button
                      disabled={!canWrite}
                      onClick={() =>
                        void action("approval", {
                          threadId: item.threadId,
                          approvalId: item.id,
                          decision: "decline",
                        })
                      }
                    >
                      Decline
                    </button>
                  </div>
                </section>,
            )}
          {activity && <ActivityIndicator activity={activity} />}
        </div>
        <div className="compose">
          {(error || state?.error) && (
            <p role="alert" className="error">
              {error || state?.error}
            </p>
          )}
          {!live && (
            <p role="status" className="connection-warning">
              Connection lost. Running tasks continue; controls are unavailable
              until reconnect.
            </p>
          )}
          <form onSubmit={(event) => void send(event)}>
            <input
              ref={imageInput}
              hidden
              type="file"
              multiple
              accept={imageTypes.join(",")}
              aria-label="Choose images"
              disabled={!canSwitch}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? [])
                event.currentTarget.value = ""
                void attach(files)
              }}
            />
            {(images.length > 0 || reading) && (
              <div className="attachments">
                {images.map((url, i) => (
                  <button
                    type="button"
                    key={i}
                    disabled={working}
                    aria-label={`Remove image ${i + 1}`}
                    onClick={() =>
                      setImages((list) =>
                        list.filter((_, index) => index !== i),
                      )
                    }
                  >
                    <img src={url} alt={`Attachment ${i + 1}`} />
                    <Icon name="close" />
                  </button>
                ))}
                {reading && <span role="status">Reading images…</span>}
              </div>
            )}
            {images.length > 0 && selectedModel?.images === false && (
              <p className="error">
                Select an image-capable model or remove the images.
              </p>
            )}
            {state?.busy && (images.length > 0 || reading) && (
              <p className="connection-warning">
                Steering accepts text only. Remove attachments to steer, or keep
                them for your next message.
              </p>
            )}
            <textarea
              aria-label="Message to Codex"
              placeholder={
                active ?
                  state?.busy ?
                    "Send to current turn…"
                  : "Message Codex…"
                : "Choose a conversation first"
              }
              disabled={
                !active
                || working
                || steering
                || !live
                || (state?.busy && !state.activeTurnId)
              }
              value={draft}
              maxLength={32768}
              rows={2}
              enterKeyHint="send"
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files)
                if (!files.length) return
                event.preventDefault()
                if (state?.busy) {
                  setError(
                    "Steering accepts text only. Attach images after the current turn ends.",
                  )
                  return
                }
                void attach(files)
              }}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => {
                composing.current = false
              }}
              onCompositionStart={() => {
                composing.current = true
              }}
              onCompositionEnd={() => {
                composing.current = false
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter"
                  || event.shiftKey
                  || composing.current
                  || event.nativeEvent.isComposing
                  || event.nativeEvent.keyCode === 229
                )
                  return
                event.preventDefault()
                if (
                  !event.repeat
                  && active
                  && ((canSend && canSwitch) || canSteer)
                  && !actionPending.current
                ) {
                  event.currentTarget.form?.requestSubmit()
                }
              }}
            />
            <div className="compose-controls">
              <div className="options">
                <details
                  className="composer-tools"
                  ref={tools}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.currentTarget.open = false
                      event.currentTarget.querySelector("summary")?.focus()
                    }
                  }}
                >
                  <summary
                    aria-label="Conversation tools"
                    title="Conversation tools"
                  >
                    <Icon name="plus" />
                  </summary>
                  <div
                    className="select-menu"
                    onClick={() => {
                      if (tools.current) tools.current.open = false
                    }}
                  >
                    <button
                      type="button"
                      disabled={
                        !active
                        || !canSwitch
                        || reading
                        || selectedModel?.images === false
                        || images.length >= maxImages
                      }
                      onClick={() => imageInput.current?.click()}
                    >
                      <Icon name="image" />
                      Add images
                    </button>
                    <button
                      type="button"
                      aria-pressed={plan}
                      disabled={!active || !canSwitch}
                      onClick={() => setPlan(!plan)}
                    >
                      <Icon name="plan" />
                      Plan mode{plan && <Icon name="check" />}
                    </button>
                    <button
                      type="button"
                      aria-pressed={fast}
                      disabled={
                        !active || !canSwitch || (!fast && !selectedModel?.fast)
                      }
                      onClick={() => setFast(!fast)}
                    >
                      <Icon name="fast" />
                      Fast mode
                      {fast ?
                        <Icon name="check" />
                      : !selectedModel?.fast && <small>Unavailable</small>}
                    </button>
                    <button
                      type="button"
                      disabled={!active || !!state?.draft || !canSwitch}
                      onClick={() => {
                        if (active)
                          void action("compact", { threadId: active.id })
                      }}
                    >
                      <Icon name="compact" />
                      Compact context
                    </button>
                  </div>
                </details>
                <CompactSelect
                  label="Model"
                  value={model}
                  disabled={!canSwitch}
                  choices={[
                    { value: "", label: state?.activeModel || "Default model" },
                    ...(state?.models
                      .filter((item) => item.id !== state.activeModel)
                      .map((item) => ({
                        value: item.id,
                        label: item.name,
                      })) ?? []),
                  ]}
                  onChange={(value) => {
                    setModel(value)
                    setEffort("")
                    if (
                      !state?.models.find(
                        (m) => m.id === (value || state.activeModel),
                      )?.fast
                    )
                      setFast(state?.fast ? false : undefined)
                  }}
                />
                {selectedModel && selectedModel.efforts.length > 0 && (
                  <CompactSelect
                    label="Reasoning"
                    value={selectedEffort}
                    disabled={!canSwitch}
                    choices={[
                      {
                        value: "",
                        label: (!model && state?.activeEffort) || "Default",
                      },
                      ...selectedModel.efforts
                        .filter(
                          (value) => model || value !== state?.activeEffort,
                        )
                        .map((value) => ({
                          value,
                          label: value,
                        })),
                    ]}
                    onChange={setEffort}
                  />
                )}
              </div>
              <div className="turn-actions">
                {state?.busy && state.activeThreadId && (
                  <button
                    type="button"
                    className="send-action stop-action"
                    aria-label="Stop"
                    title="Stop"
                    disabled={!canWrite || !stopTurnId}
                    onClick={() => {
                      if (stopTurnId)
                        void action("interrupt", {
                          threadId: state.activeThreadId,
                          expectedTurnId: stopTurnId,
                        })
                    }}
                  >
                    <Icon name="stop" />
                  </button>
                )}
                <button
                  className="send-action primary"
                  aria-label={state?.busy ? "Send to current turn" : "Send"}
                  title={state?.busy ? "Send to current turn" : "Send"}
                  disabled={
                    state?.busy ? !canSteer : !active || !canSend || !canSwitch
                  }
                >
                  <Icon name="send" />
                </button>
              </div>
            </div>
          </form>
          <div className="composer-footer">
            <div className="mode-badges">
              {plan && (
                <button
                  type="button"
                  disabled={!canSwitch}
                  onClick={() => setPlan(false)}
                  aria-label="Turn off Plan mode"
                >
                  <Icon name="plan" />
                  Plan <Icon name="close" />
                </button>
              )}
              {fast && (
                <button
                  type="button"
                  disabled={!canSwitch}
                  onClick={() => setFast(false)}
                  aria-label="Turn off Fast mode"
                >
                  <Icon name="fast" />
                  Fast <Icon name="close" />
                </button>
              )}
            </div>
            <span className="composer-hint">
              Enter to send · Shift+Enter for a new line
            </span>
            {active && state?.contextUsage && (
              <ContextUsage usage={state.contextUsage} />
            )}
          </div>
        </div>
      </main>
      {historyProject && live && session?.csrf && (
        <HistoryDialog
          key={historyProject.id}
          project={historyProject}
          csrf={session.csrf}
          disabled={!canNavigate}
          discardsDraft={hasDraft}
          onUnauthorized={resetSession}
          onResume={(threadId, onError) =>
            action(
              "history/resume",
              { projectId: historyProject.id, threadId },
              onError,
            )
          }
          onClose={(resumed) => {
            setHistoryProjectId(null)
            if (resumed) {
              setShowThreads(false)
              keepBottom.current = true
            } else {
              requestAnimationFrame(() => historyButton.current?.focus())
            }
          }}
        />
      )}
      {activeChild && selectedSubagent && live && session?.csrf && (
        <SubagentDetails
          key={selectedSubagent.parentThreadId + ":" + activeChild.id}
          parentThreadId={selectedSubagent.parentThreadId}
          agent={activeChild}
          parentBusy={state?.busy ?? false}
          csrf={session.csrf}
          onUnauthorized={resetSession}
          onClose={closeSubagent}
        />
      )}
      {archiveTarget && (
        <ArchiveDialog
          title={archiveTarget.title}
          discardsDraft={archiveTarget.id === active?.id && hasDraft}
          disabled={
            !canNavigate
            || !state?.threads.some(
              (thread) => thread.id === archiveTarget.id && !thread.busy,
            )
          }
          onConfirm={(onError) =>
            action("threads/archive", { threadId: archiveTarget.id }, onError)
          }
          onClose={(archived) => {
            setArchiveTarget(null)
            requestAnimationFrame(() => {
              const trigger = archiveTrigger.current
              const target =
                !archived && trigger?.isConnected ?
                  trigger
                : newThreadButton.current
              target?.focus()
            })
          }}
        />
      )}
    </div>
  )
}

const agentStatusLabels: Record<SubagentStatus, string> = {
  unknown: "Unknown",
  pendingInit: "Starting",
  running: "Running",
  interrupted: "Interrupted",
  completed: "Completed",
  errored: "Failed",
  shutdown: "Shutdown",
  notFound: "Not found",
}

const compactTokens = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
})
const exactTokens = new Intl.NumberFormat("en-US")

function ContextUsage({
  usage,
}: {
  usage: NonNullable<Snapshot["contextUsage"]>
}) {
  const { usedTokens, windowTokens } = usage
  const exact =
    windowTokens === null ?
      `Context: ${exactTokens.format(usedTokens)} tokens. Context window not reported by Codex.`
    : `Context: ${exactTokens.format(usedTokens)} of ${exactTokens.format(windowTokens)} tokens, as reported by Codex.`
  return (
    <span className="context-usage" title={exact}>
      <span aria-hidden="true">
        Context {compactTokens.format(usedTokens)}
        {windowTokens !== null && ` / ${compactTokens.format(windowTokens)}`}
      </span>
      <span className="sr-only">{exact}</span>
    </span>
  )
}

function SubagentPanel({
  agents,
  onSelect,
  disabled,
}: {
  agents: Subagent[]
  disabled: boolean
  onSelect: (agent: Subagent, trigger: HTMLButtonElement) => void
}) {
  const running = agents.filter((agent) => agent.status === "running").length
  const starting = agents.filter(
    (agent) => agent.status === "pendingInit",
  ).length
  const failed = agents.filter((agent) => agent.status === "errored").length
  const statusOrder: Record<SubagentStatus, number> = {
    running: 0,
    pendingInit: 1,
    errored: 2,
    interrupted: 3,
    unknown: 4,
    notFound: 5,
    shutdown: 6,
    completed: 7,
  }
  const ordered = [...agents].sort(
    (left, right) =>
      statusOrder[left.status] - statusOrder[right.status]
      || left.name.localeCompare(right.name),
  )
  return (
    <section className="subagents-panel" aria-label="Subagents">
      <details className="subagents-card">
        <summary>
          <Icon name="agents" />
          <strong>Subagents</strong>
          <span className="subagent-count" role="status">
            {running > 0 && (
              <span className="agent-count-running">
                <span className="dot online" />
                {running} running
              </span>
            )}
            {starting > 0 && <span>{starting} starting</span>}
            {failed > 0 && (
              <span className="agent-count-failed">{failed} failed</span>
            )}
            <span>{agents.length} total</span>
          </span>
          <Icon name="chevron" />
        </summary>
        <ul className="subagent-list">
          {ordered.map((agent) => (
            <li key={agent.id} className="subagent-row">
              <button
                type="button"
                className="subagent-row-button"
                disabled={disabled}
                aria-label={`Read ${agent.name} details`}
                onClick={(event) => onSelect(agent, event.currentTarget)}
              >
                <div className="subagent-row-title">
                  <span className="subagent-avatar">
                    <Icon name="terminal" />
                  </span>
                  <strong className="subagent-name" title={agent.name}>
                    {agent.name}
                  </strong>
                  <span className={"agent-status " + agent.status}>
                    {agentStatusLabels[agent.status]}
                  </span>
                  <Icon name="chevron-right" />
                </div>
                {(agent.model || agent.effort) && (
                  <p
                    className="subagent-meta"
                    title="Model and reasoning effort reported by Codex (requested in v1, resolved in v2)"
                  >
                    {[agent.model, agent.effort].filter(Boolean).join(" · ")}
                  </p>
                )}
                {agent.prompt && (
                  <p className="subagent-assignment">{agent.prompt}</p>
                )}
              </button>
            </li>
          ))}
        </ul>
      </details>
    </section>
  )
}

const detailUnavailableText: Record<
  NonNullable<SubagentDetail["reason"]>,
  string
> = {
  history_unavailable: "Codex has no readable history for this subagent yet.",
  metadata_unavailable: "Codex could not verify this subagent's metadata.",
  read_timeout: "Codex did not respond in time. Try again.",
  history_too_large: "The recent history exceeds the read-only display limit.",
}

function SubagentDetails({
  parentThreadId,
  agent,
  parentBusy,
  csrf,
  onClose,
  onUnauthorized,
}: {
  parentThreadId: string
  agent: Subagent
  parentBusy: boolean
  csrf: string
  onClose: () => void
  onUnauthorized: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const [detail, setDetail] = useState<SubagentDetail | null>(null)
  const [overlay, setOverlay] = useState<SubagentLiveItem[]>([])
  const [nativeLive, setNativeLive] = useState(false)
  const [childActivity, setChildActivity] =
    useState<VisibleTurnActivity | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [fetching, setFetching] = useState(true)
  const monitor = useRef({ status: agent.status, parentBusy })
  const runtime = useRef<{
    retry: () => void
    statusChanged: (previous: {
      status: SubagentStatus
      parentBusy: boolean
    }) => void
  } | null>(null)
  const titleId = useId()
  const childId = agent.id

  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    backButton.current?.focus()
    return () => {
      if (node?.open) node.close()
    }
  }, [])

  useEffect(() => {
    const previous = monitor.current
    monitor.current = { status: agent.status, parentBusy }
    runtime.current?.statusChanged(previous)
  }, [agent.status, parentBusy])

  useEffect(() => {
    let disposed = false
    let source: EventSource | null = null
    let awaitingInitial = false
    let connectedLive = false
    let initialReceived = false
    let initialTimer: ReturnType<typeof setTimeout> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight: AbortController | null = null
    let forcedRead = false
    let seenRevision = -1
    let seenSettled = 0
    let liveItems: SubagentLiveItem[] = []
    const covered = new Map<string, number>()

    const active = () => {
      const { status, parentBusy } = monitor.current
      return (
        parentBusy
        || status === "running"
        || status === "pendingInit"
        || status === "unknown"
      )
    }
    const visible = () => !disposed && !document.hidden
    const stopTimer = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    }
    const closeStream = () => {
      if (initialTimer !== undefined) clearTimeout(initialTimer)
      initialTimer = undefined
      source?.close()
      source = null
      awaitingInitial = false
      connectedLive = false
      setNativeLive(false)
      setChildActivity(null)
    }
    const invalidate = () => {
      disposed = true
      stopTimer()
      closeStream()
      inFlight?.abort()
      setDetail(null)
      setOverlay([])
      onClose()
    }
    const resetOverlay = () => {
      seenRevision = -1
      seenSettled = 0
      covered.clear()
      liveItems = []
      setOverlay([])
      setChildActivity(null)
    }
    const publishOverlay = () => {
      setOverlay(
        liveItems.filter(
          (item) => item.revision > (covered.get(item.id) ?? -1),
        ),
      )
    }
    const validDetail = (result: SubagentDetail) =>
      result?.parentThreadId === parentThreadId && result.agent?.id === childId

    function queueRead(delay = 4000, force = false) {
      if (force) forcedRead = true
      if (!visible() || awaitingInitial || inFlight) return
      if (!forcedRead && (connectedLive || !active())) return
      stopTimer()
      timer = setTimeout(() => {
        timer = undefined
        void read()
      }, delay)
    }

    async function read() {
      if (!visible() || awaitingInitial || inFlight) return
      if (!forcedRead && (connectedLive || !active())) return
      const controller = new AbortController()
      inFlight = controller
      const mustRead = forcedRead
      const watermark = seenRevision
      forcedRead = false
      let delayed = false
      setFetching(true)
      try {
        const result = await api<SubagentDetail>(
          "subagents/read",
          { parentThreadId, childId },
          csrf,
          controller.signal,
        )
        if (!visible() || controller.signal.aborted) return
        if (!validDetail(result)) {
          invalidate()
          return
        }
        initialReceived = true
        setDetail(result)
        setError("")
        if (!result.available) {
          closeStream()
          resetOverlay()
          delayed = true
        } else {
          for (const item of replayedItems(result, liveItems, watermark))
            covered.set(item.id, item.revision)
          while (covered.size > 256) {
            const oldest = covered.keys().next().value
            if (oldest === undefined) break
            covered.delete(oldest)
          }
          publishOverlay()
        }
      } catch (reason: unknown) {
        if (!visible() || controller.signal.aborted) return
        if (reason instanceof HttpError && reason.status === 401) {
          disposed = true
          stopTimer()
          closeStream()
          setDetail(null)
          setOverlay([])
          onUnauthorized()
        } else if (
          reason instanceof HttpError
          && reason.status === 409
          && reason.code === "busy"
        ) {
          // Aborting a browser read cannot cancel an already-started native
          // read. Busy is temporary, never proof of revoked authorization.
          forcedRead ||= mustRead || active()
          delayed = true
          setError("History read is busy. Retrying shortly.")
        } else if (
          reason instanceof HttpError
          && [403, 404, 409].includes(reason.status)
        ) {
          invalidate()
        } else {
          setError("Unable to refresh subagent details. Try again.")
          delayed = true
        }
      } finally {
        if (inFlight === controller) {
          inFlight = null
          if (visible() && !controller.signal.aborted) {
            setLoading(false)
            setFetching(false)
            if (forcedRead) queueRead(delayed ? 4000 : 0)
            else if (!source && active() && !delayed) connect()
            else queueRead(4000)
          }
        }
      }
    }

    function connect() {
      if (!visible() || source || inFlight) return
      stopTimer()
      resetOverlay()
      const address =
        "/api/subagents/events?"
        + new URLSearchParams({ parentThreadId, childId }).toString()
      const stream = new EventSource(address)
      source = stream
      awaitingInitial = true
      connectedLive = false
      setFetching(true)
      const current = () => visible() && source === stream
      const fallback = () => {
        if (!current()) return
        closeStream()
        // EventSource hides HTTP status; a bounded POST can distinguish a
        // transient busy read from revoked authentication or project scope.
        queueRead(initialReceived ? 4000 : 0, true)
      }
      initialTimer = setTimeout(fallback, 7000)
      stream.addEventListener("detail", (event: MessageEvent<string>) => {
        if (!current()) return
        try {
          const result = JSON.parse(event.data) as SubagentDetail
          if (!validDetail(result)) {
            invalidate()
            return
          }
          if (initialTimer !== undefined) clearTimeout(initialTimer)
          initialTimer = undefined
          awaitingInitial = false
          initialReceived = true
          resetOverlay()
          setDetail(result)
          setError("")
          setLoading(false)
          setFetching(false)
          if (!result.available) {
            closeStream()
            queueRead(4000)
          } else if (forcedRead) queueRead(0)
          else queueRead(4000)
        } catch {
          fallback()
        }
      })
      stream.addEventListener("activity", (event: MessageEvent<string>) => {
        if (!current()) return
        try {
          const update = JSON.parse(event.data) as SubagentLiveUpdate
          if (
            update.parentThreadId !== parentThreadId
            || update.childId !== childId
          ) {
            invalidate()
            return
          }
          if (update.revision <= seenRevision) return
          seenRevision = update.revision
          liveItems = update.items
          // Only the verified live child feed may report a transient phase.
          // A settled or absent phase clears the indicator.
          setChildActivity(turnActivity(update.activity))
          publishOverlay()
          // The revision-zero initial snapshot is only a baseline; a nonzero
          // revision is evidence of an observed native event, not a timer.
          if (update.revision > 0) {
            connectedLive = true
            setNativeLive(true)
            if (!forcedRead) stopTimer()
          }
          if (update.settled > seenSettled) {
            seenSettled = update.settled
            queueRead(0, true)
          }
        } catch {
          fallback()
        }
      })
      stream.addEventListener("closed", () => {
        if (current()) invalidate()
      })
      stream.onerror = fallback
    }

    runtime.current = {
      retry: () => queueRead(0, true),
      statusChanged: (previous) => {
        const next = monitor.current
        const terminal = !["running", "pendingInit", "unknown"].includes(
          next.status,
        )
        if (
          (next.status !== previous.status && terminal)
          || (previous.parentBusy && !next.parentBusy)
        ) {
          if (next.status !== previous.status && terminal)
            setChildActivity(null)
          queueRead(0, true)
        } else if (!connectedLive && active()) queueRead(4000)
      },
    }
    const visibilityChanged = () => {
      if (document.hidden) {
        stopTimer()
        closeStream()
        inFlight?.abort()
        inFlight = null
        setFetching(false)
      } else if (!disposed) connect()
    }
    document.addEventListener("visibilitychange", visibilityChanged)
    connect()
    return () => {
      disposed = true
      document.removeEventListener("visibilitychange", visibilityChanged)
      runtime.current = null
      stopTimer()
      closeStream()
      inFlight?.abort()
      inFlight = null
    }
  }, [parentThreadId, childId, csrf, onClose, onUnauthorized])

  const rendered = new Map(
    (detail?.available ? detail.messages : []).map((item) => [item.id, item]),
  )
  for (const item of overlay) {
    const saved = rendered.get(item.id)
    const text =
      item.role === "tool" && item.complete && saved?.role === "tool" ?
        mergeToolMetrics(item.text, saved.text)
      : item.text
    rendered.set(item.id, {
      id: item.id,
      role: item.role,
      text: item.partial ? "… " + text : text,
    })
  }
  const messages = [...rendered.values()]

  return (
    <dialog
      className="subagent-detail-dialog"
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.currentTarget === event.target) onClose()
      }}
    >
      <div className="subagent-detail-content">
        <header className="subagent-detail-header">
          <button
            type="button"
            className="icon-button"
            ref={backButton}
            aria-label="Back to Subagents"
            onClick={onClose}
          >
            <Icon name="back" />
          </button>
          <div>
            <p className="eyebrow">Subagent · Read only</p>
            <h2 id={titleId}>{agent.name}</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close subagent details"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="subagent-detail-scroll">
          <section className="subagent-detail-meta">
            <span className={"agent-status " + agent.status}>
              {agentStatusLabels[agent.status]}
            </span>
            {(agent.model || agent.effort) && (
              <p
                className="detail-model"
                title="Model and reasoning effort reported by Codex (requested in v1, resolved in v2)"
              >
                {[agent.model, agent.effort].filter(Boolean).join(" · ")}
              </p>
            )}
            {agent.prompt && (
              <div className="detail-assignment">
                <strong>Assignment</strong>
                <p>{agent.prompt}</p>
              </div>
            )}
          </section>
          <h3 className="subagent-detail-label">
            Recent read-only history{" "}
            {nativeLive && (
              <span className="subagent-live-indicator">
                <span className="dot online" />
                Live activity
              </span>
            )}
          </h3>
          {loading && (
            <p className="detail-placeholder" role="status">
              Loading subagent history…
            </p>
          )}
          {error && (
            <div className="detail-notice" role="alert">
              <p>{error}</p>
              <button
                type="button"
                disabled={fetching}
                onClick={() => runtime.current?.retry()}
              >
                Retry
              </button>
            </div>
          )}
          {!loading && detail && !detail.available && (
            <div className="detail-notice">
              <p>
                {detail.reason ?
                  detailUnavailableText[detail.reason]
                : "Subagent history is unavailable."}
              </p>
              <button
                type="button"
                disabled={fetching}
                onClick={() => runtime.current?.retry()}
              >
                Retry
              </button>
            </div>
          )}
          {!loading && detail?.available && messages.length === 0 && (
            <p className="detail-placeholder">No activity reported yet.</p>
          )}
          {messages.map((message) =>
            message.role === "status" && message.text === "Thought" ?
              <ThoughtMarker key={message.id} detail />
            : <article
                key={message.id}
                className={"message detail-message " + message.role}
              >
                <div className="message-label">
                  <Icon
                    name={
                      message.role === "tool" ? "command"
                      : message.role === "status" ?
                        "status"
                      : "terminal"
                    }
                  />
                  {
                    {
                      user: "Parent input",
                      assistant: "Subagent",
                      tool: "Tool activity",
                      status: "Status",
                    }[message.role]
                  }
                </div>
                <div className="message-content">
                  {message.role === "assistant" ?
                    <MessageText text={message.text} />
                  : message.text}
                </div>
              </article>,
          )}
          {childActivity && <ActivityIndicator activity={childActivity} />}
        </div>
        <footer className="subagent-detail-footer">
          <Icon name="lock" /> Read-only child activity · Your main conversation
          continues
        </footer>
      </div>
    </dialog>
  )
}

function HistoryDialog({
  project,
  csrf,
  disabled,
  discardsDraft,
  onUnauthorized,
  onResume,
  onClose,
}: {
  project: { id: string; name: string }
  csrf: string
  disabled: boolean
  discardsDraft: boolean
  onUnauthorized: () => void
  onResume: (
    threadId: string,
    onError: (message: string) => void,
  ) => Promise<boolean>
  onClose: (resumed: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<{ id: string; action: "view" | "resume" } | null>(
    null,
  )
  const pageRequest = useRef<AbortController | null>(null)
  const resumePending = useRef(false)
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [resumeError, setResumeError] = useState("")
  const [selected, setSelected] = useState<HistoryEntry | null>(null)
  const [viewing, setViewing] = useState<HistoryEntry | null>(null)
  const titleId = useId()
  const projectId = project.id

  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    closeButton.current?.focus()
    return () => {
      if (node?.open) node.close()
    }
  }, [])

  const listPage = useCallback(
    async (next?: string) => {
      if (pageRequest.current || resumePending.current) return
      const controller = new AbortController()
      pageRequest.current = controller
      setLoading(true)
      setError("")
      try {
        const result = await api<HistoryPage>(
          "history/list",
          { projectId, ...(next && { cursor: next }) },
          csrf,
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (result.entries.some((entry) => entry.projectId !== projectId)) {
          throw new Error("History project mismatch")
        }
        setEntries((previous) =>
          next ?
            Array.from(
              new Map(
                [...previous, ...result.entries].map((entry) => [
                  entry.id,
                  entry,
                ]),
              ).values(),
            )
          : result.entries,
        )
        setCursor(result.nextCursor)
      } catch (reason: unknown) {
        if (controller.signal.aborted) return
        setEntries([])
        setCursor(null)
        setSelected(null)
        setViewing(null)
        if (reason instanceof HttpError && reason.status === 401)
          onUnauthorized()
        else
          setError(
            reason instanceof HttpError ?
              reason.message
            : "Unable to load history. Try again.",
          )
      } finally {
        if (pageRequest.current === controller) {
          pageRequest.current = null
          setLoading(false)
        }
      }
    },
    [projectId, csrf, onUnauthorized],
  )

  useEffect(() => {
    void listPage()
    return () => {
      pageRequest.current?.abort()
      pageRequest.current = null
    }
  }, [listPage])

  useEffect(() => {
    if (selected) cancelButton.current?.focus()
  }, [selected])

  function backToList() {
    if (resumePending.current) return
    setSelected(null)
    setViewing(null)
    setResumeError("")
    requestAnimationFrame(() => {
      const target = returnFocus.current
      const button =
        target
        && dialog.current?.querySelector<HTMLButtonElement>(
          `[data-history-id="${CSS.escape(target.id)}"][data-history-action="${target.action}"]`,
        )
      const focusTarget =
        button && !button.disabled ? button : closeButton.current
      focusTarget?.focus()
    })
  }

  const updateEntry = useCallback((entry: HistoryEntry) => {
    setEntries((previous) =>
      previous.map((item) => (item.id === entry.id ? entry : item)),
    )
  }, [])

  function dismiss() {
    if (resumePending.current) return
    onClose(false)
  }

  async function resume() {
    if (
      !selected
      || selected.status === "active"
      || disabled
      || loading
      || pageRequest.current
      || resumePending.current
    )
      return
    resumePending.current = true
    setPending(true)
    setResumeError("")
    const ok = await onResume(selected.id, setResumeError)
    resumePending.current = false
    setPending(false)
    if (ok) onClose(true)
  }

  return (
    <dialog
      ref={dialog}
      className="history-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        dismiss()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss()
      }}
    >
      <div className="history-dialog-content">
        <header className="history-header">
          <div className="history-icon">
            <Icon name="history" />
          </div>
          <div className="history-heading">
            <h2 id={titleId}>Codex History</h2>
            <p>{project.name}</p>
          </div>
          <button
            type="button"
            className="icon-button"
            ref={closeButton}
            aria-label="Close history"
            disabled={pending}
            onClick={dismiss}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="history-scroll">
          {viewing ?
            <HistoryPreview
              key={viewing.id}
              entry={viewing}
              projectId={projectId}
              csrf={csrf}
              disabled={disabled}
              onBack={backToList}
              onEntry={updateEntry}
              onUnauthorized={onUnauthorized}
            />
          : selected ?
            <section className="history-confirmation">
              <div className="history-selected-title">
                <Icon name="chat" />
                <strong>{selected.title}</strong>
              </div>
              <h3>Resume this conversation?</h3>
              <p>
                Stop any work on this conversation in Codex CLI or Desktop
                before continuing in Remote. Remote cannot detect every external
                active client.
              </p>
              {discardsDraft && (
                <p className="history-warning">
                  Resuming will discard your current unsent message.
                </p>
              )}
              {resumeError && (
                <p role="alert" className="history-error">
                  {resumeError}
                </p>
              )}
              <div className="history-actions">
                <button
                  type="button"
                  className="dialog-cancel"
                  ref={cancelButton}
                  disabled={pending}
                  onClick={backToList}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={disabled || pending}
                  onClick={() => void resume()}
                >
                  {pending ? "Resuming…" : "Resume conversation"}
                </button>
              </div>
            </section>
          : <>
              <p className="history-intro">
                View saved progress or resume a native Codex conversation in
                this project. Only resumed conversations appear in Recents.
                Reported activity may lag; stop external work before resuming.
              </p>
              {error && (
                <div className="history-notice" role="alert">
                  <p>{error}</p>
                  <button
                    type="button"
                    disabled={loading || disabled}
                    onClick={() => void listPage()}
                  >
                    Retry
                  </button>
                </div>
              )}
              {!loading && !error && entries.length === 0 && (
                <p className="history-empty">
                  No saved conversations found in this project.
                </p>
              )}
              <ul className="history-list">
                {entries.map((entry) => (
                  <li key={entry.id} className="history-row">
                    <div className="history-row-main">
                      <span className="history-row-title" title={entry.title}>
                        {entry.title}
                      </span>
                      <span className="history-row-meta">
                        {new Date(entry.updatedAt * 1000).toLocaleString(
                          undefined,
                          { dateStyle: "medium", timeStyle: "short" },
                        )}
                        {entry.status === "active" && (
                          <span className="history-reported-active">
                            {" "}
                            · Reported active
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="history-row-actions">
                      <button
                        type="button"
                        className="history-view"
                        aria-label={`View ${entry.title}`}
                        data-history-id={entry.id}
                        data-history-action="view"
                        disabled={disabled || loading}
                        onClick={() => {
                          returnFocus.current = { id: entry.id, action: "view" }
                          setViewing(entry)
                        }}
                      >
                        View
                      </button>
                      <button
                        type="button"
                        className="history-resume"
                        aria-label={`Resume ${entry.title}`}
                        title={
                          entry.status === "active" ?
                            "Codex reports active work"
                          : undefined
                        }
                        data-history-id={entry.id}
                        data-history-action="resume"
                        disabled={
                          disabled || loading || entry.status === "active"
                        }
                        onClick={() => {
                          returnFocus.current = {
                            id: entry.id,
                            action: "resume",
                          }
                          setSelected(entry)
                        }}
                      >
                        Resume <Icon name="chevron-right" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
              {loading && (
                <p className="history-loading" role="status">
                  Loading history…
                </p>
              )}
              {cursor && !loading && !error && (
                <button
                  type="button"
                  className="history-more"
                  disabled={disabled}
                  onClick={() => void listPage(cursor)}
                >
                  Load more
                </button>
              )}
            </>
          }
        </div>
        <footer className="history-footer">
          <Icon name="lock" /> Only conversations from the selected project are
          shown.
        </footer>
      </div>
    </dialog>
  )
}

function HistoryPreview({
  entry,
  projectId,
  csrf,
  disabled,
  onBack,
  onEntry,
  onUnauthorized,
}: {
  entry: HistoryEntry
  projectId: string
  csrf: string
  disabled: boolean
  onBack: () => void
  onEntry: (entry: HistoryEntry) => void
  onUnauthorized: () => void
}) {
  const [result, setResult] = useState<HistoryView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const request = useRef<AbortController | null>(null)
  const back = useRef<HTMLButtonElement>(null)
  const threadId = entry.id

  const refresh = useCallback(async () => {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    // Do not leave a possibly revoked or archived transcript visible during a
    // fresh read. A failed read must never restore the old contents.
    setResult(null)
    setLoading(true)
    setError("")
    try {
      const received = await api<HistoryView>(
        "history/view",
        { projectId, threadId },
        csrf,
        controller.signal,
      )
      if (controller.signal.aborted) return
      if (
        received.entry.id !== threadId
        || received.entry.projectId !== projectId
        || !Array.isArray(received.messages)
        || received.messages.some(
          (message) =>
            typeof message.id !== "string"
            || typeof message.text !== "string"
            || !["user", "assistant", "tool", "status"].includes(message.role),
        )
      )
        throw new Error("History view mismatch")
      setResult({
        entry: received.entry,
        messages: received.messages.slice(-50),
      })
      onEntry(received.entry)
    } catch (reason: unknown) {
      if (controller.signal.aborted) return
      if (reason instanceof HttpError && reason.status === 401) {
        onUnauthorized()
        return
      }
      setError(
        reason instanceof HttpError ?
          reason.message
        : "Unable to view history. Try refreshing.",
      )
    } finally {
      if (request.current === controller) {
        request.current = null
        setLoading(false)
      }
    }
  }, [csrf, projectId, threadId, onEntry, onUnauthorized])

  useEffect(() => {
    back.current?.focus()
    void refresh()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [refresh])

  return (
    <section className="history-preview" aria-label="Read-only conversation">
      <div className="history-preview-toolbar">
        <div className="history-preview-actions">
          <button
            type="button"
            className="history-view"
            ref={back}
            onClick={onBack}
          >
            <Icon name="back" /> Back to history
          </button>
          <button
            type="button"
            className="history-view"
            disabled={disabled || loading}
            onClick={() => void refresh()}
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        <h3>{result?.entry.title ?? entry.title}</h3>
        <p className="history-intro">
          Read-only · Latest saved progress may lag. Refresh manually to check
          for new messages. External running or completion status is not
          verified.
        </p>
      </div>
      {loading && (
        <p className="history-loading" role="status">
          Loading saved progress…
        </p>
      )}
      {error && (
        <div className="history-notice" role="alert">
          {error}
        </div>
      )}
      {result && result.messages.length === 0 && (
        <p className="history-empty">No saved messages to show.</p>
      )}
      {result?.messages.map((message) =>
        message.role === "status" && message.text === "Thought" ?
          <ThoughtMarker key={message.id} detail />
        : <article
            className={`message detail-message ${message.role}`}
            key={message.id}
          >
            <div className="message-label">
              {
                {
                  user: "User",
                  assistant: "Codex",
                  tool: "Tool activity",
                  status: "Status",
                }[message.role]
              }
            </div>
            <div className="message-content">
              {message.role === "assistant" ?
                <MessageText text={message.text} />
              : message.text}
            </div>
          </article>,
      )}
    </section>
  )
}

function ArchiveDialog({
  title,
  discardsDraft,
  disabled,
  onConfirm,
  onClose,
}: {
  title: string
  discardsDraft: boolean
  disabled: boolean
  onConfirm: (onError: (message: string) => void) => Promise<boolean>
  onClose: (archived: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const pendingRef = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const titleId = useId()
  const descriptionId = useId()

  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    cancelButton.current?.focus()
    return () => {
      if (node?.open) node.close()
    }
  }, [])

  function dismiss() {
    if (!pendingRef.current) onClose(false)
  }

  async function archive() {
    if (pendingRef.current || disabled) return
    pendingRef.current = true
    setPending(true)
    setError("")
    const ok = await onConfirm(setError)
    pendingRef.current = false
    setPending(false)
    if (ok) onClose(true)
    else requestAnimationFrame(() => cancelButton.current?.focus())
  }

  return (
    <dialog
      className="archive-dialog"
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault()
        dismiss()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss()
      }}
    >
      <div className="archive-dialog-content">
        <div className="archive-dialog-icon">
          <Icon name="archive" />
        </div>
        <h2 id={titleId}>Archive conversation?</h2>
        <p className="archive-item-title" title={title}>
          {title}
        </p>
        <p id={descriptionId}>
          Remove this conversation from Recents. Its history will remain in
          Codex.
        </p>
        {discardsDraft && (
          <p className="archive-draft-warning">
            Your unsent draft will be discarded.
          </p>
        )}
        {error && (
          <p role="alert" className="archive-dialog-error">
            {error}
          </p>
        )}
        <div className="archive-dialog-actions">
          <button
            type="button"
            className="dialog-cancel"
            ref={cancelButton}
            disabled={pending}
            onClick={dismiss}
          >
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            disabled={disabled || pending}
            onClick={() => void archive()}
          >
            {pending ? "Archiving…" : "Archive"}
          </button>
        </div>
      </div>
    </dialog>
  )
}

function CompactSelect({
  label,
  value,
  choices,
  disabled,
  onChange,
}: {
  label: "Model" | "Reasoning"
  value: string
  choices: { value: string; label: string }[]
  disabled: boolean
  onChange: (value: string) => void
}) {
  const id = useId()
  const container = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const selected = Math.max(
    0,
    choices.findIndex((choice) => choice.value === value),
  )
  const expanded = open && !disabled
  const activeIndex = Math.min(highlight, choices.length - 1)

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  useEffect(() => {
    if (!expanded) return
    const dismissOutside = (event: Event) => {
      if (
        event.target instanceof Node
        && !container.current?.contains(event.target)
      )
        setOpen(false)
    }
    document.addEventListener("pointerdown", dismissOutside)
    document.addEventListener("focusin", dismissOutside)
    return () => {
      document.removeEventListener("pointerdown", dismissOutside)
      document.removeEventListener("focusin", dismissOutside)
    }
  }, [expanded])

  useEffect(() => {
    if (expanded)
      list.current?.children
        .item(activeIndex)
        ?.scrollIntoView({ block: "nearest" })
  }, [expanded, activeIndex])

  function choose(index: number) {
    if (disabled || !choices[index]) return
    onChange(choices[index].value)
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <div className={"compact-select " + label.toLowerCase()} ref={container}>
      <button
        type="button"
        className="select-trigger"
        ref={trigger}
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        aria-activedescendant={expanded ? id + "-" + activeIndex : undefined}
        title={choices[selected]?.label}
        disabled={disabled}
        onClick={() => {
          setHighlight(selected)
          setOpen(!expanded)
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && expanded) {
            event.preventDefault()
            setOpen(false)
          } else if (event.key === "Tab") {
            setOpen(false)
          } else if (
            ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
          ) {
            event.preventDefault()
            if (!expanded)
              setHighlight(
                event.key === "End" ? choices.length - 1
                : event.key === "Home" ? 0
                : selected,
              )
            else if (event.key === "Home") setHighlight(0)
            else if (event.key === "End") setHighlight(choices.length - 1)
            else
              setHighlight(
                Math.min(
                  choices.length - 1,
                  Math.max(
                    0,
                    activeIndex + (event.key === "ArrowDown" ? 1 : -1),
                  ),
                ),
              )
            setOpen(true)
          } else if (expanded && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault()
            choose(activeIndex)
          }
        }}
      >
        <span>{choices[selected]?.label}</span>
        <Icon name="chevron" />
      </button>
      {expanded && (
        <div
          className="select-menu"
          id={id}
          ref={list}
          role="listbox"
          aria-label={label}
        >
          {choices.map((choice, index) => (
            <div
              id={id + "-" + index}
              key={choice.value}
              role="option"
              aria-selected={choice.value === value}
              className={
                "select-option" + (index === activeIndex ? " active" : "")
              }
              title={choice.label}
              onMouseMove={() => setHighlight(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(index)}
            >
              <span>{choice.label}</span>
              {choice.value === value && <Icon name="check" />}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function Questions({
  questions,
  disabled,
  onAnswer,
}: {
  questions: Question[]
  disabled: boolean
  onAnswer: (answers: string[]) => void
}) {
  const [answers, setAnswers] = useState<string[]>(() =>
    questions.map(() => ""),
  )
  function update(index: number, value: string) {
    setAnswers((list) => list.map((old, i) => (i === index ? value : old)))
  }
  return (
    <form
      className="approval questions"
      onSubmit={(event) => {
        event.preventDefault()
        if (!disabled) onAnswer(answers)
      }}
    >
      {questions.map((q, index) => (
        <fieldset key={q.id} disabled={disabled}>
          <legend>{q.question}</legend>
          {q.options.map((option, i) => (
            <label key={i}>
              <input
                type="radio"
                name={String(index)}
                checked={answers[index] === option.label}
                onChange={() => update(index, option.label)}
              />
              <span>
                {option.label}
                <small>{option.description}</small>
              </span>
            </label>
          ))}
          {(q.isOther || !q.options.length) && (
            <input
              aria-label={q.question}
              placeholder="Your answer"
              maxLength={4096}
              value={
                q.options.some((o) => o.label === answers[index]) ?
                  ""
                : answers[index]
              }
              onChange={(event) => update(index, event.target.value)}
            />
          )}
        </fieldset>
      ))}
      <button
        className="primary"
        disabled={disabled || answers.some((a) => !a.trim())}
      >
        Submit answers
      </button>
    </form>
  )
}

type IconName =
  | "image"
  | "plan"
  | "fast"
  | "compact"
  | "menu"
  | "close"
  | "folder"
  | "plus"
  | "chat"
  | "archive"
  | "logout"
  | "lock"
  | "terminal"
  | "command"
  | "status"
  | "send"
  | "stop"
  | "chevron"
  | "check"
  | "agents"
  | "chevron-right"
  | "back"
  | "history"

function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, ReactNode> = {
    image: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="3" />
        <circle cx="9" cy="9" r="1.5" />
        <path d="m4 17 5-4 3 3 4-5 5 5" />
      </>
    ),
    plan: <path d="m3 6 2 2 4-4m3 2h9M3 13h4m5 0h9M3 19h4m5 0h9" />,
    fast: <path d="M14 2 4 14h7l-1 8 10-12h-7Z" />,
    compact: <path d="M4 4l6 6m-6 0h6V4m10 16-6-6m6 0h-6v6" />,
    menu: <path d="M4 6h16M4 12h11M4 18h16" />,
    chevron: <path d="m6 9 6 6 6-6" />,
    "chevron-right": <path d="m9 6 6 6-6 6" />,
    back: <path d="M19 12H5m6-6-6 6 6 6" />,
    history: (
      <>
        <path d="M3 12a9 9 0 1 1 3 6.7M3 5v7h7M12 7v5l3 2" />
      </>
    ),
    check: <path d="m5 12 4 4L19 6" />,
    agents: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="2" />
        <rect x="14" y="14" width="7" height="7" rx="2" />
        <path d="M6.5 10v6a1.5 1.5 0 0 0 1.5 1.5h6M10 6.5h6A1.5 1.5 0 0 1 17.5 8v6" />
      </>
    ),
    close: <path d="m6 6 12 12M18 6 6 18" />,
    folder: (
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    ),
    plus: <path d="M12 5v14M5 12h14" />,
    chat: (
      <path d="M20 13a3 3 0 0 1-3 3H9l-5 4v-5a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3Z" />
    ),
    archive: (
      <>
        <rect x="4" y="4" width="16" height="5" rx="1.5" />
        <path d="M6 9v10h12V9M10 13h4" />
      </>
    ),
    logout: (
      <path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4m4-5 3-3-3-3m3 3H8" />
    ),
    lock: (
      <>
        <rect x="5" y="10" width="14" height="11" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
      </>
    ),
    terminal: (
      <>
        <path d="m5 7 5 5-5 5m7 0h7" />
      </>
    ),
    command: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="m7 9 3 3-3 3m6 0h4" />
      </>
    ),
    status: (
      <>
        <circle cx="12" cy="12" r="8" />
        <path d="M12 8v4l3 2" />
      </>
    ),
    send: <path d="M12 19V5M6 11l6-6 6 6" />,
    stop: (
      <rect
        x="7"
        y="7"
        width="10"
        height="10"
        rx="1.5"
        fill="currentColor"
        stroke="none"
      />
    ),
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  )
}

function Brand() {
  return (
    <div className="brand">
      <span className="brand-icon">
        <Icon name="terminal" />
      </span>
      <span>
        Copilot <strong>Remote</strong>
      </span>
    </div>
  )
}

function MessageText({ text }: { text: string }) {
  // Render fenced blocks as React text, not HTML. An unfinished fence can stream.
  const chunks: { code: boolean; language: string; lines: string[] }[] = []
  let chunk = { code: false, language: "", lines: [] as string[] }
  for (const line of text.split("\n")) {
    const fence = /^\s*`{3}(.*)$/.exec(line)
    if (fence && (!chunk.code || !fence[1].trim())) {
      if (chunk.lines.length) chunks.push(chunk)
      chunk = {
        code: !chunk.code,
        language: chunk.code ? "" : fence[1].trim().slice(0, 40),
        lines: [],
      }
    } else {
      chunk.lines.push(line)
    }
  }
  if (chunk.lines.length) chunks.push(chunk)
  return chunks.map((part, index) =>
    part.code ?
      <div className="code-block" key={index}>
        <span className="code-language">{part.language || "Text"}</span>
        <pre>
          <code>{part.lines.join("\n")}</code>
        </pre>
      </div>
    : <div className="prose" key={index}>
        {part.lines
          .join("\n")
          .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)
          .map((piece, inner) =>
            piece.startsWith("`") && piece.endsWith("`") && piece.length > 2 ?
              <code key={inner}>{piece.slice(1, -1)}</code>
            : (
              piece.startsWith("**") && piece.endsWith("**") && piece.length > 4
            ) ?
              <strong key={inner}>{piece.slice(2, -2)}</strong>
            : piece,
          )}
      </div>,
  )
}

const root = document.getElementById("root")
if (root)
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )

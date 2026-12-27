import {
  StrictMode,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react"
import { createRoot } from "react-dom/client"
import type { Snapshot } from "../../src/server/codex"
import { imageTypes, maxImageBytes, maxImages } from "../../src/composer"
import {
  applySnapshotPatch,
  type SnapshotPatch,
} from "../../src/snapshot-patch"
import { type Session, HttpError, uncertainDelivery, api } from "./api"
import {
  turnActivity,
  ActivityIndicator,
  ThoughtMarker,
  MessageText,
} from "./Message"
import { ContextUsage } from "./ContextUsage"
import { SubagentPanel } from "./SubagentPanel"
import { SubagentDetails } from "./SubagentDetails"
import { HistoryDialog } from "./HistoryDialog"
import { ArchiveDialog } from "./ArchiveDialog"
import { CompactSelect } from "./CompactSelect"
import { Questions } from "./Questions"
import { Icon, Brand } from "./Icon"
import "./style.css"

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

const root = document.getElementById("root")
if (root)
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )

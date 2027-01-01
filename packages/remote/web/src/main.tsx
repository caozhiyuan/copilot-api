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
import { type Session, HttpError, uncertainDelivery, api } from "./api"
import { SubagentPanel } from "./SubagentPanel"
import { SubagentDetails } from "./SubagentDetails"
import { HistoryDialog } from "./HistoryDialog"
import { ArchiveDialog } from "./ArchiveDialog"
import { Icon, Brand } from "./Icon"
import { useConversationStream } from "./useConversationStream"
import { Sidebar } from "./Sidebar"
import { threadActionsBlocked } from "./RecentThread"
import { MessageList } from "./MessageList"
import { useComposer, Composer } from "./Composer"
import "./style.css"

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [working, setWorking] = useState(false)
  const [steering, setSteering] = useState(false)
  const steerPending = useRef(false)
  const [state, setState] = useState<Snapshot | null>(null)
  const [project, setProject] = useState("")

  const [live, setLive] = useState(false)
  const composer = useComposer(state, live, working, steering, setError)
  const {
    draft,
    setDraft,
    clearDraft,
    composing,
    canSteer,
    canSend,
    canSwitch,
    active,
    canWrite,
    canNavigate,
    hasDraft,
  } = composer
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
  const [recentNotice, setRecentNotice] = useState<{
    text: string
    error?: boolean
  } | null>(null)
  const newThreadButton = useRef<HTMLButtonElement>(null)
  const actionPending = useRef(false)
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
    uncertain?: "transport" | "dispatch_unknown"
  } | null>(null)
  const currentThread = useRef<string | null>(null)
  const keepBottom = useRef(true)

  const closeSubagent = useCallback(() => {
    setSelectedSubagent(null)
    requestAnimationFrame(() => {
      if (subagentTrigger.current?.isConnected) subagentTrigger.current.focus()
    })
  }, [])

  const clearSession = useCallback(() => {
    setSession({ authenticated: false })
    setState(null)
    clearDraft()
    setPassword("")
    setArchiveTarget(null)
    setRecentNotice(null)
    setHistoryProjectId(null)
    setSelectedSubagent(null)
    setShowThreads(false)
    retry.current = null
    steerRetry.current = null
    currentThread.current = null
    composing.current = false
  }, [clearDraft, composing])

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

  useEffect(() => {
    if (!recentNotice) return
    const timer = window.setTimeout(
      () => setRecentNotice(null),
      recentNotice.error ? 5000 : 3000,
    )
    return () => window.clearTimeout(timer)
  }, [recentNotice])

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
      // The stream may remove the target before the archive request resolves.
      setArchiveTarget((target) =>
        target && received.threads.some((thread) => thread.id === target.id) ?
          target
        : null,
      )
      setHistoryProjectId((id) =>
        id && received.projects.some((item) => item.id === id) ? id : null,
      )
      setState(received)
    },
    [clearDraft, composing],
  )

  const onScopeMismatch = useCallback(() => {
    setState(null)
    clearDraft()
    retry.current = null
    steerRetry.current = null
    currentThread.current = null
    setSelectedSubagent(null)
  }, [clearDraft])
  const onDisconnect = useCallback(() => {
    setSelectedSubagent(null)
    setHistoryProjectId(null)
  }, [])
  const { selectedView, viewEpoch, selectView, resetSession } =
    useConversationStream({
      session,
      setSession,
      setLive,
      currentThread,
      applySnapshot,
      clearSession,
      onScopeMismatch,
      onDisconnect,
      setError,
    })
  const selectedProject =
    state?.projects.find((item) => item.id === project)?.id
    ?? state?.projects[0]?.id
    ?? ""
  const historyProject =
    historyProjectId === selectedProject ?
      state?.projects.find((item) => item.id === historyProjectId)
    : null
  const activeChild =
    selectedSubagent && active?.id === selectedSubagent.parentThreadId ?
      state?.subagents?.find((agent) => agent.id === selectedSubagent.childId)
    : null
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
      if (path === "messages" || path === "goal") {
        const ack = await api<Pick<
          Snapshot,
          "activeThreadId" | "materializedDraftId"
        > | null>(path, data, session.csrf)
        if (viewEpoch.current !== epoch) return false
        // SSE may already have promoted a draft before a transport retry.
        // Never apply a partial acknowledgement as a conversation snapshot.
        const promotion = ack ?? state
        if (
          selectedView.current
          && promotion?.activeThreadId
          && promotion.materializedDraftId === selectedView.current
        )
          selectView(promotion.activeThreadId)
        return true
      }
      const received = await api<Snapshot | null>(path, data, session.csrf)
      if (path === "logout-all") return true
      if (viewEpoch.current !== epoch) return path === "threads/remove"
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
        (path === "threads/archive" || path === "threads/remove")
        && "threadId" in data
        && data.threadId === initiatedThread
      ) {
        if (received) applySnapshot(received)
        selectView(null)
      }
      return true
    } catch (reason: unknown) {
      if (viewEpoch.current !== epoch) return false
      if (reason instanceof HttpError && reason.status === 401) resetSession()
      const uncertain = uncertainDelivery(reason)
      if (path === "messages" && uncertain && retry.current)
        retry.current.uncertain = uncertain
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
    const threadId = state.activeThreadId
    const content = composer.messageContent()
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
        threadId,
        ...content,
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
    const reuse = sameRequest && previous.uncertain !== "dispatch_unknown"
    if (
      previous?.uncertain
      && !window.confirm(
        reuse ?
          "The steering message may already have been delivered. Retry the same request?"
        : "The earlier steering message may already have been delivered. Send a new instruction anyway?",
      )
    )
      return
    const pending: NonNullable<typeof steerRetry.current> =
      reuse ? previous : (
        {
          threadId,
          expectedTurnId,
          text: draft,
          requestId: crypto.randomUUID(),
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
        const uncertain = uncertainDelivery(reason)
        if (uncertain) {
          pending.uncertain = uncertain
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
      <Sidebar
        state={state}
        active={active}
        showThreads={showThreads}
        selectedProject={selectedProject}
        canNavigate={canNavigate}
        working={working}
        hasDraft={hasDraft}
        newThreadButton={newThreadButton}
        historyButton={historyButton}
        onProject={(value) => {
          setHistoryProjectId(null)
          setProject(value)
        }}
        onHistory={setHistoryProjectId}
        onArchive={(id, title, trigger) => {
          archiveTrigger.current = trigger
          setArchiveTarget({ id, title })
        }}
        onPin={(id, pinned, trigger) => {
          if (
            !canNavigate
            || !state?.threads.some((thread) => thread.id === id)
          )
            return
          setRecentNotice(null)
          void action("threads/pin", { threadId: id, pinned }, (text) =>
            setRecentNotice({ text, error: true }),
          ).then((ok) => {
            if (ok)
              setRecentNotice({
                text: pinned ? "Pinned to recents." : "Unpinned from recents.",
              })
            requestAnimationFrame(() => {
              if (trigger.isConnected) trigger.focus()
            })
          })
        }}
        onRemove={(id, trigger) => {
          if (
            !canNavigate
            || !state?.threads.some(
              (thread) => thread.id === id && !threadActionsBlocked(thread),
            )
            || (active?.id === id && hasDraft)
          )
            return
          setRecentNotice(null)
          void action("threads/remove", { threadId: id }, (text) =>
            setRecentNotice({ text, error: true }),
          ).then((ok) => {
            if (ok)
              setRecentNotice({
                text: "Removed from recents. Available in History.",
              })
            requestAnimationFrame(() => {
              const target =
                !ok && trigger.isConnected ? trigger : newThreadButton.current
              target?.focus()
            })
          })
        }}
        onClose={() => setShowThreads(false)}
        onNavigate={(threadId) => {
          if (threadId !== undefined) keepBottom.current = true
          const result =
            threadId === undefined ?
              action("threads", { projectId: selectedProject })
            : action("threads/select", { threadId })
          void result.then((ok) => {
            if (ok) setShowThreads(false)
          })
        }}
        signOut={signOut}
      />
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
        <MessageList
          csrf={session?.csrf}
          onUnauthorized={resetSession}
          state={state}
          active={active}
          live={live}
          canWrite={canWrite}
          keepBottom={keepBottom}
          onChooseSession={() => setShowThreads(true)}
          action={action}
        />
        <Composer
          composer={composer}
          state={state}
          live={live}
          working={working}
          steering={steering}
          error={error}
          setError={setError}
          actionPending={actionPending}
          csrf={session?.csrf}
          onUnauthorized={resetSession}
          action={action}
          send={send}
        />
      </main>
      {historyProject && live && session?.csrf && (
        <HistoryDialog
          key={historyProject.id}
          project={historyProject}
          sharedDaemon={state?.sharedDaemon}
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
      {active && activeChild && selectedSubagent && live && session?.csrf && (
        <SubagentDetails
          key={selectedSubagent.parentThreadId + ":" + activeChild.id}
          projectId={active.projectId}
          parentThreadId={selectedSubagent.parentThreadId}
          agent={activeChild}
          parentBusy={state?.busy ?? false}
          csrf={session.csrf}
          onUnauthorized={resetSession}
          onClose={closeSubagent}
        />
      )}
      {recentNotice && (
        <div
          className={"recent-notice" + (recentNotice.error ? " error" : "")}
          role={recentNotice.error ? "alert" : "status"}
        >
          {recentNotice.text}
        </div>
      )}
      {archiveTarget && (
        <ArchiveDialog
          title={archiveTarget.title}
          discardsDraft={archiveTarget.id === active?.id && hasDraft}
          disabled={
            !canNavigate
            || !state?.threads.some(
              (thread) =>
                thread.id === archiveTarget.id && !threadActionsBlocked(thread),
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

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
import type { ProjectDefaults } from "../../src/server/codex/types"
import { type Session, HttpError, api } from "./api"
import { SubagentPanel } from "./SubagentPanel"
import { SubagentDetails } from "./SubagentDetails"
import { HistoryDialog } from "./HistoryDialog"
import { ArchiveDialog } from "./ArchiveDialog"
import { Icon, Brand } from "./Icon"
import { useConversationStream } from "./useConversationStream"
import { Sidebar } from "./Sidebar"
import { threadActionsBlocked } from "./RecentThread"
import { MessageList } from "./MessageList"
import { Composer } from "./Composer"
import { useComposer } from "./useComposer"
import {
  createConversationActions,
  type DraftTransition,
  type MessageRetry,
  type PendingFirstMessage,
  type SteerRetry,
} from "./conversation-actions"
import { registerRemoteWorker } from "./pwa"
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
  const [preparingProject, setPreparingProject] = useState<string | null>(null)
  const [pendingFirstMessage, setPendingFirstMessage] =
    useState<PendingFirstMessage | null>(null)
  const [sendingFirstMessage, setSendingFirstMessage] = useState(false)

  const [live, setLive] = useState(false)
  const selectedProject =
    state?.projects.find((item) => item.id === project)?.id
    ?? (project ? "" : (state?.projects[0]?.id ?? ""))
  const availableProjects = useRef<Snapshot["projects"]>([])
  const defaultProject =
    state?.draft?.projectId
    ?? (state?.activeThreadId === null ? selectedProject : "")
  const csrf = session?.csrf
  const [defaults, setDefaults] = useState<{
    projectId: string
    csrf: string
    value: ProjectDefaults
  } | null>(null)
  const composer = useComposer(
    state,
    live,
    working,
    steering,
    setError,
    selectedProject,
    (
      live
        && csrf
        && defaults?.csrf === csrf
        && defaults.projectId === defaultProject
    ) ?
      defaults.value
    : undefined,
  )
  const { clearDraft, composing, canWrite, canNavigate, hasDraft } = composer
  const active = preparingProject ? undefined : composer.active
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
  const retry = useRef<MessageRetry | null>(null)
  const goalDraft = useRef<DraftTransition | null>(null)
  const steerRetry = useRef<SteerRetry | null>(null)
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
    setProject("")
    setDefaults(null)
    setPreparingProject(null)
    setPendingFirstMessage(null)
    setSendingFirstMessage(false)
    setState(null)
    availableProjects.current = []
    clearDraft()
    setPassword("")
    setArchiveTarget(null)
    setRecentNotice(null)
    setHistoryProjectId(null)
    setSelectedSubagent(null)
    setShowThreads(false)
    retry.current = null
    goalDraft.current = null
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
    (received: Snapshot, preserveHomeDraft = false) => {
      availableProjects.current = received.projects
      // Once selected, don't silently retarget unsent homepage input when
      // a project disappears. The picker will require an explicit choice.
      setProject((current) => current || received.projects[0]?.id || "")
      // A preview is not an authoritative message. Retain it only for the
      // same empty draft or its verified, still-running native promotion.
      setPendingFirstMessage((pending) =>
        (
          pending
          && !received.messages.length
          && (pending.draftId === null ?
            received.activeThreadId === null
            && received.projects.some(
              (project) => project.id === pending.projectId,
            )
          : received.draft?.id === pending.draftId
            || (received.materializedDraftId === pending.draftId
              && received.busy
              && received.threads.some(
                (thread) => thread.id === received.activeThreadId,
              )))
        ) ?
          pending
        : null,
      )
      if (currentThread.current !== received.activeThreadId) {
        setSelectedSubagent(null)
        steerRetry.current = null
        // A first send may promote our local draft to a native thread before
        // its HTTP response arrives. Preserve the exact retry ID and input
        // only for that server-confirmed promotion or its exact rollback,
        // never for a real conversation switch.
        const pending = retry.current ?? goalDraft.current
        if (
          pending
          && received.activeThreadId
          && ((preserveHomeDraft
            && currentThread.current === null
            && received.draft?.id === pending.threadId
            && received.activeThreadId === pending.threadId)
            || (pending.threadId === currentThread.current
              && ((received.materializedDraftId === pending.originalDraftId
                && pending.originalDraftId === currentThread.current)
                || (received.draft?.id === received.activeThreadId
                  && received.activeThreadId === pending.originalDraftId))))
        ) {
          if (retry.current)
            retry.current = {
              ...retry.current,
              threadId: received.activeThreadId,
            }
          else if (goalDraft.current)
            goalDraft.current = {
              ...goalDraft.current,
              threadId: received.activeThreadId,
            }
        } else {
          clearDraft()
          retry.current = null
          goalDraft.current = null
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
        goalDraft.current = null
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
    setPendingFirstMessage(null)
    setSendingFirstMessage(false)
    setState(null)
    availableProjects.current = []
    clearDraft()
    retry.current = null
    goalDraft.current = null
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
  useEffect(() => {
    setDefaults(null)
    if (!live || !defaultProject || !csrf) return
    const abort = new AbortController()
    void api<ProjectDefaults>(
      "projects/defaults",
      { projectId: defaultProject },
      csrf,
      abort.signal,
    ).then(
      (value) => {
        if (!abort.signal.aborted)
          setDefaults({ projectId: defaultProject, csrf, value })
      },
      (reason: unknown) => {
        if (
          !abort.signal.aborted
          && reason instanceof HttpError
          && reason.status === 401
        )
          resetSession()
      },
    )
    return () => abort.abort()
  }, [live, defaultProject, csrf, resetSession])
  const workspaceName = state?.projects.find(
    (item) =>
      item.id
      === (preparingProject
        ?? active?.projectId
        ?? pendingFirstMessage?.projectId),
  )?.name
  const historyProject =
    historyProjectId === selectedProject ?
      state?.projects.find((item) => item.id === historyProjectId)
    : null
  const activeChild =
    selectedSubagent && active?.id === selectedSubagent.parentThreadId ?
      state?.subagents?.find((agent) => agent.id === selectedSubagent.childId)
    : null
  const { action, send } = createConversationActions({
    state,
    session,
    working,
    composer,
    refs: {
      actionPending,
      steerPending,
      retry,
      goalDraft,
      steerRetry,
      currentThread,
      keepBottom,
    },
    stream: { selectedView, viewEpoch, selectView, resetSession },
    applySnapshot,
    setError,
    setWorking,
    setSteering,
    setPendingFirstMessage,
    setSendingFirstMessage,
    projectAllowed: (id) =>
      availableProjects.current.some((item) => item.id === id),
  })
  const chooseProject = (value: string) => {
    if (
      !canNavigate
      || actionPending.current
      || !state?.projects.some((item) => item.id === value)
    )
      return
    setHistoryProjectId(null)
    setProject(value)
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
          <p className="eyebrow">{workspaceName ?? "Workspace"}</p>
          <h1>
            {preparingProject || pendingFirstMessage?.draftId === null ?
              "New conversation"
            : active?.title || "Your conversations"}
          </h1>
        </div>
        {!preparingProject && state?.busy && (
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
        onProject={chooseProject}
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
          if (!canNavigate || actionPending.current) return
          if (threadId === undefined) {
            // Show only an empty workspace until Remote authorizes the draft.
            // Keep the prior selection and unsent input intact on failure.
            setPreparingProject(selectedProject)
            setShowThreads(false)
            void action("threads", { projectId: selectedProject }).finally(() =>
              setPreparingProject(null),
            )
            return
          }
          keepBottom.current = true
          void action("threads/select", { threadId }).then((ok) => {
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
          state={preparingProject ? null : state}
          active={active}
          preparing={!!preparingProject}
          pendingFirstMessage={
            (
              pendingFirstMessage
              && (active || pendingFirstMessage.draftId === null)
            ) ?
              pendingFirstMessage.text
            : undefined
          }
          selectedProject={selectedProject}
          canNavigate={canNavigate}
          onProject={chooseProject}
          live={live}
          canWrite={canWrite}
          keepBottom={keepBottom}
          onChooseSession={() => setShowThreads(true)}
          onAgent={(agent, trigger) => {
            if (
              !active
              || !live
              || !state?.subagents?.some((child) => child.id === agent.id)
            )
              return
            subagentTrigger.current = trigger
            setSelectedSubagent({
              parentThreadId: active.id,
              childId: agent.id,
            })
          }}
          action={action}
        />
        {preparingProject ?
          <div className="compose" role="status">
            Preparing conversation…
          </div>
        : <Composer
            composer={
              sendingFirstMessage ?
                { ...composer, draft: "", images: [], skill: undefined }
              : composer
            }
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
        }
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

if (import.meta.env.PROD) void registerRemoteWorker(window)

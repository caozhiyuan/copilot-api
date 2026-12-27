import { StrictMode, useEffect, useRef, useState } from "react"
import type { FormEvent } from "react"
import { createRoot } from "react-dom/client"

import type { Snapshot } from "../../src/server/codex"

import "./style.css"

interface Session {
  authenticated: boolean
  csrf?: string
}

class HttpError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function api<T>(
  path: string,
  payload?: object,
  csrf?: string,
): Promise<T> {
  const response = await fetch("/api/" + path, {
    credentials: "same-origin",
    cache: "no-store",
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
    throw new HttpError(response.status, message ?? "Request failed")
  }
  return data as T
}

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [working, setWorking] = useState(false)
  const [state, setState] = useState<Snapshot | null>(null)
  const [live, setLive] = useState(false)
  const [project, setProject] = useState("")
  const [model, setModel] = useState("")
  const [effort, setEffort] = useState("")
  const [draft, setDraft] = useState("")
  const [showThreads, setShowThreads] = useState(false)
  const actionPending = useRef(false)
  const composing = useRef(false)
  const retry = useRef<{ payload: string; requestId: string } | null>(null)
  const currentThread = useRef<string | null>(null)
  const conversation = useRef<HTMLDivElement>(null)
  const keepBottom = useRef(true)

  const resetSession = () => {
    setSession({ authenticated: false })
    setState(null)
    setLive(false)
    setDraft("")
    setPassword("")
    retry.current = null
    currentThread.current = null
    composing.current = false
  }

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

  useEffect(() => {
    if (!authenticated) return
    let closed = false
    const connection = new EventSource("/api/events")
    connection.addEventListener("state", (event: MessageEvent<string>) => {
      if (closed) return
      try {
        const received = JSON.parse(event.data) as Snapshot
        if (currentThread.current !== received.activeThreadId) {
          setDraft("")
          retry.current = null
          keepBottom.current = true
          currentThread.current = received.activeThreadId
          composing.current = false
        }
        setState(received)
        setLive(true)
      } catch {
        setLive(false)
      }
    })
    connection.onerror = () => {
      if (closed) return
      setLive(false)
      void api<Session>("session").then(
        (value) => {
          if (!closed && !value.authenticated) {
            resetSession()
            setError("Session expired. Sign in again.")
          }
        },
        (reason: unknown) => {
          if (!closed && reason instanceof HttpError && reason.status === 401) {
            resetSession()
          }
        },
      )
    }
    return () => {
      closed = true
      connection.close()
    }
  }, [authenticated])

  useEffect(() => {
    const node = conversation.current
    if (node && keepBottom.current) node.scrollTop = node.scrollHeight
  }, [state])

  const selectedProject =
    state?.projects.find((item) => item.id === project)?.id
    ?? state?.projects[0]?.id
    ?? ""
  const selectedModel = state?.models.find((item) => item.id === model)
  const selectedEffort = selectedModel?.efforts.includes(effort) ? effort : ""
  const active = state?.threads.find((item) => item.id === state.activeThreadId)
  const canWrite = live && !working
  const canSwitch = canWrite && !state?.busy

  async function action(path: string, data: object): Promise<boolean> {
    if (actionPending.current || working || !session?.csrf) return false
    actionPending.current = true
    setWorking(true)
    setError("")
    try {
      await api<unknown>(path, data, session.csrf)
      return true
    } catch (reason: unknown) {
      if (reason instanceof HttpError && reason.status === 401) resetSession()
      setError(reason instanceof Error ? reason.message : "Request failed")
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
    if (
      actionPending.current
      || !state?.activeThreadId
      || !draft.trim()
      || !canSwitch
    )
      return
    const message = {
      threadId: state.activeThreadId,
      text: draft,
      ...(selectedModel && { model: selectedModel.id }),
      ...(selectedEffort && { effort: selectedEffort }),
    }
    const payload = JSON.stringify(message)
    if (typeof crypto.randomUUID !== "function") {
      setError("Remote requires a secure browser context (HTTPS or loopback).")
      return
    }
    if (retry.current?.payload !== payload) {
      retry.current = { payload, requestId: crypto.randomUUID() }
    }
    keepBottom.current = true
    if (
      await action("messages", {
        ...message,
        requestId: retry.current.requestId,
      })
    ) {
      setDraft("")
      retry.current = null
    }
  }

  async function signOut(all: boolean) {
    if (
      all
      && !window.confirm("Sign out all devices? Running tasks will continue.")
    )
      return
    if (await action(all ? "logout-all" : "logout", {})) resetSession()
  }

  if (!authenticated) {
    return (
      <main className="login-screen">
        <div className="login-card">
          <Brand />
          <h1>Connect to your workspace</h1>
          <p>Sign in with the remote password configured on your computer.</p>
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
          <small>Private access · Your computer runs Codex</small>
        </div>
      </main>
    )
  }

  return (
    <div className="shell">
      <header className="topbar">
        <button
          className="mobile-only"
          onClick={() => setShowThreads(!showThreads)}
          aria-expanded={showThreads}
          aria-controls="threads-panel"
        >
          {showThreads ? "Close" : "Sessions"}
        </button>
        <Brand />
        <div className="connection" role="status">
          <span className={live ? "dot online" : "dot"} />
          {live ? "Connected" : "Reconnecting"}
        </div>
      </header>
      <aside
        id="threads-panel"
        className={"sidebar" + (showThreads ? " open" : "")}
      >
        <section>
          <h2>Workspace</h2>
          <label htmlFor="project">Project</label>
          <select
            id="project"
            value={selectedProject}
            onChange={(event) => setProject(event.target.value)}
            disabled={!canSwitch}
          >
            {!state?.projects.length && <option value="">No projects</option>}
            {state?.projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <button
            className="primary"
            disabled={!selectedProject || !canSwitch}
            onClick={() => {
              void action("threads", { projectId: selectedProject }).then(
                (ok) => {
                  if (ok) setShowThreads(false)
                },
              )
            }}
          >
            + New conversation
          </button>
        </section>
        <section className="thread-list">
          <h2>Recent conversations</h2>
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
                disabled={!canSwitch}
                onClick={() => {
                  if (thread.id === active?.id) {
                    setShowThreads(false)
                    return
                  }
                  if (
                    draft
                    && !window.confirm(
                      "Switch conversations and discard your draft?",
                    )
                  )
                    return
                  keepBottom.current = true
                  void action("threads/select", { threadId: thread.id }).then(
                    (ok) => {
                      if (ok) {
                        setDraft("")
                        retry.current = null
                        setShowThreads(false)
                      }
                    },
                  )
                }}
              >
                <strong>{thread.title || "New conversation"}</strong>
                <small>
                  {
                    state.projects.find((item) => item.id === thread.projectId)
                      ?.name
                  }
                </small>
              </button>
              <button
                type="button"
                className="archive-thread"
                aria-label={`Archive ${thread.title || "New conversation"}`}
                disabled={!canSwitch}
                onClick={() => {
                  const suffix =
                    thread.id === active?.id && draft ?
                      " Your unsent draft will be discarded."
                    : ""
                  if (
                    !window.confirm(
                      "Archive this conversation? It will be removed from Recent conversations, but its history will not be deleted."
                        + suffix,
                    )
                  )
                    return
                  void action("threads/archive", { threadId: thread.id })
                }}
              >
                Archive
              </button>
            </div>
          ))}
        </section>
        <section className="account">
          <button disabled={working} onClick={() => void signOut(false)}>
            Sign out
          </button>
          <button disabled={working} onClick={() => void signOut(true)}>
            Sign out all devices
          </button>
        </section>
      </aside>
      <main className="workspace">
        <div className="conversation-header">
          <div>
            <p className="eyebrow">
              Codex /{" "}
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
        </div>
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
              <h2>
                {state ?
                  "Make progress from anywhere private."
                : "Connecting to Codex…"}
              </h2>
              <p>
                {state ?
                  "Choose an existing conversation or start a new one in an authorized project."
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
              <h2>What are we working on?</h2>
              <p>Send your first message to Codex.</p>
            </div>
          )}
          {active
            && state?.messages.map((message) => (
              <article className={"message " + message.role} key={message.id}>
                <div className="message-label">
                  {
                    {
                      user: "You",
                      assistant: "Codex",
                      tool: "Tool activity",
                      status: "Status",
                    }[message.role]
                  }
                </div>
                <div className="message-content">{message.text}</div>
              </article>
            ))}
          {state?.approvals
            .filter((item) => item.threadId === active?.id)
            .map((item) => (
              <section className="approval" key={item.id}>
                <h2>Approval required</h2>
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
              </section>
            ))}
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
            <textarea
              aria-label="Message to Codex"
              placeholder={
                active ? "Message Codex…" : "Choose a conversation first"
              }
              disabled={!active || working}
              value={draft}
              maxLength={32768}
              rows={3}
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
                  && draft.trim()
                  && canSwitch
                  && !actionPending.current
                ) {
                  event.currentTarget.form?.requestSubmit()
                }
              }}
            />
            <div className="compose-controls">
              <div className="options">
                <label>
                  <span>Model</span>
                  <select
                    aria-label="Model"
                    value={selectedModel?.id ?? ""}
                    disabled={!canSwitch}
                    onChange={(event) => {
                      setModel(event.target.value)
                      setEffort("")
                    }}
                  >
                    <option value="">Default model</option>
                    {state?.models.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedModel && selectedModel.efforts.length > 0 && (
                  <label>
                    <span>Reasoning</span>
                    <select
                      aria-label="Reasoning"
                      value={selectedEffort}
                      disabled={!canSwitch}
                      onChange={(event) => setEffort(event.target.value)}
                    >
                      <option value="">Default</option>
                      {selectedModel.efforts.map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {state?.busy && active ?
                <button
                  type="button"
                  disabled={!canWrite}
                  onClick={() =>
                    void action("interrupt", { threadId: active.id })
                  }
                >
                  Stop
                </button>
              : <button
                  className="primary"
                  disabled={!active || !draft.trim() || !canSwitch}
                >
                  Send
                </button>
              }
            </div>
          </form>
        </div>
      </main>
    </div>
  )
}

function Brand() {
  return (
    <div className="brand">
      <span aria-hidden="true" className="brand-icon">
        ↗
      </span>
      <span>
        Copilot <strong>Remote</strong>
      </span>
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

import { useCallback, useEffect, useId, useRef, useState } from "react"
import type {
  HistoryEntry,
  HistoryPage,
  HistoryView,
} from "../../src/server/codex"
import { HttpError, api } from "./api"
import { ThoughtMarker, MessageText } from "./Message"
import { Icon } from "./Icon"

export function HistoryDialog({
  project,
  csrf,
  disabled,
  discardsDraft,
  sharedDaemon,
  onUnauthorized,
  onResume,
  onClose,
}: {
  project: { id: string; name: string }
  csrf: string
  disabled: boolean
  discardsDraft: boolean
  sharedDaemon?: boolean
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
      || (!sharedDaemon && selected.status === "active")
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
                {sharedDaemon ?
                  "Running tasks open read-only. Choose Take control to manage the current turn from here."
                : "Stop any work on this conversation in Codex CLI or Desktop before continuing in Remote. Remote cannot detect every external active client."
                }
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
                {!sharedDaemon
                  && " Reported activity may lag. Stop external work before resuming."}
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
                        {entry.status === "systemError" && (
                          <span className="history-reported-error">
                            {" "}
                            · Previous error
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
                          !sharedDaemon && entry.status === "active" ?
                            "Codex reports active work"
                          : undefined
                        }
                        data-history-id={entry.id}
                        data-history-action="resume"
                        disabled={
                          disabled
                          || loading
                          || (!sharedDaemon && entry.status === "active")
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
              {message.role === "assistant" || message.generatedImage ?
                <MessageText
                  history
                  threadId={threadId}
                  messageId={message.id}
                  text={message.text}
                  generatedImage={message.generatedImage}
                  projectId={projectId}
                  csrf={csrf}
                  onUnauthorized={onUnauthorized}
                />
              : message.text}
            </div>
          </article>,
      )}
    </section>
  )
}

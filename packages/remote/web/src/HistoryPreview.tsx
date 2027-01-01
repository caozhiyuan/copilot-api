import { useCallback, useEffect, useRef, useState } from "react"
import type { HistoryEntry, HistoryView } from "../../src/server/codex"
import { HttpError, api } from "./api"
import { maxDetailMessages } from "../../src/conversation-limits"
import { ThoughtMarker, MessageContent } from "./Message"
import { Icon } from "./Icon"

export function HistoryPreview({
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
  const preview = { projectId, threadId, history: true, csrf, onUnauthorized }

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
        messages: received.messages.slice(-maxDetailMessages),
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
            <MessageContent message={message} preview={preview} />
          </article>,
      )}
    </section>
  )
}

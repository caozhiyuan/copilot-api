import { useEffect, useId, useRef } from "react"
import type { Subagent, SubagentDetail } from "../../src/server/codex"
import { useSubagentDetailsFeed } from "./useSubagentDetailsFeed"
import { ActivityIndicator, ThoughtMarker, MessageContent } from "./Message"
import { agentStatusLabels } from "./SubagentPanel"
import { Icon } from "./Icon"
import { ContextUsage } from "./ContextUsage"

const detailUnavailableText: Record<
  NonNullable<SubagentDetail["reason"]>,
  string
> = {
  history_unavailable: "Codex has no readable history for this subagent yet.",
  metadata_unavailable: "Codex could not verify this subagent's metadata.",
  read_timeout: "Codex did not respond in time. Try again.",
  history_too_large: "The recent history exceeds the read-only display limit.",
}

export function SubagentDetails({
  projectId,
  parentThreadId,
  agent,
  parentBusy,
  csrf,
  onClose,
  onUnauthorized,
}: {
  projectId: string
  parentThreadId: string
  agent: Subagent
  parentBusy: boolean
  csrf: string
  onClose: () => void
  onUnauthorized: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const childId = agent.id
  const {
    detail,
    messages,
    nativeLive,
    childActivity,
    error,
    loading,
    fetching,
    retry,
  } = useSubagentDetailsFeed({
    parentThreadId,
    childId,
    status: agent.status,
    parentBusy,
    csrf,
    onClose,
    onUnauthorized,
  })

  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    backButton.current?.focus()
    return () => {
      if (node?.open) node.close()
    }
  }, [])

  const preview = {
    projectId,
    threadId: parentThreadId,
    childId,
    csrf,
    onUnauthorized,
  }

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
            {agent.contextUsage && (
              <p className="detail-model">
                <ContextUsage usage={agent.contextUsage} />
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
              <button type="button" disabled={fetching} onClick={retry}>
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
              <button type="button" disabled={fetching} onClick={retry}>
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
                <MessageContent
                  message={message}
                  preview={preview}
                  streaming={
                    childActivity === "responding"
                    && message === messages.at(-1)
                  }
                />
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

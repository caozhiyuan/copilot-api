import type { RefObject } from "react"
import type { Snapshot } from "../../src/server/codex"
import { Icon, Brand } from "./Icon"

export function Sidebar({
  state,
  active,
  showThreads,
  selectedProject,
  canNavigate,
  working,
  hasDraft,
  newThreadButton,
  historyButton,
  onProject,
  onHistory,
  onArchive,
  onClose,
  onNavigate,
  signOut,
}: {
  state: Snapshot | null
  active: Snapshot["draft"] | undefined
  showThreads: boolean
  selectedProject: string
  canNavigate: boolean
  working: boolean
  hasDraft: boolean
  newThreadButton: RefObject<HTMLButtonElement>
  historyButton: RefObject<HTMLButtonElement>
  onProject: (value: string) => void
  onHistory: (projectId: string) => void
  onArchive: (id: string, title: string, trigger: HTMLButtonElement) => void
  onClose: () => void
  onNavigate: (threadId?: string) => void
  signOut: () => Promise<void>
}) {
  return (
    <>
      {showThreads && (
        <button
          type="button"
          aria-label="Dismiss sessions"
          className="drawer-scrim mobile-only"
          onClick={() => onClose()}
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
              onChange={(event) => onProject(event.target.value)}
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
              onNavigate()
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
            onClick={() => onHistory(selectedProject)}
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
                    onClose()
                    return
                  }
                  if (
                    hasDraft
                    && !window.confirm(
                      "Switch conversations and discard your draft?",
                    )
                  )
                    return
                  onNavigate(thread.id)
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
                onClick={(event) =>
                  onArchive(
                    thread.id,
                    thread.title || "New conversation",
                    event.currentTarget,
                  )
                }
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
    </>
  )
}

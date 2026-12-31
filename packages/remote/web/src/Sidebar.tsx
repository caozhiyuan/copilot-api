import type { RefObject } from "react"
import type { Snapshot } from "../../src/server/codex"
import { Icon, Brand } from "./Icon"
import { CompactSelect } from "./CompactSelect"
import { RecentThread } from "./RecentThread"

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
  onPin,
  onRemove,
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
  onPin: (id: string, pinned: boolean, trigger: HTMLButtonElement) => void
  onRemove: (id: string, trigger: HTMLButtonElement) => void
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
          <CompactSelect
            label="Project"
            value={selectedProject}
            choices={(state?.projects ?? []).map(({ id, name }) => ({
              value: id,
              label: name,
            }))}
            emptyLabel="No projects"
            leadingIcon={<Icon name="folder" />}
            disabled={!canNavigate}
            onChange={(value) => {
              if (value !== selectedProject) onProject(value)
            }}
          />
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
            <RecentThread
              key={thread.id}
              thread={thread}
              projectName={
                state.projects.find((item) => item.id === thread.projectId)
                  ?.name
              }
              selected={thread.id === active?.id}
              canNavigate={canNavigate}
              hasDraft={hasDraft}
              onNavigate={() => {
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
              onPin={(pinned, trigger) => onPin(thread.id, pinned, trigger)}
              onRemove={(trigger) => onRemove(thread.id, trigger)}
              onArchive={(trigger) =>
                onArchive(
                  thread.id,
                  thread.title || "New conversation",
                  trigger,
                )
              }
            />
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

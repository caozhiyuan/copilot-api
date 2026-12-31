import { useEffect, useRef, useState } from "react"
import { goalPlanHint } from "../../src/composer"
import type { Goal, GoalChange } from "../../src/server/codex-goal"

const labels = {
  active: "Active",
  paused: "Paused",
  blocked: "Blocked",
  usageLimited: "Usage limited",
  budgetLimited: "Budget limited",
  complete: "Complete",
}

export function goalSummary(goal: Goal) {
  const seconds = goal.timeUsedSeconds
  const time =
    seconds < 60 ?
      seconds + "s"
    : Math.floor(seconds / 60) + "m " + (seconds % 60) + "s"
  return labels[goal.status] + " · " + time
}

export function GoalControls({
  goal,
  sharedDaemon,
  plan,
  initial,
  busy,
  working,
  error,
  onClose,
  onChange,
}: {
  goal?: Goal | null
  sharedDaemon?: boolean
  plan: boolean
  initial: string
  busy: boolean
  working: boolean
  error: string
  onClose: () => void
  onChange: (
    change: GoalChange,
    requestId: string,
    objective?: string,
    expectedGoalId?: string,
  ) => Promise<boolean>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [objective, setObjective] = useState(initial)
  const [confirmClear, setConfirmClear] = useState(false)
  const showActivation =
    !sharedDaemon
    && !confirmClear
    && goal?.status !== "active"
    && goal?.status !== "complete"
  const editingDisabled = working || (!!sharedDaemon && busy)
  const pending = useRef(false)
  const previous = useRef<{ key: string; id: string } | null>(null)
  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => {
      if (node?.open) node.close()
    }
  }, [])
  async function change(kind: GoalChange) {
    if (working || pending.current) return
    const text = kind === "create" ? objective.trim() : undefined
    const expectedGoalId = kind !== "create" ? goal?.identity : undefined
    const key = JSON.stringify([kind, text, expectedGoalId])
    if (previous.current?.key !== key)
      previous.current = { key, id: crypto.randomUUID() }
    pending.current = true
    try {
      if (await onChange(kind, previous.current.id, text, expectedGoalId))
        onClose()
    } finally {
      pending.current = false
    }
  }
  return (
    <dialog
      ref={dialog}
      className="archive-dialog goal-dialog"
      aria-label="Conversation goal"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <h2>Conversation goal</h2>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {sharedDaemon && (
        <p role="status">
          Start or resume goals in the CLI when sharing a daemon. You can pause
          or clear a goal here while the conversation is idle.
        </p>
      )}
      {plan && showActivation && <p role="status">{goalPlanHint}</p>}
      {goal && (
        <>
          <p className="goal-status">{goalSummary(goal)}</p>
          <p className="goal-objective">{goal.objective}</p>
          {confirmClear && (
            <p>Clear this goal? This does not erase the conversation.</p>
          )}
          <div className="goal-actions">
            {!confirmClear && goal.status === "active" && (
              <button
                type="button"
                disabled={editingDisabled}
                onClick={() => void change("pause")}
              >
                Pause goal
              </button>
            )}
            {showActivation && (
              <button
                type="button"
                disabled={working || busy || plan}
                onClick={() => void change("resume")}
              >
                Resume goal
              </button>
            )}
            <button
              type="button"
              disabled={editingDisabled}
              onClick={() => {
                if (confirmClear) void change("clear")
                else setConfirmClear(true)
              }}
            >
              {confirmClear ? "Confirm clear" : "Clear goal"}
            </button>
          </div>
        </>
      )}
      {!goal && !sharedDaemon && (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (!busy && !plan && objective.trim()) void change("create")
          }}
        >
          <label>
            Objective
            <textarea
              value={objective}
              readOnly={plan}
              maxLength={4000}
              rows={3}
              placeholder="What should Codex work toward?"
              onChange={(event) => setObjective(event.target.value)}
            />
          </label>
          <button
            className="primary"
            disabled={working || busy || plan || !objective.trim()}
          >
            Start goal
          </button>
        </form>
      )}
      <button type="button" disabled={working} onClick={onClose}>
        Close
      </button>
    </dialog>
  )
}

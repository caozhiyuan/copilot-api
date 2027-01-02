import { useEffect, useRef, useState } from "react"
import { goalPlanHint, maxGoalChars } from "../../src/composer"
import type { Goal, GoalChange } from "../../src/server/codex/goal"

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
  readOnly,
  plan,
  initial,
  live,
  busy,
  working,
  error,
  onClose,
  onChange,
}: {
  goal?: Goal | null
  readOnly?: boolean
  plan: boolean
  initial: string
  live: boolean
  busy: boolean
  working: boolean
  error: string
  onClose: () => void
  onChange: (
    change: GoalChange,
    requestId: string,
    objective?: string,
    expectedGoalId?: string,
  ) => Promise<boolean | "dispatch_unknown">
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [objective, setObjective] = useState(initial)
  const [confirmClear, setConfirmClear] = useState(false)
  const validObjective = !!objective.trim() && objective.length <= maxGoalChars
  const showActivation =
    !confirmClear && goal?.status !== "active" && goal?.status !== "complete"
  const disabled = working || !live
  const editingDisabled = disabled || readOnly
  const pending = useRef(false)
  const previous = useRef<{ key: string; id: string; unknown?: boolean }>()
  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => {
      if (node?.open) node.close()
    }
  }, [])
  async function change(kind: GoalChange) {
    if (disabled || pending.current) return
    const text = kind === "create" ? objective.trim() : undefined
    const expectedGoalId = kind !== "create" ? goal?.identity : undefined
    const key = JSON.stringify([kind, text, expectedGoalId])
    if (previous.current?.key === key && previous.current.unknown) {
      if (
        !window.confirm(
          "The previous goal change may already have taken effect. Try again?",
        )
      )
        return
      previous.current = undefined
    }
    if (previous.current?.key !== key)
      previous.current = { key, id: crypto.randomUUID() }
    const request = previous.current
    pending.current = true
    try {
      const result = await onChange(kind, request.id, text, expectedGoalId)
      if (result === "dispatch_unknown") request.unknown = true
      else if (result) onClose()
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
        if (!working && !pending.current) onClose()
      }}
    >
      <h2>Conversation goal</h2>
      {!live && <p role="status">Reconnecting…</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {readOnly && <p role="status">This turn is read-only.</p>}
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
                disabled={disabled || busy || plan}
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
      {!goal && (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (!busy && !plan && validObjective) void change("create")
          }}
        >
          <label>
            Objective
            <textarea
              value={objective}
              readOnly={plan}
              maxLength={maxGoalChars}
              rows={3}
              placeholder="What should Codex work toward?"
              onChange={(event) => setObjective(event.target.value)}
            />
          </label>
          <button
            className="primary"
            disabled={disabled || busy || plan || !validObjective}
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

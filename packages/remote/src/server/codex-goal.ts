import { createHash } from "node:crypto"
import type { MessageOptions } from "../composer"
import { object } from "./codex-values"

export const maxGoalChars = 4000
const statuses = [
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
] as const
export type Goal = {
  identity: string
  objective: string
  status: (typeof statuses)[number]
  timeUsedSeconds: number
}
export type GoalChange = "create" | "pause" | "resume" | "clear"
export type GoalSettings = Pick<MessageOptions, "plan" | "fast"> & {
  model?: string
  effort?: string
}
export type GoalDetails = GoalSettings & {
  objective?: string
  expectedGoalId?: string
}

export function canChangeGoal(
  change: GoalChange,
  current: Goal | null,
  expectedGoalId?: string,
) {
  if (change === "create") return current === null
  if (!current || current.identity !== expectedGoalId) return false
  if (change === "pause") return current.status === "active"
  if (change === "resume")
    return current.status !== "active" && current.status !== "complete"
  return change === "clear"
}

export function nativeGoal(
  value: unknown,
  threadId: string,
  incarnation = 0,
): Goal | undefined {
  const goal = object(value)
  const status = statuses.find((item) => item === goal.status)
  if (
    goal.threadId !== threadId
    || !status
    || typeof goal.objective !== "string"
    || !goal.objective.trim()
    || !Number.isSafeInteger(goal.createdAt)
    || Number(goal.createdAt) < 0
    || !Number.isSafeInteger(goal.timeUsedSeconds)
    || Number(goal.timeUsedSeconds) < 0
  )
    return
  return {
    // Native App Server does not expose its database goal ID. Bind mutations
    // to the untruncated objective and creation timestamp, not changing usage.
    identity: createHash("sha256")
      .update(
        JSON.stringify([threadId, goal.createdAt, goal.objective, incarnation]),
      )
      .digest("hex"),
    objective: goal.objective.slice(0, maxGoalChars),
    status,
    timeUsedSeconds: Number(goal.timeUsedSeconds),
  }
}

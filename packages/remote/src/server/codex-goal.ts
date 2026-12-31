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
  objective: string
  status: (typeof statuses)[number]
  timeUsedSeconds: number
}
export type GoalChange = "create" | "pause" | "resume" | "clear"

export function nativeGoal(value: unknown, threadId: string): Goal | undefined {
  const goal = object(value)
  const status = statuses.find((item) => item === goal.status)
  if (
    goal.threadId !== threadId
    || !status
    || typeof goal.objective !== "string"
    || !goal.objective.trim()
    || !Number.isSafeInteger(goal.timeUsedSeconds)
    || Number(goal.timeUsedSeconds) < 0
  )
    return
  return {
    objective: goal.objective.slice(0, maxGoalChars),
    status,
    timeUsedSeconds: Number(goal.timeUsedSeconds),
  }
}

import { goalPlanHint, maxGoalChars } from "../composer"
import type { CodexAccess } from "./codex-access"
import { RemoteActionError } from "./codex-errors"
import {
  canChangeGoal,
  nativeGoal,
  type Goal,
  type GoalChange,
  type GoalDetails,
} from "./codex-goal"
import type { CodexRpc } from "./codex-rpc"
import type { ConversationState } from "./codex-state"
import { prepareTurn, type PreparedTurn, type ResolvedTurn } from "./codex-turn"
import type { Model, SavedThread } from "./codex-types"
import { assertProjectPath, object } from "./codex-values"

type GoalHost = {
  rpc: CodexRpc
  access: CodexAccess
  requests: Map<string, "pending" | "sent" | "unknown">
  models: () => Model[]
  sharedDaemon: () => boolean
  refreshProjects: () => Promise<void>
  viewState: (id: string) => ConversationState | undefined
  alreadySent: (key: string) => boolean
  canControlTurn: (state: ConversationState) => boolean
  exclusive: <T>(
    state: ConversationState,
    fn: () => Promise<T>,
    reserve: boolean,
    allowBusy: boolean,
  ) => Promise<T>
  materializeDraft: (
    state: ConversationState,
    draft: SavedThread,
    prepared: PreparedTurn,
  ) => Promise<{ nativeThreadId: string; turn: ResolvedTurn }>
  restoreDraft: (state: ConversationState, draft: SavedThread) => Promise<void>
  grantControl: (state: ConversationState, control: "manual" | "remote") => void
  changed: (state: ConversationState) => void
}

// Goal reads and mutations use the controller's existing state, request IDs,
// authorization checks, draft lifecycle and exclusive reservation.
export class CodexGoals {
  private readonly host: GoalHost

  constructor(host: GoalHost) {
    this.host = host
  }

  setGoal(state: ConversationState, goal: Goal | null) {
    if (goal?.status !== "active" || goal.identity !== state.managedGoalId)
      state.managedGoalId = null
    state.goal = goal
    state.goalRevision++
  }

  refreshViewedGoal(state: ConversationState) {
    if (
      state.loaded
      && !state.draft
      && this.host.access.allowedThread(state.id)
    ) {
      // This optional read must never block reconnecting to an ordinary chat.
      void this.readGoal(state).catch(() => {})
    }
  }

  private readonly goalReads = new WeakMap<
    ConversationState,
    Promise<ConversationState["goal"]>
  >()
  pendingRead(state: ConversationState) {
    return this.goalReads.get(state)
  }

  private readGoal(state: ConversationState) {
    const pending = this.goalReads.get(state)
    if (pending) return pending
    const read = this.fetchGoal(state).finally(() =>
      this.goalReads.delete(state),
    )
    this.goalReads.set(state, read)
    return read
  }
  private async fetchGoal(state: ConversationState) {
    const id = state.id
    const revision = state.goalRevision
    const child = this.host.rpc.process
    const result = object(
      await this.host.rpc.readOnlyCall("thread/goal/get", { threadId: id }),
    )
    this.host.access.checkSendAccess(state, null)
    if (!child || child !== this.host.rpc.process || state.id !== id)
      throw new RemoteActionError("disconnected", "Codex disconnected")
    if (state.goalRevision !== revision) return state.goal
    const goal =
      result.goal === null ?
        null
      : nativeGoal(result.goal, id, state.goalIncarnation)
    if (goal === undefined)
      throw new RemoteActionError("goal_unavailable", "Goal unavailable")
    if (!goal && state.goal) state.goalIncarnation++
    this.setGoal(state, goal)
    this.host.changed(state)
    return goal
  }

  private async freshGoal(state: ConversationState) {
    // A read issued before the user confirmed the action is not sufficient.
    while (this.goalReads.has(state))
      await this.goalReads.get(state)?.catch(() => null)
    return this.readGoal(state)
  }

  async changeGoal(
    threadId: string,
    change: GoalChange,
    requestId: string,
    { objective, expectedGoalId, ...settings }: GoalDetails = {},
  ) {
    await this.host.refreshProjects()
    const state = this.host.viewState(threadId)
    if (!state?.loaded || !this.host.access.allowedThread(state.id))
      throw new RemoteActionError("unknown_thread", "Unknown thread")
    const key = (id: string) => "goal:" + id + ":" + requestId
    if (this.host.alreadySent(key(threadId))) return
    if (state.id !== threadId)
      throw new RemoteActionError("unknown_thread", "Unknown draft")
    if (
      !requestId
      || requestId.length > 128
      || (change === "create"
        && (!objective?.trim() || objective.length > maxGoalChars))
      || (change !== "create" && !expectedGoalId)
    )
      throw new Error("Invalid goal")
    const activating = change === "create" || change === "resume"
    const checkScope = () =>
      this.host.access.checkSharedScope(
        state,
        !activating && this.host.canControlTurn(state),
      )
    const checkPlan = (plan: boolean) => {
      if (activating && plan)
        throw new RemoteActionError("goal_plan_mode", goalPlanHint)
    }
    checkPlan(settings.plan ?? state.plan)
    return this.host.exclusive(
      state,
      async () => {
        const draft = state.draft
        const entry = this.host.access.checkSendAccess(state, draft)
        await assertProjectPath(entry.path)
        await checkScope()
        await this.host.refreshProjects()
        this.host.access.checkSendAccess(state, draft)
        if (this.host.requests.size + (draft ? 2 : 1) > 10_000)
          throw new Error("Request history limit reached; restart Remote")
        let started:
          Awaited<ReturnType<GoalHost["materializeDraft"]>> | undefined
        if (draft) {
          if (change !== "create" || !objective)
            throw new RemoteActionError("goal_changed", "No goal")
          // Create a saved native thread but do not submit an ordinary user turn.
          started = await this.host.materializeDraft(
            state,
            draft,
            prepareTurn(this.host.models(), null, true, {
              ...settings,
              text: objective,
            }),
          )
        }
        let dispatched = false
        const nativeId = state.id
        try {
          if (activating) {
            // A resumed thread may have different feature overrides from the server.
            // Never enable goals on the user's behalf. Pause/clear must stay available.
            const features = object(
              await this.host.rpc
                .readOnlyCall("experimentalFeature/list", {
                  threadId: nativeId,
                  names: ["goals"],
                  limit: 1,
                })
                .catch(() => null),
            )
            if (
              !Array.isArray(features.data)
              || features.nextCursor
              || features.data.some(
                (entry: unknown) =>
                  object(entry).name === "goals"
                  && object(entry).enabled !== true,
              )
            ) {
              throw new RemoteActionError(
                "goal_unavailable",
                "Native goal tools are unavailable",
              )
            }
          }
          await this.host.refreshProjects()
          this.host.access.checkSendAccess(state, null)
          await assertProjectPath(entry.path)
          this.host.access.checkSendAccess(state, null)
          const verifyGoal = (current: Goal | null) => {
            this.host.access.checkSendAccess(state, null)
            if (!canChangeGoal(change, current, expectedGoalId))
              throw new RemoteActionError("goal_changed", "Goal changed")
            return current
          }
          const current = verifyGoal(await this.freshGoal(state))
          if (
            activating
            && Object.values(settings).some((value) => value !== undefined)
          ) {
            const turn =
              started?.turn
              ?? prepareTurn(this.host.models(), state.activeModel, false, {
                ...settings,
                text: objective ?? current!.objective,
              }).resolve(state.activeModel, state.activeEffort)
            // Apply the same explicit settings as ordinary sends, without
            // creating a paid turn. Native goals may start work immediately.
            const { input: _input, ...overrides } = turn.params
            if (Object.keys(overrides).length) {
              if (!draft) await checkScope()
              const settingsRevision = state.settingsRevision
              await this.host.rpc.call("thread/settings/update", {
                threadId: nativeId,
                ...overrides,
              })
              this.host.access.checkSendAccess(state, null)
              if (settingsRevision === state.settingsRevision) {
                if (turn.model) state.activeModel = turn.model
                state.activeEffort = turn.reasoning
                if (turn.plan !== undefined) state.plan = turn.plan
                if (turn.fast !== undefined) state.fast = turn.fast
              }
              await this.host.refreshProjects()
              await assertProjectPath(entry.path)
              this.host.access.checkSendAccess(state, null)
              verifyGoal(await this.freshGoal(state))
            }
          }
          // The native protocol accepts threadId only, not a compare-and-set
          // token. Recheck as late as possible; independent App Servers may
          // still replace the goal between this check and the native write.
          if (!draft) await checkScope()
          if (state.busy && (activating || !this.host.canControlTurn(state)))
            throw new RemoteActionError("busy", "Conversation is active")
          verifyGoal(state.goal)
          checkPlan(state.plan)
          const revision = state.goalRevision
          const incarnation = state.goalIncarnation
          const record = (status: "sent" | "pending" | "unknown") => {
            this.host.requests.set(key(threadId), status)
            this.host.requests.set(key(nativeId), status)
          }
          record("pending")
          dispatched = true
          const result = object(
            await this.host.rpc.call(
              change === "clear" ? "thread/goal/clear" : "thread/goal/set",
              {
                threadId: nativeId,
                origin: "user",
                ...(change !== "clear" && {
                  status: change === "pause" ? "paused" : "active",
                }),
                ...(change === "create" && { objective: objective?.trim() }),
              },
            ),
          )
          record("sent")
          await this.host.refreshProjects()
          this.host.access.checkSendAccess(state, null)
          // Notifications can precede the acknowledgement, including a newer state.
          const goal =
            change === "clear" ? null : (
              nativeGoal(result.goal, nativeId, incarnation)
            )
          if (state.goalRevision === revision) {
            if (goal === undefined)
              throw new RemoteActionError(
                "dispatch_unknown",
                "Goal response invalid",
              )
            if (!goal && state.goal) state.goalIncarnation++
            this.setGoal(state, goal)
          }
          // Bind only the exact acknowledged goal, including a notification
          // that beat the response. A replacement cannot inherit this grant.
          if (
            activating
            && goal?.status === "active"
            && state.goal?.status === "active"
            && state.goal.identity === goal.identity
            && state.goalIncarnation === incarnation
          ) {
            state.managedGoalId = goal.identity
            if (this.host.sharedDaemon() && state.turnId && !state.control)
              this.host.grantControl(state, "manual")
          }
        } catch (err) {
          const rejected =
            err instanceof RemoteActionError
            && (err.code === "codex_rejected"
              || err.code === "goal_unavailable")
          if (dispatched && !rejected) {
            this.host.requests.set(key(threadId), "unknown")
            this.host.requests.set(key(nativeId), "unknown")
            this.refreshViewedGoal(state)
          } else {
            this.host.requests.delete(key(threadId))
            this.host.requests.delete(key(nativeId))
            if (draft && !state.goal && !state.busy) {
              await this.host.restoreDraft(state, draft)
              void this.host.rpc
                .call("thread/unsubscribe", { threadId: nativeId })
                .catch(() => {})
            }
          }
          throw err
        }
      },
      activating,
      !activating,
    )
  }
}

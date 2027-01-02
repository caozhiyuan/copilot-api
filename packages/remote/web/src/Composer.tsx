import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MutableRefObject,
} from "react"
import type { Snapshot } from "../../src/server/codex"

import { GoalControls, goalSummary } from "./GoalControls"
import { ContextUsage } from "./ContextUsage"
import { ComposerAttachments } from "./ComposerAttachments"
import { ComposerTools } from "./ComposerTools"
import type { useComposer } from "./useComposer"
import type { HomeGoal } from "./conversation-actions"
import { Icon } from "./Icon"
import {
  SkillPicker,
  dollarSkillTrigger,
  slashSkillTrigger,
  hasSkillMention,
  insertSkill,
  type SkillScope,
} from "./SkillPicker"

export function Composer({
  composer,
  state,
  live,
  working,
  steering,
  error,
  setError,
  actionPending,
  csrf,
  onUnauthorized,
  action,
  send,
}: {
  composer: ReturnType<typeof useComposer>
  state: Snapshot | null
  live: boolean
  working: boolean
  steering: boolean
  error: string
  setError: (message: string) => void
  actionPending: MutableRefObject<boolean>
  csrf?: string
  onUnauthorized: () => void
  action: (
    path: string,
    data: object,
    onError?: (message: string, code?: string) => void,
    homeGoal?: HomeGoal,
  ) => Promise<boolean>
  send: (event: FormEvent<HTMLFormElement>) => Promise<void>
}) {
  const {
    draft,
    setDraft,
    skill,
    setSkill,
    setPlan,
    setFast,
    attach,
    composing,
    plan,
    fast,
    canSend,
    canCompose,
    active,
    homeProject,
    canWrite,
    stopTurnId,
    canSwitch,
    canSteer,
  } = composer
  const textarea = useRef<HTMLTextAreaElement>(null)
  const [picker, setPicker] = useState<{
    scope: string
    target: SkillScope
    trigger: NonNullable<ReturnType<typeof slashSkillTrigger>>
    text: string
  }>()
  const scope =
    active ? "thread:" + active.id
    : homeProject ? "project:" + homeProject
    : ""
  const pickerAllowed = !!scope && canSwitch && !!csrf
  const pickerOpen =
    pickerAllowed && picker?.scope === scope && draft === picker.text
  useEffect(() => {
    if (!pickerOpen) setPicker(undefined)
  }, [pickerOpen])
  function closePicker() {
    setPicker(undefined)
    requestAnimationFrame(() => textarea.current?.focus())
  }
  function openPicker(
    trigger: NonNullable<ReturnType<typeof slashSkillTrigger>>,
    text: string,
  ) {
    if (!pickerAllowed || actionPending.current) return
    if (skill && hasSkillMention(text, skill)) {
      setError("Remove the selected skill before choosing another.")
      return
    }
    setPicker({
      scope,
      target: active ? { threadId: active.id } : { projectId: homeProject },
      trigger,
      text,
    })
  }
  const [goalDialog, setGoalDialog] = useState<{
    scope: string
    draftId?: string
    projectId?: string
    initial: string
    command: boolean
  }>()
  const [dismissed, setDismissed] = useState(false)
  const [option, setOption] = useState(0)
  const [ime, setIme] = useState(false)
  const goalOpen =
    !!goalDialog
    && (goalDialog.draftId ?
      active?.projectId === goalDialog.projectId
      && (active?.id === goalDialog.draftId
        || state?.materializedDraftId === goalDialog.draftId)
    : goalDialog.scope === scope)
  useEffect(() => {
    if (!goalOpen) setGoalDialog(undefined)
  }, [goalOpen])
  const choices =
    (
      scope
      && live
      && !working
      && !ime
      && !dismissed
      && !pickerOpen
      && !goalOpen
      && /^\/[a-z]*$/.test(draft)
    ) ?
      (["/skills", "/goal"] as const).filter((name) => name.startsWith(draft))
    : []
  function choose(command: "/skills" | "/goal", initial = "") {
    setDismissed(true)
    if (!scope || !canWrite || actionPending.current) return
    if (command === "/skills") {
      if (!pickerAllowed) {
        setError("Choose a skill after the current turn ends.")
        return
      }
      openPicker({ start: 0, end: draft.length, query: initial }, draft)
    } else
      setGoalDialog({
        scope,
        projectId: homeProject || undefined,
        initial,
        command: true,
      })
  }
  function updateDraft(text: string, cursor: number, isComposing: boolean) {
    setDismissed(false)
    setOption(0)
    const trigger = dollarSkillTrigger(draft, text, cursor)
    setDraft(text, cursor)
    if (!isComposing && trigger) openPicker(trigger, text)
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    if (composing.current) {
      event.preventDefault()
      return
    }
    const goal = /^\s*\/goal(?:\s+([\s\S]*))?\s*$/.exec(draft)
    if (goal || goalOpen) {
      event.preventDefault()
      if (!scope) {
        setError("Choose a project or conversation before starting a goal.")
        return
      }
      if (goal && !goalOpen) choose("/goal", goal[1]?.trim() ?? "")
      return
    }
    if (choices.length) {
      event.preventDefault()
      choose(choices[option] ?? choices[0])
      return
    }
    const trigger = slashSkillTrigger(draft)
    if (trigger || pickerOpen) {
      event.preventDefault()
      if (trigger && !pickerOpen) {
        if (pickerAllowed) openPicker(trigger, draft)
        else
          setError(
            scope ?
              "Choose a skill after the current turn ends and Remote reconnects."
            : "Choose a project or conversation before choosing a skill.",
          )
      }
      return
    }
    void send(event)
  }
  const showStop = state?.busy && !state.compacting && !state.takeoverTurnId
  let placeholder = "Message Codex…"
  if (!canCompose) placeholder = "Choose a conversation first"
  else if (state?.compacting) placeholder = "Compacting context…"
  else if (state?.takeoverTurnId) placeholder = "Take control to send a message"
  else if (state?.busy) placeholder = "Send to current turn…"
  return (
    <div className="compose">
      {(error || state?.error) && (
        <p role="alert" className="error">
          {error || state?.error}
        </p>
      )}
      {!live && (
        <p role="status" className="connection-warning">
          Connection lost. Running tasks continue; controls are unavailable
          until reconnect.
        </p>
      )}
      {active && state?.takeoverTurnId && !state.compacting && (
        <button
          type="button"
          className="goal-chip takeover"
          disabled={!canWrite}
          onClick={() =>
            void action("takeover", {
              threadId: active.id,
              expectedTurnId: state.takeoverTurnId,
            })
          }
        >
          <span>Read-only · Running elsewhere</span>
          <strong>Take control</strong>
        </button>
      )}
      {state?.goal && active && (
        <button
          type="button"
          className="goal-chip"
          disabled={!live || working}
          onClick={() => setGoalDialog({ scope, initial: "", command: false })}
        >
          <strong>Goal · {goalSummary(state.goal)}</strong>{" "}
          <span>{state.goal.objective}</span>
        </button>
      )}
      {goalOpen && goalDialog && (
        <GoalControls
          key={goalDialog.scope + ":" + (state?.goal?.identity ?? "")}
          goal={state?.goal}
          readOnly={
            !!state?.sharedDaemon && !!state.busy && !state.activeTurnId
          }
          plan={plan}
          initial={goalDialog.initial}
          live={live}
          error={error}
          busy={!!state?.busy}
          working={working}
          onClose={() => {
            setGoalDialog(undefined)
            textarea.current?.focus()
          }}
          onChange={async (change, requestId, objective, expectedGoalId) => {
            const { model, effort, plan, fast } = composer.messageContent()
            let dispatchUnknown = false
            const onError = (message: string, code?: string) => {
              dispatchUnknown = code === "dispatch_unknown"
              setError(message)
            }
            const data = {
              change,
              requestId,
              ...(objective && { objective }),
              ...(expectedGoalId && { expectedGoalId }),
              ...((change === "create" || change === "resume") && {
                model,
                effort,
                plan,
                fast,
              }),
            }
            const ok =
              active ?
                await action("goal", { ...data, threadId: active.id }, onError)
              : change === "create" && homeProject && !plan ?
                await action("threads", { projectId: homeProject }, onError, {
                  path: "goal",
                  data,
                  onDraft: (draftId) =>
                    setGoalDialog((current) =>
                      current === goalDialog ?
                        { ...current, draftId }
                      : current,
                    ),
                })
              : false
            if (ok && goalDialog.command) setDraft("")
            return dispatchUnknown ? "dispatch_unknown" : ok
          }}
        />
      )}
      <form onSubmit={submit}>
        <ComposerAttachments
          composer={composer}
          state={state}
          working={working}
        />
        {choices.length > 0 && (
          <div
            className="slash-options"
            aria-label="Commands"
            role="listbox"
            id="composer-commands"
          >
            {choices.map((command, i) => (
              <button
                type="button"
                role="option"
                aria-selected={i === option}
                key={command}
                id={"command-" + i}
                onClick={() => choose(command)}
              >
                <strong>{command}</strong>
                <span>
                  {command === "/skills" ?
                    "Choose a skill"
                  : "Manage the conversation goal"}
                </span>
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={textarea}
          aria-controls={choices.length ? "composer-commands" : undefined}
          aria-activedescendant={
            choices.length ? "command-" + option : undefined
          }
          aria-label="Message to Codex"
          placeholder={placeholder}
          disabled={
            !canCompose
            || working
            || steering
            || !live
            || (state?.busy && !state.activeTurnId)
          }
          value={draft}
          maxLength={20000}
          rows={2}
          enterKeyHint="send"
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (!files.length) return
            event.preventDefault()
            if (state?.busy) {
              setError(
                "Steering accepts text only. Attach images after the current turn ends.",
              )
              return
            }
            void attach(files)
          }}
          onChange={(event) =>
            updateDraft(
              event.target.value,
              event.target.selectionStart,
              composing.current
                || (event.nativeEvent as InputEvent).isComposing,
            )
          }
          onBlur={() => {
            composing.current = false
            setIme(false)
          }}
          onCompositionStart={() => {
            composing.current = true
            setIme(true)
          }}
          onCompositionEnd={() => {
            composing.current = false
            setIme(false)
          }}
          onKeyDown={(event) => {
            if (
              composing.current
              || event.nativeEvent.isComposing
              || event.nativeEvent.keyCode === 229
            )
              return
            if (
              choices.length
              && (event.key === "Escape"
                || event.key === "ArrowUp"
                || event.key === "ArrowDown")
            ) {
              event.preventDefault()
              if (event.key === "Escape") setDismissed(true)
              else
                setOption(
                  (i) =>
                    (i + (event.key === "ArrowDown" ? 1 : -1) + choices.length)
                    % choices.length,
                )
              return
            }
            if (
              event.key !== "Enter"
              || event.shiftKey
              || composing.current
              || event.nativeEvent.isComposing
              || event.nativeEvent.keyCode === 229
            )
              return
            event.preventDefault()
            if (
              !event.repeat
              && canCompose
              && ((canSend && canSwitch)
                || canSteer
                || !!slashSkillTrigger(draft))
              && !actionPending.current
            ) {
              event.currentTarget.form?.requestSubmit()
            }
          }}
        />
        <div className="compose-controls">
          <ComposerTools composer={composer} state={state} action={action} />
          <div className="turn-actions">
            {showStop && state.activeThreadId && (
              <button
                type="button"
                className="send-action stop-action"
                aria-label="Stop"
                title="Stop"
                disabled={!canWrite || !stopTurnId}
                onClick={() => {
                  if (stopTurnId)
                    void action("interrupt", {
                      threadId: state.activeThreadId,
                      expectedTurnId: stopTurnId,
                    })
                }}
              >
                <Icon name="stop" />
              </button>
            )}
            <button
              className="send-action primary"
              aria-label={state?.busy ? "Send to current turn" : "Send"}
              title={state?.busy ? "Send to current turn" : "Send"}
              disabled={
                state?.busy ? !canSteer : !canCompose || !canSend || !canSwitch
              }
            >
              <Icon name="send" />
            </button>
          </div>
        </div>
      </form>
      {pickerOpen && picker && csrf && (
        <SkillPicker
          scope={picker.target}
          csrf={csrf}
          query={picker.trigger.query}
          onClose={closePicker}
          onUnauthorized={onUnauthorized}
          onSelect={(selected) => {
            const inserted = insertSkill(draft, picker.trigger, selected)
            if (inserted.text.length > 20000) {
              setError("Message is too long to add this skill.")
              closePicker()
              return
            }
            setDraft(inserted.text)
            setSkill(selected, picker.trigger.start)
            closePicker()
            requestAnimationFrame(() =>
              textarea.current?.setSelectionRange(
                inserted.cursor,
                inserted.cursor,
              ),
            )
          }}
        />
      )}
      <div className="composer-footer">
        <div className="mode-badges">
          {plan && (
            <button
              type="button"
              disabled={!canSwitch}
              onClick={() => setPlan(false)}
              aria-label="Turn off Plan mode"
            >
              <Icon name="plan" />
              Plan <Icon name="close" />
            </button>
          )}
          {fast && (
            <button
              type="button"
              disabled={!canSwitch}
              onClick={() => setFast(false)}
              aria-label="Turn off Fast mode"
            >
              <Icon name="fast" />
              Fast <Icon name="close" />
            </button>
          )}
        </div>
        <span className="composer-hint">
          Enter to send · Shift+Enter for a new line · / for commands · $ for
          skills
        </span>
        {active && state?.contextUsage && (
          <ContextUsage usage={state.contextUsage} />
        )}
      </div>
    </div>
  )
}

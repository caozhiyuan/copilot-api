import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MutableRefObject,
} from "react"
import type { Snapshot } from "../../src/server/codex"
import {
  imageTypes,
  inheritedEffort,
  maxImageBytes,
  maxImages,
} from "../../src/composer"
import { GoalControls, goalSummary } from "./GoalControls"
import { ContextUsage } from "./ContextUsage"
import { CompactSelect } from "./CompactSelect"
import { Icon } from "./Icon"
import {
  SkillPicker,
  dollarSkillTrigger,
  slashSkillTrigger,
  hasSkillMention,
  insertSkill,
  type Skill,
} from "./SkillPicker"

export function useComposer(
  state: Snapshot | null,
  live: boolean,
  working: boolean,
  steering: boolean,
  setError: (message: string) => void,
) {
  const [model, setModel] = useState("")
  const [effort, setEffort] = useState("")
  const [draft, setDraftText] = useState("")
  const [skill, setSkill] = useState<Skill>()
  const setDraft = useCallback((text: string) => {
    setDraftText(text)
    setSkill((current) =>
      current && hasSkillMention(text, current) ? current : undefined,
    )
  }, [])
  const [planOverride, setPlan] = useState<boolean>()
  const [fastOverride, setFast] = useState<boolean>()
  const [images, setImages] = useState<string[]>([])
  const [reading, setReading] = useState(false)
  const imageInput = useRef<HTMLInputElement>(null)
  const imageRead = useRef(0)
  const tools = useRef<HTMLDetailsElement>(null)
  const clearDraft = useCallback(() => {
    imageRead.current++
    setReading(false)
    setImages([])
    setPlan(undefined)
    setFast(undefined)
    setDraftText("")
    setSkill(undefined)
    setModel("")
    setEffort("")
    if (tools.current) tools.current.open = false
  }, [])
  useEffect(() => {
    const dismiss = (event: Event) => {
      const menu = tools.current
      if (
        menu?.open
        && event.target instanceof Node
        && !menu.contains(event.target)
      )
        menu.open = false
    }
    document.addEventListener("pointerdown", dismiss)
    document.addEventListener("focusin", dismiss)
    return () => {
      document.removeEventListener("pointerdown", dismiss)
      document.removeEventListener("focusin", dismiss)
    }
  }, [])
  const composing = useRef(false)
  // Only send explicit overrides. The native thread owns its current settings.
  const selectedModel =
    state?.models.find((item) => item.id === (model || state.activeModel))
    ?? (!model && state?.draft ?
      state.models.find((m) => m.isDefault)
    : undefined)
  const plan = planOverride ?? state?.plan ?? false
  const fast = fastOverride ?? state?.fast ?? false
  const hasDraft = Boolean(draft || images.length || reading)
  const canSend =
    !reading
    && (!!draft.trim() || !!images.length)
    && !(images.length && selectedModel?.images === false)
  const selectedEffort = selectedModel?.efforts.includes(effort) ? effort : ""
  const active =
    state?.draft && state.draft.id === state.activeThreadId ?
      state.draft
    : state?.threads.find((item) => item.id === state.activeThreadId)
  const canWrite = live && !working
  const stopTurnId = state?.activeTurnId ?? state?.stopTurnId
  const canNavigate = canWrite && !steering
  const canSwitch = canNavigate && !state?.busy
  const canSteer = Boolean(
    canWrite
    && !steering
    && state?.busy
    && state.activeTurnId
    && state.activeThreadId
    && !state.draft
    && !reading
    && !images.length
    && !skill
    && draft.trim(),
  )

  async function attach(files: File[]) {
    if (!active || reading || !canSwitch || !files.length) return
    if (
      selectedModel?.images === false
      || files.some((file) => !imageTypes.includes(file.type))
    ) {
      setError(
        "Choose a model with image support and a PNG, JPEG or WebP file.",
      )
      return
    }
    const total = images.reduce(
      (n, url) =>
        n + Math.floor((url.split(",")[1].replace(/=+$/, "").length * 3) / 4),
      0,
    )
    if (
      images.length + files.length > maxImages
      || files.reduce((n, f) => n + f.size, total) > maxImageBytes
    ) {
      setError("Attach up to 4 images, 8 MiB total.")
      return
    }
    const read = ++imageRead.current
    setReading(true)
    setError("")
    try {
      const urls = await Promise.all(
        files.map(
          (file) =>
            new Promise<string>((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () =>
                typeof reader.result === "string" ?
                  resolve(reader.result)
                : reject(new Error("Could not load image"))
              reader.onerror = () => reject(new Error("Could not load image"))
              reader.readAsDataURL(file)
            }),
        ),
      )
      if (imageRead.current === read)
        setImages((previous) => [...previous, ...urls])
    } catch {
      if (imageRead.current === read)
        setError("Could not read the selected images.")
    } finally {
      if (imageRead.current === read) setReading(false)
    }
  }

  function messageContent() {
    return {
      text: draft.trim() ? draft : "",
      ...(images.length && { images }),
      ...(skill && { skillId: skill.id }),
      ...(planOverride !== undefined && { plan: planOverride }),
      ...(fastOverride !== undefined && { fast: fastOverride }),
      ...(model && selectedModel && { model: selectedModel.id }),
      ...(selectedEffort && { effort: selectedEffort }),
    }
  }

  return {
    model,
    setModel,
    setEffort,
    draft,
    setDraft,
    skill,
    setSkill,
    setPlan,
    setFast,
    images,
    setImages,
    reading,
    attach,
    imageInput,
    tools,
    clearDraft,
    composing,
    selectedModel,
    plan,
    fast,
    hasDraft,
    canSend,
    selectedEffort,
    active,
    canWrite,
    stopTurnId,
    canNavigate,
    canSwitch,
    canSteer,
    messageContent,
  }
}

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
  action: (path: string, data: object) => Promise<boolean>
  send: (event: FormEvent<HTMLFormElement>) => Promise<void>
}) {
  const {
    model,
    setModel,
    setEffort,
    draft,
    setDraft,
    skill,
    setSkill,
    setPlan,
    setFast,
    images,
    setImages,
    reading,
    attach,
    imageInput,
    tools,
    composing,
    selectedModel,
    plan,
    fast,
    canSend,
    selectedEffort,
    active,
    canWrite,
    stopTurnId,
    canSwitch,
    canSteer,
  } = composer
  const textarea = useRef<HTMLTextAreaElement>(null)
  const [picker, setPicker] = useState<{
    threadId: string
    trigger: NonNullable<ReturnType<typeof slashSkillTrigger>>
    text: string
  }>()
  const pickerAllowed = !!active && canSwitch && !!csrf
  const pickerOpen =
    pickerAllowed && picker?.threadId === active?.id && draft === picker.text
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
    if (!pickerAllowed || !active || actionPending.current) return
    if (skill && hasSkillMention(text, skill)) {
      setError("Remove the selected skill before choosing another.")
      return
    }
    setPicker({ threadId: active.id, trigger, text })
  }
  const [goalDialog, setGoalDialog] = useState<{
    threadId: string
    initial: string
    command: boolean
  }>()
  const [dismissed, setDismissed] = useState(false)
  const [option, setOption] = useState(0)
  const [ime, setIme] = useState(false)
  const goalOpen = live && !!active && goalDialog?.threadId === active.id
  useEffect(() => {
    if (!goalOpen) setGoalDialog(undefined)
  }, [goalOpen])
  const choices =
    (
      active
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
    if (!active || !canWrite || actionPending.current) return
    if (command === "/skills") {
      if (!pickerAllowed) {
        setError("Choose a skill after the current turn ends.")
        return
      }
      openPicker({ start: 0, end: draft.length, query: initial }, draft)
    } else setGoalDialog({ threadId: active.id, initial, command: true })
  }
  function updateDraft(text: string, cursor: number, isComposing: boolean) {
    setDismissed(false)
    setOption(0)
    const trigger = dollarSkillTrigger(draft, text, cursor)
    setDraft(text)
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
            "Choose a skill after the current turn ends and Remote reconnects.",
          )
      }
      return
    }
    void send(event)
  }
  const showStop = state?.busy && !state.compacting && !state.takeoverTurnId
  let placeholder = "Message Codex…"
  if (!active) placeholder = "Choose a conversation first"
  else if (state?.compacting) placeholder = "Compacting context…"
  else if (state?.takeoverTurnId) placeholder = "Take control to send a message"
  else if (state?.busy) placeholder = "Send to current turn…"
  const defaultEffort = inheritedEffort(
    state?.activeEffort ?? null,
    !!model && model !== state?.activeModel,
    selectedModel?.efforts,
  )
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
          onClick={() =>
            setGoalDialog({ threadId: active.id, initial: "", command: false })
          }
        >
          <strong>Goal · {goalSummary(state.goal)}</strong>{" "}
          <span>{state.goal.objective}</span>
        </button>
      )}
      {goalOpen && goalDialog && active && (
        <GoalControls
          key={active.id + ":" + (state?.goal?.identity ?? "")}
          goal={state?.goal}
          readOnly={
            !!state?.sharedDaemon && !!state.busy && !state.activeTurnId
          }
          plan={plan}
          initial={goalDialog.initial}
          error={error}
          busy={!!state?.busy}
          working={working}
          onClose={() => {
            setGoalDialog(undefined)
            textarea.current?.focus()
          }}
          onChange={async (change, requestId, objective, expectedGoalId) => {
            const { model, effort, plan, fast } = composer.messageContent()
            const ok = await action("goal", {
              threadId: active.id,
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
            })
            if (ok && goalDialog.command) setDraft("")
            return ok
          }}
        />
      )}
      <form onSubmit={submit}>
        <input
          ref={imageInput}
          hidden
          type="file"
          multiple
          accept={imageTypes.join(",")}
          aria-label="Choose images"
          disabled={!canSwitch}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ""
            void attach(files)
          }}
        />
        {(images.length > 0 || reading) && (
          <div className="attachments">
            {images.map((url, i) => (
              <button
                type="button"
                key={i}
                disabled={working}
                aria-label={`Remove image ${i + 1}`}
                onClick={() =>
                  setImages((list) => list.filter((_, index) => index !== i))
                }
              >
                <img src={url} alt={`Attachment ${i + 1}`} />
                <Icon name="close" />
              </button>
            ))}
            {reading && <span role="status">Reading images…</span>}
          </div>
        )}
        {images.length > 0 && selectedModel?.images === false && (
          <p className="error">
            Select an image-capable model or remove the images.
          </p>
        )}
        {state?.busy && (images.length > 0 || reading || skill) && (
          <p className="connection-warning">
            Steering accepts text only. Remove attachments or selected skills to
            steer, or keep them for your next message.
          </p>
        )}
        {skill && (
          <div className="selected-skill">
            <span>Skill: ${skill.name}</span>
            <button
              type="button"
              aria-label="Remove selected skill"
              disabled={working}
              onClick={() => {
                setDraft(
                  draft
                    .split(/(\s+)/)
                    .filter((part) => part !== "$" + skill.name)
                    .join(""),
                )
                setSkill(undefined)
              }}
            >
              <Icon name="close" />
            </button>
          </div>
        )}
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
            !active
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
              && active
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
          <div className="options">
            <details
              className="composer-tools"
              ref={tools}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.currentTarget.open = false
                  event.currentTarget.querySelector("summary")?.focus()
                }
              }}
            >
              <summary
                aria-label="Conversation tools"
                title="Conversation tools"
              >
                <Icon name="plus" />
              </summary>
              <div
                className="select-menu"
                onClick={() => {
                  if (tools.current) tools.current.open = false
                }}
              >
                <button
                  type="button"
                  disabled={
                    !active
                    || !canSwitch
                    || reading
                    || selectedModel?.images === false
                    || images.length >= maxImages
                  }
                  onClick={() => imageInput.current?.click()}
                >
                  <Icon name="image" />
                  Add images
                </button>
                <button
                  type="button"
                  aria-pressed={plan}
                  disabled={!active || !canSwitch}
                  onClick={() => setPlan(!plan)}
                >
                  <Icon name="plan" />
                  Plan mode{plan && <Icon name="check" />}
                </button>
                <button
                  type="button"
                  aria-pressed={fast}
                  disabled={
                    !active || !canSwitch || (!fast && !selectedModel?.fast)
                  }
                  onClick={() => setFast(!fast)}
                >
                  <Icon name="fast" />
                  Fast mode
                  {fast ?
                    <Icon name="check" />
                  : !selectedModel?.fast && <small>Unavailable</small>}
                </button>
                <button
                  type="button"
                  disabled={!active || !!state?.draft || !canSwitch}
                  onClick={() => {
                    if (active) void action("compact", { threadId: active.id })
                  }}
                >
                  <Icon name="compact" />
                  Compact context
                </button>
              </div>
            </details>
            <CompactSelect
              label="Model"
              value={model}
              disabled={!canSwitch}
              choices={[
                { value: "", label: state?.activeModel || "Default model" },
                ...(state?.models
                  .filter((item) => item.id !== state.activeModel)
                  .map((item) => ({
                    value: item.id,
                    label: item.name,
                  })) ?? []),
              ]}
              onChange={(value) => {
                setModel(value)
                setEffort("")
                if (
                  !state?.models.find(
                    (m) => m.id === (value || state.activeModel),
                  )?.fast
                )
                  setFast(state?.fast ? false : undefined)
              }}
            />
            {selectedModel && selectedModel.efforts.length > 0 && (
              <CompactSelect
                label="Reasoning"
                value={selectedEffort}
                disabled={!canSwitch}
                choices={[
                  {
                    value: "",
                    label: defaultEffort || "Default",
                  },
                  ...selectedModel.efforts
                    .filter((value) => value !== defaultEffort)
                    .map((value) => ({
                      value,
                      label: value,
                    })),
                ]}
                onChange={setEffort}
              />
            )}
          </div>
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
                state?.busy ? !canSteer : !active || !canSend || !canSwitch
              }
            >
              <Icon name="send" />
            </button>
          </div>
        </div>
      </form>
      {pickerOpen && picker && csrf && (
        <SkillPicker
          threadId={picker.threadId}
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
            setSkill(selected)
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

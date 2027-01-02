import type { Snapshot } from "../../src/server/codex"
import { inheritedEffort, maxImages } from "../../src/composer"
import type { useComposer } from "./useComposer"
import { CompactSelect } from "./CompactSelect"
import { Icon } from "./Icon"

type ComposerState = ReturnType<typeof useComposer>

export function ComposerTools({
  composer,
  state,
  action,
}: {
  composer: ComposerState
  state: Snapshot | null
  action: (path: string, data: object) => Promise<boolean>
}) {
  const {
    tools,
    active,
    canCompose,
    canSwitch,
    reading,
    selectedModel,
    images,
    imageInput,
    plan,
    setPlan,
    fast,
    setFast,
    model,
    setModel,
    setEffort,
    selectedEffort,
  } = composer
  const defaultEffort = inheritedEffort(
    state?.activeEffort ?? null,
    !!model && model !== state?.activeModel,
    selectedModel?.efforts,
  )
  return (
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
        <summary aria-label="Conversation tools" title="Conversation tools">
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
              !canCompose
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
            disabled={!canCompose || !canSwitch}
            onClick={() => setPlan(!plan)}
          >
            <Icon name="plan" />
            Plan mode{plan && <Icon name="check" />}
          </button>
          <button
            type="button"
            aria-pressed={fast}
            disabled={
              !canCompose || !canSwitch || (!fast && !selectedModel?.fast)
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
        disabled={!canCompose || !canSwitch}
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
            !state?.models.find((m) => m.id === (value || state.activeModel))
              ?.fast
          )
            setFast(state?.fast ? false : undefined)
        }}
      />
      {selectedModel && selectedModel.efforts.length > 0 && (
        <CompactSelect
          label="Reasoning"
          value={selectedEffort}
          disabled={!canCompose || !canSwitch}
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
  )
}

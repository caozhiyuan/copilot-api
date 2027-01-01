import type { Snapshot } from "../../src/server/codex"
import { imageTypes } from "../../src/composer"
import type { useComposer } from "./useComposer"
import { Icon } from "./Icon"

type ComposerState = ReturnType<typeof useComposer>

export function ComposerAttachments({
  composer,
  state,
  working,
}: {
  composer: ComposerState
  state: Snapshot | null
  working: boolean
}) {
  const {
    imageInput,
    canSwitch,
    attach,
    images,
    reading,
    setImages,
    selectedModel,
    skill,
    setSkill,
    draft,
    setDraft,
  } = composer
  return (
    <>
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
    </>
  )
}

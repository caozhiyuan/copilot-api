import { inheritedEffort, type MessageOptions } from "../composer"
import { RemoteActionError } from "./codex-errors"
import { clip, MAX_TEXT } from "./codex-messages"
import type { NativeSkill } from "./codex-skills"
import type { Model } from "./codex-types"

type TurnInput = MessageOptions & {
  text: string
  model?: string
  effort?: string
  skill?: NativeSkill
}

export type PreparedTurn = ReturnType<typeof prepareTurn>
export type ResolvedTurn = ReturnType<PreparedTurn["resolve"]>

// Validate the input before opening a thread. Resolve the final settings only
// once Codex has reported the thread's actual model and reasoning effort.
export function prepareTurn(
  models: Model[],
  activeModel: string | null,
  isDraft: boolean,
  { text, model, effort, images: attachments, plan, fast, skill }: TurnInput,
) {
  const images = attachments ?? []
  const hasText = !!text.trim()
  if ((!hasText && !images.length) || text.length > MAX_TEXT)
    throw new Error("Invalid message")
  const selected =
    models.find((m) => m.id === (model || activeModel))
    ?? (!model && isDraft ? models.find((m) => m.isDefault) : undefined)
  if (
    (model && !selected)
    || (effort && (model || !isDraft) && !selected?.efforts.includes(effort))
  )
    throw new Error("Unsupported model or effort")

  function checkTarget(id: string | undefined) {
    const target = models.find((m) => m.id === id)
    if (
      (fast && !target?.fast)
      || (images.length && target?.images === false)
      || (plan !== undefined && !id)
      || (effort && !target?.efforts.includes(effort))
    )
      throw new RemoteActionError(
        "unsupported_options",
        "Unsupported model settings",
      )
    return target
  }

  function resolve(current: string | null, currentEffort: string | null) {
    const id = model || current || selected?.id
    const target = checkTarget(id)
    // Sending null in a Plan toggle resets Codex to its model default.
    const reasoning =
      effort ?? inheritedEffort(currentEffort, id !== current, target?.efforts)
    const params = {
      input: [
        ...(hasText ? [{ type: "text", text, text_elements: [] }] : []),
        ...images.map((url) => ({ type: "image", url })),
        ...(skill ?
          [{ type: "skill", name: skill.name, path: skill.path }]
        : []),
      ],
      ...(plan !== undefined ?
        {
          collaborationMode: {
            mode: plan ? "plan" : "default",
            settings: {
              model: id,
              reasoning_effort: reasoning,
              developer_instructions: null,
            },
          },
        }
      : {
          ...(model && { model }),
          ...(reasoning && (effort || id !== current) && { effort: reasoning }),
        }),
      ...(fast !== undefined && { serviceTier: fast ? "priority" : null }),
    }
    return { params, model, reasoning, plan, fast }
  }

  return {
    title: clip(text.replace(/\s+/g, " ").trim(), 100) || "Image",
    needsConfiguredModel: !model && Boolean(effort || fast || images.length),
    checkDraftModel(configured?: string) {
      const id = model || configured || selected?.id
      if (id) checkTarget(id)
    },
    resolve,
  }
}

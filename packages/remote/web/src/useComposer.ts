import { useCallback, useEffect, useRef, useState } from "react"
import type { Snapshot } from "../../src/server/codex"
import type { ProjectDefaults } from "../../src/server/codex/types"
import { imageTypes, maxImageBytes, maxImages } from "../../src/composer"
import type { Skill } from "./SkillPicker"

export function useComposer(
  state: Snapshot | null,
  live: boolean,
  working: boolean,
  steering: boolean,
  setError: (message: string) => void,
  selectedProject = "",
  defaults?: ProjectDefaults,
) {
  const [model, setModel] = useState("")
  const [effort, setEffort] = useState("")
  const [draft, setDraftText] = useState("")
  const homeProject =
    (
      state?.activeThreadId === null
      && state.projects.some((project) => project.id === selectedProject)
    ) ?
      selectedProject
    : ""
  const active =
    state?.draft && state.draft.id === state.activeThreadId ?
      state.draft
    : state?.threads.find((item) => item.id === state.activeThreadId)
  const projectId = active?.projectId ?? homeProject
  const [selection, setSelection] = useState<{
    skill: Skill
    projectId: string
    start: number
  }>()
  const skill =
    selection?.projectId === projectId ? selection?.skill : undefined
  function setSkill(skill: Skill, start: number) {
    setSelection({ skill, projectId, start })
  }
  const removeSkill = useCallback(() => {
    if (!selection) return
    const { start } = selection
    const mention = "$" + selection.skill.name
    setDraftText((text) =>
      text.startsWith(mention, start) ?
        text.slice(0, start) + text.slice(start + mention.length)
      : text,
    )
    setSelection(undefined)
  }, [selection])
  useEffect(() => {
    if (selection && selection.projectId !== projectId) removeSkill()
  }, [projectId, selection, removeSkill])
  function setDraft(text: string, cursor = text.length) {
    setDraftText(text)
    if (!selection) return
    // Track the inserted mention across edits on either side. Never rebind
    // to a same-named shell variable if the mention itself was edited.
    const { start } = selection
    const end = start + 1 + selection.skill.name.length
    const shifted = start + text.length - draft.length
    if (
      cursor <= shifted
      && text.endsWith(draft.slice(start))
      && (shifted === 0 || /\s/.test(text[shifted - 1]))
    )
      setSelection({ ...selection, start: shifted })
    else if (
      cursor < end
      || !text.startsWith(draft.slice(0, end))
      || (end < text.length && !/\s/.test(text[end]))
    )
      setSelection(undefined)
  }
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
    setSelection(undefined)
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
  // Show native settings but only send explicit user overrides.
  const defaultModel = state?.activeModel ?? defaults?.model ?? null
  const nativeEffort = state?.activeEffort ?? defaults?.effort ?? null
  const selectedModel =
    state?.models.find((item) => item.id === (model || defaultModel))
    ?? (!model && !defaultModel && (state?.draft || homeProject) ?
      state?.models.find((m) => m.isDefault)
    : undefined)
  const plan = planOverride ?? state?.plan ?? false
  const fast = fastOverride ?? state?.fast ?? false
  const hasDraft = Boolean(draft || images.length || reading)
  const canSend =
    !reading
    && (!!draft.trim() || !!images.length)
    && !(images.length && selectedModel?.images === false)
  // An asynchronous default arriving after the user picked an effort must
  // not silently discard that override. Native dispatch validates options.
  const selectedEffort =
    state?.draft || homeProject || selectedModel?.efforts.includes(effort) ?
      effort
    : ""
  const canCompose = Boolean(active || homeProject)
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
    if (!canCompose || reading || !canSwitch || !files.length) return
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
    removeSkill,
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
    defaultModel,
    nativeEffort,
    plan,
    fast,
    hasDraft,
    canSend,
    canCompose,
    homeProject,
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

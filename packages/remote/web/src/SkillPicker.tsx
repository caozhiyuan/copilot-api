import { useEffect, useId, useRef, useState } from "react"
import { api, HttpError } from "./api"
import type { RemoteSkill } from "../../src/composer"
import { Icon } from "./Icon"

export type Skill = RemoteSkill
export type SkillScope = { threadId: string } | { projectId: string }

type SkillTrigger = { start: number; end: number; query: string }

export function slashSkillTrigger(text: string): SkillTrigger | undefined {
  const match = /^\s*\/skills(?:[ \t]+([^\n]*))?\s*$/.exec(text)
  if (match)
    return { start: 0, end: text.length, query: match[1]?.trim() ?? "" }
}

export function dollarSkillTrigger(
  previous: string,
  text: string,
  cursor: number,
): SkillTrigger | undefined {
  const match = /(?:^|\s)\$([\w-]*)$/.exec(text.slice(0, cursor))
  if (!match) return
  const start = cursor - match[1].length - 1
  // A canceled picker leaves its literal dollar in the draft. Do not reopen
  // it just because the user keeps typing or edits the existing mention.
  if (previous[start] === "$") return
  return { start, end: cursor, query: match[1] }
}

export function hasSkillMention(text: string, skill: Skill) {
  return text.split(/\s+/).includes("$" + skill.name)
}

export function insertSkill(text: string, trigger: SkillTrigger, skill: Skill) {
  const before = text.slice(0, trigger.start)
  const after = text.slice(trigger.end)
  const mention = "$" + skill.name
  const spacer = /^\s/.test(after) ? "" : " "
  return {
    text: before + mention + spacer + after,
    cursor: (before + mention + spacer).length,
  }
}

export function SkillPicker({
  scope,
  csrf,
  query: initialQuery,
  onSelect,
  onClose,
  onUnauthorized,
}: {
  scope: SkillScope
  csrf: string
  query: string
  onSelect: (skill: Skill) => void
  onClose: () => void
  onUnauthorized: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const headingId = useId()
  const [query, setQuery] = useState(initialQuery)
  const [skills, setSkills] = useState<Skill[]>()
  const [error, setError] = useState("")
  const [index, setIndex] = useState(0)
  const filtered =
    skills?.filter((skill) =>
      (skill.name + " " + skill.description)
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    ) ?? []

  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    search.current?.focus()
    return () => {
      if (node?.open) node.close()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void api<{ skills: Skill[] }>(
      "skills/list",
      scope,
      csrf,
      controller.signal,
    ).then(
      (result) => {
        if (!controller.signal.aborted) setSkills(result.skills)
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        if (reason instanceof HttpError && reason.status === 401)
          onUnauthorized()
        else setError("Unable to load skills. Close and try again.")
      },
    )
    return () => controller.abort()
  }, [scope, csrf, onUnauthorized])

  return (
    <dialog
      ref={dialog}
      className="skill-dialog archive-dialog"
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="skill-header">
        <h2 id={headingId}>Choose a skill</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close skills"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <input
        ref={search}
        type="search"
        aria-label="Search skills"
        placeholder="Search skills…"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setIndex(0)
        }}
        onKeyDown={(event) => {
          if (
            event.nativeEvent.isComposing
            || event.nativeEvent.keyCode === 229
          )
            return
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault()
            const next = Math.max(
              0,
              Math.min(
                filtered.length - 1,
                index + (event.key === "ArrowDown" ? 1 : -1),
              ),
            )
            setIndex(next)
            dialog.current
              ?.querySelectorAll("li")
              [next]?.scrollIntoView({ block: "nearest" })
          } else if (event.key === "Enter") {
            event.preventDefault()
            if (filtered[index]) onSelect(filtered[index])
          }
        }}
      />
      <div className="skill-results">
        {error ?
          <p role="alert">{error}</p>
        : !skills ?
          <p role="status">Loading skills…</p>
        : !filtered.length ?
          <p role="status">No matching skills.</p>
        : <ul>
            {filtered.map((skill, i) => (
              <li key={skill.id}>
                <button
                  className={i === index ? "skill-highlight" : undefined}
                  type="button"
                  onClick={() => onSelect(skill)}
                >
                  <strong>${skill.name}</strong>
                  <span>{skill.description}</span>
                </button>
              </li>
            ))}
          </ul>
        }
      </div>
      <p className="skill-hint">
        Select a skill to add it to your message. Nothing is sent yet.
      </p>
    </dialog>
  )
}

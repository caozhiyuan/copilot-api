import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import { Icon } from "./Icon"

export function CompactSelect({
  label,
  value,
  choices,
  disabled,
  emptyLabel,
  leadingIcon,
  fitWithin,
  onChange,
}: {
  label: "Model" | "Reasoning" | "Project"
  value: string
  choices: { value: string; label: string }[]
  disabled: boolean
  emptyLabel?: string
  leadingIcon?: ReactNode
  fitWithin?: RefObject<HTMLDivElement>
  onChange: (value: string) => void
}) {
  const id = useId()
  const container = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const choiceIndex = choices.findIndex((choice) => choice.value === value)
  const selected = Math.max(0, choiceIndex)
  const selectedLabel =
    label === "Project" && choiceIndex < 0 && choices.length ?
      "Choose a project"
    : (choices[selected]?.label ?? emptyLabel)
  const unavailable = disabled || choices.length === 0
  const expanded = open && !unavailable
  const activeIndex = Math.min(highlight, choices.length - 1)

  useEffect(() => {
    if (unavailable) setOpen(false)
  }, [unavailable])

  useEffect(() => {
    if (!expanded) return
    const dismissOutside = (event: Event) => {
      if (
        event.target instanceof Node
        && !container.current?.contains(event.target)
      )
        setOpen(false)
    }
    document.addEventListener("pointerdown", dismissOutside)
    document.addEventListener("focusin", dismissOutside)
    return () => {
      document.removeEventListener("pointerdown", dismissOutside)
      document.removeEventListener("focusin", dismissOutside)
    }
  }, [expanded])

  useLayoutEffect(() => {
    const area = fitWithin?.current
    const anchor = trigger.current
    const menu = list.current
    if (!expanded || !area || !anchor || !menu) return
    // The homepage lives in a scrollport above the composer. A higher
    // z-index cannot escape its overflow clip; fit the menu inside it instead.
    const fit = () => {
      const bounds = area.getBoundingClientRect()
      const button = anchor.getBoundingClientRect()
      menu.style.maxHeight = ""
      const height = menu.getBoundingClientRect().height
      const above = Math.max(0, button.top - bounds.top - 7)
      const below = Math.max(0, bounds.bottom - button.bottom - 7)
      const upward = below < height && above > below
      menu.style.top = upward ? "auto" : ""
      menu.style.bottom = upward ? "calc(100% + 7px)" : ""
      menu.style.maxHeight = Math.min(height, upward ? above : below) + "px"
    }
    fit()
    const observer = new window.ResizeObserver(fit)
    observer.observe(area)
    area.addEventListener("scroll", fit)
    window.addEventListener("resize", fit)
    return () => {
      observer.disconnect()
      area.removeEventListener("scroll", fit)
      window.removeEventListener("resize", fit)
    }
  }, [expanded, fitWithin, choices.length])

  useEffect(() => {
    if (expanded)
      list.current?.children
        .item(activeIndex)
        ?.scrollIntoView({ block: "nearest" })
  }, [expanded, activeIndex])

  function choose(index: number) {
    if (unavailable || !choices[index]) return
    onChange(choices[index].value)
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <div className={"compact-select " + label.toLowerCase()} ref={container}>
      <button
        type="button"
        className="select-trigger"
        ref={trigger}
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        aria-activedescendant={expanded ? id + "-" + activeIndex : undefined}
        title={selectedLabel}
        disabled={unavailable}
        onClick={() => {
          setHighlight(selected)
          setOpen(!expanded)
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && expanded) {
            event.preventDefault()
            setOpen(false)
          } else if (event.key === "Tab") {
            setOpen(false)
          } else if (
            ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
          ) {
            event.preventDefault()
            if (!expanded)
              setHighlight(
                event.key === "End" ? choices.length - 1
                : event.key === "Home" ? 0
                : selected,
              )
            else if (event.key === "Home") setHighlight(0)
            else if (event.key === "End") setHighlight(choices.length - 1)
            else
              setHighlight(
                Math.min(
                  choices.length - 1,
                  Math.max(
                    0,
                    activeIndex + (event.key === "ArrowDown" ? 1 : -1),
                  ),
                ),
              )
            setOpen(true)
          } else if (expanded && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault()
            choose(activeIndex)
          }
        }}
      >
        {leadingIcon}
        <span>{selectedLabel}</span>
        <Icon name="chevron" />
      </button>
      {expanded && (
        <div
          className="select-menu"
          id={id}
          ref={list}
          role="listbox"
          aria-label={label}
        >
          {choices.map((choice, index) => (
            <div
              id={id + "-" + index}
              key={choice.value}
              role="option"
              aria-selected={choice.value === value}
              className={
                "select-option" + (index === activeIndex ? " active" : "")
              }
              title={choice.label}
              onMouseMove={() => setHighlight(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(index)}
            >
              <span>{choice.label}</span>
              {choice.value === value && <Icon name="check" />}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

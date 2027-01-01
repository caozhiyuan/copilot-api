import { expect, test } from "bun:test"
import {
  Window,
  type HTMLElement,
  type HTMLFormElement,
  type HTMLInputElement,
} from "happy-dom"
import { act, createElement } from "react"
import type { Root } from "react-dom/client"
import { Composer } from "../web/src/Composer"
import { useComposer } from "../web/src/useComposer"
import {
  dollarSkillTrigger,
  hasSkillMention,
  insertSkill,
  slashSkillTrigger,
} from "../web/src/SkillPicker"
import type { Snapshot } from "../src/server/codex"
import { maxGoalChars } from "../src/composer"

const skill = { id: "review-id", name: "review", description: "Review code" }

test("skill shortcuts preserve surrounding prompt and literal dollar input", () => {
  expect(slashSkillTrigger("/skills")).toEqual({ start: 0, end: 7, query: "" })
  expect(slashSkillTrigger("/skills rev")?.query).toBe("rev")
  expect(slashSkillTrigger("/skills-other")).toBeUndefined()
  expect(slashSkillTrigger("use /skills")).toBeUndefined()
  expect(dollarSkillTrigger("Price ", "Price $", 7)?.query).toBe("")
  expect(dollarSkillTrigger("$", "$HOME", 5)).toBeUndefined()
  expect(dollarSkillTrigger("a", "a$", 2)).toBeUndefined()
  expect(
    insertSkill(
      "Read $re then report",
      { start: 5, end: 8, query: "re" },
      skill,
    ),
  ).toEqual({
    text: "Read $review then report",
    cursor: 12,
  })
  expect(hasSkillMention("$review now", skill)).toBe(true)
  expect(hasSkillMention("$reviewer now", skill)).toBe(false)
})

test("composer selects a skill without sending, preserves drafts, and clears stale picker on reconnect", async () => {
  const win = new Window({ url: "https://remote.example.test" })
  win.document.body.innerHTML = '<div id="root"></div>'
  const doc = win.document
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const calls: object[] = []
  const sent: object[] = []
  const goalCalls: object[] = []
  const composerErrors: string[] = []
  let live = true
  let state = {
    activeThreadId: "thread-a",
    threads: [{ id: "thread-a", projectId: "p", title: "Test" }],
    busy: false,
    models: [],
  } as unknown as Snapshot
  let configureGoal!: () => void
  let setComposerDraft!: (text: string) => void
  function Harness() {
    const composer = useComposer(state, live, false, false, (message) =>
      composerErrors.push(message),
    )
    setComposerDraft = composer.setDraft
    configureGoal = () => {
      composer.setModel("m")
      composer.setEffort("xhigh")
      composer.setPlan(true)
      composer.setFast(true)
    }
    return createElement(Composer, {
      composer,
      state,
      live,
      working: false,
      steering: false,
      error: "",
      setError: () => {},
      csrf: "csrf-test",
      onUnauthorized: () => {},
      actionPending: { current: false },
      action: async (path, data) => {
        goalCalls.push({ path, data })
        return true
      },
      send: async (event) => {
        event.preventDefault()
        sent.push(composer.messageContent())
      },
    })
  }
  let root: Root | undefined
  try {
    for (const [name, value] of Object.entries({
      window: win,
      document: doc,
      Node: win.Node,
      navigator: win.navigator,
      FileReader: win.FileReader,
      requestAnimationFrame: win.requestAnimationFrame.bind(win),
      IS_REACT_ACT_ENVIRONMENT: true,
      fetch: (path: string, init: RequestInit) => {
        calls.push({
          path,
          body:
            typeof init.body === "string" ?
              (JSON.parse(init.body) as unknown)
            : null,
          headers: init.headers,
        })
        return Response.json({
          skills: [
            skill,
            { id: "other-id", name: "other", description: "Another skill" },
          ],
        })
      },
    }))
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value,
        writable: true,
      })
    const { createRoot } = await import("react-dom/client")
    root = createRoot(doc.querySelector("#root") as unknown as Element)
    await act(async () => root!.render(createElement(Harness)))
    const click = (selector: string) =>
      act(async () => {
        const node = doc.querySelector<HTMLElement>(selector)
        if (!node) throw new Error("Missing control " + selector)
        node.click()
      })
    const submit = () =>
      act(async () => doc.querySelector("form")!.requestSubmit())
    await act(async () => setComposerDraft("/skills rev"))
    await submit()
    expect(calls[0]).toMatchObject({
      path: "/api/skills/list",
      body: { threadId: "thread-a" },
      headers: { "X-CSRF-Token": "csrf-test" },
    })
    expect(doc.querySelectorAll(".skill-results li")).toHaveLength(1)
    expect(sent).toHaveLength(0)
    await click(".skill-results li button")
    expect(doc.querySelector("textarea")!.value).toBe("$review ")
    expect(doc.querySelector(".selected-skill")?.textContent).toContain(
      "$review",
    )
    expect(sent).toHaveLength(0)
    await act(async () => setComposerDraft("$review fix bug"))
    await submit()
    expect(sent[0]).toMatchObject({
      text: "$review fix bug",
      skillId: "review-id",
    })
    await click('[aria-label="Remove selected skill"]')
    await submit()
    expect(sent[1]).not.toHaveProperty("skillId")
    await act(async () => setComposerDraft("/skills"))
    await submit()
    await click('[aria-label="Close skills"]')
    expect(doc.querySelector("textarea")!.value).toBe("/skills")
    expect(sent).toHaveLength(2)
    await submit()
    live = false
    await act(async () => root!.render(createElement(Harness)))
    expect(doc.querySelector(".skill-dialog")).toBeNull()
    live = true
    state = {
      ...state,
      activeThreadId: "thread-b",
      threads: [{ ...state.threads[0], id: "thread-b" }],
    }
    await act(async () => root!.render(createElement(Harness)))
    expect(doc.querySelector(".skill-dialog")).toBeNull()
    await submit()
    expect(calls.at(-1)).toMatchObject({ body: { threadId: "thread-b" } })
    await click('[aria-label="Close skills"]')
    await act(async () => setComposerDraft("Read "))
    const input = doc.querySelector("textarea")!
    const setter = Object.getOwnPropertyDescriptor(
      win.HTMLTextAreaElement.prototype,
      "value",
    )?.set?.bind(input)
    expect(setter).toBeDefined()
    await act(async () => {
      setter!("Read $rev")
      input.setSelectionRange(9, 9)
      input.dispatchEvent(new win.Event("input", { bubbles: true }))
    })
    expect(doc.querySelector(".skill-dialog")).not.toBeNull()
    const search = doc.querySelector<HTMLInputElement>(
      '[aria-label="Search skills"]',
    )!
    await act(async () => {
      search.dispatchEvent(
        new win.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          isComposing: true,
        }),
      )
    })
    expect(doc.querySelector(".skill-dialog")).not.toBeNull()
    await click(".skill-results li button")
    expect(input.value).toBe("Read $review ")
    const type = (text: string) =>
      act(async () => {
        setter!(text)
        input.setSelectionRange(text.length, text.length)
        input.dispatchEvent(new win.Event("input", { bubbles: true }))
      })
    const key = (value: string, isComposing = false) =>
      act(async () => {
        input.dispatchEvent(
          new win.KeyboardEvent("keydown", {
            key: value,
            bubbles: true,
            cancelable: true,
            isComposing,
          }),
        )
      })
    await type("/")
    expect(doc.querySelectorAll(".slash-options button")).toHaveLength(2)
    await key("ArrowDown")
    await key("Enter", true)
    expect(doc.querySelector(".goal-dialog")).toBeNull()
    await key("Enter")
    expect(doc.querySelector(".goal-dialog")).not.toBeNull()
    await click(".goal-dialog > button")
    await type("/g")
    expect(doc.querySelectorAll(".slash-options button")).toHaveLength(1)
    await click(".slash-options button")
    expect(doc.querySelector(".goal-dialog")).not.toBeNull()
    await click(".goal-dialog > button")
    state = {
      ...state,
      models: [
        {
          id: "m",
          name: "Model",
          efforts: ["xhigh"],
          isDefault: true,
          fast: true,
          images: true,
        },
      ],
    }
    await act(async () => {
      root!.render(createElement(Harness))
    })
    await act(async () => {
      configureGoal()
    })
    await type("/goal Write tests")
    await key("Enter")
    const planToggle = ".composer-tools button:nth-child(2)"
    const blockedForm = doc.querySelector<HTMLFormElement>(".goal-dialog form")!
    expect(doc.querySelector(".goal-dialog")?.textContent).toContain(
      "Turn off Plan mode",
    )
    expect(blockedForm.querySelector("button")!.disabled).toBe(true)
    await act(async () => blockedForm.requestSubmit())
    expect(goalCalls).toHaveLength(0)
    await click(".goal-dialog > button")
    await click(planToggle)
    await type("/goal " + "字".repeat(maxGoalChars + 1))
    await key("Enter")
    const oversized = doc.querySelector<HTMLFormElement>(".goal-dialog form")!
    expect(oversized.querySelector("textarea")!.maxLength).toBe(maxGoalChars)
    expect(oversized.querySelector("button")!.disabled).toBe(true)
    await act(async () => oversized.requestSubmit())
    expect(goalCalls).toHaveLength(0)
    await click(".goal-dialog > button")
    await type("/goal Write tests")
    await key("Enter")
    const goalForm = doc.querySelector<HTMLFormElement>(".goal-dialog form")!
    expect(goalForm.querySelector("textarea")!.value).toBe("Write tests")
    await act(async () => goalForm.requestSubmit())
    expect(goalCalls.at(-1)).toMatchObject({
      path: "goal",
      data: {
        threadId: "thread-b",
        change: "create",
        objective: "Write tests",
        model: "m",
        effort: "xhigh",
        plan: false,
        fast: true,
      },
    })
    state = {
      ...state,
      goal: {
        identity: "a",
        status: "active",
        objective: "Write tests",
        timeUsedSeconds: 62,
      },
    }
    await act(async () => root!.render(createElement(Harness)))
    expect(doc.querySelector(".goal-chip")?.textContent).toContain("1m 2s")
    await click(planToggle)
    await click(".goal-chip")
    await click(".goal-actions button")
    expect(goalCalls.at(-1)).toMatchObject({
      data: { change: "pause", expectedGoalId: "a" },
    })
    state = { ...state, goal: { ...state.goal!, status: "paused" } }
    await act(async () => root!.render(createElement(Harness)))
    await click(".goal-chip")
    expect(doc.querySelector(".goal-dialog")?.textContent).toContain(
      "Turn off Plan mode",
    )
    expect(
      doc.querySelector(".goal-actions button")!.hasAttribute("disabled"),
    ).toBe(true)
    await click(".goal-dialog > button")
    await click(planToggle)
    await click(".goal-chip")
    await click(".goal-actions button")
    expect(goalCalls.at(-1)).toMatchObject({
      data: {
        change: "resume",
        expectedGoalId: "a",
        model: "m",
        effort: "xhigh",
        plan: false,
        fast: true,
      },
    })
    await click(".goal-chip")
    await click(".goal-actions button:last-child")
    expect(doc.querySelector(".goal-actions")?.textContent).toContain(
      "Confirm clear",
    )
    state = {
      ...state,
      goal: { ...state.goal!, identity: "b", objective: "Replacement" },
    }
    const beforeClear = goalCalls.length
    await act(async () => root!.render(createElement(Harness)))
    expect(doc.querySelector(".goal-actions")?.textContent).not.toContain(
      "Confirm clear",
    )
    await click(".goal-actions button:last-child")
    expect(goalCalls).toHaveLength(beforeClear)
    await click(".goal-actions button")
    expect(goalCalls.at(-1)).toMatchObject({
      data: { change: "clear", expectedGoalId: "b" },
    })
    await type("/sk")
    await key("Escape")
    expect(doc.querySelector(".slash-options")).toBeNull()
    await type("/skills")
    await key("Enter")
    expect(doc.querySelector(".skill-dialog")).not.toBeNull()
    await click('[aria-label="Close skills"]')
    expect(sent).toHaveLength(2)

    // The extracted tools, attachment controls and composer hook still use
    // the same file input, image limits and outgoing message content.
    state = { ...state, goal: null, busy: false }
    await act(async () => root!.render(createElement(Harness)))
    await type("Inspect")
    const imageInput =
      doc.querySelector<HTMLInputElement>('input[type="file"]')!
    const chooseFiles = async (files: InstanceType<typeof win.File>[]) => {
      Object.defineProperty(imageInput, "files", {
        value: files,
        configurable: true,
      })
      await act(async () => {
        imageInput.dispatchEvent(new win.Event("change", { bubbles: true }))
        await win.happyDOM.waitUntilComplete()
      })
    }
    const image = new win.File(["fixture"], "fixture.png", {
      type: "image/png",
    })
    await chooseFiles([
      new win.File(["fixture"], "fixture.txt", { type: "text/plain" }),
    ])
    expect(composerErrors.at(-1)).toContain("Choose a model with image support")
    await chooseFiles(Array.from({ length: 5 }, () => image))
    expect(composerErrors.at(-1)).toContain("Attach up to 4 images")
    await chooseFiles([image])
    expect(
      doc.querySelector(".attachments img")?.getAttribute("src"),
    ).toStartWith("data:image/png;base64,")
    await submit()
    expect(sent.at(-1)).toMatchObject({
      text: "Inspect",
      images: [expect.stringContaining("data:image/png;base64,")],
    })
    state = { ...state, busy: true, activeTurnId: "turn" }
    await act(async () => root!.render(createElement(Harness)))
    expect(doc.querySelector(".connection-warning")?.textContent).toContain(
      "Steering accepts text only",
    )
    await click('[aria-label="Remove image 1"]')
    expect(doc.querySelector(".attachments")).toBeNull()
  } finally {
    await act(async () => root?.unmount())
    for (const [name, value] of Object.entries(previous))
      Object.defineProperty(globalThis, name, value)
    for (const name of [
      "window",
      "document",
      "Node",
      "navigator",
      "FileReader",
      "requestAnimationFrame",
      "IS_REACT_ACT_ENVIRONMENT",
    ])
      if (!(name in previous)) Reflect.deleteProperty(globalThis, name)
    await win.happyDOM.close()
  }
})

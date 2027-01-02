import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("lists only enabled native skills in the authorized thread project and sends canonical skill input", async () => {
  await expect(remote.controller.listProjectSkills("unowned")).rejects.toThrow()
  const homepageSkills = await remote.controller.listProjectSkills("p")
  expect(remote.controller.snapshot().draft).toBeNull()
  expect(remote.controller.snapshot().threads).toEqual([])
  await remote.controller.createThread("p")
  const draft = remote.draftId()
  await expect(remote.controller.listSkills("unowned")).rejects.toThrow()
  const skills = await remote.controller.listSkills(draft)
  expect(homepageSkills).toEqual(skills)
  expect(skills[0]?.id).toMatch(/^[0-9a-f]{64}$/)
  expect(skills).toEqual([
    {
      id: skills[0].id,
      name: "review",
      description: "Review code",
    },
  ])
  expect(await remote.controller.listSkills(draft)).toEqual(skills)
  expect(JSON.stringify(skills)).not.toContain(remote.project)
  expect(JSON.stringify(skills)).not.toContain("PRIVATE_SKILL_INTERFACE")
  await expect(
    remote.controller.send(draft, "$review", undefined, undefined, "forged", {
      skillId: "0".repeat(64),
    }),
  ).rejects.toThrow()
  expect(remote.controller.snapshot().draft?.id).toBe(draft)
  await remote.controller.send(
    draft,
    "$review Check this project",
    undefined,
    undefined,
    "valid",
    { skillId: skills[0].id },
  )
  await until(() => !remote.controller.snapshot().busy)
  const last = JSON.parse(
    await readFile(join(remote.project, "last-turn.json"), "utf8"),
  ) as { input: unknown[] }
  expect(last.input).toEqual([
    { type: "text", text: "$review Check this project", text_elements: [] },
    {
      type: "skill",
      name: "review",
      path: join(remote.project, ".agents", "skills", "review", "SKILL.md"),
    },
  ])
  expect(await remote.controller.listSkills("remote-thread")).toEqual(skills)
  expect(JSON.stringify(remote.controller.snapshot())).not.toContain(".agents")
  await writeFile(join(remote.project, "fixture-disable-skill"), "")
  expect(await remote.controller.listSkills("remote-thread")).toEqual([])
  // Retrying an acknowledged dispatch does not trigger a second native turn
  // even if the skill was disabled after the original dispatch.
  await remote.controller.send(
    draft,
    "$review Check this project",
    undefined,
    undefined,
    "valid",
    { skillId: skills[0].id },
  )
  await expect(
    remote.controller.send(
      "remote-thread",
      "$review",
      undefined,
      undefined,
      "disabled",
      { skillId: skills[0].id },
    ),
  ).rejects.toThrow()
  expect(
    (await readFile(join(remote.project, "fixture-rpc.log"), "utf8")).match(
      /^turn\/start$/gm,
    ),
  ).toHaveLength(1)
})

test("skill selections cannot cross project boundaries", async () => {
  await remote.controller.close()
  const other = join(remote.root, "other")
  await mkdir(other)
  await remote.startController({
    projects: [
      { id: "p", name: "Project", path: remote.project },
      { id: "q", name: "Other", path: other },
    ],
  })
  const skills = await remote.controller.listProjectSkills("p")
  expect(await remote.controller.listProjectSkills("q")).not.toEqual(skills)
  const first = await remote.controller.createThread("p")
  expect(await remote.controller.listSkills(first)).toEqual(skills)
  const second = await remote.controller.createThread("q")
  const otherSkills = await remote.controller.listSkills(second)
  expect(otherSkills[0].id).not.toBe(skills[0].id)
  await expect(
    remote.controller.send(second, "$review", undefined, undefined, "foreign", {
      skillId: skills[0].id,
    }),
  ).rejects.toThrow()
  expect(remote.controller.snapshot().draft?.id).toBe(second)
  await remote.controller.send(
    second,
    "$review",
    undefined,
    undefined,
    "local",
    { skillId: otherSkills[0].id },
  )
  await until(() => !remote.controller.snapshot().busy)
  const last = JSON.parse(
    await readFile(join(remote.project, "last-turn.json"), "utf8"),
  ) as { input: unknown[] }
  expect(last.input).toContainEqual({
    type: "skill",
    name: "review",
    path: join(other, ".agents", "skills", "review", "SKILL.md"),
  })
})

test("native skills errors are private and do not prevent ordinary text prompts", async () => {
  await remote.controller.close()
  await remote.startController({ env: { FIXTURE_SKILLS_ERROR: "1" } })
  const draft = await remote.controller.createThread("p")
  const result = await remote.controller
    .listSkills(draft)
    .catch((error: unknown) => String(error))
  expect(result).not.toContain("PRIVATE_SKILL_LIST_ERROR")
  expect(typeof result).toBe("string")
  await expect(
    remote.controller.send(draft, "$review", undefined, undefined, "failed", {
      skillId: "0".repeat(64),
    }),
  ).rejects.toThrow()
  await remote.controller.send(
    draft,
    "Ordinary prompt",
    undefined,
    undefined,
    "plain",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "Ordinary prompt",
  )
})

test("rechecks imported project trust after in-flight skills discovery", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
    env: { FIXTURE_DELAY_SKILLS: "1" },
  })
  const draft = await remote.controller.createThread("p")
  const pending = remote.controller.listSkills(draft).then(
    () => "unexpected",
    (error: unknown) => String(error),
  )
  const trace = join(remote.project, "fixture-rpc.log")
  let listed = false
  for (let i = 0; i < 100; i++) {
    if ((await readFile(trace, "utf8")).includes("skills/list")) {
      listed = true
      break
    }
    await Bun.sleep(10)
  }
  expect(listed).toBe(true)
  allow = false
  expect(await pending).not.toBe("unexpected")
  await expect(remote.controller.listSkills(draft)).rejects.toThrow()
})

test("homepage skill discovery rechecks revocation without creating a thread", async () => {
  await remote.controller.close()
  let allow = true
  await remote.startController({
    projects: [],
    getProjects: async () =>
      allow ? [{ id: "p", name: "Project", path: remote.project }] : [],
    env: { FIXTURE_DELAY_SKILLS: "1" },
  })
  const pending = remote.controller.listProjectSkills("p").then(
    () => "unexpected",
    (error: unknown) => String(error),
  )
  const trace = join(remote.project, "fixture-rpc.log")
  let listed = false
  for (let i = 0; i < 100; i++) {
    if ((await readFile(trace, "utf8")).includes("skills/list")) {
      listed = true
      break
    }
    await Bun.sleep(10)
  }
  expect(listed).toBe(true)
  allow = false
  expect(await pending).not.toBe("unexpected")
  expect(remote.controller.snapshot().draft).toBeNull()
  expect(remote.controller.snapshot().threads).toEqual([])
})

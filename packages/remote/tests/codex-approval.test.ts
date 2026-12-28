import { expect, test } from "bun:test"
import { setupCodex, until } from "./fixtures/codex"

const remote = setupCodex()

test("accepts one native command approval and rejects duplicate resolution", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "approval",
    undefined,
    undefined,
    "1",
  )
  await until(() => remote.controller.snapshot().approvals.length === 1)
  const approval = remote.controller.snapshot().approvals[0]
  expect(approval.description).toContain("echo hi")
  await expect(
    remote.controller.approve("unknown", approval.id, "accept"),
  ).rejects.toThrow()
  await remote.controller.approve("remote-thread", approval.id, "accept")
  await expect(
    remote.controller.approve("remote-thread", approval.id, "accept"),
  ).rejects.toThrow()
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "accept",
  )
})

test("file change approval shows complete patch; unsupported permissions are rejected", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "file",
    undefined,
    undefined,
    "1",
  )
  await until(() => remote.controller.snapshot().approvals.length === 1)
  const approval = remote.controller.snapshot().approvals[0]
  expect(approval.description).toContain("+hello")
  await remote.controller.approve("remote-thread", approval.id, "decline")
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "decline",
  )
  await remote.controller.send(
    "remote-thread",
    "unsupported",
    undefined,
    undefined,
    "2",
  )
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().approvals).toEqual([])
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    "unsupported",
  )
})

test("answers native questions once, rejects invalid options, secret prompts and additional permissions", async () => {
  await remote.controller.createThread("p")
  await remote.controller.send(remote.draftId(), "ask", "m", undefined, "1", {
    plan: true,
  })
  await until(() => remote.controller.snapshot().approvals.length === 1)
  const pending = remote.controller.snapshot().approvals[0]
  expect(pending.questions?.[0].question).toBe("Which target?")
  await expect(
    remote.controller.approve(pending.threadId, pending.id, "accept"),
  ).rejects.toThrow()
  await expect(
    remote.controller.approve(pending.threadId, pending.id, ["Other", "Notes"]),
  ).rejects.toThrow()
  await remote.controller.approve(pending.threadId, pending.id, [
    "Web",
    "Notes",
  ])
  await until(() => !remote.controller.snapshot().busy)
  expect(remote.controller.snapshot().messages.map((m) => m.text)).toContain(
    JSON.stringify({ q: { answers: ["Web"] }, note: { answers: ["Notes"] } }),
  )
  await expect(
    remote.controller.approve(pending.threadId, pending.id, ["Web", "Notes"]),
  ).rejects.toThrow()
  for (const msg of ["secret", "extra-permissions"]) {
    await remote.controller.send(
      pending.threadId,
      msg,
      undefined,
      undefined,
      msg,
    )
    await until(() => !remote.controller.snapshot().busy)
    expect(remote.controller.snapshot().approvals).toEqual([])
  }
})

test("parallel approvals and user inputs belong to their exact parent even when another view is selected", async () => {
  const a = await remote.parallelTask("parallel-approval-A")
  const b = await remote.parallelTask("parallel-ask-B")
  await until(
    () =>
      remote.controller.snapshot(a.id).approvals.length === 1
      && remote.controller.snapshot(b.id).approvals.length === 1,
  )
  const approvalA = remote.controller.snapshot(a.id).approvals[0]
  const approvalB = remote.controller.snapshot(b.id).approvals[0]
  expect(approvalA.threadId).toBe(a.id)
  expect(approvalB.threadId).toBe(b.id)
  expect(
    remote.controller
      .snapshot(null)
      .threads.filter((t) => t.approvalCount === 1),
  ).toHaveLength(2)
  await expect(
    remote.controller.approve(a.id, approvalB.id, "accept"),
  ).rejects.toThrow()
  await expect(
    remote.controller.approve(b.id, approvalA.id, "accept"),
  ).rejects.toThrow()
  await remote.controller.approve(a.id, approvalA.id, "accept")
  await until(() => !remote.controller.snapshot(a.id).busy)
  expect(remote.scopedTexts(a.id)).toContain("accept")
  expect(remote.controller.snapshot(b.id).busy).toBe(true)
  expect(remote.controller.snapshot(b.id).approvals).toEqual([approvalB])
  await expect(
    remote.controller.approve(a.id, approvalA.id, "accept"),
  ).rejects.toThrow()
  await remote.controller.approve(b.id, approvalB.id, ["Web"])
  await until(() => !remote.controller.snapshot(b.id).busy)
  expect(remote.scopedTexts(b.id)).toContain('{"q":{"answers":["Web"]}}')
  expect(remote.scopedTexts(a.id)).not.toContain('{"q":{"answers":["Web"]}}')
  expect(remote.controller.snapshot(null).runningCount).toBe(0)
})

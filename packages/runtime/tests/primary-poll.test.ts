import { expect, spyOn, test } from "bun:test"

import { createPrimaryPoll } from "../src/storage/primary-poll"

test("does not admit before startup or after stop, including late completion", async () => {
  let done!: () => void
  const first = new Promise<void>((resolve) => {
    done = resolve
  })
  const poll = createPrimaryPoll(() => first, 10)
  expect(poll.healthy()).toBe(false)
  const starting = poll.start()
  poll.stop()
  done()
  await starting
  expect(poll.healthy()).toBe(false)
})

test("fails startup closed when its first check fails", async () => {
  const poll = createPrimaryPoll(() => Promise.reject(new Error("offline")), 10)
  await expect(poll.start()).rejects.toThrow("offline")
  expect(poll.healthy()).toBe(false)
  poll.stop()
})

test("coalesces an in-flight probe and fences recovery after a newer failure", async () => {
  let checks = 0
  let next!: () => void
  let started!: () => void
  const outstanding = new Promise<void>((resolve) => {
    next = resolve
  })
  const second = new Promise<void>((resolve) => {
    started = resolve
  })
  let recovered!: () => void
  const third = new Promise<void>((resolve) => {
    recovered = resolve
  })
  const poll = createPrimaryPoll(async () => {
    checks++
    if (checks === 2) {
      started()
      await outstanding
    }
    if (checks === 3) recovered()
  }, 10)
  try {
    await poll.start()
    expect(poll.healthy()).toBe(true)
    await second
    await Bun.sleep(30)
    expect(checks).toBe(2)
    poll.fail()
    next()
    await Promise.resolve()
    expect(poll.healthy()).toBe(false)
    await third
    await Bun.sleep(0)
    expect(poll.healthy()).toBe(true)
  } finally {
    next()
    poll.stop()
  }
  expect(poll.healthy()).toBe(false)
})

test("a delayed timer cannot extend the last successful check past 35 seconds", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1_000)
  const poll = createPrimaryPoll(() => Promise.resolve())
  try {
    await poll.start()
    clock.mockReturnValue(35_999)
    expect(poll.healthy()).toBe(true)
    clock.mockReturnValue(36_000)
    expect(poll.healthy()).toBe(false)
  } finally {
    poll.stop()
    clock.mockRestore()
  }
})

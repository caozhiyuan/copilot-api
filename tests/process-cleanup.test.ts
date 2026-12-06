import { afterEach, describe, expect, test } from "bun:test"

import {
  registerProcessCleanup,
  registerProcessShutdownDrain,
  resetProcessCleanupState,
  runProcessCleanups,
} from "~/lib/process-cleanup"

afterEach(() => {
  resetProcessCleanupState()
})

describe("process cleanup runtime", () => {
  test("continues running remaining cleanup handlers when drain or an earlier handler fails", async () => {
    const events: Array<string> = []

    registerProcessShutdownDrain(() => {
      events.push("drain")
      throw new Error("drain boom")
    })
    registerProcessCleanup(() => {
      events.push("first")
      throw new Error("first boom")
    })
    registerProcessCleanup(async () => {
      await Promise.resolve()
      events.push("second")
    })
    const unregisterRemoved = registerProcessCleanup(() => {
      events.push("removed")
    })
    unregisterRemoved()

    await runProcessCleanups()
    await runProcessCleanups()

    expect(events).toEqual(["drain", "first", "second"])
  })
})

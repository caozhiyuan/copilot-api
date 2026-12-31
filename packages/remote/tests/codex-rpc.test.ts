import { expect, spyOn, test } from "bun:test"
import { CodexRpc } from "../src/server/codex-rpc"

test("lost read replies release both global and per-resource slots without settling a retry", async () => {
  const rpc = new CodexRpc({
    failed: () => {},
    receive: () => {},
    startTimedOut: () => {},
    lateResponse: () => {},
  })
  const ids: number[] = []
  rpc.write = (message) => {
    ids.push(Number(message.id))
  }
  const read = (cwd: string) => rpc.readOnlyCall("thread/list", { cwd })
  const original = globalThis.setTimeout
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    if (args[1] === 6000) args[1] = 10
    return original(...args)
  }) as typeof setTimeout)
  try {
    const lost = Array.from({ length: 8 }, (_, i) =>
      expect(read(String(i))).rejects.toMatchObject({ reason: "read_timeout" }),
    )
    await expect(read("extra")).rejects.toMatchObject({
      reason: "read_timeout",
    })
    expect(ids).toHaveLength(8)
    await Promise.all(lost)
  } finally {
    clock.mockRestore()
  }
  const retry = read("0")
  rpc.respond({ id: ids[0], result: "stale" })
  await expect(read("0")).rejects.toMatchObject({ reason: "read_timeout" })
  expect(ids).toHaveLength(9)
  rpc.respond({ id: ids[8], result: "fresh" })
  expect(await retry).toBe("fresh")
})

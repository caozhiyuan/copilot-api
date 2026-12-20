import { expect, test } from "bun:test"
import { Redis } from "ioredis"

import {
  CONFIG_REVISION_CHANNEL,
  createRedisConfigRevisionNotifier,
  publishConfigRevisionOnce,
} from "../src/config/config-revision-notifier"

const redisServer = process.env.COPILOT_API_TEST_REDIS_SERVER

async function waitFor(
  condition: () => boolean | Promise<boolean>,
): Promise<void> {
  const end = Date.now() + 3_000
  while (Date.now() < end) {
    if (await condition()) return
    await Bun.sleep(15)
  }
  throw new Error("Timed out waiting for Redis test condition")
}

test("invalid Redis config and revisions are harmless", async () => {
  let called = false
  const notifier = createRedisConfigRevisionNotifier(
    "https://invalid-user:invalid-password@localhost",
    () => {
      called = true
      return Promise.resolve()
    },
  )
  notifier.publish(0)
  notifier.publish(1)
  await notifier.close()
  await notifier.close()
  expect(called).toBe(false)
  expect(await publishConfigRevisionOnce("invalid", 1)).toBe(false)
  expect(await publishConfigRevisionOnce("redis://127.0.0.1", -1)).toBe(false)
})

test("one-shot publisher times out if a server accepts but never replies", async () => {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  })
  try {
    const deadline = Date.now() + 2_000
    expect(
      await publishConfigRevisionOnce(`redis://127.0.0.1:${server.port}`, 1),
    ).toBe(false)
    expect(Date.now()).toBeLessThan(deadline)
  } finally {
    server.stop(true)
  }
})

test.skipIf(!redisServer)(
  "real Redis sends revision-only hints, coalesces refreshes, and resubscribes",
  async () => {
    const probe = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    })
    const port = probe.port
    probe.stop(true)
    const server = Bun.spawn(
      [
        redisServer!,
        "--bind",
        "127.0.0.1",
        "--port",
        String(port),
        "--save",
        "",
        "--appendonly",
        "no",
      ],
      { stdout: "ignore", stderr: "ignore" },
    )
    const url = `redis://127.0.0.1:${port}`
    const wire = new Redis(url, { retryStrategy: () => 100 })
    const monitor = wire.duplicate()
    wire.on("error", () => {})
    monitor.on("error", () => {})
    const received: Array<string> = []
    const revisions: Array<number> = []
    const blocker = Promise.withResolvers<void>()
    let failRefresh = false
    const notifier = createRedisConfigRevisionNotifier(
      url,
      async (revision) => {
        revisions.push(revision)
        if (revision === 45) await blocker.promise
        if (failRefresh) throw new Error("Configuration read failed")
      },
    )
    try {
      await waitFor(() => revisions.includes(0))
      await monitor.subscribe(CONFIG_REVISION_CHANNEL)
      monitor.on("message", (channel, payload: string) => {
        if (channel === CONFIG_REVISION_CHANNEL) received.push(payload)
      })

      notifier.publish(Number.MAX_SAFE_INTEGER + 1)
      notifier.publish(41)
      await waitFor(() => revisions.includes(41))
      expect(received).toEqual(["41"])
      expect(await publishConfigRevisionOnce(url, 43)).toBe(true)
      await waitFor(() => revisions.includes(43))
      expect(received).toEqual(["41", "43"])

      for (const invalid of [
        "",
        "0",
        "01",
        "1\n",
        "-2",
        "1e3",
        "9007199254740992",
        '{"revision":46}',
      ]) {
        await wire.publish(CONFIG_REVISION_CHANNEL, invalid)
      }
      await wire.publish(CONFIG_REVISION_CHANNEL, "45")
      await waitFor(() => revisions.includes(45))
      await wire
        .pipeline()
        .publish(CONFIG_REVISION_CHANNEL, "46")
        .publish(CONFIG_REVISION_CHANNEL, "48")
        .publish(CONFIG_REVISION_CHANNEL, "47")
        .exec()
      await waitFor(() => received.includes("47"))
      await Bun.sleep(50)
      expect(revisions).toEqual([0, 41, 43, 45])
      blocker.resolve()
      await waitFor(() => revisions.includes(48))
      expect(revisions).toEqual([0, 41, 43, 45, 48])

      // Disconnect only our isolated server's subscribers. A forced read occurs
      // after reconnect even if there is no subsequent publish to deliver.
      failRefresh = true
      expect(
        await wire.call("CLIENT", "KILL", "TYPE", "PUBSUB"),
      ).toBeGreaterThanOrEqual(2)
      await waitFor(
        () => revisions.filter((revision) => revision === 0).length === 2,
      )
      await wire.publish(CONFIG_REVISION_CHANNEL, "49")
      failRefresh = false
      // A newer numbered hint must not erase the pending forced read.
      await waitFor(
        () => revisions.filter((revision) => revision === 0).length === 3,
      )
      expect(revisions).toEqual([0, 41, 43, 45, 48, 0, 0])

      failRefresh = true
      await wire.publish(CONFIG_REVISION_CHANNEL, "50")
      await waitFor(() => revisions.includes(50))
      await notifier.close()
      await wire.publish(CONFIG_REVISION_CHANNEL, "51")
      await Bun.sleep(300)
      expect(revisions).toEqual([0, 41, 43, 45, 48, 0, 0, 50])
    } finally {
      blocker.resolve()
      await notifier.close()
      monitor.disconnect()
      wire.disconnect()
      server.kill()
      await server.exited
    }
  },
)

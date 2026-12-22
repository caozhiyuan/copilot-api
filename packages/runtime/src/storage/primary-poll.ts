// Independent per-replica freshness check. Never start a database read from a
// request on the warm path; expire the last result even if a probe stalls.
export function createPrimaryPoll(
  check: () => Promise<unknown>,
  period = 30_000,
) {
  let until = 0
  let generation = 0
  let stopped = false
  let pending: Promise<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  const fail = () => {
    until = 0
    generation++
  }
  const probe = () => {
    const before = generation
    // A five-second grace lets a scheduled check complete at the interval boundary.
    const deadline = performance.now() + period + 5_000
    pending ??= Promise.resolve()
      .then(check)
      .then(
        () => {
          if (!stopped && before === generation) until = deadline
        },
        (error: unknown) => {
          fail()
          throw error
        },
      )
      .finally(() => {
        pending = undefined
      })
    return pending
  }
  return {
    async start() {
      await probe()
      if (!stopped && !timer) {
        timer = setInterval(() => {
          void probe().catch(() => {})
        }, period)
        timer.unref()
      }
    },
    healthy: () => !stopped && performance.now() < until,
    fail,
    stop() {
      stopped = true
      fail()
      clearInterval(timer)
    },
  }
}

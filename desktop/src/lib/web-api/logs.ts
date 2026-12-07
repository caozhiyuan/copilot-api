import type {
  ClearLogsResponse,
  ServerLogRecord,
} from '@copilot-api/core/types/admin'
import {
  AdminAuthError,
  adminFetch,
  getAuthGeneration,
  getStoredAdminKey,
  requireAdminResponse,
} from './client'

const LOG_POLL_INTERVAL_MS = 3000
const GATEWAY_LOG_TIMESTAMP =
  /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]/u

function formatLocalLogTime(text: string): string {
  return text.replace(GATEWAY_LOG_TIMESTAMP, (prefix, timestamp: string) => {
    const date = new Date(timestamp)
    const time = date.getTime()
    if (!Number.isFinite(time)) return prefix
    const localTime = new Date(time - date.getTimezoneOffset() * 60_000)
    return `[${localTime.toISOString().slice(0, -1).replace('T', ' ')}]`
  })
}

export function createWebLogsAPI() {
  const logListeners = new Set<(log: ServerLogRecord) => void>()
  let logPollTimer: ReturnType<typeof setInterval> | null = null
  let logPollInFlight = false
  let lastLogSequence = 0
  let lastLogInstanceId: string | null = null
  let logSequenceOffset = 0
  let pendingLogRequest: Promise<void> = Promise.resolve()
  let seenAuthGeneration = getAuthGeneration()

  const resetLogCursor = () => {
    lastLogSequence = 0
    lastLogInstanceId = null
    logSequenceOffset = 0
    seenAuthGeneration = getAuthGeneration()
  }

  const assertLogSession = (generation: number) => {
    if (generation !== getAuthGeneration()) {
      throw new AdminAuthError('The Web Console session has changed.')
    }
  }

  const runLogRequest = <T>(
    operation: (generation: number) => Promise<T>,
  ): Promise<T> => {
    const generation = getAuthGeneration()
    const request = pendingLogRequest.then(() => {
      assertLogSession(generation)
      if (seenAuthGeneration !== generation) resetLogCursor()
      return operation(generation)
    })
    pendingLogRequest = request.then(
      () => {},
      () => {},
    )
    return request
  }

  const stopLogPollingIfIdle = () => {
    if (logListeners.size === 0 && logPollTimer !== null) {
      clearInterval(logPollTimer)
      logPollTimer = null
    }
  }

  const updateLogInstance = (response: Response): boolean => {
    const instanceId = response.headers.get('x-gateway-instance-id')
    if (!instanceId) return false

    const restarted =
      lastLogInstanceId !== null && instanceId !== lastLogInstanceId
    if (restarted) {
      // The panel uses one sequence to order logs and discard cleared entries.
      logSequenceOffset += lastLogSequence
      lastLogSequence = 0
    }
    lastLogInstanceId = instanceId
    return restarted
  }

  const translateLogRecords = (
    records: ServerLogRecord[],
  ): ServerLogRecord[] => {
    lastLogSequence = Math.max(lastLogSequence, records.at(-1)?.sequence ?? 0)
    return records.map((record) => ({
      ...record,
      sequence: logSequenceOffset + record.sequence,
      text: formatLocalLogTime(record.text),
    }))
  }

  const readLogHistory = async (path: string, generation: number) => {
    const response = await requireAdminResponse(await adminFetch(path))
    const records = (await response.json()) as ServerLogRecord[]
    assertLogSession(generation)
    return { records, restarted: updateLogInstance(response) }
  }

  const pollNewLogs = async () => {
    if (logPollInFlight || logListeners.size === 0 || !getStoredAdminKey()) {
      return
    }
    logPollInFlight = true
    try {
      await runLogRequest(async (generation) => {
        const result = await readLogHistory(
          `/admin/logs?since=${lastLogSequence}`,
          generation,
        )
        const records =
          result.restarted ?
            (await readLogHistory('/admin/logs?since=0', generation)).records
          : result.records
        for (const record of translateLogRecords(records)) {
          for (const listener of logListeners) {
            listener(record)
          }
        }
      })
    } catch {
      // Retry on the next interval.
    } finally {
      logPollInFlight = false
    }
  }

  const ensureLogPolling = () => {
    if (logPollTimer !== null) return
    logPollTimer = setInterval(() => {
      void pollNewLogs()
    }, LOG_POLL_INTERVAL_MS)
  }

  return {
    resetLogCursor,
    getLogs: () =>
      runLogRequest(async (generation) => {
        const { records } = await readLogHistory('/admin/logs', generation)
        return translateLogRecords(records)
      }),
    clearLogs: () =>
      runLogRequest(async (generation) => {
        const response = await requireAdminResponse(
          await adminFetch('/admin/logs', { method: 'DELETE' }),
        )
        const result = (await response.json()) as ClearLogsResponse
        assertLogSession(generation)
        updateLogInstance(response)
        lastLogSequence = result.watermark
        return logSequenceOffset + result.watermark
      }),
    onServerLog: (callback: (log: ServerLogRecord) => void) => {
      logListeners.add(callback)
      ensureLogPolling()
      return () => {
        logListeners.delete(callback)
        stopLogPollingIfIdle()
      }
    },
  }
}

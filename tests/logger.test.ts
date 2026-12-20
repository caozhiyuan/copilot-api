import { afterEach, expect, mock, setSystemTime, test } from "bun:test"
import consola from "consola"
import { Hono } from "hono"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  prepareUpstreamAttempt,
  requestContext,
} from "~/lib/http/request-context"
import {
  requestEventsMiddleware,
  setPluginRequestModel,
} from "~/lib/http/request-events"
import { traceIdMiddleware } from "~/lib/http/trace"
import {
  attachConsolaLogBuffer,
  clearGatewayLogs,
  getGatewayLogs,
} from "~/lib/logs/server-log-buffer"
import {
  closeUsageStore,
  normalizeResponsesUsage,
  recordTokenUsageEvent,
} from "~/lib/token-usage"
import { dispatchGeneration } from "~/services/routing/dispatch"
import {
  createHandlerLogger,
  debugExecution,
  debugJson,
  debugJsonAsync,
  debugJsonTail,
  shutdownLoggerRuntime,
} from "~/lib/logger"
import { state } from "@copilot-api/runtime/state"

const LOG_DIR_ENV = "COPILOT_API_LOG_DIR"
const LOG_FORMAT_ENV = "COPILOT_API_LOG_FORMAT"
const originalLogDir = process.env[LOG_DIR_ENV]
const originalLogFormat = process.env[LOG_FORMAT_ENV]

afterEach(() => {
  shutdownLoggerRuntime()
  setSystemTime()
  state.verbose = false
  if (originalLogDir === undefined) {
    Reflect.deleteProperty(process.env, LOG_DIR_ENV)
  } else {
    process.env[LOG_DIR_ENV] = originalLogDir
  }
  if (originalLogFormat === undefined) {
    Reflect.deleteProperty(process.env, LOG_FORMAT_ENV)
  } else {
    process.env[LOG_FORMAT_ENV] = originalLogFormat
  }
})

const localDate = (year: number, month: number, day: number): Date =>
  new Date(year, month - 1, day, 12)

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (condition()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("Timed out waiting for logger state")
}

function trackLogStreams(): {
  restore: () => void
  streams: Array<fs.WriteStream>
} {
  const originalCreateWriteStream = fs.createWriteStream
  const streams: Array<fs.WriteStream> = []
  fs.createWriteStream = new Proxy(originalCreateWriteStream, {
    apply(target, thisArg, args) {
      const stream = Reflect.apply(target, thisArg, args) as fs.WriteStream
      streams.push(stream)
      return stream
    },
  })

  return {
    restore: () => {
      fs.createWriteStream = originalCreateWriteStream
    },
    streams,
  }
}

test("debugJson skips serialization when verbose logging is disabled", () => {
  state.verbose = false

  const logger = {
    debug: mock(() => {}),
  }
  const toJSON = mock(() => ({ ok: true }))

  debugJson(logger as never, "payload", { toJSON })

  expect(toJSON).not.toHaveBeenCalled()
  expect(logger.debug).not.toHaveBeenCalled()
})

test.each(["text", "json"])(
  "verbose execution events go only to the %s log file and share a trace",
  async (format) => {
    const logDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "copilot-api-execution-"),
    )
    process.env[LOG_DIR_ENV] = logDir
    process.env[LOG_FORMAT_ENV] = format
    setSystemTime(localDate(2026, 2, 14))
    const originalLevel = consola.level
    try {
      consola.level = 5
      attachConsolaLogBuffer()
      const since = clearGatewayLogs()
      state.verbose = false
      debugExecution("execution.attempt", { traceId: "disabled" })
      state.verbose = true
      const app = new Hono()
      app.use(traceIdMiddleware)
      app.use(requestEventsMiddleware(undefined, 5000))
      app.post("/v1/responses", (c) => {
        setPluginRequestModel("alias")
        return dispatchGeneration({
          client: "responses",
          requestedModel: "alias",
          targets: ["resolved"],
          clientSignal: c.req.raw.signal,
          payload: { input: "private-prompt" },
          execute: ({ targetModel }) => {
            prepareUpstreamAttempt(targetModel)
            recordTokenUsageEvent({
              model: targetModel,
              source: "copilot",
              endpoint: "responses",
              ...normalizeResponsesUsage({
                input_tokens: 100,
                input_tokens_details: {
                  cached_tokens: 70,
                  cache_write_tokens: 10,
                },
                output_tokens: 11,
                total_tokens: 111,
              }),
              upstreamCredential: "private-key",
            })
            return Promise.resolve(c.text("ok"))
          },
        })
      })
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "x-trace-id": "execution-test" },
      })
      expect(await response.text()).toBe("ok")
      expect(
        getGatewayLogs(since).some(({ text }) => text.includes("execution.")),
      ).toBe(false)
      shutdownLoggerRuntime()
      const file = path.join(logDir, "execution-2026-02-14.log")
      await waitFor(
        () =>
          fs.existsSync(file)
          && fs.readFileSync(file, "utf8").includes("execution.end"),
      )
      const content = fs.readFileSync(file, "utf8")
      expect(content).not.toContain("disabled")
      expect(content).not.toContain("private-")
      const lines = content.trim().split("\n")
      expect(lines).toHaveLength(3)
      const messages = lines.map((line) => {
        if (format === "text") {
          expect(line).toContain("[debug] [execution]")
          return line
        }
        const row = JSON.parse(line) as { message: string }
        expect(row).toMatchObject({ logger: "execution", level: "debug" })
        return row.message
      })
      for (const message of messages)
        expect(message).toContain("execution-test")
      expect(
        messages.some(
          (m) =>
            m.includes("execution.attempt ")
            && m.includes('"target":"resolved"'),
        ),
      ).toBe(true)
      const usage = messages.find((m) => m.includes("execution.usage "))
      expect(JSON.parse(usage!.split("execution.usage ")[1])).toMatchObject({
        inputTokens: 20,
        outputTokens: 11,
        cacheReadTokens: 70,
        cacheWriteTokens: 10,
        tokens: 111,
      })
      expect(
        messages.some(
          (m) =>
            m.includes("execution.end ")
            && m.includes('"actualModel":"resolved"'),
        ),
      ).toBe(true)
    } finally {
      consola.level = originalLevel
      shutdownLoggerRuntime()
      await closeUsageStore()
      fs.rmSync(logDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      })
    }
  },
)

test("debugJson logs the serialized payload when verbose logging is enabled", () => {
  state.verbose = true

  const logger = {
    debug: mock(() => {}),
  }
  const payload = { ok: true }

  debugJson(logger as never, "payload", payload)

  expect(logger.debug).toHaveBeenCalledWith("payload", JSON.stringify(payload))
})

test("debugJsonAsync skips reading when verbose logging is disabled", async () => {
  state.verbose = false

  const logger = {
    debug: mock(() => {}),
  }
  const readValue = mock(() => Promise.resolve({ body: "request body" }))

  await debugJsonAsync(logger as never, "payload", readValue)

  expect(readValue).not.toHaveBeenCalled()
  expect(logger.debug).not.toHaveBeenCalled()
})

test("debugJsonAsync reads and logs when verbose logging is enabled", async () => {
  state.verbose = true

  const logger = {
    debug: mock(() => {}),
  }
  const payload = { body: "response body" }
  const readValue = mock(() => Promise.resolve(payload))

  await debugJsonAsync(logger as never, "payload", readValue)

  expect(readValue).toHaveBeenCalledTimes(1)
  expect(logger.debug).toHaveBeenCalledWith("payload", JSON.stringify(payload))
})

test("debugJsonTail preserves tail truncation behavior", () => {
  state.verbose = true

  const logger = {
    debug: mock(() => {}),
  }
  const payload = { text: "abcdefghijklmnopqrstuvwxyz" }
  const expected = JSON.stringify(payload).slice(-10)

  debugJsonTail(logger as never, "payload", { value: payload, tailLength: 10 })

  expect(logger.debug).toHaveBeenCalledWith("payload", expected)
})

test("createHandlerLogger writes to COPILOT_API_LOG_DIR when set", async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-logs-"))
  process.env[LOG_DIR_ENV] = logDir

  try {
    const logger = createHandlerLogger("env-override-handler")
    for (let index = 0; index < 100; index += 1) {
      logger.error(`line-${index}`)
    }

    const dateKey = new Date().toLocaleDateString("sv-SE")
    const filePath = path.join(logDir, `env-override-handler-${dateKey}.log`)

    // Poll until the last line is flushed to disk: the log file is created
    // asynchronously by fs.createWriteStream, so it can exist while still
    // empty. Checking only for existence would race with the async write.
    let content = ""
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (fs.existsSync(filePath)) {
        content = fs.readFileSync(filePath, "utf8")
        if (content.includes("line-99")) {
          break
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    expect(fs.existsSync(filePath)).toBe(true)
    expect(content).toContain("line-0")
    expect(content).toContain("line-99")
  } finally {
    // Close the write stream before deleting: Windows cannot remove a
    // directory while a file handle is still open. Retries cover the brief
    // window until the stream's fd is released after end().
    shutdownLoggerRuntime()
    fs.rmSync(logDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})

test("createHandlerLogger closes the previous stream when the date changes", async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-logs-"))
  process.env[LOG_DIR_ENV] = logDir
  const trackedStreams = trackLogStreams()

  try {
    setSystemTime(localDate(2026, 1, 1))
    const logger = createHandlerLogger("rotating-handler")
    for (let index = 0; index < 100; index += 1) {
      logger.error(`first-day-${index}`)
    }

    const firstFilePath = path.join(logDir, "rotating-handler-2026-01-01.log")
    await waitFor(
      () =>
        trackedStreams.streams.length === 1
        && fs.existsSync(firstFilePath)
        && fs.readFileSync(firstFilePath, "utf8").includes("first-day-99"),
    )
    const firstStream = trackedStreams.streams[0]
    expect(firstStream.closed).toBe(false)

    setSystemTime(localDate(2026, 1, 2))
    for (let index = 0; index < 100; index += 1) {
      logger.error(`second-day-${index}`)
    }

    await waitFor(() => firstStream.closed)
    expect(firstStream.closed).toBe(true)

    const secondFilePath = path.join(logDir, "rotating-handler-2026-01-02.log")
    await waitFor(
      () =>
        fs.existsSync(secondFilePath)
        && fs.readFileSync(secondFilePath, "utf8").includes("second-day-99"),
    )
    expect(fs.readFileSync(secondFilePath, "utf8")).toContain("second-day-99")
  } finally {
    shutdownLoggerRuntime()
    trackedStreams.restore()
    fs.rmSync(logDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})

test("logger startup removes expired files", async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-logs-"))
  process.env[LOG_DIR_ENV] = logDir
  const filePath = path.join(logDir, "retention-handler-2026-01-01.log")
  const firstDate = localDate(2026, 1, 1)
  fs.writeFileSync(filePath, "expired\n", "utf8")
  fs.utimesSync(filePath, firstDate, firstDate)

  try {
    setSystemTime(localDate(2026, 1, 10))
    const logger = createHandlerLogger("retention-handler")
    for (let index = 0; index < 100; index += 1) {
      logger.error(`current-${index}`)
    }
    const currentFilePath = path.join(
      logDir,
      "retention-handler-2026-01-10.log",
    )

    await waitFor(
      () =>
        !fs.existsSync(filePath)
        && fs.existsSync(currentFilePath)
        && fs.readFileSync(currentFilePath, "utf8").includes("current-99"),
    )
    expect(fs.existsSync(filePath)).toBe(false)
  } finally {
    shutdownLoggerRuntime()
    fs.rmSync(logDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})

test("logger maintenance warns when an expired log cannot be removed", async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-logs-"))
  process.env[LOG_DIR_ENV] = logDir
  const filePath = path.join(logDir, "blocked-handler-2026-01-01.log")
  const firstDate = localDate(2026, 1, 1)
  fs.writeFileSync(filePath, "blocked\n", "utf8")
  fs.utimesSync(filePath, firstDate, firstDate)
  setSystemTime(localDate(2026, 1, 10))

  const originalRmSync = fs.rmSync
  const originalWarn = console.warn
  const warnings: Array<Array<unknown>> = []
  fs.rmSync = new Proxy(originalRmSync, {
    apply(target, thisArg, args) {
      if (args[0] === filePath) {
        throw new Error("forced remove failure")
      }
      Reflect.apply(target, thisArg, args)
    },
  })
  console.warn = (...args: Array<unknown>) => {
    warnings.push(args)
  }

  try {
    const logger = createHandlerLogger("blocked-handler")
    for (let index = 0; index < 100; index += 1) {
      logger.error(`current-${index}`)
    }
    const currentFilePath = path.join(logDir, "blocked-handler-2026-01-10.log")
    await waitFor(
      () =>
        warnings.some(([message]) =>
          String(message).includes("Failed to remove old handler log"),
        )
        && fs.existsSync(currentFilePath)
        && fs.readFileSync(currentFilePath, "utf8").includes("current-99"),
    )

    expect(fs.existsSync(filePath)).toBe(true)
    expect(
      warnings.some(([message]) =>
        String(message).includes("Failed to remove old handler log"),
      ),
    ).toBe(true)
  } finally {
    shutdownLoggerRuntime()
    fs.rmSync = originalRmSync
    console.warn = originalWarn
    fs.rmSync(logDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})

test("createHandlerLogger writes structured NDJSON lines when COPILOT_API_LOG_FORMAT=json", async () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-json-log-"))
  process.env[LOG_DIR_ENV] = logDir
  process.env[LOG_FORMAT_ENV] = "json"
  setSystemTime(localDate(2026, 2, 14))

  try {
    const logger = createHandlerLogger("json-handler")
    logger.warn("without-trace")
    requestContext.run(
      {
        traceId: "trace-json-1",
        startTime: Date.now(),
        userAgent: "bun-test",
        sessionAffinity: undefined,
        parentSessionId: undefined,
      },
      () => {
        logger.error("with-trace", { code: 503 })
      },
    )
    shutdownLoggerRuntime()

    const filePath = path.join(logDir, "json-handler-2026-02-14.log")
    await waitFor(
      () =>
        fs.existsSync(filePath)
        && fs.readFileSync(filePath, "utf8").trim().split("\n").length >= 2,
    )

    const lines = fs
      .readFileSync(filePath, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            timestamp: string
            level: string
            logger: string
            traceId?: string
            message: string
          },
      )

    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({
      level: "warn",
      logger: "json-handler",
      message: "without-trace",
    })
    expect(lines[0].traceId).toBeUndefined()
    expect(lines[1]).toMatchObject({
      level: "error",
      logger: "json-handler",
      traceId: "trace-json-1",
    })
    expect(lines[1].message).toContain("with-trace")
    expect(lines[1].message).toContain("503")
  } finally {
    shutdownLoggerRuntime()
    fs.rmSync(logDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})

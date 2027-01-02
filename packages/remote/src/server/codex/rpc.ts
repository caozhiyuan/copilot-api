import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process"
import { promisify } from "node:util"
import { connectDaemonProxy } from "./daemon"
import type { Options, RecordValue } from "./types"
import {
  SubagentReadError,
  RemoteActionError,
  MissingThreadError,
} from "./errors"
import { array, object, string } from "./values"

type Pending = {
  method: string
  threadId: string
  expectedTurnId?: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}
const MAX_LINE = 16 * 1024 * 1024
// Allow oversized history pages to reach the per-request limit and retry
// with fewer turns before the WebSocket itself has to close.
const MAX_DAEMON_PAYLOAD = 64 * 1024 * 1024
const MAX_SUBAGENT_READ_LINE = 2 * 1024 * 1024
const MAX_READ_ONLY_CALLS = 8
const SUBAGENT_READ_TIMEOUT = 6000
const TURN_PROBE_TIMEOUT = 1000
const REQUEST_TIMEOUT = 60_000

const run = promisify(execFile)
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/

function version(value: unknown) {
  return typeof value === "string" && VERSION.test(value) ? value : undefined
}

export async function codexClientVersion(options: Options) {
  const read = async (args: string[]) => {
    const { stdout } = await run(
      options.codexPath,
      [...(options.codexArgs ?? []), ...args],
      {
        cwd: options.dataDir,
        env: options.env ?? process.env,
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 64 * 1024,
      },
    )
    return stdout.trim()
  }
  if (options.sharedDaemon) {
    try {
      const status = object(
        JSON.parse(await read(["app-server", "daemon", "version"])),
      )
      const running = version(status.appServerVersion)
      if (running) return running
    } catch {
      // Older CLI versions may not support the daemon status command.
    }
  }
  try {
    const output = await read(["--version"])
    return version(output.match(/^codex(?:-cli)?\s+(\S+)$/)?.[1]) ?? "unknown"
  } catch {
    // Version discovery must not prevent an otherwise usable server starting.
    return "unknown"
  }
}

function readResource(method: string, params: RecordValue, probe: boolean) {
  const threadId = string(params.threadId)
  if (probe) return "probe:" + threadId
  if (method === "experimentalFeature/list") return "features:" + threadId
  if (method === "thread/goal/get") return "goal:" + threadId
  if (method === "config/read") return "config:" + string(params.cwd)
  if (method === "skills/list") return "skills:" + string(array(params.cwds)[0])
  return threadId || "list:" + string(params.cwd)
}

function requestErrorCode(
  method: string,
  fallback: "dispatch_unknown" | "codex_rejected",
) {
  if (method === "thread/resume") return "resume_rejected"
  if (method === "thread/read" || method === "thread/list")
    return "read_rejected"
  return fallback
}

function goalErrorCode(method: string, error: RecordValue) {
  if (error.code === -32601 || error.message === "goals feature is disabled")
    return "goal_unavailable"
  if (
    method === "thread/goal/get"
    || error.code === -32600
    || error.code === -32602
  )
    return "codex_rejected"
  return "dispatch_unknown"
}

type RpcHandlers = {
  failed: (message: string) => void
  receive: (message: RecordValue) => void
  startTimedOut: (threadId: string, requestId: number) => void
  lateResponse: (message: RecordValue) => void
}

export class CodexRpc {
  private child: ChildProcessWithoutNullStreams | null = null
  private daemonSocket: ReturnType<typeof connectDaemonProxy>["socket"] | null =
    null
  private pending = new Map<number, Pending>()
  private readOnlyIds = new Map<number, number>()
  private nextId = 0
  private readOnlyResources = new Map<number, string>()

  private readonly handlers: RpcHandlers

  constructor(handlers: RpcHandlers) {
    this.handlers = handlers
  }

  get process() {
    return this.child
  }

  async start(options: Options) {
    // Do not use a shell: the operator chooses a real native Codex executable.
    const child = spawn(
      options.codexPath,
      [
        ...(options.codexArgs ?? []),
        "app-server",
        ...(options.sharedDaemon ? ["proxy"] : ["--listen", "stdio://"]),
      ],
      {
        shell: false,
        env: options.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        cwd: options.dataDir,
      },
    )
    this.child = child
    // Drain stderr without forwarding potentially sensitive local diagnostic output.
    child.stderr.resume()
    const failed = (message: string) => {
      if (this.child === child) this.handlers.failed(message)
    }
    const closed =
      options.sharedDaemon ?
        "Codex daemon unavailable. Check codex app-server daemon version and use the same OS user and CODEX_HOME."
      : "Codex connection closed"
    child.on("error", () => failed("Cannot start Codex App Server"))
    child.stdin.on("error", () => failed(closed))
    child.on("close", () => failed(closed))
    if (options.sharedDaemon) {
      const { socket, ready } = connectDaemonProxy(
        child,
        MAX_DAEMON_PAYLOAD,
        closed,
        failed,
      )
      this.daemonSocket = socket
      socket.addEventListener("message", ({ data }: { data: unknown }) => {
        if (this.child !== child) return
        if (typeof data !== "string")
          return failed("Invalid Codex protocol response")
        const id = this.readOnlyResultId(data)
        if (Buffer.byteLength(data) > this.frameLimit(id)) {
          if (id === null)
            return failed("Codex protocol response exceeds size limit")
          this.rejectOversizedRead(id)
          this.readOnlyIds.delete(id)
          this.readOnlyResources.delete(id)
          return
        }
        this.receiveFrame(data)
      })
      return ready
    }
    child.stdout.setEncoding("utf8")
    let partial = ""
    let discardingReadId: number | null = null
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return
      if (discardingReadId !== null) {
        const boundary = chunk.indexOf("\n")
        if (boundary < 0) return
        this.rejectOversizedRead(discardingReadId)
        this.readOnlyIds.delete(discardingReadId)
        this.readOnlyResources.delete(discardingReadId)
        discardingReadId = null
        chunk = chunk.slice(boundary + 1)
      }
      partial += chunk
      for (;;) {
        const newline = partial.indexOf("\n")
        const length = newline < 0 ? partial.length : newline
        const readId = this.readOnlyResultId(partial)
        // Expired IDs are never reused. Bound late responses without keeping
        // a per-request entry forever if Codex never replies.
        if (length > this.frameLimit(readId)) {
          if (readId === null) {
            this.handlers.failed("Codex protocol response exceeds size limit")
            return
          }
          // Discard only our allocated RPC responses, never arbitrary notifications.
          if (newline < 0) {
            partial = ""
            discardingReadId = readId
            return
          }
          this.rejectOversizedRead(readId)
          this.readOnlyIds.delete(readId)
          this.readOnlyResources.delete(readId)
          partial = partial.slice(newline + 1)
          continue
        }
        if (newline < 0) return
        const line = partial.slice(0, newline).trim()
        partial = partial.slice(newline + 1)
        if (line && !this.receiveFrame(line)) return
      }
    })
  }

  private frameLimit(id: number | null) {
    if (id === null) return MAX_LINE
    return this.pending.has(id) ?
        (this.readOnlyIds.get(id) ?? MAX_LINE)
      : MAX_SUBAGENT_READ_LINE
  }

  private receiveFrame(line: string) {
    try {
      this.handlers.receive(object(JSON.parse(line)))
      return true
    } catch {
      this.handlers.failed("Invalid Codex protocol response")
      return false
    }
  }

  disconnect(message: string, onDetached: () => void) {
    const child = this.child
    this.child = null
    this.daemonSocket = null
    onDetached()
    child?.kill()
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new RemoteActionError("disconnected", message))
    }
    this.pending.clear()
    this.readOnlyIds.clear()
    this.readOnlyResources.clear()
  }

  async close(): Promise<void> {
    const child = this.child
    const finished =
      child && child.exitCode === null && child.signalCode === null ?
        new Promise<void>((resolve) => child.once("close", () => resolve()))
      : Promise.resolve()
    this.handlers.failed("Codex App Server stopped")
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        finished,
        new Promise<void>((resolve) => {
          timeout = setTimeout(() => {
            child?.kill("SIGKILL")
            resolve()
          }, 3000)
        }),
      ])
    } finally {
      clearTimeout(timeout)
    }
  }

  write(message: RecordValue) {
    if (!this.child || !this.child.stdin.writable)
      throw new Error("Codex connection closed")
    const json = JSON.stringify(message)
    if (this.daemonSocket) this.daemonSocket.send(json)
    else this.child.stdin.write(json + "\n")
  }

  private readOnlyResultId(frame: string): number | null {
    // rust-v0.180.0 JSONRPCResponse is {id,result} in this order. Never
    // search nested JSON or discard a notification/unknown response.
    const match = /^\s*\{\s*"id"\s*:\s*(\d+)\s*,\s*"result"\s*:/.exec(
      frame.slice(0, 160),
    )
    if (!match) return null
    const id = Number(match[1])
    // IDs are monotonic and never reused. A late response to any previously
    // allocated ID is safe to drain, even after its individual timeout.
    return Number.isSafeInteger(id) && id > 0 && id <= this.nextId ? id : null
  }

  private rejectOversizedRead(id: number) {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (pending.method === "thread/resume") {
      pending.reject(
        new RemoteActionError("history_too_large", "Resume response too large"),
      )
    } else if (this.readOnlyIds.has(id)) {
      pending.reject(new SubagentReadError("history_too_large"))
    } else {
      pending.reject(
        new RemoteActionError("dispatch_unknown", "Codex response too large"),
      )
    }
  }

  readOnlyCall(
    method:
      | "thread/read"
      | "thread/items/list"
      | "thread/turns/list"
      | "thread/list"
      | "skills/list"
      | "config/read"
      | "experimentalFeature/list"
      | "thread/goal/get",
    params: RecordValue,
    resumePage = false,
    optionalResource?: "project-defaults",
  ): Promise<unknown> {
    // A previous conversation's child read may still be draining after a switch.
    // A slow optional probe must not occupy the child's mandatory metadata
    // slot.
    const probe =
      method === "thread/turns/list" && params.itemsView === "notLoaded"
    const resource =
      optionalResource ?
        optionalResource + ":" + string(params.cwd)
      : readResource(method, params, probe)
    const resources = [...this.readOnlyResources.values()]
    const count = resources.filter((value) => value === resource).length
    // Keep a slow homepage metadata request out of the required config slot
    // used when registering task tools at native thread start/resume.
    if (
      optionalResource
      && resources.filter((value) => value.startsWith(optionalResource + ":"))
        .length >= 2
    )
      return Promise.reject(new SubagentReadError("read_timeout"))
    // Leave capacity for the final scope check even if the probe times out.
    const limit =
      optionalResource ? MAX_READ_ONLY_CALLS - 2
      : probe ? MAX_READ_ONLY_CALLS - 1
      : MAX_READ_ONLY_CALLS
    if (this.readOnlyIds.size >= limit || count >= (resumePage ? 2 : 1))
      return Promise.reject(new SubagentReadError("read_timeout"))
    const timeout = probe ? TURN_PROBE_TIMEOUT : SUBAGENT_READ_TIMEOUT
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      this.readOnlyIds.set(id, resumePage ? MAX_LINE : MAX_SUBAGENT_READ_LINE)
      this.readOnlyResources.set(id, resource)
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.readOnlyIds.delete(id)
        this.readOnlyResources.delete(id)
        reject(new SubagentReadError("read_timeout"))
      }, timeout)
      this.pending.set(id, {
        method,
        threadId: string(params.threadId),
        resolve,
        reject,
        timer,
      })
      try {
        this.write({ id, method, params })
      } catch {
        this.readOnlyIds.delete(id)
        this.readOnlyResources.delete(id)
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new RemoteActionError("disconnected", "Codex is disconnected"))
      }
    })
  }

  call(method: string, params: RecordValue): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => {
        this.pending.delete(id)
        // Keep only the RPC ID while waiting for a native turn or a late
        // rejection. Never replay a mutation or assume a timeout means idle.
        if (method === "turn/start" || method === "thread/compact/start") {
          this.handlers.startTimedOut(string(params.threadId), id)
        }
        const code = requestErrorCode(method, "dispatch_unknown")
        reject(new RemoteActionError(code, "Codex request timed out"))
      }, REQUEST_TIMEOUT)
      this.pending.set(id, {
        method,
        threadId: string(params.threadId),
        ...(method === "turn/steer" && {
          expectedTurnId: string(params.expectedTurnId),
        }),
        resolve,
        reject,
        timer,
      })
      try {
        this.write({ id, method, params })
      } catch {
        this.handlers.failed("Codex connection closed")
      }
    })
  }

  private steerError(error: RecordValue, pending: Pending): RemoteActionError {
    const message = string(error.message)
    // The official v0.180 handler emits these exact pre-submission failures.
    // Never expose arbitrary native errors, and treat unknown/internal errors
    // as uncertain rather than letting a client replay accepted input.
    if (error.code === -32600) {
      const mismatch =
        "expected active turn id `" + pending.expectedTurnId + "` but found `"
      if (
        message === "no active turn to steer"
        || message === "thread not found: " + pending.threadId
        || (message.startsWith(mismatch) && message.endsWith("`"))
      )
        return new RemoteActionError(
          "stale_turn",
          "The active turn has changed",
        )
      if (
        [
          "cannot steer a review turn",
          "cannot steer a compact turn",
          "input must not be empty",
          "active turn uses a different output schema",
          "expectedTurnId must not be empty",
          "Server is draining; retry after reconnecting",
        ].includes(message)
      )
        return new RemoteActionError(
          "codex_rejected",
          "Codex rejected the message",
        )
    }
    if (error.code === -32601 || error.code === -32602)
      return new RemoteActionError(
        "codex_rejected",
        "Codex rejected the message",
      )
    return new RemoteActionError(
      "dispatch_unknown",
      "Message delivery is uncertain",
    )
  }

  respond(message: RecordValue) {
    if (typeof message.id !== "number") return
    this.readOnlyIds.delete(message.id)
    this.readOnlyResources.delete(message.id)
    const pending = this.pending.get(message.id)
    if (!pending) return this.handlers.lateResponse(message)
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.error) {
      const error = object(message.error)
      if (pending.method.startsWith("thread/goal/")) {
        const code = goalErrorCode(pending.method, error)
        pending.reject(
          new RemoteActionError(code, "Goal operation was not confirmed"),
        )
        return
      }
      if (pending.method === "turn/steer") {
        pending.reject(this.steerError(error, pending))
        return
      }
      const missing =
        pending.threadId
        && error.code === -32600
        && (((pending.method === "thread/read"
          || pending.method === "thread/resume")
          && (error.message === "thread not loaded: " + pending.threadId
            || error.message
              === "no rollout found for thread id " + pending.threadId))
          // v0.180 turn_start_inner loads the native thread before admitting
          // any input; only this exact missing-thread error proves no dispatch.
          || (pending.method === "turn/start"
            && error.message === "thread not found: " + pending.threadId))
      const code = requestErrorCode(pending.method, "codex_rejected")
      pending.reject(
        missing ?
          new MissingThreadError()
        : new RemoteActionError(code, "Codex rejected the request"),
      )
    } else pending.resolve(message.result)
  }
}

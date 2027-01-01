import { createHash, randomBytes } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { RecordValue } from "./codex-types"
import { object, rpcId, string } from "./codex-values"
import {
  taskToolSpecs,
  taskToolNamespace,
  taskToolFailure,
  type TaskToolResponse,
} from "./codex-task-tools"

type TaskCall = (
  hash: string,
  threadId: string,
  turnId: string,
  tool: unknown,
  args: unknown,
) => Promise<TaskToolResponse>
type Host = {
  authorizedToken: (hash: string) => boolean
  call: TaskCall
}
type Registration = { hash: string; config: RecordValue; release: () => void }

const maxBody = 16 * 1024
const versions = ["2025-03-26", "2025-06-18", "2025-11-25"]
const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex")

// Native TUI 0.180 uses an authenticated loopback MCP service and a thread
// config override. Remote embeds the same transport, never a public route.
// Persist only the random listening port; per-thread token hashes live in
// the already private index so a surviving daemon can reconnect on restart.
export class CodexTaskMcp {
  private readonly host: Host
  private server?: ReturnType<typeof Bun.serve>
  private pendingTokens = new Set<string>()
  private calls = new Set<string>()

  constructor(host: Host) {
    this.host = host
  }

  async start(home: string, requireExistingPort = false) {
    const file = join(home, "task-tools-port")
    const value = await readFile(file, "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    })
    const port = value === null ? 0 : Number(value.trim())
    if (
      (value === null && requireExistingPort)
      || !Number.isInteger(port)
      || (value !== null && (port < 1024 || port > 65535))
    )
      throw new Error("Task tool endpoint unavailable.")
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      maxRequestBodySize: maxBody,
      idleTimeout: 60,
      fetch: (request) => this.fetch(request),
    })
    this.server = server
    try {
      if (value === null)
        await writeFile(file, String(server.port) + "\n", {
          flag: "wx",
          mode: 0o600,
        })
      server.unref()
    } catch (error) {
      await this.close()
      throw error
    }
  }

  registration(config: unknown): Registration | undefined {
    if (
      !this.server
      || !config
      || typeof config !== "object"
      || Array.isArray(config)
      || Object.hasOwn(object(object(config).mcp_servers), taskToolNamespace)
    )
      return
    const token = randomBytes(32).toString("hex")
    const hash = hashToken(token)
    this.pendingTokens.add(hash)
    return {
      hash,
      config: {
        ["mcp_servers." + taskToolNamespace]: {
          url: "http://127.0.0.1:" + this.server.port + "/mcp",
          http_headers: { Authorization: "Bearer " + token },
          default_tools_approval_mode: "approve",
        },
      },
      release: () => {
        this.pendingTokens.delete(hash)
      },
    }
  }

  async close() {
    const server = this.server
    this.server = undefined
    this.pendingTokens.clear()
    this.calls.clear()
    await server?.stop(true)
  }

  private async fetch(request: Request) {
    const noStore = { "Cache-Control": "no-store" }
    const url = new URL(request.url)
    if (
      !this.server
      || url.pathname !== "/mcp"
      || url.search
      || request.headers.get("host") !== "127.0.0.1:" + this.server.port
      || request.headers.has("origin")
    )
      return new Response(null, { status: 403, headers: noStore })
    const authorization = request.headers.get("authorization") ?? ""
    if (!/^Bearer [a-f0-9]{64}$/.test(authorization))
      return new Response(null, { status: 401, headers: noStore })
    const hash = hashToken(authorization.slice(7))
    if (!this.pendingTokens.has(hash) && !this.host.authorizedToken(hash))
      return new Response(null, { status: 401, headers: noStore })
    // Stateless Streamable HTTP: no server-originated messages or sessions.
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: noStore })
    const body = object(await request.json().catch(() => null))
    const id = body.id
    const result = (value: unknown) =>
      Response.json({ jsonrpc: "2.0", id, result: value }, { headers: noStore })
    const error = (code: number, message: string) =>
      Response.json(
        { jsonrpc: "2.0", id: rpcId(id) ? id : null, error: { code, message } },
        { headers: noStore },
      )
    if (body.jsonrpc !== "2.0" || typeof body.method !== "string")
      return error(-32600, "Invalid request")
    const params = object(body.params)
    if (body.id === undefined && body.method.startsWith("notifications/"))
      return new Response(null, { status: 202, headers: noStore })
    if (!rpcId(id)) return error(-32600, "Invalid request")
    switch (body.method) {
      case "initialize":
        return result({
          protocolVersion:
            versions.includes(string(params.protocolVersion)) ?
              params.protocolVersion
            : versions[0],
          capabilities: { tools: {} },
          serverInfo: { name: taskToolNamespace, version: "0.180.0" },
        })
      case "ping":
        return result({})
      case "tools/list":
        return result({
          tools: taskToolSpecs[0].tools.map(
            ({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema,
              annotations: { readOnlyHint: true },
            }),
          ),
        })
      case "tools/call": {
        const meta = object(params._meta)
        const raw = meta["x-codex-turn-metadata"]
        const native =
          typeof raw === "string" ? object(parseMetadata(raw)) : object(raw)
        const threadId = string(meta.threadId) || string(native.thread_id)
        const turnId = string(meta.turnId) || string(native.turn_id)
        const callId = string(meta.callId) || String(id)
        const key = JSON.stringify([hash, threadId, turnId, callId])
        const reply = (value: TaskToolResponse) =>
          result({
            content: value.contentItems.map(({ text }) => ({
              type: "text",
              text,
            })),
            isError: !value.success,
          })
        if (
          !threadId
          || threadId.length > 128
          || !turnId
          || turnId.length > 128
          || !callId
          || callId.length > 128
          || (native.thread_id !== undefined && native.thread_id !== threadId)
          || (native.turn_id !== undefined && native.turn_id !== turnId)
          || this.calls.size >= 4
          || this.calls.has(key)
        )
          return reply(taskToolFailure("Task tool unavailable."))
        this.calls.add(key)
        try {
          return reply(
            await this.host.call(
              hash,
              threadId,
              turnId,
              params.name,
              params.arguments ?? {},
            ),
          )
        } catch {
          return reply(taskToolFailure("Task is unavailable."))
        } finally {
          this.calls.delete(key)
        }
      }
      default:
        return error(-32601, "Method not found")
    }
  }
}

function parseMetadata(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

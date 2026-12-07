import consola, { type ConsolaReporter } from "consola"
import crypto from "node:crypto"

import type { ServerLogRecord } from "@copilot-api/core/types/admin"

export const MAX_GATEWAY_LOG_ENTRIES = 2_000
export const GATEWAY_INSTANCE_HEADER = "X-Gateway-Instance-Id"

export type GatewayLogRecord = ServerLogRecord

let instanceId: string = crypto.randomUUID()
let nextSequence = 0
const gatewayLogs: Array<GatewayLogRecord> = []
let reporterAttached = false

export function getGatewayLogInstanceId(): string {
  return instanceId
}

const ANSI_ESCAPE_RE = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`,
  "g",
)

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "")
}

function formatArg(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof Error) return value.stack ?? value.message
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function appendGatewayLog(message: string): GatewayLogRecord | null {
  const cleaned = stripAnsi(message)
  const text = cleaned.endsWith("\n") ? cleaned : `${cleaned}\n`
  if (text.trim().length === 0) return null

  nextSequence += 1
  const entry: GatewayLogRecord = { sequence: nextSequence, text }
  gatewayLogs.push(entry)
  const overflow = gatewayLogs.length - MAX_GATEWAY_LOG_ENTRIES
  if (overflow > 0) gatewayLogs.splice(0, overflow)
  return entry
}

export function getGatewayLogs(sinceSequence = 0): Array<GatewayLogRecord> {
  if (sinceSequence <= 0) return gatewayLogs.slice()
  return gatewayLogs.filter((entry) => entry.sequence > sinceSequence)
}

export function clearGatewayLogs(): number {
  const watermark = nextSequence
  gatewayLogs.length = 0
  return watermark
}

export function resetGatewayLogsForTest(): void {
  instanceId = crypto.randomUUID()
  nextSequence = 0
  gatewayLogs.length = 0
}

export function attachConsolaLogBuffer(): void {
  if (reporterAttached) return
  reporterAttached = true

  const reporter: ConsolaReporter = {
    log(logObj) {
      const parts = logObj.args.map(formatArg).filter(Boolean)
      if (parts.length === 0) return
      const timestamp = new Date(logObj.date).toISOString()
      const level = logObj.type.toUpperCase()
      appendGatewayLog(`[${timestamp}] [${level}] ${parts.join(" ")}`)
    },
  }
  consola.addReporter(reporter)
}

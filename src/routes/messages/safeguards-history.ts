import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto"
import { rmSync } from "node:fs"
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"

import { PATHS } from "@copilot-api/runtime/storage/paths"

import type {
  AnthropicInputMessage,
  AnthropicMessage,
} from "~/lib/types/anthropic"
import { isRecord } from "~/lib/type-guards"

import { parseJsonObject } from "./safeguards"

interface SafeguardsHistory {
  cursor: number
  prefix: string
  messages: Array<AnthropicMessage>
}

const pendingReviews = new Map<string, Promise<unknown>>()
const discardedHistoryFiles = new Set<string>()
const runKey = randomBytes(32)
const runName = `run-${process.pid}-${randomBytes(16).toString("hex")}`
const runDirectories = new Set<string>()
const ivLength = 12
const tagLength = 16

process.once("exit", () => {
  for (const directory of runDirectories) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Exit handlers cannot await cleanup. The key expires with the process.
    }
  }
})

async function ensureRunDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (runDirectories.has(directory)) return
  runDirectories.add(directory)

  const root = dirname(directory)
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const pid = Number(/^run-(\d+)-[a-f\d]{32}$/u.exec(entry.name)?.[1])
    if (!entry.isDirectory() || !pid || pid === process.pid) continue
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (isRecord(error) && error.code === "ESRCH") {
        await rm(join(root, entry.name), {
          recursive: true,
          force: true,
        }).catch(() => {})
      }
    }
  }
}

export function safeguardsHistoryPath(
  session: string,
  model: string,
  apiKey: string | undefined,
): string {
  const key = createHash("sha256")
    .update(JSON.stringify([session, model, apiKey]))
    .digest("hex")
  return resolve(PATHS.APP_DIR, "safeguards", runName, `${key}.enc`)
}

export function safeguardsTranscriptPrefixes(
  messages: Array<AnthropicInputMessage>,
): Array<string> {
  const hash = createHash("sha256")
  return [
    hash.copy().digest("hex"),
    ...messages.map((message) => {
      const text = JSON.stringify({
        role: message.role,
        content: canonicalTranscriptContent(message.content),
      })
      hash.update(text).update("\n")
      return hash.copy().digest("hex")
    }),
  ]
}

// Clients resend the same system text as either a string or text blocks.
function canonicalTranscriptContent(
  content: AnthropicInputMessage["content"],
): unknown {
  if (!Array.isArray(content)) return content
  const text: Array<string> = []
  for (const block of content) {
    if (
      !isRecord(block)
      || block.type !== "text"
      || typeof block.text !== "string"
    ) {
      return JSON.parse(
        JSON.stringify(content, (key, value: unknown) =>
          key === "cache_control" ? undefined : value,
        ),
      )
    }
    text.push(block.text)
  }
  return text.join("")
}

export async function withSafeguardsHistory<T>(
  file: string,
  review: () => Promise<T>,
): Promise<T> {
  const previous = pendingReviews.get(file) ?? Promise.resolve()
  const current = previous.then(review, review)
  pendingReviews.set(file, current)
  try {
    return await current
  } finally {
    if (pendingReviews.get(file) === current) pendingReviews.delete(file)
  }
}

export async function readSafeguardsHistory(
  file: string,
  prefixes: Array<string>,
  environment: string,
  signal?: AbortSignal,
): Promise<SafeguardsHistory | undefined> {
  if (discardedHistoryFiles.has(file)) return
  try {
    const record = Buffer.from(
      await readFile(file, { encoding: "utf8", signal }),
      "base64",
    )
    const tagEnd = ivLength + tagLength
    const decipher = createDecipheriv(
      "aes-256-gcm",
      runKey,
      record.subarray(0, ivLength),
    )
    decipher.setAAD(Buffer.from(basename(file)))
    decipher.setAuthTag(record.subarray(ivLength, tagEnd))
    const plaintext = Buffer.concat([
      decipher.update(record.subarray(tagEnd)),
      decipher.final(),
    ])
    const history = parseJsonObject(plaintext.toString("utf8"))
    const messages = history?.messages
    const first: unknown = Array.isArray(messages) ? messages[0] : undefined
    const storedEnvironment = isRecord(first) ? first.content : undefined
    if (
      typeof history?.cursor === "number"
      && typeof history.prefix === "string"
      && history.prefix === prefixes[history.cursor]
      && Array.isArray(messages)
      && storedEnvironment === environment
    ) {
      return {
        cursor: history.cursor,
        prefix: history.prefix,
        messages: messages as SafeguardsHistory["messages"],
      }
    }
  } catch {
    // A missing or unreadable checkpoint starts a fresh review thread.
  }
}

export async function discardSafeguardsHistory(file: string): Promise<void> {
  discardedHistoryFiles.add(file)
  try {
    await rm(file, { force: true })
    discardedHistoryFiles.delete(file)
  } catch {
    // Keep the checkpoint invalid if the file cannot be removed.
  }
}

export async function writeSafeguardsHistory(
  file: string,
  history: SafeguardsHistory,
  signal: AbortSignal,
): Promise<void> {
  let tempFile: string | undefined
  try {
    await ensureRunDirectory(dirname(file))
    signal.throwIfAborted()
    const iv = randomBytes(ivLength)
    const cipher = createCipheriv("aes-256-gcm", runKey, iv)
    cipher.setAAD(Buffer.from(basename(file)))
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(history), "utf8"),
      cipher.final(),
    ])
    const record = Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
    const temporaryPath = `${file}.${iv.toString("hex")}.tmp`
    const handle = await open(temporaryPath, "wx", 0o600)
    tempFile = temporaryPath
    try {
      await handle.writeFile(record.toString("base64"), { signal })
      await handle.sync()
    } finally {
      await handle.close()
    }
    signal.throwIfAborted()
    await rename(tempFile, file)
    discardedHistoryFiles.delete(file)
  } catch {
    if (tempFile) await rm(tempFile, { force: true }).catch(() => {})
    // A storage failure cannot change the completed review verdicts.
  }
}

import { maxImages, maxImageBytes, type MessageOptions } from "../../composer"

export const maxBodyBytes = 128 * 1024
export const maxMessageBytes = 12 * 1024 * 1024

export class BadRequest extends Error {}

export async function readJson(
  request: Request,
  limit = maxBodyBytes,
): Promise<Record<string, unknown>> {
  if (
    !/^application\/json(?:\s*;|$)/i.test(
      request.headers.get("content-type") ?? "",
    )
  ) {
    throw new BadRequest("Expected JSON.")
  }
  if (Number(request.headers.get("content-length")) > limit) {
    throw new BadRequest("Request is too large.")
  }
  const reader = request.body?.getReader()
  if (!reader) throw new BadRequest("Missing request body.")
  const chunks: Uint8Array[] = []
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    void reader.cancel().catch(() => undefined)
  }, 10_000)
  timeout.unref?.()
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) {
        await reader.cancel()
        throw new BadRequest("Request is too large.")
      }
      chunks.push(value)
    }
    if (timedOut) throw new BadRequest("Request body timed out.")
    const value: unknown = JSON.parse(
      Buffer.concat(chunks, length).toString("utf8"),
    )
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new BadRequest("Expected a JSON object.")
    }
    return value as Record<string, unknown>
  } catch (error) {
    if (error instanceof BadRequest) throw error
    throw new BadRequest("Invalid JSON.")
  } finally {
    clearTimeout(timeout)
    reader.releaseLock()
  }
}

export function stringField(
  body: Record<string, unknown>,
  key: string,
  max = 256,
): string {
  const value = body[key]
  if (
    typeof value !== "string"
    || !value.trim()
    || Buffer.byteLength(value) > max
  ) {
    throw new BadRequest(`Invalid ${key}.`)
  }
  return value
}

export function messageOptions(body: Record<string, unknown>): MessageOptions {
  const { plan, fast, images, skillId } = body
  if (
    (plan !== undefined && typeof plan !== "boolean")
    || (fast !== undefined && typeof fast !== "boolean")
  )
    throw new BadRequest("Invalid mode.")
  if (
    skillId !== undefined
    && (typeof skillId !== "string" || !/^[a-f0-9]{64}$/.test(skillId))
  )
    throw new BadRequest("Invalid skillId.")
  const options: MessageOptions = { plan, fast, ...(skillId && { skillId }) }
  if (images === undefined) return options
  if (!Array.isArray(images) || !images.length || images.length > maxImages)
    throw new BadRequest("Attach up to four images.")
  let total = 0
  options.images = images.map((value: unknown) => {
    if (typeof value !== "string") throw new BadRequest("Invalid image.")
    const prefix = /^data:image\/(png|jpeg|webp);base64,/.exec(value)
    if (!prefix) throw new BadRequest("Use inline PNG, JPEG or WebP images.")
    const encoded = value.slice(prefix[0].length)
    const data = Buffer.from(encoded, "base64")
    total += data.length
    if (total > maxImageBytes)
      throw new BadRequest("Images must total at most 8 MiB.")
    const matches =
      prefix[1] === "png" ?
        data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
      : prefix[1] === "jpeg" ?
        data[0] === 255 && data[1] === 216 && data[2] === 255
      : data.toString("latin1", 0, 4) === "RIFF"
        && data.toString("latin1", 8, 12) === "WEBP"
    if (!matches || data.toString("base64") !== encoded)
      throw new BadRequest("Invalid image data.")
    return value
  })
  return options
}

export function optionalField(body: Record<string, unknown>, key: string) {
  return body[key] === undefined ? undefined : stringField(body, key)
}

export function viewThread(query: URLSearchParams): string | null {
  const fields = [...query]
  if (!fields.length) return null
  if (fields.length !== 1 || !query.has("threadId"))
    throw new BadRequest("Expected optional threadId only.")
  return stringField(Object.fromEntries(query), "threadId")
}

export function historyQuery(body: Record<string, unknown>) {
  if (Object.keys(body).some((key) => key !== "projectId" && key !== "cursor"))
    throw new BadRequest("Expected projectId and optional cursor only.")
  const projectId = stringField(body, "projectId", 128)
  const cursor = optionalField(body, "cursor")
  // Pagination uses a locally issued opaque UUID, never a native RPC cursor.
  if (
    cursor
    && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      cursor,
    )
  )
    throw new BadRequest("Invalid cursor.")
  return { projectId, cursor }
}

export function answerList(body: Record<string, unknown>): string[] {
  const answers = body.answers
  if (
    !Array.isArray(answers)
    || !answers.length
    || answers.length > 8
    || !answers.every(
      (value: unknown): value is string =>
        typeof value === "string" && !!value.trim() && value.length <= 4096,
    )
  )
    throw new BadRequest("Invalid answers.")
  return answers
}

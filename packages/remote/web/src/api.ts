export interface Session {
  authenticated: boolean
  csrf?: string
}

export class HttpError extends Error {
  status: number

  code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function uncertainDelivery(
  reason: unknown,
): "transport" | "dispatch_unknown" | undefined {
  if (reason instanceof HttpError && reason.code === "dispatch_unknown")
    return "dispatch_unknown"
  if (!(reason instanceof HttpError) || reason.status >= 500) return "transport"
}

const minimalActions = new Set([
  "messages",
  "steer",
  "goal",
  "compact",
  "answers",
  "interrupt",
  "takeover",
  "approval",
])

export async function api<T>(
  path: string,
  payload?: object,
  csrf?: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api/" + path, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
    ...(payload && {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(minimalActions.has(path) && { Prefer: "return=minimal" }),
        ...(csrf && { "X-CSRF-Token": csrf }),
      },
      body: JSON.stringify(payload),
    }),
  })
  const data = (
    response.status === 204 ?
      null
    : await response.json().catch(() => null)) as
    | T
    | {
        error?: string
      }
    | null
  if (!response.ok) {
    const message =
      data && typeof data === "object" && "error" in data ?
        data.error
      : undefined
    const code =
      (
        data
        && typeof data === "object"
        && "code" in data
        && typeof data.code === "string"
      ) ?
        data.code
      : undefined
    throw new HttpError(response.status, message ?? "Request failed", code)
  }
  return data as T
}

import type { AdminStatusResponse } from '@copilot-api/core/types/admin'

const ADMIN_KEY_STORAGE_KEY = 'copilot-api.console.admin-key'

export class AdminAuthError extends Error {
  readonly status: number

  constructor(message: string, status = 401) {
    super(message)
    this.name = 'AdminAuthError'
    this.status = status
  }
}

type SignInReason = 'expired' | 'adminKeyRotated'
type UnauthorizedListener = (reason: SignInReason) => void
const unauthorizedListeners = new Set<UnauthorizedListener>()
let authGeneration = 0

export function getAuthGeneration(): number {
  return authGeneration
}

export function notifyWebSignInRequired(
  reason: SignInReason = 'expired',
): void {
  clearStoredAdminKey()
  for (const listener of unauthorizedListeners) {
    listener(reason)
  }
}

export function onWebUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

export function getStoredAdminKey(): string {
  try {
    return (
      window.sessionStorage.getItem(ADMIN_KEY_STORAGE_KEY)?.trim()
      || window.localStorage.getItem(ADMIN_KEY_STORAGE_KEY)?.trim()
      || ''
    )
  } catch {
    return ''
  }
}

export function setStoredAdminKey(key: string, remember = false): void {
  authGeneration += 1
  const normalized = key.trim()
  try {
    if (!normalized) {
      window.sessionStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
      window.localStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
      return
    }
    window.sessionStorage.setItem(ADMIN_KEY_STORAGE_KEY, normalized)
    if (remember) {
      window.localStorage.setItem(ADMIN_KEY_STORAGE_KEY, normalized)
    } else {
      window.localStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
    }
  } catch {
    // Ignore storage failures in restricted browser environments.
  }
}

export function clearStoredAdminKey(): void {
  authGeneration += 1
  try {
    window.sessionStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
    window.localStorage.removeItem(ADMIN_KEY_STORAGE_KEY)
  } catch {
    // Ignore storage failures.
  }
}

export async function readApiError(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as {
      error?: { message?: string }
    }
    return payload.error?.message || response.statusText || 'Request failed'
  } catch {
    return response.statusText || 'Request failed'
  }
}

export function isRemoteHttpConsole(
  {
    protocol,
    hostname,
  }: Pick<Location, 'protocol' | 'hostname'> = window.location,
): boolean {
  // The browser canonicalizes IP literals before exposing location.hostname.
  return (
    protocol === 'http:'
    && hostname !== 'localhost'
    && hostname !== 'localhost.'
    && !/^127(?:\.\d{1,3}){3}$/u.test(hostname)
    && hostname !== '[::1]'
    && !/^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/u.test(hostname)
  )
}

export async function adminFetch(
  path: string,
  init: RequestInit = {},
  options: { adminKey?: string; notifyOn401?: boolean } = {},
): Promise<Response> {
  const key = options.adminKey ?? getStoredAdminKey()
  const generation = authGeneration
  const headers = new Headers(init.headers)
  if (key) headers.set('x-api-key', key)

  const response = await fetch(path, {
    ...init,
    headers,
  })
  if (
    response.status === 401
    && options.notifyOn401 !== false
    && generation === authGeneration
  ) {
    notifyWebSignInRequired()
  }
  return response
}

export async function requireAdminResponse(
  response: Response,
): Promise<Response> {
  if (!response.ok) {
    const message = await readApiError(response)
    if (response.status === 401) {
      throw new AdminAuthError(message, 401)
    }
    throw new Error(message)
  }
  return response
}

export async function adminJson<T>(
  path: string,
  init?: RequestInit,
  options?: { adminKey?: string; notifyOn401?: boolean },
): Promise<T> {
  const response = await requireAdminResponse(
    await adminFetch(path, init, options),
  )
  return (await response.json()) as T
}

export async function adminNullableJson(
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  try {
    const response = await adminFetch(path, init)
    if (!response.ok) return null
    return (await response.json()) as unknown
  } catch {
    return null
  }
}

export async function verifyAdminKey(
  adminKey: string,
): Promise<AdminStatusResponse> {
  return adminJson<AdminStatusResponse>('/admin/status', undefined, {
    adminKey: adminKey.trim(),
    notifyOn401: false,
  })
}

export async function reloadGatewayConfig(): Promise<void> {
  await adminJson('/admin/config/reload', { method: 'POST' })
}

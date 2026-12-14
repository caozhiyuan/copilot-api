import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export type RendererTarget =
  | { type: 'url'; url: string; origin: string }
  | { type: 'file'; filePath: string; normalizedPath: string }

export interface NavigationGuardEvent {
  preventDefault: () => void
  url: string
}

export interface GuardedWebContents {
  on(
    event: 'will-navigate' | 'will-frame-navigate' | 'will-redirect',
    listener: (event: NavigationGuardEvent) => void,
  ): unknown
  on(
    event: 'will-attach-webview',
    listener: (event: { preventDefault: () => void }) => void,
  ): unknown
  setWindowOpenHandler(handler: () => { action: 'deny' }): unknown
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

function normalizeLocalPath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(filePath)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function parseExternalUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (!trimmed || hasAsciiControlChar(trimmed)) return null

  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null
    }
    if (parsed.username || parsed.password) {
      return null
    }
    return parsed.href
  } catch {
    return null
  }
}

export function resolveRendererTarget(options: {
  isPackaged: boolean
  rendererUrl?: string
  rendererFilePath: string
  platform?: NodeJS.Platform
}): RendererTarget {
  if (!options.isPackaged && options.rendererUrl) {
    const trimmed = options.rendererUrl.trim()
    if (trimmed && !hasAsciiControlChar(trimmed)) {
      try {
        const parsed = new URL(trimmed)
        if (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:')
          && !parsed.username
          && !parsed.password
          && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
        ) {
          return {
            type: 'url',
            url: parsed.href,
            origin: parsed.origin,
          }
        }
      } catch {
        // Fall back to the local renderer HTML file when the dev URL is invalid.
      }
    }
  }

  const filePath = path.resolve(options.rendererFilePath)
  return {
    type: 'file',
    filePath,
    normalizedPath: normalizeLocalPath(filePath, options.platform),
  }
}

export function isAllowedNavigationUrl(
  targetUrl: string,
  allowed: RendererTarget,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return false
  }

  if (allowed.type === 'url') {
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && !parsed.username
      && !parsed.password
      && parsed.origin === allowed.origin
    )
  }

  if (parsed.protocol !== 'file:') {
    return false
  }
  if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
    return false
  }

  try {
    parsed.search = ''
    parsed.hash = ''
    const resolvedTarget = normalizeLocalPath(fileURLToPath(parsed), platform)
    return resolvedTarget === allowed.normalizedPath
  } catch {
    return false
  }
}

export function attachWindowNavigationGuards(
  webContents: GuardedWebContents,
  allowed: RendererTarget,
  platform: NodeJS.Platform = process.platform,
): void {
  const guardNavigation = (event: NavigationGuardEvent) => {
    if (!isAllowedNavigationUrl(event.url, allowed, platform)) {
      event.preventDefault()
    }
  }

  webContents.on('will-navigate', guardNavigation)
  webContents.on('will-frame-navigate', guardNavigation)
  webContents.on('will-redirect', guardNavigation)
  webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
}

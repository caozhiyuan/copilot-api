import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  attachWindowNavigationGuards,
  isAllowedNavigationUrl,
  parseExternalUrl,
  resolveRendererTarget,
  type GuardedWebContents,
} from '../electron/window-security'

describe('parseExternalUrl', () => {
  test('accepts and canonicalizes http and https URLs without credentials', () => {
    expect(parseExternalUrl('https://github.com/login/device')).toBe(
      'https://github.com/login/device',
    )
    expect(parseExternalUrl('  http://localhost:4141/usage  ')).toBe(
      'http://localhost:4141/usage',
    )
    expect(parseExternalUrl('https://example.com')).toBe('https://example.com/')
    expect(parseExternalUrl('https://example.com/" --flag')).toBe(
      'https://example.com/%22%20--flag',
    )
    expect(parseExternalUrl('http:\\\\example.com\\path')).toBe(
      'http://example.com/path',
    )
  })

  test('rejects disallowed schemes, credentials, control chars, and invalid inputs', () => {
    for (const candidate of [
      '',
      '   ',
      null,
      123,
      {},
      'not-a-url',
      '\x00https://example.com',
      'ht\ttps://example.com',
      'https://example.com/\r\ncalc',
      'https://example.com/\x7f',
      'file:///etc/passwd',
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ms-msdt:/id',
      '\\\\evil\\share\\payload.exe',
      'https://user:pass@example.com',
      'https://user@example.com',
    ]) {
      expect(parseExternalUrl(candidate)).toBeNull()
    }
  })
})

describe('resolveRendererTarget', () => {
  const rendererFilePath = path.join(process.cwd(), 'out/renderer/index.html')

  test('honors loopback ELECTRON_RENDERER_URL only when unpackaged', () => {
    expect(
      resolveRendererTarget({
        isPackaged: false,
        rendererUrl: 'http://localhost:5173',
        rendererFilePath,
      }),
    ).toEqual({
      type: 'url',
      url: 'http://localhost:5173/',
      origin: 'http://localhost:5173',
    })

    expect(
      resolveRendererTarget({
        isPackaged: false,
        rendererUrl: 'http://[::1]:5173/',
        rendererFilePath,
      }),
    ).toEqual({
      type: 'url',
      url: 'http://[::1]:5173/',
      origin: 'http://[::1]:5173',
    })

    const packagedTarget = resolveRendererTarget({
      isPackaged: true,
      rendererUrl: 'http://localhost:5173',
      rendererFilePath,
    })
    expect(packagedTarget.type).toBe('file')
  })

  test('falls back to local renderer HTML for untrusted or invalid dev URLs', () => {
    for (const rendererUrl of [
      undefined,
      'https://evil.example',
      '\x00http://localhost:5173',
      'http://user:pass@localhost:5173',
      'file:///tmp/evil.html',
      'not-a-url',
    ]) {
      const target = resolveRendererTarget({
        isPackaged: false,
        rendererUrl,
        rendererFilePath,
      })
      expect(target.type).toBe('file')
    }
  })
})

describe('isAllowedNavigationUrl and attachWindowNavigationGuards', () => {
  const rendererFilePath = path.join(process.cwd(), 'out/renderer/index.html')
  const rendererFileUrl = pathToFileURL(path.resolve(rendererFilePath)).href

  test('allows only the packaged renderer HTML file when loaded from disk', () => {
    const allowed = resolveRendererTarget({
      isPackaged: true,
      rendererFilePath,
    })

    expect(isAllowedNavigationUrl(rendererFileUrl, allowed)).toBe(true)
    expect(
      isAllowedNavigationUrl(`${rendererFileUrl}?tab=settings#top`, allowed),
    ).toBe(true)
    expect(
      isAllowedNavigationUrl(
        pathToFileURL(path.resolve(process.cwd(), 'other.html')).href,
        allowed,
      ),
    ).toBe(false)
    expect(
      isAllowedNavigationUrl('file://evil-host/share/index.html', allowed),
    ).toBe(false)
    expect(isAllowedNavigationUrl('file:///tmp/%2f/index.html', allowed)).toBe(
      false,
    )
    expect(isAllowedNavigationUrl('https://evil.example', allowed)).toBe(false)
    expect(isAllowedNavigationUrl('javascript:alert(1)', allowed)).toBe(false)
    expect(isAllowedNavigationUrl('not-a-url', allowed)).toBe(false)
  })

  test('handles case-insensitive file comparison on win32 and exact on posix', () => {
    const upperRendererFileUrl = rendererFileUrl
      .toUpperCase()
      .replace(/^FILE:/, 'file:')

    const winTarget = resolveRendererTarget({
      isPackaged: true,
      rendererFilePath,
      platform: 'win32',
    })
    expect(
      isAllowedNavigationUrl(upperRendererFileUrl, winTarget, 'win32'),
    ).toBe(true)

    const posixTarget = resolveRendererTarget({
      isPackaged: true,
      rendererFilePath,
      platform: 'linux',
    })
    expect(isAllowedNavigationUrl(rendererFileUrl, posixTarget, 'linux')).toBe(
      true,
    )
    expect(
      isAllowedNavigationUrl(upperRendererFileUrl, posixTarget, 'linux'),
    ).toBe(false)
  })

  test('allows only the dev server origin without credentials when loaded from a loopback URL', () => {
    const allowed = resolveRendererTarget({
      isPackaged: false,
      rendererUrl: 'http://localhost:5173',
      rendererFilePath,
    })

    expect(
      isAllowedNavigationUrl('http://localhost:5173/settings', allowed),
    ).toBe(true)
    expect(
      isAllowedNavigationUrl('http://user:pass@localhost:5173/', allowed),
    ).toBe(false)
    expect(isAllowedNavigationUrl('http://localhost:9999/', allowed)).toBe(
      false,
    )
    expect(isAllowedNavigationUrl('https://evil.example', allowed)).toBe(false)
    expect(isAllowedNavigationUrl(rendererFileUrl, allowed)).toBe(false)
  })

  test('blocks disallowed navigations, subframe navigations, redirects, webviews, and window.open', () => {
    class MockWebContents extends EventEmitter implements GuardedWebContents {
      openHandler?: () => { action: 'deny' }

      setWindowOpenHandler(handler: () => { action: 'deny' }): void {
        this.openHandler = handler
      }
    }

    const webContents = new MockWebContents()
    const allowed = resolveRendererTarget({
      isPackaged: true,
      rendererFilePath,
    })
    attachWindowNavigationGuards(webContents, allowed)

    for (const eventName of [
      'will-navigate',
      'will-frame-navigate',
      'will-redirect',
    ]) {
      let prevented = 0
      webContents.emit(eventName, {
        preventDefault: () => {
          prevented += 1
        },
        url: rendererFileUrl,
      })
      expect(prevented).toBe(0)

      webContents.emit(eventName, {
        preventDefault: () => {
          prevented += 1
        },
        url: 'https://evil.example',
      })
      expect(prevented).toBe(1)
    }

    let webviewPrevented = 0
    webContents.emit('will-attach-webview', {
      preventDefault: () => {
        webviewPrevented += 1
      },
    })
    expect(webviewPrevented).toBe(1)
    expect(webContents.openHandler?.()).toEqual({ action: 'deny' })
  })
})

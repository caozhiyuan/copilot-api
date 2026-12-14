import { describe, expect, test } from 'bun:test'

import en from '../shared/locales/en'
import zh from '../shared/locales/zh'

function flattenLocaleLeaves(
  source: Record<string, unknown>,
  prefix = '',
  output = new Map<string, unknown>(),
): Map<string, unknown> {
  for (const [key, value] of Object.entries(source)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenLocaleLeaves(value as Record<string, unknown>, path, output)
    } else {
      output.set(path, value)
    }
  }
  return output
}

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{[A-Za-z0-9_]+\}/g)]
    .map((match) => match[0])
    .sort()
}

describe('desktop locale parity', () => {
  const enLeaves = flattenLocaleLeaves(en as unknown as Record<string, unknown>)
  const zhLeaves = flattenLocaleLeaves(zh as unknown as Record<string, unknown>)

  test('en and zh define the exact same leaf keys', () => {
    const missingInZh = [...enLeaves.keys()].filter((key) => !zhLeaves.has(key))
    const missingInEn = [...zhLeaves.keys()].filter((key) => !enLeaves.has(key))

    expect(enLeaves.size).toBeGreaterThan(0)
    expect(missingInZh).toEqual([])
    expect(missingInEn).toEqual([])
  })

  test('every locale leaf is a non-empty string with matching placeholders', () => {
    const invalidLeaves: string[] = []
    const placeholderMismatches: string[] = []

    for (const [key, enValue] of enLeaves) {
      const zhValue = zhLeaves.get(key)
      if (typeof enValue !== 'string' || enValue.trim().length === 0) {
        invalidLeaves.push(`en:${key}`)
        continue
      }
      if (typeof zhValue !== 'string' || zhValue.trim().length === 0) {
        invalidLeaves.push(`zh:${key}`)
        continue
      }
      const enPlaceholders = extractPlaceholders(enValue)
      const zhPlaceholders = extractPlaceholders(zhValue)
      if (enPlaceholders.join(',') !== zhPlaceholders.join(',')) {
        placeholderMismatches.push(
          `${key} (en: [${enPlaceholders.join(', ')}], zh: [${zhPlaceholders.join(', ')}])`,
        )
      }
    }

    expect(invalidLeaves).toEqual([])
    expect(placeholderMismatches).toEqual([])
  })
})

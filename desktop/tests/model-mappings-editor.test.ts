import { describe, expect, test } from 'bun:test'
import {
  buildModelMappingsFromRows,
  createModelMappingRow,
  mergeModelMappingRows,
  modelMappingsToRows,
} from '../src/lib/model-mappings-editor'

describe('model mapping presets', () => {
  test('updates matching rows in place and appends missing rules without duplicates', () => {
    const rows = modelMappingsToRows({ existing: 'old', alias: 'custom/model' })
    const mappings = { existing: 'codex/existing', added: 'codex/added' }
    const next = mergeModelMappingRows(rows, mappings)
    expect(next[0]).toEqual({ ...rows[0], target: 'codex/existing' })
    expect(next[1]).toBe(rows[1])
    expect(mergeModelMappingRows(next, mappings)).toEqual(next)
    expect(buildModelMappingsFromRows(next)).toEqual({
      ok: true,
      modelMappings: { ...mappings, alias: 'custom/model' },
    })
    expect(rows[0].target).toBe('old')
  })

  test('adds mappings to an empty draft and preserves incomplete edits for validation', () => {
    expect(
      buildModelMappingsFromRows(mergeModelMappingRows([], { a: 'b' })),
    ).toEqual({ ok: true, modelMappings: { a: 'b' } })
    const blank = createModelMappingRow()
    const incomplete = createModelMappingRow('unfinished')
    const next = mergeModelMappingRows([blank, incomplete], { a: 'b' })
    expect(next.slice(0, 2)).toEqual([blank, incomplete])
    expect(buildModelMappingsFromRows([blank])).toEqual({
      ok: true,
      modelMappings: {},
    })
    expect(buildModelMappingsFromRows(next)).toEqual({
      ok: false,
      reason: 'incomplete',
    })
  })

  test('keeps duplicate user edits invalid instead of silently discarding them', () => {
    const rows = [
      createModelMappingRow('a', 'first'),
      createModelMappingRow('a', 'second'),
    ]
    expect(
      buildModelMappingsFromRows(mergeModelMappingRows(rows, { a: 'b' })),
    ).toEqual({ ok: false, reason: 'duplicate', model: 'a' })
    expect(mergeModelMappingRows(rows, {})).toEqual(rows)
  })

  test('round-trips comma-separated fallback targets to and from arrays', () => {
    const rows = modelMappingsToRows({
      primary: ['copilot/claude-4', 'openrouter/claude-4'],
      single: 'codex/gpt-5',
    })
    expect(rows[0].target).toBe('copilot/claude-4, openrouter/claude-4')
    expect(rows[1].target).toBe('codex/gpt-5')

    expect(buildModelMappingsFromRows(rows)).toEqual({
      ok: true,
      modelMappings: {
        primary: ['copilot/claude-4', 'openrouter/claude-4'],
        single: 'codex/gpt-5',
      },
    })

    // Deduplicates repeated targets and collapses single target to string
    expect(
      buildModelMappingsFromRows([
        createModelMappingRow('dedup', ' a/1 , b/2 , a/1 '),
        createModelMappingRow('collapsed', ' only/1 , '),
      ]),
    ).toEqual({
      ok: true,
      modelMappings: {
        dedup: ['a/1', 'b/2'],
        collapsed: 'only/1',
      },
    })

    // Rejects comma-only targets as incomplete
    expect(
      buildModelMappingsFromRows([createModelMappingRow('broken', ' , , ')]),
    ).toEqual({ ok: false, reason: 'incomplete' })
  })

  test('retains configured strategies by alias when rows are edited or replaced by presets', () => {
    const rows = modelMappingsToRows(
      { 'alias.v1': ['one', 'two'], explicit: 'three', legacy: 'four' },
      {
        'alias.v1': 'session-balanced',
        explicit: 'failover',
        legacy: 'unknown',
      },
    )
    expect(rows.map((row) => row.strategy)).toEqual([
      'session-balanced',
      'failover',
      undefined,
    ])
    const next = mergeModelMappingRows(rows, {
      'alias.v1': 'codex/replacement',
    })
    next[0] = { ...next[0], source: ' alias.v2 ' }
    expect(buildModelMappingsFromRows(next)).toEqual({
      ok: true,
      modelMappings: {
        'alias.v2': 'codex/replacement',
        explicit: 'three',
        legacy: 'four',
      },
      modelMappingStrategies: {
        'alias.v2': 'session-balanced',
        explicit: 'failover',
      },
    })
  })
})

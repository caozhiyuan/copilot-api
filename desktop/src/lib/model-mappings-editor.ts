import type {
  ModelMappingTarget,
  UpstreamRoutingStrategy,
} from '@copilot-api/core/types/config'

export interface ModelMappingRow {
  id: string
  source: string
  target: string
  strategy?: UpstreamRoutingStrategy
  listed?: boolean
}

export type ModelMappingsValidationResult =
  | {
      modelMappings: Record<string, ModelMappingTarget>
      modelMappingStrategies?: Record<string, UpstreamRoutingStrategy>
      listedModelMappings?: string[]
      ok: true
    }
  | {
      model?: string
      ok: false
      reason: 'duplicate' | 'incomplete'
    }

function createModelMappingRowId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function formatModelMappingTarget(target: ModelMappingTarget): string {
  return Array.isArray(target) ? target.join(', ') : target
}

export function parseModelMappingTargets(target: string): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const part of target.split(',')) {
    const trimmed = part.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

export function createModelMappingRow(
  source = '',
  target = '',
  id = createModelMappingRowId(),
): ModelMappingRow {
  return {
    id,
    source,
    target,
  }
}

export function modelMappingsToRows(
  modelMappings: Record<string, ModelMappingTarget>,
  modelMappingStrategies?: Record<string, unknown>,
  listedModelMappings?: readonly unknown[],
): ModelMappingRow[] {
  return Object.entries(modelMappings).map(([source, target]) => {
    const row = createModelMappingRow(source, formatModelMappingTarget(target))
    const strategy = readModelMappingStrategy(modelMappingStrategies?.[source])
    if (listedModelMappings?.includes(source)) row.listed = true
    return strategy === undefined ? row : { ...row, strategy }
  })
}

export function readModelMappingStrategy(
  value: unknown,
): UpstreamRoutingStrategy | undefined {
  return value === 'failover' || value === 'session-balanced' ?
      value
    : undefined
}

export function mergeModelMappingRows(
  rows: ModelMappingRow[],
  modelMappings: Record<string, ModelMappingTarget>,
): ModelMappingRow[] {
  const pending = new Map(Object.entries(modelMappings))
  const next = rows.map((row) => {
    const target = pending.get(row.source)
    if (target === undefined) return row
    pending.delete(row.source)
    return { ...row, target: formatModelMappingTarget(target) }
  })
  return [...next, ...modelMappingsToRows(Object.fromEntries(pending))]
}

export function buildModelMappingsFromRows(
  rows: ModelMappingRow[],
): ModelMappingsValidationResult {
  const modelMappings = new Map<string, ModelMappingTarget>()
  const modelMappingStrategies = new Map<string, UpstreamRoutingStrategy>()
  const listedModelMappings: string[] = []

  for (const row of rows) {
    const source = row.source.trim()
    const targets = parseModelMappingTargets(row.target)
    if (!source && targets.length === 0) {
      if (row.target.trim().length > 0) {
        return { ok: false, reason: 'incomplete' }
      }
      continue
    }

    if (!source || targets.length === 0) {
      return { ok: false, reason: 'incomplete' }
    }

    if (modelMappings.has(source)) {
      return { ok: false, model: source, reason: 'duplicate' }
    }

    modelMappings.set(source, targets.length === 1 ? targets[0] : targets)
    if (row.strategy !== undefined)
      modelMappingStrategies.set(source, row.strategy)
    if (row.listed) listedModelMappings.push(source)
  }

  return {
    modelMappings: Object.fromEntries(modelMappings),
    ...(modelMappingStrategies.size ?
      { modelMappingStrategies: Object.fromEntries(modelMappingStrategies) }
    : {}),
    ...(listedModelMappings.length > 0 ? { listedModelMappings } : {}),
    ok: true,
  }
}

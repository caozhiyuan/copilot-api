export type ModelMappingValue = string | string[]

export interface ModelMappingRow {
  id: string
  source: string
  target: string
}

export type ModelMappingsValidationResult =
  | {
      modelMappings: Record<string, ModelMappingValue>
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

function formatModelMappingTarget(target: ModelMappingValue): string {
  return Array.isArray(target) ? target.join(', ') : target
}

function parseModelMappingTargets(target: string): string[] {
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
  modelMappings: Record<string, ModelMappingValue>,
): ModelMappingRow[] {
  return Object.entries(modelMappings).map(([source, target]) =>
    createModelMappingRow(source, formatModelMappingTarget(target)),
  )
}

export function mergeModelMappingRows(
  rows: ModelMappingRow[],
  modelMappings: Record<string, ModelMappingValue>,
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
  const modelMappings: Record<string, ModelMappingValue> = {}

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

    if (Object.hasOwn(modelMappings, source)) {
      return { ok: false, model: source, reason: 'duplicate' }
    }

    modelMappings[source] = targets.length === 1 ? targets[0] : targets
  }

  return { modelMappings, ok: true }
}

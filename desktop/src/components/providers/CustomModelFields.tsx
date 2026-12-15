import { customModelSchema } from '@copilot-api/core/config-editor'
import { isForbiddenModelKey } from '@copilot-api/core/pricing'
import type {
  CustomModelPatch,
  CustomProviderModel,
} from '@copilot-api/core/types/provider-management'
import { useLanguage } from '../../contexts/LanguageContext'
import { Field, formFieldClass, formSelectClass } from '../ui/FormControls'

const efforts = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]
const numericFields = [
  'contextWindow',
  'maxOutputTokens',
  'temperature',
  'topP',
  'topK',
] as const
const flags = ['contextCache', 'supportPdf'] as const
type ListKey = 'inputModalities' | 'reasoningEfforts' | 'toolContentSupportType'
export type ModelFields = Partial<
  Record<Exclude<keyof CustomProviderModel, ListKey>, string>
    & Record<ListKey, string[]>
>

export interface CustomModelEditing {
  id: string
  fields: CustomProviderModel
  hasExtraBody: boolean
}

export function prefillModelFields(
  metadata?: CustomProviderModel,
): ModelFields {
  return Object.fromEntries(
    Object.entries(metadata ?? {})
      .filter(([key, value]) => key !== 'extraBody' && value !== undefined)
      .map(([key, value]) => [
        key,
        Array.isArray(value) ? [...value]
        : typeof value === 'number' || typeof value === 'boolean' ?
          String(value)
        : typeof value === 'string' ? value
        : '',
      ]),
  )
}

export function parseModelFields(
  id: string,
  fields: ModelFields,
  editing?: CustomModelEditing,
  hasConfiguredPrice = false,
) {
  if (!id || isForbiddenModelKey(id)) return { error: 'invalidId' } as const
  const values: Record<string, unknown> = Object.fromEntries(
    Object.entries(fields).filter(([key, value]) => {
      if (value.length > 0) return true
      // An existing empty list is an explicit setting, not a cleared selection.
      const previous = editing?.fields[key as keyof CustomProviderModel]
      return Array.isArray(previous) && previous.length === 0
    }),
  )
  for (const key of numericFields) {
    if (fields[key]) values[key] = Number(fields[key])
  }
  for (const key of flags) {
    if (fields[key]) values[key] = fields[key] === 'true'
  }
  if (fields.extraBody?.trim()) {
    try {
      values.extraBody = JSON.parse(fields.extraBody)
    } catch {
      return { error: 'invalidBody' } as const
    }
  } else delete values.extraBody
  if (!Object.keys(values).length) {
    if (!editing || (!editing.hasExtraBody && !hasConfiguredPrice)) {
      return { error: editing ? 'removeToClear' : 'missingFields' } as const
    }
    // Keep hidden extraBody and pricing; only clear the visible model fields.
    return {
      data: Object.fromEntries(
        Object.keys(editing.fields)
          .filter((key) => key !== 'extraBody')
          .map((key) => [key, null] as const),
      ) as CustomModelPatch,
    } as const
  }
  const result = customModelSchema.safeParse(values)
  if (!result.success)
    return {
      error:
        result.error.issues[0]?.path[0] === 'extraBody' ?
          'invalidBody'
        : 'invalidFields',
    } as const
  const { defaultReasoningEffort, reasoningEfforts } = result.data
  if (
    defaultReasoningEffort
    && reasoningEfforts
    && !reasoningEfforts.includes(defaultReasoningEffort)
  )
    return { error: 'invalidEffort' } as const
  if (!editing) return { data: result.data } as const
  const previous = editing.fields
  const edits = Object.entries(result.data).filter(([key, value]) => {
    if (key === 'extraBody') return true
    const oldValue = previous[key as keyof CustomProviderModel]
    if (Array.isArray(value) && Array.isArray(oldValue)) {
      return (
        value.length !== oldValue.length
        || !oldValue.every((item: string) => (value as string[]).includes(item))
      )
    }
    return value !== oldValue
  })
  const removed = Object.keys(previous)
    .filter((key) => key !== 'extraBody' && !Object.hasOwn(result.data, key))
    .map((key) => [key, null] as const)
  return {
    data: Object.fromEntries([...edits, ...removed]) as CustomModelPatch,
  } as const
}

export default function CustomModelFields({
  advanced,
  editing,
  fields,
  onChange,
}: {
  advanced: boolean
  editing: boolean
  fields: ModelFields
  onChange: (fields: ModelFields) => void
}) {
  const { t } = useLanguage()
  const numberField = (key: (typeof numericFields)[number]) => {
    const label = t(`customModel.${key}`)
    const integer = key === 'contextWindow' || key === 'maxOutputTokens'
    return (
      <Field key={key} label={label}>
        <input
          type="number"
          aria-label={label}
          className={formFieldClass}
          min={integer ? 1 : undefined}
          step={integer ? 1 : 'any'}
          value={fields[key] ?? ''}
          onChange={(e) => onChange({ ...fields, [key]: e.target.value })}
        />
      </Field>
    )
  }
  const select = (
    key:
      | 'type'
      | 'defaultReasoningEffort'
      | 'reasoningField'
      | (typeof flags)[number],
    options: string[],
  ) => {
    const label = t(`customModel.${key}`)
    return (
      <Field key={key} label={label}>
        <select
          aria-label={label}
          className={formSelectClass}
          value={fields[key] ?? ''}
          onChange={(e) => onChange({ ...fields, [key]: e.target.value })}
        >
          <option value="">{t('customModel.inherit')}</option>
          {options.map((value) => (
            <option key={value} value={value}>
              {value === 'true' ?
                t('providers.enabled')
              : value === 'false' ?
                t('providers.disabled')
              : value}
            </option>
          ))}
        </select>
      </Field>
    )
  }
  const multi = (key: ListKey, options: string[]) => {
    const selected = fields[key] ?? []
    return (
      <fieldset>
        <legend className="mb-2 text-xs font-medium text-ink-soft">
          {t(`customModel.${key}`)}
        </legend>
        <div className="flex flex-wrap gap-2">
          {options.map((value) => (
            <label
              key={value}
              className="flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-xs text-ink has-checked:border-blue-400 has-checked:bg-blue-500/10"
            >
              <input
                type="checkbox"
                aria-label={value}
                checked={selected.includes(value)}
                onChange={(event) =>
                  onChange({
                    ...fields,
                    [key]: options.filter((item) =>
                      item === value ?
                        event.target.checked
                      : selected.includes(item),
                    ),
                  })
                }
              />
              {value}
            </label>
          ))}
        </div>
      </fieldset>
    )
  }
  if (!advanced)
    return (
      <>
        <div className="grid grid-cols-2 gap-3">
          {numberField('contextWindow')}
          {numberField('maxOutputTokens')}
        </div>
        {multi('inputModalities', ['text', 'image'])}
        {multi('reasoningEfforts', efforts)}
        <p className="text-xs leading-5 text-ink-faint">
          {t(editing ? 'customModel.editHint' : 'customModel.hint')}
        </p>
      </>
    )
  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {select('type', [
          'anthropic',
          'openai-compatible',
          'openai-responses',
          'google',
        ])}
        {select('defaultReasoningEffort', efforts)}
        {select('reasoningField', ['reasoning_content', 'reasoning'])}
        {numericFields.slice(2).map(numberField)}
        {flags.map((key) => select(key, ['true', 'false']))}
      </div>
      {multi('toolContentSupportType', ['array', 'image', 'pdf'])}
      <Field label={t('customModel.extraBody')}>
        <textarea
          aria-label={t('customModel.extraBody')}
          rows={3}
          className={`font-mono ${formFieldClass}`}
          placeholder="{}"
          value={fields.extraBody ?? ''}
          onChange={(e) => onChange({ ...fields, extraBody: e.target.value })}
        />
      </Field>
      <p className="text-xs text-ink-faint">{t('customModel.bodyHint')}</p>
    </>
  )
}

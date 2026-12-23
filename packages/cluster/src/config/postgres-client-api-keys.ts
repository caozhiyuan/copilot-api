import type postgres from "postgres"
import { isDeepStrictEqual } from "node:util"

import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"

type Tx = postgres.TransactionSql
type Document = Record<string, unknown>
export type KeyRow = {
  id: string
  encrypted_key: string
  key_fingerprint: string
  name: string | null
  enabled: boolean | null
  expires_at: string | Date | null
  allowed_models: string[] | null
  quota_period: string | null
  quota_amount: number | string | null
  quota_currency: string | null
  rpm: number | string | null
  tpm: number | string | null
  max_concurrency: number | string | null
  extra: Document | null
}
export type NormalizeClientKeyRecords = (
  value: unknown,
) => GatewayApiKeyConfig[]
type KeyRecord = Document & { id: string; key: string }
type Seal = (document: object, domain: string) => string
type Unseal = (ciphertext: string, domain: string) => Document
type Fingerprint = (key: string) => string

export async function createClientKeysTable(tx: Tx) {
  await tx`CREATE TABLE IF NOT EXISTS copilot_config.client_api_keys (
    row_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    id text COLLATE "C" NOT NULL, encrypted_key text NOT NULL,
    name text, enabled boolean, expires_at timestamptz, allowed_models text[],
    quota_period text, quota_amount numeric, quota_currency text,
    rpm bigint, tpm bigint, max_concurrency bigint, extra jsonb,
    key_fingerprint varchar(64) NOT NULL,
    created_by text NOT NULL DEFAULT 'system', created_at timestamptz NOT NULL DEFAULT now(),
    updated_by text NOT NULL DEFAULT 'system', updated_at timestamptz NOT NULL DEFAULT now(),
    deleted boolean NOT NULL DEFAULT false
  )`
  await tx`CREATE UNIQUE INDEX IF NOT EXISTS client_api_keys_active_id
    ON copilot_config.client_api_keys(id) WHERE NOT deleted`
  await tx`CREATE UNIQUE INDEX IF NOT EXISTS client_api_keys_active_fingerprint
    ON copilot_config.client_api_keys(key_fingerprint) WHERE NOT deleted`
}

const keyDomain = (id: string, fingerprint: string) =>
  "copilot-api:postgres-client-key:v2:" + id + ":" + fingerprint

export function decodeClientKey(
  row: KeyRow,
  unseal: Unseal,
  fingerprint: Fingerprint,
): KeyRecord {
  const fp = row.key_fingerprint
  const { key } = unseal(row.encrypted_key, keyDomain(row.id, fp))
  if (typeof key !== "string" || !key || fingerprint(key) !== fp)
    throw new Error("Invalid client key")
  const { quota, rateLimit, ...extra } = row.extra ?? {}
  const rate = {
    ...(rateLimit as Document),
    ...(row.rpm !== null && { rpm: Number(row.rpm) }),
    ...(row.tpm !== null && { tpm: Number(row.tpm) }),
    ...(row.max_concurrency !== null && {
      maxConcurrency: Number(row.max_concurrency),
    }),
  }
  return {
    ...extra,
    id: row.id,
    key,
    ...(row.name !== null && { name: row.name }),
    ...(row.enabled !== null && { enabled: row.enabled }),
    ...(row.expires_at !== null && {
      expiresAt: new Date(row.expires_at).toISOString(),
    }),
    ...(row.allowed_models !== null && { allowedModels: row.allowed_models }),
    ...(row.quota_period !== null && {
      quota: {
        ...(quota as Document),
        period: row.quota_period,
        amount: Number(row.quota_amount),
        ...(row.quota_currency !== null && { currency: row.quota_currency }),
      },
    }),
    ...((rateLimit !== undefined || Object.keys(rate).length > 0) && {
      rateLimit: rate,
    }),
  }
}

export function clientRecords(
  input: unknown,
  normalizeApiKeyRecords: NormalizeClientKeyRecords,
) {
  const validated = normalizeApiKeyRecords(input)
  // Retain extension fields and known policy values as stored previously.
  const original = new Map<string, Document>()
  for (const raw of (input ?? []) as (Document | string)[]) {
    const key = (typeof raw === "string" ? raw : (raw.key as string)).trim()
    if (!original.has(key))
      original.set(key, typeof raw === "string" ? {} : raw)
  }
  const records = validated.map(({ id, key, expiresAt }) => ({
    ...original.get(key),
    id,
    key,
    ...(expiresAt && { expiresAt }),
  }))
  return { records, validated }
}

export function splitClientKeys(config: Document) {
  const auth = config.auth as Document | undefined
  if (
    !auth
    || (!Object.hasOwn(auth, "apiKeyConfigs")
      && !Object.hasOwn(auth, "apiKeys"))
  )
    return { config, records: undefined, hasKeys: false }
  const { apiKeyConfigs, apiKeys, ...otherAuth } = auth
  const modern = Object.hasOwn(auth, "apiKeyConfigs")
  if (
    !modern
    && (!Array.isArray(apiKeys)
      || apiKeys.some((key) => typeof key !== "string"))
  )
    throw new Error("Invalid legacy client key configuration")
  return {
    config: { ...config, auth: otherAuth },
    records: modern ? apiKeyConfigs : apiKeys,
    hasKeys: true,
  }
}

function encodeClientKey(
  record: KeyRecord,
  seal: Seal,
  fingerprint: Fingerprint,
) {
  const {
    id,
    key,
    name,
    enabled,
    expiresAt,
    allowedModels,
    quota,
    rateLimit,
    ...extra
  } = record
  const { period, amount, currency, ...quotaExtra } = (quota ?? {}) as Document
  const { rpm, tpm, maxConcurrency, ...rateExtra } = (rateLimit
    ?? {}) as Document
  if (Object.keys(quotaExtra).length) extra.quota = quotaExtra
  if (
    rateLimit
    && (Object.keys(rateExtra).length
      || (rpm === undefined
        && tpm === undefined
        && maxConcurrency === undefined))
  )
    extra.rateLimit = rateExtra
  const fp = fingerprint(key)
  return {
    id,
    encrypted_key: seal({ key }, keyDomain(id, fp)),
    name,
    enabled,
    expires_at: expiresAt,
    allowed_models: allowedModels,
    quota_period: period,
    quota_amount: amount,
    quota_currency: currency,
    rpm,
    tpm,
    max_concurrency: maxConcurrency,
    extra: Object.keys(extra).length ? extra : null,
    key_fingerprint: fp,
  }
}

export async function writeClientRows(
  tx: Tx,
  records: KeyRecord[],
  seal: Seal,
  fingerprint: Fingerprint,
) {
  if (!records.length) return
  const changed = records.map((record) =>
    encodeClientKey(record, seal, fingerprint),
  )
  await tx`INSERT INTO copilot_config.client_api_keys (
        id, encrypted_key, key_fingerprint, name, enabled, expires_at, allowed_models,
        quota_period, quota_amount, quota_currency, rpm, tpm, max_concurrency, extra,
        created_by, updated_by
      )
      SELECT id, encrypted_key, key_fingerprint, name, enabled, expires_at, allowed_models,
        quota_period, quota_amount, quota_currency, rpm, tpm, max_concurrency, extra,
        'admin', 'admin'
      FROM jsonb_populate_recordset(NULL::copilot_config.client_api_keys, ${JSON.stringify(changed)}::text::jsonb)
      ON CONFLICT (id) WHERE NOT deleted DO UPDATE SET
        updated_at = clock_timestamp(), updated_by = 'admin',
        encrypted_key = EXCLUDED.encrypted_key,
        key_fingerprint = EXCLUDED.key_fingerprint,
        name = EXCLUDED.name, enabled = EXCLUDED.enabled, expires_at = EXCLUDED.expires_at,
        allowed_models = EXCLUDED.allowed_models, quota_period = EXCLUDED.quota_period,
        quota_amount = EXCLUDED.quota_amount, quota_currency = EXCLUDED.quota_currency,
        rpm = EXCLUDED.rpm, tpm = EXCLUDED.tpm, max_concurrency = EXCLUDED.max_concurrency, extra = EXCLUDED.extra`
}

export async function replaceClientRows(
  tx: Tx,
  rows: KeyRow[],
  records: KeyRecord[],
  seal: Seal,
  unseal: Unseal,
  fingerprint: Fingerprint,
) {
  const previous = new Map(rows.map((row) => [row.id, row]))
  const changed: KeyRecord[] = []
  const deleteIds = new Set<string>()
  const invalidations = new Set<string>()
  for (const record of records) {
    const row = previous.get(record.id)
    previous.delete(record.id)
    if (
      row
      && isDeepStrictEqual(decodeClientKey(row, unseal, fingerprint), record)
    )
      continue
    if (row) {
      invalidations.add(row.key_fingerprint)
      deleteIds.add(row.id)
    }
    changed.push(record)
    invalidations.add(fingerprint(record.key))
  }
  for (const row of previous.values()) {
    deleteIds.add(row.id)
    invalidations.add(row.key_fingerprint)
  }
  // Soft-delete changed rows before inserting so an explicit administrative bulk
  // replacement can move a credential between IDs without uniqueness races.
  if (deleteIds.size)
    await tx`UPDATE copilot_config.client_api_keys
      SET deleted = true, updated_at = clock_timestamp(), updated_by = 'admin'
      WHERE NOT deleted AND id = ANY(${tx.array([...deleteIds])}::text[])`
  await writeClientRows(tx, changed, seal, fingerprint)
  return [...invalidations]
}

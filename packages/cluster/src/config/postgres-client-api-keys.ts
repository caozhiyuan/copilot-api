import type postgres from "postgres"
import { isDeepStrictEqual } from "node:util"

import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"

type Tx = postgres.TransactionSql
type Document = Record<string, unknown>
export type KeyRow = {
  id: string
  encrypted_key: string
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

// Only the ordered IDs live in the shared document. A NULL list preserves
// the distinction between an absent key configuration and an explicit [].
export type SplitDocument = { config: Document; keyIds: string[] | null }
type StoredKey = { record: Document; encryptedKey: string }

export async function createClientKeysTable(tx: Tx) {
  await tx`CREATE TABLE IF NOT EXISTS copilot_config.client_api_keys (
    id text COLLATE "C" PRIMARY KEY, encrypted_key text NOT NULL,
    name text, enabled boolean, expires_at timestamptz, allowed_models text[],
    quota_period text, quota_amount numeric, quota_currency text,
    rpm bigint, tpm bigint, max_concurrency bigint, extra jsonb
  )`
}

const keyDomain = (id: string) => "copilot-api:postgres-client-key:" + id

export function assembleClientKeys(
  stored: SplitDocument,
  rows: KeyRow[],
  unseal: (ciphertext: string, domain: string) => Document,
) {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const keys = new Map<string, StoredKey>()
  for (const id of stored.keyIds ?? []) {
    const row = byId.get(id)
    if (!row) throw new Error("Incomplete client key set")
    const { key } = unseal(row.encrypted_key, keyDomain(id))
    if (typeof key !== "string") throw new Error("Invalid client key")
    const { quota, rateLimit, ...extra } = row.extra ?? {}
    const rate = {
      ...(rateLimit as Document),
      ...(row.rpm !== null && { rpm: Number(row.rpm) }),
      ...(row.tpm !== null && { tpm: Number(row.tpm) }),
      ...(row.max_concurrency !== null && {
        maxConcurrency: Number(row.max_concurrency),
      }),
    }
    const record = {
      ...extra,
      id,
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
    keys.set(id, { record, encryptedKey: row.encrypted_key })
    byId.delete(id)
  }
  if (byId.size) throw new Error("Unexpected client key rows")
  const config =
    stored.keyIds === null ?
      stored.config
    : {
        ...stored.config,
        auth: {
          ...(stored.config.auth as Document),
          apiKeyConfigs: [...keys.values()].map((k) => k.record),
        },
      }
  return { config, keys }
}

export type NormalizeClientKeyRecords = (
  value: unknown,
) => GatewayApiKeyConfig[]

function clientRecords(
  input: unknown,
  normalizeApiKeyRecords: NormalizeClientKeyRecords,
) {
  const validated = normalizeApiKeyRecords(input)
  // Retain future top-level and nested policies verbatim, without copying
  // the credential or known fields into the extension column.
  const original = new Map<string, Document>()
  for (const raw of (input ?? []) as (Document | string)[]) {
    const key = (typeof raw === "string" ? raw : (raw.key as string)).trim()
    if (!original.has(key))
      original.set(key, typeof raw === "string" ? {} : raw)
  }
  return validated.map(
    ({ id, key, expiresAt }): Document & { id: string; key: string } => ({
      ...original.get(key),
      id,
      key,
      ...(expiresAt && { expiresAt }),
    }),
  )
}

export async function separateClientKeys(
  tx: Tx,
  config: Document,
  previous: Map<string, StoredKey>,
  seal: (document: object, domain: string) => string,
  normalizeApiKeyRecords: NormalizeClientKeyRecords,
): Promise<SplitDocument> {
  const auth = config.auth as Document | undefined
  let rest = config
  let keyIds: string[] | null = null
  const changed: Document[] = []
  if (
    auth
    && (Object.hasOwn(auth, "apiKeyConfigs") || Object.hasOwn(auth, "apiKeys"))
  ) {
    const { apiKeyConfigs, apiKeys, ...otherAuth } = auth
    const modern = Object.hasOwn(auth, "apiKeyConfigs")
    if (
      !modern
      && (!Array.isArray(apiKeys)
        || apiKeys.some((key) => typeof key !== "string"))
    )
      throw new Error("Invalid legacy client key configuration")
    const records = clientRecords(
      modern ? apiKeyConfigs : apiKeys,
      normalizeApiKeyRecords,
    )
    rest = { ...config, auth: otherAuth }
    keyIds = records.map((r) => r.id)
    for (const record of records) {
      const old = previous.get(record.id)
      previous.delete(record.id)
      if (old && isDeepStrictEqual(old.record, record)) continue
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
      const { period, amount, currency, ...quotaExtra } = (quota
        ?? {}) as Document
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
      changed.push({
        id,
        encrypted_key:
          old?.record.key === key ?
            old.encryptedKey
          : seal({ key }, keyDomain(id)),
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
      })
    }
  }
  if (previous.size)
    await tx`DELETE FROM copilot_config.client_api_keys WHERE id = ANY(${tx.array([...previous.keys()])}::text[])`
  if (changed.length)
    await tx`INSERT INTO copilot_config.client_api_keys
      SELECT * FROM jsonb_populate_recordset(NULL::copilot_config.client_api_keys, ${JSON.stringify(changed)}::text::jsonb)
      ON CONFLICT (id) DO UPDATE SET encrypted_key = EXCLUDED.encrypted_key,
        name = EXCLUDED.name, enabled = EXCLUDED.enabled, expires_at = EXCLUDED.expires_at,
        allowed_models = EXCLUDED.allowed_models, quota_period = EXCLUDED.quota_period,
        quota_amount = EXCLUDED.quota_amount, quota_currency = EXCLUDED.quota_currency,
        rpm = EXCLUDED.rpm, tpm = EXCLUDED.tpm, max_concurrency = EXCLUDED.max_concurrency, extra = EXCLUDED.extra`
  return { config: rest, keyIds }
}

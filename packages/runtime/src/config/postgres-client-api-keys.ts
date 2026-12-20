import type postgres from "postgres"
import { normalizeApiKeyRecords } from "./api-key-config"

type Tx = postgres.TransactionSql
type Document = Record<string, unknown>
type KeyRow = { id: string; encrypted_record: string }
type Ref = [string, number]

// The encrypted manifest preserves display order and pins each row version.
// It contains no client secrets or policy. A non-key edit reuses all rows.
export type SplitDocument = { config: Document; keyRefs: Ref[] | null }
type StoredKey = { revision: number; record: Document }

export async function createClientKeysTable(tx: Tx) {
  await tx`CREATE TABLE IF NOT EXISTS copilot_config.client_api_keys (
    id text COLLATE "C" PRIMARY KEY, encrypted_record text NOT NULL
  )`
}

const recordDomain = (id: string, revision: number) =>
  `copilot-api:postgres-client-api-key:v1:${id}:${revision}`

export function assembleClientKeys(
  stored: SplitDocument,
  rows: KeyRow[],
  unseal: (ciphertext: string, domain: string) => Document,
) {
  const ciphertexts = new Map(rows.map((row) => [row.id, row.encrypted_record]))
  const keys = new Map<string, StoredKey>()
  for (const [id, revision] of stored.keyRefs ?? []) {
    const ciphertext = ciphertexts.get(id)
    if (!ciphertext) throw new Error("Incomplete client key set")
    const value = unseal(ciphertext, recordDomain(id, revision))
    if (value.id !== id) throw new Error("Invalid client key row")
    keys.set(id, { revision, record: value })
    ciphertexts.delete(id)
  }
  if (ciphertexts.size) throw new Error("Unexpected client key rows")
  const config =
    stored.keyRefs === null ?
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

// Preserve unknown policy fields (including nested fields) as the config editor
// does. Auth still uses its usual validator, stable IDs and duplicate handling.
function clientRecords(input: unknown) {
  const validated = normalizeApiKeyRecords(input)
  const original = new Map<string, object>()
  for (const raw of (input ?? []) as unknown[]) {
    if (typeof raw === "string") {
      if (!original.has(raw.trim())) original.set(raw.trim(), {})
    } else if (
      raw
      && typeof raw === "object"
      && "key" in raw
      && typeof raw.key === "string"
    ) {
      if (!original.has(raw.key.trim())) original.set(raw.key.trim(), raw)
    }
  }
  return validated.map(({ id, key }) => ({ ...original.get(key), id, key }))
}

export async function separateClientKeys(
  tx: Tx,
  config: Document,
  revision: number,
  previous: Map<string, StoredKey>,
  seal: (document: object, domain: string) => string,
): Promise<SplitDocument> {
  const auth = config.auth as Document | undefined
  const hasKeys =
    auth
    && (Object.hasOwn(auth, "apiKeyConfigs") || Object.hasOwn(auth, "apiKeys"))
  let rest = config
  const keyRefs: Ref[] | null = hasKeys ? [] : null
  const changed: KeyRow[] = []
  if (hasKeys && keyRefs) {
    // An explicitly empty modern list overrides even nonempty retired legacy keys.
    const { apiKeyConfigs, apiKeys, ...otherAuth } = auth
    const modern = Object.hasOwn(auth, "apiKeyConfigs")
    if (
      !modern
      && (!Array.isArray(apiKeys)
        || apiKeys.some((key) => typeof key !== "string"))
    )
      throw new Error("Invalid legacy client key configuration")
    const records = clientRecords(modern ? apiKeyConfigs : apiKeys)
    rest = { ...config, auth: otherAuth }
    for (const record of records) {
      const old = previous.get(record.id)
      previous.delete(record.id)
      if (old && JSON.stringify(old.record) === JSON.stringify(record)) {
        keyRefs.push([record.id, old.revision])
      } else {
        keyRefs.push([record.id, revision])
        changed.push({
          id: record.id,
          encrypted_record: seal(record, recordDomain(record.id, revision)),
        })
      }
    }
  }
  if (previous.size)
    await tx`DELETE FROM copilot_config.client_api_keys WHERE id = ANY(${tx.array([...previous.keys()])}::text[])`
  if (changed.length)
    await tx`INSERT INTO copilot_config.client_api_keys ${tx(changed)}
      ON CONFLICT (id) DO UPDATE SET encrypted_record = EXCLUDED.encrypted_record`
  return { config: rest, keyRefs }
}

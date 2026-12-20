import {
  adminFetch,
  getAuthGeneration,
  getStoredAdminKey,
  isRemoteHttpConsole,
  notifyWebSignInRequired,
} from './client'

const path = '/admin/api-keys/admin-key-rotation'
const requestOptions = () => ({
  cache: 'no-store' as const,
  redirect: 'error' as const,
  signal: AbortSignal.timeout(10_000),
})

async function verifyRotationKey(key?: string): Promise<boolean> {
  const response = await adminFetch(path, requestOptions(), {
    adminKey: key,
    notifyOn401: false,
  })
  return response.status === 204
}

export async function supportsAdminKeyRotation(): Promise<boolean> {
  return verifyRotationKey().catch(() => false)
}

type RotationResult =
  | 'rotated'
  | 'invalidNewKey'
  | 'incorrectCurrentKey'
  | 'unchangedKey'
  | 'matchesClientKey'
  | 'conflict'
  | 'insecure'
  | 'failed'
  | 'unconfirmed'
  | 'expired'

export async function rotateAdminKey(
  currentKey: string,
  newKey: string,
): Promise<RotationResult> {
  if (isRemoteHttpConsole()) return 'insecure'

  const generation = getAuthGeneration()
  const sessionKey = getStoredAdminKey()
  if (!sessionKey) return 'expired'
  if (newKey === sessionKey || newKey === currentKey) return 'unchangedKey'
  const completed = (): 'rotated' => {
    // A concurrent old session request may already have sent this tab to the
    // login page. Show the rotation notice there too, but never sign out a
    // replacement session that logged in while the rotation was pending.
    if (generation === getAuthGeneration() || !getStoredAdminKey()) {
      notifyWebSignInRequired('adminKeyRotated')
    }
    return 'rotated'
  }

  const response = await adminFetch(
    path,
    {
      ...requestOptions(),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentKey, newKey }),
    },
    { adminKey: sessionKey, notifyOn401: false },
  ).catch(() => null)

  if (response?.status === 204) return completed()
  if (response?.status === 409) return 'conflict'
  if (!response || response.status === 401 || response.status >= 500) {
    // Never retry the write automatically. A read-only auth check against
    // the canonical PG config confirms a successful but unacknowledged write.
    if (await verifyRotationKey(newKey).catch(() => false)) return completed()
    if (response?.status === 401 && generation === getAuthGeneration()) {
      notifyWebSignInRequired()
      return 'expired'
    }
    return 'unconfirmed'
  }

  const body = (await response.json().catch(() => null)) as {
    error?: { type?: string }
  } | null
  switch (body?.error?.type) {
    case 'incorrect_current_key':
      return 'incorrectCurrentKey'
    case 'invalid_new_admin_key':
      return 'invalidNewKey'
    case 'unchanged_admin_key':
      return 'unchangedKey'
    case 'admin_key_matches_client_key':
      return 'matchesClientKey'
    default:
      return 'failed'
  }
}

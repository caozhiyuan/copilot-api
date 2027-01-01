import type { SubscriptionProvider } from './types/ipc'

export function subscriptionUsagePath(
  provider: SubscriptionProvider,
  accountId?: string,
) {
  const path = `/usage/${provider}`
  if (accountId === undefined) return path
  return `${path}/account?accountId=${encodeURIComponent(accountId)}`
}

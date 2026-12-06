import {
  clearSelectedGitHubToken,
  readSelectedGitHubToken,
  saveCopilotAccount,
} from '@copilot-api/runtime/auth/copilot-accounts'
import {
  getCopilotAccountType as fetchCopilotAccountType,
  type CopilotAccountType,
} from '@copilot-api/runtime/auth/github/get-copilot-usage'
import {
  getDeviceCode,
  type DeviceCodeResponse,
} from '@copilot-api/runtime/auth/github/get-device-code'
import { getGitHubUser as fetchGitHubUser } from '@copilot-api/runtime/auth/github/get-user'
import { pollAccessToken } from '@copilot-api/runtime/auth/github/poll-access-token'

export { getDeviceCode, pollAccessToken }
export type { DeviceCodeResponse }

export async function getGitHubUser(token: string): Promise<string> {
  const user = await fetchGitHubUser(token)
  return user.login
}

export async function saveToken(token: string): Promise<void> {
  await saveCopilotAccount(token)
}

export async function readToken(): Promise<string | null> {
  try {
    return await readSelectedGitHubToken()
  } catch {
    return null
  }
}

export async function clearToken(): Promise<void> {
  await clearSelectedGitHubToken()
}

export async function getCopilotAccountType(
  token: string,
): Promise<CopilotAccountType> {
  try {
    return await fetchCopilotAccountType(token)
  } catch {
    return 'individual'
  }
}

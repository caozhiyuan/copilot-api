import { isGitHubCopilotEnabled } from '@copilot-api/runtime/providers/github-copilot-provider'
import { listEnabledProviders } from '@copilot-api/runtime/config'
import { withConfigMutation } from '@copilot-api/runtime/config/config-mutation'
import {
  configureProviderAuth,
  type ProviderAuthDependencies,
} from '@copilot-api/runtime/config/provider-auth'
import { loginCodex } from '@copilot-api/runtime/auth/oauth/codex'
import { loginXai, type XaiAuthInfo } from '@copilot-api/runtime/auth/oauth/xai'
import { readProviderOAuthRevision } from '@copilot-api/runtime/auth/provider-oauth-revision'
import { persistXaiCredentials } from '@copilot-api/runtime/auth/xai-token'
import {
  getCodexAccounts,
  persistCodexCredentials,
  removeCodexAccount,
  selectCodexAccount,
} from '@copilot-api/runtime/auth/token'
import type {
  AuthResult,
  AuthStatus,
  CodexAccountSummary,
  DesktopAuthMode,
  ProviderAuthInput,
} from '../shared/types/ipc'
import { getGitHubUser, readToken } from './auth'

interface AuthStatusDependencies {
  listEnabledProviders?: () => string[]
  isGitHubCopilotEnabled?: () => boolean
  readToken?: () => Promise<string | null>
  verifyGitHubToken?: (token: string) => Promise<void>
}

type ProviderConfigDependencies = ProviderAuthDependencies

export interface CodexDesktopLoginOptions {
  alias?: string
  callbackUrlOrCode?: string
  onAuthUrl?: (url: string) => void
  onSaving?: () => void
  signal?: AbortSignal
}

interface CodexDesktopLoginDependencies {
  getEnabledProviders?: () => string[]
  loginCodex?: typeof loginCodex
  persistCodexCredentials?: typeof persistCodexCredentials
}

interface CodexDesktopAccountDependencies {
  getCodexAccounts?: typeof getCodexAccounts
  getEnabledProviders?: () => string[]
  removeCodexAccount?: typeof removeCodexAccount
  selectCodexAccount?: typeof selectCodexAccount
}

function getStatusForEnabledProviders(providers: string[]): AuthStatus {
  if (providers.length > 0) {
    return {
      success: true,
      mode: 'provider',
      providers,
    }
  }

  return {
    success: false,
    mode: 'none',
    providers: [],
  }
}

export function getEnabledDesktopProviders(): string[] {
  return listEnabledProviders()
}

export async function getDesktopAuthStatus(
  dependencies: AuthStatusDependencies = {},
): Promise<AuthStatus> {
  const readSavedToken = dependencies.readToken ?? readToken
  const verifyGitHubToken =
    dependencies.verifyGitHubToken
    ?? (async (token: string) => {
      await getGitHubUser(token)
    })
  const getEnabledProviders =
    dependencies.listEnabledProviders ?? getEnabledDesktopProviders

  const token = await readSavedToken()
  if (
    token
    && (dependencies.isGitHubCopilotEnabled ?? isGitHubCopilotEnabled)()
  ) {
    try {
      await verifyGitHubToken(token)
      return {
        success: true,
        mode: 'copilot',
      }
    } catch {
      // Fall through to provider-only status when a saved GitHub token is stale.
    }
  }

  return getStatusForEnabledProviders(getEnabledProviders())
}

export function configureDesktopProvider(
  input: ProviderAuthInput,
  dependencies: ProviderConfigDependencies = {},
): AuthResult {
  return configureProviderAuth(input, {
    ...dependencies,
    getEnabledProviders:
      dependencies.getEnabledProviders ?? getEnabledDesktopProviders,
  })
}

export interface ConfigureProviderStatusDependencies
  extends ProviderConfigDependencies, AuthStatusDependencies {}

export async function configureProviderWithAuthStatus(
  input: ProviderAuthInput,
  dependencies: ConfigureProviderStatusDependencies = {},
): Promise<AuthStatus> {
  await withConfigMutation(() => configureDesktopProvider(input, dependencies))
  return getDesktopAuthStatus(dependencies)
}

export async function loginCodexForDesktop(
  options: CodexDesktopLoginOptions,
  dependencies: CodexDesktopLoginDependencies = {},
): Promise<AuthResult> {
  options.signal?.throwIfAborted()
  const login = dependencies.loginCodex ?? loginCodex
  const persistCredentials =
    dependencies.persistCodexCredentials ?? persistCodexCredentials
  const getEnabledProviders =
    dependencies.getEnabledProviders ?? getEnabledDesktopProviders

  const providerRevision = await withConfigMutation(() =>
    readProviderOAuthRevision('codex'),
  )
  const credentials = await login({
    signal: options.signal,
    onAuth(info) {
      options.onAuthUrl?.(info.url)
    },
    onPrompt() {
      return Promise.resolve(options.callbackUrlOrCode?.trim() ?? '')
    },
  })

  options.signal?.throwIfAborted()
  options.onSaving?.()
  await persistCredentials(credentials, {
    activateAccount: true,
    alias: options.alias?.trim() || undefined,
    enableProvider: true,
    providerRevision,
  })

  return {
    success: true,
    mode: 'provider',
    providers: getEnabledProviders(),
  }
}

export async function getDesktopCodexAccounts(
  dependencies: Pick<CodexDesktopAccountDependencies, 'getCodexAccounts'> = {},
): Promise<Array<CodexAccountSummary>> {
  const listAccounts = dependencies.getCodexAccounts ?? getCodexAccounts
  return await listAccounts()
}

export interface XaiDesktopLoginOptions {
  alias?: string
  onAuth?: (info: XaiAuthInfo) => void
  onSaving?: () => void
  signal?: AbortSignal
}

export async function loginXaiForDesktop(
  options: XaiDesktopLoginOptions,
  dependencies: {
    loginXai?: typeof loginXai
    persistXaiCredentials?: typeof persistXaiCredentials
    getEnabledProviders?: () => string[]
  } = {},
): Promise<AuthResult> {
  options.signal?.throwIfAborted()
  const providerRevision = await withConfigMutation(() =>
    readProviderOAuthRevision('xai'),
  )
  const credentials = await (dependencies.loginXai ?? loginXai)({
    onAuth: (info) => options.onAuth?.(info),
    signal: options.signal,
  })
  options.signal?.throwIfAborted()
  options.onSaving?.()
  await (dependencies.persistXaiCredentials ?? persistXaiCredentials)(
    credentials,
    { alias: options.alias?.trim() || undefined, providerRevision },
  )
  return {
    success: true,
    mode: 'provider',
    providers: (
      dependencies.getEnabledProviders ?? getEnabledDesktopProviders
    )(),
  }
}

export async function selectCodexAccountForDesktop(
  accountId: string,
  dependencies: CodexDesktopAccountDependencies = {},
): Promise<AuthResult> {
  const selectAccount = dependencies.selectCodexAccount ?? selectCodexAccount
  const getEnabledProviders =
    dependencies.getEnabledProviders ?? getEnabledDesktopProviders

  return await updateDesktopAccount(
    () => selectAccount(accountId),
    getEnabledProviders,
  )
}

export async function removeCodexAccountForDesktop(
  accountId: string,
  dependencies: CodexDesktopAccountDependencies = {},
): Promise<AuthResult> {
  const removeAccount = dependencies.removeCodexAccount ?? removeCodexAccount
  const getEnabledProviders =
    dependencies.getEnabledProviders ?? getEnabledDesktopProviders

  return await updateDesktopAccount(
    () => removeAccount(accountId),
    getEnabledProviders,
  )
}

export async function updateDesktopAccount(
  operation: () => Promise<CodexAccountSummary>,
  getEnabledProviders = getEnabledDesktopProviders,
): Promise<AuthResult> {
  await operation()
  return {
    success: true,
    mode: 'provider',
    providers: getEnabledProviders(),
  }
}

export function shouldStartInProviderMode(
  mode: DesktopAuthMode | undefined,
): boolean {
  return mode === 'provider'
}

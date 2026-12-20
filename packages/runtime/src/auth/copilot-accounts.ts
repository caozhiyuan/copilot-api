import consola from "consola"
import { getRawProviderConfig } from "../config/provider-config"
import { sharedOAuth, usesSharedOAuth } from "./shared-oauth"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"

import { HTTPError } from "../http/http-error"
import { assertProviderOAuthRevision } from "./provider-oauth-revision"
import {
  getEnterpriseDomain,
  isOpencodeOauthApp,
} from "../providers/api-config"
import { writeFileAtomically } from "../storage/atomic-file"
import { PATHS } from "../storage/paths"
import type { OAuthAccountSummary } from "@copilot-api/core/types/oauth"
import { getGitHubUser } from "./github/get-user"
import { getCopilotToken } from "./github/get-copilot-token"
import {
  getCopilotUsage,
  parseCopilotAccountType,
  type CopilotAccountType,
} from "./github/get-copilot-usage"

import {
  readGitHubToken,
  withCredentialFileLock,
  writeGitHubToken,
} from "./credential-store"

const MAX_COPILOT_ACCOUNTS = 3
const accountSchema = z.object({
  accountId: z.string().regex(/^\d+$/u),
  login: z.string().trim().min(1),
  token: z.string().trim().min(1),
  alias: z.string().trim().min(1).optional(),
})
const storeSchema = z.object({
  version: z.literal(1),
  activeAccountId: z.string().nullable(),
  accounts: z.array(accountSchema).max(MAX_COPILOT_ACCOUNTS),
})

type CopilotAccount = z.infer<typeof accountSchema>
type CopilotAccountStore = z.infer<typeof storeSchema>

function verificationSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(15_000)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function credentialPath(): string {
  const domain = getEnterpriseDomain()?.toLowerCase()
  const scope =
    domain ? `.${createHash("sha256").update(domain).digest("hex")}` : ""
  return `${PATHS.GITHUB_TOKEN_PATH}${scope}.accounts.json`
}

function assertCredentialScope(filePath: string): void {
  if (filePath !== credentialPath())
    throw new Error("GitHub Copilot login settings changed. Try again.")
}

async function readStore(
  filePath: string,
): Promise<CopilotAccountStore | null> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null
    throw error
  }
  try {
    const store = storeSchema.parse(JSON.parse(raw) as unknown)
    const ids = new Set(store.accounts.map((account) => account.accountId))
    if (
      ids.size === store.accounts.length
      && (store.activeAccountId === null || ids.has(store.activeAccountId))
    )
      return store
  } catch {
    // Report the path without exposing the contents of a credential file.
  }
  throw new Error(`Invalid GitHub Copilot credentials file: ${filePath}`)
}

function writeStore(filePath: string, store: CopilotAccountStore): void {
  writeFileAtomically(filePath, `${JSON.stringify(store, null, 2)}\n`)
}

async function identifyAccount(
  token: string,
  signal?: AbortSignal,
): Promise<CopilotAccount> {
  const user = await getGitHubUser(token, verificationSignal(signal))
  if (!Number.isSafeInteger(user.id) || user.id <= 0 || !user.login?.trim()) {
    throw new Error("GitHub did not return a valid account ID and login")
  }
  return { accountId: String(user.id), login: user.login.trim(), token }
}

async function verifyCopilotAccess(
  githubToken: string,
  signal?: AbortSignal,
): Promise<CopilotAccountType> {
  const verification = verificationSignal(signal)
  const exchange = !isOpencodeOauthApp()
  const [usage, copilot] = await Promise.all([
    getCopilotUsage(githubToken, verification),
    exchange ?
      getCopilotToken({ githubToken, signal: verification })
    : undefined,
  ])
  if (!usage || (exchange && !copilot?.token))
    throw new Error("GitHub Copilot did not return usable credentials")
  return parseCopilotAccountType(usage.copilot_plan)
}

// Called under the credential lock. Preserve the old token until migration succeeds.
async function loadAccounts(
  filePath: string,
  signedInAccount?: CopilotAccount,
  signal?: AbortSignal,
): Promise<CopilotAccountStore> {
  const saved = await readStore(filePath)
  if (saved) return saved

  const empty: CopilotAccountStore = {
    version: 1,
    activeAccountId: null,
    accounts: [],
  }
  // The old enterprise file is shared by all enterprise domains and does not
  // identify its origin. Reauthorize on the current domain to populate its store.
  if (
    path.basename(PATHS.GITHUB_TOKEN_PATH) === "ent_github_token"
    || filePath !== `${PATHS.GITHUB_TOKEN_PATH}.accounts.json`
  )
    return empty
  const token = await readGitHubToken()
  if (!token || filePath !== credentialPath()) return empty

  let legacy: CopilotAccount
  try {
    legacy =
      signedInAccount?.token === token ?
        signedInAccount
      : await identifyAccount(token, signal)
  } catch (error) {
    // An expired legacy token can be replaced by a successful new sign-in.
    if (error instanceof HTTPError && error.response.status === 401)
      return empty
    throw error
  }
  const store = {
    ...empty,
    activeAccountId: legacy.accountId,
    accounts: [legacy],
  }
  signal?.throwIfAborted()
  assertCredentialScope(filePath)
  writeStore(filePath, store)
  try {
    await writeGitHubToken("")
  } catch (error) {
    consola.warn(
      "GitHub Copilot account imported, but the legacy token file could not be cleared",
      error,
    )
  }
  return store
}

function summarize(
  account: CopilotAccount,
  active: boolean,
): OAuthAccountSummary {
  return {
    accountId: account.accountId,
    login: account.login,
    alias: account.alias,
    active,
  }
}

function findAccount(
  store: CopilotAccountStore,
  selector: string,
): CopilotAccount {
  const key = selector.trim().toLowerCase()
  const [account, duplicate] = store.accounts.filter(
    (candidate) =>
      candidate.accountId === key
      || `@${candidate.login.toLowerCase()}` === key
      || candidate.alias?.toLowerCase() === key,
  )
  if (duplicate)
    throw new Error(
      `GitHub Copilot account '${selector}' matches multiple saved accounts. Use an alias or GitHub user ID.`,
    )
  if (!account)
    throw new Error(`GitHub Copilot account '${selector}' was not found`)
  return account
}

/** Match the explicit scope selected by the offline import command. */
export function copilotSharedScope(): string {
  return `${(getEnterpriseDomain() ?? "github.com").toLowerCase()}/${isOpencodeOauthApp() ? "opencode" : "copilot"}`
}

export async function getSelectedSharedCopilotAccountId() {
  const configured = getRawProviderConfig("github-copilot")?.accountId?.trim()
  if (configured) return configured
  const ids = await sharedOAuth().list("github-copilot", copilotSharedScope())
  if (ids.length > 1) {
    throw new Error(
      "Set providers.github-copilot.accountId when multiple shared GitHub Copilot accounts are provisioned.",
    )
  }
  return ids[0]
}

function assertLocalCopilotManagement(): void {
  if (usesSharedOAuth()) {
    throw new Error(
      "Manage shared GitHub Copilot credentials with the offline shared OAuth tool.",
    )
  }
}

export async function readSelectedGitHubToken(): Promise<string | null> {
  if (usesSharedOAuth()) {
    const id = await getSelectedSharedCopilotAccountId()
    return id ? ((await readCopilotAccountById(id))?.token ?? null) : null
  }
  const filePath = credentialPath()
  let store = await readStore(filePath)
  if (!store) {
    const legacy = await readGitHubToken()
    if (legacy) return legacy
    // Migration publishes the account store before clearing the legacy file.
    store = await readStore(filePath)
  }
  const activeAccountId = store?.activeAccountId
  return (
    store?.accounts.find((account) => account.accountId === activeAccountId)
      ?.token ?? null
  )
}

async function readAccounts(): Promise<CopilotAccountStore> {
  if (usesSharedOAuth()) {
    const scope = copilotSharedScope()
    const ids = await sharedOAuth().list("github-copilot", scope)
    const accounts = await Promise.all(
      ids.map((id) => sharedOAuth().read("github-copilot", id, scope)),
    )
    return {
      version: 1,
      activeAccountId:
        getRawProviderConfig("github-copilot")?.accountId?.trim()
        || (ids.length === 1 ? ids[0] : null),
      accounts: accounts.flatMap((account) => (account ? [account] : [])),
    }
  }
  const filePath = credentialPath()
  return (
    (await readStore(filePath))
    ?? withCredentialFileLock(filePath, () => loadAccounts(filePath))
  )
}

export async function getCopilotAccounts(): Promise<
  Array<OAuthAccountSummary>
> {
  const store = await readAccounts()
  return store.accounts.map((account) =>
    summarize(account, account.accountId === store.activeAccountId),
  )
}

export async function saveCopilotAccount(
  token: string,
  {
    alias,
    signal,
    providerRevision,
  }: {
    alias?: string
    signal?: AbortSignal
    providerRevision?: string | null
  } = {},
): Promise<OAuthAccountSummary & { accountType: CopilotAccountType }> {
  assertLocalCopilotManagement()
  const normalizedToken = token.trim()
  if (!normalizedToken)
    throw new Error("GitHub token must be a non-empty string")
  const filePath = credentialPath()
  const account = await identifyAccount(normalizedToken, signal)
  assertCredentialScope(filePath)
  const accountType = await verifyCopilotAccess(account.token, signal)
  return withCredentialFileLock(filePath, async () => {
    signal?.throwIfAborted()
    assertCredentialScope(filePath)
    assertProviderOAuthRevision("github-copilot", providerRevision)
    const store = await loadAccounts(filePath, account, signal)
    const index = store.accounts.findIndex(
      (candidate) => candidate.accountId === account.accountId,
    )
    if (index < 0 && store.accounts.length >= MAX_COPILOT_ACCOUNTS) {
      throw new Error(
        `GitHub Copilot supports at most ${MAX_COPILOT_ACCOUNTS} accounts`,
      )
    }
    const nextAlias = alias?.trim() || store.accounts[index]?.alias
    const key = nextAlias?.toLowerCase()
    if (
      key
      && (key.startsWith("@")
        || /^\d+$/u.test(key)
        || store.accounts.some(
          (candidate, position) =>
            position !== index && candidate.alias?.toLowerCase() === key,
        ))
    ) {
      throw new Error(
        `GitHub Copilot account alias '${nextAlias}' is reserved or already in use`,
      )
    }
    account.alias = nextAlias
    store.activeAccountId ??= account.accountId
    if (index < 0) store.accounts.push(account)
    else store.accounts[index] = account
    signal?.throwIfAborted()
    writeStore(filePath, store)
    return {
      ...summarize(account, account.accountId === store.activeAccountId),
      accountType,
    }
  })
}

export async function readCopilotAccount(
  selector: string,
): Promise<CopilotAccount> {
  return findAccount(await readAccounts(), selector)
}

export async function readCopilotAccountById(accountId: string) {
  if (usesSharedOAuth()) {
    return (
      (await sharedOAuth().read(
        "github-copilot",
        accountId,
        copilotSharedScope(),
      )) ?? undefined
    )
  }
  return (await readAccounts()).accounts.find(
    (account) => account.accountId === accountId,
  )
}

export async function selectCopilotAccount(
  selector: string,
  expectedToken?: string,
): Promise<OAuthAccountSummary> {
  assertLocalCopilotManagement()
  const filePath = credentialPath()
  if (expectedToken === undefined) {
    const account = await readCopilotAccount(selector)
    assertCredentialScope(filePath)
    await verifyCopilotAccess(account.token)
    expectedToken = account.token
    selector = account.accountId
  }
  return withCredentialFileLock(filePath, async () => {
    assertCredentialScope(filePath)
    const store = await loadAccounts(filePath)
    const account = findAccount(store, selector)
    if (account.token !== expectedToken) {
      throw new Error(
        "GitHub Copilot credentials changed during the switch. Try again.",
      )
    }
    store.activeAccountId = account.accountId
    writeStore(filePath, store)
    return summarize(account, true)
  })
}

export async function removeCopilotAccount(
  selector: string,
): Promise<OAuthAccountSummary> {
  assertLocalCopilotManagement()
  const filePath = credentialPath()
  return withCredentialFileLock(filePath, async () => {
    const store = await loadAccounts(filePath)
    const account = findAccount(store, selector)
    if (account.accountId === store.activeAccountId) {
      throw new Error(
        "Switch to another GitHub Copilot account before removing the active account",
      )
    }
    store.accounts = store.accounts.filter(
      (candidate) => candidate.accountId !== account.accountId,
    )
    writeStore(filePath, store)
    return summarize(account, false)
  })
}

export async function clearSelectedGitHubToken(): Promise<void> {
  assertLocalCopilotManagement()
  const filePath = credentialPath()
  await withCredentialFileLock(filePath, async () => {
    const store = await readStore(filePath)
    if (!store) {
      await writeGitHubToken("")
      return
    }
    store.accounts = store.accounts.filter(
      (account) => account.accountId !== store.activeAccountId,
    )
    store.activeAccountId = null
    writeStore(filePath, store)
  })
}

export async function clearAllCopilotAccounts(): Promise<void> {
  assertLocalCopilotManagement()
  const filePath = credentialPath()
  await withCredentialFileLock(filePath, async () => {
    const store = await readStore(filePath)
    if (store) {
      writeStore(filePath, {
        version: 1,
        activeAccountId: null,
        accounts: [],
      })
    }
    await writeGitHubToken("")
  })
}

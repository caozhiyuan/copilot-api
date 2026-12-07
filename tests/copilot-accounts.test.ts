import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import consola from "consola"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { runAuthAccounts } from "~/auth"
import {
  clearSelectedGitHubToken,
  getCopilotAccounts,
  readCopilotAccount,
  readSelectedGitHubToken,
  removeCopilotAccount,
  saveCopilotAccount,
  selectCopilotAccount,
} from "@copilot-api/runtime/auth/copilot-accounts"
import { writeGitHubToken } from "@copilot-api/runtime/auth/credential-store"
import { readProviderOAuthRevision } from "@copilot-api/runtime/auth/provider-oauth-revision"
import { deleteProviderManagementConfig } from "@copilot-api/runtime/config/provider-management"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import * as github from "@copilot-api/runtime/auth/github/get-user"
import * as copilotToken from "@copilot-api/runtime/auth/github/get-copilot-token"
import * as copilotUsage from "@copilot-api/runtime/auth/github/get-copilot-usage"

const originalPaths = { ...PATHS }
const originalEnterpriseUrl = process.env.COPILOT_API_ENTERPRISE_URL
const originalOAuthApp = process.env.COPILOT_API_OAUTH_APP
let directory: string

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-accounts-"))
  PATHS.APP_DIR = directory
  PATHS.GITHUB_TOKEN_PATH = path.join(directory, "github_token")
  PATHS.CONFIG_PATH = path.join(directory, "config.json")
  delete process.env.COPILOT_API_ENTERPRISE_URL
  delete process.env.COPILOT_API_OAUTH_APP
  spyOn(github, "getGitHubUser").mockImplementation((token) => {
    const id = Number(token?.split("-")[1])
    return Promise.resolve({ id, login: `user-${id}` })
  })
  spyOn(copilotUsage, "getCopilotUsage").mockResolvedValue({
    copilot_plan: "individual",
  } as Awaited<ReturnType<typeof copilotUsage.getCopilotUsage>>)
  spyOn(copilotToken, "getCopilotToken").mockResolvedValue({
    token: "copilot-token",
    expires_at: 0,
    refresh_in: 1800,
  })
})

afterEach(async () => {
  mock.restore()
  Object.assign(PATHS, originalPaths)
  if (originalEnterpriseUrl === undefined)
    delete process.env.COPILOT_API_ENTERPRISE_URL
  else process.env.COPILOT_API_ENTERPRISE_URL = originalEnterpriseUrl
  if (originalOAuthApp === undefined) delete process.env.COPILOT_API_OAUTH_APP
  else process.env.COPILOT_API_OAUTH_APP = originalOAuthApp
  await fs.rm(directory, { recursive: true, force: true })
})

test("imports the legacy credential as the selected account", async () => {
  await writeGitHubToken("token-1")
  expect(await readSelectedGitHubToken()).toBe("token-1")
  expect(github.getGitHubUser).not.toHaveBeenCalled()

  await saveCopilotAccount("token-2", { alias: "Work" })
  expect(await fs.readFile(PATHS.GITHUB_TOKEN_PATH, "utf8")).toBe("")
  expect(await getCopilotAccounts()).toEqual([
    { accountId: "1", login: "user-1", active: true },
    { accountId: "2", login: "user-2", alias: "Work", active: false },
  ])
  expect(await readSelectedGitHubToken()).toBe("token-1")
  expect(await readCopilotAccount("@user-2")).toHaveProperty("accountId", "2")

  await selectCopilotAccount("work")
  expect(await readSelectedGitHubToken()).toBe("token-2")
  const activeRemoval = await removeCopilotAccount("2").catch(
    (error: unknown) => error,
  )
  expect(activeRemoval).toHaveProperty(
    "message",
    "Switch to another GitHub Copilot account before removing the active account",
  )
  await removeCopilotAccount("1")
  await clearSelectedGitHubToken()
  expect(await readSelectedGitHubToken()).toBeNull()
  expect(await getCopilotAccounts()).toEqual([])
  if (process.platform !== "win32") {
    const entry = await fs.stat(`${PATHS.GITHUB_TOKEN_PATH}.accounts.json`)
    expect(entry.mode & 0o777).toBe(0o600)
  }
})

test("allows updating any of three accounts and rejects concurrent additions beyond the limit", async () => {
  await saveCopilotAccount("token-1")
  const added = await Promise.allSettled([
    saveCopilotAccount("token-2", { alias: "Work" }),
    saveCopilotAccount("token-3"),
    saveCopilotAccount("token-4"),
  ])
  expect(added.filter((result) => result.status === "fulfilled")).toHaveLength(
    2,
  )
  const reason: unknown = added.find(
    (result) => result.status === "rejected",
  )?.reason
  expect(reason).toHaveProperty(
    "message",
    "GitHub Copilot supports at most 3 accounts",
  )
  expect(await getCopilotAccounts()).toHaveLength(3)

  const rotated = await saveCopilotAccount("token-1-new")
  expect(rotated).toMatchObject({ accountId: "1", active: true })
  expect(await readSelectedGitHubToken()).toBe("token-1-new")
  const staleSelection = await selectCopilotAccount("1", "token-1").catch(
    (error: unknown) => error,
  )
  expect(staleSelection).toHaveProperty(
    "message",
    "GitHub Copilot credentials changed during the switch. Try again.",
  )
})

test("keeps other saved accounts after sign-out and requires manual selection", async () => {
  await saveCopilotAccount("token-1")
  await saveCopilotAccount("token-2")
  await clearSelectedGitHubToken()
  expect(await readSelectedGitHubToken()).toBeNull()
  expect(await getCopilotAccounts()).toMatchObject([
    { accountId: "2", active: false },
  ])
  await selectCopilotAccount("2")
  expect(await readSelectedGitHubToken()).toBe("token-2")
})

test("activates a signed-in account when no account is selected after sign-out", async () => {
  await saveCopilotAccount("token-1")
  await saveCopilotAccount("token-2")
  await clearSelectedGitHubToken()
  expect(await readSelectedGitHubToken()).toBeNull()

  const signedIn = await saveCopilotAccount("token-2-new")
  expect(signedIn).toMatchObject({ accountId: "2", active: true })
  expect(await readSelectedGitHubToken()).toBe("token-2-new")
})

test("rejects a Copilot credential from before provider deletion", async () => {
  await fs.writeFile(
    PATHS.CONFIG_PATH,
    JSON.stringify({
      providers: {
        "github-copilot": { enabled: false },
        deepseek: {
          type: "anthropic",
          baseUrl: "https://api.deepseek.com/anthropic",
          apiKey: "sk-ds",
        },
      },
    }),
  )
  await saveCopilotAccount("token-1")
  const providerRevision = readProviderOAuthRevision("github-copilot")
  await deleteProviderManagementConfig("github-copilot", {
    hasGitHubCopilot: true,
  })
  const failure: unknown = await saveCopilotAccount("token-2", {
    providerRevision,
  }).catch((error: unknown) => error)
  expect(failure).toHaveProperty(
    "message",
    "The provider was deleted during authorization. Start a new sign-in.",
  )
  expect(await getCopilotAccounts()).toEqual([])

  const nextRevision = readProviderOAuthRevision("github-copilot")
  expect(nextRevision).not.toBe(providerRevision)
  expect(
    await saveCopilotAccount("token-2", { providerRevision: nextRevision }),
  ).toMatchObject({
    accountId: "2",
    active: true,
  })
})

test("handles an expired legacy credential and enforces unique aliases", async () => {
  await writeGitHubToken("expired")
  spyOn(github, "getGitHubUser").mockRejectedValueOnce(
    new HTTPError("expired", new Response(null, { status: 401 })),
  )
  expect(await getCopilotAccounts()).toEqual([])
  spyOn(github, "getGitHubUser")
    .mockResolvedValueOnce({ id: 1, login: "one" })
    .mockRejectedValueOnce(
      new HTTPError("expired", new Response(null, { status: 401 })),
    )
  expect(await saveCopilotAccount("token-1", { alias: "Work" })).toHaveProperty(
    "active",
    true,
  )
  const duplicate = await saveCopilotAccount("token-2", {
    alias: "work",
  }).catch((error: unknown) => error)
  expect(duplicate).toHaveProperty(
    "message",
    "GitHub Copilot account alias 'work' is reserved or already in use",
  )
  const reserved = await saveCopilotAccount("token-2", {
    alias: "@other",
  }).catch((error: unknown) => error)
  expect(reserved).toHaveProperty(
    "message",
    "GitHub Copilot account alias '@other' is reserved or already in use",
  )
  const missing = await selectCopilotAccount("missing").catch(
    (error: unknown) => error,
  )
  expect(missing).toHaveProperty(
    "message",
    "GitHub Copilot account 'missing' was not found",
  )
})

test("CLI commands select by alias and list account names without credentials", async () => {
  await saveCopilotAccount("token-1")
  await saveCopilotAccount("token-2", { alias: "Work" })
  const info = spyOn(consola, "info")
  await runAuthAccounts("copilot", { list: true })
  expect(info).toHaveBeenCalledWith("* @user-1 [1]")
  expect(info).toHaveBeenCalledWith("- Work (@user-2 [2])")
  expect(JSON.stringify(info.mock.calls)).not.toContain("token-")
  await runAuthAccounts("copilot", { use: "work" })
  expect(await readSelectedGitHubToken()).toBe("token-2")
})

test("keeps the saved account selected when CLI --use targets a revoked account", async () => {
  await saveCopilotAccount("token-1")
  await saveCopilotAccount("token-2", { alias: "Work" })
  spyOn(copilotToken, "getCopilotToken").mockRejectedValueOnce(
    new HTTPError(
      "Copilot access expired",
      new Response(null, { status: 401 }),
    ),
  )

  const failure = await runAuthAccounts("copilot", { use: "work" }).catch(
    (error: unknown) => error,
  )
  expect(failure).toHaveProperty("message", "Copilot access expired")
  expect(await readSelectedGitHubToken()).toBe("token-1")
})

test("preserves credentials when signing in without Copilot access", async () => {
  const tokenExchange = spyOn(copilotToken, "getCopilotToken")
  const denied = new HTTPError(
    "Copilot access denied",
    new Response(null, { status: 403 }),
  )
  tokenExchange.mockRejectedValueOnce(denied)
  expect(
    await saveCopilotAccount("token-1").catch((error: unknown) => error),
  ).toBe(denied)
  expect(await readSelectedGitHubToken()).toBeNull()

  await saveCopilotAccount("token-1")
  tokenExchange.mockRejectedValueOnce(denied)
  expect(
    await saveCopilotAccount("token-1-new").catch((error: unknown) => error),
  ).toBe(denied)
  expect(await readSelectedGitHubToken()).toBe("token-1")
})

test("validates OpenCode OAuth access without exchanging the GitHub token", async () => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"
  await saveCopilotAccount("token-1")
  await selectCopilotAccount("1")
  expect(copilotUsage.getCopilotUsage).toHaveBeenCalledTimes(2)
  expect(copilotToken.getCopilotToken).not.toHaveBeenCalled()
})

test("requires an unambiguous selector when a saved GitHub username has been reassigned", async () => {
  spyOn(github, "getGitHubUser")
    .mockResolvedValueOnce({ id: 1, login: "reused" })
    .mockResolvedValueOnce({ id: 2, login: "reused" })
  await saveCopilotAccount("token-1")
  await saveCopilotAccount("token-2", { alias: "Work" })
  const failure = await selectCopilotAccount("@reused").catch(
    (error: unknown) => error,
  )
  expect(failure).toHaveProperty(
    "message",
    "GitHub Copilot account '@reused' matches multiple saved accounts. Use an alias or GitHub user ID.",
  )
  expect(await readSelectedGitHubToken()).toBe("token-1")
  await selectCopilotAccount("work")
  expect(await readSelectedGitHubToken()).toBe("token-2")
})

test("keeps credential data for separate enterprise domains apart", async () => {
  process.env.COPILOT_API_ENTERPRISE_URL = "https://first.ghe.example"
  await saveCopilotAccount("token-1")
  process.env.COPILOT_API_ENTERPRISE_URL = "https://second.ghe.example"
  expect(await readSelectedGitHubToken()).toBeNull()
  await saveCopilotAccount("token-2")
  process.env.COPILOT_API_ENTERPRISE_URL = "first.ghe.example"
  expect(await readSelectedGitHubToken()).toBe("token-1")
})

test("requires a sign-in to populate enterprise accounts without probing an unscoped legacy token", async () => {
  PATHS.GITHUB_TOKEN_PATH = path.join(directory, "ent_github_token")
  process.env.COPILOT_API_ENTERPRISE_URL = "https://first.ghe.example"
  await writeGitHubToken("token-1")

  process.env.COPILOT_API_ENTERPRISE_URL = "https://second.ghe.example"
  expect(await getCopilotAccounts()).toEqual([])
  expect(github.getGitHubUser).not.toHaveBeenCalled()
  expect(copilotUsage.getCopilotUsage).not.toHaveBeenCalled()
  expect(await saveCopilotAccount("token-2")).toMatchObject({
    accountId: "2",
    active: true,
  })
  expect(github.getGitHubUser).toHaveBeenCalledTimes(1)
  expect(await readSelectedGitHubToken()).toBe("token-2")

  process.env.COPILOT_API_ENTERPRISE_URL = "https://first.ghe.example"
  expect(await readSelectedGitHubToken()).toBe("token-1")
})

test("keeps a legacy enterprise token out of account lookup when the domain is incomplete", async () => {
  process.env.COPILOT_API_ENTERPRISE_URL = "https://"
  PATHS.GITHUB_TOKEN_PATH = path.join(directory, "ent_github_token")
  await writeGitHubToken("token-1")
  expect(await getCopilotAccounts()).toEqual([])
  expect(github.getGitHubUser).not.toHaveBeenCalled()
  expect(await fs.readFile(PATHS.GITHUB_TOKEN_PATH, "utf8")).toBe("token-1")
})

test("reports a corrupt account store without falling back to the legacy token", async () => {
  await writeGitHubToken("token-1")
  await fs.writeFile(`${PATHS.GITHUB_TOKEN_PATH}.accounts.json`, "{corrupt")
  const invalid = await readSelectedGitHubToken().catch(
    (error: unknown) => error,
  )
  expect(invalid).toHaveProperty(
    "message",
    `Invalid GitHub Copilot credentials file: ${PATHS.GITHUB_TOKEN_PATH}.accounts.json`,
  )
})

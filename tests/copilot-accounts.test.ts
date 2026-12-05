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
} from "~/lib/auth/copilot-accounts"
import { writeGitHubToken } from "~/lib/auth/credential-store"
import { HTTPError } from "~/lib/http/http-error"
import { PATHS } from "~/lib/storage/paths"
import * as github from "~/services/github/get-user"

const originalPaths = { ...PATHS }
const originalEnterpriseUrl = process.env.COPILOT_API_ENTERPRISE_URL
let directory: string

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-accounts-"))
  PATHS.APP_DIR = directory
  PATHS.GITHUB_TOKEN_PATH = path.join(directory, "github_token")
  PATHS.CONFIG_PATH = path.join(directory, "config.json")
  delete process.env.COPILOT_API_ENTERPRISE_URL
  spyOn(github, "getGitHubUser").mockImplementation((token) => {
    const id = Number(token?.split("-")[1])
    return Promise.resolve({ id, login: `user-${id}` })
  })
})

afterEach(async () => {
  mock.restore()
  Object.assign(PATHS, originalPaths)
  if (originalEnterpriseUrl === undefined)
    delete process.env.COPILOT_API_ENTERPRISE_URL
  else process.env.COPILOT_API_ENTERPRISE_URL = originalEnterpriseUrl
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

test("keeps credential data for separate enterprise domains apart", async () => {
  process.env.COPILOT_API_ENTERPRISE_URL = "https://first.ghe.example"
  await saveCopilotAccount("token-1")
  process.env.COPILOT_API_ENTERPRISE_URL = "https://second.ghe.example"
  expect(await readSelectedGitHubToken()).toBeNull()
  await saveCopilotAccount("token-2")
  process.env.COPILOT_API_ENTERPRISE_URL = "first.ghe.example"
  expect(await readSelectedGitHubToken()).toBe("token-1")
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

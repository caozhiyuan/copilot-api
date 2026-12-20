import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const DEFAULT_DIR = path.join(os.homedir(), ".local", "share", "copilot-api")

export interface PathsOptions {
  homeDir?: string
  oauthApp?: string
  enterpriseUrl?: string
}

function resolvePaths(options?: PathsOptions) {
  const authApp =
    (options?.oauthApp ?? process.env.COPILOT_API_OAUTH_APP)?.trim() || ""
  const enterpriseUrl =
    options?.enterpriseUrl ?? process.env.COPILOT_API_ENTERPRISE_URL
  const enterprisePrefix = enterpriseUrl ? "ent_" : ""
  const appDir = options?.homeDir || process.env.COPILOT_API_HOME || DEFAULT_DIR

  return {
    APP_DIR: appDir,
    GITHUB_TOKEN_PATH: path.join(
      appDir,
      authApp,
      enterprisePrefix + "github_token",
    ),
    CODEX_CREDENTIAL_PATH: path.join(appDir, "codex_credentials.json"),
    XAI_CREDENTIAL_PATH: path.join(appDir, "xai_credentials.json"),
    CONFIG_PATH: path.join(appDir, "config.json"),
  }
}

export const PATHS = resolvePaths()

export function reconfigurePaths(options?: PathsOptions): void {
  Object.assign(PATHS, resolvePaths(options))
}

export async function ensurePaths(): Promise<void> {
  await fs.mkdir(PATHS.APP_DIR, { recursive: true })
  if (process.env.COPILOT_API_SHARED_OAUTH !== "1") {
    await fs.mkdir(path.dirname(PATHS.GITHUB_TOKEN_PATH), { recursive: true })
    await ensureFile(PATHS.GITHUB_TOKEN_PATH)
  }
  if (process.env.COPILOT_API_CONFIG_POSTGRES_URL === undefined)
    await ensureFile(PATHS.CONFIG_PATH)
}

async function ensureFile(filePath: string): Promise<void> {
  try {
    await fs.access(filePath, fs.constants.W_OK)
  } catch {
    await fs.writeFile(filePath, "")
    await fs.chmod(filePath, 0o600)
  }
}

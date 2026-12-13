import { randomUUID } from "node:crypto"

import {
  copilotBaseUrl,
  getCopilotBaseUrlOverride,
} from "@copilot-api/runtime/providers/api-config"
import { rememberCopilotCredential } from "@copilot-api/runtime/providers/upstream-credential"
import { state, type State } from "@copilot-api/runtime/state"
import { HTTPError } from "~/lib/http/error"
import { getVSCodeVersion } from "~/services/get-vscode-version"

export const COPILOT_HARNESS_VERSION = "1.0.122-unstable.r48192117278.g64d038d"
export const COPILOT_CLIENT_VERSION = `copilot/${COPILOT_HARNESS_VERSION}`

export function resolveCopilotAgentHostUrl(
  upstreamPath: string,
  runtime: State = state,
  search?: string,
): string {
  const normalizedPath =
    upstreamPath.startsWith("/") ? upstreamPath : `/${upstreamPath}`
  const upstreamUrl = new URL(
    `${copilotBaseUrl(runtime).replace(/\/+$/u, "")}${normalizedPath}`,
  )
  if (
    upstreamUrl.hostname === "api.githubcopilot.com"
    && !getCopilotBaseUrlOverride()
  ) {
    upstreamUrl.hostname = `api.${runtime.accountType}.githubcopilot.com`
  }
  if (search) {
    upstreamUrl.search = search
  }
  return upstreamUrl.toString()
}

export async function createCopilotAgentHostHeaders(
  runtime: State,
  options?: { accept?: string; vision?: boolean },
): Promise<Record<string, string>> {
  if (!runtime.githubToken) {
    throw new HTTPError(
      "GitHub token not found",
      Response.json(
        {
          error: {
            message: "GitHub token not found",
            type: "authentication_error",
          },
        },
        { status: 401 },
      ),
      { local: true },
    )
  }

  rememberCopilotCredential(runtime.userName)
  const vsCodeVersion = runtime.vsCodeVersion ?? (await getVSCodeVersion())
  return {
    authorization: `Bearer ${runtime.githubToken}`,
    "content-type": "application/json",
    accept: options?.accept ?? "application/json",
    "copilot-integration-id": "vscode-chat",
    "copilot-harness-id": "copilot-sdk",
    "copilot-harness-version": COPILOT_HARNESS_VERSION,
    "editor-version": `vscode/${vsCodeVersion}`,
    "user-agent": `${COPILOT_CLIENT_VERSION} (${process.platform} unknown) term/unknown client/vscode-agent-host`,
    "openai-intent": "conversation-agent",
    "x-initiator": "agent",
    "x-github-api-version": "2026-08-01",
    "x-client-machine-id": runtime.vsCodeDeviceId,
    "x-interaction-id": randomUUID(),
    ...(options?.vision ? { "copilot-vision-request": "true" } : {}),
  }
}

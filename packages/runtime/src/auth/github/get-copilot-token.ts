import consola from "consola"

import type { GetCopilotTokenResponse } from "@copilot-api/core/types/oauth"

import { getGitHubApiBaseUrl, githubHeaders } from "../../providers/api-config"
import { HTTPError } from "../../http/http-error"
import { state } from "../../state"

export type { GetCopilotTokenResponse } from "@copilot-api/core/types/oauth"

const COPILOT_TOKEN_REQUEST_TIMEOUT_MS = 15_000

export interface GetCopilotTokenOptions {
  githubToken?: string
  signal?: AbortSignal
  timeoutMs?: number
  omitErrorBodyLog?: boolean
}

export const getCopilotToken = async (options: GetCopilotTokenOptions = {}) => {
  const timeoutMs = options.timeoutMs ?? COPILOT_TOKEN_REQUEST_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal =
    options.signal ?
      AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal

  const response = await fetch(
    `${getGitHubApiBaseUrl()}/copilot_internal/v2/token`,
    {
      headers: githubHeaders({
        ...state,
        githubToken: options.githubToken ?? state.githubToken,
      }),
      signal,
    },
  )

  if (!response.ok) {
    if (!options.omitErrorBodyLog) {
      const errorText = await response.clone().text()
      consola.error("Failed to get Copilot token response body", errorText)
    }

    throw new HTTPError("Failed to get Copilot token", response)
  }

  return (await response.json()) as GetCopilotTokenResponse
}

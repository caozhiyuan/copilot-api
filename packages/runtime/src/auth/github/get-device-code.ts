import { getOauthAppConfig, getOauthUrls } from "../../providers/api-config"
import { HTTPError } from "../../http/http-error"

export async function getDeviceCode(
  signal?: AbortSignal,
): Promise<DeviceCodeResponse> {
  const { clientId, headers, scope } = getOauthAppConfig()
  const { deviceCodeUrl } = getOauthUrls()
  const timeout = AbortSignal.timeout(15_000)

  const response = await fetch(deviceCodeUrl, {
    method: "POST",
    headers,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: JSON.stringify({
      client_id: clientId,
      scope,
    }),
  })

  if (!response.ok) throw new HTTPError("Failed to get device code", response)

  return (await response.json()) as DeviceCodeResponse
}

export interface DeviceCodeResponse {
  device_code: string
  user_code: string
  verification_uri: string
  expires_in: number
  interval: number
}

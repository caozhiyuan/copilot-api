export interface OAuthCredentials {
  accessToken: string
  refreshToken: string
  expiresAt: number
  accountId: string
}

export interface OAuthAccountSummary {
  accountId: string
  alias?: string
  login?: string
  active: boolean
}

export interface XaiAuthInfo {
  url: string
  verificationUri: string
  userCode: string
  expiresAt: number
}

// Trimmed for the sake of simplicity
export interface GetCopilotTokenResponse {
  expires_at: number
  refresh_in: number
  token: string
  // Per-SKU isolated endpoints returned by the token exchange. This is the
  // authoritative routing source for the issued token; `/copilot_internal/user`
  // may advertise a different segmented host (e.g. business vs enterprise).
  endpoints?: {
    api?: string
    proxy?: string
    telemetry?: string
  }
}

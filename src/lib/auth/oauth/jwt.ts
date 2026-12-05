export function decodeJwtClaims(
  token: string,
): Record<string, unknown> | undefined {
  const payload = token.split(".")[1]
  if (!payload) return undefined
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    )
    if (claims && typeof claims === "object" && !Array.isArray(claims)) {
      return claims as Record<string, unknown>
    }
  } catch {
    // Some upstream access tokens are opaque or encrypted.
  }
  return undefined
}

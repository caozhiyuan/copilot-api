const backendUrls = [
  "COPILOT_API_POSTGRES_URL",
  "COPILOT_API_REDIS_URL",
] as const

export function assertSingleNodeEnvironment(env: NodeJS.ProcessEnv): void {
  const setting =
    backendUrls.find((name) => env[name] !== undefined)
    ?? (env.COPILOT_API_SHARED_OAUTH === "1" ?
      "COPILOT_API_SHARED_OAUTH"
    : undefined)
  if (setting) {
    throw new Error(
      `${setting} requires the -native-cluster Docker image or a binary built with bun run build:native:cluster. This is a single-node build.`,
    )
  }
}

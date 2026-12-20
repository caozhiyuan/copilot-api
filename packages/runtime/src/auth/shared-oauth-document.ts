import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { z } from "zod"

import type { OAuthCredentials } from "@copilot-api/core/types/oauth"
import type { GetCopilotTokenResponse } from "./github/get-copilot-token"

export type SharedProvider = "codex" | "xai" | "github-copilot"
export interface SharedGitHubCredential {
  accountId: string
  login: string
  token: string
  alias?: string
  exchange?: GetCopilotTokenResponse & { refreshAt: number }
}
export type SharedCredential<P extends SharedProvider> =
  P extends "github-copilot" ? SharedGitHubCredential
  : OAuthCredentials & { alias?: string }

const text = z.string().min(1)
const base = { accountId: text.max(256), alias: z.string().optional() }
const rotating = z.object({
  ...base,
  accessToken: text,
  refreshToken: text,
  expiresAt: z.number().positive(),
})
const github = z.object({
  ...base,
  login: text,
  token: text,
  exchange: z
    .object({
      refreshAt: z.number().positive(),
      token: text,
      expires_at: z.number().positive(),
      refresh_in: z.number().nonnegative(),
      endpoints: z
        .object({
          api: text.optional(),
          proxy: text.optional(),
          telemetry: text.optional(),
        })
        .optional(),
    })
    .optional(),
})

export function parseCredential<P extends SharedProvider>(
  provider: P,
  value: unknown,
): SharedCredential<P> {
  const result = (provider === "github-copilot" ? github : rotating).safeParse(
    value,
  )
  if (!result.success) throw new Error("Invalid OAuth credential document")
  return result.data as SharedCredential<P>
}

export function createCredentialCodec(encodedKey: string) {
  const key = Buffer.from(encodedKey, "base64")
  if (key.length !== 32 || key.toString("base64") !== encodedKey)
    throw new Error("Invalid shared OAuth encryption key")
  return {
    encrypt(data: unknown, binding: string): string {
      const nonce = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key, nonce)
      cipher.setAAD(Buffer.from("copilot-api:oauth:v1:" + binding))
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(data), "utf8"),
        cipher.final(),
      ])
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
        "base64",
      )
    },
    decrypt(data: string, binding: string): unknown {
      try {
        const bytes = Buffer.from(data, "base64")
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          bytes.subarray(0, 12),
        )
        decipher.setAAD(Buffer.from("copilot-api:oauth:v1:" + binding))
        decipher.setAuthTag(bytes.subarray(12, 28))
        return JSON.parse(
          Buffer.concat([
            decipher.update(bytes.subarray(28)),
            decipher.final(),
          ]).toString("utf8"),
        ) as unknown
      } catch {
        throw new Error("Could not read encrypted OAuth credential")
      }
    },
  }
}

import { afterEach, beforeEach, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { X509Certificate } from "node:crypto"
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { createServer, get } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { generateTls, loadTls } from "../src/server/tls"

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "remote-tls-"))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

test("creates a short-lived server leaf signed by a dedicated CA; retains no CA private key", async () => {
  const files = await generateTls(home, "https://127.0.0.1:4151")
  const credentials = await loadTls(files, "https://127.0.0.1:4151")
  const ca = new X509Certificate(await readFile(files.ca))
  const leaf = new X509Certificate(credentials.cert)
  expect(ca.ca).toBe(true)
  expect(leaf.ca).toBe(false)
  expect(leaf.verify(ca.publicKey)).toBe(true)
  expect(leaf.checkIP("127.0.0.1")).toBe("127.0.0.1")
  expect(files.fingerprint).toBe(ca.fingerprint256)
  expect((await readdir(files.directory)).sort()).toEqual([
    "ca.pem",
    "server-key.pem",
    "server.pem",
  ])
  if (process.platform !== "win32") {
    expect((await stat(files.key)).mode & 0o777).toBe(0o600)
    expect((await stat(files.directory)).mode & 0o777).toBe(0o700)
  }
}, 30_000)

test("validates DNS subject alternative name, rejects wrong host, key, and paths", async () => {
  const first = await generateTls(home, "https://remote.example.test")
  const second = await generateTls(home, "https://localhost")
  expect(first.directory).not.toBe(second.directory)
  await expect(
    loadTls(first, "https://remote.example.test:4151"),
  ).resolves.toBeDefined()
  await expect(loadTls(first, "https://example.test")).rejects.toThrow(
    "Subject Alternative Name",
  )
  await expect(
    loadTls(
      { cert: first.cert, key: second.key },
      "https://remote.example.test",
    ),
  ).rejects.toThrow("key matches")
  await expect(
    loadTls({ cert: "relative.pem", key: second.key }, "https://localhost"),
  ).rejects.toThrow("absolute")
  await expect(
    loadTls(
      { cert: join(home, "missing.pem"), key: second.key },
      "https://localhost",
    ),
  ).rejects.toThrow("Cannot read")
  await expect(loadTls(second, "http://localhost")).rejects.toThrow("HTTPS")
}, 30_000)

test("generated CA authenticates a loopback HTTPS server without disabling certificate verification", async () => {
  const files = await generateTls(home, "https://127.0.0.1")
  const credentials = await loadTls(files, "https://127.0.0.1")
  const server = createServer(credentials, (_request, response) =>
    response.end("secure"),
  )
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const ca = await readFile(files.ca)
    const address = server.address()
    if (!address || typeof address === "string")
      throw new Error("No server address")
    const response = await new Promise<string>((resolve, reject) => {
      get(
        {
          hostname: "127.0.0.1",
          port: address.port,
          ca,
          rejectUnauthorized: true,
        },
        (result) => {
          let body = ""
          result.on("data", (chunk) => {
            body += chunk
          })
          result.on("end", () => resolve(body))
        },
      ).on("error", reject)
    })
    expect(response).toBe("secure")
  } finally {
    server.close()
  }
}, 30_000)

test("does not accept a matching common name without a SAN", async () => {
  const cert = join(home, "cn-only.pem")
  const key = join(home, "cn-only.key")
  await promisify(execFile)("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "basicConstraints=critical,CA:FALSE",
    "-keyout",
    key,
    "-out",
    cert,
  ])
  await expect(loadTls({ cert, key }, "https://localhost")).rejects.toThrow(
    "Subject Alternative Name",
  )
}, 30_000)

test("rejects an expired certificate and malformed certificate", async () => {
  const cert = join(home, "expired.pem")
  const key = join(home, "expired.key")
  const csr = join(home, "expired.csr")
  const extensions = join(home, "expired.cnf")
  const openssl = promisify(execFile)
  await openssl("openssl", [
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=localhost",
    "-keyout",
    key,
    "-out",
    csr,
  ])
  await writeFile(
    extensions,
    "basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost\n",
  )
  await openssl("openssl", [
    "x509",
    "-req",
    "-in",
    csr,
    "-signkey",
    key,
    "-days",
    "0",
    "-extfile",
    extensions,
    "-out",
    cert,
  ])
  await expect(loadTls({ cert, key }, "https://localhost")).rejects.toThrow(
    "expired",
  )
  await writeFile(cert, "not a certificate")
  await expect(loadTls({ cert, key }, "https://localhost")).rejects.toThrow(
    "Invalid TLS certificate",
  )
}, 30_000)

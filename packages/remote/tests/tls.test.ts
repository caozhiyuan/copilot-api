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

import { generateTls, loadTls } from "../src/server/security/tls"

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
    "ca.crt",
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

async function makeClientCertificate(name: string) {
  const ca = join(home, name + "-ca.pem")
  const caKey = join(home, name + "-ca.key")
  const cert = join(home, name + ".pem")
  const key = join(home, name + ".key")
  const csr = join(home, name + ".csr")
  const extensions = join(home, name + ".cnf")
  const run = promisify(execFile)
  await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=" + name + " CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE,pathlen:0",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
    "-keyout",
    caKey,
    "-out",
    ca,
  ])
  await run("openssl", [
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=" + name,
    "-keyout",
    key,
    "-out",
    csr,
  ])
  await writeFile(
    extensions,
    "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n",
  )
  await run("openssl", [
    "x509",
    "-req",
    "-in",
    csr,
    "-CA",
    ca,
    "-CAkey",
    caKey,
    "-set_serial",
    "1",
    "-days",
    "1",
    "-extfile",
    extensions,
    "-out",
    cert,
  ])
  return { ca, cert: await readFile(cert), key: await readFile(key) }
}

test("Bun HTTPS refuses absent and untrusted client certificates before HTTP even with permissive TLS environment", async () => {
  const files = await generateTls(home, "https://127.0.0.1")
  const trusted = await makeClientCertificate("trusted")
  const unrelated = await makeClientCertificate("unrelated")
  const tls = await loadTls(
    { ...files, clientCa: trusted.ca },
    "https://127.0.0.1",
  )
  const ca = await readFile(files.ca)
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { ...tls, minVersion: "TLSv1.2" },
    fetch: () => {
      requests++
      return new Response("authenticated")
    },
  })
  try {
    const request = (client?: { cert: Buffer; key: Buffer }) =>
      new Promise<string>((resolve, reject) => {
        get(
          {
            hostname: "127.0.0.1",
            port: server.port,
            ca,
            rejectUnauthorized: true,
            agent: false,
            ...client,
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
    await expect(request()).rejects.toThrow()
    await expect(
      request({ cert: unrelated.cert, key: unrelated.key }),
    ).rejects.toThrow()
    expect(requests).toBe(0)
    await expect(
      request({ cert: trusted.cert, key: trusted.key }),
    ).resolves.toBe("authenticated")
    expect(requests).toBe(1)
  } finally {
    await server.stop(true)
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous
  }
}, 30_000)

test("client CA requires a readable absolute PEM CA file and never accepts an invalid or leaf certificate", async () => {
  const files = await generateTls(home, "https://localhost")
  const origin = "https://localhost"
  await expect(
    loadTls({ ...files, clientCa: "relative.pem" }, origin),
  ).rejects.toThrow("absolute")
  await expect(
    loadTls({ ...files, clientCa: join(home, "missing.pem") }, origin),
  ).rejects.toThrow("Cannot read")
  await expect(
    loadTls({ ...files, clientCa: files.cert }, origin),
  ).rejects.toThrow("CA file")
  const invalid = join(home, "invalid.pem")
  for (const contents of [
    "",
    "invalid",
    (await readFile(files.ca, "utf8")) + "\ninvalid",
  ]) {
    await writeFile(invalid, contents)
    await expect(
      loadTls({ ...files, clientCa: invalid }, origin),
    ).rejects.toThrow("CA file")
  }
  const tls = await loadTls({ ...files, clientCa: files.ca }, origin)
  expect(tls).toMatchObject({ requestCert: true, rejectUnauthorized: true })
  expect(await loadTls(files, origin)).not.toHaveProperty("requestCert")
}, 30_000)

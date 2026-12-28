import { execFile } from "node:child_process"
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { isIP } from "node:net"
import { isAbsolute, join } from "node:path"
import { promisify } from "node:util"

export type TlsFiles = { cert: string; key: string; clientCa?: string }

const run = promisify(execFile)

function hostname(origin: string) {
  const url = new URL(origin)
  if (url.protocol !== "https:") throw new Error("TLS origin must use HTTPS.")
  const host = url.hostname.replace(/^\[|\]$/g, "")
  if (!isIP(host) && !/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(host)) {
    throw new Error("Invalid TLS origin hostname.")
  }
  return host
}

export async function loadTls(files: TlsFiles, origin: string) {
  const host = hostname(origin)
  if (!isAbsolute(files.cert) || !isAbsolute(files.key)) {
    throw new Error("TLS certificate and key paths must be absolute.")
  }
  let cert: Buffer
  let key: Buffer
  try {
    ;[cert, key] = await Promise.all([
      readFile(files.cert),
      readFile(files.key),
    ])
  } catch {
    throw new Error("Cannot read the TLS certificate or private key.")
  }
  let leaf: X509Certificate
  try {
    leaf = new X509Certificate(cert)
    if (!leaf.checkPrivateKey(createPrivateKey(key))) {
      throw new Error("mismatch")
    }
  } catch {
    throw new Error(
      "Invalid TLS certificate or private key; check that the key matches the certificate.",
    )
  }
  const now = Date.now()
  if (!(Date.parse(leaf.validFrom) <= now && now < Date.parse(leaf.validTo))) {
    throw new Error("TLS certificate is expired or not yet valid.")
  }
  if (leaf.ca)
    throw new Error("TLS certificate must be a leaf certificate, not a CA.")
  const matches =
    isIP(host) ? leaf.checkIP(host) : leaf.checkHost(host, { subject: "never" })
  if (!matches)
    throw new Error(
      "TLS certificate must contain a Subject Alternative Name matching the HTTPS origin.",
    )
  if (files.clientCa === undefined) return { cert, key }
  if (!isAbsolute(files.clientCa))
    throw new Error("Client CA certificate path must be absolute.")
  let clientCa: string
  try {
    clientCa = await readFile(files.clientCa, "utf8")
  } catch {
    throw new Error("Cannot read the TLS client CA certificate.")
  }
  // Never fall back to the runtime's public trust store if a configured CA
  // is empty, malformed or does not actually contain a CA certificate.
  const certificates = clientCa.match(
    /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
  )
  try {
    if (
      !certificates?.length
      || clientCa
        .replace(
          /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
          "",
        )
        .trim()
    ) {
      throw new Error("invalid PEM")
    }
    for (const pem of certificates) {
      const ca = new X509Certificate(pem)
      if (
        !ca.ca
        || !(Date.parse(ca.validFrom) <= now && now < Date.parse(ca.validTo))
      ) {
        throw new Error("invalid CA")
      }
    }
  } catch {
    throw new Error(
      "Client CA file must contain valid, unexpired PEM CA certificates.",
    )
  }
  return {
    cert,
    key,
    ca: clientCa,
    requestCert: true,
    rejectUnauthorized: true,
  }
}

async function openssl(args: string[]) {
  try {
    await run("openssl", args, {
      timeout: 30_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
  } catch {
    // Avoid printing private paths or arbitrary subprocess output to remote clients.
    throw new Error(
      "OpenSSL certificate generation failed. OpenSSL 1.1.1 or newer must be available on PATH.",
    )
  }
}

export async function generateTls(home: string, origin: string) {
  const host = hostname(origin)
  if (!isAbsolute(home)) throw new Error("TLS home path must be absolute.")
  await mkdir(home, { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(join(home, "tls-"))
  const ca = join(directory, "ca.pem")
  const rootKey = join(directory, "ca-key.pem")
  const cert = join(directory, "server.pem")
  const key = join(directory, "server-key.pem")
  const csr = join(directory, "server.csr")
  const config = join(directory, "extensions.cnf")
  try {
    await chmod(directory, 0o700)
    // Pre-create private key files with restricted permissions before OpenSSL writes.
    await writeFile(rootKey, "", { flag: "wx", mode: 0o600 })
    await writeFile(key, "", { flag: "wx", mode: 0o600 })
    await openssl([
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      "3650",
      "-subj",
      "/CN=Copilot Remote Local CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-keyout",
      rootKey,
      "-out",
      ca,
    ])
    await openssl([
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-subj",
      "/CN=Copilot Remote",
      "-keyout",
      key,
      "-out",
      csr,
    ])
    await writeFile(
      config,
      [
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature,keyEncipherment",
        "extendedKeyUsage=serverAuth",
        "subjectKeyIdentifier=hash",
        "authorityKeyIdentifier=keyid,issuer",
        "subjectAltName=" + (isIP(host) ? "IP:" : "DNS:") + host,
        "",
      ].join("\n"),
      { flag: "wx", mode: 0o600 },
    )
    await openssl([
      "x509",
      "-req",
      "-sha256",
      "-days",
      "365",
      "-in",
      csr,
      "-CA",
      ca,
      "-CAkey",
      rootKey,
      "-set_serial",
      "0x" + randomBytes(16).toString("hex"),
      "-extfile",
      config,
      "-out",
      cert,
    ])
    await chmod(key, 0o600)
    const credentials = await loadTls({ cert, key }, origin)
    const root = new X509Certificate(await readFile(ca))
    if (!new X509Certificate(credentials.cert).verify(root.publicKey)) {
      throw new Error("Generated server certificate does not match the CA.")
    }
    // The one-purpose CA cannot sign further certificates after generation.
    await Promise.all([rm(rootKey), rm(csr), rm(config)])
    return { cert, key, ca, directory, fingerprint: root.fingerprint256 }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

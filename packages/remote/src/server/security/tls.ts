import { execFile } from "node:child_process"
import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  X509Certificate,
} from "node:crypto"
import forge from "node-forge"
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

// Generate keys with Bun's native crypto. Forge only encodes/signs standard
// X.509 and PKCS#12 objects; no external OpenSSL executable is involved.
function issue(
  name: string,
  issuer?: ReturnType<typeof authority>,
  hosts?: string[],
) {
  const keys = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  })
  const key = forge.pki.privateKeyFromPem(keys.privateKey)
  const cert = forge.pki.createCertificate()
  cert.publicKey = forge.pki.publicKeyFromPem(keys.publicKey)
  cert.serialNumber = "01" + randomBytes(16).toString("hex")
  cert.validity.notBefore = new Date(Date.now() - 5 * 60_000)
  cert.validity.notAfter = new Date(
    Date.now() + (issuer ? 365 : 3650) * 86_400_000,
  )
  cert.setSubject([{ name: "commonName", value: name }])
  cert.setIssuer((issuer?.cert ?? cert).subject.attributes)
  const usages =
    !issuer ?
      [
        {
          name: "basicConstraints",
          critical: true,
          cA: true,
          pathLenConstraint: 0,
        },
        { name: "keyUsage", critical: true, keyCertSign: true, cRLSign: true },
      ]
    : [
        { name: "basicConstraints", critical: true, cA: false },
        {
          name: "keyUsage",
          critical: true,
          digitalSignature: true,
          keyEncipherment: !!hosts,
        },
        {
          name: "extKeyUsage",
          ...(hosts ? { serverAuth: true } : { clientAuth: true }),
        },
        {
          name: "authorityKeyIdentifier",
          keyIdentifier: issuer.cert.generateSubjectKeyIdentifier().getBytes(),
        },
        ...(hosts ?
          [
            {
              name: "subjectAltName",
              altNames: [...new Set(hosts)].map((host) =>
                isIP(host) ? { type: 7, ip: host } : { type: 2, value: host },
              ),
            },
          ]
        : []),
      ]
  cert.setExtensions([...usages, { name: "subjectKeyIdentifier" }])
  cert.sign(issuer?.key ?? key, forge.md.sha256.create())
  return { cert, key }
}

function authority(name: string): {
  cert: forge.pki.Certificate
  key: forge.pki.rsa.PrivateKey
} {
  return issue("Copilot Remote " + name + " CA")
}

// chmod alone does not establish a private Windows DACL. Remove inherited
// grants on the *new* directory before writing key material into it.
async function restrictDirectory(directory: string) {
  if (process.platform !== "win32") return chmod(directory, 0o700)
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32")
  const options = { windowsHide: true, timeout: 10_000 }
  const { stdout } = await run(
    join(system, "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    options,
  )
  const sid = /"(S-1-\d+(?:-\d+)+)"\s*$/i.exec(stdout)?.[1]
  if (!sid)
    throw new Error(
      "Cannot determine your Windows SID to protect generated keys.",
    )
  await run(
    join(system, "icacls.exe"),
    [directory, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`],
    options,
  )
}

export async function generateTls(
  home: string,
  origin: string,
  bindHost?: string,
  mtlsPassword?: string,
) {
  const host = hostname(origin)
  if (!isAbsolute(home)) throw new Error("TLS home path must be absolute.")
  await mkdir(home, { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(join(home, "tls-"))
  const ca = join(directory, "ca.crt")
  const cert = join(directory, "server.pem")
  const key = join(directory, "server-key.pem")
  const exclusive = { flag: "wx", mode: 0o600 }
  try {
    await restrictDirectory(directory)
    const root = authority("Server")
    const server = issue(
      "Copilot Remote",
      root,
      bindHost ? [host, bindHost] : [host],
    )
    const pem = forge.pki.certificateToPem(root.cert)
    await writeFile(ca, pem, exclusive)
    await writeFile(cert, forge.pki.certificateToPem(server.cert), exclusive)
    await writeFile(key, forge.pki.privateKeyToPem(server.key), exclusive)
    let phoneBundle: string | undefined
    let clientCa: string | undefined
    if (mtlsPassword !== undefined) {
      const root = authority("Client")
      const client = issue("Copilot Remote Phone", root)
      const bundle = forge.pkcs12.toPkcs12Asn1(
        client.key,
        [client.cert, root.cert],
        mtlsPassword,
        {
          algorithm: "aes256",
          count: 100_000,
          saltSize: 16,
          friendlyName: "Copilot Remote",
        },
      )
      clientCa = join(directory, "client-ca.pem")
      phoneBundle = join(directory, "phone.p12")
      await writeFile(
        clientCa,
        forge.pki.certificateToPem(root.cert),
        exclusive,
      )
      await writeFile(
        phoneBundle,
        Buffer.from(forge.asn1.toDer(bundle).getBytes(), "latin1"),
        exclusive,
      )
    }
    return {
      cert,
      key,
      ca,
      directory,
      fingerprint: new X509Certificate(pem).fingerprint256,
      clientCa,
      phoneBundle,
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

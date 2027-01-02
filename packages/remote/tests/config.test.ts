import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { X509Certificate } from "node:crypto"
import * as fs from "node:fs/promises"
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  rm,
} from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

import {
  acquireLock,
  changePassword,
  createConfig,
  loadConfig,
  validateConfig,
} from "../src/server/config"
import { hashPassword } from "../src/server/http"
import { generateTls } from "../src/server/security/tls"

let home: string
let project: string
let root: string
let passwordHash: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "copilot-remote-config-")))
  home = join(root, "remote")
  project = join(root, "project")
  await mkdir(project)
  passwordHash = await hashPassword("test-local-password")
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test("secure local HTTPS, canonical project, exclusive initialization and rotation", async () => {
  const { config, generated } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
  })
  expect(config.origin).toBe("https://127.0.0.1:4151")
  expect(config.host).toBe("127.0.0.1")
  if (!generated) throw new Error("Expected generated TLS certificate")
  expect(config.tls).toEqual({ cert: generated.cert, key: generated.key })
  expect(generated.ca).toBeDefined()
  expect(config.projects[0]?.path).toBe(project)
  expect(await loadConfig(home)).toEqual(config)
  if (process.platform !== "win32") {
    expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600)
    expect((await stat(home)).mode & 0o777).toBe(0o700)
  }
  await expect(
    createConfig(home, { paths: [project], host: "127.0.0.1", passwordHash }),
  ).rejects.toThrow()
  const replacement = await hashPassword("new-local-password")
  await changePassword(home, replacement)
  expect(await loadConfig(home)).toEqual({
    ...config,
    passwordHash: replacement,
  })
})

test("changes the password while a registered project directory is offline", async () => {
  const { config } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
    loopbackHttp: true,
  })
  await rm(project, { recursive: true, force: true })
  await expect(loadConfig(home)).rejects.toThrow()
  const replacement = await hashPassword("offline-rotation-password")
  await changePassword(home, replacement)
  expect(await loadConfig(home, false)).toEqual({
    ...config,
    passwordHash: replacement,
  })
  await expect(loadConfig(home)).rejects.toThrow()
})

test("removes a partial config.json when initialization cannot write it", async () => {
  const originalOpen = fs.open
  const open = spyOn(fs, "open").mockImplementationOnce(
    async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args)
      return {
        writeFile: async () => {
          throw new Error("disk full")
        },
        close: () => handle.close(),
      } as unknown as Awaited<ReturnType<typeof fs.open>>
    },
  )
  try {
    await expect(
      createConfig(home, {
        paths: [project],
        host: "127.0.0.1",
        passwordHash,
        loopbackHttp: true,
      }),
    ).rejects.toThrow("disk full")
  } finally {
    open.mockRestore()
  }
  expect(await readdir(home)).toEqual([])
})

test("opts in to certificate-free HTTP only on the exact IPv4 loopback endpoint", async () => {
  const options = {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
    loopbackHttp: true,
  }
  for (const override of [
    { cert: "cert.pem" },
    { key: "key.pem" },
    { host: "0.0.0.0" },
    { host: "192.168.1.2" },
    { host: "127.0.0.2" },
  ]) {
    await expect(
      createConfig(home, { ...options, ...override }),
    ).rejects.toThrow()
  }
  const { config, generated } = await createConfig(home, options)
  expect(config.origin).toBe("http://127.0.0.1:4151")
  expect(generated).toBeUndefined()
  expect(config.tls).toBeUndefined()
  expect(await loadConfig(home)).toEqual(config)
  for (const override of [
    { loopbackHttp: undefined },
    { loopbackHttp: "true" },
    { host: "10.1.2.3" },
    { port: 4152 },
    { origin: "http://localhost:4151" },
    { origin: "http://127.1:4151" },
    { origin: "https://example.org" },
    { tls: { cert: "/cert.pem", key: "/key.pem" } },
  ]) {
    await expect(validateConfig({ ...config, ...override })).rejects.toThrow()
  }
  await changePassword(home, await hashPassword("new-local-password"))
  expect((await loadConfig(home)).loopbackHttp).toBe(true)
})

test("persists one optional canonical HTTPS origin only with loopback HTTP", async () => {
  const options = {
    paths: [project],
    host: "127.0.0.1",
    loopbackHttp: true,
    passwordHash,
  }
  const publicOrigin = "https://remote.example.test"
  for (const override of [
    { loopbackHttp: false },
    { host: "192.168.1.2" },
    { cert: "cert.pem", key: "key.pem" },
  ]) {
    await expect(
      createConfig(home, { ...options, publicOrigin, ...override }),
    ).rejects.toThrow()
  }
  const { config, generated } = await createConfig(home, {
    ...options,
    publicOrigin,
  })
  expect(config.publicOrigin).toBe(publicOrigin)
  expect(config.origin).toBe("http://127.0.0.1:4151")
  expect(config.tls).toBeUndefined()
  expect(generated).toBeUndefined()
  expect(await loadConfig(home)).toEqual(config)
  expect(
    (
      await validateConfig({
        ...config,
        publicOrigin: "https://remote.example.test:8443",
      })
    ).publicOrigin,
  ).toBe("https://remote.example.test:8443")
  expect(
    (
      await validateConfig({
        ...config,
        publicOrigin: "https://127.0.0.1:8443",
      })
    ).publicOrigin,
  ).toBe("https://127.0.0.1:8443")
  for (const invalid of [
    null,
    true,
    "",
    "http://remote.example.test",
    "https://*.example.test",
    "https://remote_example.test",
    "https://remote.example.test/",
    "https://remote.example.test/path",
    "https://remote.example.test?x=1",
    "https://remote.example.test#fragment",
    "https://user:password@remote.example.test",
    "https://remote.example.test:443",
    "https://remote.example.test:0",
    "https://remote.example.test:65536",
    "https://0.0.0.0",
    " https://remote.example.test",
    "https://REMOTE.example.test",
    "https://remote.example.test,https://other.example.test",
  ]) {
    await expect(
      validateConfig({ ...config, publicOrigin: invalid }),
    ).rejects.toThrow("publicOrigin")
  }
  await expect(
    validateConfig({ ...config, loopbackHttp: undefined }),
  ).rejects.toThrow("publicOrigin requires")
  expect(
    (await validateConfig({ ...config, publicOrigin: undefined })).publicOrigin,
  ).toBeUndefined()
  await changePassword(home, await hashPassword("new-local-password"))
  expect((await loadConfig(home)).publicOrigin).toBe(publicOrigin)
})

test("refuses cleartext network origins, mismatched port, unknown executable and duplicate projects", async () => {
  const { config } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
  })
  for (const origin of [
    "http://192.0.2.1:4151",
    "http://localhost:4151",
    "https://127.0.0.1:1234",
    "https://192.168.1.20:4151",
    "https://remote.example/path",
    "https://remote.example?token=x",
  ]) {
    await expect(validateConfig({ ...config, origin })).rejects.toThrow()
  }
  for (const host of [
    "0.0.0.0",
    "::",
    "0",
    "8.8.8.8",
    "100.128.1.2",
    "172.32.1.2",
  ]) {
    await expect(
      validateConfig({ ...config, host, origin: `https://${host}:4151` }),
    ).rejects.toThrow()
  }
  for (const host of [
    "10.10.0.2",
    "172.31.2.3",
    "192.168.1.10",
    "100.64.2.3",
    "100.127.2.3",
  ]) {
    expect(
      (
        await validateConfig({
          ...config,
          host,
          origin: `https://${host}:4151`,
        })
      ).host,
    ).toBe(host)
  }
  await expect(validateConfig({ ...config, host: undefined })).rejects.toThrow(
    "explicit",
  )
  await expect(validateConfig({ ...config, tls: undefined })).rejects.toThrow(
    "TLS",
  )
  await expect(
    validateConfig({ ...config, tls: { ...config.tls, key: "relative.pem" } }),
  ).rejects.toThrow("TLS")
  await expect(
    validateConfig({ ...config, codexPath: "arbitrary-relative-executable" }),
  ).rejects.toThrow()
  await expect(
    validateConfig({
      ...config,
      projects: [...config.projects, ...config.projects],
    }),
  ).rejects.toThrow()
  expect(
    (
      await validateConfig({
        ...config,
        origin: "https://remote.internal.example:4151",
      })
    ).origin,
  ).toBe("https://remote.internal.example:4151")
})

test("requires both explicit PEM files and allows a certificate supplied by the operator", async () => {
  const { config } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
  })
  if (!config.tls) throw new Error("Expected TLS configuration")
  const second = join(root, "supplied")
  await expect(
    createConfig(second, {
      paths: [project],
      host: "127.0.0.1",
      passwordHash,
      cert: config.tls.cert,
    }),
  ).rejects.toThrow("both --cert and --key")
  const result = await createConfig(second, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
    ...config.tls,
  })
  expect(result.generated).toBeUndefined()
  expect(result.config.tls).toEqual(config.tls)
})

test("Codex project import is explicitly opt-in; an empty manual allowlist otherwise fails", async () => {
  const { config } = await createConfig(home, {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
  })
  expect(config.importCodexProjects).toBe(false)
  await expect(validateConfig({ ...config, projects: [] })).rejects.toThrow(
    "explicitly enable",
  )
  await expect(
    validateConfig({ ...config, importCodexProjects: "true" }),
  ).rejects.toThrow("boolean")
  const second = join(root, "import")
  const imported = await createConfig(second, {
    paths: [],
    importCodexProjects: true,
    host: "127.0.0.1",
    passwordHash,
    ...config.tls,
  })
  expect(imported.config.projects).toEqual([])
  expect(imported.config.importCodexProjects).toBe(true)
  expect((await loadConfig(second)).importCodexProjects).toBe(true)
})

test("exclusive process lock prevents parallel gateway instances and password changes", async () => {
  const release = await acquireLock(home)
  try {
    await expect(acquireLock(home)).rejects.toThrow("already running")
  } finally {
    await release()
  }
  const again = await acquireLock(home)
  await again()
})

test("persists optional client CA and permits one distinct HTTPS origin only for mTLS loopback", async () => {
  const client = await generateTls(root, "https://localhost")
  const options = {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
    clientCa: client.ca,
    origin: "https://203.0.113.10:8443",
  }
  for (const override of [
    { loopbackHttp: true },
    { clientCa: undefined },
    { clientCa: "" },
    { host: "0.0.0.0" },
    { host: "192.168.1.20" },
    { origin: "http://203.0.113.10:8443" },
    { origin: "https://0.0.0.0:8443" },
  ]) {
    await expect(
      createConfig(home, { ...options, ...override }),
    ).rejects.toThrow()
  }
  const { config, generated } = await createConfig(home, options)
  expect(config.host).toBe("127.0.0.1")
  expect(config.port).toBe(4151)
  expect(config.origin).toBe(options.origin)
  expect(config.tls?.clientCa).toBe(client.ca)
  expect(generated?.cert).toBe(config.tls?.cert)
  expect(await loadConfig(home)).toEqual(config)
  for (const clientCa of [undefined, "", "relative.pem", null, true]) {
    await expect(
      validateConfig({ ...config, tls: { ...config.tls, clientCa } }),
    ).rejects.toThrow()
  }
  await expect(
    validateConfig({ ...config, origin: "https://203.0.113.10:0" }),
  ).rejects.toThrow()
  await expect(
    validateConfig({ ...config, loopbackHttp: true }),
  ).rejects.toThrow()
  await expect(
    validateConfig({ ...config, publicOrigin: options.origin }),
  ).rejects.toThrow()
  await changePassword(home, await hashPassword("new-local-password"))
  expect((await loadConfig(home)).tls?.clientCa).toBe(client.ca)
}, 30_000)

test("invalid client CA aborts initialization without writing a configuration", async () => {
  await expect(
    createConfig(home, {
      paths: [project],
      host: "127.0.0.1",
      passwordHash,
      clientCa: join(root, "missing.pem"),
    }),
  ).rejects.toThrow("Cannot read")
  await expect(loadConfig(home)).rejects.toThrow()
})

test("generates isolated mTLS credentials and SANs for a loopback TLS pass-through", async () => {
  const options = {
    paths: [project],
    host: "127.0.0.1",
    origin: "https://203.0.113.10:8443",
    passwordHash,
    mtlsPassword: "private-import-password",
  }
  const { config, generated } = await createConfig(home, options)
  if (!generated?.phoneBundle || !generated.clientCa)
    throw new Error("Expected generated client identity")
  expect(config.tls?.clientCa).toBe(generated.clientCa)
  expect(await loadConfig(home)).toEqual(config)
  const leaf = new X509Certificate(await readFile(generated.cert))
  const serverCa = new X509Certificate(await readFile(generated.ca))
  const clientCa = new X509Certificate(await readFile(generated.clientCa))
  expect(leaf.checkIP("127.0.0.1")).toBe("127.0.0.1")
  expect(leaf.checkIP("203.0.113.10")).toBe("203.0.113.10")
  expect(leaf.verify(serverCa.publicKey)).toBe(true)
  expect(leaf.verify(clientCa.publicKey)).toBe(false)
  expect(clientCa.ca).toBe(true)
  expect(clientCa.fingerprint256).not.toBe(serverCa.fingerprint256)
  expect(await readFile(join(home, "config.json"), "utf8")).not.toContain(
    options.mtlsPassword,
  )
  const filenames = await readdir(generated.directory)
  expect(filenames.filter((name) => /key/i.test(name))).toEqual([
    "server-key.pem",
  ])
  if (process.platform !== "win32") {
    expect((await stat(generated.phoneBundle)).mode & 0o777).toBe(0o600)
  }
  const previous = await readFile(generated.key)
  const p12 = await readFile(generated.phoneBundle)
  await expect(createConfig(home, options)).rejects.toThrow(
    "already configured",
  )
  expect(await readFile(generated.key)).toEqual(previous)
  expect(await readFile(generated.phoneBundle)).toEqual(p12)
}, 30_000)

test("cannot combine automatically generated client authentication with HTTP or an explicit client CA", async () => {
  const options = {
    paths: [project],
    host: "127.0.0.1",
    passwordHash,
    mtlsPassword: "private-import-password",
  }
  for (const override of [
    { loopbackHttp: true },
    { clientCa: join(root, "custom-client-ca.pem") },
    { mtlsPassword: "" },
  ]) {
    await expect(
      createConfig(home, { ...options, ...override }),
    ).rejects.toThrow()
    await expect(loadConfig(home)).rejects.toThrow()
  }
})

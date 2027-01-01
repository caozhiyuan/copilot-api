import { expect, test } from "bun:test"
import { link, mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { maxImageBytes } from "../src/composer"
import { setupCodex, until } from "./fixtures/codex"
import { mentionsFile, readProjectFile } from "../src/server/project-file"

const remote = setupCodex()

test("temporary files require the exact assistant reference and reject substituted paths", async () => {
  const { id, turn } = await remote.parallelTask("parallel-preview")
  const path = join(remote.root, "临时 report.log")
  const other = join(remote.root, "other.log")
  await writeFile(path, "temporary log")
  await writeFile(other, "private")
  const source = { threadId: id, messageId: "out" }
  remote.injectNative(id, "item/completed", {
    turnId: turn,
    item: {
      id: "out",
      type: "agentMessage",
      text: "See `" + path + ":3` or " + other + ".bak",
    },
  })
  expect(
    (await remote.controller.readPreview("p", path, source))?.bytes.toString(),
  ).toBe("temporary log")
  expect(await remote.controller.readPreview("p", path)).toBeNull()
  expect(await remote.controller.readPreview("p", other, source)).toBeNull()
  expect(
    await remote.controller.readPreview("p", path, {
      ...source,
      threadId: "other",
    }),
  ).toBeNull()
  expect(
    await remote.controller.readPreview("p", path, {
      ...source,
      messageId: "missing",
    }),
  ).toBeNull()
  expect(mentionsFile({ id, role: "user", text: path }, path)).toBe(false)
  expect(
    mentionsFile(
      { id, role: "assistant", text: "![图](file:///tmp/out%20file.png)" },
      "/tmp/out file.png",
    ),
  ).toBe(true)
  expect(
    mentionsFile(
      { id, role: "assistant", text: "/tmp/a.txt.bak" },
      "/tmp/a.txt",
    ),
  ).toBe(false)
})

test("temporary directory aliases and generated images use host settings and preserve file restrictions", async () => {
  await remote.controller.close()
  const home = join(remote.root, "codex")
  const generated = join(home, "generated_images")
  const temp = join(remote.root, "temp files")
  await mkdir(generated, { recursive: true })
  await mkdir(temp)
  await remote.startController({
    env: { CODEX_HOME: home, TMPDIR: temp, TEMP: temp, TMP: temp },
  })
  const { id, turn } = await remote.parallelTask("parallel-preview")
  const source = { threadId: id, messageId: "out" }
  const image = Buffer.from("89504e470d0a1a0a", "hex")
  await writeFile(join(temp, "a.png"), image)
  await writeFile(join(generated, "b.png"), image)
  await writeFile(join(generated, "c.txt"), "unrelated")
  await writeFile(join(home, "auth.json"), "{}")
  await writeFile(join(temp, "credentials.json"), "{}")
  await symlink(
    remote.root,
    join(temp, "link"),
    process.platform === "win32" ? "junction" : "dir",
  )
  const allowed = [
    "$TMPDIR/a.png",
    "%TEMP%/a.png",
    "%TMP%/a.png",
    "$CODEX_HOME/generated_images/b.png",
    join(generated, "b.png"),
  ]
  const denied = [
    "$CODEX_HOME/generated_images/c.txt",
    "$CODEX_HOME/auth.json",
    "$TMPDIR/credentials.json",
    "$TMPDIR/link/codex/generated_images/b.png",
    "$TMPDIR/../codex/generated_images/b.png",
  ]
  remote.injectNative(id, "item/completed", {
    turnId: turn,
    item: {
      id: "out",
      type: "agentMessage",
      text: [...allowed, ...denied].join("\n"),
    },
  })
  for (const path of allowed)
    expect(
      (await remote.controller.readPreview("p", path, source))?.bytes,
    ).toEqual(image)
  for (const path of denied)
    expect(await remote.controller.readPreview("p", path, source)).toBeNull()
})

test("Codex state remains private when its root or a descendant is registered", async () => {
  const home = join(remote.root, "codex")
  const generated = join(home, "generated_images")
  const sessions = join(home, "sessions")
  await mkdir(generated, { recursive: true })
  await mkdir(sessions)
  await writeFile(join(home, "auth.json"), "{}")
  await writeFile(join(home, "config.toml"), "# synthetic")
  await writeFile(join(sessions, "session.jsonl"), "{}")
  await writeFile(join(generated, "private.txt"), "synthetic")
  const image = Buffer.from("89504e470d0a1a0a", "hex")
  await writeFile(join(generated, "a.png"), image)
  const options = { dataDir: remote.data, env: { CODEX_HOME: home } }
  const referenced = async () => true
  for (const [project, path] of [
    [home, "auth.json"],
    [home, "config.toml"],
    [sessions, "session.jsonl"],
    [generated, "private.txt"],
    [remote.root, "codex/auth.json"],
  ])
    expect(await readProjectFile(project, path, options, referenced)).toBeNull()
  expect(
    await readProjectFile(generated, "a.png", options, () => undefined),
  ).toBeNull()
  expect(
    (await readProjectFile(generated, "a.png", options, referenced))?.bytes,
  ).toEqual(image)
  const alias = join(remote.root, "codex-alias")
  await symlink(home, alias, process.platform === "win32" ? "junction" : "dir")
  expect(
    await readProjectFile(
      home,
      "auth.json",
      {
        ...options,
        env: { CODEX_HOME: alias },
      },
      referenced,
    ),
  ).toBeNull()
})

test("temporary preview resolves balanced parentheses and reference links", async () => {
  const { id, turn } = await remote.parallelTask("parallel-preview-markdown")
  const path = join(remote.root, "build(1).log").replaceAll("\\", "/")
  await writeFile(path, "synthetic report")
  const source = { threadId: id, messageId: "out" }
  remote.injectNative(id, "item/completed", {
    turnId: turn,
    item: {
      id: "out",
      type: "agentMessage",
      text: "[report](" + path + ")",
    },
  })
  expect(
    (await remote.controller.readPreview("p", path, source))?.bytes.toString(),
  ).toBe("synthetic report")
  const other = join(remote.root, "build(2).log").replaceAll("\\", "/")
  await writeFile(other, "other report")
  expect(await remote.controller.readPreview("p", other, source)).toBeNull()
  remote.injectNative(id, "item/completed", {
    turnId: turn,
    item: {
      id: "out",
      type: "agentMessage",
      text: "[report][result]\n\n[result]: " + other,
    },
  })
  expect(
    (await remote.controller.readPreview("p", other, source))?.bytes.toString(),
  ).toBe("other report")
  expect(await remote.controller.readPreview("p", path, source)).toBeNull()
})

test("temporary previews verify saved and live subagent messages", async () => {
  const path = join(remote.root, "child.log")
  await writeFile(path, "child output")
  await remote.controller.createThread("p")
  await remote.controller.send(
    remote.draftId(),
    "child-details",
    undefined,
    undefined,
    "live",
  )
  await until(() => !remote.controller.snapshot().busy)
  const source = {
    threadId: "remote-thread",
    childId: "detail-v2",
    messageId: "live",
  }
  expect(await remote.controller.readPreview("p", path, source)).toBeNull()
  const feed = await remote.controller.watchSubagent(
    source.threadId,
    source.childId,
    () => {},
  )
  try {
    remote.injectChild("item/agentMessage/delta", {
      itemId: "live",
      delta: path,
    })
    expect(
      (
        await remote.controller.readPreview("p", path, source)
      )?.bytes.toString(),
    ).toBe("child output")
  } finally {
    feed.close()
  }
})

test("project previews resolve actual files, absolute paths and matching image types", async () => {
  const dir = join(remote.project, "示例 files")
  await mkdir(dir)
  const source = "第一行\n<b>raw</b>"
  await writeFile(join(dir, "a.ts"), source)
  const code = await remote.controller.readPreview("p", "示例 files/a.ts")
  expect(code?.type).toBe("text/plain; charset=utf-8")
  expect(code?.bytes.toString()).toBe(source)
  for (const [name, type, signature] of [
    ["a.PNG", "image/png", "89504e470d0a1a0a"],
    ["b.jpeg", "image/jpeg", "ffd8ff"],
    ["c.gif", "image/gif", "474946383961"],
    ["d.webp", "image/webp", "524946460000000057454250"],
  ]) {
    const path = join(dir, name)
    const bytes = Buffer.from(signature, "hex")
    await writeFile(path, bytes)
    expect(await remote.controller.readPreview("p", path)).toEqual({
      type,
      bytes,
    })
  }
  await expect(
    remote.controller.readPreview("other", "示例 files/a.ts"),
  ).rejects.toThrow()
})

test("project previews reject escapes, links, private files, binaries and oversized data", async () => {
  const outside = join(remote.root, "outside.txt")
  await writeFile(outside, "private")
  await symlink(
    remote.root,
    join(remote.project, "alias"),
    process.platform === "win32" ? "junction" : "dir",
  )
  await link(outside, join(remote.project, "linked.txt"))
  await mkdir(join(remote.project, "folder.md"))
  for (const path of [
    outside,
    "../outside.txt",
    "~/outside.txt",
    "alias/outside.txt",
    "linked.txt",
    "folder.md",
    "//example/test.png",
    "https://example.org/test.png",
    "a.txt:stream.txt",
    "script.svg",
  ]) {
    expect(await remote.controller.readPreview("p", path)).toBeNull()
  }
  for (const [name, content] of Object.entries({
    ".env.local.txt": "private",
    "credentials.json": "{}",
    "key.txt": "-----BEGIN OPENSSH PRIVATE KEY-----",
    "fake.jpg": "<html>",
    "binary.log": "binary\0file",
    "large.md": Buffer.alloc(512 * 1024 + 1),
    "large.png": Buffer.alloc(maxImageBytes + 1),
  })) {
    await writeFile(join(remote.project, name), content)
    expect(await remote.controller.readPreview("p", name)).toBeNull()
  }
  await writeFile(join(remote.project, "bad.txt"), Buffer.from([255]))
  await expect(remote.controller.readPreview("p", "bad.txt")).rejects.toThrow()
})

test("Remote's data directory stays private even inside a registered project", async () => {
  await remote.controller.close()
  await remote.startController({
    projects: [{ id: "p", name: "Parent", path: remote.root }],
  })
  await mkdir(remote.data, { recursive: true })
  await writeFile(join(remote.data, "private.json"), "{}")
  expect(
    await remote.controller.readPreview("p", "data/private.json"),
  ).toBeNull()
})

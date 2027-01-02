import { expect, test } from "bun:test"
import { link, mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { maxImageBytes } from "../src/composer"
import { setupCodex, until } from "./fixtures/codex"
import {
  mentionsFile,
  readProjectFile,
} from "../src/server/security/project-file"

const remote = setupCodex()

test("generated image authorization follows the native status, independent of display text", () => {
  const path = "/tmp/generated.png"
  const message = {
    id: "result",
    role: "status" as const,
    text: "Image generated",
    generatedImage: path,
  }
  expect(mentionsFile(message, path)).toBe(false)
  expect(mentionsFile({ ...message, imageStatus: "failed" }, path)).toBe(false)
  expect(
    mentionsFile(
      { ...message, text: "Artwork ready", imageStatus: "completed" },
      path,
    ),
  ).toBe(true)
})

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
      text: "See [report](<" + path + ":3>) or `" + other + ".bak`",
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
      text: [...allowed, ...denied]
        .map((p) => `:codex-file-citation{path="${p}"}`)
        .join("\n"),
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

test.if(process.platform === "win32")(
  "bare Windows paths keep separators before parentheses",
  async () => {
    const { id, turn } = await remote.parallelTask("parallel-preview-windows")
    const source = { threadId: id, messageId: "out" }
    const intended = join(remote.project, "work", "(new)")
    const different = join(remote.project, "work(new)")
    for (const dir of [intended, different])
      await mkdir(dir, { recursive: true })
    const path = join(intended, "result.txt")
    const other = join(different, "result.txt")
    await writeFile(path, "intended")
    await writeFile(other, "different")
    remote.injectNative(id, "item/completed", {
      turnId: turn,
      item: { id: source.messageId, type: "agentMessage", text: path },
    })
    expect(
      (
        await remote.controller.readPreview("p", path, source)
      )?.bytes.toString(),
    ).toBe("intended")
    expect(await remote.controller.readPreview("p", other, source)).toBeNull()
  },
)

test("project previews verify saved and live subagent messages", async () => {
  const path = join(remote.project, "child.log")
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
      delta: `:codex-file-citation{path="${path}"}`,
    })
    expect(
      (
        await remote.controller.readPreview("p", path, source)
      )?.bytes.toString(),
    ).toBe("child output")
    const imagePath = join(remote.project, "child.png")
    const bytes = Buffer.from("89504e470d0a1a0a", "hex")
    await writeFile(imagePath, bytes)
    const item = {
      id: "child-image",
      type: "imageGeneration",
      status: "in_progress",
      savedPath: imagePath,
      result: "PRIVATE_IMAGE",
    }
    const imageSource = { ...source, messageId: item.id }
    remote.injectChild("item/started", { item })
    expect(feed.snapshot()?.items.find((m) => m.id === item.id)?.text).toBe(
      "Generating image…",
    )
    expect(
      await remote.controller.readPreview("p", imagePath, imageSource),
    ).toBeNull()
    remote.injectChild("item/completed", {
      item: { ...item, status: "completed" },
    })
    expect(
      feed.snapshot()?.items.find((m) => m.id === item.id)?.generatedImage,
    ).toBe(imagePath)
    expect(JSON.stringify(feed.snapshot())).not.toContain("PRIVATE_IMAGE")
    expect(
      (await remote.controller.readPreview("p", imagePath, imageSource))?.bytes,
    ).toEqual(bytes)
    await expect(
      remote.controller.readPreview("p", imagePath, {
        ...imageSource,
        childId: "different",
      }),
    ).rejects.toThrow("Unknown subagent")
    const pending = { ...item, id: "unfinished" }
    remote.injectChild("item/started", { item: pending })
    remote.injectChild("turn/completed", {
      turn: { id: "synthetic-turn", status: "interrupted" },
    })
    const snapshot = feed.snapshot()!
    expect(snapshot.items.find((m) => m.id === pending.id)).toMatchObject({
      text: "Image generation interrupted",
      revision: snapshot.revision,
    })
    expect(snapshot.items.find((m) => m.id === item.id)?.generatedImage).toBe(
      imagePath,
    )
    remote.injectChild("item/completed", {
      item: { ...pending, status: "completed" },
    })
    expect(
      feed.snapshot()?.items.find((m) => m.id === pending.id)?.generatedImage,
    ).toBe(imagePath)
  } finally {
    feed.close()
  }
})

test("project previews require an exact reference for text and images", async () => {
  const dir = join(remote.project, "示例 files")
  await mkdir(dir)
  const secondProject = join(remote.root, "second-project")
  await mkdir(secondProject)
  await remote.controller.close()
  await remote.startController({
    projects: [
      { id: "p", name: "Project", path: remote.project },
      { id: "p2", name: "Second project", path: secondProject },
    ],
  })
  const codePath = "示例 files/a.ts"
  const codeText = "第一行\n<b>raw</b>"
  await writeFile(join(remote.project, codePath), codeText)
  await writeFile(join(remote.project, "unmentioned.txt"), "other source")
  const { id, turn } = await remote.parallelTask("parallel-project-preview")
  const source = { threadId: id, messageId: "out" }
  const images = [
    ["a.PNG", "image/png", "89504e470d0a1a0a"],
    ["b.jpeg", "image/jpeg", "ffd8ff"],
    ["c.gif", "image/gif", "474946383961"],
    ["d.webp", "image/webp", "524946460000000057454250"],
  ]
  const paths = images.map(([name]) => join(dir, name).replaceAll("\\", "/"))
  remote.injectNative(id, "item/completed", {
    turnId: turn,
    item: {
      id: "out",
      type: "agentMessage",
      text: [codePath, ...paths].map((path) => `[file](<${path}>)`).join("\n"),
    },
  })
  const code = await remote.controller.readPreview("p", codePath, source)
  expect(code?.type).toBe("text/plain; charset=utf-8")
  expect(code?.bytes.toString()).toBe(codeText)
  expect(await remote.controller.readPreview("p", codePath)).toBeNull()
  expect(
    await remote.controller.readPreview("p", "unmentioned.txt", source),
  ).toBeNull()
  for (const [name, type, signature] of images) {
    const path = join(dir, name).replaceAll("\\", "/")
    const bytes = Buffer.from(signature, "hex")
    await writeFile(path, bytes)
    expect(await remote.controller.readPreview("p", path, source)).toEqual({
      type,
      bytes,
    })
    expect(await remote.controller.readPreview("p", path)).toBeNull()
  }
  await writeFile(
    join(remote.project, "unmentioned.png"),
    Buffer.from("89504e470d0a1a0a", "hex"),
  )
  expect(
    await remote.controller.readPreview("p", "unmentioned.png", source),
  ).toBeNull()
  const second = await remote.parallelTask("parallel-other-conversation")
  expect(
    await remote.controller.readPreview("p", codePath, {
      ...source,
      threadId: second.id,
    }),
  ).toBeNull()
  await mkdir(join(secondProject, "示例 files"))
  await writeFile(join(secondProject, codePath), "separate workspace")
  expect(await remote.controller.readPreview("p2", codePath, source)).toBeNull()
  // Other clients may select a different conversation without removing a
  // valid source in the first conversation.
  expect(
    (
      await remote.controller.readPreview("p", codePath, source)
    )?.bytes.toString(),
  ).toBe(codeText)
  await expect(
    remote.controller.readPreview("other", codePath, source),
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
  const paths = [
    "../outside.txt",
    "alias/outside.txt",
    "linked.txt",
    "folder.md",
    "//example/test.png",
    "https://example.org/test.png",
    "a.txt:stream.txt",
    "script.svg",
  ]
  const files = {
    ".env.local.txt": "private",
    "credentials.json": "{}",
    "key.txt": "-----BEGIN OPENSSH PRIVATE KEY-----",
    "fake.jpg": "<html>",
    "binary.log": "binary\0file",
    "large.md": Buffer.alloc(512 * 1024 + 1),
    "large.png": Buffer.alloc(maxImageBytes + 1),
  }
  for (const [name, content] of Object.entries(files))
    await writeFile(join(remote.project, name), content)
  await writeFile(join(remote.project, "bad.txt"), Buffer.from([255]))
  const referenced = async () => true
  const options = { dataDir: remote.data }
  for (const path of [...paths, ...Object.keys(files)])
    expect(
      await readProjectFile(remote.project, path, options, referenced),
    ).toBeNull()
  await expect(
    readProjectFile(remote.project, "bad.txt", options, referenced),
  ).rejects.toThrow()
  for (const path of [outside, "~/outside.txt"])
    expect(
      await readProjectFile(remote.project, path, options, async () => false),
    ).toBeNull()
})

test("Remote's data directory stays private even inside a registered project", async () => {
  await mkdir(remote.data, { recursive: true })
  await writeFile(join(remote.data, "private.json"), "{}")
  expect(
    await readProjectFile(
      remote.root,
      "data/private.json",
      { dataDir: remote.data },
      async () => true,
    ),
  ).toBeNull()
})

test("native image generation tracks its item and authorizes only the completed saved image", async () => {
  const home = join(remote.root, "native-home")
  const output = join(home, "generated_images")
  await mkdir(output, { recursive: true })
  const path = join(output, "generated image.png")
  const other = join(output, "other.png")
  const secret = join(output, "credentials.png")
  const bytes = Buffer.from("89504e470d0a1a0a", "hex")
  for (const file of [path, other, secret]) await writeFile(file, bytes)
  await remote.controller.close()
  await remote.startController({ env: { CODEX_HOME: home } })
  const { id, turn } = await remote.parallelTask("parallel-image-preview")
  const source = { threadId: id, messageId: "native-image" }
  const item = {
    id: source.messageId,
    type: "imageGeneration",
    status: "in_progress",
    savedPath: path,
    result: "PRIVATE_BASE64",
    revisedPrompt: "PRIVATE_PROMPT",
    inputImages: [{ path: other, sha256: "private" }],
    imageMetadata: { private: "PRIVATE_METADATA" },
  }
  const message = () =>
    remote.controller.snapshot(id).messages.find((m) => m.id === item.id)
  const inject = (method: string, value: typeof item) =>
    remote.injectNative(id, method, { turnId: turn, item: value })
  inject("item/started", item)
  expect(message()).toEqual({
    id: item.id,
    role: "status",
    text: "Generating image…",
    imageStatus: "generating",
  })
  expect(await remote.controller.readPreview("p", path, source)).toBeNull()
  inject("item/completed", { ...item, status: "completed" })
  expect(message()).toEqual({
    id: item.id,
    role: "status",
    text: "Image generated",
    imageStatus: "completed",
    generatedImage: path,
  })
  expect(JSON.stringify(remote.controller.snapshot(id))).not.toMatch(
    /PRIVATE_BASE64|PRIVATE_PROMPT|PRIVATE_METADATA|other\.png/,
  )
  expect(
    (await remote.controller.readPreview("p", path, source))?.bytes,
  ).toEqual(bytes)
  expect(await remote.controller.readPreview("p", other, source)).toBeNull()
  expect(
    await remote.controller.readPreview("p", path, {
      ...source,
      messageId: "different",
    }),
  ).toBeNull()
  inject("item/started", item)
  expect(message()?.generatedImage).toBe(path)
  inject("item/completed", { ...item, status: "completed", savedPath: secret })
  expect(await remote.controller.readPreview("p", secret, source)).toBeNull()
  expect(await remote.controller.readPreview("p", path, source)).toBeNull()
  for (const savedPath of [
    "relative.png",
    "https://example.org/a.png",
    join(output, "README.md"),
    path + ":2",
  ]) {
    inject("item/completed", { ...item, status: "completed", savedPath })
    expect(message()).toEqual({
      id: item.id,
      role: "status",
      text: "Image generated",
      imageStatus: "completed",
    })
  }
  inject("item/completed", { ...item, status: "failed" })
  expect(message()).toEqual({
    id: item.id,
    role: "status",
    text: "Image generation failed",
    imageStatus: "failed",
  })
})

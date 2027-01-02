import { afterAll, beforeAll, expect, mock, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  generateRelease,
  publishRelease,
} from "../scripts/generate-release-notes"

const cwd = mkdtempSync(join(tmpdir(), "copilot-release-notes-"))
const git = (...args: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Contributor",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "tag.gpgSign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  )

function commit(subject: string, ...files: string[]) {
  for (const file of files) {
    const path = join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, subject)
  }
  git("add", ".")
  git("commit", "--quiet", "-m", subject)
}

beforeAll(() => {
  git("init", "--quiet")
  commit("feat: old gateway", "src/main.ts")
  git("tag", "v1.0.0")
  commit("feat: first mobile UI", "packages/remote/web/index.html", "bun.lock")
  git("tag", "-a", "remote-v0.1.0", "-m", "Remote")
  commit("feat(remote): share sessions (#12)", ".github/workflows/ci.yml")
  commit("fix: phone layout", "packages/remote/web/style.css", "README.md")
  commit("feat(models)!: change model name (#13)", "src/model.ts")
  git("tag", "v1.1.0-beta.1")
  commit("fix: both clients", "desktop/main.ts", "packages/remote/src/cli.ts")
  commit(
    "chore: release copilot-remote 0.2.0-beta.1",
    "packages/remote/package.json",
    "bun.lock",
  )
  git("tag", "remote-v0.2.0-beta.1")
  commit("docs(remote): installation steps", "README.md")
  git("tag", "remote-v0.2.0-beta.2")
  commit("fix: gateway retry", "src/main.ts")
  commit("chore: bump version to 1.1.0", "package.json")
  git("tag", "v1.1.0")
  commit("chore: release copilot-remote 0.2.0", "packages/remote/package.json")
  git("tag", "remote-v0.2.0")
  git("tag", "v1.1.1")
}, 30_000)

afterAll(() => rmSync(cwd, { recursive: true, force: true }))

test("gateway spans its own stable tags and includes changes from betas", () => {
  const { args, notes } = generateRelease("v1.1.0", cwd)
  expect(args).toEqual([
    "release",
    "create",
    "v1.1.0",
    "--verify-tag",
    "--title",
    "v1.1.0",
    "--notes-file",
    "-",
  ])
  expect(notes).toContain("**Breaking** **models**: change model name (#13)")
  expect(notes).toContain("both clients")
  expect(notes).toContain("gateway retry")
  expect(notes).toContain("Contributor")
  expect(notes).toMatch(/\/commit\/[a-f0-9]{40}/u)
  expect(notes).not.toMatch(
    /old gateway|mobile UI|share sessions|phone layout|installation steps|bump version|release copilot-remote/u,
  )
})

test("Remote selects scoped and path-based changes and never takes Latest", () => {
  const { args, notes } = generateRelease("remote-v0.2.0", cwd)
  expect(args).toContain("Copilot Remote v0.2.0")
  expect(args).toContain("--latest=false")
  expect(args).not.toContain("--prerelease")
  expect(notes).toContain("share sessions (#12)")
  expect(notes).toContain("phone layout")
  expect(notes).toContain("both clients")
  expect(notes).toContain("installation steps")
  expect(notes).toContain("bun install -g @jeffreycao/copilot-remote@0.2.0")
  expect(notes.indexOf("🚀 Features")).toBeLessThan(
    notes.indexOf("🐞 Bug Fixes"),
  )
  expect(notes).not.toMatch(
    /mobile UI|gateway|model name|bump version|release copilot-remote/u,
  )
})

test("prereleases use the preceding beta in the same series", () => {
  const { args, notes } = generateRelease("remote-v0.2.0-beta.2", cwd)
  expect(args).toContain("--prerelease")
  expect(args).toContain("--latest=false")
  expect(notes).toContain("installation steps")
  expect(notes).not.toContain("phone layout")
  const main = generateRelease("v1.1.0-beta.1", cwd)
  expect(main.args).toContain("--prerelease")
  expect(main.args).toContain("--latest=false")
  expect(main.notes).not.toContain("old gateway")
})

test("handles first and empty releases, and rejects invalid refs", () => {
  const first = generateRelease("remote-v0.1.0", cwd)
  expect(first.notes).toContain("first mobile UI")
  expect(first.notes).not.toContain("old gateway")
  expect(generateRelease("v1.1.1", cwd).notes).toContain(
    "No product-specific changes",
  )
  expect(() => generateRelease("v1.0.0..HEAD", cwd)).toThrow(
    "Invalid release tag",
  )
})

test("publishes via stdin only once and surfaces creation failures", () => {
  const release = generateRelease("remote-v0.2.0", cwd)
  const gh = mock(
    (_args: string[], _input?: string) => true,
  ).mockReturnValueOnce(false)
  publishRelease(release, gh)
  publishRelease(release, gh)
  const view = ["release", "view", release.tag]
  expect(gh.mock.calls).toEqual([[view], [release.args, release.notes], [view]])
  expect(() => publishRelease(release, () => false)).toThrow("Failed to create")
})

test("both workflows check out history and publish notes for their own tag", async () => {
  for (const suffix of ["", "-remote"]) {
    const workflow = Bun.YAML.parse(
      await Bun.file(
        new URL(`../.github/workflows/release${suffix}.yml`, import.meta.url),
      ).text(),
    ) as {
      on: { push: { tags: string[] } }
      jobs: Record<
        string,
        {
          needs?: string
          permissions?: Record<string, string>
          steps: Array<{ run?: string; with?: Record<string, number> }>
        }
      >
    }
    expect(workflow.on.push.tags).toEqual([suffix ? "remote-v*" : "v*"])
    const job = workflow.jobs.release
    expect(job.steps[0].with?.["fetch-depth"]).toBe(0)
    expect(
      job.steps.some(
        (step) =>
          step.run
          === 'bun scripts/generate-release-notes.ts "$GITHUB_REF_NAME" --publish',
      ),
    ).toBe(true)
    if (suffix) {
      expect(job.needs).toBe("publish")
      expect(job.permissions).toEqual({ contents: "write" })
      expect(workflow.jobs.publish.permissions).toEqual({ "id-token": "write" })
    }
  }
})

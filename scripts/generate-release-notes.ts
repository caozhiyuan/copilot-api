// Preview with bun scripts/generate-release-notes.ts <tag>. Only CI passes --publish.
import { execFileSync, spawnSync } from "node:child_process"

import { types } from "../.config/changelogithub.json"

const versionTag = /^(remote-)?v(\d+\.\d+\.\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/u

function belongsToRelease(
  remote: boolean,
  scope: string | undefined,
  paths: string[],
) {
  if (scope) return remote === (scope === "remote")
  const touchesRemote = paths.some(
    (path) =>
      path.startsWith("packages/remote/")
      || path === ".github/workflows/release-remote.yml",
  )
  if (remote) return touchesRemote
  // An unscoped change to both products belongs in both logs. Shared CI,
  // lockfile and root README updates alone don't make it a gateway change.
  return (
    !touchesRemote
    || paths.some((path) =>
      /^(?:src|desktop|website|plugin|packages\/(?:core|runtime|cluster))\//u.test(
        path,
      ),
    )
  )
}

function formatChanges(log: string, remote: boolean, repo: string) {
  const groups = new Map<string, string[]>()
  for (const entry of log.split("\0").slice(1)) {
    const [sha, author, subject, ...paths] = entry.split("\n")
    if (/^chore: (?:bump version to |release copilot-remote )/u.test(subject))
      continue
    const match = /^(\w+)(?:\(([^)]+)\))?(!)?:\s+(.+)$/u.exec(subject)
    if (!match) continue
    const [, type, scope, breaking, description] = match
    if (!belongsToRelease(remote, scope, paths)) continue
    const prefix = scope && !remote ? `**${scope}**: ` : ""
    const warning = breaking ? "**Breaking** " : ""
    const link = `[${sha.slice(0, 7)}](${repo}/commit/${sha})`
    const lines = groups.get(type) ?? []
    lines.push(`- ${warning}${prefix}${description} — ${author} (${link})`)
    groups.set(type, lines)
  }

  const sections: string[] = []
  for (const [type, { title }] of Object.entries(types)) {
    const lines = groups.get(type)
    if (lines) sections.push(`### ${title}\n\n${lines.join("\n")}`)
  }
  return sections.join("\n\n") || "No product-specific changes in this release."
}

export function generateRelease(tag: string, cwd = process.cwd()) {
  const version = versionTag.exec(tag)
  if (!version) throw new Error(`Invalid release tag: ${tag}`)
  const remote = Boolean(version[1])
  const prerelease = Boolean(version[3])
  const prefix = remote ? "remote-v" : "v"
  const ref = "refs/tags/" + tag
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    })
  if (git("rev-parse", "--is-shallow-repository").trim() === "true")
    throw new Error("Release notes require full history (fetch-depth: 0)")

  // Follow the release branch, ignoring tags on merged side branches.
  // Stable releases summarize the entire cycle, including its prereleases.
  const previous = git(
    "log",
    "--first-parent",
    "--decorate=short",
    "--format=%D",
    `--decorate-refs=refs/tags/${prefix}[0-9]*`,
    ref,
    "--",
  )
    .split("\n")
    .slice(1)
    .flatMap((line) => line.split(", "))
    .map((label) => label.replace(/^tag: /u, ""))
    .find((name) => {
      const candidate = versionTag.exec(name)
      return (
        candidate
        && (!candidate[3] || (prerelease && candidate[2] === version[2]))
      )
    })
  const range = previous ? `refs/tags/${previous}..${ref}` : ref
  const log = git(
    "log",
    "--no-merges",
    "--no-renames",
    "--name-only",
    "--format=%x00%H%n%an%n%s",
    range,
    "--",
  )
  const repo =
    "https://github.com/"
    + (process.env.GITHUB_REPOSITORY ?? "caozhiyuan/copilot-api")
  let notes = formatChanges(log, remote, repo)
  if (remote) {
    notes += `\n\n### Installation\n\n\`bun install -g @jeffreycao/copilot-remote@${tag.slice(prefix.length)}\``
  }
  const title = remote ? `Copilot Remote ${tag.slice("remote-".length)}` : tag
  const args = [
    "release",
    "create",
    tag,
    "--verify-tag",
    "--title",
    title,
    "--notes-file",
    "-",
  ]
  if (prerelease) args.push("--prerelease")
  if (remote || prerelease) args.push("--latest=false")
  return { tag, notes, args }
}

function runGh(args: string[], input?: string) {
  const result = spawnSync("gh", args, {
    input,
    stdio: input ? ["pipe", "inherit", "inherit"] : "ignore",
  })
  if (result.error) throw result.error
  return result.status === 0
}

export function publishRelease(
  { tag, notes, args }: ReturnType<typeof generateRelease>,
  gh = runGh,
) {
  if (gh(["release", "view", tag])) {
    console.log(`Keeping existing release ${tag}`)
    return
  }
  if (!gh(args, notes)) throw new Error(`Failed to create release ${tag}`)
}

if (import.meta.main) {
  const [tag, action] = process.argv.slice(2)
  const release = generateRelease(tag)
  if (action === "--publish") publishRelease(release)
  else console.log(release.notes)
}

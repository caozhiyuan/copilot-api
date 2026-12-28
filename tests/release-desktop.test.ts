import { expect, mock, test } from "bun:test"

import { retryMacRunner } from "../scripts/retry-desktop-mac"

const workflow = Bun.YAML.parse(
  await Bun.file(
    new URL("../.github/workflows/release-desktop.yml", import.meta.url),
  ).text(),
) as {
  jobs: Record<
    string,
    {
      name: string
      needs?: string
      outputs?: Record<string, string>
      env?: Record<string, string>
      steps: Array<{
        id?: string
        uses?: string
        with?: Record<string, string>
      }>
    }
  >
}

for (const platform of ["mac-arm64", "win", "linux-x64"]) {
  test(`${platform} publishes only its own build without waiting for other platforms`, () => {
    const build = workflow.jobs[`build-${platform}`]
    const upload = workflow.jobs[`upload-${platform}`]
    expect(upload.needs).toBe(`build-${platform}`)
    expect(build.steps.find((step) => step.id === "package")?.uses).toStartWith(
      "actions/upload-artifact@",
    )
    expect(build.outputs?.artifact_id).toBe(
      "${{ steps.package.outputs.artifact-id }}",
    )
    expect(upload.env?.ARTIFACT_ID).toBe(
      `\${{ needs.build-${platform}.outputs.artifact_id }}`,
    )
    const download = upload.steps.find((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    )
    expect(download?.with?.["artifact-ids"]).toBe("${{ env.ARTIFACT_ID }}")
  })
}

const run = { id: 42, run_attempt: 2 }
const mac = {
  id: 123,
  name: workflow.jobs["build-mac-arm64"].name,
  conclusion: "cancelled",
  runner_id: 0,
  steps: [],
}
const missed = {
  annotation_level: "failure",
  message:
    "The job was not acquired by Runner of type hosted even after multiple attempts",
}

function fakeGh(...responses: Array<unknown>) {
  return mock((_args: Array<string>) => JSON.stringify(responses.shift()))
}

test("a runner allocation failure retries only the Mac job", () => {
  const gh = fakeGh(
    { jobs: [{ ...mac, name: "Build Windows" }, mac] },
    [missed],
    { ...run, status: "completed" },
  )
  retryMacRunner(run, gh)
  const repo = "repos/{owner}/{repo}"
  expect(gh.mock.calls.map(([args]) => args)).toEqual([
    ["api", `${repo}/actions/runs/42/attempts/2/jobs`],
    ["api", `${repo}/check-runs/123/annotations`],
    ["api", `${repo}/actions/runs/42`],
    ["api", "--method", "POST", `${repo}/actions/jobs/123/rerun`],
  ])
})

test("stop after two retries", () => {
  const gh = fakeGh()
  retryMacRunner({ ...run, run_attempt: 3 }, gh)
  expect(gh).not.toHaveBeenCalled()
})

test("a build failure or a job that started cannot trigger a retry", () => {
  for (const changes of [
    { conclusion: "failure" },
    { runner_id: 1 },
    { steps: [{}] },
    { name: "Build Windows" },
  ]) {
    const gh = fakeGh({ jobs: [{ ...mac, ...changes }] })
    retryMacRunner(run, gh)
    expect(gh).toHaveBeenCalledTimes(1)
  }
})

test("a manual cancellation with a capacity notice stays cancelled", () => {
  const gh = fakeGh({ jobs: [mac] }, [
    {
      annotation_level: "failure",
      message: "The run was canceled by @user.",
    },
    { annotation_level: "notice", message: "Due to capacity constraints..." },
  ])
  retryMacRunner(run, gh)
  expect(gh).toHaveBeenCalledTimes(2)
})

test("a newer attempt prevents a stale retry", () => {
  const gh = fakeGh({ jobs: [mac] }, [missed], {
    run_attempt: 3,
    status: "completed",
  })
  retryMacRunner(run, gh)
  expect(gh).toHaveBeenCalledTimes(3)
})

import { execFileSync } from "node:child_process"

interface Run {
  id: number
  run_attempt: number
}

interface Job {
  id: number
  name: string
  conclusion: string
  runner_id: number | null
  steps: Array<unknown>
}

interface Annotation {
  annotation_level: string
  message: string
}

export function retryMacRunner(run: Run, gh: (args: Array<string>) => string) {
  if (run.run_attempt >= 3) return

  const repo = "repos/{owner}/{repo}"
  const get = (endpoint: string): unknown => JSON.parse(gh(["api", endpoint]))
  const path = `${repo}/actions/runs/${run.id}`
  const { jobs } = get(`${path}/attempts/${run.run_attempt}/jobs`) as {
    jobs: Array<Job>
  }
  const mac = jobs.find((job) => job.name === "Build macOS (Apple Silicon)")
  if (mac?.conclusion !== "cancelled" || mac.runner_id || mac.steps.length)
    return

  // The general capacity notice also appears on manually cancelled jobs.
  const annotations = get(
    `${repo}/check-runs/${mac.id}/annotations`,
  ) as Array<Annotation>
  const missedRunner = annotations.some(
    (item) =>
      item.annotation_level === "failure"
      && item.message.includes(
        "The job was not acquired by Runner of type hosted",
      ),
  )
  if (!missedRunner) return

  // A manual re-run may already have superseded this event.
  const latest = get(path) as Run & { status: string }
  if (latest.run_attempt !== run.run_attempt || latest.status !== "completed")
    return

  gh(["api", "--method", "POST", `${repo}/actions/jobs/${mac.id}/rerun`])
}

if (import.meta.main) {
  const event = (await Bun.file(process.env.GITHUB_EVENT_PATH!).json()) as {
    workflow_run: Run
  }
  retryMacRunner(event.workflow_run, (args) =>
    execFileSync("gh", args, { encoding: "utf8" }),
  )
}

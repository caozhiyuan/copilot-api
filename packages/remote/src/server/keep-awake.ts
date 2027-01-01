import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { win32 } from "node:path"

const READY = "COPILOT_REMOTE_AWAKE"

// Keep all power calls on one Windows thread. Only the blocking EOF read moves off it.
const WINDOWS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
public static class RemoteAwake {
    private const uint Continuous = 0x80000000;
    private const uint SystemRequired = 0x00000001;
    [DllImport("kernel32.dll")]
    private static extern uint SetThreadExecutionState(uint flags);
    private static void Request() {
        if (SetThreadExecutionState(Continuous | SystemRequired) == 0)
            throw new InvalidOperationException("Keep-awake request rejected");
    }
    public static void Hold() {
        var eof = Task.Run(() => Console.In.ReadToEnd());
        Request();
        try {
            Console.WriteLine("COPILOT_REMOTE_AWAKE");
            Console.Out.Flush();
            // A manual sleep can clear the request while this helper survives.
            while (!eof.Wait(TimeSpan.FromSeconds(30)))
                Request();
        } finally {
            SetThreadExecutionState(Continuous);
        }
    }
}
'@
[RemoteAwake]::Hold()`

type Options = {
  platform?: NodeJS.Platform
  spawnHelper?: (
    command: string,
    args: string[],
  ) => ChildProcessWithoutNullStreams
  log?: Pick<Console, "info" | "warn">
  startupTimeoutMs?: number
  releaseTimeoutMs?: number
}

const noop = async () => {}

function launchFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  switch (code) {
    case "ENOENT":
      return "helper not found (ENOENT)"
    case "EACCES":
    case "EPERM":
      return "helper permission denied (" + code + ")"
    default:
      return "helper launch failed"
  }
}

function helper(platform: NodeJS.Platform): [string, string[]] | null {
  switch (platform) {
    case "win32":
      return [
        win32.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          WINDOWS_SCRIPT,
        ],
      ]
    case "darwin":
      return ["/usr/bin/caffeinate", ["-i", "-w", String(process.pid)]]
    case "linux":
      return [
        "systemd-inhibit",
        [
          "--what=idle",
          "--mode=block",
          "--who=Copilot Remote",
          "--why=Remote coding session",
          "/bin/sh",
          "-c",
          "printf 'COPILOT_REMOTE_AWAKE\\n'; exec cat >/dev/null",
        ],
      ]
    default:
      return null
  }
}

/** Best-effort, process-scoped idle inhibitor. Never changes power settings. */
export async function keepAwake({
  platform = process.platform,
  spawnHelper = (command, args) =>
    spawn(command, args, { windowsHide: true, shell: false, stdio: "pipe" }),
  log = console,
  startupTimeoutMs = 5000,
  releaseTimeoutMs = 1000,
}: Options = {}): Promise<() => Promise<void>> {
  const command = helper(platform)
  const warn = (reason: string) =>
    log.warn(
      "Keep-awake unavailable; Remote will continue without preventing idle sleep. "
        + reason,
    )
  if (!command) {
    warn("Unsupported platform.")
    return noop
  }

  let child: ChildProcessWithoutNullStreams
  try {
    child = spawnHelper(...command)
  } catch (error) {
    warn(launchFailure(error))
    return noop
  }
  let active = false
  let releasing = false
  let exited = false
  let resolveExit: () => void = () => {}
  const exit = new Promise<void>((resolve) => {
    resolveExit = resolve
  })
  let resolveReady: (ready: boolean) => void = () => {}
  const ready = new Promise<boolean>((resolve) => {
    resolveReady = resolve
  })
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  let failureReason = "Helper startup timed out."
  const finish = (reason: string) => {
    if (exited) return
    exited = true
    failureReason = reason
    resolveExit()
    resolveReady(false)
    if (active && !releasing) {
      active = false
      warn("Helper exited unexpectedly. " + reason)
    }
  }
  child.on("error", (error) => finish(launchFailure(error)))
  child.on("exit", (code) =>
    finish(
      code === null ? "Helper terminated." : `Helper exited (code ${code}).`,
    ),
  )
  // Avoid a broken-pipe error on concurrent helper exit/release.
  child.stdin.on("error", () => {})
  child.stderr.resume()
  let output = ""
  child.stdout.on("data", (chunk: Buffer) => {
    if (platform === "darwin" || active || output.length > 256) return
    output += chunk.toString().slice(0, 257 - output.length)
    // C# writes CRLF on Windows; never log arbitrary helper output.
    if (output.split(/\r?\n/).slice(0, -1).includes(READY)) resolveReady(true)
  })

  if (platform === "darwin") {
    // caffeinate exposes no readiness protocol. Detect spawn/early exits only.
    child.on("spawn", () => {
      readyTimer = setTimeout(() => resolveReady(!exited), 200)
    })
  }

  const waitForExit = async () => {
    if (exited) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        exit.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), releaseTimeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const kill = (signal?: NodeJS.Signals) => {
    try {
      child.kill(signal)
    } catch {
      // A helper that already exited may reject a concurrent kill.
    }
  }
  let releasePromise: Promise<void> | undefined
  const release = () =>
    (releasePromise ??= (async () => {
      releasing = true
      active = false
      // Windows/Linux wait for EOF so the native child releases naturally even
      // if Remote crashes. macOS watches the parent PID, but explicit shutdown
      // releases the assertion immediately.
      child.stdin.end()
      if (platform === "darwin" && !exited) kill()
      if (!(await waitForExit())) {
        kill("SIGKILL")
        await waitForExit()
      }
      // Never hold Remote open if an OS helper cannot be reaped.
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
    })())

  let timeout: ReturnType<typeof setTimeout> | undefined
  const acquired = await Promise.race([
    ready,
    new Promise<boolean>((resolve) => {
      timeout = setTimeout(() => resolve(false), startupTimeoutMs)
    }),
  ])
  if (timeout) clearTimeout(timeout)
  if (readyTimer) clearTimeout(readyTimer)
  if (!acquired || exited) {
    const reason = failureReason
    await release()
    warn(reason)
    return noop
  }
  active = true
  log.info("Keep-awake enabled while Remote runs (idle sleep only).")
  return release
}

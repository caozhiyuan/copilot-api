import { expect, test } from "bun:test"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { keepAwake } from "../src/server/keep-awake"

function fixture(script: string) {
  const infos: string[] = []
  const warnings: string[] = []
  const calls: { command: string; args: string[] }[] = []
  let child: ChildProcessWithoutNullStreams | undefined
  const spawnHelper = (command: string, args: string[]) => {
    calls.push({ command, args })
    child = spawn(process.execPath, ["-e", script], { stdio: "pipe" })
    return child
  }
  return {
    calls,
    infos,
    warnings,
    child: () => child!,
    options: {
      spawnHelper,
      log: {
        info: (message: string) => infos.push(message),
        warn: (message: string) => warnings.push(message),
      },
      startupTimeoutMs: 1000,
      releaseTimeoutMs: 100,
    },
  }
}

const ready = 'console.log("COPILOT_REMOTE_AWAKE"); process.stdin.resume()'

test("Linux requests idle-only inhibitor and releases by EOF exactly once", async () => {
  const f = fixture(ready)
  const release = await keepAwake({ ...f.options, platform: "linux" })
  try {
    expect(f.calls).toEqual([
      {
        command: "systemd-inhibit",
        args: [
          "--what=idle",
          "--mode=block",
          "--who=Copilot Remote",
          "--why=Remote coding session",
          "/bin/sh",
          "-c",
          "printf 'COPILOT_REMOTE_AWAKE\\n'; exec cat >/dev/null",
        ],
      },
    ])
    expect(f.infos).toHaveLength(1)
    expect(f.warnings).toEqual([])
  } finally {
    await Promise.all([release(), release()])
  }
  expect(f.child().exitCode).toBe(0)
  expect(f.warnings).toEqual([])
})

test("Windows holds SYSTEM_REQUIRED on one thread and resets on EOF", async () => {
  const f = fixture(
    'process.stdout.write("COPILOT_REMOTE_"); setTimeout(() => { process.stdout.write("AWAKE\\r\\n"); process.stdin.resume() }, 30)',
  )
  const release = await keepAwake({ ...f.options, platform: "win32" })
  try {
    expect(f.calls[0]?.command).toEndWith("powershell.exe")
    expect(f.calls[0]?.args.slice(0, 4)).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
    ])
    const script = f.calls[0]?.args[4] ?? ""
    expect(script).toContain("0x80000000")
    expect(script).toContain("0x00000001")
    expect(script).toContain(
      "SetThreadExecutionState(Continuous | SystemRequired)",
    )
    expect(script).toContain("Task.Run(() => Console.In.ReadToEnd())")
    expect(script).toMatch(
      /while \(!eof\.Wait\(TimeSpan\.FromSeconds\(30\)\)\)\s+Request\(\);/,
    )
    expect(script).toContain("finally")
    expect(script).toContain("SetThreadExecutionState(Continuous)")
    expect(script).not.toContain("ExecutionPolicy")
    expect(f.infos).toHaveLength(1)
  } finally {
    await release()
  }
  expect(f.child().exitCode).toBe(0)
})

test.skipIf(process.platform !== "win32")(
  "Windows renews lost requests until EOF",
  async () => {
    let child!: ChildProcessWithoutNullStreams
    const renewed = Promise.withResolvers<void>()
    let output = ""
    const release = await keepAwake({
      spawnHelper(command, args) {
        // Clear the real thread request after each acquisition to simulate sleep.
        // Windows returns the previous flags, so each 1 confirms a new request.
        const script = args[4]
          .replace("FromSeconds(30)", "FromMilliseconds(50)")
          .replaceAll(
            "Request();",
            "{ Request(); Console.WriteLine(SetThreadExecutionState(Continuous) & SystemRequired); }",
          )
        child = spawn(command, [...args.slice(0, 4), script], {
          windowsHide: true,
          stdio: "pipe",
        })
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString()
          if (output.split(/\r?\n/).filter((line) => line === "1").length >= 3)
            renewed.resolve()
        })
        return child
      },
    })
    try {
      await Promise.race([renewed.promise, Bun.sleep(2000)])
      expect(output.trim().split(/\r?\n/).slice(0, 4)).toEqual([
        "1",
        "COPILOT_REMOTE_AWAKE",
        "1",
        "1",
      ])
    } finally {
      await release()
    }
    expect(child.exitCode).toBe(0)
  },
  10000,
)

test("macOS process-scoped idle assertion uses -i and the parent PID", async () => {
  const f = fixture("setInterval(() => {}, 1000)")
  const release = await keepAwake({ ...f.options, platform: "darwin" })
  try {
    expect(f.calls).toEqual([
      {
        command: "/usr/bin/caffeinate",
        args: ["-i", "-w", String(process.pid)],
      },
    ])
    expect(f.infos).toHaveLength(1)
    expect(f.warnings).toEqual([])
  } finally {
    await release()
  }
  expect(f.child().signalCode).not.toBeNull()
})

test("unsupported platform and rejected helper acquisition are nonfatal", async () => {
  const unsupported = fixture(ready)
  const noop = await keepAwake({ ...unsupported.options, platform: "freebsd" })
  await noop()
  expect(unsupported.calls).toEqual([])
  expect(unsupported.warnings).toHaveLength(1)
  expect(unsupported.warnings[0]).toContain("Unsupported platform")
  for (const platform of ["win32", "linux", "darwin"] as const) {
    const f = fixture('console.error("PRIVATE_DIAGNOSTIC"); process.exit(1)')
    const release = await keepAwake({ ...f.options, platform })
    await release()
    expect(f.infos).toEqual([])
    expect(f.warnings).toHaveLength(1)
    expect(f.warnings.join()).not.toContain("PRIVATE_DIAGNOSTIC")
    expect(f.warnings[0]).toContain("exited (code 1)")
    expect(f.child().exitCode).toBe(1)
  }
})

test("missing helper and startup timeout do not hang", async () => {
  const f = fixture(ready)
  const release = await keepAwake({
    ...f.options,
    platform: "linux",
    spawnHelper: () =>
      spawn("/nonexistent/copilot-remote-helper", [], { stdio: "pipe" }),
  })
  await release()
  expect(f.warnings).toHaveLength(1)
  expect(f.warnings[0]).toContain("ENOENT")
  expect(f.infos).toEqual([])
  const slow = fixture("setInterval(() => {}, 1000)")
  const timeout = await keepAwake({
    ...slow.options,
    platform: "linux",
    startupTimeoutMs: 50,
  })
  await timeout()
  expect(slow.warnings).toHaveLength(1)
  expect(slow.warnings[0]).toContain("startup timed out")
  expect(slow.infos).toEqual([])
  expect(slow.child().signalCode).not.toBeNull()
})

test("unexpected helper exit after READY warns without affecting Remote", async () => {
  const f = fixture(ready)
  const release = await keepAwake({ ...f.options, platform: "linux" })
  try {
    const exit = new Promise<void>((resolve) =>
      f.child().once("exit", () => resolve()),
    )
    f.child().kill("SIGKILL")
    await exit
    expect(f.infos).toHaveLength(1)
    expect(f.warnings).toHaveLength(1)
    expect(f.warnings[0]).toContain("exited unexpectedly")
  } finally {
    await release()
  }
  expect(f.warnings).toHaveLength(1)
})

test("launch permission denial logs a safe reason and leaves Remote running", async () => {
  const f = fixture(ready)
  const release = await keepAwake({
    ...f.options,
    platform: "win32",
    spawnHelper: () => {
      throw Object.assign(new Error("PRIVATE_PATH"), { code: "EACCES" })
    },
  })
  await release()
  expect(f.warnings[0]).toContain("permission denied (EACCES)")
  expect(f.warnings[0]).not.toContain("PRIVATE_PATH")
  expect(f.infos).toEqual([])
})

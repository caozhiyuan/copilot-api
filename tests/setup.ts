import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Run SQLite usage operations in-process during tests to avoid spawning and
// terminating a worker thread for every test case. Dedicated worker tests can
// override this env var to "0" to exercise the real worker_threads transport.
process.env.COPILOT_API_SQLITE_INLINE ??= "1"

// Keep logs and SQLite usage in the test application's temporary directory.
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-tests-"))
const logDir = path.join(testDir, "logs")
fs.mkdirSync(logDir)
process.env.COPILOT_API_HOME = testDir
delete process.env.COPILOT_API_SQLITE_DB_PATH
process.env.COPILOT_API_LOG_DIR = logDir
process.once("exit", () => {
  try {
    fs.rmSync(testDir, { recursive: true, force: true })
  } catch {
    // Ignore best-effort temp cleanup failures on exit.
  }
})

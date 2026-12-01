import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Run SQLite usage operations in-process during tests to avoid spawning and
// terminating a worker thread for every test case. Dedicated worker tests can
// override this env var to "0" to exercise the real worker_threads transport.
process.env.COPILOT_API_SQLITE_INLINE ??= "1"

// Redirect handler file logs to a throwaway directory so test runs never
// write into the real application log directory.
if (!process.env.COPILOT_API_LOG_DIR) {
  const logDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-api-test-logs-"),
  )
  process.env.COPILOT_API_LOG_DIR = logDir
  process.once("exit", () => {
    try {
      fs.rmSync(logDir, { recursive: true, force: true })
    } catch {
      // Ignore best-effort temp cleanup failures on exit.
    }
  })
}

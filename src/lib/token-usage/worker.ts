import { parentPort } from "node:worker_threads"

import { createConfiguredUsageWorker } from "./configured-operations"
import type {
  UsageOperation,
  UsageWorkerRequest,
  UsageWorkerResponse,
} from "./worker-client"

if (!parentPort) throw new Error("SQLite usage worker requires a parent port")

const port = parentPort
const worker = createConfiguredUsageWorker()

port.on(
  "message",
  async <Name extends UsageOperation>(request: UsageWorkerRequest<Name>) => {
    let response: UsageWorkerResponse<Name>
    try {
      response = {
        id: request.id,
        ok: true,
        value: await worker.execute(request.operation, ...request.args),
      }
    } catch (error) {
      response = {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    port.postMessage(response)
  },
)

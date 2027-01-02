import type { ChildProcessWithoutNullStreams } from "node:child_process"
import type { Socket } from "node:net"
import { Duplex } from "node:stream"
// Bun's built-in "undici" shim ignores the dispatcher and would dial TCP.
import { Client, WebSocket } from "undici/index.js"

export function connectDaemonProxy(
  proxy: ChildProcessWithoutNullStreams,
  maxPayloadSize: number,
  unavailable: string,
  failed: (message: string) => void,
) {
  // The native proxy owns same-user socket discovery on each OS. Its pipes
  // carry the HTTP Upgrade and WebSocket bytes. These URLs only set Host.
  const dispatcher = new Client("http://localhost", {
    // For an HTTP/1 upgrade undici only uses the duplex stream interface.
    connect: (_options, done) =>
      queueMicrotask(() =>
        done(
          null,
          Duplex.from({
            readable: proxy.stdout,
            writable: proxy.stdin,
          }) as Socket,
        ),
      ),
    webSocket: { maxPayloadSize },
  })
  const socket = new WebSocket("ws://localhost/", { dispatcher })
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const fail = () => {
    reject(new Error(unavailable))
    failed(unavailable)
  }
  const timeout = setTimeout(fail, 6000)
  socket.addEventListener(
    "open",
    () => {
      clearTimeout(timeout)
      resolve()
    },
    { once: true },
  )
  socket.addEventListener("error", fail, { once: true })
  socket.addEventListener("close", fail, { once: true })
  proxy.once("close", () => {
    clearTimeout(timeout)
    void dispatcher.destroy().catch(() => {})
    fail()
  })
  return { socket, ready: promise }
}

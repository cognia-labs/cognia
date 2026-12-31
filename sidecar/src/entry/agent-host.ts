import "../platform/net/install-fetch-interceptor.ts"
import { isMainThread } from "node:worker_threads"
import { isMainModule } from "../shared/main-module.ts"
import { sweepAbandonedTempDirs } from "../platform/fs/temp-dirs.ts"
import { shutdownTelemetry } from "../platform/telemetry/index.ts"
import { createAgentHost, loadConfiguredEngines } from "../host/index.ts"
export * from "../host/index.ts"

let host: ReturnType<typeof createAgentHost> | undefined
let shutdown: Promise<unknown> | undefined
const shutdownHostTelemetry = () => (shutdown ??= shutdownTelemetry())
function defaultHost() {
  if (!host) {
    host = createAgentHost({ shutdownHostTelemetry })
  }
  return host
}
// Observers are a public test seam and never initialize a runtime on import.
export const emitObservers = new Set<(payload: unknown) => void>()
function observeHost() {
  const current = defaultHost()
  current.emitObservers.add(forwardObservers)
  return current
}
function forwardObservers(payload: unknown) {
  for (const observe of emitObservers) {
    try {
      observe(payload)
    } catch {
      /* Observers cannot break the wire. */
    }
  }
}
export function emitForTests(payload: unknown) {
  observeHost().emitForTests(payload)
}
// Telemetry is not started here: the host configures it with a process-level
// `telemetry` message once the read loop runs (see host/router.ts).
export function startAgentHost() {
  void loadConfiguredEngines().then(
    () => {
      observeHost().startAgentHost()
      // After the engines, which name the directories they create.
      void sweepAbandonedTempDirs()
    },
    (error: unknown) => {
      console.error(error)
      process.exit(1)
    }
  )
}
export async function smoke() {
  await loadConfiguredEngines()
  return observeHost().smoke()
}
export function runAgentHostEntry(url: string) {
  // In a single-file sidecar, worker threads load this same entry module.
  if (!isMainThread) return
  const isEntry = process.env.COGNIA_ROLE === "sidecar" || isMainModule(url)
  if (!isEntry) return
  if (process.argv.includes("--smoke")) {
    void smoke().catch((error: unknown) => {
      console.error(error)
      process.exit(1)
    })
  } else startAgentHost()
}

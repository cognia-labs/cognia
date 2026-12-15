// Run the controlled workload inside the sidecar. Only measurements and
// graph snapshots cross the process boundary to the benchmark driver.
import { createHash } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs/promises"
import path from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import type { Worker } from "node:worker_threads"
import { createIndexService, type IndexService } from "../src/services/code-graph/index-service.ts"
import { stableStringify } from "../src/shared/stable-stringify.ts"

function graphSignature(service: IndexService) {
  const normalize = <T>(value: T): T =>
    JSON.parse(JSON.stringify(value), (key, item) =>
      ["updated_at", "indexed_at", "modified_at", "root"].includes(key) ? undefined : item
    )
  const files = service
    .files()
    .map(normalize)
    .sort((a, b) => a.path.localeCompare(b.path))
  const queries = Object.fromEntries(
    ["create", "parse", "render", "get", "main", "test", "benchmarkIncremental"].map((query) => [
      query,
      service.search(query, { limit: 50 }).map(normalize),
    ])
  )
  const status = service.status()
  const snapshot = stableStringify({
    files,
    queries,
    status: {
      fileCount: status.fileCount,
      nodeCount: status.nodeCount,
      edgeCount: status.edgeCount,
      unresolvedCount: status.unresolvedCount,
      languages: status.languages,
      binding: status.binding,
    },
  })
  return {
    snapshot,
    hash: createHash("sha256").update(snapshot).digest("hex"),
    status: normalize(status),
  }
}

async function childMain(workspace: string) {
  let clock = 1_000_000
  let workerStarts = 0,
    liveWorkers = 0,
    maxLiveWorkers = 0,
    workerErrors = 0
  const extraction = { worker: 0, serial: 0, fallback: 0 }
  const observeWorker = (worker: Worker) => {
    workerStarts++
    liveWorkers++
    maxLiveWorkers = Math.max(maxLiveWorkers, liveWorkers)
    worker.on("exit", () => liveWorkers--)
    worker.on("error", () => workerErrors++)
  }
  process.on("worker", observeWorker)
  const service = createIndexService({
    root: workspace,
    watch: false,
    now: () => clock,
    fileOrder: "lexical",
    onExtraction: (event) => extraction[event]++,
  })
  let active: number[] | null = null
  let previous = performance.now()
  const heartbeat = setInterval(() => {
    const now = performance.now(),
      lag = Math.max(0, now - previous - 5)
    previous = now
    if (active) active.push(lag)
  }, 5)
  const phases: object[] = []
  const measure = async (name: string, action: () => Promise<number | void>) => {
    await pause(20)
    active = []
    process.stdout.write(JSON.stringify({ type: "phase", name }) + "\n")
    const started = performance.now()
    const changed = await action()
    const elapsedMs = performance.now() - started
    await pause(12) // flush the final blocked timer without charging elapsed
    const lags = active
    active = null
    const { snapshot, ...signature } = graphSignature(service)
    await fs.writeFile(path.join(workspace, "..", `${name}-graph.json`), snapshot)
    const phase = {
      name,
      elapsedMs,
      changed: changed ?? null,
      maxTimerLagMs: Math.max(0, ...lags),
      over16Ms: lags.reduce((sum, lag) => sum + Math.max(0, lag - 16), 0),
      signature,
    }
    phases.push(phase)
    process.stdout.write(JSON.stringify({ type: "phase_end", ...phase }) + "\n")
  }
  try {
    await measure("cold", () => service.ensureIndexed())
    clock += 5000
    await measure("unchanged", () => service.syncStale())
    const files = service
      .files()
      .map((f) => f.path)
      .filter((p) => p.endsWith(".ts"))
      .sort()
      .slice(0, 24)
    for (const [i, rel] of files.entries())
      await fs.appendFile(
        path.join(workspace, rel),
        `\nexport function benchmarkIncremental${i}() { return ${i}; }\n`
      )
    await fs.writeFile(
      path.join(workspace, "benchmark-added.ts"),
      "export function benchmarkAdded() { return 42; }\n"
    )
    const removed = service
      .files()
      .map((f) => f.path)
      .sort()
      .find((file) => !files.includes(file))
    if (!removed) throw new Error("Index fixture has no file available for removal")
    await fs.unlink(path.join(workspace, removed))
    clock += 5000
    await measure("incremental", () => service.syncStale())
    await pause(1300) // retire idle worker pool before separately sampling idle RSS
    if (
      process.env.COGNIA_CODE_INDEX_WORKERS === "2" &&
      (!extraction.worker ||
        extraction.serial ||
        extraction.fallback ||
        workerErrors ||
        maxLiveWorkers !== 2 ||
        liveWorkers !== 0)
    )
      throw new Error(
        `worker measurement failed: ${JSON.stringify({ extraction, workerStarts, maxLiveWorkers, liveWorkers, workerErrors })}`
      )
    process.stdout.write(
      JSON.stringify({
        type: "result",
        phases,
        workerStarts,
        extraction,
        maxLiveWorkers,
        liveWorkers,
        workerErrors,
        identity: {
          node: process.versions.node,
          bun: process.versions.bun ?? null,
          executable: process.execPath,
        },
      }) + "\n"
    )
    process.stdin.resume()
    await once(process.stdin, "end")
  } finally {
    clearInterval(heartbeat)
    process.off("worker", observeWorker)
    service.dispose()
  }
}

if (import.meta.main) {
  const workspace = process.argv[2]
  if (!workspace) throw new Error("Missing benchmark workspace")
  await childMain(workspace)
}

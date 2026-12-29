// One code index, used the way a host uses it: in its own thread, watching its
// files, asked as an agent asks. `scripts/eval/benchmarks/code-index-workers.mjs`
// runs this program and samples its memory; only measurements cross to it.

import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { once } from "node:events"
import { setTimeout as pause } from "node:timers/promises"

import { createThreadedIndex } from "../src/services/code-graph/index-worker.ts"
import { createStore } from "../src/services/code-graph/store.ts"
import { stableStringify } from "../src/shared/stable-stringify.ts"
import { contents } from "./code-index.ts"

/** Longer than any build of the benchmark's files. */
const UNTIL_DONE_MS = 120_000
const EDITED_FILES = 24

/** What is in the index at `dbPath`, and its digest. */
function snapshotOf(dbPath: string): { snapshot: string; hash: string; files: string[] } {
  const store = createStore({ dbPath, reader: true })
  try {
    const snapshot = stableStringify(contents(store))
    return {
      snapshot,
      hash: createHash("sha256").update(snapshot).digest("hex"),
      files: store
        .allFiles()
        .map((file) => file.path)
        .sort(),
    }
  } finally {
    store.close()
  }
}

async function main(workspace: string, extractionWorkers: 0 | 2): Promise<void> {
  const root = await fs.realpath(workspace)
  const dbPath = path.join(root, ".cognia/codegraph.db")
  const report = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`)
  const extraction = { worker: 0, serial: 0, fallback: 0 }
  const threads: string[] = []
  const index = createThreadedIndex({
    root,
    watch: true,
    extractionWorkers,
    onExtraction: (event) => void (extraction[event] += 1),
    onThread: (placement) => void threads.push(placement),
  })

  // How long the thread that serves sessions is held up.
  let lags: number[] | null = null
  let previous = performance.now()
  const heartbeat = setInterval(() => {
    const now = performance.now()
    lags?.push(Math.max(0, now - previous - 5))
    previous = now
  }, 5)

  const phases: object[] = []
  let known: string[] = []
  async function measure(name: string, action: () => Promise<unknown>): Promise<void> {
    await pause(20)
    lags = []
    report({ type: "phase", name })
    const started = performance.now()
    await action()
    const elapsedMs = performance.now() - started
    // Lets a last late beat be counted, not charged to the elapsed time.
    await pause(12)
    const seen = lags
    lags = null
    const { snapshot, hash, files } = snapshotOf(dbPath)
    known = files
    await fs.writeFile(path.join(workspace, "..", `${name}-graph.json`), snapshot)
    const phase = {
      name,
      elapsedMs,
      maxTimerLagMs: Math.max(0, ...seen),
      over16Ms: seen.reduce((sum, lag) => sum + Math.max(0, lag - 16), 0),
      signature: { hash },
    }
    phases.push(phase)
    report({ type: "phase_end", ...phase })
  }
  const ask = async (query: string) =>
    (await index.search(query, { waitMs: UNTIL_DONE_MS })).hits.map((hit) => hit.node.name)

  try {
    await measure("cold", () => ask("parse"))
    await measure("unchanged", () => ask("parse"))

    const edited = known.filter((file) => file.endsWith(".ts")).slice(0, EDITED_FILES)
    const removed = known.find((file) => !edited.includes(file))
    if (!removed) throw new Error("the fixture has no file left to remove")
    for (const [at, file] of edited.entries())
      await fs.appendFile(
        path.join(root, file),
        `\nexport function benchmarkEdited${at}() { return ${at} }\n`
      )
    await fs.writeFile(
      path.join(root, "benchmark-added.ts"),
      "export function benchmarkAdded() {}\n"
    )
    await fs.unlink(path.join(root, removed))
    index.reportChanges(
      [...edited, removed, "benchmark-added.ts"].map((file) => path.join(root, file))
    )
    await measure("reported", async () => {
      const found = await ask("benchmarkAdded")
      if (found[0] !== "benchmarkAdded") throw new Error("a reported file is not in the answer")
    })

    // An editor the host knows nothing of: only the watcher tells.
    await pause(200)
    const file = path.join(root, "benchmark-added.ts")
    await measure("watched", async () => {
      await fs.writeFile(file, "export function benchmarkWatched() {}\n")
      const deadline = performance.now() + 20_000
      while (!(await ask("benchmarkWatched")).includes("benchmarkWatched")) {
        if (performance.now() > deadline) throw new Error("the watcher did not report a change")
        await pause(5)
      }
    })

    // Idle memory is sampled when the extraction threads have ended.
    await pause(1_300)
    report({
      type: "result",
      phases,
      extraction,
      threads,
      identity: {
        node: process.versions.node,
        bun: process.versions.bun ?? null,
        executable: process.execPath,
      },
    })
    process.stdin.resume()
    await once(process.stdin, "end")
  } finally {
    clearInterval(heartbeat)
    index.dispose()
  }
}

if (import.meta.main) {
  const [workspace, workers] = process.argv.slice(2)
  if (!workspace)
    throw new Error("usage: code-index-worker.ts <workspace> [extraction workers: 0|2]")
  await main(workspace, workers === "2" ? 2 : 0)
}

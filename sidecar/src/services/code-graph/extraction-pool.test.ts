import test from "node:test"
import assert from "node:assert/strict"
import { Worker } from "node:worker_threads"
import { once } from "node:events"
import { createExtractionPool } from "./extraction-pool.ts"
import { extractFile } from "./extractor.ts"

const sourceCases = [
  [
    "a.ts",
    "export class Base {}\nexport class A extends Base { run() { return other(); } }\nfunction other() { return 1; }",
  ],
  ["b.tsx", "export function View() { return <div/>; }"],
  [
    "c.rs",
    "pub trait Run { fn run(&self); }\npub struct Runner {}\nimpl Run for Runner { fn run(&self) {} }",
  ],
  ["d.py", "def run():\n    return other()\ndef other():\n    return 1\n"],
] as const

test("real workers reproduce every extractor field for all supported grammars", async () => {
  const pool = createExtractionPool()
  try {
    for (const [filePath, source] of sourceCases) {
      const actual = await pool.extract(filePath, source)
      assert.deepEqual(actual.errors, [])
      assert.deepEqual(actual, await extractFile(filePath, source))
    }
  } finally {
    pool.dispose()
  }
})

test("idle workers retire, a later task restarts, and disposal refuses future work", async () => {
  const workers: Worker[] = []
  const exits: Promise<unknown>[] = []
  const pool = createExtractionPool({
    idleMs: 15,
    workerFactory: () => {
      const worker = new Worker(new URL("./extraction-pool.ts", import.meta.url), {
        workerData: { role: "cognia-code-graph-extraction" },
        execArgv: [],
      })
      workers.push(worker)
      exits.push(once(worker, "exit"))
      return worker
    },
  })
  assert.equal(workers.length, 0)
  await pool.extract("a.ts", "export function first() {}")
  assert.equal(workers.length, 2)
  await Promise.all(exits.slice())
  await pool.extract("b.py", "def second():\n    pass\n")
  assert.equal(
    workers.length,
    4,
    "two retired threads are replaced, never kept alongside the new pair"
  )
  pool.dispose()
  pool.dispose()
  await assert.rejects(pool.extract("late.ts", "function late(){}"), /disposed/)
  await Promise.all(exits)
})

test("a worker boot failure rejects all pending jobs and latches unavailable", async () => {
  const pool = createExtractionPool({
    workerFactory: () => {
      throw new Error("fixture boot failure")
    },
  })
  await assert.rejects(pool.extract("a.ts", "function a(){}"), /boot failure/)
  await assert.rejects(pool.extract("b.ts", "function b(){}"), /unavailable/)
  pool.dispose()
})

test("reentrant disposal inside a worker factory terminates the unregistered thread", async () => {
  const workers: Worker[] = []
  const exits: Promise<unknown>[] = []
  const pool = createExtractionPool({
    workerFactory: () => {
      const worker = new Worker(
        new URL(
          "data:text/javascript,import{parentPort}from'node:worker_threads';parentPort.on('message',()=>{});"
        ),
        { execArgv: [] }
      )
      workers.push(worker)
      exits.push(once(worker, "exit"))
      pool.dispose()
      return worker
    },
  })
  await assert.rejects(pool.extract("a.ts", "a"), /disposed/)
  assert.equal(workers.length, 1)
  await Promise.all(exits)
})

test("unresponsive workers time out and dispose rejects queued/in-flight work", async () => {
  const workers: Worker[] = []
  const factory = () => {
    const worker = new Worker(
      new URL(
        "data:text/javascript,import{parentPort}from'node:worker_threads';parentPort.on('message',()=>{});"
      ),
      { execArgv: [] }
    )
    workers.push(worker)
    return worker
  }
  const stalled = createExtractionPool({ taskTimeoutMs: 30, workerFactory: factory })
  const results = await Promise.allSettled([
    stalled.extract("a.ts", "a"),
    stalled.extract("b.ts", "b"),
  ])
  assert.ok(results.every((r) => r.status === "rejected" && /timed out/.test(String(r.reason))))
  stalled.dispose()
  const closing = createExtractionPool({ workerFactory: factory })
  const queued = [
    closing.extract("a.ts", "a"),
    closing.extract("b.ts", "b"),
    closing.extract("c.ts", "c"),
  ]
  const settled = Promise.allSettled(queued)
  closing.dispose()
  assert.ok(
    (await settled).every((r) => r.status === "rejected" && /disposed/.test(String(r.reason)))
  )
  await Promise.all(workers.map((w) => w.terminate()))
})

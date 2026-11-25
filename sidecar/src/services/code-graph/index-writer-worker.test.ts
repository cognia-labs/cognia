// The writer's thread: a real worker on this runtime, the protocol it speaks,
// and what happens when the thread fails to start or dies.

import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"

import {
  COMPILED_WORKER_ENTRY,
  setWriterWorkerFactory,
  spawnIndexWriterWorker,
} from "./index-writer-worker.ts"
import { CodeGraphUnavailableError, createStore } from "./store.ts"

async function tmpRepo(files: Record<string, string>): Promise<{ root: string; db: string }> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-writer-thread-"))
  for (const [rel, text] of Object.entries(files)) await fsp.writeFile(path.join(root, rel), text)
  await fsp.mkdir(path.join(root, ".cognia"), { recursive: true })
  return { root, db: path.join(root, ".cognia", "codegraph.db") }
}

/** A thread running `source` in place of the writer. */
function scripted(source: string) {
  return () => new Worker(source, { eval: true })
}

test("a writer thread indexes the repository and reports back", async () => {
  const { root, db } = await tmpRepo({
    "a.ts": "export function target() { return 1 }\n",
    "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
  })
  const events: string[] = []
  const writer = await spawnIndexWriterWorker({
    root,
    dbPath: db,
    onExtraction: (event) => events.push(event),
  })
  try {
    const report = await writer.sync("all")
    assert.deepEqual(report, { changed: 2, oversized: [], waitedForLease: false })
    assert.deepEqual(events, ["serial", "serial"], "extraction events cross the thread")
    const store = createStore({ dbPath: db, reader: true })
    try {
      assert.equal(store.fileCount(), 2)
      assert.equal(store.resolutionCurrent(), true)
      assert.equal(store.writeLease(), null)
    } finally {
      store.close()
    }
  } finally {
    writer.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("an unavailable index stays a CodeGraphUnavailableError across the thread", async () => {
  const { root, db } = await tmpRepo({ "a.ts": "export function a() {}\n" })
  // A directory where the file should be: unopenable, even after a rebuild.
  await fsp.mkdir(db, { recursive: true })
  await fsp.writeFile(path.join(db, "keep"), "")
  const writer = await spawnIndexWriterWorker({ root, dbPath: db })
  try {
    const error = await writer.sync("all").then(
      () => null,
      (failure: unknown) => failure
    )
    assert.ok(error instanceof CodeGraphUnavailableError)
    assert.equal(error.reason, "index-unopenable")
    assert.match(error.message, /could not be opened even after a rebuild/)
  } finally {
    writer.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a thread that cannot start rejects, so the caller can write in-thread", async () => {
  const previous = setWriterWorkerFactory(scripted("process.exit(3)"))
  try {
    await assert.rejects(
      spawnIndexWriterWorker({ root: os.tmpdir(), dbPath: ":memory:" }),
      /exited \(3\)/
    )
  } finally {
    setWriterWorkerFactory(previous)
  }
})

test("a thread that dies fails its sync in flight and every later one", async () => {
  const previous = setWriterWorkerFactory(
    scripted(`
      const { parentPort } = require("node:worker_threads")
      parentPort.postMessage({ type: "ready" })
      parentPort.on("message", () => process.exit(4))
    `)
  )
  try {
    const writer = await spawnIndexWriterWorker({ root: os.tmpdir(), dbPath: ":memory:" })
    await assert.rejects(writer.sync("all"), /exited \(4\)/)
    await assert.rejects(writer.sync("none"), /exited \(4\)/)
    writer.dispose()
  } finally {
    setWriterWorkerFactory(previous)
  }
})

test("dispose fails a sync in flight and lets the thread go", async () => {
  const previous = setWriterWorkerFactory(
    scripted(`
      const { parentPort } = require("node:worker_threads")
      parentPort.postMessage({ type: "ready" })
      parentPort.on("message", (m) => { if (m.type === "dispose") parentPort.close() })
    `)
  )
  try {
    const writer = await spawnIndexWriterWorker({ root: os.tmpdir(), dbPath: ":memory:" })
    const inFlight = writer.sync("all")
    writer.dispose()
    await assert.rejects(inFlight, /disposed/)
    await assert.rejects(writer.sync("all"), /disposed/)
  } finally {
    setWriterWorkerFactory(previous)
  }
})

test("the compiled executable's worker entry is this module's path from the repository root", async () => {
  const here = path.relative(process.cwd(), new URL(import.meta.url).pathname)
  assert.equal(COMPILED_WORKER_ENTRY, `./${here.replace(/\.test\.ts$/, ".ts")}`)
  await fsp.access(path.join(process.cwd(), COMPILED_WORKER_ENTRY))
})

test(
  "from relocated esbuild chunks, the writer still runs on its own thread, on Node and Bun",
  { timeout: 60_000, skip: !process.env.COGNIA_TEST_BUN },
  async () => {
    const { loadEsbuild } = await import("../../../../scripts/build/esbuild-shared.mjs")
    const esbuild = await loadEsbuild()
    const cache = path.resolve(".cache/code-index-workers")
    await fsp.mkdir(cache, { recursive: true })
    const base = await fsp.mkdtemp(path.join(cache, "writer-bundle-"))
    const built = path.join(base, "built")
    const relocated = path.join(base, "relocated")
    try {
      // How the CLI bundle splits it: the writer module is imported lazily, so
      // it lands in a chunk of its own, which the worker then loads.
      await esbuild.build({
        entryPoints: { index: new URL("./index-service.ts", import.meta.url).pathname },
        outdir: built,
        bundle: true,
        splitting: true,
        format: "esm",
        platform: "node",
        target: "node26",
        packages: "external",
        outExtension: { ".js": ".mjs" },
        logLevel: "silent",
      })
      await fsp.copyFile(new URL("./schema.sql", import.meta.url), path.join(built, "schema.sql"))
      await fsp.symlink(
        path.resolve("sidecar/node_modules"),
        path.join(built, "node_modules"),
        "dir"
      )
      await fsp.rename(built, relocated)
      for (const [runtime, executable] of [
        ["node", process.execPath],
        ["bun", process.env.COGNIA_TEST_BUN],
      ] as const) {
        const root = path.join(base, `repo-${runtime}`)
        await fsp.mkdir(root)
        await fsp.writeFile(
          path.join(root, "a.ts"),
          "export function bundledWriter() { return 42 }\n"
        )
        const source = `
          const assert = (await import("node:assert/strict")).default
          const { createIndexService } = await import(${JSON.stringify(
            new URL(`file://${path.join(relocated, "index.mjs")}`).href
          )})
          const placements = []
          const svc = createIndexService({ root: ${JSON.stringify(root)}, onWriter: (p) => placements.push(p) })
          try {
            await svc.ensureIndexed()
            assert.deepEqual(placements, ["worker"])
            assert.ok(svc.search("bundledWriter").length)
          } finally {
            svc.dispose()
          }
        `
        execFileSync(
          executable!,
          [
            ...(runtime === "bun" ? ["--no-env-file"] : []),
            "--input-type=module",
            "--eval",
            source,
          ],
          { timeout: 30_000, stdio: "pipe" }
        )
      }
    } finally {
      await fsp.rm(base, { recursive: true, force: true })
    }
  }
)

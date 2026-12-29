// The index's own thread: a real worker on this runtime, the questions that cross to
// it, and what happens when it cannot start or dies.

import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fsp from "node:fs/promises"
import path from "node:path"
import { Worker } from "node:worker_threads"

import { tmpRepo, type Files } from "../../../test-support/code-index.ts"
import { createThreadedIndex, setIndexWorkerFactory } from "./index-worker.ts"
import type { ThreadedIndexOptions } from "./index-worker.ts"
import { COMPILED_WORKER_ENTRY } from "./resources.ts"
import { CodeGraphUnavailableError } from "./store.ts"

const CALLS: Files = {
  "a.ts": "export function target() { return 1 }\n",
  "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
}

async function open(t: TestContext, files: Files, options: Partial<ThreadedIndexOptions> = {}) {
  const root = await tmpRepo(t, files)
  const placements: string[] = []
  const service = createThreadedIndex({
    root,
    onThread: (placement) => placements.push(placement),
    ...options,
  })
  t.after(() => service.dispose())
  return { root, service, placements }
}

/** Have every thread run `source` instead of an index until the test ends. */
function scripted(t: TestContext, source: string) {
  let started = 0
  const previous = setIndexWorkerFactory(() => {
    started += 1
    return new Worker(source, { eval: true })
  })
  t.after(() => setIndexWorkerFactory(previous))
  return { started: () => started }
}

const LISTENING = `
  const { parentPort } = require("node:worker_threads")
  parentPort.postMessage({ type: "ready" })
`

test("every question is answered by the thread, which starts with the first", async (t) => {
  const { root, service, placements } = await open(t, CALLS)
  assert.deepEqual(placements, [])
  const { hits, coverage } = await service.search("target")
  assert.deepEqual(placements, ["worker"])
  assert.equal(hits[0]!.node.id, "a.ts::target")
  assert.equal(coverage.files.indexed, 2)
  const { traversal } = await service.traverse("a.ts::target", { direction: "callers" })
  assert.deepEqual(
    traversal!.reached.map((it) => it.node.name),
    ["caller"]
  )
  assert.match((await service.inspect("a.ts::target")).source!.text, /return 1/)
  assert.deepEqual((await service.files({ limit: 1 })).next, "a.ts")
  assert.equal((await service.statistics()).fileCount, 2)
  const status = await service.status()
  assert.equal(status.root, root)
  assert.equal(status.sharesThread, undefined)
  // What this side writes is in the next answer.
  await fsp.writeFile(path.join(root, "c.ts"), "export function third() {}\n")
  service.reportChanges([path.join(root, "c.ts")])
  assert.equal((await service.search("third")).hits.length, 1)
  assert.equal(service.isBusy(), false)
})

test("an unavailable index stays a CodeGraphUnavailableError on this side", async (t) => {
  const { service } = await open(t, { ".cognia/codegraph.db/keep": "" })
  const error = await service.search("x").then(
    () => null,
    (failure: unknown) => failure
  )
  assert.ok(error instanceof CodeGraphUnavailableError)
  assert.equal(error.reason, "index-unopenable")
  assert.match(error.message, /could not be opened even after a rebuild/)
})

for (const [what, source] of [
  ["ends at once", "process.exit(3)"],
  ["throws while it loads", "throw new Error('no such module')"],
] as const)
  test(`where the thread ${what}, the index runs here and says why`, async (t) => {
    scripted(t, source)
    const { service, placements } = await open(t, CALLS)
    assert.equal((await service.search("target")).hits.length > 0, true)
    assert.deepEqual(placements, ["fallback"])
    assert.match((await service.status()).sharesThread!, /ended \(3\)|no such module/)
    assert.match((await service.inspect("target")).source!.text, /return 1/)
  })

test("a thread that dies fails what it was asked, and the next question starts another", async (t) => {
  const { started } = scripted(
    t,
    `${LISTENING}
    parentPort.on("message", (m) => m.type === "ask" && process.exit(4))`
  )
  const { service, placements } = await open(t, CALLS)
  await assert.rejects(service.search("target"), /ended \(4\)/)
  await assert.rejects(service.search("target"), /ended \(4\)/)
  assert.equal(started(), 2)
  assert.deepEqual(placements, ["worker", "worker"], "it never moves in with the asking side")
})

test("a question that is called off is over at once, and the thread is told", async (t) => {
  scripted(
    t,
    `${LISTENING}
    let asked
    parentPort.on("message", (m) => {
      if (m.type === "ask" && !asked) asked = m.id
      else if (m.type === "ask") parentPort.postMessage({ type: "answer", id: m.id, value: { aborted } })
      if (m.type === "abort") aborted = m.id === asked
    })
    let aborted = false`
  )
  const { service } = await open(t, CALLS)
  const abort = new AbortController()
  const first = service.search("target", { signal: abort.signal })
  setTimeout(() => abort.abort(new Error("called off")), 20)
  await assert.rejects(first, /called off/)
  assert.deepEqual(await service.search("target"), { aborted: true })
})

test("closing fails what is under way and lets the thread go", async (t) => {
  scripted(
    t,
    `${LISTENING}
    parentPort.on("message", (m) => { if (m.type === "dispose") parentPort.close() })`
  )
  const { service } = await open(t, CALLS)
  const asked = service.search("target")
  setTimeout(() => service.dispose(), 20)
  await assert.rejects(asked, /closed/)
  await assert.rejects(service.search("target"), /closed/)
})

test("closing while the thread starts leaves nothing behind", async (t) => {
  const { service } = await open(t, CALLS)
  const asked = service.search("target")
  service.dispose()
  await assert.rejects(asked, /closed/)
})

test("the compiled executable's worker entry is this module's path from the repository root", async () => {
  const here = path.relative(process.cwd(), new URL(import.meta.url).pathname)
  assert.equal(COMPILED_WORKER_ENTRY, `./${here.replace(/\.test\.ts$/, ".ts")}`)
  await fsp.access(path.join(process.cwd(), COMPILED_WORKER_ENTRY))
})

test("an idle index does not keep its process alive", async (t) => {
  const root = await tmpRepo(t, CALLS)
  const entry = new URL("./index-worker.ts", import.meta.url).href
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `const { createThreadedIndex } = await import(${JSON.stringify(entry)})
       const index = createThreadedIndex({ root: ${JSON.stringify(root)}, watch: true })
       const { hits } = await index.search("target")
       console.log(hits.length)
       process.on("exit", () => console.log("ended by itself"))`,
    ],
    { encoding: "utf8", timeout: 20_000 }
  )
  assert.match(out, /^\d+\nended by itself\n$/)
})

test(
  "from relocated esbuild chunks, the index still runs in its own thread, on Node and Bun",
  { timeout: 60_000, skip: !process.env.COGNIA_TEST_BUN },
  async () => {
    const { loadEsbuild } = await import("../../../../scripts/build/esbuild-shared.mjs")
    const esbuild = await loadEsbuild()
    const cache = path.resolve(".cache/code-index-workers")
    await fsp.mkdir(cache, { recursive: true })
    const base = await fsp.mkdtemp(path.join(cache, "bundle-"))
    const built = path.join(base, "built")
    const relocated = path.join(base, "relocated")
    try {
      await esbuild.build({
        entryPoints: { index: new URL("./index-worker.ts", import.meta.url).pathname },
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
        await fsp.writeFile(path.join(root, "a.ts"), "export function bundled() { return 42 }\n")
        const source = `
          const assert = (await import("node:assert/strict")).default
          const fs = await import("node:fs/promises")
          const { createThreadedIndex } = await import(${JSON.stringify(
            new URL(`file://${path.join(relocated, "index.mjs")}`).href
          )})
          const placements = []
          const root = ${JSON.stringify(root)}
          const index = createThreadedIndex({ root, watch: true, onThread: (p) => placements.push(p) })
          try {
            assert.equal((await index.search("bundled")).hits.length, 1)
            assert.deepEqual(placements, ["worker"])
            assert.equal((await index.status()).watching, true)
            await fs.writeFile(root + "/a.ts", "export function rewritten() { return 43 }\\n")
            for (let left = 100; left > 0; left -= 1) {
              if ((await index.search("rewritten")).hits.length === 1) break
              assert.notEqual(left, 1, "the watcher in the thread did not report the change")
              await new Promise((resolve) => setTimeout(resolve, 30))
            }
          } finally {
            index.dispose()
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

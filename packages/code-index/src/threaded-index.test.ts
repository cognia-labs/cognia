// The index's own thread: a real worker on this runtime, the questions that cross to
// it, and what happens when it cannot start or dies.

import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"

import { tmpRepo, type Files } from "./test-support.ts"
import { GRAMMAR_KEYS, grammarFile } from "./languages/index.ts"
import { grammarsDirectory } from "./resources.ts"
import { createThreadedIndex, setIndexWorkerFactory } from "./threaded-index.ts"
import type { ThreadedIndexOptions } from "./threaded-index.ts"
import { IndexUnavailableError } from "./store.ts"

const CALLS: Files = {
  "a.ts": "export function target() { return 1 }\n",
  "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
}

async function open(t: TestContext, files: Files, options: Partial<ThreadedIndexOptions> = {}) {
  const root = await tmpRepo(t, files)
  const placements: string[] = []
  const service = createThreadedIndex({
    root,
    database: path.join(root, ".cognia/codegraph.db"),
    onThread: (placement) => placements.push(placement),
    ...options,
  })
  t.after(() => service.close())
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

/** Do `action` once the thread has started and been asked the question that started it. */
const onceAsked = (action: () => void) => ({ onThread: () => void setImmediate(action) })

const LISTENING = `
  const { parentPort } = require("node:worker_threads")
  parentPort.postMessage({ type: "ready" })
`

test("every question is answered by the thread, which starts with the first", async (t) => {
  const { root, service, placements } = await open(t, CALLS)
  assert.deepEqual(placements, [])
  const { hits, coverage } = await service.search("target")
  assert.deepEqual(placements, ["worker"])
  assert.equal(hits[0]!.symbol.id, "a.ts::target")
  assert.equal(coverage.files.indexed, 2)
  const { traversal } = await service.traverse("a.ts::target", { direction: "callers" })
  assert.deepEqual(
    traversal!.reached.map((it) => it.symbol.name),
    ["caller"]
  )
  assert.match((await service.inspect("a.ts::target")).source!.text, /return 1/)
  assert.deepEqual((await service.files({ limit: 1 })).next, "a.ts")
  assert.equal((await service.statistics()).files, 2)
  const status = await service.status()
  assert.equal(status.root, root)
  assert.equal(status.sharesThread, undefined)
  // What this side writes is in the next answer.
  await fsp.writeFile(path.join(root, "c.ts"), "export function third() {}\n")
  service.reportChanges([path.join(root, "c.ts")])
  assert.equal((await service.search("third")).hits.length, 1)
  assert.equal(service.isBusy(), false)
})

test("an unavailable index stays an IndexUnavailableError on this side", async (t) => {
  const { service } = await open(t, { ".cognia/codegraph.db/keep": "" })
  const error = await service.search("x").then(
    () => null,
    (failure: unknown) => failure
  )
  assert.ok(error instanceof IndexUnavailableError)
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
      if (m.type === "close") parentPort.close()
    })
    let aborted = false`
  )
  const abort = new AbortController()
  const { service } = await open(
    t,
    CALLS,
    onceAsked(() => abort.abort(new Error("called off")))
  )
  await assert.rejects(service.search("target", { signal: abort.signal }), /called off/)
  assert.deepEqual(await service.search("target"), { aborted: true })
})

test("closing fails what is under way and lets the thread go", async (t) => {
  scripted(
    t,
    `${LISTENING}
    parentPort.on("message", (m) => { if (m.type === "close") parentPort.close() })`
  )
  let close = () => {}
  const { service } = await open(
    t,
    CALLS,
    onceAsked(() => close())
  )
  close = () => void service.close()
  await assert.rejects(service.search("target"), /closed/)
  await assert.rejects(service.search("target"), /closed/)
})

test("closing while the thread starts leaves nothing behind", async (t) => {
  const { service } = await open(t, CALLS)
  const asked = service.search("target")
  service.close()
  await assert.rejects(asked, /closed/)
})

test("an idle index does not keep its process alive", async (t) => {
  const root = await tmpRepo(t, CALLS)
  const entry = new URL("./threaded-index.ts", import.meta.url).href
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `const { createThreadedIndex } = await import(${JSON.stringify(entry)})
       const index = createThreadedIndex({ root: ${JSON.stringify(root)}, database: ${JSON.stringify(path.join(root, ".cache/index.db"))}, watch: true })
       const { hits } = await index.search("target")
       console.log(hits.length)
       process.on("exit", () => console.log("ended by itself"))`,
    ],
    { encoding: "utf8", timeout: 20_000 }
  )
  assert.match(out, /^\d+\nended by itself\n$/)
})

for (const [runtime, executable, entry] of [
  [
    "Node",
    process.execPath,
    (file: string) => `new URL(${JSON.stringify(pathToFileURL(file).href)})`,
  ],
  ["Bun", process.env.COGNIA_TEST_BUN, (file: string) => JSON.stringify(file)],
] as const)
  test(
    `bundled into a host, the index runs in its own thread from where the host put it, on ${runtime}`,
    { timeout: 60_000, skip: !executable },
    async (t) => {
      const esbuild = await import("esbuild")
      const base = await tmpRepo(t, { "repo/a.ts": "export function bundled() { return 42 }\n" })
      await esbuild.build({
        entryPoints: {
          host: fileURLToPath(new URL("./index.ts", import.meta.url)),
          "parts/thread": fileURLToPath(new URL("./worker.ts", import.meta.url)),
        },
        outdir: path.join(base, "built"),
        bundle: true,
        splitting: true,
        format: "esm",
        platform: "node",
        packages: "external",
        outExtension: { ".js": ".mjs" },
        logLevel: "silent",
      })
      await fsp.symlink(
        fileURLToPath(new URL("../node_modules", import.meta.url)),
        path.join(base, "built/node_modules"),
        "junction"
      )
      const grammars = path.join(base, "built/parts/grammars")
      await fsp.mkdir(grammars)
      for (const file of GRAMMAR_KEYS.map(grammarFile))
        await fsp.copyFile(path.join(grammarsDirectory(), file), path.join(grammars, file))
      const source = `
        const assert = (await import("node:assert/strict")).default
        const fs = await import("node:fs/promises")
        const base = ${JSON.stringify(base)}
        const { openIndex } = await import(${JSON.stringify(pathToFileURL(path.join(base, "built/host.mjs")).href)})
        const index = openIndex({
          root: base + "/repo",
          database: base + "/cache/index.db",
          watch: true,
          resources: {
            worker: ${entry(path.join(base, "built/parts/thread.mjs"))},
            grammars: base + "/built/parts/grammars",
          },
        })
        assert.equal((await index.search("bundled")).hits.length, 1)
        const { sharesThread, watching, notKept } = await index.status()
        assert.deepEqual({ sharesThread, watching, notKept }, { sharesThread: undefined, watching: true, notKept: undefined })
        await fs.writeFile(base + "/repo/a.ts", "export function rewritten() { return 43 }\\n")
        for (let left = 100; ; left -= 1) {
          if ((await index.search("rewritten")).hits.length === 1) break
          assert.notEqual(left, 1, "the watcher in the thread did not report the change")
          await new Promise((resolve) => setTimeout(resolve, 30))
        }
        await index.close()
        await fs.access(base + "/cache/index.db")
      `
      execFileSync(
        executable!,
        [...(runtime === "Bun" ? ["--no-env-file"] : []), "--input-type=module", "--eval", source],
        { timeout: 30_000, stdio: "pipe" }
      )
    }
  )

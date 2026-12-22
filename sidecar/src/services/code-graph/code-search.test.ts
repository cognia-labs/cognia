import test, { after, mock } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"

import {
  CODE_SEARCH_MAX_LIMIT,
  CODE_SNIPPET_MAX_CHARS,
  INDEX_BUILD_FAILED,
  closeCodeSearchIndexes,
  searchCode,
  setCodeSearchIndexWait,
} from "./code-search.ts"
import { heldIndexes, setIndexOpener } from "./index-registry.ts"
import type { IndexService } from "./index-service.ts"

after(() => closeCodeSearchIndexes())

async function tmpRepo(files: Record<string, string>): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-code-search-"))
  await fsp.writeFile(path.join(root, "package.json"), "{}\n")
  for (const [rel, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fsp.writeFile(path.join(root, rel), text)
  }
  return root
}

test("one search returns symbols and Markdown sections, best first, with citations", async () => {
  const root = await tmpRepo({
    "src/format.ts": "export function formatInput(s: string) {\n  return s.trim()\n}\n",
    "docs/guide.md": "# Guide\n\n## Formatting input\n\nformatInput trims the text.\n",
  })
  try {
    const result = await searchCode({ cwd: path.join(root, "src"), query: "formatInput" })
    assert.equal(result.status, "ok")
    if (result.status !== "ok") return
    assert.equal(fs.realpathSync(result.root), fs.realpathSync(root))
    const kinds = result.hits.map((hit) => hit.kind)
    assert.ok(kinds.includes("function"), kinds.join(","))
    assert.ok(kinds.includes("section"), kinds.join(","))
    for (let i = 1; i < result.hits.length; i++)
      assert.ok(result.hits[i - 1]!.score >= result.hits[i]!.score)

    const fn = result.hits.find((hit) => hit.kind === "function")!
    assert.equal(fn.file, "src/format.ts")
    assert.equal(fn.startLine, 1)
    assert.match(fn.snippet, /return s\.trim\(\)/)
    const source = await fsp.readFile(path.join(root, "src/format.ts"), "utf8")
    assert.equal(source.slice(fn.startOffset, fn.endOffset), fn.snippet)
    assert.match(fn.contentHash, /^[0-9a-f]{40}$/)

    const section = result.hits.find((hit) => hit.kind === "section")!
    assert.equal(section.name, "Formatting input")
    assert.equal(section.qualifiedName, "docs/guide.md#Guide > Formatting input")
    assert.equal(section.language, "markdown")
    assert.match(section.snippet, /trims the text/)
    assert.ok(result.generation)
  } finally {
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a long section answers once, with the part that matches", async () => {
  const table = Array.from({ length: 60 }, (_, i) => `| entry${i} | ${"lorem ".repeat(200)} |`)
  const root = await tmpRepo({
    "docs/map.md": `# Subsystem map\n\n${table.join("\n")}\n`,
    "docs/other.md": "# Other\n\nThe subsystem map is elsewhere.\n",
  })
  try {
    const last = await searchCode({ cwd: root, query: "entry59" })
    assert.equal(last.status, "ok")
    if (last.status !== "ok") return
    assert.equal(last.hits.length, 1)
    assert.equal(last.hits[0]!.name, "Subsystem map")
    assert.match(last.hits[0]!.docstring!, /entry59/)
    assert.ok(last.hits[0]!.startLine > 1)
    assert.equal(last.hits[0]!.endLine, 62)

    // Every part matches the heading; the other file still gets its place.
    const heading = await searchCode({ cwd: root, query: "subsystem map", limit: 2 })
    assert.equal(heading.status, "ok")
    if (heading.status !== "ok") return
    assert.deepEqual(heading.hits.map((hit) => hit.file).sort(), ["docs/map.md", "docs/other.md"])
  } finally {
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("the generation changes with the hits' files and stays for an unchanged index", async () => {
  const root = await tmpRepo({ "a.ts": "export function stableName() { return 1 }\n" })
  try {
    const first = await searchCode({ cwd: root, query: "stableName" })
    const again = await searchCode({ cwd: root, query: "stableName" })
    assert.equal(first.status, "ok")
    assert.equal(again.status, "ok")
    if (first.status !== "ok" || again.status !== "ok") return
    assert.equal(first.generation, again.generation)
    await fsp.writeFile(path.join(root, "a.ts"), "export function stableName() { return 2 }\n")
    // A fresh index (no watcher event yet) re-reads the file through a full scan.
    closeCodeSearchIndexes()
    const changed = await searchCode({ cwd: root, query: "stableName" })
    assert.equal(changed.status, "ok")
    if (changed.status !== "ok") return
    assert.notEqual(changed.generation, first.generation)
    assert.match(changed.hits[0]!.snippet, /return 2/)
  } finally {
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a hit whose file changed since it was indexed is left out", async () => {
  const root = await tmpRepo({ "a.ts": "export function driftingName() { return 1 }\n" })
  try {
    assert.equal((await searchCode({ cwd: root, query: "driftingName" })).status, "ok")
    // Same index, changed bytes, and the sync throttle has not elapsed: the
    // indexed hit no longer matches the file, so it is not returned.
    await fsp.writeFile(path.join(root, "a.ts"), "export function driftingName() { return 22 }\n")
    const result = await searchCode({ cwd: root, query: "driftingName" })
    assert.equal(result.status, "ok")
    if (result.status !== "ok") return
    for (const hit of result.hits) assert.match(hit.snippet, /return 22/)
  } finally {
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("limit is capped and a long node's snippet is cut", async () => {
  const body = Array.from({ length: 400 }, (_, i) => `  const v${i} = ${i}`).join("\n")
  const many = Array.from(
    { length: CODE_SEARCH_MAX_LIMIT + 10 },
    (_, i) => `export function widget${i}() {}\n`
  ).join("")
  const root = await tmpRepo({
    "long.ts": `export function hugeWidget() {\n${body}\n}\n`,
    "many.ts": many,
  })
  try {
    const result = await searchCode({ cwd: root, query: "widget*", limit: 10_000 })
    assert.equal(result.status, "ok")
    if (result.status !== "ok") return
    assert.ok(result.hits.length <= CODE_SEARCH_MAX_LIMIT)
    const huge = await searchCode({ cwd: root, query: "hugeWidget" })
    assert.equal(huge.status, "ok")
    if (huge.status !== "ok") return
    const hit = huge.hits.find((h) => h.name === "hugeWidget")!
    assert.ok(hit.snippet.length <= CODE_SNIPPET_MAX_CHARS + 2)
    assert.ok(hit.endOffset - hit.startOffset > CODE_SNIPPET_MAX_CHARS)
  } finally {
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("an empty query answers with no hits; no working directory is unavailable", async () => {
  const root = await tmpRepo({ "a.ts": "export function a() {}\n" })
  try {
    const empty = await searchCode({ cwd: root, query: "   " })
    assert.equal(empty.status, "ok")
    if (empty.status === "ok") assert.deepEqual(empty.hits, [])
    const none = await searchCode({ cwd: "", query: "a" })
    assert.deepEqual(none, {
      status: "unavailable",
      reason: "the session has no working directory",
    })
  } finally {
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a sandbox that covers neither the repository nor the session refuses the search", async () => {
  const root = await tmpRepo({ "a.ts": "export function a() {}\n" })
  const elsewhere = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-code-search-elsewhere-"))
  try {
    const result = await searchCode({
      cwd: root,
      sandbox: { writableRoots: [elsewhere], readableRoots: [] },
      query: "a",
    })
    assert.equal(result.status, "unavailable")
    if (result.status === "unavailable")
      assert.match(result.reason, /outside authorized writable roots/)
    assert.equal(fs.existsSync(path.join(root, ".cognia")), false)
  } finally {
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
    await fsp.rm(elsewhere, { recursive: true, force: true })
  }
})

test("a nested sandboxed session indexes only its own directory", async () => {
  const root = await tmpRepo({
    "outside.ts": "export function sharedName() {}\n",
    "workspace/inside.ts": "export function sharedName() {}\n",
  })
  const cwd = path.join(root, "workspace")
  try {
    const result = await searchCode({ cwd, sandbox: { writableRoots: [cwd] }, query: "sharedName" })
    assert.equal(result.status, "ok")
    if (result.status !== "ok") return
    assert.equal(result.root, cwd)
    assert.deepEqual(
      result.hits.map((hit) => hit.file),
      ["inside.ts"]
    )
  } finally {
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("an index that fails to build answers with a fixed reason, never the fault's own text", async () => {
  const root = await tmpRepo({ "a.ts": "export function a() {}\n" })
  const previous = setIndexOpener(
    () =>
      ({
        syncStale: async () => {
          throw new Error("EIO: /private/secret/path/codegraph.db")
        },
        watch: () => {},
        dispose: () => {},
      }) as unknown as IndexService
  )
  try {
    const result = await searchCode({ cwd: root, query: "a" })
    assert.deepEqual(result, { status: "unavailable", reason: INDEX_BUILD_FAILED })
  } finally {
    setIndexOpener(previous)
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

/** A promise the test settles. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A fake index whose first sync is `firstSync` and whose later syncs are done at once. */
function fakeIndex(firstSync: Promise<number>, counters: { syncs: number; disposed: number }) {
  return {
    syncStale: () => {
      counters.syncs += 1
      return counters.syncs === 1 ? firstSync : Promise.resolve(0)
    },
    progress: () => ({ files: 1234, pending: 0 }),
    search: () => [],
    watch: () => {},
    dispose: () => {
      counters.disposed += 1
    },
  } as unknown as IndexService
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test("a search answers that the index is still building, and the build carries on", async () => {
  const root = await tmpRepo({ "a.ts": "export function a() {}\n" })
  const build = deferred<number>()
  const counters = { syncs: 0, disposed: 0 }
  const previous = setIndexOpener(() => fakeIndex(build.promise, counters))
  const previousWait = setCodeSearchIndexWait(5)
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await searchCode({ cwd: root, query: "a" })
      assert.equal(result.status, "unavailable")
      assert.match(
        result.status === "unavailable" ? result.reason : "",
        /still being built \(1,234 files indexed so far\).*try again in a few minutes/
      )
    }
    assert.equal(counters.syncs, 1, "a later search waits on the same build")
    build.resolve(1234)
    await settle()
    const done = await searchCode({ cwd: root, query: "" })
    assert.equal(done.status, "ok")
    assert.equal(counters.disposed, 0)
  } finally {
    setCodeSearchIndexWait(previousWait)
    setIndexOpener(previous)
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a build that fails after the wait closes its index, so the next search opens it again", async () => {
  const root = await tmpRepo({ "a.ts": "export function a() {}\n" })
  const build = deferred<number>()
  const counters = { syncs: 0, disposed: 0 }
  let opens = 0
  const previous = setIndexOpener(() => {
    opens += 1
    return opens === 1
      ? fakeIndex(build.promise, counters)
      : fakeIndex(Promise.resolve(0), { syncs: 0, disposed: 0 })
  })
  const previousWait = setCodeSearchIndexWait(5)
  try {
    assert.equal((await searchCode({ cwd: root, query: "a" })).status, "unavailable")
    build.reject(new Error("EIO"))
    await settle()
    assert.equal(counters.disposed, 1)
    assert.equal((await searchCode({ cwd: root, query: "" })).status, "ok")
    assert.equal(opens, 2)
  } finally {
    setCodeSearchIndexWait(previousWait)
    setIndexOpener(previous)
    closeCodeSearchIndexes()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("neither the open-index limit nor idling closes an index that is building", async () => {
  const roots = await Promise.all(
    Array.from({ length: 6 }, (_, i) => tmpRepo({ [`m${i}.ts`]: "export function m() {}\n" }))
  )
  const build = deferred<number>()
  const building = { syncs: 0, disposed: 0 }
  const others = new Map<string, { syncs: number; disposed: number }>()
  let buildingRoot: string | null = null
  const previous = setIndexOpener((root: string) => {
    // The first index opened is the one that keeps building.
    buildingRoot ??= root
    if (root === buildingRoot) return fakeIndex(build.promise, building)
    const counters = { syncs: 0, disposed: 0 }
    others.set(root, counters)
    return fakeIndex(Promise.resolve(0), counters)
  })
  const previousWait = setCodeSearchIndexWait(5)
  // Every timer from the first search on is the test's: the wait and the idle closes.
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const first = searchCode({ cwd: roots[0]!, query: "" })
    mock.timers.tick(5)
    assert.equal((await first).status, "unavailable")
    for (const root of roots.slice(1)) await searchCode({ cwd: root, query: "" })
    assert.equal(building.disposed, 0, "the building index outlives the limit")
    const evicted = [...others.values()].filter((c) => c.disposed > 0).length
    assert.equal(evicted, 2, "five ready indexes and a building one: the two oldest ready ones go")

    // Ten minutes pass while it still builds, then ten more once it is built.
    mock.timers.tick(10 * 60_000)
    assert.equal(building.disposed, 0, "idle counts from when the build is done")
    assert.ok(
      [...others.values()].every((c) => c.disposed === 1),
      "ready indexes idle out"
    )
    build.resolve(1)
    await settle()
    mock.timers.tick(10 * 60_000)
    assert.equal(building.disposed, 1)
  } finally {
    mock.timers.reset()
    setCodeSearchIndexWait(previousWait)
    setIndexOpener(previous)
    closeCodeSearchIndexes()
    await Promise.all(roots.map((root) => fsp.rm(root, { recursive: true, force: true })))
  }
})

test("a search shares the index a session already holds, and leaving it open for the session", async () => {
  const root = await tmpRepo({ "a.ts": "export function a() {}\n" })
  const counters = { syncs: 0, disposed: 0 }
  let opens = 0
  const previous = setIndexOpener(() => {
    opens += 1
    return fakeIndex(Promise.resolve(0), counters)
  })
  const { holdIndex } = await import("./index-registry.ts")
  const session = holdIndex(root, { watch: true })
  try {
    assert.equal((await searchCode({ cwd: root, query: "" })).status, "ok")
    assert.equal(opens, 1, "one index for the session and the search")
    closeCodeSearchIndexes()
    assert.equal(counters.disposed, 0, "the session still holds it")
    assert.deepEqual([...heldIndexes().values()], [1])
  } finally {
    session.release()
    assert.equal(counters.disposed, 1)
    assert.equal(heldIndexes().size, 0)
    setIndexOpener(previous)
    await fsp.rm(root, { recursive: true, force: true })
  }
})

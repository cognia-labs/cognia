// How the index keeps up with its files, and what its answers say about that.

import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"

import { tmpRepo, writeFiles, type Files } from "./test-support.ts"
import type { CodeIndex } from "./api.ts"
import { createIndexService, type IndexServiceOptions } from "./index-service.ts"
import { WRITE_LEASE_TTL_MS } from "./index-writer.ts"
import { IndexUnavailableError, createStore } from "./store.ts"
import type { WatcherOptions } from "./watcher.ts"

const CALLS: Files = {
  "a.ts": "export function target() { return 1 }\n",
  "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
}

interface Opened {
  root: string
  service: CodeIndex
  /** Report as the file system would; null for an event without a name. */
  report(rel: string | null, event?: "rename" | "change"): void
  stopWatching(): void
}

/** An index over `files`, watched by the test's own watcher. */
async function open(
  t: TestContext,
  files: Files,
  options: Partial<IndexServiceOptions> & { root?: string } = {}
): Promise<Opened> {
  const root = options.root ?? (await tmpRepo(t, files))
  let heard: WatcherOptions | null = null
  const service = createIndexService({
    database: ":memory:",
    watch: true,
    startWatcher: (_root, watcher) => {
      heard = watcher
      return { cover: () => [], dispose: () => undefined }
    },
    ...options,
    root,
  })
  t.after(() => service.close())
  return {
    root,
    service,
    report: (rel, event = "rename") =>
      rel === null ? heard!.onLost(false) : heard!.onChange(rel, event),
    stopWatching: () => heard!.onLost(true),
  }
}

const names = async (service: CodeIndex, query: string) =>
  (await service.search(query)).hits.map((hit) => hit.symbol.name)

// ---- answers ----

test("a question builds the index; hits carry their source and place", async (t) => {
  const { service } = await open(t, {
    ...CALLS,
    "docs/guide.md": "# Guide\n\n## Target practice\n\nHow a target is called.\n",
  })
  const { hits, coverage } = await service.search("target")
  assert.deepEqual(coverage, {
    building: false,
    unchecked: false,
    stale: [],
    files: { indexed: 3, pending: 0, skipped: 0, incomplete: 0 },
    failure: null,
  })
  assert.equal(hits[0]!.symbol.id, "a.ts::target")
  assert.equal(hits[0]!.match, "name")
  assert.equal(hits[0]!.source.text, "export function target() { return 1 }")
  const section = hits.find((hit) => hit.symbol.kind === "section")!
  assert.equal(section.symbol.name, "Target practice")
  assert.match(section.source.text, /How a target is called/)
})

test("only the asked symbol's source is shown, on a shared line and after wide characters", async (t) => {
  const text =
    "export function alpha() { return '数据😀' }; export function beta() { return 2 }\r\nexport const last = 1\r\n"
  const { service } = await open(t, { "a.ts": `\uFEFF${text}` })
  for (const [id, source] of [
    ["a.ts::alpha", "export function alpha() { return '数据😀' }"],
    ["a.ts::beta", "export function beta() { return 2 }"],
    ["a.ts::last", "export const last = 1"],
  ] as const) {
    const found = await service.inspect(id)
    assert.equal(found.source!.text, source)
    assert.equal(text.slice(found.source!.startOffset, found.source!.endOffset), source)
  }
})

test("a name that means several symbols returns them all; an id returns one", async (t) => {
  const { service } = await open(t, {
    "a.ts": "export function save() {}",
    "b.ts": "export function save() {}",
  })
  for (const answer of [
    await service.inspect("save"),
    await service.traverse("save", { direction: "callers" }),
  ]) {
    assert.equal(answer.symbol, null)
    assert.deepEqual(answer.candidates.map((symbol) => symbol.id).sort(), [
      "a.ts::save",
      "b.ts::save",
    ])
  }
  const one = await service.inspect("b.ts::save")
  assert.equal(one.symbol!.file, "b.ts")
  assert.deepEqual(one.candidates, [])
  assert.deepEqual((await service.inspect("nothing")).candidates, [])
})

test("files come a page at a time, and those with trouble on their own", async (t) => {
  const { service } = await open(t, {
    ...Object.fromEntries(
      Array.from({ length: 5 }, (_, at) => [`src/f${at}.ts`, `export const x${at} = 1`])
    ),
    "src/half.ts": "export function whole() {}\nexport function (((",
    "other/z.ts": "export const z = 1",
  })
  const seen: string[] = []
  for (let after: string | undefined; ;) {
    const page = await service.files({ limit: 3, under: "src", ...(after ? { after } : {}) })
    seen.push(...page.files.map((file) => file.path))
    if (!page.next) break
    after = page.next
  }
  assert.deepEqual(seen, [
    "src/f0.ts",
    "src/f1.ts",
    "src/f2.ts",
    "src/f3.ts",
    "src/f4.ts",
    "src/half.ts",
  ])
  const troubled = await service.files({ limit: 10, troubled: true })
  assert.deepEqual(
    troubled.files.map((file) => file.path),
    ["src/half.ts"]
  )
  assert.equal(troubled.coverage.files.incomplete, 1)
  assert.equal((await service.inspect("src/half.ts::whole")).symbol!.name, "whole")
})

// ---- keeping up ----

test("a reported change is in the next answer, which waits for it", async (t) => {
  const { root, service, report } = await open(t, CALLS)
  await service.refresh()
  await fsp.writeFile(path.join(root, "c.ts"), "export function third() {}\n")
  report("c.ts")
  assert.deepEqual(await names(service, "third"), ["third"])
  // The other source of changes: whoever wrote the file.
  await fsp.writeFile(path.join(root, "c.ts"), "export function fourth() {}\n")
  service.reportChanges([path.join(root, "c.ts"), "/elsewhere/x.ts", root])
  assert.deepEqual(await names(service, "fourth"), ["fourth"])
  await fsp.rm(path.join(root, "c.ts"))
  report("c.ts")
  assert.deepEqual(await names(service, "fourth"), [])
})

test("with nothing reported, a question reads no file and lists no directory", async (t) => {
  const { service } = await open(t, CALLS, { now: () => Date.now() + (elapsed += 60_000) })
  let elapsed = 0
  await service.refresh()
  const lists = t.mock.method(fs, "readdirSync")
  const reads = t.mock.method(fsp, "readFile")
  await service.search("nothing-like-it")
  await service.traverse("a.ts::target", { direction: "callers" })
  assert.equal(lists.mock.callCount() + reads.mock.callCount(), 0)
})

test("events that cannot matter are not waited for", async (t) => {
  const { root, service, report } = await open(t, { ...CALLS, ".gitignore": "out/\n" })
  await service.refresh()
  await writeFiles(root, {
    "out/a.ts": "export const x = 1",
    "node_modules/y/index.js": "",
    "picture.png": "",
    ".env": "KEY=1",
  })
  for (const rel of [
    "out/a.ts",
    "out",
    "node_modules/y/index.js",
    "picture.png",
    ".env",
    ".git/index",
    "gone.png",
  ])
    report(rel)
  report("docs", "change")
  assert.deepEqual((await service.status()).coverage.stale, [])
})

test("a directory that moved is followed, under its own name only", async (t) => {
  const { root, service, report } = await open(t, { "old/a.ts": "export function moved() {}" })
  await service.refresh()
  await fsp.rename(path.join(root, "old"), path.join(root, "new"))
  report("old")
  report("new")
  assert.deepEqual(
    (await service.search("moved")).hits.map((hit) => hit.symbol.file),
    ["new/a.ts"]
  )
})

test("a change nobody named makes the next question compare everything", async (t) => {
  const { root, service, report } = await open(t, CALLS)
  await service.refresh()
  await fsp.writeFile(path.join(root, "c.ts"), "export function third() {}\n")
  assert.deepEqual(await names(service, "third"), [], "nobody has said a word")
  report(null)
  assert.deepEqual(await names(service, "third"), ["third"])
})

test("when watching ends, changes are looked for again every so often", async (t) => {
  let clock = 1_000_000
  const { root, service, stopWatching } = await open(t, CALLS, { now: () => clock })
  await service.refresh()
  assert.equal((await service.status()).watching, true)
  stopWatching()
  assert.equal((await service.status()).watching, false)
  await service.refresh()
  await fsp.writeFile(path.join(root, "c.ts"), "export function third() {}\n")
  assert.deepEqual(await names(service, "third"), [])
  clock += 1_500
  assert.deepEqual(await names(service, "third"), ["third"])
})

test("where nothing can be watched, comparing keeps to a small share of the time", async (t) => {
  let clock = 1_000_000
  let checks = 0
  const { root, service } = await open(t, CALLS, {
    startWatcher: () => null,
    now: () => clock,
  })
  await service.refresh()
  const readdirSync = fs.readdirSync.bind(fs) as (...args: unknown[]) => unknown
  t.mock.method(fs, "readdirSync", (...args: unknown[]) => {
    if (args[0] === root) {
      checks += 1
      // This repository takes a second to walk.
      clock += 1_000
    }
    return readdirSync(...args)
  })
  clock += 2_000
  await service.refresh()
  assert.equal(checks, 1)
  clock += 5_000
  await service.refresh()
  assert.equal(checks, 1, "ten times what it took have not passed")
  clock += 6_000
  await service.refresh()
  assert.equal(checks, 2)
})

test("missed events are made up for in the background, without holding a question up", async (t) => {
  let clock = 1_000_000
  const { root, service } = await open(t, CALLS, { now: () => clock })
  await service.refresh()
  await fsp.writeFile(path.join(root, "c.ts"), "export function third() {}\n")
  clock += 11 * 60_000
  assert.deepEqual(await names(service, "third"), [])
  while (service.isBusy()) await delay(5)
  assert.deepEqual(await names(service, "third"), ["third"])
})

test("directories that come under watch are looked through again", async (t) => {
  const covered = new Set([""])
  let listed = 0
  const { root, service } = await open(
    t,
    { "deep/a.ts": "export const one = 1" },
    {
      startWatcher: () => ({
        cover: (directories) => {
          listed += 1
          const added = directories.filter((dir) => !covered.has(dir))
          for (const dir of added) covered.add(dir)
          // Written after the directory was read and before anybody watched it.
          if (added.includes("deep"))
            fs.writeFileSync(path.join(root, "deep/late.ts"), "export const late = 1")
          return added
        },
        dispose: () => undefined,
      }),
    }
  )
  assert.deepEqual(await names(service, "late"), ["late"])
  assert.equal(listed, 2)
  assert.equal((await service.status()).coverage.unchecked, false)
})

test("an answer never mixes a file's lines with another revision's places", async (t) => {
  const { root, service } = await open(t, {
    "a.ts": "export function wanted() { return 1 }\n",
    "b.ts": "export function wantedToo() { return 1 }\n",
  })
  await service.refresh()
  // Changed, and nobody said so: the question itself runs into it, and catches up.
  await fsp.writeFile(path.join(root, "a.ts"), "// first\nexport function wanted() { return 22 }\n")
  const { hits, coverage } = await service.search("wanted", { limit: 1 })
  assert.equal(hits[0]!.source.text, "export function wanted() { return 22 }")
  assert.equal(hits[0]!.source.startLine, 2)
  assert.deepEqual(coverage.stale, [])
  await fsp.writeFile(path.join(root, "a.ts"), "export function wanted() { return 333 }\n")
  assert.match((await service.inspect("a.ts::wanted")).source!.text, /333/)
})

test("what cannot be caught up with in time is named, and the next hit takes its place", async (t) => {
  const root = await tmpRepo(t, {
    "a.ts": "export function wanted() { return 1 }\n",
    "b.ts": "export function wantedToo() { return 1 }\n",
  })
  const { service } = await open(t, {}, { root, database: path.join(root, ".cognia/codegraph.db") })
  await service.refresh()
  // Another process is writing the index: nothing here gets a turn.
  const other = createStore({ database: path.join(root, ".cognia/codegraph.db") })
  t.after(() => other.close())
  other.acquireWriteLease("other", Date.now(), WRITE_LEASE_TTL_MS)
  await fsp.writeFile(path.join(root, "a.ts"), "export function replaced() {}\n")
  service.reportChanges([path.join(root, "a.ts")])
  const started = Date.now()
  const { hits, coverage } = await service.search("wanted", { limit: 1, waitMs: 40 })
  assert.ok(Date.now() - started < 1_000)
  assert.deepEqual(
    hits.map((hit) => hit.symbol.name),
    ["wantedToo"]
  )
  assert.deepEqual(coverage.stale, ["a.ts"])
  assert.equal(coverage.unchecked, false)
  other.releaseWriteLease("other")
})

test("a build under way answers from what is there and says so", async (t) => {
  const root = await tmpRepo(t, CALLS)
  const database = path.join(root, ".cognia/codegraph.db")
  const first = await open(t, {}, { root, database })
  await first.service.refresh()
  // As another process leaves it in the middle of its first build.
  const other = createStore({ database })
  t.after(() => other.close())
  other.acquireWriteLease("other", Date.now(), WRITE_LEASE_TTL_MS)
  other.write(() => {
    other.setFact("building", "1")
    other.addFile("c.ts", "typescript", false)
    return true
  })
  const { service } = await open(t, {}, { root, database })
  const { hits, coverage } = await service.search("target", { waitMs: 20 })
  assert.equal(hits[0]!.symbol.name, "target")
  assert.equal(coverage.building, true)
  assert.deepEqual(coverage.files, { indexed: 2, pending: 1, skipped: 0, incomplete: 0 })
  other.releaseWriteLease("other")
})

test("a question that is called off stops waiting; the update goes on for the others", async (t) => {
  const root = await tmpRepo(t, CALLS)
  const database = path.join(root, ".cognia/codegraph.db")
  const { service } = await open(t, {}, { root, database })
  await fsp.mkdir(path.dirname(database), { recursive: true })
  const other = createStore({ database })
  t.after(() => other.close())
  other.acquireWriteLease("other", Date.now(), WRITE_LEASE_TTL_MS)
  const abort = new AbortController()
  const calledOff = service.search("target", { signal: abort.signal })
  const patient = service.search("target")
  await delay(20)
  abort.abort(new Error("the user changed their mind"))
  await assert.rejects(calledOff, /changed their mind/)
  await assert.rejects(service.search("target", { signal: abort.signal }), /changed their mind/)
  other.releaseWriteLease("other")
  assert.equal((await patient).hits[0]!.symbol.name, "target")
})

test("questions at the same time share one update", async (t) => {
  let updates = 0
  const { service } = await open(t, CALLS, { onBusy: (isBusy) => void (updates += isBusy ? 1 : 0) })
  const answers = await Promise.all([
    service.search("target"),
    service.traverse("a.ts::target", { direction: "callers" }),
    service.inspect("b.ts::caller"),
  ])
  assert.equal(updates, 1)
  assert.deepEqual(new Set(answers.map((answer) => answer.revision)).size, 1)
})

test("status answers without waiting, and sets the first build going", async (t) => {
  const { service } = await open(t, CALLS)
  const before = await service.status()
  assert.equal(before.coverage.building, true)
  assert.equal(before.watching, true)
  while (service.isBusy()) await delay(5)
  assert.equal((await service.status()).coverage.building, false)
  const statistics = await service.statistics()
  assert.equal(statistics.files, 2)
  assert.equal(statistics.symbols, 2)
  assert.deepEqual(statistics.languages, { typescript: 2 })
})

test("an empty repository is finished, not still being built", async (t) => {
  const { service } = await open(t, {})
  const { coverage } = await service.search("anything")
  assert.equal(coverage.building, false)
  assert.equal(coverage.files.indexed, 0)
})

// ---- the file it lives in ----

test("the index outlives its service, and an unchanged file is not read again", async (t) => {
  const root = await tmpRepo(t, CALLS)
  for (const rel of Object.keys(CALLS))
    await fsp.utimes(path.join(root, rel), new Date(1e12), new Date(1e12))
  const database = path.join(root, ".cognia/codegraph.db")
  const lookedAt = () => {
    const store = createStore({ database, reader: true })
    const times = store.allFiles().map((file) => file.indexed_at)
    store.close()
    return times
  }
  const first = await open(t, {}, { root, database, now: () => 2e12 })
  await first.service.refresh()
  await first.service.close()
  assert.deepEqual(lookedAt(), [2e12, 2e12])
  const second = await open(t, {}, { root, database, now: () => 3e12 })
  assert.deepEqual(await names(second.service, "target"), ["target"])
  assert.deepEqual(lookedAt(), [2e12, 2e12])
})

test("a corrupt index file is deleted and built again once", async (t) => {
  const root = await tmpRepo(t, {
    ...CALLS,
    ".cognia/codegraph.db": "this is not a sqlite database, it is a corrupt cache file",
  })
  const { service } = await open(t, {}, { root, database: path.join(root, ".cognia/codegraph.db") })
  assert.deepEqual(await names(service, "target"), ["target"])
  assert.equal((await service.status()).unavailable, undefined)
})

test("an index that cannot be opened even then is unavailable, and is not tried again", async (t) => {
  // A directory where the index file belongs: SQLite cannot open it, and the
  // rebuild cannot delete it.
  const root = await tmpRepo(t, { ...CALLS, ".cognia/codegraph.db/keep": "" })
  const database = path.join(root, ".cognia/codegraph.db")
  const { service } = await open(t, {}, { root, database })
  const failure = async () =>
    service.search("target").then(
      () => null,
      (error: unknown) => error as Error
    )
  const first = await failure()
  assert.match(first!.message, /could not be opened even after a rebuild/)
  assert.ok(first instanceof IndexUnavailableError)
  assert.equal(await failure(), first)
  assert.match((await service.status()).unavailable!, /could not be opened/)
  assert.ok(fs.statSync(database).isDirectory())
})

// Windows does not let a directory with an open file be moved.
const IS_WINDOWS = process.platform === "win32"

test(
  "an index moved away while open is rebuilt at its place, and both sides follow",
  { skip: IS_WINDOWS },
  async (t) => {
    const root = await tmpRepo(t, CALLS)
    const { service } = await open(
      t,
      {},
      { root, database: path.join(root, ".cognia/codegraph.db") }
    )
    await service.refresh()
    await fsp.rename(path.join(root, ".cognia"), path.join(root, ".gone"))
    await fsp.writeFile(path.join(root, "c.ts"), "export function third() {}\n")
    service.reportChanges([path.join(root, "c.ts")])
    assert.deepEqual(await names(service, "third"), ["third"])
    assert.deepEqual(await names(service, "target"), ["target"])
  }
)

test("a cache behind a symbolic link is not used; the index stays in memory", async (t) => {
  const root = await tmpRepo(t, CALLS)
  const outside = await tmpRepo(t, {})
  await fsp.symlink(outside, path.join(root, ".cognia"), "dir")
  const { service } = await open(t, {}, { root, database: path.join(root, ".cognia/codegraph.db") })
  assert.deepEqual(await names(service, "target"), ["target"])
  assert.deepEqual(await fsp.readdir(outside), [])
  assert.match((await service.status()).notKept!, /reached through a symbolic link/)
})

test(
  "a root in other letters is the same directory, where the file system says so",
  { skip: process.platform === "linux" },
  async (t) => {
    const root = await tmpRepo(t, CALLS)
    const respelled = path.join(path.dirname(root), path.basename(root).toUpperCase())
    const database = path.join(respelled, ".cognia/codegraph.db")
    const { service } = await open(t, {}, { root: respelled, database })
    await service.refresh()
    assert.equal((await service.status()).notKept, undefined)
    await writeFiles(root, { "c.ts": "export function third() {}\n" })
    service.reportChanges([path.join(respelled, "c.ts")])
    assert.deepEqual(await names(service, "third"), ["third"])
  }
)

test("outside the repository the host's place is taken, links above it included", async (t) => {
  const root = await tmpRepo(t, CALLS)
  const home = await tmpRepo(t, { "real/keep": "" })
  await fsp.symlink(path.join(home, "real"), path.join(home, "linked"), "dir")
  const { service } = await open(t, {}, { root, database: path.join(home, "linked/new/index.db") })
  assert.deepEqual(await names(service, "target"), ["target"])
  assert.equal((await service.status()).notKept, undefined)
  await service.close()
  assert.ok(fs.existsSync(path.join(home, "real/new/index.db")))
  assert.deepEqual((await fsp.readdir(root)).sort(), ["a.ts", "b.ts"])
  // The file itself must not be one: SQLite would write beside what it points at.
  await fsp.symlink(path.join(home, "real/new/index.db"), path.join(home, "index.db"))
  const again = await open(t, {}, { root, database: path.join(home, "index.db") })
  await again.service.refresh()
  assert.match((await again.service.status()).notKept!, /symbolic link/)
})

test("definitions that share a line and a name stay apart, and leave no words behind", async (t) => {
  const root = await tmpRepo(t, {
    "pair.ts":
      "export class Pair { get value() { return 1 } set value(v: number) { this.v = v } v = 0 }\n",
  })
  const database = path.join(root, ".cognia/codegraph.db")
  const { service } = await open(t, {}, { root, database })
  const { hits } = await service.search("value")
  assert.equal(new Set(hits.map((hit) => hit.symbol.id)).size, 2)
  await fsp.writeFile(path.join(root, "pair.ts"), "export class Zebra { run() { return 1 } }\n")
  service.reportChanges([path.join(root, "pair.ts")])
  assert.deepEqual(await names(service, "value"), [])
  assert.deepEqual(await names(service, "run"), ["run"])
  service.close()
  const db = new DatabaseSync(database)
  // Fails with "database disk image is malformed" when the text and its rows disagree.
  db.exec("INSERT INTO search(search, rank) VALUES ('integrity-check', 1)")
  db.close()
})

test("failures while catching up leave the last state answering, with the reason", async (t) => {
  const { root, service } = await open(t, CALLS)
  await service.refresh()
  const { resetParsers } = await import("./parser.ts")
  resetParsers()
  const readFile = fs.promises.readFile.bind(fs.promises) as (...args: unknown[]) => unknown
  const broken = t.mock.method(fs.promises, "readFile", async (...args: unknown[]) => {
    if (String(args[0]).endsWith(".wasm")) throw new Error("disk hiccup")
    return readFile(...args)
  })
  await fsp.writeFile(path.join(root, "a.ts"), "export function target() { return 2 }\n")
  service.reportChanges([path.join(root, "a.ts")])
  const { coverage } = await service.traverse("b.ts::caller", { direction: "callees" })
  assert.match(coverage.failure!, /failed to load grammar/)
  assert.equal(
    (await service.traverse("a.ts::target", { direction: "callers" })).traversal!.reached.length,
    1
  )
  broken.mock.restore()
})

test("a closed index answers nothing, and what waited for it hears so", async (t) => {
  const { service } = await open(t, CALLS)
  const waiting = service.search("target")
  service.close()
  await assert.rejects(waiting, /closed/)
  await assert.rejects(service.search("target"), /closed/)
  await assert.rejects(service.refresh(), /closed/)
  service.reportChanges(["/x"])
})

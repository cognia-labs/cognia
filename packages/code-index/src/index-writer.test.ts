// What a sync writes, how little it looks at, and the lease that keeps one writer
// per index file at a time across processes (stood in for here by a second
// connection to the same file).

import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"

import { contents, indexed, tmpRepo, writeFiles, type Files } from "./test-support.ts"
import { createIndexWriter, MAX_FILE_BYTES, WRITE_LEASE_TTL_MS } from "./index-writer.ts"
import type { BunHashRuntime, IndexWriterOptions } from "./index-writer.ts"
import { resetParsers } from "./parser.ts"
import { createStore, type IndexStore } from "./store.ts"

const CALLS: Files = {
  "a.ts": "export function target() { return 1 }\n",
  "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
}

/** A repository with room for an index file, a writer for it, and another connection. */
async function filed(t: TestContext, files: Files, options: Partial<IndexWriterOptions> = {}) {
  const root = await tmpRepo(t, files)
  const db = path.join(root, ".cognia", "codegraph.db")
  await fsp.mkdir(path.dirname(db))
  const writer = createIndexWriter({ root, database: db, leasePollMs: 5, ...options })
  t.after(() => writer.dispose())
  const connect = (): IndexStore => {
    const store = createStore({ database: db })
    t.after(() => {
      try {
        store.close()
      } catch {
        // Closed by the test.
      }
    })
    return store
  }
  return { root, db, writer, connect }
}

/** Node's hashing, with a look at every file it is asked for. */
function observedRuntime(onRead: (rel: string) => void, root = ""): BunHashRuntime {
  return {
    file: (abs) => ({
      bytes: async () => {
        onRead(root ? path.relative(root, abs) : path.basename(abs))
        return new Uint8Array(await fsp.readFile(abs))
      },
    }),
    CryptoHasher: class {
      private readonly hash = crypto.createHash("sha1")
      update(bytes: Uint8Array) {
        this.hash.update(bytes)
        return this
      }
      digest(encoding: "hex") {
        return this.hash.digest(encoding)
      }
    } as unknown as BunHashRuntime["CryptoHasher"],
  }
}

/** Set a file's times back, so that it does not count as just written. */
const age = (file: string) => fsp.utimes(file, new Date(1_000_000_000), new Date(1_000_000_000))

test("a sync writes the files and gives the lease back; a second one writes nothing", async (t) => {
  const { writer, connect } = await filed(t, CALLS)
  assert.deepEqual(await writer.sync("all"), {
    changed: 2,
    failure: null,
    waitedForLease: false,
    directories: [""],
  })
  const store = connect()
  assert.deepEqual(store.fileCounts(), { indexed: 2, pending: 0, skipped: 0, incomplete: 0 })
  assert.equal(store.writeLease(), null)
  assert.equal(store.fact("building"), null)
  const revision = store.revision()
  assert.equal((await writer.sync("all")).changed, 0)
  assert.equal(store.revision(), revision, "nothing a question could notice")
})

// ---- the same result, however it is reached ----

const WORLD: Files = {
  "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }',
  "src/a.ts": "export function target() {}\nexport class Box { open() {} }",
  "src/index.ts": "export * from './a'",
  "src/b.ts":
    "import { target, Box } from '@/index'\nexport function run() { target(); new Box().open() }",
  "docs/guide.md": "# Guide\n\nHow target works.\n",
}

/** Changes, each on top of the one before; null removes. */
const CHANGES: [string, Readonly<Record<string, string | null>>][] = [
  ["only a comment", { "src/a.ts": "// Why.\n" + WORLD["src/a.ts"] }],
  [
    "a definition moves to another file",
    {
      "src/a.ts": "export class Box { open() {} }",
      "src/moved.ts": "export function target() {}",
      "src/index.ts": "export * from './a'\nexport * from './moved'",
    },
  ],
  ["an unrelated file comes", { "src/lonely.ts": "export const alone = 1" }],
  ["a file goes that others import", { "src/moved.ts": null }],
  ["and comes back", { "src/moved.ts": "export function target() { return 2 }" }],
  ["a file takes precedence over a directory's index", { "src/index/index.ts": "export {}" }],
  [
    "an alias points elsewhere",
    {
      "tsconfig.json":
        '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./other/*"] } } }',
      "other/index.ts": "export function target() {}\nexport class Box { open() {} }",
    },
  ],
  ["a directory goes", { "src/index": null, other: null }],
]

test("every change leaves what building again would", async (t) => {
  const index = await indexed(t, WORLD)
  const now: Record<string, string> = { ...WORLD }
  for (const [what, change] of CHANGES) {
    await index.change(change)
    for (const [rel, text] of Object.entries(change)) {
      if (text !== null) now[rel] = text
      else
        for (const known of Object.keys(now))
          if (known === rel || known.startsWith(`${rel}/`)) delete now[known]
    }
    const again = await indexed(t, now)
    assert.deepEqual(contents(index.store), contents(again.store), what)
  }
})

test("the order files are found in does not matter", async (t) => {
  const forwards = await indexed(t, WORLD)
  const backwards = await indexed(t, {})
  for (const [rel, text] of Object.entries(WORLD).reverse()) await backwards.change({ [rel]: text })
  assert.deepEqual(contents(backwards.store), contents(forwards.store))
})

test("a branch switch found by comparing everything leaves what building again would", async (t) => {
  const index = await indexed(t, WORLD)
  await fsp.rm(path.join(index.root, "src"), { recursive: true })
  const other = {
    "src/b.ts": "import { x } from './c'\nexport const y = x()",
    "src/c.ts": "export const x = () => 1",
  }
  await writeFiles(index.root, other)
  await index.writer.sync("all")
  const again = await indexed(t, {
    "tsconfig.json": WORLD["tsconfig.json"]!,
    "docs/guide.md": WORLD["docs/guide.md"]!,
    ...other,
  })
  assert.deepEqual(contents(index.store), contents(again.store))
})

test("packages linked after the index was built are found", async (t) => {
  const index = await indexed(t, {
    "kit/package.json": '{ "name": "@acme/kit", "main": "index.ts" }',
    "kit/index.ts": "export function target() {}",
    "app/b.ts": "import { target } from '@acme/kit'\nexport function run() { target() }",
  })
  assert.deepEqual(index.from("callees", "app/b.ts::run"), [])
  await fsp.mkdir(path.join(index.root, "node_modules/@acme"), { recursive: true })
  await fsp.symlink(path.join(index.root, "kit"), path.join(index.root, "node_modules/@acme/kit"))
  await index.writer.sync("all")
  assert.deepEqual(index.from("callees", "app/b.ts::run"), ["calls kit/index.ts::target"])
})

// ---- how much a sync looks at ----

test("files are read ahead of the one being parsed, a few at a time", async (t) => {
  const files = Object.fromEntries(
    Array.from({ length: 30 }, (_, at) => [
      `f${String(at).padStart(2, "0")}.ts`,
      `export const c${at} = ${at}\n`,
    ])
  )
  const started: string[] = []
  let reading = 0
  let most = 0
  const runtime = observedRuntime((name) => started.push(name))
  const index = await filed(t, files, {
    bunRuntime: {
      ...runtime,
      file: (abs) => ({
        bytes: async () => {
          reading += 1
          most = Math.max(most, reading)
          // As slow as where every opened file is scanned.
          await new Promise((resolve) => setTimeout(resolve, 5))
          const bytes = await runtime.file(abs).bytes()
          reading -= 1
          return bytes
        },
      }),
    },
  })
  assert.equal((await index.writer.sync("all")).changed, 30)
  assert.equal(most, 8)
  assert.deepEqual([...started].sort(), Object.keys(files), "each is read once")
  const built = contents(index.connect())
  const { writer, connect } = await filed(t, files)
  await writer.sync("all")
  assert.deepEqual(built, contents(connect()))
})

test("a named path is all a sync reads or lists", async (t) => {
  const reads: string[] = []
  const { root, writer } = await filed(
    t,
    { ...CALLS, "deep/c.ts": "export const c = 1" },
    {
      bunRuntime: observedRuntime((name) => reads.push(name)),
    }
  )
  await writer.sync("all")
  assert.deepEqual(reads.sort(), ["a.ts", "b.ts", "c.ts"])
  reads.length = 0
  await fsp.writeFile(path.join(root, "a.ts"), "export function target() { return 2 }\n")
  await fsp.writeFile(path.join(root, "b.ts"), "export const notNamed = 1\n")
  const listed = t.mock.method(fs, "readdirSync")
  const report = await writer.sync(["a.ts", "gone.ts"])
  assert.equal(report.changed, 1)
  assert.deepEqual(reads, ["a.ts"])
  assert.equal(listed.mock.callCount(), 0)
})

test("comparing everything reads only files whose times or sizes moved", async (t) => {
  const reads: string[] = []
  const { root, writer } = await filed(t, CALLS, {
    bunRuntime: observedRuntime((name) => reads.push(name)),
  })
  await age(path.join(root, "a.ts"))
  await age(path.join(root, "b.ts"))
  await writer.sync("all")
  reads.length = 0
  await writer.sync("all")
  assert.deepEqual(reads, [])
  await fsp.writeFile(path.join(root, "b.ts"), "export const other = 1\n")
  assert.equal((await writer.sync("all")).changed, 1)
  assert.deepEqual(reads, ["b.ts"])
})

test("a path that is named is read although its size and times are as before", async (t) => {
  const { root, writer, connect } = await filed(t, { "a.ts": "export const one = 1\n" })
  const file = path.join(root, "a.ts")
  await age(file)
  await writer.sync("all")
  await fsp.writeFile(file, "export const two = 2\n")
  await age(file)
  assert.equal((await writer.sync("all")).changed, 0, "nothing gives it away")
  assert.equal((await writer.sync(["a.ts"])).changed, 1)
  assert.ok(connect().nodeById("a.ts::two"))
})

test("a new file leaves the rows of all others as they are", async (t) => {
  const index = await indexed(t, CALLS)
  const written: string[] = []
  const { setModule, putFile, expireFile } = index.store
  t.mock.method(index.store, "setModule", (...args: Parameters<typeof setModule>) => {
    written.push("module")
    setModule(...args)
  })
  t.mock.method(index.store, "expireFile", (id: number) => {
    written.push("expired")
    expireFile(id)
  })
  t.mock.method(index.store, "putFile", (...args: Parameters<typeof putFile>) => {
    written.push(index.store.file(args[0])!.path)
    putFile(...args)
  })
  await index.change({ "unrelated.ts": "export const alone = 1" })
  assert.deepEqual(written, ["unrelated.ts"])
})

test("a directory that moves takes its files along", async (t) => {
  const index = await indexed(t, {
    "old/a.ts": "export function target() {}",
    "old/deep/b.ts": "import { target } from '../a'\nexport function run() { target() }",
  })
  await fsp.rename(path.join(index.root, "old"), path.join(index.root, "new"))
  const report = await index.writer.sync(["old", "new"])
  assert.deepEqual(report.directories, ["new", "new/deep"])
  assert.deepEqual(
    index.store
      .allFiles()
      .map((file) => file.path)
      .sort(),
    ["new/a.ts", "new/deep/b.ts"]
  )
  assert.deepEqual(index.from("callees", "new/deep/b.ts::run"), ["calls new/a.ts::target"])
})

test("a change to an ignore file takes files out and back in", async (t) => {
  const index = await indexed(t, CALLS)
  const paths = () =>
    index.store
      .allFiles()
      .map((file) => file.path)
      .sort()
  await index.change({ ".gitignore": "a.ts\n" })
  assert.deepEqual(paths(), ["b.ts"])
  await index.change({ ".gitignore": null })
  assert.deepEqual(paths(), ["a.ts", "b.ts"])
  assert.deepEqual(index.from("callees", "b.ts::caller"), ["calls a.ts::target"])
})

// ---- files that cannot be read ----

test("a file that grows too large is left out, and comes back when it shrinks", async (t) => {
  const index = await indexed(t, { "a.ts": "export const before = 1" })
  await index.change({ "a.ts": "x".repeat(MAX_FILE_BYTES + 1) })
  assert.deepEqual(index.store.fileCounts(), { indexed: 0, pending: 0, skipped: 1, incomplete: 0 })
  assert.equal(index.store.nodeById("a.ts::before"), null)
  assert.equal(index.store.fileByPath("a.ts")!.skipped, "too-large")
  await index.change({ "a.ts": "export const after = 1" })
  assert.deepEqual(index.store.fileCounts(), { indexed: 1, pending: 0, skipped: 0, incomplete: 0 })
  assert.ok(index.store.nodeById("a.ts::after"))
})

test("a grammar that does not load leaves what was indexed, and the file is tried again", async (t) => {
  const index = await indexed(t, { "a.ts": "export const before = 1" })
  resetParsers()
  const load = t.mock.method(fs.promises, "readFile", async () => {
    throw new Error("disk hiccup")
  })
  fs.writeFileSync(path.join(index.root, "a.ts"), "export const after = 1")
  // Sources are read by the runtime given here; only the grammar load fails.
  const failing = createIndexWriter({
    root: index.root,
    database: ":memory:",
    store: index.store,
    bunRuntime: {
      ...observedRuntime(() => {}),
      file: (abs) => ({ bytes: async () => new Uint8Array(fs.readFileSync(abs)) }),
    },
  })
  const report = await failing.sync(["a.ts"])
  assert.match(report.failure ?? "", /failed to load grammar "typescript"/)
  assert.equal(report.changed, 0)
  assert.ok(index.store.nodeById("a.ts::before"), "what was indexed still answers")
  load.mock.restore()
  const next = await failing.sync([])
  assert.equal(next.failure, null)
  assert.ok(index.store.nodeById("a.ts::after"), "although nobody named the file again")
  failing.dispose()
})

// ---- the lease, and the file ----

test("a writer waits while another one's lease is live, then writes", async (t) => {
  const { writer, connect } = await filed(t, CALLS)
  const other = connect()
  assert.equal(other.acquireWriteLease("other-process", Date.now(), WRITE_LEASE_TTL_MS), true)
  let settled = false
  const sync = writer.sync("all").finally(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(settled, false, "no write while the other writer holds the lease")
  assert.equal(other.allFiles().length, 0)
  other.releaseWriteLease("other-process")
  const report = await sync
  assert.equal(report.waitedForLease, true)
  assert.equal(report.changed, 2)
})

test("a lease its writer stopped renewing is taken over once it expires", async (t) => {
  let clock = 1_000_000
  const { writer, connect } = await filed(t, CALLS, { now: () => clock })
  connect().acquireWriteLease("dead-process", clock, WRITE_LEASE_TTL_MS)
  const sync = writer.sync("all")
  await new Promise((resolve) => setTimeout(resolve, 30))
  clock += WRITE_LEASE_TTL_MS
  assert.deepEqual((await sync).changed, 2)
})

test("a writer that lost its lease while stalled stops writing", async (t) => {
  let clock = 1_000_000
  let connect: (() => IndexStore) | null = null
  // Reading a file stands in for a stall past the lease's lifetime, during which
  // another process took the lease over.
  const bunRuntime = observedRuntime((name) => {
    if (name !== "b.ts") return
    clock += WRITE_LEASE_TTL_MS + 1
    assert.equal(connect!().acquireWriteLease("other-process", clock, WRITE_LEASE_TTL_MS), true)
  })
  const it = await filed(t, CALLS, { now: () => clock, bunRuntime })
  connect = it.connect
  await assert.rejects(it.writer.sync("all"), /lost its write lease/)
  const other = it.connect()
  assert.equal(other.fileCounts().indexed, 0)
  assert.equal(other.fact("building"), "1", "whoever comes next has to build it")
  assert.equal(other.writeLease()?.owner, "other-process", "the new owner's lease is left alone")
})

test("a build that was cut short is done over by the next writer, whatever it is asked", async (t) => {
  const { root, db, writer, connect } = await filed(t, CALLS)
  await writer.sync("all")
  const store = connect()
  store.write(() => {
    store.setFact("building", "1")
    store.removeFile(store.fileByPath("a.ts")!.id)
    return true
  })
  const next = createIndexWriter({ root, database: db })
  t.after(() => next.dispose())
  await next.sync(["b.ts"])
  assert.equal(store.fact("building"), null)
  assert.ok(store.nodeById("a.ts::target"))
})

// Windows does not let a directory with an open file be moved.
const IS_WINDOWS = process.platform === "win32"

test(
  "an index moved away while open is not written any more; the one at its place is",
  { skip: IS_WINDOWS },
  async (t) => {
    const { root, db, writer } = await filed(t, CALLS)
    await writer.sync("all")
    await fsp.rename(path.dirname(db), path.join(root, ".moved"))
    await fsp.writeFile(path.join(root, "c.ts"), "export const third = 3")
    await writer.sync("all")
    const store = createStore({ database: db, reader: true })
    t.after(() => store.close())
    assert.ok(store.nodeById("c.ts::third"))
    assert.ok(store.nodeById("a.ts::target"))
  }
)

test("dispose gives the lease back and refuses later syncs", async (t) => {
  const { writer, connect } = await filed(t, CALLS)
  const other = connect()
  other.acquireWriteLease("other-process", Date.now(), WRITE_LEASE_TTL_MS)
  const waiting = writer.sync("all")
  await new Promise((resolve) => setTimeout(resolve, 20))
  writer.dispose()
  await assert.rejects(waiting, /closed/)
  await assert.rejects(writer.sync("all"), /closed/)
  assert.equal(other.writeLease()?.owner, "other-process")
})

test("an open another connection holds busy is waited out, never failed or deleted", async (t) => {
  let attempts = 0
  const { writer } = await filed(t, CALLS, {
    openStore: (database) => {
      attempts += 1
      // What a concurrent switch to WAL answers: busy, at once.
      if (attempts <= 3) throw Object.assign(new Error("database is locked"), { errcode: 5 })
      return createStore({ database })
    },
  })
  assert.equal((await writer.sync("all")).changed, 2)
  assert.equal(attempts, 4)
})

test("an open that fails for another reason is not retried", async (t) => {
  let attempts = 0
  const { writer } = await filed(t, CALLS, {
    openStore: () => {
      attempts += 1
      throw Object.assign(new Error("file is not a database"), { errcode: 26 })
    },
  })
  await assert.rejects(writer.sync("all"), /not a database/)
  assert.equal(attempts, 1)
})

test("a runtime without all of Bun's hashing reads and hashes with Node's", async (t) => {
  const { writer, connect } = await filed(t, CALLS, {
    bunRuntime: {
      file() {
        throw new Error("half a runtime must not be used")
      },
    },
  })
  await writer.sync("all")
  const hash = crypto.createHash("sha1").update(CALLS["a.ts"]!).digest("hex")
  assert.equal(connect().fileByPath("a.ts")!.content_hash, hash)
})

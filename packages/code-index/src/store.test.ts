// The index store on SQLite: what is written is what is read, and what opening does
// to a file that is new, old, damaged or in use.

import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import { extractFile } from "./extractor.ts"
import { searchExpressions } from "./search-text.ts"
import { IndexUnavailableError, createStore, isSqliteBusy } from "./store.ts"
import { createSqliteStore, IndexLayoutNotReadyError, SCHEMA_VERSION } from "./store-sqlite.ts"
import type { IndexStore, ResolvedModule } from "./store.ts"

/** Index one file; imports are missing unless `modules` says otherwise. */
async function put(
  store: IndexStore,
  file: string,
  source: string,
  modules: Record<string, Pick<ResolvedModule, "state" | "target">> = {}
): Promise<number> {
  const extracted = await extractFile(file, source)
  let id = 0
  store.write(() => {
    id = store.fileByPath(file)?.id ?? store.addFile(file, extracted.language!, false)
    store.putFile(
      id,
      { content_hash: source, size: source.length, modified_at: 1, indexed_at: 2 },
      extracted,
      extracted.modules.map((specifier) => ({
        specifier,
        ...(modules[specifier] ?? { state: "missing", target: null }),
      }))
    )
    return true
  })
  return id
}

function open(t: TestContext): IndexStore {
  const store = createStore({ database: ":memory:" })
  t.after(() => store.close())
  return store
}

function tempIndexPath(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "code-index-store-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, "index.db")
}

test("a file's contribution comes back as it was put, and is replaced as a whole", async (t) => {
  const store = open(t)
  const other = await put(store, "b.ts", "export function used() {}")
  const id = await put(
    store,
    "a.ts",
    "import { used } from './b'\nimport fs from 'fs'\nexport class A { m(cb) { used(); cb(); fs.x() } }",
    { "./b": { state: "file", target: other }, fs: { state: "outside", target: null } }
  )
  const method = store.nodeById("a.ts::A.m")!
  assert.equal(method.file_path, "a.ts")
  assert.equal(method.language, "typescript")
  assert.equal(store.node(method.parent!)!.id, "a.ts::A")
  assert.deepEqual(store.children(method.parent!, "m"), [method])
  const [module] = store.modulesMeaning(other)
  // Nothing is kept about what lies outside the repository.
  assert.deepEqual(
    store
      .relationsFrom(method.key)
      .map(({ kind, target, module, path, value }) => ({ kind, target, module, path, value })),
    [
      { kind: "calls", target: null, module: module!.id, path: "used", value: null },
      { kind: "calls", target: null, module: null, path: null, value: "cb" },
    ]
  )
  assert.deepEqual(store.relationsAt("used").map((it) => it.source).length, 2)
  assert.deepEqual(store.relationsAt("used", module!.id).length, 2)
  assert.deepEqual(
    store.modulesOf(id).map((it) => [it.specifier, it.state]),
    [
      ["./b", "file"],
      ["fs", "outside"],
    ]
  )

  assert.equal(await put(store, "a.ts", "export const now = 1"), id)
  assert.equal(store.nodeById("a.ts::A.m"), null)
  assert.deepEqual(store.relationsAt("used"), [])
  assert.deepEqual(store.modulesMeaning(other), [])
  assert.deepEqual(
    store.search(searchExpressions("used")!.all, {}, 10).map((it) => it.id),
    ["b.ts::used"]
  )
  assert.deepEqual(store.stats(), {
    files: 2,
    symbols: 2,
    relations: 0,
    languages: { typescript: 2 },
  })
})

test("a removed file leaves nothing behind, and its importers without a target", async (t) => {
  const store = open(t)
  const target = await put(store, "b.ts", "export function used() {}")
  const importer = await put(store, "a.ts", "import { used } from './b'\nused()", {
    "./b": { state: "file", target },
  })
  let left: number[] = []
  store.write(() => {
    left = store.removeFile(target).map((module) => module.file)
    return true
  })
  assert.deepEqual(left, [importer])
  assert.equal(store.fileByPath("b.ts"), null)
  assert.equal(store.nodeById("b.ts::used"), null)
  assert.deepEqual(store.search(searchExpressions("used")!.any, {}, 10), [])
  assert.deepEqual(
    store.modulesOf(importer).map((it) => [it.state, it.target]),
    [["missing", null]]
  )
})

test("files are counted by what became of them", async (t) => {
  const store = open(t)
  await put(store, "good.ts", "export const a = 1")
  await put(store, "half.ts", "export function (((")
  const times = { size: 9, modified_at: 1, indexed_at: 2 }
  store.write(() => {
    store.addFile("later.ts", "typescript", false)
    store.skipFile(store.addFile("huge.ts", "typescript", false), "too-large", times)
    return false
  })
  assert.deepEqual(store.fileCounts(), { indexed: 2, pending: 1, skipped: 1, incomplete: 1 })
  const paths = (options: object) => store.listFiles({ limit: 9, ...options }).map((it) => it.path)
  assert.deepEqual(paths({}), ["good.ts", "half.ts", "huge.ts", "later.ts"])
  assert.deepEqual(paths({ after: "good.ts", limit: 1 }), ["half.ts"])
  assert.deepEqual(paths({ troubled: true }), ["half.ts", "huge.ts"])
  // A file read again after it was too large is an ordinary one.
  await put(store, "huge.ts", "export const b = 2")
  assert.deepEqual(store.fileCounts(), { indexed: 3, pending: 1, skipped: 0, incomplete: 1 })
})

test("search filters before it chooses, and takes a path for what it is", async (t) => {
  const store = open(t)
  for (const file of ["src/a.ts", "src/b.md", "src_old/c.ts", "src/a%b/d.ts"])
    await put(store, file, file.endsWith(".md") ? "# target\n" : "export function target() {}")
  const find = (filter: object, limit = 9) => {
    const byWords = store.search(searchExpressions("target")!.all, filter, limit)
    const byName = store.searchName("target", filter, limit)
    assert.deepEqual(byWords.map((it) => it.key).sort(), byName.map((it) => it.key).sort())
    return byName.map((it) => it.file_path).sort()
  }
  assert.equal(find({}).length, 4)
  assert.deepEqual(find({ kinds: ["section"] }), ["src/b.md"])
  assert.deepEqual(find({ languages: ["markdown"] }, 1), ["src/b.md"])
  assert.deepEqual(find({ paths: ["src"] }), ["src/a%b/d.ts", "src/a.ts", "src/b.md"])
  assert.deepEqual(find({ paths: ["./src/a%b/"] }), ["src/a%b/d.ts"])
  assert.deepEqual(find({ paths: ["src/a.ts", "src_old"], kinds: ["function"] }), [
    "src/a.ts",
    "src_old/c.ts",
  ])
})

test("identifiers are found by their parts, and Chinese text by any run of it", async (t) => {
  const store = open(t)
  await put(store, "a.ts", "/** 读取代码索引的预算 */\nexport function parseHTMLFile() {}")
  await put(store, "b.md", "# 设置\n\n检索范围可以修改。\n")
  const find = (query: string) =>
    store.search(searchExpressions(query)!.all, {}, 9).map((it) => it.name)
  for (const query of ["html", "parse file", "HTMLFile", "代码索引", "索引", "预算", "引"])
    assert.deepEqual(find(query), ["parseHTMLFile"], query)
  assert.deepEqual(find("检索范围"), ["设置"])
  assert.deepEqual(find("范围设置"), [])
})

test("the revision grows with changes a query can see; a failed change leaves none", async (t) => {
  const store = open(t)
  const start = store.revision()
  await put(store, "a.ts", "export const a = 1")
  assert.equal(store.revision(), start + 1)
  store.write(() => {
    store.touchFile(1, { size: 3, modified_at: 4, indexed_at: 5 })
    return false
  })
  assert.equal(store.revision(), start + 1)
  assert.equal(store.file(1)!.modified_at, 4)
  assert.throws(
    () =>
      store.write(() => {
        store.removeFile(1)
        store.setFact("built", "yes")
        throw new Error("disk full")
      }),
    /disk full/
  )
  assert.ok(store.nodeById("a.ts::a"))
  assert.equal(store.fact("built"), null)
  store.write(() => {
    store.setFact("built", "yes")
    store.expireFile(1)
    return false
  })
  assert.equal(store.fact("built"), "yes")
  assert.equal(store.file(1)!.content_hash, "")
})

test("modules are found by what their specifier ends in", async (t) => {
  const store = open(t)
  const target = await put(store, "util.ts", "export const a = 1")
  await put(store, "a.ts", "import './util.js'\nimport './gone/util'\nimport './else'", {
    "./util.js": { state: "file", target },
  })
  const specifiers = (unresolved: boolean) =>
    store.modulesWithTail(["util"], unresolved).map((it) => it.specifier)
  assert.deepEqual(specifiers(false), ["./util.js", "./gone/util"])
  assert.deepEqual(specifiers(true), ["./gone/util"])
  store.write(() => {
    store.setModule(store.modulesWithTail(["util"], true)[0]!.id, "file", target)
    return true
  })
  assert.equal(store.modulesMeaning(target).length, 2)
  assert.equal(store.allModules().length, 3)
})

test("a reader sees one state while a writer commits another", async (t) => {
  const database = tempIndexPath(t)
  const writer = createStore({ database })
  await put(writer, "a.ts", "export const a = 1")
  const reader = createStore({ database, reader: true })
  try {
    const added = await extractFile("b.ts", "export const b = 1")
    reader.read(() => {
      assert.equal(reader.revision(), 1)
      writer.write(() => {
        writer.putFile(
          writer.addFile("b.ts", "typescript", false),
          { content_hash: "b", size: 1, modified_at: 1, indexed_at: 1 },
          added,
          []
        )
        return true
      })
      assert.equal(reader.revision(), 1)
      assert.equal(reader.nodeById("b.ts::b"), null)
    })
    assert.equal(reader.revision(), 2)
    assert.ok(reader.nodeById("b.ts::b"))
  } finally {
    reader.close()
    writer.close()
  }
})

test("the write lease has one owner at a time, until it expires or is released", () => {
  const s = createSqliteStore(":memory:")
  try {
    assert.equal(s.writeLease(), null)
    assert.equal(s.acquireWriteLease("a", 1_000, 60_000), true)
    assert.deepEqual({ ...s.writeLease() }, { owner: "a", expiresAt: 61_000 })
    assert.equal(s.acquireWriteLease("b", 2_000, 60_000), false, "a live lease is a's")
    assert.equal(s.acquireWriteLease("a", 30_000, 60_000), true, "its owner renews it")
    assert.deepEqual({ ...s.writeLease() }, { owner: "a", expiresAt: 90_000 })
    assert.equal(s.acquireWriteLease("b", 89_999, 60_000), false)
    assert.equal(s.acquireWriteLease("b", 90_000, 60_000), true, "an expired lease is taken over")
    s.releaseWriteLease("a")
    assert.equal(s.writeLease()?.owner, "b", "only the owner releases it")
    s.releaseWriteLease("b")
    assert.equal(s.writeLease(), null)
  } finally {
    s.close()
  }
})

test("an index from an older layout is deleted and laid out again; the current one is kept", async (t) => {
  const database = tempIndexPath(t)
  const old = new DatabaseSync(database)
  old.exec(
    "CREATE TABLE edges (id INTEGER); INSERT INTO edges VALUES (1); PRAGMA user_version = 1;"
  )
  old.close()
  fs.writeFileSync(`${database}-wal`, "stale")
  const store = createSqliteStore(database)
  assert.deepEqual(store.allFiles(), [])
  await put(store, "a.ts", "export const a = 1")
  // A second open while the first is, and one after it.
  const second = createSqliteStore(database)
  assert.ok(second.nodeById("a.ts::a"))
  second.close()
  store.close()
  const again = createSqliteStore(database)
  assert.ok(again.nodeById("a.ts::a"))
  again.close()
  const raw = new DatabaseSync(database)
  try {
    assert.deepEqual({ ...raw.prepare("PRAGMA journal_mode").get() }, { journal_mode: "wal" })
    assert.deepEqual(
      { ...raw.prepare("PRAGMA user_version").get() },
      { user_version: SCHEMA_VERSION }
    )
  } finally {
    raw.close()
  }
})

test("a reader opens only an index already at the current layout, and creates nothing", (t) => {
  const database = tempIndexPath(t)
  assert.throws(() => createStore({ database, reader: true }), IndexLayoutNotReadyError)
  assert.equal(fs.existsSync(database), false)
  const old = new DatabaseSync(database)
  old.exec("CREATE TABLE edges (id INTEGER); PRAGMA user_version = 1;")
  old.close()
  assert.throws(() => createStore({ database, reader: true }), IndexLayoutNotReadyError)
  const untouched = new DatabaseSync(database)
  assert.deepEqual({ ...untouched.prepare("PRAGMA user_version").get() }, { user_version: 1 })
  untouched.close()
})

test("a file another connection holds is never deleted to be rebuilt", async (t) => {
  const database = tempIndexPath(t)
  const store = createStore({ database })
  await put(store, "a.ts", "export const a = 1")
  store.close()
  const holder = new DatabaseSync(database)
  holder.exec("BEGIN IMMEDIATE")
  // Waits as little as the test can: the store sets ten seconds of its own.
  class Impatient extends DatabaseSync {
    override exec(sql: string): void {
      super.exec(sql.startsWith("PRAGMA busy_timeout") ? "PRAGMA busy_timeout = 1" : sql)
    }
  }
  assert.throws(() => createStore({ database, Database: Impatient }), isSqliteBusy)
  holder.exec("COMMIT")
  holder.close()
  const again = createStore({ database })
  assert.ok(again.nodeById("a.ts::a"))
  again.close()
})

test("busy is told from every other failure by SQLite's own code", () => {
  const failure = (errcode: unknown) => Object.assign(new Error("x"), { errcode })
  // BUSY, BUSY_SNAPSHOT, LOCKED, LOCKED_SHAREDCACHE.
  for (const code of [5, 517, 6, 262]) assert.equal(isSqliteBusy(failure(code)), true, `${code}`)
  // CORRUPT, NOTADB, and what is no SQLite error.
  for (const code of [11, 26, undefined, "5"]) assert.equal(isSqliteBusy(failure(code)), false)
  assert.equal(isSqliteBusy(null), false)
})

test("a damaged index is deleted and built again, once", async (t) => {
  const database = tempIndexPath(t)
  fs.writeFileSync(database, "not a sqlite database")
  fs.writeFileSync(`${database}-wal`, "stale write-ahead log")
  const store = createStore({ database })
  t.after(() => store.close())
  await put(store, "a.ts", "export const a = 1")
  assert.ok(store.nodeById("a.ts::a"))
})

test("createStore gives up after one rebuild and says why", (t) => {
  const database = tempIndexPath(t)
  let opens = 0
  const Unopenable = class {
    constructor() {
      opens += 1
      throw new Error("database is locked")
    }
  } as unknown as typeof DatabaseSync
  assert.throws(
    () => createStore({ database, Database: Unopenable }),
    (error: unknown) =>
      error instanceof IndexUnavailableError && /database is locked/.test(error.message)
  )
  assert.equal(opens, 2, "one open, one rebuild, no more")
})

test("an in-memory index that cannot open is unavailable without a rebuild", () => {
  let opens = 0
  const Unopenable = class {
    constructor() {
      opens += 1
      throw new Error("out of memory")
    }
  } as unknown as typeof DatabaseSync
  assert.throws(
    () => createStore({ database: ":memory:", Database: Unopenable }),
    IndexUnavailableError
  )
  assert.equal(opens, 1)
})

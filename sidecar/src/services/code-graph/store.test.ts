// The store contract, run against the SQLite store (the code graph's only
// backend), and the facade's open/rebuild/unavailable behaviour (D17).

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { CodeGraphUnavailableError, createStore, isSqliteBusy, loadSqliteBinding } from "./store.ts"
import {
  createSqliteStore,
  IndexLayoutNotReadyError,
  SCHEMA_VERSION,
  toFtsQuery,
} from "./store-sqlite.ts"
import type { SqliteDatabaseCtor } from "./store-sqlite.ts"
import type { CodeGraphStore, FileRecord, GraphEdge, GraphNode, UnresolvedRef } from "./store.ts"

const Database = loadSqliteBinding()

test("Bun runtimes prefer the built-in SQLite binding over better-sqlite3", () => {
  const calls: string[] = []
  class BunDatabase {}
  const binding = loadSqliteBinding({
    bunRuntime: true,
    requireModule(specifier) {
      calls.push(specifier)
      if (specifier === "bun:sqlite") return { Database: BunDatabase }
      throw new Error(`unexpected module: ${specifier}`)
    },
  })
  assert.ok(new binding!(":memory:") instanceof BunDatabase)
  assert.deepEqual(calls, ["bun:sqlite"])
})

function node(over: Partial<GraphNode> = {}): GraphNode {
  return {
    id: over.id ?? "a.ts::foo::1",
    kind: over.kind ?? "function",
    name: over.name ?? "foo",
    qualified_name: over.qualified_name ?? over.name ?? "foo",
    file_path: over.file_path ?? "a.ts",
    language: over.language ?? "typescript",
    start_line: over.start_line ?? 1,
    start_col: 0,
    end_line: 5,
    end_col: 0,
    docstring: over.docstring ?? null,
    signature: over.signature ?? "function foo()",
    visibility: null,
    is_exported: over.is_exported ?? 0,
    is_async: 0,
    is_static: 0,
    return_type: null,
    updated_at: 0,
    ...over,
  }
}
function fileRec(path: string, over: Partial<FileRecord> = {}): FileRecord {
  return {
    path,
    content_hash: "h",
    language: over.language ?? "typescript",
    size: 1,
    modified_at: 1,
    indexed_at: 1,
    node_count: over.node_count ?? 1,
    errors: null,
  }
}

/** A fixture edge; the nullable columns default to null, as extracted rows carry them. */
function edge(e: Pick<GraphEdge, "source" | "target" | "kind" | "provenance">): GraphEdge {
  return { metadata: null, line: null, col: null, ...e }
}

/** A fixture reference; position and candidates default to null. */
function ref(
  r: Pick<
    UnresolvedRef,
    "from_node_id" | "reference_name" | "reference_kind" | "file_path" | "language"
  >
): UnresolvedRef {
  return { line: null, col: null, candidates: null, ...r }
}

/** Run a behavioral contract against a freshly-built store. */
function contract(makeStore: () => CodeGraphStore) {
  return () => {
    const s = makeStore()
    try {
      s.replaceFileGraph("a.ts", {
        nodes: [
          node({ id: "a.ts::parseConfig::1", name: "parseConfig", qualified_name: "parseConfig" }),
          node({
            id: "a.ts::Helper::9",
            name: "Helper",
            qualified_name: "Helper",
            kind: "class",
            start_line: 9,
          }),
        ],
        edges: [
          edge({
            source: "a.ts::parseConfig::1",
            target: "a.ts::Helper::9",
            kind: "calls",
            provenance: "resolved",
          }),
        ],
        unresolved: [
          ref({
            from_node_id: "a.ts::parseConfig::1",
            reference_name: "missing",
            reference_kind: "calls",
            file_path: "a.ts",
            language: "typescript",
          }),
        ],
        file: fileRec("a.ts", { node_count: 2 }),
      })

      // stats
      const st = s.stats()
      assert.equal(st.fileCount, 1)
      assert.equal(st.nodeCount, 2)
      assert.equal(st.edgeCount, 1)
      assert.equal(st.unresolvedCount, 1)
      assert.equal(st.languages.typescript, 1)

      // getNode by id + qname
      assert.equal(s.getNode("a.ts::parseConfig::1")!.name, "parseConfig")
      assert.equal(s.getNode("Helper")!.kind, "class")
      assert.equal(s.getNode("nope"), null)

      // nodesByName
      assert.equal(s.nodesByName("parseConfig").length, 1)

      // search ranks exact-ish first, excludes the file node
      const hits = s.searchNodes("parse", { limit: 5 })
      assert.ok(hits.length >= 1)
      assert.equal(hits[0]!.node.name, "parseConfig")
      assert.ok(hits.every((h) => h.node.kind !== "file"))
      // The negated BM25 rank: higher is better, best first.
      assert.ok(hits.every((h, i) => i === 0 || hits[i - 1]!.score >= h.score))
      assert.equal(s.searchNodes("", {}).length, 0)
      const onlyClass = s.searchNodes("Helper", { kind: "class" })
      assert.ok(onlyClass.every((h) => h.node.kind === "class"))

      // edges
      assert.equal(s.edgesFrom("a.ts::parseConfig::1").length, 1)
      assert.equal(s.edgesFrom("a.ts::parseConfig::1", "calls").length, 1)
      assert.equal(s.edgesFrom("a.ts::parseConfig::1", "imports").length, 0)
      assert.equal(s.edgesTo("a.ts::Helper::9").length, 1)

      // unresolved + delete
      const refs = s.unresolvedAll()
      assert.equal(refs.length, 1)
      s.deleteUnresolved([refs[0]!.id])
      assert.equal(s.unresolvedAll().length, 0)

      // re-extract same file replaces, not duplicates
      s.replaceFileGraph("a.ts", {
        nodes: [
          node({ id: "a.ts::parseConfig::1", name: "parseConfig", qualified_name: "parseConfig" }),
        ],
        edges: [],
        unresolved: [],
        file: fileRec("a.ts", { node_count: 1 }),
      })
      assert.equal(s.stats().nodeCount, 1)
      assert.equal(s.stats().edgeCount, 0)

      // deleteFile clears everything for the file
      s.deleteFile("a.ts")
      assert.equal(s.stats().fileCount, 0)
      assert.equal(s.stats().nodeCount, 0)
    } finally {
      s.close()
    }
  }
}

test("a SQLite binding loads in this runtime", () => {
  assert.ok(Database, "bun:sqlite or better-sqlite3 must load for the code graph to run")
})

test(
  "sqlite store satisfies the contract",
  contract(() => createSqliteStore(":memory:", Database!))
)

const callRef = (from: string, file: string, name: string) =>
  ref({
    from_node_id: from,
    reference_name: name,
    reference_kind: "calls",
    file_path: file,
    language: "typescript",
  })

/** Clear the dirty set the way a finished pass would, linking nothing. */
function clean(s: CodeGraphStore) {
  s.expandStaleImports()
  for (let page = s.dirtyNames(100); page.length; page = s.dirtyNames(100))
    s.relinkReferences({
      refIds: [],
      edges: [],
      resolvedIds: [],
      finishedNames: page.map((d) => d.name),
    })
}

const dirty = (s: CodeGraphStore) => s.dirtyNames(100).map((d) => `${d.name}@${d.fromId}`)

test("graph writes record what needs linking again, and from which reference on", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    assert.equal(s.resolutionCurrent(), true, "an empty index has nothing to link")
    s.replaceFileGraph("a.ts", {
      nodes: [
        node({ id: "a.ts", name: "a.ts", kind: "file" }),
        node({ id: "a.ts::foo::1", name: "foo", qualified_name: "A.foo" }),
      ],
      unresolved: [callRef("a.ts::foo::1", "a.ts", "bar"), callRef("a.ts::foo::1", "a.ts", "bar")],
      file: fileRec("a.ts"),
    })
    const [firstBar] = s.referencesNamed("bar", { limit: 1 })
    // Symbols from 0 (never a file node), a new reference's name from its first id.
    assert.deepEqual(dirty(s), ["A.foo@0", "bar@" + firstBar!.id, "foo@0"])
    assert.equal(s.resolutionCurrent(), false)
    assert.equal(s.fileCount(), 1)

    clean(s)
    assert.equal(s.resolutionCurrent(), true)
    s.insertEdges([
      edge({ source: "a.ts::foo::1", target: "a.ts", kind: "contains", provenance: "tree-sitter" }),
    ])
    assert.equal(s.resolutionCurrent(), true, "an edge is an output, not something to relink")

    // Re-indexing the file: its old and new symbols; its new references from their ids.
    s.replaceFileGraph("a.ts", {
      nodes: [node({ id: "a.ts::qux::1", name: "qux" })],
      unresolved: [callRef("a.ts::qux::1", "a.ts", "bar")],
      file: fileRec("a.ts"),
    })
    const [newBar] = s.referencesNamed("bar", { limit: 1 })
    assert.ok(newBar!.id! > firstBar!.id!, "a re-indexed file's references get new ids")
    assert.deepEqual(dirty(s), ["A.foo@0", "bar@" + newBar!.id, "foo@0", "qux@0"])
    clean(s)

    // A symbol name dirtied after a reference name keeps the lower bound: 0.
    s.insertUnresolved([callRef("a.ts::qux::1", "a.ts", "zed")])
    s.insertNodes([node({ id: "z.ts::zed::1", name: "zed", file_path: "z.ts" })])
    assert.deepEqual(dirty(s), ["zed@0"])
    clean(s)

    // A deleted file: its symbols.
    s.deleteFile("a.ts")
    assert.deepEqual(dirty(s), ["qux@0"])
    clean(s)
  } finally {
    s.close()
  }
})

test("an import linked to a file that goes away is dirtied from its own id", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    s.replaceFileGraph("lib.ts", {
      nodes: [node({ id: "lib.ts", name: "lib.ts", kind: "file", file_path: "lib.ts" })],
      file: fileRec("lib.ts"),
    })
    s.replaceFileGraph("main.ts", {
      nodes: [node({ id: "main.ts", name: "main.ts", kind: "file", file_path: "main.ts" })],
      unresolved: [
        ref({
          from_node_id: "main.ts",
          reference_name: "./lib",
          reference_kind: "imports",
          file_path: "main.ts",
          language: "typescript",
        }),
      ],
      file: fileRec("main.ts"),
    })
    const [lib] = s.referencesNamed("./lib", { limit: 1 })
    const linked = {
      ...edge({ source: "main.ts", target: "lib.ts", kind: "imports", provenance: "resolved" }),
      ref_id: lib!.id!,
    }
    clean(s)
    s.relinkReferences({
      refIds: [lib!.id!],
      edges: [linked],
      resolvedIds: [lib!.id!],
      finishedNames: [],
    })
    assert.equal(s.resolutionCurrent(), true)

    s.deleteFile("lib.ts")
    assert.deepEqual(dirty(s), [`./lib@${lib!.id}`])
    assert.deepEqual(s.edgesFrom("main.ts", "imports"), [])
  } finally {
    s.close()
  }
})

test("an added file stales every import until the imports are expanded", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    s.replaceFileGraph("main.ts", {
      nodes: [node({ id: "main.ts", name: "main.ts", kind: "file", file_path: "main.ts" })],
      unresolved: [
        ref({
          from_node_id: "main.ts",
          reference_name: "./later",
          reference_kind: "imports",
          file_path: "main.ts",
          language: "typescript",
        }),
      ],
      file: fileRec("main.ts"),
    })
    clean(s)
    s.replaceFileGraph("later.ts", { nodes: [], file: fileRec("later.ts") })
    assert.equal(s.resolutionCurrent(), false)
    assert.deepEqual(dirty(s), [], "the flag, not the names, until a pass expands it")
    s.expandStaleImports()
    assert.deepEqual(dirty(s), ["./later@0"])
    clean(s)
    assert.equal(s.resolutionCurrent(), true)
    // Re-indexing a file the index has is not an addition.
    s.replaceFileGraph("later.ts", { nodes: [], file: fileRec("later.ts") })
    assert.equal(s.resolutionCurrent(), true)
  } finally {
    s.close()
  }
})

test("relinking a batch replaces only its references' edges, all or nothing", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    s.insertNodes([
      node({ id: "a.ts::foo::1" }),
      node({ id: "b.ts::bar::1", name: "bar", file_path: "b.ts" }),
      node({ id: "b.ts::baz::1", name: "baz", file_path: "b.ts" }),
    ])
    s.insertUnresolved([
      callRef("a.ts::foo::1", "a.ts", "bar"),
      callRef("a.ts::foo::1", "a.ts", "baz"),
    ])
    const [bar] = s.referencesNamed("bar", { limit: 5 })
    const [baz] = s.referencesNamed("baz", { limit: 5 })
    const link = (target: string, refId: number) => ({
      ...edge({ source: "a.ts::foo::1", target, kind: "calls", provenance: "resolved" }),
      ref_id: refId,
    })
    s.insertEdges([
      edge({
        source: "a.ts::foo::1",
        target: "b.ts::bar::1",
        kind: "contains",
        provenance: "tree-sitter",
      }),
    ])
    s.relinkReferences({
      refIds: [bar!.id!, baz!.id!],
      edges: [link("b.ts::bar::1", bar!.id!), link("b.ts::baz::1", baz!.id!)],
      resolvedIds: [bar!.id!, baz!.id!],
      finishedNames: ["bar", "baz", "foo"],
    })
    assert.equal(s.edgesFrom("a.ts::foo::1").length, 3)
    assert.equal(s.unresolvedAll().length, 0)
    assert.equal(s.resolutionCurrent(), true)

    // Relinking bar to nothing replaces bar's edge and mark only.
    s.relinkReferences({ refIds: [bar!.id!], edges: [], resolvedIds: [], finishedNames: [] })
    const shown = () =>
      s
        .edgesFrom("a.ts::foo::1")
        .map((e) => `${e.kind} ${e.target}`)
        .sort()
    assert.deepEqual(shown(), ["calls b.ts::baz::1", "contains b.ts::bar::1"])
    assert.deepEqual(
      s.unresolvedAll().map((r) => r.reference_name),
      ["bar"]
    )

    // A batch that fails writes nothing and keeps its names dirty.
    s.insertNodes([node({ id: "c.ts::bar::1", name: "bar", file_path: "c.ts" })])
    assert.throws(() =>
      s.relinkReferences({
        refIds: [bar!.id!],
        edges: [link("c.ts::bar::1", bar!.id!)],
        resolvedIds: [bar!.id!, bar!.id!],
        finishedNames: ["bar"],
      })
    )
    assert.equal(s.edgesFrom("a.ts::foo::1").length, 2)
    assert.deepEqual(dirty(s), ["bar@0"])

    // More ids than one IN batch holds.
    const many = Array.from({ length: 1_203 }, (_, i) => i + 10_000)
    s.relinkReferences({ refIds: many, edges: [], resolvedIds: [], finishedNames: ["bar"] })
    assert.deepEqual(dirty(s), [])

    // Deleting a reference drops its edge and changes nothing else to resolve.
    s.relinkReferences({
      refIds: [bar!.id!],
      edges: [link("c.ts::bar::1", bar!.id!)],
      resolvedIds: [bar!.id!],
      finishedNames: [],
    })
    s.deleteUnresolved([bar!.id])
    assert.deepEqual(shown(), ["calls b.ts::baz::1", "contains b.ts::bar::1"])
    assert.deepEqual(dirty(s), [])
    assert.deepEqual(s.referencesNamed("bar", { limit: 5 }), [])
  } finally {
    s.close()
  }
})

test("references read back by name in id order, from and after an id", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    s.insertUnresolved(
      ["x", "y", "x", "x", "y", "x"].map((name) => callRef("a.ts::foo::1", "a.ts", name))
    )
    const ids = (page: { fromId?: number; afterId?: number; limit: number }) =>
      s.referencesNamed("x", page).map((r) => r.id)
    const all = ids({ limit: 10 })
    assert.equal(all.length, 4)
    assert.deepEqual(
      all,
      [...all].sort((a, b) => a! - b!)
    )
    assert.deepEqual(ids({ limit: 2 }), all.slice(0, 2))
    assert.deepEqual(ids({ afterId: all[1]!, limit: 10 }), all.slice(2))
    assert.deepEqual(ids({ fromId: all[2]!, limit: 10 }), all.slice(2))
  } finally {
    s.close()
  }
})

test("an index file from an older layout is deleted and built again", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-layout-"))
  const dbPath = path.join(dir, "codegraph.db")
  try {
    // v1: edges without the reference they link.
    const old = new Database!(dbPath)
    old.exec(
      "CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, metadata TEXT, line INTEGER, col INTEGER, provenance TEXT); INSERT INTO edges (source, target, kind) VALUES ('a', 'b', 'calls'); PRAGMA user_version = 1;"
    )
    old.close()
    fs.writeFileSync(`${dbPath}-wal`, "stale")
    const s = createSqliteStore(dbPath, Database!)
    try {
      assert.equal(s.stats().edgeCount, 0)
      s.insertNodes([node()])
      assert.deepEqual(dirty(s), ["foo@0"])
    } finally {
      s.close()
    }
    const reopened = createSqliteStore(dbPath, Database!)
    try {
      assert.deepEqual(dirty(reopened), ["foo@0"], "the current layout is kept")
    } finally {
      reopened.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the write lease has one owner at a time, until it expires or is released", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    assert.equal(s.writeLease(), null)
    assert.equal(s.acquireWriteLease("a", 1_000, 60_000), true)
    assert.deepEqual(s.writeLease(), { owner: "a", expiresAt: 61_000 })
    assert.equal(s.acquireWriteLease("b", 2_000, 60_000), false, "a live lease is a's")
    assert.equal(s.acquireWriteLease("a", 30_000, 60_000), true, "its owner renews it")
    assert.deepEqual(s.writeLease(), { owner: "a", expiresAt: 90_000 })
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

test("a reader opens only an index already at the current layout, and writes nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-reader-"))
  const dbPath = path.join(dir, "codegraph.db")
  try {
    assert.throws(() => createStore({ dbPath, reader: true }), "no file: nothing to read")
    assert.equal(fs.existsSync(dbPath), false, "a reader creates no file")

    const old = new Database!(dbPath)
    old.exec("CREATE TABLE edges (id INTEGER); PRAGMA user_version = 1;")
    old.close()
    assert.throws(() => createStore({ dbPath, reader: true }), IndexLayoutNotReadyError)
    const untouched = new Database!(dbPath)
    assert.deepEqual(untouched.prepare("PRAGMA user_version").get(), { user_version: 1 })
    untouched.close()

    const writer = createStore({ dbPath })
    writer.insertNodes([node()])
    const reader = createStore({ dbPath, reader: true })
    try {
      assert.equal(reader.getNode("a.ts::foo::1")?.name, "foo")
      writer.insertNodes([node({ id: "a.ts::bar::2", name: "bar" })])
      assert.equal(reader.getNode("a.ts::bar::2")?.name, "bar", "a reader sees committed writes")
    } finally {
      reader.close()
      writer.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a file another connection holds is never deleted to be rebuilt", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-busy-"))
  const dbPath = path.join(dir, "codegraph.db")
  fs.writeFileSync(dbPath, "another process's index")
  try {
    const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
    assert.equal(isSqliteBusy(busy), true)
    assert.equal(
      isSqliteBusy(Object.assign(new Error("x"), { code: "SQLITE_LOCKED_SHAREDCACHE" })),
      true
    )
    assert.equal(isSqliteBusy(Object.assign(new Error("x"), { code: "SQLITE_CORRUPT" })), false)
    assert.equal(isSqliteBusy(null), false)
    class Locked {
      constructor() {
        throw busy
      }
    }
    assert.throws(
      () => createStore({ dbPath, loadBinding: () => Locked as unknown as SqliteDatabaseCtor }),
      (error: unknown) => error === busy
    )
    assert.equal(fs.readFileSync(dbPath, "utf8"), "another process's index")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a file mid-layout by another connection is waited for, then found current", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-layout-race-"))
  const dbPath = path.join(dir, "codegraph.db")
  try {
    const first = createSqliteStore(dbPath, Database!)
    first.insertNodes([node()])
    // A second open finds the current layout and keeps what the first wrote,
    // instead of taking the file for an old one.
    const second = createSqliteStore(dbPath, Database!)
    try {
      assert.equal(second.getNode("a.ts::foo::1")?.name, "foo")
    } finally {
      second.close()
      first.close()
    }
    const raw = new Database!(dbPath)
    try {
      assert.deepEqual(raw.prepare("PRAGMA journal_mode").get(), { journal_mode: "wal" })
      assert.deepEqual(raw.prepare("PRAGMA user_version").get(), { user_version: SCHEMA_VERSION })
    } finally {
      raw.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("createStore opens the SQLite store", () => {
  const s = createStore({ dbPath: ":memory:" })
  assert.equal(s.binding, "sqlite")
  s.close()
})

test("createStore reports the code domain unavailable without a SQLite binding", () => {
  assert.throws(
    () => createStore({ dbPath: ":memory:", loadBinding: () => null }),
    (error: unknown) =>
      error instanceof CodeGraphUnavailableError &&
      error.reason === "no-sqlite-binding" &&
      /no SQLite binding/.test(error.message)
  )
})

function tempIndexPath(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cg-store-")), "codegraph.db")
}

test("createStore deletes a corrupt index and rebuilds it once", () => {
  const dbPath = tempIndexPath()
  fs.writeFileSync(dbPath, "not a sqlite database")
  fs.writeFileSync(`${dbPath}-wal`, "stale write-ahead log")
  const s = createStore({ dbPath })
  try {
    assert.equal(s.binding, "sqlite")
    s.upsertFile(fileRec("a.ts"))
    assert.equal(s.getFile("a.ts")!.path, "a.ts")
  } finally {
    s.close()
  }
})

test("createStore gives up after one rebuild and says why", () => {
  const dbPath = tempIndexPath()
  let opens = 0
  const Unopenable = class {
    constructor() {
      opens += 1
      throw new Error("database is locked")
    }
  } as unknown as SqliteDatabaseCtor
  assert.throws(
    () => createStore({ dbPath, loadBinding: () => Unopenable }),
    (error: unknown) =>
      error instanceof CodeGraphUnavailableError &&
      error.reason === "index-unopenable" &&
      /database is locked/.test(error.message)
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
  } as unknown as SqliteDatabaseCtor
  assert.throws(
    () => createStore({ dbPath: ":memory:", loadBinding: () => Unopenable }),
    (error: unknown) =>
      error instanceof CodeGraphUnavailableError && error.reason === "index-unopenable"
  )
  assert.equal(opens, 1)
})

test("toFtsQuery builds OR-of-prefix tokens and rejects empties", () => {
  assert.equal(toFtsQuery("getUser name"), '"getUser"* OR "name"*')
  // Any script's letters, so a Chinese heading is searchable.
  assert.equal(toFtsQuery("检索 设置!"), '"检索"* OR "设置"*')
  assert.equal(toFtsQuery("   "), null)
  assert.equal(toFtsQuery(null), null)
})

test(
  "search binds only declared parameters and filters literal fallback before limit",
  { skip: !Database },
  () => {
    let fallback = false
    class Strict extends Database! {
      override prepare(sql: string) {
        const statement = super.prepare(sql)
        if (!sql.includes("nodes_fts MATCH")) return statement
        const all = statement.all.bind(statement)
        statement.all = (args: object) => {
          if (fallback || Object.keys(args).some((k) => !sql.includes("@" + k)))
            throw Error("invalid search")
          return all(args)
        }
        return statement
      }
    }
    const store = createSqliteStore(":memory:", Strict)
    try {
      store.replaceFileGraph("a.ts", {
        nodes: [
          node({ id: "first", name: "parse_config" }),
          node({ id: "second", name: "parseXconfig", kind: "class" }),
          node({ id: "third", name: "parse_config", kind: "class" }),
        ],
        edges: [],
        unresolved: [],
        file: fileRec("a.ts", { node_count: 3 }),
      })
      assert.ok(store.searchNodes("parse").some((hit) => hit.score > 0))
      fallback = true
      assert.equal(
        store.searchNodes("parse_config", { kind: "class", limit: 1 })[0]?.node.id,
        "third"
      )
    } finally {
      store.close()
    }
  }
)

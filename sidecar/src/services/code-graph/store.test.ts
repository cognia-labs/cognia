// The store contract, run against the SQLite store (the code graph's only
// backend), and the facade's open/rebuild/unavailable behaviour (D17).

import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { CodeGraphUnavailableError, createStore, loadSqliteBinding } from "./store.ts"
import { createSqliteStore, toFtsQuery } from "./store-sqlite.ts"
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

test("references page by distinct name and read back resolved or not", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    const call = (name: string) =>
      ref({
        from_node_id: "a.ts::foo::1",
        reference_name: name,
        reference_kind: "calls",
        file_path: "a.ts",
        language: "typescript",
      })
    s.insertUnresolved(["delta", "alpha", "charlie", "alpha", "bravo"].map(call))
    assert.deepEqual(s.referenceNamesAfter(null, 2), ["alpha", "bravo"])
    assert.deepEqual(s.referenceNamesAfter("bravo", 2), ["charlie", "delta"])
    assert.deepEqual(s.referenceNamesAfter("delta", 2), [])
    assert.deepEqual(s.referencesNamed([]), [])

    const alphas = s.referencesNamed(["charlie", "alpha"])
    assert.deepEqual(
      alphas.map((r) => r.reference_name),
      ["alpha", "alpha", "charlie"]
    )
    assert.ok(alphas[0]!.id! < alphas[1]!.id!, "same-named references come in id order")

    // A reference marked resolved is still read back for the next pass.
    s.rebuildResolvedReferences((write) => write([], [alphas[0]!.id!]))
    assert.equal(s.unresolvedAll().length, 4)
    assert.equal(s.referencesNamed(["alpha"]).length, 2)
  } finally {
    s.close()
  }
})

test("rebuilding resolved references keeps extracted edges and is all-or-nothing", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    s.insertNodes([node({ id: "a.ts::foo::1" }), node({ id: "b.ts::bar::1", name: "bar" })])
    s.insertUnresolved([
      ref({
        from_node_id: "a.ts::foo::1",
        reference_name: "bar",
        reference_kind: "calls",
        file_path: "a.ts",
        language: "typescript",
      }),
    ])
    const [bar] = s.referencesNamed(["bar"])
    s.insertEdges([
      edge({
        source: "a.ts::foo::1",
        target: "b.ts::bar::1",
        kind: "contains",
        provenance: "extracted",
      }),
    ])
    const resolved = edge({
      source: "a.ts::foo::1",
      target: "b.ts::bar::1",
      kind: "calls",
      provenance: "resolved",
    })
    s.rebuildResolvedReferences((write) => {
      write([resolved], [])
      write([{ ...resolved, kind: "references", provenance: "resolved-ambiguous" }], [bar!.id!])
    })
    assert.deepEqual(
      s
        .edgesFrom("a.ts::foo::1")
        .map((e) => e.provenance)
        .sort(),
      ["extracted", "resolved", "resolved-ambiguous"]
    )
    assert.equal(s.unresolvedAll().length, 0)

    // A pass that fails halfway leaves the previous pass's graph in place.
    assert.throws(
      () =>
        s.rebuildResolvedReferences((write) => {
          write([], [])
          throw new Error("interrupted")
        }),
      /interrupted/
    )
    assert.equal(s.edgesFrom("a.ts::foo::1").length, 3)
    assert.equal(s.unresolvedAll().length, 0)

    // An empty pass clears every synthesized edge and mark, nothing else.
    s.rebuildResolvedReferences(() => {})
    assert.deepEqual(
      s.edgesFrom("a.ts::foo::1").map((e) => e.provenance),
      ["extracted"]
    )
    assert.equal(s.unresolvedAll().length, 1)
  } finally {
    s.close()
  }
})

test("the resolution is current only between a finished pass and the next graph write", () => {
  const s = createSqliteStore(":memory:", Database!)
  try {
    assert.equal(s.resolutionCurrent(), false, "a new index has never been resolved")
    s.rebuildResolvedReferences(() => {})
    assert.equal(s.resolutionCurrent(), true)

    const graph = { nodes: [node()], file: fileRec("a.ts") }
    const writes: [string, () => void][] = [
      ["replaceFileGraph", () => s.replaceFileGraph("a.ts", graph)],
      ["deleteFile", () => s.deleteFile("a.ts")],
      ["insertNodes", () => s.insertNodes([node({ id: "b.ts::bar::1", name: "bar" })])],
      ["insertEdges", () => s.insertEdges([])],
      [
        "insertUnresolved",
        () =>
          s.insertUnresolved([
            ref({
              from_node_id: "b.ts::bar::1",
              reference_name: "foo",
              reference_kind: "calls",
              file_path: "b.ts",
              language: "typescript",
            }),
          ]),
      ],
      ["deleteUnresolved", () => s.deleteUnresolved([s.unresolvedAll()[0]!.id])],
    ]
    for (const [name, write] of writes) {
      s.rebuildResolvedReferences(() => {})
      write()
      assert.equal(s.resolutionCurrent(), false, `${name} marks the resolution stale`)
    }

    // An interrupted pass leaves it stale.
    assert.throws(() =>
      s.rebuildResolvedReferences(() => {
        throw new Error("interrupted")
      })
    )
    assert.equal(s.resolutionCurrent(), false)
  } finally {
    s.close()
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

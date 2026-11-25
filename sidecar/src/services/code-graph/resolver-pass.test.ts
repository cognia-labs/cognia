import test from "node:test"
import assert from "node:assert/strict"

import { createStore } from "./store.ts"
import type { GraphNode, UnresolvedRef } from "./store.ts"
import { createImportResolver, resolvePending, resolveImportTarget } from "./resolver-pass.ts"

function n(over: Pick<GraphNode, "id" | "name" | "file_path"> & Partial<GraphNode>): GraphNode {
  return {
    id: over.id,
    kind: over.kind ?? "function",
    name: over.name,
    qualified_name: over.qualified_name ?? over.name,
    file_path: over.file_path,
    language: "typescript",
    start_line: over.start_line ?? 1,
    start_col: 0,
    end_line: 2,
    end_col: 0,
    docstring: null,
    signature: over.name,
    visibility: null,
    is_exported: over.is_exported ?? 0,
    is_async: 0,
    is_static: 0,
    return_type: null,
    updated_at: 0,
  }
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

test("a pass is a no-op on an empty store", async () => {
  const s = createStore({ dbPath: ":memory:" })
  assert.deepEqual(await resolvePending(s), { resolved: 0, edgesAdded: 0, remaining: 0 })
})

test("resolves a cross-file call and retains the reference for future re-resolution", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([
    n({ id: "caller.ts::useFmt::1", name: "useFmt", file_path: "caller.ts" }),
    n({ id: "fmt.ts::format::1", name: "format", file_path: "fmt.ts", is_exported: 1 }),
  ])
  s.upsertFile({
    path: "caller.ts",
    content_hash: "h",
    language: "typescript",
    size: 1,
    modified_at: 1,
    indexed_at: 1,
    node_count: 1,
    errors: null,
  })
  s.upsertFile({
    path: "fmt.ts",
    content_hash: "h",
    language: "typescript",
    size: 1,
    modified_at: 1,
    indexed_at: 1,
    node_count: 1,
    errors: null,
  })
  s.insertUnresolved([
    ref({
      from_node_id: "caller.ts::useFmt::1",
      reference_name: "format",
      reference_kind: "calls",
      file_path: "caller.ts",
      language: "typescript",
    }),
  ])
  const res = await resolvePending(s)
  assert.equal(res.resolved, 1)
  assert.equal(res.remaining, 0)
  const edge = s.edgesFrom("caller.ts::useFmt::1", "calls")[0]!
  assert.equal(edge.target, "fmt.ts::format::1")
  assert.equal(edge.provenance, "resolved")
  assert.equal(s.unresolvedAll().length, 0)
  assert.equal(s.referencesNamed("format", { limit: 10 }).length, 1)
})

test("unknown reference stays unresolved for a later pass", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([n({ id: "a.ts::x::1", name: "x", file_path: "a.ts" })])
  s.insertUnresolved([
    ref({
      from_node_id: "a.ts::x::1",
      reference_name: "thirdPartyThing",
      reference_kind: "calls",
      file_path: "a.ts",
      language: "typescript",
    }),
  ])
  const res = await resolvePending(s)
  assert.equal(res.resolved, 0)
  assert.equal(res.remaining, 1)
  assert.equal(s.unresolvedAll().length, 1)
})

test("ambiguous targets pick a best candidate and record the alternatives", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([
    n({ id: "caller.ts::c::1", name: "c", file_path: "caller.ts" }),
    n({ id: "a.ts::run::1", name: "run", file_path: "a.ts", is_exported: 0 }),
    n({ id: "caller.ts::run::5", name: "run", file_path: "caller.ts", start_line: 5 }), // same-file → preferred
  ])
  s.insertUnresolved([
    ref({
      from_node_id: "caller.ts::c::1",
      reference_name: "run",
      reference_kind: "calls",
      file_path: "caller.ts",
      language: "typescript",
    }),
  ])
  await resolvePending(s)
  const edge = s.edgesFrom("caller.ts::c::1", "calls")[0]!
  assert.equal(edge.target, "caller.ts::run::5") // same file wins
  assert.equal(edge.provenance, "resolved-ambiguous")
  // The one other same-named node, counted: it is one nodesByName("run") away.
  assert.deepEqual(JSON.parse(edge.metadata ?? "null"), { alternatives: 1 })
})

test("self-referential calls are not linked", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([n({ id: "a.ts::recur::1", name: "recur", file_path: "a.ts" })])
  s.insertUnresolved([
    ref({
      from_node_id: "a.ts::recur::1",
      reference_name: "recur",
      reference_kind: "calls",
      file_path: "a.ts",
      language: "typescript",
    }),
  ])
  const res = await resolvePending(s)
  assert.equal(res.resolved, 0)
})

test("resolves an inheritance ref to a class node", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([
    n({ id: "a.ts::Child::1", name: "Child", kind: "class", file_path: "a.ts" }),
    n({
      id: "base.ts::Base::1",
      name: "Base",
      kind: "class",
      file_path: "base.ts",
      is_exported: 1,
    }),
  ])
  s.insertUnresolved([
    ref({
      from_node_id: "a.ts::Child::1",
      reference_name: "Base",
      reference_kind: "extends",
      file_path: "a.ts",
      language: "typescript",
    }),
  ])
  await resolvePending(s)
  const edge = s.edgesFrom("a.ts::Child::1", "extends")[0]!
  assert.equal(edge.target, "base.ts::Base::1")
})

test("resolveImportTarget: JS relative specifier with extension + index probing", () => {
  const files = new Set(["src/fmt.ts", "src/util/index.ts"])
  assert.equal(
    resolveImportTarget({ reference_name: "./fmt", file_path: "src/app.ts" }, files),
    "src/fmt.ts"
  )
  assert.equal(
    resolveImportTarget({ reference_name: "./util", file_path: "src/app.ts" }, files),
    "src/util/index.ts"
  )
  assert.equal(
    resolveImportTarget({ reference_name: "./missing", file_path: "src/app.ts" }, files),
    null
  )
})

test("resolveImportTarget: python dotted + rust crate path suffix match", () => {
  const py = new Set(["pkg/a/b.py"])
  assert.equal(
    resolveImportTarget({ reference_name: "a.b", file_path: "pkg/main.py" }, py),
    "pkg/a/b.py"
  )
  const rs = new Set(["src/foo/mod.rs"])
  assert.equal(
    resolveImportTarget({ reference_name: "crate::foo", file_path: "src/lib.rs" }, rs),
    "src/foo/mod.rs"
  )
})

test("a pass links a resolvable import edge between file nodes", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([
    {
      id: "app.ts",
      kind: "file",
      name: "app.ts",
      qualified_name: "app.ts",
      file_path: "app.ts",
      language: "typescript",
      start_line: 1,
      start_col: 0,
      end_line: 1,
      end_col: 0,
      docstring: null,
      signature: null,
      visibility: null,
      is_exported: 0,
      is_async: 0,
      is_static: 0,
      return_type: null,
      updated_at: 0,
    },
    {
      id: "fmt.ts",
      kind: "file",
      name: "fmt.ts",
      qualified_name: "fmt.ts",
      file_path: "fmt.ts",
      language: "typescript",
      start_line: 1,
      start_col: 0,
      end_line: 1,
      end_col: 0,
      docstring: null,
      signature: null,
      visibility: null,
      is_exported: 0,
      is_async: 0,
      is_static: 0,
      return_type: null,
      updated_at: 0,
    },
  ])
  s.upsertFile({
    path: "app.ts",
    content_hash: "h",
    language: "typescript",
    size: 1,
    modified_at: 1,
    indexed_at: 1,
    node_count: 0,
    errors: null,
  })
  s.upsertFile({
    path: "fmt.ts",
    content_hash: "h",
    language: "typescript",
    size: 1,
    modified_at: 1,
    indexed_at: 1,
    node_count: 0,
    errors: null,
  })
  s.insertUnresolved([
    ref({
      from_node_id: "app.ts",
      reference_name: "./fmt",
      reference_kind: "imports",
      file_path: "app.ts",
      language: "typescript",
    }),
  ])
  await resolvePending(s)
  const edge = s.edgesFrom("app.ts", "imports")[0]!
  assert.equal(edge.target, "fmt.ts")
})

/** Every synthesized edge, in a stable order, for comparing passes. */
function resolvedEdges(s: ReturnType<typeof createStore>, sources: readonly string[]) {
  return sources
    .flatMap((id) => s.edgesFrom(id))
    .filter((e) => e.provenance !== "extracted")
    .map((e) => `${e.source} -${e.kind}-> ${e.target} ${e.provenance} ${e.metadata ?? ""}`)
    .sort()
}

test("a pass paged one name at a time links exactly what one page links", async () => {
  const build = () => {
    const s = createStore({ dbPath: ":memory:" })
    s.insertNodes([
      n({ id: "a.ts::main::1", name: "main", file_path: "a.ts" }),
      n({ id: "b.ts::alpha::1", name: "alpha", file_path: "b.ts", is_exported: 1 }),
      n({ id: "b.ts::beta::1", name: "beta", file_path: "b.ts" }),
      n({ id: "c.ts::beta::1", name: "beta", file_path: "c.ts", is_exported: 1 }),
      n({ id: "c.ts::gamma::1", name: "gamma", file_path: "c.ts" }),
    ])
    for (const name of ["gamma", "alpha", "beta", "missing", "beta", "alpha"]) {
      s.insertUnresolved([
        ref({
          from_node_id: "a.ts::main::1",
          reference_name: name,
          reference_kind: "calls",
          file_path: "a.ts",
          language: "typescript",
        }),
      ])
    }
    return s
  }
  const whole = build()
  const paged = build()
  assert.deepEqual(await resolvePending(whole), { resolved: 5, edgesAdded: 5, remaining: 1 })
  assert.deepEqual(await resolvePending(paged, { pageNames: 1 }), {
    resolved: 5,
    edgesAdded: 5,
    remaining: 1,
  })
  assert.deepEqual(resolvedEdges(paged, ["a.ts::main::1"]), resolvedEdges(whole, ["a.ts::main::1"]))
  assert.equal(paged.unresolvedAll().length, 1)
})

test("a second pass with nothing changed leaves the edges as they are", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([
    n({ id: "a.ts::main::1", name: "main", file_path: "a.ts" }),
    n({ id: "b.ts::helper::1", name: "helper", file_path: "b.ts" }),
  ])
  s.insertEdges([
    {
      source: "a.ts::main::1",
      target: "b.ts::helper::1",
      kind: "contains",
      metadata: null,
      line: null,
      col: null,
      provenance: "extracted",
    },
  ])
  s.insertUnresolved([
    ref({
      from_node_id: "a.ts::main::1",
      reference_name: "helper",
      reference_kind: "calls",
      file_path: "a.ts",
      language: "typescript",
    }),
  ])
  await resolvePending(s, { pageNames: 1 })
  const first = s.edgesFrom("a.ts::main::1")
  await resolvePending(s, { pageNames: 1 })
  const second = s.edgesFrom("a.ts::main::1")
  assert.equal(second.length, 2)
  assert.deepEqual(
    second.map((e) => e.provenance).sort(),
    ["extracted", "resolved"],
    "the extracted edge survives, the resolved one is not doubled"
  )
  // Rows read back carry their row id, which a rewrite renews; compare the rest.
  const columns = (edges: typeof first) =>
    edges.map((e) => [e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance])
  assert.deepEqual(columns(second), columns(first))
})

test("one name's ranking serves each referring file and each reference kind", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([
    n({ id: "a.ts::callA::1", name: "callA", file_path: "a.ts" }),
    n({ id: "b.ts::callB::1", name: "callB", file_path: "b.ts" }),
    n({ id: "d.ts::Child::1", name: "Child", kind: "class", file_path: "d.ts" }),
    n({ id: "a.ts::Widget::5", name: "Widget", file_path: "a.ts", start_line: 5 }),
    n({ id: "b.ts::Widget::5", name: "Widget", file_path: "b.ts", start_line: 5 }),
    n({ id: "c.ts::Widget::1", name: "Widget", kind: "class", file_path: "c.ts" }),
  ])
  const call = (from: string, file: string) =>
    ref({
      from_node_id: from,
      reference_name: "Widget",
      reference_kind: "calls",
      file_path: file,
      language: "typescript",
    })
  s.insertUnresolved([
    call("a.ts::callA::1", "a.ts"),
    call("b.ts::callB::1", "b.ts"),
    ref({
      from_node_id: "d.ts::Child::1",
      reference_name: "Widget",
      reference_kind: "extends",
      file_path: "d.ts",
      language: "typescript",
    }),
  ])
  await resolvePending(s)
  // Each caller's own file wins; with none in the file, a class wins for `extends`.
  assert.equal(s.edgesFrom("a.ts::callA::1", "calls")[0]!.target, "a.ts::Widget::5")
  assert.equal(s.edgesFrom("b.ts::callB::1", "calls")[0]!.target, "b.ts::Widget::5")
  const inherits = s.edgesFrom("d.ts::Child::1", "extends")[0]!
  assert.equal(inherits.target, "c.ts::Widget::1")
  assert.deepEqual(JSON.parse(inherits.metadata ?? "null"), { alternatives: 2 })
})

test("without a same-file candidate, calls prefer exported functions, then the first name", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([
    n({ id: "z.ts::caller::1", name: "caller", file_path: "z.ts" }),
    n({ id: "a.ts::load::1", name: "load", kind: "class", file_path: "a.ts", is_exported: 1 }),
    n({ id: "b.ts::load::1", name: "load", qualified_name: "b.load", file_path: "b.ts" }),
    n({
      id: "c.ts::load::1",
      name: "load",
      qualified_name: "c.load",
      file_path: "c.ts",
      is_exported: 1,
    }),
    n({ id: "d.ts::load::1", name: "load", qualified_name: "a.load", file_path: "d.ts" }),
  ])
  s.insertUnresolved([
    ref({
      from_node_id: "z.ts::caller::1",
      reference_name: "load",
      reference_kind: "calls",
      file_path: "z.ts",
      language: "typescript",
    }),
  ])
  await resolvePending(s)
  assert.equal(s.edgesFrom("z.ts::caller::1", "calls")[0]!.target, "c.ts::load::1")
})

test("import suffix matching keeps the first matching file in file order", () => {
  const rust = (spec: string) => ({ reference_name: spec, file_path: "src/lib.rs" })
  const modFirst = createImportResolver(["src/net/foo/mod.rs", "src/foo.rs"])
  const plainFirst = createImportResolver(["src/foo.rs", "src/net/foo/mod.rs"])
  assert.equal(modFirst(rust("crate::foo")), "src/net/foo/mod.rs")
  assert.equal(plainFirst(rust("crate::foo")), "src/foo.rs")
  // Multi-segment tails match on whole segments only.
  const files = createImportResolver(["pkg/xa/b.py", "pkg/a/b.py", "a/b.py"])
  assert.equal(files({ reference_name: "a.b", file_path: "main.py" }), "pkg/a/b.py")
  assert.equal(files({ reference_name: "pkg.a.b", file_path: "main.py" }), "pkg/a/b.py")
  assert.equal(files({ reference_name: "c", file_path: "main.py" }), null)
  // A whole path with no directory matches itself.
  const root = createImportResolver(["util.py"])
  assert.equal(root({ reference_name: "util", file_path: "main.py" }), "util.py")
  // A `mod` file needs a directory above its module name.
  assert.equal(createImportResolver(["foo/mod.rs"])(rust("crate::foo")), null)
})

test("one resolver answers many imports from its index", () => {
  const paths = Array.from({ length: 2000 }, (_, i) => `pkg/m${i}/leaf.py`)
  const resolve = createImportResolver(paths)
  for (let i = 0; i < 2000; i += 1) {
    assert.equal(
      resolve({ reference_name: `m${i}.leaf`, file_path: "main.py" }),
      `pkg/m${i}/leaf.py`
    )
  }
  assert.equal(resolve({ reference_name: "./leaf", file_path: "pkg/m7/x.py" }), null)
})

test("a pass writes a bounded batch per transaction, splitting a heavy name", async () => {
  const s = createStore({ dbPath: ":memory:" })
  s.insertNodes([
    n({ id: "main.ts::main::1", name: "main", file_path: "main.ts" }),
    n({ id: "lib.ts::load::1", name: "load", file_path: "lib.ts" }),
  ])
  s.insertUnresolved(
    Array.from({ length: 7 }, () =>
      ref({
        from_node_id: "main.ts::main::1",
        reference_name: "load",
        reference_kind: "calls",
        file_path: "main.ts",
        language: "typescript",
      })
    )
  )
  const limits: number[] = []
  const batches: { refs: number; finished: readonly string[] }[] = []
  const watched = new Proxy(s, {
    get(target, prop, receiver) {
      if (prop === "unresolvedAll" || prop === "allNodes")
        throw new Error(`a pass must not read ${String(prop)}`)
      if (prop === "referencesNamed")
        return (name: string, page: { fromId?: number; afterId?: number; limit: number }) => {
          limits.push(page.limit)
          return target.referencesNamed(name, page)
        }
      if (prop === "relinkReferences")
        return (change: Parameters<typeof target.relinkReferences>[0]) => {
          batches.push({ refs: change.refIds.length, finished: change.finishedNames })
          return target.relinkReferences(change)
        }
      return Reflect.get(target, prop, receiver)
    },
  })
  let yields = 0
  assert.deepEqual(
    await resolvePending(watched, {
      pageReferences: 3,
      yieldBetweenPages: async () => {
        yields += 1
      },
    }),
    { resolved: 7, edgesAdded: 7, remaining: 0 }
  )
  // `load` spans three transactions and is cleared with its last; `main` has none.
  assert.deepEqual(batches, [
    { refs: 3, finished: [] },
    { refs: 3, finished: [] },
    { refs: 1, finished: ["load", "main"] },
  ])
  assert.ok(limits.every((limit) => limit >= 1 && limit <= 3))
  assert.equal(yields, 3, "the pass yields after every transaction")
  assert.equal(s.resolutionCurrent(), true)
})

/** Index `path` the way a sync does: its file node, symbols and references in one write. */
function put(
  s: ReturnType<typeof createStore>,
  path: string,
  symbols: GraphNode[],
  refs: UnresolvedRef[] = []
) {
  s.replaceFileGraph(path, {
    nodes: [n({ id: path, name: path, kind: "file", file_path: path }), ...symbols],
    edges: [],
    unresolved: refs,
    file: {
      path,
      content_hash: "h",
      language: "typescript",
      size: 1,
      modified_at: 1,
      indexed_at: 1,
      node_count: symbols.length,
      errors: null,
    },
  })
}

const calls = (from: string, file: string, name: string) =>
  ref({
    from_node_id: from,
    reference_name: name,
    reference_kind: "calls",
    file_path: file,
    language: "typescript",
  })
const imports = (file: string, spec: string) =>
  ref({
    from_node_id: file,
    reference_name: spec,
    reference_kind: "imports",
    file_path: file,
    language: "typescript",
  })

function repo() {
  const s = createStore({ dbPath: ":memory:" })
  put(s, "lib.ts", [
    n({ id: "lib.ts::alpha::1", name: "alpha", file_path: "lib.ts" }),
    n({ id: "lib.ts::beta::2", name: "beta", file_path: "lib.ts", start_line: 2 }),
  ])
  put(s, "other.ts", [n({ id: "other.ts::gamma::1", name: "gamma", file_path: "other.ts" })])
  put(
    s,
    "main.ts",
    [n({ id: "main.ts::main::1", name: "main", file_path: "main.ts" })],
    [
      calls("main.ts::main::1", "main.ts", "alpha"),
      calls("main.ts::main::1", "main.ts", "beta"),
      calls("main.ts::main::1", "main.ts", "gamma"),
      imports("main.ts", "./lib"),
    ]
  )
  return s
}

const targets = (s: ReturnType<typeof createStore>, from: string, kind: string) =>
  s
    .edgesFrom(from, kind)
    .map((e) => e.target)
    .sort()

test("after a file changes, a pass relinks only the names that file touched", async () => {
  const s = repo()
  await resolvePending(s)
  assert.equal(s.resolutionCurrent(), true)
  const gammaEdge = s
    .edgesFrom("main.ts::main::1", "calls")
    .find((e) => e.target.includes("gamma"))!

  // beta moves down a line, so its node id changes.
  put(s, "lib.ts", [
    n({ id: "lib.ts::alpha::1", name: "alpha", file_path: "lib.ts" }),
    n({ id: "lib.ts::beta::3", name: "beta", file_path: "lib.ts", start_line: 3 }),
  ])
  assert.equal(s.resolutionCurrent(), false)
  // alpha and beta (lib.ts's symbols) and ./lib (linked into lib.ts); not gamma.
  assert.deepEqual(await resolvePending(s), { resolved: 3, edgesAdded: 3, remaining: 0 })
  assert.equal(s.resolutionCurrent(), true)
  assert.deepEqual(targets(s, "main.ts::main::1", "calls"), [
    "lib.ts::alpha::1",
    "lib.ts::beta::3",
    "other.ts::gamma::1",
  ])
  assert.deepEqual(targets(s, "main.ts", "imports"), ["lib.ts"])
  const gammaAfter = s
    .edgesFrom("main.ts::main::1", "calls")
    .find((e) => e.target.includes("gamma"))!
  assert.equal(
    (gammaAfter as { id?: number }).id,
    (gammaEdge as { id?: number }).id,
    "an untouched name keeps its edge row"
  )
})

test("a new definition elsewhere rebinds the callers of its name", async () => {
  const s = repo()
  await resolvePending(s)
  // A same-file alpha now wins over lib.ts's for main's call.
  put(
    s,
    "main.ts",
    [
      n({ id: "main.ts::main::1", name: "main", file_path: "main.ts" }),
      n({ id: "main.ts::alpha::9", name: "alpha", file_path: "main.ts", start_line: 9 }),
    ],
    [calls("main.ts::main::1", "main.ts", "alpha")]
  )
  await resolvePending(s)
  assert.deepEqual(targets(s, "main.ts::main::1", "calls"), ["main.ts::alpha::9"])
  const edge = s.edgesFrom("main.ts::main::1", "calls")[0]!
  assert.equal(edge.provenance, "resolved-ambiguous")
  assert.ok(edge.ref_id, "a resolved edge names the reference it links")
})

test("an added file links the import that was missing it", async () => {
  const s = repo()
  put(s, "app.ts", [], [imports("app.ts", "./later")])
  await resolvePending(s)
  assert.deepEqual(targets(s, "app.ts", "imports"), [])
  put(s, "later.ts", [])
  assert.equal(s.resolutionCurrent(), false, "an added file makes the imports stale")
  await resolvePending(s)
  assert.deepEqual(targets(s, "app.ts", "imports"), ["later.ts"])
  assert.equal(s.resolutionCurrent(), true)
})

test("a deleted file unlinks the references into it", async () => {
  const s = repo()
  await resolvePending(s)
  s.deleteFile("lib.ts")
  await resolvePending(s)
  assert.deepEqual(targets(s, "main.ts::main::1", "calls"), ["other.ts::gamma::1"])
  assert.deepEqual(targets(s, "main.ts", "imports"), [])
  assert.deepEqual(
    s
      .unresolvedAll()
      .map((r) => r.reference_name)
      .sort(),
    ["./lib", "alpha", "beta"]
  )
})

test("a pass that stops partway leaves the rest for the next one", async () => {
  const s = repo()
  let pages = 0
  const first = await resolvePending(s, {
    pageNames: 2,
    yieldBetweenPages: async () => {
      pages += 1
    },
    stopped: () => pages >= 1,
  })
  assert.equal(pages, 1, "the pass yields after each page and checks before the next")
  assert.ok(first.resolved < 4)
  assert.equal(s.resolutionCurrent(), false)
  await resolvePending(s)
  assert.equal(s.resolutionCurrent(), true)
  assert.deepEqual(targets(s, "main.ts::main::1", "calls"), [
    "lib.ts::alpha::1",
    "lib.ts::beta::2",
    "other.ts::gamma::1",
  ])
  assert.deepEqual(targets(s, "main.ts", "imports"), ["lib.ts"])
})

test("a new reference relinks itself, not every reference with its name", async () => {
  const s = repo()
  await resolvePending(s)
  const before = s.edgesFrom("main.ts::main::1", "calls").find((e) => e.target.includes("alpha"))!
  // other.ts gains a call to alpha; lib.ts (alpha's file) is untouched.
  put(
    s,
    "other.ts",
    [n({ id: "other.ts::gamma::1", name: "gamma", file_path: "other.ts" })],
    [calls("other.ts::gamma::1", "other.ts", "alpha")]
  )
  assert.deepEqual(await resolvePending(s), { resolved: 2, edgesAdded: 2, remaining: 0 })
  // The two relinked: other.ts's new call, and main's call to gamma (other.ts's symbol).
  assert.deepEqual(targets(s, "other.ts::gamma::1", "calls"), ["lib.ts::alpha::1"])
  const after = s.edgesFrom("main.ts::main::1", "calls").find((e) => e.target.includes("alpha"))!
  assert.equal(
    (after as { id?: number }).id,
    (before as { id?: number }).id,
    "main's call to alpha keeps its edge"
  )
})

// Reference resolution pass.
//
// The extractor can only see one file, so cross-file calls/imports/inheritance
// land in `unresolved_refs`. `resolveAll(store)` links what it can into concrete
// `edges` and retains candidates so unchanged callers can rebind when a target
// moves, disappears, or becomes ambiguous. Each pass replaces synthesized edges.
//
// Resolution is best-effort name matching — an augmentation of, not a
// replacement for, the LSP tools. Every synthesized edge stamps `provenance`
// and, when the target name was ambiguous, how many other same-named nodes
// there were (`{"alternatives": n}` in `metadata`), so low-confidence links
// remain auditable; the alternatives themselves are the target name's other
// nodes, one `nodesByName` away.
//
// A repository holds millions of references (this one: 3.4 million at 34k
// files) and common names have thousands of same-named nodes. So a pass reads
// the references a page of names at a time, ranks each name's candidates once
// for all its references, and writes each page's edges before reading the
// next, inside the store's one replacing transaction: memory stays bounded by
// a page, not by the repository.

import path from "node:path"

import type { CodeGraphStore, GraphEdge, GraphNode, UnresolvedRef } from "./store.ts"

/** What one resolution pass achieved. */
export interface ResolveSummary {
  resolved: number
  edgesAdded: number
  remaining: number
}

/** The two fields an import ref needs to be resolved. */
export type ImportRef = Pick<UnresolvedRef, "reference_name" | "file_path">

/** Resolves an import ref to the file it names (its file node id), or null. */
export type ImportResolver = (ref: ImportRef) => string | null

/** Reference names resolved per page; bounds the references a pass holds at once. */
export const RESOLVE_PAGE_NAMES = 256

const JS_IMPORT_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
const JS_INDEX_FILES = JS_IMPORT_EXTS.map((e) => `index${e}`)

export function resolveAll(
  store: CodeGraphStore,
  options: { pageNames?: number } = {}
): ResolveSummary {
  const pageNames = Math.max(1, Math.floor(options.pageNames ?? RESOLVE_PAGE_NAMES))
  let total = 0
  let resolved = 0
  let edgesAdded = 0
  let importResolver: ImportResolver | null = null
  const imports = () =>
    (importResolver ??= createImportResolver(store.allFiles().map((f) => f.path)))

  store.rebuildResolvedReferences((write) => {
    let after: string | null = null
    // A name's references are contiguous (pages are cut at name boundaries),
    // so one candidate group serves them all.
    let group: CandidateGroup | null = null
    for (;;) {
      const names = store.referenceNamesAfter(after, pageNames)
      if (names.length === 0) break
      after = names[names.length - 1]!
      const refs = store.referencesNamed(names)
      total += refs.length
      const edges: GraphEdge[] = []
      const resolvedIds: number[] = []
      for (const ref of refs) {
        let edge: GraphEdge | null
        if (ref.reference_kind === "imports") {
          edge = importEdge(ref, imports())
        } else {
          if (group?.name !== ref.reference_name) group = candidateGroup(store, ref.reference_name)
          edge = symbolEdge(group, ref)
        }
        if (edge) {
          edges.push(edge)
          if (ref.id !== undefined) resolvedIds.push(ref.id)
        }
      }
      write(edges, resolvedIds)
      resolved += resolvedIds.length
      edgesAdded += edges.length
    }
  })

  return { resolved, edgesAdded, remaining: total - resolved }
}

/** One reference name's candidate nodes, ranked once per kind preference. */
interface CandidateGroup {
  name: string
  /** Non-file nodes with that name, in the store's order. */
  nodes: GraphNode[]
  rankings: Map<boolean, Ranking>
}

interface Ranking {
  /** The best candidate when none sits in the reference's file. */
  first: GraphNode | undefined
  /** The best candidate in each file that has one. */
  bestInFile: Map<string, GraphNode>
}

function candidateGroup(store: CodeGraphStore, name: string): CandidateGroup {
  return {
    name,
    nodes: store.nodesByName(name).filter((n) => n.kind !== "file"),
    rankings: new Map(),
  }
}

/**
 * Order a name's candidates by everything but the reference's file:
 *   1. for calls, prefer function/method; otherwise class/interface/struct/trait
 *   2. prefer exported symbols
 *   3. else the lexically-first qualified name (stable tiebreak)
 * A candidate in the reference's own file beats every other one, so the best
 * target is the first same-file candidate in this order, else the first of all.
 */
function rankingFor(group: CandidateGroup, kind: string): Ranking {
  const callKindPref = kind === "calls" || kind === "references"
  let ranking = group.rankings.get(callKindPref)
  if (ranking) return ranking
  const score = (c: GraphNode): number => {
    let s = 0
    if (callKindPref && (c.kind === "function" || c.kind === "method")) s += 20
    if (
      !callKindPref &&
      (c.kind === "class" || c.kind === "interface" || c.kind === "struct" || c.kind === "trait")
    )
      s += 20
    if (c.is_exported) s += 5
    return s
  }
  const ordered = [...group.nodes].sort(
    (a, b) => score(b) - score(a) || a.qualified_name.localeCompare(b.qualified_name)
  )
  const bestInFile = new Map<string, GraphNode>()
  for (const node of ordered)
    if (!bestInFile.has(node.file_path)) bestInFile.set(node.file_path, node)
  ranking = { first: ordered[0], bestInFile }
  group.rankings.set(callKindPref, ranking)
  return ranking
}

/** Link a calls/extends/implements/references ref by symbol name. */
function symbolEdge(group: CandidateGroup, ref: UnresolvedRef): GraphEdge | null {
  if (group.nodes.length === 0) return null
  const ranking = rankingFor(group, ref.reference_kind)
  // The reference's file is its source node's file (the extractor sees one file).
  const best = ranking.bestInFile.get(ref.file_path) ?? ranking.first
  if (!best) return null
  // Don't link a node to itself (recursive calls add no graph value).
  if (best.id === ref.from_node_id) return null
  const alternatives = group.nodes.length - 1
  return {
    source: ref.from_node_id,
    target: best.id,
    kind: ref.reference_kind,
    metadata: alternatives ? JSON.stringify({ alternatives }) : null,
    line: ref.line ?? null,
    col: ref.col ?? null,
    provenance: alternatives ? "resolved-ambiguous" : "resolved",
  }
}

/** Resolve an import ref to an edge between file nodes. */
function importEdge(ref: UnresolvedRef, resolveImport: ImportResolver): GraphEdge | null {
  const target = resolveImport(ref)
  if (!target) return null
  return {
    source: ref.from_node_id, // the importing file node
    target,
    kind: "imports",
    metadata: null,
    line: ref.line ?? null,
    col: ref.col ?? null,
    provenance: "resolved",
  }
}

/**
 * An import resolver over the known files. JS/TS relative specifiers are
 * resolved against the importing file's directory with extension/index probing;
 * other specifiers (bare packages, python dotted, rust crate paths) are matched
 * by trailing path against the known files: `a/b/c` (any extension) or
 * `a/b/c/mod`, the first such file in `filePaths` order. The trailing paths are
 * indexed once, on the first such specifier, so a pass costs one walk of the
 * files rather than one per import.
 */
export function createImportResolver(filePaths: Iterable<string>): ImportResolver {
  const files = filePaths instanceof Set ? (filePaths as ReadonlySet<string>) : new Set(filePaths)
  let tails: TailIndex | null = null

  return (ref) => {
    const spec = ref.reference_name
    if (spec.startsWith(".")) {
      const base = posixJoin(posixDir(ref.file_path), spec)
      // exact, then with each extension, then index files.
      if (files.has(base)) return base
      for (const ext of JS_IMPORT_EXTS) {
        if (files.has(base + ext)) return base + ext
      }
      for (const idx of JS_INDEX_FILES) {
        const cand = posixJoin(base, idx)
        if (files.has(cand)) return cand
      }
      return null
    }

    // Non-relative: suffix match (python `a.b.c` → a/b/c.py; rust
    // `crate::foo::Bar` → foo/Bar.rs or foo/Bar/mod.rs). Separators become "/".
    const parts = spec
      .split(/::|\./)
      .filter((p) => p && p !== "crate" && p !== "self" && p !== "super")
    if (parts.length === 0) return null
    const tail = parts.join("/")
    tails ??= indexTails(files)
    const plain = tails.plain.get(tail)
    const mod = tails.mod.get(tail)
    if (!plain) return mod?.path ?? null
    if (!mod) return plain.path
    return plain.order <= mod.order ? plain.path : mod.path
  }
}

/** Resolve one import ref against `filePathSet` (see `createImportResolver`). */
export function resolveImportTarget(
  ref: ImportRef,
  filePathSet: ReadonlySet<string>
): string | null {
  return createImportResolver(filePathSet)(ref)
}

interface TailHit {
  path: string
  order: number
}

interface TailIndex {
  /** Trailing paths of each extensionless file path (`a/b/c` → itself, `b/c`, `c`). */
  plain: Map<string, TailHit>
  /** Trailing paths before `/mod` that follow a separator (`x/a/b/mod` → `a/b`, `b`). */
  mod: Map<string, TailHit>
}

function indexTails(files: Iterable<string>): TailIndex {
  const plain = new Map<string, TailHit>()
  const mod = new Map<string, TailHit>()
  const put = (map: Map<string, TailHit>, key: string, hit: TailHit) => {
    // The first file in order wins, as a linear scan would find it.
    if (!map.has(key)) map.set(key, hit)
  }
  let order = 0
  for (const p of files) {
    const hit = { path: p, order: order++ }
    const noExt = stripKnownExt(p)
    put(plain, noExt, hit)
    for (let i = noExt.indexOf("/"); i !== -1; i = noExt.indexOf("/", i + 1))
      put(plain, noExt.slice(i + 1), hit)
    if (noExt.endsWith("/mod")) {
      const base = noExt.slice(0, -"/mod".length)
      for (let i = base.indexOf("/"); i !== -1; i = base.indexOf("/", i + 1))
        put(mod, base.slice(i + 1), hit)
    }
  }
  return { plain, mod }
}

function posixDir(p: string): string {
  return path.posix.dirname(p.split(path.sep).join("/"))
}
function posixJoin(a: string, b: string): string {
  return path.posix.normalize(path.posix.join(a, b)).replace(/^\.\//, "")
}
function stripKnownExt(p: string): string {
  const norm = p.split(path.sep).join("/")
  const ext = path.posix.extname(norm)
  return ext ? norm.slice(0, -ext.length) : norm
}

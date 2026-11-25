// Reference resolution pass.
//
// The extractor can only see one file, so cross-file calls/imports/inheritance
// land in `unresolved_refs`. `resolvePending(store)` links what it can into
// concrete `edges`, each naming the reference it links (`ref_id`), and keeps
// the references so unchanged callers can rebind when a target moves,
// disappears, or becomes ambiguous.
//
// Resolution is best-effort name matching — an augmentation of, not a
// replacement for, the LSP tools. Every synthesized edge stamps `provenance`
// and, when the target name was ambiguous, how many other same-named nodes
// there were (`{"alternatives": n}` in `metadata`), so low-confidence links
// remain auditable; the alternatives themselves are the target name's other
// nodes, one `nodesByName` away.
//
// A pass relinks only what changed. Every graph write records what it touched
// (`dirtyNames`): a changed symbol's name, whose references may all link
// elsewhere now, and a new reference's name from that reference's id on. A
// name's references resolve against the same candidates, so a pass ranks
// each dirty name's candidates once and relinks its references in id order.
// A first build is the case where every name is dirty.
//
// A repository holds millions of references (this one: 3.4 million at 34k
// files) and a common name tens of thousands (`t`: 45,445, against 7,567
// same-named nodes). So a pass writes at most `pageReferences` references per
// transaction, splitting a name across several when it has to and clearing it
// with its last, and yields the event loop between transactions: the memory
// it holds and the longest it blocks are a batch's, not the repository's.

import path from "node:path"

import type { CodeGraphStore, GraphEdge, GraphNode, UnresolvedRef } from "./store.ts"

/** What one resolution pass achieved, over the references it relinked. */
export interface ResolveSummary {
  resolved: number
  edgesAdded: number
  remaining: number
}

/** The two fields an import ref needs to be resolved. */
export type ImportRef = Pick<UnresolvedRef, "reference_name" | "file_path">

/** Resolves an import ref to the file it names (its file node id), or null. */
export type ImportResolver = (ref: ImportRef) => string | null

export interface ResolveOptions {
  /** Dirty names read per page. */
  pageNames?: number
  /** References relinked per transaction; bounds a batch's memory and how long it blocks. */
  pageReferences?: number
  /** Awaited after each transaction; defaults to one turn of the event loop. */
  yieldBetweenPages?: () => Promise<void>
  /** Checked after each transaction; true stops the pass, leaving the rest dirty. */
  stopped?: () => boolean
}

/** Dirty names read per page. */
export const RESOLVE_PAGE_NAMES = 256
/** References relinked per transaction. */
export const RESOLVE_PAGE_REFERENCES = 10_000

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

const JS_IMPORT_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
const JS_INDEX_FILES = JS_IMPORT_EXTS.map((e) => `index${e}`)

/** Relink every reference a graph write left dirty, a bounded batch at a time. */
export async function resolvePending(
  store: CodeGraphStore,
  options: ResolveOptions = {}
): Promise<ResolveSummary> {
  const pageNames = Math.max(1, Math.floor(options.pageNames ?? RESOLVE_PAGE_NAMES))
  const budget = Math.max(1, Math.floor(options.pageReferences ?? RESOLVE_PAGE_REFERENCES))
  const yieldBetweenPages = options.yieldBetweenPages ?? nextTurn
  const stopped = options.stopped ?? (() => false)
  const summary: ResolveSummary = { resolved: 0, edgesAdded: 0, remaining: 0 }
  // Files do not change during a pass (a sync runs one pass at a time).
  let importResolver: ImportResolver | null = null
  const imports = () =>
    (importResolver ??= createImportResolver(store.allFiles().map((f) => f.path)))

  let batch = { refIds: [] as number[], edges: [] as GraphEdge[], resolvedIds: [] as number[] }
  let finishedNames: string[] = []
  /** Write the batch; false when the pass should stop. */
  const flush = async (): Promise<boolean> => {
    if (batch.refIds.length > 0 || finishedNames.length > 0) {
      store.relinkReferences({ ...batch, finishedNames })
      summary.resolved += batch.resolvedIds.length
      summary.edgesAdded += batch.edges.length
      summary.remaining += batch.refIds.length - batch.resolvedIds.length
      batch = { refIds: [], edges: [], resolvedIds: [] }
      finishedNames = []
      await yieldBetweenPages()
    }
    return !stopped()
  }

  store.expandStaleImports()
  let previousFirst: string | null = null
  while (!stopped()) {
    const page = store.dirtyNames(pageNames)
    if (page.length === 0) break
    // Each page clears its names, so a page never starts where the last did.
    if (page[0]!.name === previousFirst) throw new Error("code graph: dirty names did not clear")
    previousFirst = page[0]!.name
    for (const { name, fromId } of page) {
      let group: CandidateGroup | null = null
      let afterId = 0
      for (;;) {
        const limit = budget - batch.refIds.length
        const refs = store.referencesNamed(name, { fromId, afterId, limit })
        for (const ref of refs) {
          if (ref.id === undefined) continue
          let edge: GraphEdge | null
          if (ref.reference_kind === "imports") {
            edge = importEdge(ref, imports())
          } else {
            group ??= candidateGroup(store, name)
            edge = symbolEdge(group, ref)
          }
          batch.refIds.push(ref.id)
          if (edge) {
            batch.edges.push({ ...edge, ref_id: ref.id })
            batch.resolvedIds.push(ref.id)
          }
        }
        if (refs.length < limit) break
        // The batch is full and the name may have more: write it and go on
        // after it. The name stays dirty until its last batch, so a stop here
        // relinks it again next time.
        afterId = refs[refs.length - 1]!.id!
        if (!(await flush())) return summary
      }
      finishedNames.push(name)
      if (batch.refIds.length >= budget && !(await flush())) return summary
    }
    if (!(await flush())) return summary
  }
  return summary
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

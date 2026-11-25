// Store facade — the code graph's one backend is SQLite (FTS5 ranking and
// on-disk persistence), through Bun's built-in binding or better-sqlite3.
// There is no other backend (ADR-0115 §12, D17): a missing binding, or an
// index that cannot be opened even after one rebuild, makes the code domain
// unavailable with a reason instead of degrading to a weaker store.

import fs from "node:fs"
import { createRequire } from "node:module"

import { createSqliteStore } from "./store-sqlite.ts"
import type { SqliteDatabase, SqliteDatabaseCtor } from "./store-sqlite.ts"

const require = createRequire(import.meta.url)

// The graph model the store persists (the columns of ./schema.sql).

export interface GraphNode {
  id: string
  kind: string
  name: string
  qualified_name: string
  file_path: string
  language: string
  start_line: number
  start_col: number
  end_line: number
  end_col: number
  docstring: string | null
  signature: string | null
  visibility: string | null
  is_exported: number
  is_async: number
  is_static: number
  return_type: string | null
  updated_at: number
}

export interface GraphEdge {
  source: string
  target: string
  kind: string
  metadata: string | null
  line: number | null
  col: number | null
  provenance: string
  /** The reference a resolved edge links (`UnresolvedRef.id`); absent or null when extracted. */
  ref_id?: number | null
}

/** Who holds the index's write lease, and until when (epoch ms). */
export interface WriteLease {
  owner: string
  expiresAt: number
}

/** A name whose references need linking again, from `fromId` on. */
export interface DirtyName {
  name: string
  fromId: number
}

/**
 * One batch of a resolution pass: drop the edges and marks of `refIds`, write
 * their new `edges` (each with its `ref_id`) and `resolvedIds`, and clear the
 * `finishedNames` whose references are all relinked.
 */
export interface RelinkChange {
  refIds: readonly number[]
  edges: readonly GraphEdge[]
  resolvedIds: readonly number[]
  finishedNames: readonly string[]
}

export interface UnresolvedRef {
  /** Assigned by the store on insert. */
  id?: number
  from_node_id: string
  reference_name: string
  reference_kind: string
  line: number | null
  col: number | null
  candidates: string | null
  file_path: string
  language: string
}

export interface FileRecord {
  path: string
  content_hash: string
  /** Null only for a file no extractor claims (the column is nullable). */
  language: string | null
  size: number
  modified_at: number
  indexed_at: number
  node_count: number
  errors: string | null
}

/** One full-text hit: the node and its relevance (higher is better). */
export interface SearchHit {
  node: GraphNode
  score: number
}

/** One file's extracted graph, replaced as a unit. */
export interface FileGraph {
  nodes?: GraphNode[]
  edges?: GraphEdge[]
  unresolved?: UnresolvedRef[]
  file?: FileRecord
}

export interface StoreStats {
  fileCount: number
  nodeCount: number
  edgeCount: number
  unresolvedCount: number
  languages: Record<string, number>
  binding: "sqlite"
}

/** The store contract `store.test.ts` runs against the SQLite store. */
export interface CodeGraphStore {
  binding: "sqlite"
  upsertFile(rec: FileRecord): void
  getFile(path: string): FileRecord | null
  allFiles(): FileRecord[]
  deleteFile(path: string): void
  insertNodes(list: readonly GraphNode[] | null | undefined): void
  insertEdges(list: readonly GraphEdge[] | null | undefined): void
  insertUnresolved(list: readonly UnresolvedRef[] | null | undefined): void
  /**
   * Transactional per-file replace: drop the file's existing graph, then
   * insert the new nodes/edges/unresolved and upsert the file record.
   */
  replaceFileGraph(filePath: string, graph?: FileGraph): void
  getNode(idOrQname: string): GraphNode | null
  nodesByName(name: string): GraphNode[]
  allNodes(): GraphNode[]
  /** Full-text hits, best first; `score` is the negated BM25 rank (higher is better). */
  searchNodes(query: unknown, opts?: { kind?: string | undefined; limit?: number }): SearchHit[]
  edgesFrom(id: string, kind?: string): GraphEdge[]
  edgesTo(id: string, kind?: string): GraphEdge[]
  /**
   * Up to `limit` names whose references need linking again, in name order,
   * each from the reference id on that needs it. Every graph write records
   * what it changed in its own transaction: a symbol's name and qualified
   * name from 0, a new reference's name from its id, an import linked to a
   * file that went away from that import's id.
   */
  dirtyNames(limit: number): DirtyName[]
  /**
   * When a file was added since the import references were last linked, mark
   * every import reference's name dirty (an added file can be any of their
   * targets) and clear that flag, in one transaction.
   */
  expandStaleImports(): void
  /**
   * Up to `limit` stored references (resolved or not) named `name`, in id
   * order: from `fromId` on, after `afterId`.
   */
  referencesNamed(
    name: string,
    page: { fromId?: number; afterId?: number; limit: number }
  ): UnresolvedRef[]
  /** One batch of a resolution pass, written in one transaction. */
  relinkReferences(change: RelinkChange): void
  /**
   * Whether every resolved edge is up to date: no dirty name and no added
   * file the imports have not been relinked for. A pass that was interrupted
   * (a crash, a quit) leaves this false, so the next sync resolves the rest
   * even when no file changed.
   */
  resolutionCurrent(): boolean
  /** How many files the index holds (cheap, unlike `stats`). */
  fileCount(): number
  /**
   * Take the write lease for `owner` until `now + ttlMs`, or renew it when
   * `owner` holds it: true then. False while another owner's lease is live.
   */
  acquireWriteLease(owner: string, now: number, ttlMs: number): boolean
  /** Give the lease up, if `owner` holds it. */
  releaseWriteLease(owner: string): void
  /** The lease as it stands (live or expired), or null when no one holds it. */
  writeLease(): WriteLease | null
  unresolvedAll(): UnresolvedRef[]
  deleteUnresolved(ids: Iterable<number | undefined>): void
  stats(): StoreStats
  close(): void
}

/** Prefer Bun's built-in SQLite, then retain the Node fallback for source hosts. */
export function loadSqliteBinding({
  bunRuntime = Boolean(process.versions.bun),
  requireModule = require as (id: string) => unknown,
}: {
  bunRuntime?: boolean
  requireModule?: (id: string) => unknown
} = {}): SqliteDatabaseCtor | null {
  if (bunRuntime) {
    try {
      const mod = requireModule("bun:sqlite") as { Database?: unknown } | null | undefined
      if (typeof mod?.Database === "function") {
        const BunDatabase = mod.Database as new (
          dbPath: string,
          options: { strict: boolean }
        ) => SqliteDatabase
        return class BunSqliteDatabase extends BunDatabase {
          constructor(dbPath: string) {
            super(dbPath, { strict: true })
          }
        }
      }
    } catch {
      // Fall through for partial/older Bun runtimes.
    }
  }
  try {
    const mod = requireModule("better-sqlite3")
    return typeof mod === "function" ? (mod as SqliteDatabaseCtor) : null
  } catch {
    return null
  }
}

/** Why the code graph cannot run here. */
export type CodeGraphUnavailableReason = "no-sqlite-binding" | "index-unopenable"

/** The code domain is unavailable; `message` says why, for the tool result. */
export class CodeGraphUnavailableError extends Error {
  readonly reason: CodeGraphUnavailableReason

  constructor(reason: CodeGraphUnavailableReason, detail: string) {
    super(
      reason === "no-sqlite-binding"
        ? `code graph unavailable: no SQLite binding (bun:sqlite or better-sqlite3) loads in this runtime`
        : `code graph unavailable: the index could not be opened even after a rebuild (${detail})`
    )
    this.name = "CodeGraphUnavailableError"
    this.reason = reason
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The on-disk files one SQLite database occupies in WAL mode. */
function removeIndexFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true })
}

/**
 * Another connection holds the file: a writer in another process or thread.
 * Waiting is the answer, never deleting the file it is writing.
 */
export function isSqliteBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code)
}

/**
 * Open the code-graph store at `dbPath` (a filesystem path, or ":memory:" for
 * a store that lives only as long as the process). A corrupt index file is the
 * cache of a rebuildable graph, so it is deleted and opened once more; a
 * second failure, or no binding at all, throws {@link CodeGraphUnavailableError}.
 * A file another connection holds is never deleted: that error is rethrown.
 *
 * `reader` opens an index a writer has already laid out, for queries only:
 * nothing is created, reset or deleted, and a file not at the current layout
 * throws `IndexLayoutNotReadyError`.
 */
export function createStore({
  dbPath,
  reader = false,
  loadBinding = loadSqliteBinding,
}: {
  dbPath: string
  reader?: boolean
  loadBinding?: () => SqliteDatabaseCtor | null
}): CodeGraphStore {
  const Database = loadBinding()
  if (!Database) throw new CodeGraphUnavailableError("no-sqlite-binding", "")
  if (reader) return createSqliteStore(dbPath, Database, { reader: true })
  try {
    return createSqliteStore(dbPath, Database)
  } catch (first) {
    if (isSqliteBusy(first)) throw first
    if (dbPath === ":memory:")
      throw new CodeGraphUnavailableError("index-unopenable", describe(first))
    try {
      removeIndexFiles(dbPath)
      return createSqliteStore(dbPath, Database)
    } catch (second) {
      throw new CodeGraphUnavailableError("index-unopenable", describe(second))
    }
  }
}

// Store facade — the code graph's one backend is SQLite (FTS5 ranking and
// on-disk persistence), as Node and Bun ship it. There is no other backend
// (ADR-0115 §12, D17): an index that cannot be opened even after one rebuild
// makes the code domain unavailable with a reason instead of degrading to a
// weaker store.

import fs from "node:fs"

import { createSqliteStore } from "./store-sqlite.ts"
import type { SqliteStoreOptions } from "./store-sqlite.ts"
import type { ExtractedFile, LinkRole, RelationKind } from "./model.ts"
import type { ModuleTarget } from "./specifiers.ts"

/** A symbol, section or file as stored. `key` and `id` are certain within one revision. */
export interface GraphNode {
  key: number
  id: string
  /** The file it is in (`files.id`), and that file's path and language. */
  file: number
  file_path: string
  language: string
  parent: number | null
  kind: string
  name: string
  qualified_name: string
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
  /** A later part of the Markdown section that is its parent. */
  is_part: number
  return_type: string | null
}

export type SkipReason = "too-large" | "unreadable"

export interface FileRecord {
  id: number
  path: string
  language: string
  /** Null until the file has been indexed. */
  content_hash: string | null
  size: number | null
  modified_at: number | null
  indexed_at: number | null
  first_node: number | null
  last_node: number | null
  /** JSON list of what could not be read in it. */
  errors: string | null
  skipped: SkipReason | null
}

/** A stored `ExtractedRelation`, its places as keys. */
export interface StoredRelation {
  source: number
  kind: RelationKind
  line: number
  col: number
  target: number | null
  module: number | null
  path: string | null
  member: string | null
  value: string | null
}

export interface StoredLink {
  owner: number
  role: LinkRole
  name: string
  target: number | null
  module: number | null
  path: string | null
  instance: number
}

export interface StoredModule {
  id: number
  /** The file that names it. */
  file: number
  specifier: string
  state: ModuleTarget["state"]
  /** The file it means. */
  target: number | null
}

/** A module as the writer resolved it: `target` is a file id. */
export type ResolvedModule = Pick<StoredModule, "specifier" | "state" | "target">

/** What limits a search, before the best hits are chosen. */
export interface SearchFilter {
  kinds?: readonly string[]
  languages?: readonly string[]
  /** Only files at or below one of these root-relative paths. */
  paths?: readonly string[]
  /** False leaves out test files. */
  tests?: boolean
}

export interface FileCounts {
  indexed: number
  /** Known and not indexed yet. */
  pending: number
  skipped: number
  /** Indexed, with parts the parser could not read. */
  incomplete: number
}

export interface StoreStats {
  fileCount: number
  nodeCount: number
  relationCount: number
  languages: Record<string, number>
}

/** Who holds the index's write lease, and until when (epoch ms). */
export interface WriteLease {
  owner: string
  expiresAt: number
}

/** What queries read. Several calls agree with each other only inside `read`. */
export interface IndexReader {
  /** Run `fn` on one state of the index, whatever a writer commits meanwhile. */
  read<T>(fn: () => T): T
  /** Grows with every change a query can see. */
  revision(): number
  fact(key: string): string | null
  fileCounts(): FileCounts
  stats(): StoreStats
  file(id: number): FileRecord | null
  fileByPath(path: string): FileRecord | null
  /** Files in path order, after `after`. */
  listFiles(options: {
    after?: string
    limit: number
    under?: string
    troubled?: boolean
  }): FileRecord[]
  node(key: number): GraphNode | null
  nodeById(id: string): GraphNode | null
  nodesByQualifiedName(name: string, limit: number): GraphNode[]
  nodesByName(name: string, limit: number): GraphNode[]
  /** The symbols called `name` directly below `parent`, in source order. */
  children(parent: number, name: string): GraphNode[]
  relationsFrom(source: number): StoredRelation[]
  relationsTo(target: number): StoredRelation[]
  /** Relations to `path` of any module, or of the one at `module`. */
  relationsAt(path: string, module?: number): StoredRelation[]
  relationsNamed(member: string, limit: number): StoredRelation[]
  module(id: number): StoredModule | null
  modulesMeaning(file: number): StoredModule[]
  modulesOf(file: number): StoredModule[]
  links(owner: number, role: LinkRole, name?: string): StoredLink[]
  linksThrough(module: number): StoredLink[]
  /** Nodes matching a full-text expression, best first. */
  search(expression: string, filter: SearchFilter, limit: number): GraphNode[]
  /** Nodes with exactly this name or qualified name, exported ones first. */
  searchName(name: string, filter: SearchFilter, limit: number): GraphNode[]
  close(): void
}

/** What the writer needs besides. Changes happen inside `write`. */
export interface IndexStore extends IndexReader {
  /** One transaction; `revision` grows when `fn` resolves to true. */
  write(fn: () => boolean): void
  allFiles(): FileRecord[]
  addFile(path: string, language: string, isTest: boolean): number
  /** Replace what the file contributes, with its modules in the file's order. */
  putFile(
    id: number,
    record: Pick<FileRecord, "content_hash" | "size" | "modified_at" | "indexed_at">,
    extracted: ExtractedFile,
    modules: readonly ResolvedModule[]
  ): void
  /** The file was looked at and stays out of the index. */
  skipFile(
    id: number,
    reason: SkipReason,
    record: Pick<FileRecord, "size" | "modified_at" | "indexed_at">
  ): void
  /** Its content is unchanged, though its times or size were not. */
  touchFile(id: number, record: Pick<FileRecord, "size" | "modified_at" | "indexed_at">): void
  /** Have the file indexed again whatever its content hash. */
  expireFile(id: number): void
  /** Forget the file; imports that meant it are left without a target. */
  removeFile(id: number): StoredModule[]
  /** Modules whose tail is one of `tails`; `unresolved` leaves out those that mean a file. */
  modulesWithTail(tails: readonly string[], unresolved: boolean): StoredModule[]
  allModules(): StoredModule[]
  setModule(id: number, state: ModuleTarget["state"], target: number | null): void
  setFact(key: string, value: string | null): void
  /**
   * Take the write lease for `owner` until `now + ttlMs`, or renew it when
   * `owner` holds it: true then. False while another owner's lease is live.
   */
  acquireWriteLease(owner: string, now: number, ttlMs: number): boolean
  /** Give the lease up, if `owner` holds it. */
  releaseWriteLease(owner: string): void
  /** The lease as it stands (live or expired), or null when no one holds it. */
  writeLease(): WriteLease | null
}

/** The index cannot be opened, so the code domain is unavailable; `message` says why. */
export class CodeGraphUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CodeGraphUnavailableError"
  }
}

function unopenable(error: unknown): CodeGraphUnavailableError {
  const detail = error instanceof Error ? error.message : String(error)
  return new CodeGraphUnavailableError(
    `code graph unavailable: the index could not be opened even after a rebuild (${detail})`
  )
}

/** The on-disk files one SQLite database occupies in WAL mode. */
function removeIndexFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true })
}

/** SQLite's own result codes; `node:sqlite` exports no names for them. */
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6

/**
 * Another connection holds the file: a writer in another process or thread.
 * Waiting is the answer, never deleting the file it is writing.
 */
export function isSqliteBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode
  // The low byte is the primary code; the rest says which kind of it.
  return typeof code === "number" && [SQLITE_BUSY, SQLITE_LOCKED].includes(code & 0xff)
}

/**
 * Open the code-graph store at `dbPath` (a filesystem path, or ":memory:" for
 * a store that lives only as long as the process). A corrupt index file is the
 * cache of a rebuildable graph, so it is deleted and opened once more; a
 * second failure throws {@link CodeGraphUnavailableError}.
 * A file another connection holds is never deleted: that error is rethrown.
 *
 * `reader` opens an index a writer has already laid out, for queries only:
 * nothing is created, reset or deleted, and a file not at the current layout
 * throws `IndexLayoutNotReadyError`.
 */
export function createStore({
  dbPath,
  ...options
}: { dbPath: string } & SqliteStoreOptions): IndexStore {
  if (options.reader) return createSqliteStore(dbPath, options)
  try {
    return createSqliteStore(dbPath, options)
  } catch (first) {
    if (isSqliteBusy(first)) throw first
    if (dbPath === ":memory:") throw unopenable(first)
    try {
      removeIndexFiles(dbPath)
      return createSqliteStore(dbPath, options)
    } catch (second) {
      throw unopenable(second)
    }
  }
}

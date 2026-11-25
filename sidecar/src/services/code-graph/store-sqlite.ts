// SQLite-backed code-graph store (better-sqlite3 + FTS5).
//
// The code graph's only store: FTS5 ranking and on-disk persistence. The
// caller (store.ts) constructs it once a SQLite binding has loaded, and owns
// the rebuild-once recovery when the index file cannot be opened.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type {
  CodeGraphStore,
  DirtyName,
  FileGraph,
  FileRecord,
  GraphEdge,
  GraphNode,
  RelinkChange,
  UnresolvedRef,
} from "./store.ts"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCHEMA_SQL = fs.readFileSync(path.join(HERE, "schema.sql"), "utf-8")

/**
 * The index layout `schema.sql` creates. A file at any other version (v0 kept
 * no references, v1 resolved edges without their reference) is deleted and
 * built again from the repository: the index is a derived cache.
 */
export const SCHEMA_VERSION = 2

/** Host parameters per batched IN list; a short batch is padded with nulls, which match nothing. */
const IN_BATCH = 500

/** The statement surface both better-sqlite3 and bun:sqlite provide. */
export interface SqliteStatement {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface SqliteDatabase {
  exec(sql: string): unknown
  prepare(sql: string): SqliteStatement
  transaction<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void
  close(): unknown
}

/** The better-sqlite3 constructor, or a bun:sqlite class adapted to it. */
export type SqliteDatabaseCtor = new (dbPath: string) => SqliteDatabase

type CountRow = { c: number }

const NODE_COLUMNS: readonly (keyof GraphNode)[] = [
  "id",
  "kind",
  "name",
  "qualified_name",
  "file_path",
  "language",
  "start_line",
  "start_col",
  "end_line",
  "end_col",
  "docstring",
  "signature",
  "visibility",
  "is_exported",
  "is_async",
  "is_static",
  "return_type",
  "updated_at",
]

function schemaVersion(db: SqliteDatabase): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
}

/**
 * Open `dbPath` at the current layout. A file with tables at another version
 * is deleted and created again: deleting is instant, while dropping a large
 * index's tables reads every page of them (about 15 s for this repository's
 * 2.6 GB), on the thread every other session's work runs on.
 */
function openCurrentLayout(dbPath: string, Database: SqliteDatabaseCtor): SqliteDatabase {
  let db = new Database(dbPath)
  try {
    if (schemaVersion(db) !== SCHEMA_VERSION) {
      const { c } = db
        .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'")
        .get() as CountRow
      // An in-memory database is always new, so only a file can hold an old layout.
      if (c > 0 && dbPath !== ":memory:") {
        db.close()
        for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${dbPath}${suffix}`, { force: true })
        db = new Database(dbPath)
      }
    }
    // Outside a transaction: the schema switches the journal to WAL.
    db.exec(SCHEMA_SQL)
    if (schemaVersion(db) !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    return db
  } catch (error) {
    // A corrupt or locked file: release the handle so the caller can delete
    // the file and open it again.
    try {
      db.close()
    } catch {
      // The handle may already be unusable.
    }
    throw error
  }
}

/** A store over `dbPath` (":memory:" or a filesystem path). */
export function createSqliteStore(dbPath: string, Database: SqliteDatabaseCtor): CodeGraphStore {
  const db = openCurrentLayout(dbPath, Database)

  const stmt = {
    upsertFile: db.prepare(`
      INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count, errors)
      VALUES (@path, @content_hash, @language, @size, @modified_at, @indexed_at, @node_count, @errors)
      ON CONFLICT(path) DO UPDATE SET
        content_hash=excluded.content_hash, language=excluded.language, size=excluded.size,
        modified_at=excluded.modified_at, indexed_at=excluded.indexed_at,
        node_count=excluded.node_count, errors=excluded.errors
    `),
    getFile: db.prepare("SELECT * FROM files WHERE path = ?"),
    allFiles: db.prepare("SELECT * FROM files"),
    insertNode: db.prepare(`
      INSERT OR REPLACE INTO nodes (${NODE_COLUMNS.join(", ")})
      VALUES (${NODE_COLUMNS.map((c) => "@" + c).join(", ")})
    `),
    insertEdge: db.prepare(`
      INSERT INTO edges (source, target, kind, metadata, line, col, provenance, ref_id)
      VALUES (@source, @target, @kind, @metadata, @line, @col, @provenance, @ref_id)
    `),
    insertUnresolved: db.prepare(`
      INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language)
      VALUES (@from_node_id, @reference_name, @reference_kind, @line, @col, @candidates, @file_path, @language)
    `),
    getNodeById: db.prepare("SELECT * FROM nodes WHERE id = ?"),
    getNodeByQname: db.prepare("SELECT * FROM nodes WHERE qualified_name = ? LIMIT 1"),
    nodesByName: db.prepare("SELECT * FROM nodes WHERE name = ? OR qualified_name = ?"),
    allNodes: db.prepare("SELECT * FROM nodes WHERE kind != 'file'"),
    edgesFrom: db.prepare("SELECT * FROM edges WHERE source = ?"),
    edgesFromKind: db.prepare("SELECT * FROM edges WHERE source = ? AND kind = ?"),
    edgesTo: db.prepare("SELECT * FROM edges WHERE target = ?"),
    edgesToKind: db.prepare("SELECT * FROM edges WHERE target = ? AND kind = ?"),
    dirtyNames: db.prepare("SELECT name, from_id AS fromId FROM dirty_names ORDER BY name LIMIT ?"),
    // A symbol's name or qualified name: every reference with it may link elsewhere.
    markSymbolDirty: db.prepare(
      "INSERT INTO dirty_names (name, from_id) VALUES (?, 0) ON CONFLICT(name) DO UPDATE SET from_id = 0"
    ),
    markFileSymbolsDirty: db.prepare(`
      INSERT INTO dirty_names (name, from_id)
      SELECT name, 0 FROM nodes WHERE file_path = @file AND kind != 'file'
      UNION SELECT qualified_name, 0 FROM nodes
        WHERE file_path = @file AND kind != 'file' AND qualified_name IS NOT NULL
      ON CONFLICT(name) DO UPDATE SET from_id = 0
    `),
    // A new reference: only it, and any newer one with its name, needs linking.
    // Ids only grow, so "from the first new id on" names exactly those.
    markReferenceDirty: db.prepare(`
      INSERT INTO dirty_names (name, from_id) VALUES (?, ?)
      ON CONFLICT(name) DO UPDATE SET from_id = MIN(from_id, excluded.from_id)
    `),
    markFileReferencesDirty: db.prepare(`
      INSERT INTO dirty_names (name, from_id)
      SELECT reference_name, MIN(id) FROM unresolved_refs WHERE file_path = @file
      GROUP BY reference_name
      ON CONFLICT(name) DO UPDATE SET from_id = MIN(from_id, excluded.from_id)
    `),
    // Imports linked to a file that is going away (or being replaced) from other files.
    markLinkedImportsDirty: db.prepare(`
      INSERT INTO dirty_names (name, from_id)
      SELECT u.reference_name, MIN(u.id) FROM edges e JOIN unresolved_refs u ON u.id = e.ref_id
      WHERE e.target = @file AND e.kind = 'imports' AND e.ref_id IS NOT NULL
      GROUP BY u.reference_name
      ON CONFLICT(name) DO UPDATE SET from_id = MIN(from_id, excluded.from_id)
    `),
    lastInsertId: db.prepare("SELECT last_insert_rowid() AS id"),
    markImportsStale: db.prepare(
      "INSERT OR REPLACE INTO graph_state (key, value) VALUES ('imports', 'stale')"
    ),
    importsStale: db.prepare("SELECT 1 AS stale FROM graph_state WHERE key = 'imports'"),
    clearImportsStale: db.prepare("DELETE FROM graph_state WHERE key = 'imports'"),
    markImportNamesDirty: db.prepare(`
      INSERT INTO dirty_names (name, from_id)
      SELECT reference_name, 0 FROM unresolved_refs WHERE reference_kind = 'imports'
      GROUP BY reference_name
      ON CONFLICT(name) DO UPDATE SET from_id = 0
    `),
    anyDirty: db.prepare(
      "SELECT EXISTS (SELECT 1 FROM dirty_names) OR EXISTS (SELECT 1 FROM graph_state WHERE key = 'imports') AS dirty"
    ),
    referencesNamed: db.prepare(`
      SELECT * FROM unresolved_refs
      WHERE reference_name = @name AND id >= @from AND id > @after
      ORDER BY id LIMIT @limit
    `),
    unlinkBatch: db.prepare(
      `DELETE FROM edges WHERE ref_id IS NOT NULL AND ref_id IN (${placeholders(IN_BATCH)})`
    ),
    unmarkBatch: db.prepare(`DELETE FROM resolved_ref_ids WHERE id IN (${placeholders(IN_BATCH)})`),
    cleanBatch: db.prepare(`DELETE FROM dirty_names WHERE name IN (${placeholders(IN_BATCH)})`),
    unresolvedAll: db.prepare(
      "SELECT * FROM unresolved_refs WHERE id NOT IN (SELECT id FROM resolved_ref_ids)"
    ),
    deleteEdgesForFile: db.prepare(
      "DELETE FROM edges WHERE source IN (SELECT id FROM nodes WHERE file_path = ?) OR target IN (SELECT id FROM nodes WHERE file_path = ?)"
    ),
    deleteResolvedForFile: db.prepare(
      "DELETE FROM resolved_ref_ids WHERE id IN (SELECT id FROM unresolved_refs WHERE file_path = ?)"
    ),
    markResolved: db.prepare("INSERT INTO resolved_ref_ids (id) VALUES (?)"),
    deleteUnresolvedForFile: db.prepare("DELETE FROM unresolved_refs WHERE file_path = ?"),
    deleteUnresolvedBatch: db.prepare(
      `DELETE FROM unresolved_refs WHERE id IN (${placeholders(IN_BATCH)})`
    ),
    deleteNodesForFile: db.prepare("DELETE FROM nodes WHERE file_path = ?"),
    deleteFileRow: db.prepare("DELETE FROM files WHERE path = ?"),
    countFiles: db.prepare("SELECT COUNT(*) AS c FROM files"),
    countNodes: db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE kind != 'file'"),
    countEdges: db.prepare("SELECT COUNT(*) AS c FROM edges"),
    countUnresolved: db.prepare(
      "SELECT COUNT(*) AS c FROM unresolved_refs WHERE id NOT IN (SELECT id FROM resolved_ref_ids)"
    ),
    langHistogram: db.prepare("SELECT language, COUNT(*) AS c FROM files GROUP BY language"),
    searchLike: db.prepare(`
      SELECT * FROM nodes
      WHERE kind != 'file' AND (name LIKE @like OR qualified_name LIKE @like)
      LIMIT @limit
    `),
  }

  /** Run `statement` over `values` in IN batches. */
  const inBatches = (statement: SqliteStatement, values: readonly unknown[]) => {
    for (let i = 0; i < values.length; i += IN_BATCH) {
      const batch = values.slice(i, i + IN_BATCH)
      while (batch.length < IN_BATCH) batch.push(null)
      statement.run(...batch)
    }
  }

  // Every graph write records the names whose resolved edges it changed, in
  // its own transaction. Resolution inputs are symbols and references; an
  // edge is an output, so writing one changes nothing to resolve.
  const insertNodeRows = (list: readonly GraphNode[]) => {
    for (const n of list) stmt.insertNode.run(normaliseNode(n))
  }
  const insertEdgeRows = (list: readonly GraphEdge[]) => {
    for (const e of list) stmt.insertEdge.run(normaliseEdge(e))
  }
  const insertNodesTx = db.transaction((list: readonly GraphNode[]) => {
    insertNodeRows(list)
    for (const n of list) {
      if (n.kind === "file") continue
      stmt.markSymbolDirty.run(n.name)
      if (n.qualified_name && n.qualified_name !== n.name)
        stmt.markSymbolDirty.run(n.qualified_name)
    }
  })
  const insertEdgesTx = db.transaction(insertEdgeRows)
  const insertUnresolvedTx = db.transaction((list: readonly UnresolvedRef[]) => {
    for (const u of list) {
      stmt.insertUnresolved.run(normaliseUnresolved(u))
      stmt.markReferenceDirty.run(u.reference_name, (stmt.lastInsertId.get() as { id: number }).id)
    }
  })

  const removeFileGraph = (filePath: string) => {
    // Its symbols, and the imports linked to it; its own references go with it.
    stmt.markFileSymbolsDirty.run({ file: filePath })
    stmt.markLinkedImportsDirty.run({ file: filePath })
    stmt.deleteEdgesForFile.run(filePath, filePath)
    stmt.deleteResolvedForFile.run(filePath)
    stmt.deleteUnresolvedForFile.run(filePath)
    stmt.deleteNodesForFile.run(filePath)
  }

  const replaceFileGraphTx = db.transaction((filePath: string, payload: FileGraph) => {
    // A file the index did not have may be the target an import was missing.
    if (!stmt.getFile.get(filePath)) stmt.markImportsStale.run()
    removeFileGraph(filePath)
    insertNodeRows(payload.nodes ?? [])
    insertEdgeRows(payload.edges ?? [])
    for (const u of payload.unresolved ?? []) stmt.insertUnresolved.run(normaliseUnresolved(u))
    stmt.markFileSymbolsDirty.run({ file: filePath })
    stmt.markFileReferencesDirty.run({ file: filePath })
    if (payload.file) stmt.upsertFile.run(normaliseFile(payload.file))
  })
  const deleteFileTx = db.transaction((filePath: string) => {
    removeFileGraph(filePath)
    stmt.deleteFileRow.run(filePath)
  })
  const expandStaleImportsTx = db.transaction(() => {
    if (!stmt.importsStale.get()) return
    stmt.markImportNamesDirty.run()
    stmt.clearImportsStale.run()
  })
  const relinkTx = db.transaction((change: RelinkChange) => {
    inBatches(stmt.unlinkBatch, change.refIds)
    inBatches(stmt.unmarkBatch, change.refIds)
    for (const edge of change.edges) stmt.insertEdge.run(normaliseEdge(edge))
    for (const id of change.resolvedIds) stmt.markResolved.run(id)
    inBatches(stmt.cleanBatch, change.finishedNames)
  })

  return {
    binding: "sqlite",

    upsertFile(rec) {
      stmt.upsertFile.run(normaliseFile(rec))
    },
    getFile(p) {
      return (stmt.getFile.get(p) as FileRecord | undefined) ?? null
    },
    allFiles() {
      return stmt.allFiles.all() as FileRecord[]
    },
    deleteFile(p) {
      deleteFileTx(p)
    },

    insertNodes(list) {
      insertNodesTx(list ?? [])
    },
    insertEdges(list) {
      insertEdgesTx(list ?? [])
    },
    insertUnresolved(list) {
      insertUnresolvedTx(list ?? [])
    },
    replaceFileGraph(filePath, payload = {}) {
      replaceFileGraphTx(filePath, payload)
    },

    getNode(idOrQname) {
      return (
        (stmt.getNodeById.get(idOrQname) as GraphNode | undefined) ??
        (stmt.getNodeByQname.get(idOrQname) as GraphNode | undefined) ??
        null
      )
    },
    nodesByName(name) {
      return stmt.nodesByName.all(name, name) as GraphNode[]
    },
    allNodes() {
      return stmt.allNodes.all() as GraphNode[]
    },

    searchNodes(query, { kind, limit = 20 }: { kind?: string; limit?: number } = {}) {
      const match = toFtsQuery(query)
      if (!match) return []
      let rows: Array<GraphNode & { rank: number }>
      try {
        // External-content FTS5: join back to nodes via rowid, rank by bm25
        // (lower is better). A name match weighs most, then the qualified
        // name, the signature (a section's heading line) and the docstring
        // (a section's body).
        const rank = "bm25(nodes_fts, 4.0, 2.0, 1.0, 1.0)"
        const sql = kind
          ? `SELECT n.*, ${rank} AS rank FROM nodes_fts f JOIN nodes n ON n.rowid = f.rowid
             WHERE nodes_fts MATCH @m AND n.kind = @kind ORDER BY rank LIMIT @limit`
          : `SELECT n.*, ${rank} AS rank FROM nodes_fts f JOIN nodes n ON n.rowid = f.rowid
             WHERE nodes_fts MATCH @m AND n.kind != 'file' ORDER BY rank LIMIT @limit`
        rows = db.prepare(sql).all({ m: match, kind, limit }) as Array<GraphNode & { rank: number }>
      } catch {
        // FTS parse failure → LIKE fallback, unranked.
        rows = (stmt.searchLike.all({ like: `%${String(query)}%`, limit }) as GraphNode[])
          .filter((n) => !kind || n.kind === kind)
          .map((n) => ({ ...n, rank: 0 }))
      }
      return rows
        .filter((n) => n.kind !== "file")
        .map(({ rank, ...node }) => ({ node: node as GraphNode, score: -rank }))
    },

    edgesFrom(id, kind) {
      return (kind ? stmt.edgesFromKind.all(id, kind) : stmt.edgesFrom.all(id)) as GraphEdge[]
    },
    edgesTo(id, kind) {
      return (kind ? stmt.edgesToKind.all(id, kind) : stmt.edgesTo.all(id)) as GraphEdge[]
    },

    dirtyNames(limit) {
      return stmt.dirtyNames.all(limit) as DirtyName[]
    },
    expandStaleImports() {
      expandStaleImportsTx()
    },
    referencesNamed(name, { fromId = 0, afterId = 0, limit }) {
      return stmt.referencesNamed.all({
        name,
        from: fromId,
        after: afterId,
        limit,
      }) as UnresolvedRef[]
    },
    relinkReferences(change) {
      relinkTx(change)
    },
    resolutionCurrent() {
      return !(stmt.anyDirty.get() as { dirty: number }).dirty
    },
    fileCount() {
      return (stmt.countFiles.get() as CountRow).c
    },
    unresolvedAll() {
      return stmt.unresolvedAll.all() as UnresolvedRef[]
    },
    deleteUnresolved(idList) {
      const ids = (idList ? [...idList] : []).filter((id): id is number => id !== undefined)
      if (ids.length === 0) return
      // A reference is no other reference's candidate: dropping one (with its
      // edge and mark) changes nothing else to resolve.
      db.transaction(() => {
        inBatches(stmt.unlinkBatch, ids)
        inBatches(stmt.unmarkBatch, ids)
        inBatches(stmt.deleteUnresolvedBatch, ids)
      })()
    },

    stats() {
      const languages: Record<string, number> = {}
      for (const row of stmt.langHistogram.all() as { language: string | null; c: number }[])
        languages[String(row.language)] = row.c
      return {
        fileCount: (stmt.countFiles.get() as CountRow).c,
        nodeCount: (stmt.countNodes.get() as CountRow).c,
        edgeCount: (stmt.countEdges.get() as CountRow).c,
        unresolvedCount: (stmt.countUnresolved.get() as CountRow).c,
        languages,
        binding: "sqlite",
      }
    },

    close() {
      db.close()
    },
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ")
}

// ---- FTS query building ---------------------------------------------------

/**
 * Build a safe FTS5 MATCH expression from a free-text query: split into tokens
 * (runs of letters and digits), quote each, OR them with a prefix wildcard.
 * Returns null for empty input.
 */
export function toFtsQuery(query: unknown): string | null {
  if (typeof query !== "string") return null
  // Letters and digits of any script, so a Chinese heading is searchable too.
  const tokens = query.match(/[\p{L}\p{N}]+/gu)
  if (!tokens || tokens.length === 0) return null
  return tokens.map((t) => `"${t}"*`).join(" OR ")
}

// ---- normalisation (fill missing columns so prepared stmts don't throw) ---

function normaliseNode(n: Partial<GraphNode>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const col of NODE_COLUMNS) out[col] = n[col] ?? defaultFor(col)
  return out
}
function defaultFor(col: string): number | null {
  if (col === "is_exported" || col === "is_async" || col === "is_static") return 0
  if (col === "start_line" || col === "start_col" || col === "end_line" || col === "end_col")
    return 0
  if (col === "updated_at") return 0
  return null
}
function normaliseEdge(e: GraphEdge): Record<string, unknown> {
  return {
    source: e.source,
    target: e.target,
    kind: e.kind,
    metadata: e.metadata ?? null,
    line: e.line ?? null,
    col: e.col ?? null,
    provenance: e.provenance ?? null,
    ref_id: e.ref_id ?? null,
  }
}
function normaliseUnresolved(u: UnresolvedRef): Record<string, unknown> {
  return {
    from_node_id: u.from_node_id,
    reference_name: u.reference_name,
    reference_kind: u.reference_kind,
    line: u.line ?? null,
    col: u.col ?? null,
    candidates: u.candidates ?? null,
    file_path: u.file_path,
    language: u.language ?? null,
  }
}
function normaliseFile(f: Partial<FileRecord> & { path: string }): Record<string, unknown> {
  return {
    path: f.path,
    content_hash: f.content_hash ?? null,
    language: f.language ?? null,
    size: f.size ?? 0,
    modified_at: f.modified_at ?? 0,
    indexed_at: f.indexed_at ?? 0,
    node_count: f.node_count ?? 0,
    errors: f.errors ?? null,
  }
}

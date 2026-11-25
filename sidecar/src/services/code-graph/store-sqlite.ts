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
  FileGraph,
  FileRecord,
  GraphEdge,
  GraphNode,
  UnresolvedRef,
} from "./store.ts"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCHEMA_SQL = fs.readFileSync(path.join(HERE, "schema.sql"), "utf-8")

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

/** A store over `dbPath` (":memory:" or a filesystem path). */
export function createSqliteStore(dbPath: string, Database: SqliteDatabaseCtor): CodeGraphStore {
  const db = new Database(dbPath)
  try {
    db.exec(SCHEMA_SQL)
    // v0 discarded source references after resolution. The missing references
    // cannot be reconstructed from all edge kinds. Rebuild this derived cache.
    db.transaction(() => {
      const { user_version } = db.prepare("PRAGMA user_version").get() as {
        user_version: number
      }
      if (user_version === 0) {
        db.exec(
          "DELETE FROM graph_state; DELETE FROM resolved_ref_ids; DELETE FROM unresolved_refs; DELETE FROM edges; DELETE FROM nodes; DELETE FROM files; PRAGMA user_version = 1;"
        )
      }
    })()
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
      INSERT INTO edges (source, target, kind, metadata, line, col, provenance)
      VALUES (@source, @target, @kind, @metadata, @line, @col, @provenance)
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
    firstReferenceNames: db.prepare(
      "SELECT DISTINCT reference_name AS name FROM unresolved_refs ORDER BY reference_name LIMIT ?"
    ),
    referenceNamesAfter: db.prepare(
      "SELECT DISTINCT reference_name AS name FROM unresolved_refs WHERE reference_name > ? ORDER BY reference_name LIMIT ?"
    ),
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
    markResolutionStale: db.prepare("DELETE FROM graph_state WHERE key = 'resolution'"),
    markResolutionCurrent: db.prepare(
      "INSERT OR REPLACE INTO graph_state (key, value) VALUES ('resolution', 'current')"
    ),
    resolution: db.prepare("SELECT value FROM graph_state WHERE key = 'resolution'"),
    deleteUnresolvedForFile: db.prepare("DELETE FROM unresolved_refs WHERE file_path = ?"),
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

  const referencesNamedStatements = new Map<number, SqliteStatement>()

  // Every graph write marks the resolution stale in its own transaction.
  const insertNodesTx = db.transaction((list: readonly GraphNode[]) => {
    stmt.markResolutionStale.run()
    for (const n of list) stmt.insertNode.run(normaliseNode(n))
  })
  const insertEdgesTx = db.transaction((list: readonly GraphEdge[]) => {
    stmt.markResolutionStale.run()
    for (const e of list) stmt.insertEdge.run(normaliseEdge(e))
  })
  const insertUnresolvedTx = db.transaction((list: readonly UnresolvedRef[]) => {
    stmt.markResolutionStale.run()
    for (const u of list) stmt.insertUnresolved.run(normaliseUnresolved(u))
  })

  const removeFileGraph = (filePath: string) => {
    stmt.markResolutionStale.run()
    stmt.deleteEdgesForFile.run(filePath, filePath)
    stmt.deleteResolvedForFile.run(filePath)
    stmt.deleteUnresolvedForFile.run(filePath)
    stmt.deleteNodesForFile.run(filePath)
  }

  const replaceFileGraphTx = db.transaction((filePath: string, payload: FileGraph) => {
    removeFileGraph(filePath)
    insertNodesTx(payload.nodes ?? [])
    insertEdgesTx(payload.edges ?? [])
    insertUnresolvedTx(payload.unresolved ?? [])
    if (payload.file) stmt.upsertFile.run(normaliseFile(payload.file))
  })
  const deleteFileTx = db.transaction((filePath: string) => {
    removeFileGraph(filePath)
    stmt.deleteFileRow.run(filePath)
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

    referenceNamesAfter(after, limit) {
      const rows = (
        after === null
          ? stmt.firstReferenceNames.all(limit)
          : stmt.referenceNamesAfter.all(after, limit)
      ) as { name: string }[]
      return rows.map((row) => row.name)
    },
    referencesNamed(names) {
      if (names.length === 0) return []
      // One statement per page size; a pass reuses the same few.
      let query = referencesNamedStatements.get(names.length)
      if (!query) {
        query = db.prepare(
          `SELECT * FROM unresolved_refs WHERE reference_name IN (${names.map(() => "?").join(",")}) ORDER BY reference_name, id`
        )
        referencesNamedStatements.set(names.length, query)
      }
      return query.all(...names) as UnresolvedRef[]
    },
    rebuildResolvedReferences: db.transaction(
      (
        fill: (write: (edges: readonly GraphEdge[], resolvedIds: readonly number[]) => void) => void
      ) => {
        db.exec(
          "DELETE FROM edges WHERE provenance IN ('resolved', 'resolved-ambiguous'); DELETE FROM resolved_ref_ids;"
        )
        fill((edges, resolvedIds) => {
          for (const edge of edges) stmt.insertEdge.run(normaliseEdge(edge))
          for (const id of resolvedIds) stmt.markResolved.run(id)
        })
        stmt.markResolutionCurrent.run()
      }
    ),
    resolutionCurrent() {
      const row = stmt.resolution.get() as { value: string } | undefined
      return row?.value === "current"
    },
    unresolvedAll() {
      return stmt.unresolvedAll.all() as UnresolvedRef[]
    },
    deleteUnresolved(idList) {
      const ids = idList ? [...idList] : []
      if (ids.length === 0) return
      const del = db.prepare(
        `DELETE FROM unresolved_refs WHERE id IN (${ids.map(() => "?").join(",")})`
      )
      db.transaction(() => {
        stmt.markResolutionStale.run()
        db.prepare(
          `DELETE FROM resolved_ref_ids WHERE id IN (${ids.map(() => "?").join(",")})`
        ).run(...ids)
        del.run(...ids)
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

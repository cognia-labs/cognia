// SQLite-backed index store (FTS5).
//
// The index's only store: FTS5 ranking and on-disk persistence, on the
// SQLite that Node and Bun ship. The caller (store.ts) owns the rebuild-once
// recovery when the index file cannot be opened.

import fs from "node:fs"
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite"

import type { LinkRole } from "./model.ts"
import { SCHEMA_SQL } from "./schema.ts"
import { indexedParts, indexedText } from "./search-text.ts"
import { specifierTail } from "./specifiers.ts"
import type {
  FileCounts,
  FileRecord,
  GraphNode,
  IndexStore,
  SearchFilter,
  StoredLink,
  StoredModule,
  StoredRelation,
  WriteLease,
} from "./store.ts"

/**
 * The version of the index: the layout `schema.ts` creates and what extraction
 * puts in it. Unchanged files are never extracted again, so a change to either
 * needs a new version. A file at any other version is deleted and built again
 * from the repository: the index is a derived cache.
 */
export const SCHEMA_VERSION = 5

/**
 * How long a statement waits for another connection's write to finish before
 * failing with SQLITE_BUSY; by default it does not wait at all. The writer
 * runs off the thread that serves sessions, and readers never wait in WAL
 * mode, so this bounds only writes.
 */
const BUSY_TIMEOUT_MS = 10_000
/** A reader's wait: in WAL mode readers do not wait on writers, so this is rare. */
const READER_BUSY_TIMEOUT_MS = 200

type DatabaseClass = new (database: string) => DatabaseSync

/** How a store opens its file. */
export interface SqliteStoreOptions {
  /** The connection to open it with: a test's, that fails as it needs. */
  Database?: DatabaseClass
  /**
   * Open for reading only: no layout reset, no schema statements, nothing
   * written. A file not yet at the current layout fails to open, and the
   * caller waits for the writer to bring it there.
   */
  reader?: boolean
}

/** No writer has brought the file to the current layout yet (or created it). */
export class IndexLayoutNotReadyError extends Error {
  constructor(found: number | null) {
    super(
      found === null
        ? "the code index has not been written yet"
        : `code index layout ${found} is not the current ${SCHEMA_VERSION}`
    )
    this.name = "IndexLayoutNotReadyError"
  }
}

type CountRow = { c: number }

const NODE_SELECT = `
  SELECT n.key, n.id, n.file, f.path AS file_path, f.language, n.parent, n.kind, n.name,
         n.qualified_name, n.start_line, n.start_col, n.end_line, n.end_col, n.docstring,
         n.signature, n.visibility, n.is_exported, n.is_async, n.is_static, n.is_part, n.return_type
  FROM nodes n JOIN files f ON f.id = n.file`

function schemaVersion(db: DatabaseSync): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
}

/**
 * Per-connection settings; the journal mode is the file's, and persists. The SQLite of
 * macOS, which Bun uses, empties the drive's own cache at every checkpoint. That is
 * slow and only guards against a power failure, after which the index is built again.
 */
const CONNECTION_PRAGMAS = `
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = OFF;
  PRAGMA checkpoint_fullfsync = OFF;
`

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close()
  } catch {
    // The handle may already be unusable.
  }
}

/**
 * Lay the file out at the current version, or say it holds another one.
 * The check and the layout are one IMMEDIATE transaction, which takes the
 * write lock first: a second connection laying out the same new file waits
 * for this one to finish and then finds the current version, never the
 * half-made tables it might take for an old layout and delete.
 */
function layOut(db: DatabaseSync, inMemory: boolean): "current" | "other-layout" {
  db.exec("BEGIN IMMEDIATE")
  try {
    if (schemaVersion(db) === SCHEMA_VERSION) {
      db.exec("COMMIT")
      return "current"
    }
    const { c } = db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'")
      .get() as CountRow
    // An in-memory database is always new, so only a file can hold an old layout.
    if (c > 0 && !inMemory) {
      db.exec("ROLLBACK")
      return "other-layout"
    }
    db.exec(SCHEMA_SQL)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec("COMMIT")
    return "current"
  } catch (error) {
    try {
      db.exec("ROLLBACK")
    } catch {
      // A failed BEGIN leaves nothing to roll back.
    }
    throw error
  }
}

/**
 * Open `database` at the current layout. A file with tables at another version
 * is deleted and created again: deleting is instant, while dropping a large
 * index's tables reads every page of them (about 15 s for this repository's
 * 2.6 GB).
 *
 * Switching a new file to WAL can fail with SQLITE_BUSY at once, without
 * waiting, while another connection is switching it too; the caller retries
 * an open that failed busy (`isSqliteBusy`), and never deletes the file.
 */
function openCurrentLayout(database: string, Database: DatabaseClass): DatabaseSync {
  const inMemory = database === ":memory:"
  for (let attempt = 0; ; attempt += 1) {
    const db = new Database(database)
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
      // Outside a transaction, which cannot change the journal mode.
      db.exec("PRAGMA journal_mode = WAL")
      db.exec(CONNECTION_PRAGMAS)
      if (layOut(db, inMemory) === "current") return db
      closeQuietly(db)
      if (attempt > 0) throw new Error("the code index file kept another layout after a reset")
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${database}${suffix}`, { force: true })
    } catch (error) {
      // A corrupt or locked file: release the handle so the caller can delete
      // the file (corrupt) or open it again later (locked).
      closeQuietly(db)
      throw error
    }
  }
}

/** Open an index another connection has already brought to the current layout. */
function openForReading(database: string, Database: DatabaseClass): DatabaseSync {
  // Opening a path SQLite has no file for would create one.
  if (database !== ":memory:" && !fs.existsSync(database)) throw new IndexLayoutNotReadyError(null)
  const db = new Database(database)
  try {
    // A reader serves queries on the thread agent sessions run on: it fails
    // fast rather than wait, and the query is retried on the next call.
    db.exec(`PRAGMA busy_timeout = ${READER_BUSY_TIMEOUT_MS}`)
    const found = schemaVersion(db)
    if (found !== SCHEMA_VERSION) throw new IndexLayoutNotReadyError(found)
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      // The handle may already be unusable.
    }
    throw error
  }
}

/** SQL and parameters that hold a search to `filter`. */
function filterSql(filter: SearchFilter): { sql: string; params: SQLInputValue[] } {
  const parts: string[] = []
  const params: SQLInputValue[] = []
  const oneOf = (column: string, values: readonly string[] | undefined) => {
    if (!values || values.length === 0) return
    parts.push(`${column} IN (${values.map(() => "?").join(", ")})`)
    params.push(...values)
  }
  oneOf("n.kind", filter.kinds)
  oneOf("f.language", filter.languages)
  const paths = (filter.paths ?? [])
    .map((path) => path.replace(/^\.?\/+|\/+$/g, ""))
    .filter(Boolean)
  if (paths.length > 0) {
    // By range, not by pattern: a path may hold characters a pattern gives meaning to.
    parts.push(`(${paths.map(() => "f.path = ? OR (f.path >= ? AND f.path < ?)").join(" OR ")})`)
    for (const path of paths) params.push(path, `${path}/`, `${path}0`)
  }
  if (filter.tests === false) parts.push("f.is_test = 0")
  return { sql: parts.map((part) => ` AND ${part}`).join(""), params }
}

/** A store over `database` (":memory:" or a filesystem path). */
export function createSqliteStore(
  database: string,
  { reader = false, Database = DatabaseSync }: SqliteStoreOptions = {}
): IndexStore {
  const db = reader ? openForReading(database, Database) : openCurrentLayout(database, Database)

  const prepared = new Map<string, StatementSync>()
  /** Each statement is prepared once, on first use: a query needs few of them. */
  const sql = (text: string): StatementSync => {
    let statement = prepared.get(text)
    if (!statement) prepared.set(text, (statement = db.prepare(text)))
    return statement
  }
  const one = <T>(text: string, ...params: SQLInputValue[]): T | null =>
    (sql(text).get(...params) as T | undefined) ?? null
  const all = <T>(text: string, ...params: SQLInputValue[]): T[] => sql(text).all(...params) as T[]
  const run = (text: string, ...params: SQLInputValue[]): void => {
    const statement = sql(text)
    // `run` also reads the last inserted row's number, and throws when a number
    // cannot hold it: deleting from an FTS5 table leaves one of its own there.
    statement.setReadBigInts(true)
    statement.run(...params)
  }
  const next = (table: string, column: string): number =>
    one<{ n: number }>(`SELECT COALESCE(MAX(${column}), 0) + 1 AS n FROM ${table}`)!.n

  let depth = 0
  function within<T>(begin: string, fn: () => T): T {
    if (depth > 0) return fn()
    db.exec(begin)
    depth += 1
    try {
      const result = fn()
      db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        db.exec("ROLLBACK")
      } catch {
        // SQLite already rolled back (a full disk, an interrupted write).
      }
      throw error
    } finally {
      depth -= 1
    }
  }

  const fact = (key: string): string | null =>
    one<{ value: string }>("SELECT value FROM facts WHERE key = ?", key)?.value ?? null
  const setFact = (key: string, value: string | null) => {
    if (value === null) run("DELETE FROM facts WHERE key = ?", key)
    else run("INSERT OR REPLACE INTO facts (key, value) VALUES (?, ?)", key, value)
  }
  const revision = () => Number(fact("revision") ?? 0)

  const file = (id: number) => one<FileRecord>("SELECT * FROM files WHERE id = ?", id)

  /** Delete what a file contributes, leaving its row. */
  function clearFile(id: number): void {
    const record = file(id)
    if (record?.first_node != null && record.last_node != null) {
      const range = [record.first_node, record.last_node]
      run("DELETE FROM search WHERE rowid BETWEEN ? AND ?", ...range)
      run("DELETE FROM relations WHERE source BETWEEN ? AND ?", ...range)
      run("DELETE FROM links WHERE owner BETWEEN ? AND ?", ...range)
      run("DELETE FROM nodes WHERE key BETWEEN ? AND ?", ...range)
    }
    run("DELETE FROM modules WHERE file = ?", id)
  }

  return {
    read: (fn) => within("BEGIN", fn),
    write(fn) {
      within("BEGIN IMMEDIATE", () => {
        if (fn()) setFact("revision", String(revision() + 1))
      })
    },
    revision,
    fact,
    setFact,

    // ---- files ----

    fileCounts() {
      const { total } = one<{ total: number }>("SELECT COUNT(*) AS total FROM files")!
      const { pending } = one<{ pending: number }>(
        "SELECT COUNT(*) AS pending FROM files WHERE content_hash IS NULL AND skipped IS NULL"
      )!
      const { skipped, incomplete } = one<{ skipped: number; incomplete: number }>(
        `SELECT COUNT(skipped) AS skipped, COUNT(errors) AS incomplete
         FROM files WHERE errors IS NOT NULL OR skipped IS NOT NULL`
      )!
      return { indexed: total - pending - skipped, pending, skipped, incomplete } as FileCounts
    },
    stats() {
      const languages: Record<string, number> = {}
      let files = 0
      for (const row of all<{ language: string; c: number }>(
        "SELECT language, COUNT(*) AS c FROM files WHERE content_hash IS NOT NULL GROUP BY language"
      )) {
        languages[row.language] = row.c
        files += row.c
      }
      const symbols = one<CountRow>("SELECT COUNT(*) AS c FROM nodes WHERE kind != 'file'")!.c
      const relations = one<CountRow>("SELECT COUNT(*) AS c FROM relations")!.c
      return { files, symbols, relations, languages }
    },
    file,
    fileByPath: (path) => one<FileRecord>("SELECT * FROM files WHERE path = ?", path),
    allFiles: () => all<FileRecord>("SELECT * FROM files"),
    listFiles({ after = "", limit, under, troubled = false }) {
      const scope = under ? filterSql({ paths: [under] }) : { sql: "", params: [] }
      return all<FileRecord>(
        `SELECT * FROM files f WHERE path > ?${
          troubled ? " AND (errors IS NOT NULL OR skipped IS NOT NULL)" : ""
        }${scope.sql} ORDER BY path LIMIT ?`,
        after,
        ...scope.params,
        limit
      )
    },
    addFile(path, language, isTest) {
      const id = next("files", "id")
      run(
        "INSERT INTO files (id, path, language, is_test) VALUES (?, ?, ?, ?)",
        id,
        path,
        language,
        isTest ? 1 : 0
      )
      return id
    },
    putFile(id, record, extracted, modules) {
      clearFile(id)
      const first = next("nodes", "key")
      extracted.nodes.forEach((node, at) => {
        const key = first + at
        run(
          `INSERT INTO nodes (key, id, file, parent, kind, name, qualified_name, start_line, start_col,
             end_line, end_col, docstring, signature, visibility, is_exported, is_async, is_static,
             is_part, return_type)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          key,
          node.id,
          id,
          node.parent === null ? null : first + node.parent,
          node.kind,
          node.name,
          node.qualified_name,
          node.start_line,
          node.start_col,
          node.end_line,
          node.end_col,
          node.docstring,
          node.signature,
          node.visibility,
          node.is_exported,
          node.is_async,
          node.is_static,
          node.is_part ? 1 : 0,
          node.return_type
        )
        if (node.kind === "file") return
        const about = node.text ?? `${node.docstring ?? ""}\n${node.signature ?? ""}`
        run(
          "INSERT INTO search (rowid, name, words, body) VALUES (?, ?, ?, ?)",
          key,
          indexedText(node.name),
          `${indexedText(node.qualified_name)} ${indexedParts(node.qualified_name)}`,
          indexedText(about)
        )
      })
      const firstModule = next("modules", "id")
      modules.forEach((module, at) =>
        run(
          "INSERT INTO modules (id, file, specifier, tail, state, target) VALUES (?, ?, ?, ?, ?, ?)",
          firstModule + at,
          id,
          module.specifier,
          specifierTail(module.specifier),
          module.state,
          module.target
        )
      )
      const isOutside = (module: number | undefined) =>
        module !== undefined && modules[module]!.state === "outside"
      const at = (index: number | undefined, base: number) =>
        index === undefined ? null : base + index
      extracted.relations.forEach((relation, seq) => {
        // What a package exports is not the index's to know.
        if (isOutside(relation.module)) return
        const isValue = relation.value !== undefined
        run(
          `INSERT INTO relations (source, seq, kind, line, col, target, module, path, member, value)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          first + relation.source,
          seq,
          relation.kind,
          relation.line,
          relation.col,
          at(relation.target, first),
          isValue ? null : at(relation.module, firstModule),
          isValue ? null : (relation.path ?? null),
          relation.member ?? null,
          relation.value ?? null
        )
      })
      extracted.links.forEach((link, seq) => {
        if (isOutside(link.module)) return
        run(
          `INSERT INTO links (owner, role, name, seq, target, module, path, instance)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          first + link.owner,
          link.role,
          link.name,
          seq,
          at(link.target, first),
          at(link.module, firstModule),
          link.path ?? null,
          link.instance ? 1 : 0
        )
      })
      run(
        `UPDATE files SET content_hash = ?, size = ?, modified_at = ?, indexed_at = ?,
           first_node = ?, last_node = ?, errors = ?, skipped = NULL WHERE id = ?`,
        record.content_hash,
        record.size,
        record.modified_at,
        record.indexed_at,
        first,
        first + extracted.nodes.length - 1,
        extracted.errors.length > 0 ? JSON.stringify(extracted.errors) : null,
        id
      )
    },
    skipFile(id, reason, record) {
      clearFile(id)
      run(
        `UPDATE files SET content_hash = NULL, size = ?, modified_at = ?, indexed_at = ?,
           first_node = NULL, last_node = NULL, errors = NULL, skipped = ? WHERE id = ?`,
        record.size,
        record.modified_at,
        record.indexed_at,
        reason,
        id
      )
    },
    touchFile(id, record) {
      run(
        "UPDATE files SET size = ?, modified_at = ?, indexed_at = ? WHERE id = ?",
        record.size,
        record.modified_at,
        record.indexed_at,
        id
      )
    },
    expireFile(id) {
      run("UPDATE files SET content_hash = '' WHERE id = ? AND content_hash IS NOT NULL", id)
    },
    removeFile(id) {
      const importers = all<StoredModule>(
        "SELECT * FROM modules WHERE target = ? AND file != ?",
        id,
        id
      )
      clearFile(id)
      run("DELETE FROM files WHERE id = ?", id)
      run("UPDATE modules SET state = 'missing', target = NULL WHERE target = ?", id)
      return importers
    },

    // ---- symbols ----

    node: (key) => one<GraphNode>(`${NODE_SELECT} WHERE n.key = ?`, key),
    nodeById: (id) => one<GraphNode>(`${NODE_SELECT} WHERE n.id = ?`, id),
    nodesByQualifiedName: (name, limit) =>
      all<GraphNode>(
        `${NODE_SELECT} WHERE n.qualified_name = ? ORDER BY n.is_exported DESC, f.path, n.key LIMIT ?`,
        name,
        limit
      ),
    nodesByName: (name, limit) =>
      all<GraphNode>(
        `${NODE_SELECT} WHERE n.name = ? AND n.kind != 'file'
         ORDER BY n.is_exported DESC, f.path, n.key LIMIT ?`,
        name,
        limit
      ),
    children: (parent, name) =>
      all<GraphNode>(
        `${NODE_SELECT} WHERE n.parent = ? AND n.name = ? ORDER BY n.key`,
        parent,
        name
      ),

    // ---- relations ----

    relationsFrom: (source) =>
      all<StoredRelation>("SELECT * FROM relations WHERE source = ? ORDER BY seq", source),
    relationsTo: (target) =>
      all<StoredRelation>("SELECT * FROM relations WHERE target = ?", target),
    relationsAt: (path, module) =>
      module === undefined
        ? all<StoredRelation>("SELECT * FROM relations WHERE path = ?", path)
        : all<StoredRelation>(
            "SELECT * FROM relations WHERE path = ? AND module = ?",
            path,
            module
          ),
    relationsNamed: (member, limit) =>
      all<StoredRelation>("SELECT * FROM relations WHERE member = ? LIMIT ?", member, limit),
    module: (id) => one<StoredModule>("SELECT * FROM modules WHERE id = ?", id),
    modulesMeaning: (target) => all<StoredModule>("SELECT * FROM modules WHERE target = ?", target),
    modulesOf: (id) => all<StoredModule>("SELECT * FROM modules WHERE file = ?", id),
    modulesWithTail(tails, unresolved) {
      const out: StoredModule[] = []
      for (const tail of tails)
        out.push(
          ...all<StoredModule>(
            `SELECT * FROM modules WHERE tail = ?${unresolved ? " AND state != 'file'" : ""}`,
            tail
          )
        )
      return out
    },
    allModules: () => all<StoredModule>("SELECT * FROM modules"),
    setModule: (id, state, target) =>
      run("UPDATE modules SET state = ?, target = ? WHERE id = ?", state, target, id),
    links: (owner: number, role: LinkRole, name?: string) =>
      name === undefined
        ? all<StoredLink>(
            "SELECT * FROM links WHERE owner = ? AND role = ? ORDER BY name, seq",
            owner,
            role
          )
        : all<StoredLink>(
            "SELECT * FROM links WHERE owner = ? AND role = ? AND name = ? ORDER BY seq",
            owner,
            role,
            name
          ),
    linksThrough: (module) => all<StoredLink>("SELECT * FROM links WHERE module = ?", module),

    // ---- search ----

    search(expression, filter, limit) {
      const { sql: where, params } = filterSql(filter)
      // Lower is better in bm25. A name says most about what a symbol is, then
      // its parts and where it is, then what is written about it.
      return all<GraphNode>(
        `${NODE_SELECT} JOIN search ON search.rowid = n.key
         WHERE search MATCH ?${where} ORDER BY bm25(search, 8.0, 3.0, 1.0), n.key LIMIT ?`,
        expression,
        ...params,
        limit
      )
    },
    searchName(name, filter, limit) {
      const { sql: where, params } = filterSql(filter)
      return all<GraphNode>(
        `${NODE_SELECT} WHERE (n.name = ? OR n.qualified_name = ?) AND n.kind != 'file'${where}
         ORDER BY n.is_exported DESC, f.is_test, f.path, n.key LIMIT ?`,
        name,
        name,
        ...params,
        limit
      )
    },

    // ---- the write lease ----

    acquireWriteLease(owner, now, ttlMs) {
      const row = one<{ owner: string }>(
        `INSERT INTO write_lease (id, owner, expires_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
           WHERE write_lease.owner = excluded.owner OR write_lease.expires_at <= ?
         RETURNING owner`,
        owner,
        now + ttlMs,
        now
      )
      return row?.owner === owner
    },
    releaseWriteLease: (owner) => run("DELETE FROM write_lease WHERE id = 1 AND owner = ?", owner),
    writeLease: () =>
      one<WriteLease>("SELECT owner, expires_at AS expiresAt FROM write_lease WHERE id = 1"),

    close: () => void db.close(),
  }
}

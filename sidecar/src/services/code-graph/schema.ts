// The index's SQLite schema (ported from colbymchenry/codegraph, MIT).
//
// Laid out at store init, in one transaction with the PRAGMA user_version that
// marks it done (store-sqlite.ts sets the connection's journal mode first). The
// index is a derived cache: a file at another SCHEMA_VERSION is deleted and
// built again from the repository, never migrated.

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS files (
  path          TEXT PRIMARY KEY,
  content_hash  TEXT,
  language      TEXT,
  size          INTEGER,
  modified_at   INTEGER,
  indexed_at    INTEGER,
  node_count    INTEGER,
  errors        TEXT
);

CREATE TABLE IF NOT EXISTS nodes (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  name           TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  file_path      TEXT NOT NULL,
  language       TEXT,
  start_line     INTEGER,
  start_col      INTEGER,
  end_line       INTEGER,
  end_col        INTEGER,
  docstring      TEXT,
  signature      TEXT,
  visibility     TEXT,
  is_exported    INTEGER DEFAULT 0,
  is_async       INTEGER DEFAULT 0,
  is_static      INTEGER DEFAULT 0,
  return_type    TEXT,
  updated_at     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_path);
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
CREATE INDEX IF NOT EXISTS idx_nodes_qname ON nodes(qualified_name);
CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind);

CREATE TABLE IF NOT EXISTS edges (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT NOT NULL,
  target      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  metadata    TEXT,
  line        INTEGER,
  col         INTEGER,
  provenance  TEXT,
  -- The reference a resolved edge links (unresolved_refs.id); null when extracted.
  ref_id      INTEGER
);

CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target);
CREATE INDEX IF NOT EXISTS idx_edges_kind ON edges(kind);
CREATE INDEX IF NOT EXISTS idx_edges_ref ON edges(ref_id) WHERE ref_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS unresolved_refs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  from_node_id    TEXT NOT NULL,
  reference_name  TEXT NOT NULL,
  reference_kind  TEXT NOT NULL,
  line            INTEGER,
  col             INTEGER,
  candidates      TEXT,
  file_path       TEXT NOT NULL,
  language        TEXT
);

-- (reference_name, id): a name's references in id order, from any id.
CREATE INDEX IF NOT EXISTS idx_unresolved_name ON unresolved_refs(reference_name);
CREATE INDEX IF NOT EXISTS idx_unresolved_file ON unresolved_refs(file_path);
CREATE INDEX IF NOT EXISTS idx_unresolved_imports ON unresolved_refs(reference_name)
  WHERE reference_kind = 'imports';

CREATE TABLE IF NOT EXISTS resolved_ref_ids (id INTEGER PRIMARY KEY);

-- Names whose references need linking again, written by the graph write that
-- changed them, in its transaction: every reference with the name from
-- from_id on. A symbol's name or qualified name is dirty from 0 (each
-- reference with it may link elsewhere now); a new reference's name from the
-- new reference's id (reference ids only grow, so that names just the new
-- ones). A resolution pass relinks a name's references a bounded batch at a
-- time and clears the name with its last batch, so a pass that is interrupted
-- leaves the rest for the next one.
CREATE TABLE IF NOT EXISTS dirty_names (
  name    TEXT PRIMARY KEY,
  from_id INTEGER NOT NULL
) WITHOUT ROWID;

-- One row per graph-wide fact. imports = 'stale': a file was added since
-- the import references were last linked, so any of them may link elsewhere.
CREATE TABLE IF NOT EXISTS graph_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Who may write the index. Several processes open the same file (the desktop
-- sidecar, a CLI, the tool bridge each agent engine starts), and only one of
-- them indexes at a time: the writer takes this one row before it writes, renews
-- it while it works and deletes it when it is done. A row past expires_at
-- belongs to a writer that died, and the next one takes it over.
CREATE TABLE IF NOT EXISTS write_lease (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  owner      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Full-text search over symbol identity + docs, kept in sync by triggers.
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  name,
  qualified_name,
  docstring,
  signature,
  content = 'nodes',
  content_rowid = 'rowid'
);

CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, name, qualified_name, docstring, signature)
  VALUES (new.rowid, new.name, new.qualified_name, new.docstring, new.signature);
END;

CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, name, qualified_name, docstring, signature)
  VALUES ('delete', old.rowid, old.name, old.qualified_name, old.docstring, old.signature);
END;

CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, name, qualified_name, docstring, signature)
  VALUES ('delete', old.rowid, old.name, old.qualified_name, old.docstring, old.signature);
  INSERT INTO nodes_fts(rowid, name, qualified_name, docstring, signature)
  VALUES (new.rowid, new.name, new.qualified_name, new.docstring, new.signature);
END;
`

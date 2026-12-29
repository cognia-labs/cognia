// The index's SQLite schema.
//
// Laid out at store init, in one transaction with the PRAGMA user_version that
// marks it done (store-sqlite.ts sets the connection's journal mode first). The
// index is a derived cache: a file at another SCHEMA_VERSION is deleted and
// built again from the repository, never migrated.
//
// Every row belongs to one file and is written and deleted with it. The one
// column that crosses files is `modules.target`: which file an import means.
// Who calls what is not stored for calls that leave their file; it is looked up
// through `modules` and `links` when asked (`graph.ts`).

export const SCHEMA_SQL = `
CREATE TABLE files (
  id           INTEGER PRIMARY KEY,
  path         TEXT NOT NULL UNIQUE,
  language     TEXT NOT NULL,
  is_test      INTEGER NOT NULL,
  -- Null until the file has been indexed.
  content_hash TEXT,
  size         INTEGER,
  modified_at  INTEGER,
  indexed_at   INTEGER,
  -- The file's nodes are the keys from first_node (the file itself) to last_node.
  first_node   INTEGER,
  last_node    INTEGER,
  -- JSON list: what could not be read in it.
  errors       TEXT,
  -- Why the file is known but not indexed ('too-large', 'unreadable').
  skipped      TEXT
);
CREATE INDEX files_pending ON files(id) WHERE content_hash IS NULL AND skipped IS NULL;
CREATE INDEX files_troubled ON files(path) WHERE errors IS NOT NULL OR skipped IS NOT NULL;

CREATE TABLE nodes (
  key            INTEGER PRIMARY KEY,
  id             TEXT NOT NULL UNIQUE,
  file           INTEGER NOT NULL,
  parent         INTEGER,
  kind           TEXT NOT NULL,
  name           TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  start_line     INTEGER NOT NULL,
  start_col      INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  end_col        INTEGER NOT NULL,
  docstring      TEXT,
  signature      TEXT,
  visibility     TEXT,
  is_exported    INTEGER NOT NULL,
  is_async       INTEGER NOT NULL,
  is_static      INTEGER NOT NULL,
  is_part        INTEGER NOT NULL,
  return_type    TEXT
);
CREATE INDEX nodes_name ON nodes(name);
CREATE INDEX nodes_qualified_name ON nodes(qualified_name);
CREATE INDEX nodes_parent ON nodes(parent, name);

-- The module specifiers a file names. state: 'file' (target says which),
-- 'missing' (meant to be here, not found), 'outside' (a package).
CREATE TABLE modules (
  id        INTEGER PRIMARY KEY,
  file      INTEGER NOT NULL,
  specifier TEXT NOT NULL,
  -- The name a file must have to be meant (specifierTail).
  tail      TEXT NOT NULL,
  state     TEXT NOT NULL,
  target    INTEGER
);
CREATE INDEX modules_file ON modules(file);
CREATE INDEX modules_target ON modules(target) WHERE target IS NOT NULL;
CREATE INDEX modules_tail ON modules(tail);

-- ExtractedRelation (model.ts), clustered by the symbol it starts from.
CREATE TABLE relations (
  source INTEGER NOT NULL,
  seq    INTEGER NOT NULL,
  kind   TEXT NOT NULL,
  line   INTEGER NOT NULL,
  col    INTEGER NOT NULL,
  target INTEGER,
  module INTEGER,
  path   TEXT,
  member TEXT,
  value  TEXT,
  PRIMARY KEY (source, seq)
) WITHOUT ROWID;
CREATE INDEX relations_target ON relations(target) WHERE target IS NOT NULL;
CREATE INDEX relations_path ON relations(path, module) WHERE path IS NOT NULL;
CREATE INDEX relations_member ON relations(member) WHERE member IS NOT NULL;

-- ExtractedLink (model.ts), clustered by the symbol it leads on from.
CREATE TABLE links (
  owner    INTEGER NOT NULL,
  role     TEXT NOT NULL,
  name     TEXT NOT NULL,
  seq      INTEGER NOT NULL,
  target   INTEGER,
  module   INTEGER,
  path     TEXT,
  instance INTEGER NOT NULL,
  PRIMARY KEY (owner, role, name, seq)
) WITHOUT ROWID;
CREATE INDEX links_module ON links(module) WHERE module IS NOT NULL;

-- One row per index-wide fact. 'revision' grows with every change a query can
-- see; 'building' is there while a first build has not finished; 'config' is
-- the fingerprint of the files that decide module resolution.
CREATE TABLE facts (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

-- Who may write the index. Several processes open the same file (the desktop
-- sidecar, a CLI, the tool bridge each agent engine starts), and only one of
-- them indexes at a time: the writer takes this one row before it writes, renews
-- it while it works and deletes it when it is done. A row past expires_at
-- belongs to a writer that died, and the next one takes it over.
CREATE TABLE write_lease (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  owner      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Full text by node key, over words made by search-text.ts. The text itself is
-- not kept (content = ''): nodes and the files have it.
CREATE VIRTUAL TABLE search USING fts5(
  name,
  words,
  body,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2'
);
`

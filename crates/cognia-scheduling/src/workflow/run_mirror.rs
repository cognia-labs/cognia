//! SQLite-backed run-state mirror.
//!
//! The Dexie-side event log in the webview is the canonical record of what
//! every step did. This file persists ONLY a thin shadow of the run
//! envelope (one row per run with status + last-completed-step + frozen
//! snapshot) so that:
//!
//!   1. A webview crash + reload doesn't lose the in-flight run; the TS
//!      orchestrator re-hydrates from `Self::list_in_flight()` on boot.
//!   2. The Rust trigger daemon can answer "is this workflow already
//!      running?" without needing access to Dexie.
//!
//! Two design rules:
//!
//! - **Append-on-first-persist + update-thereafter** — the row is keyed by
//!   `run_id` and rewritten in place. We never insert a second row for the
//!   same run.
//! - **Snapshot is mandatory on first persist** — once stored we never need
//!   it from TS again. Subsequent persists carry just status + last_step_id.

use std::fs;
use std::path::{Path, PathBuf};

use once_cell::sync::OnceCell;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value as JsonValue;

use super::triggers::file_watch::{FileStamp, FileWatchKey, StoredListing};
use super::types::{
    InFlightRunRow, PersistRunStateInput, RunStatus, WorkflowWaitEventRow,
    WorkflowWaitpointDecisionInput, WorkflowWaitpointRow,
};

/// `trigger.file.watch`: what the watched tree looked like when its last change
/// was accounted for, and the run the watch waits for. Here because the native
/// daemon needs both without the renderer.
///
/// The first statement drops a table keyed by node id alone, in which copies of
/// a workflow overwrote each other.
const FILE_WATCH_SCHEMA: &str = r#"
DROP TABLE IF EXISTS file_watch_cursor;
CREATE TABLE IF NOT EXISTS file_watch_listing (
    workflow_id TEXT NOT NULL,
    trigger_id  TEXT NOT NULL,
    root        TEXT NOT NULL,
    root_id     INTEGER,
    coverage    TEXT NOT NULL,
    listed_at   INTEGER NOT NULL,
    PRIMARY KEY (workflow_id, trigger_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS file_watch_entry (
    workflow_id TEXT NOT NULL,
    trigger_id  TEXT NOT NULL,
    path        TEXT NOT NULL,
    modified_ms INTEGER NOT NULL,
    size        INTEGER NOT NULL,
    file_id     INTEGER,
    PRIMARY KEY (workflow_id, trigger_id, path)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS file_watch_run (
    workflow_id TEXT NOT NULL,
    trigger_id  TEXT NOT NULL,
    run_id      TEXT NOT NULL,
    follow_up   INTEGER NOT NULL,
    PRIMARY KEY (workflow_id, trigger_id)
) WITHOUT ROWID;
"#;

#[derive(Debug, thiserror::Error)]
pub enum MirrorError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("serde_json: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("invalid status '{0}'")]
    InvalidStatus(String),
    #[error("missing snapshot — call persist with snapshot on first write for run '{0}'")]
    MissingSnapshot(String),
    #[error("invalid waitpoint terminal status '{0}'")]
    InvalidWaitpointStatus(String),
}

pub type Result<T> = std::result::Result<T, MirrorError>;

pub struct RunMirror {
    /// On-disk path; `None` for an in-memory (test) connection that is filled
    /// eagerly because it can't be reopened from a path.
    path: Option<PathBuf>,
    conn: OnceCell<Mutex<Connection>>,
}

impl RunMirror {
    /// Register the mirror DB path. The SQLite connection (file open + schema
    /// creation) is opened **lazily on first use**, not here, so it stays off
    /// the synchronous Tauri startup path — nothing at boot reads the mirror.
    /// The cron daemon's first tick and the TS orchestrator's run-state calls
    /// are the first touches, both off the main thread.
    pub fn open(path: PathBuf) -> Result<Self> {
        Ok(Self {
            path: Some(path),
            conn: OnceCell::new(),
        })
    }

    /// Open an in-memory database. Used by tests so they don't touch disk.
    /// In-memory connections can't be reopened from a path, so the cell is
    /// filled eagerly here.
    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self> {
        let conn = cognia_core::sqlite::open_in_memory_configured(
            cognia_core::sqlite::SqliteOpenProfile::BalancedNormal,
        )?;
        conn.execute_batch(
            r#"
            CREATE TABLE workflow_run_mirror (
                run_id          TEXT PRIMARY KEY,
                workflow_id     TEXT NOT NULL,
                status          TEXT NOT NULL,
                last_step_id    TEXT,
                snapshot_json   TEXT NOT NULL,
                started_at      INTEGER NOT NULL,
                updated_at      INTEGER NOT NULL
            );
            CREATE TABLE workflow_waitpoint (
                id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
                run_id TEXT NOT NULL, workflow_id TEXT NOT NULL, step_id TEXT NOT NULL,
                event_key TEXT NOT NULL, correlation_id TEXT, title TEXT, message TEXT,
                created_at INTEGER NOT NULL, not_before INTEGER NOT NULL, expires_at INTEGER,
                resolution_json TEXT, notification_sent_at INTEGER,
                resolution_notification_sent_at INTEGER, updated_at INTEGER NOT NULL
            );
            CREATE TABLE workflow_wait_event (
                id TEXT PRIMARY KEY, event_key TEXT NOT NULL, correlation_id TEXT,
                source TEXT NOT NULL, data_json TEXT, emitted_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL, consumed_by_waitpoint_id TEXT, consumed_at INTEGER
            );
            "#,
        )?;
        conn.execute_batch(FILE_WATCH_SCHEMA)?;
        let cell = OnceCell::new();
        let _ = cell.set(Mutex::new(conn));
        Ok(Self {
            path: None,
            conn: cell,
        })
    }

    /// Lazily open (and schema-init) the file-backed connection on first use.
    /// On open error the cell stays empty so a later call can retry.
    fn conn(&self) -> Result<&Mutex<Connection>> {
        self.conn.get_or_try_init(|| {
            let path = self
                .path
                .clone()
                .ok_or_else(|| MirrorError::Io(std::io::Error::other("run mirror path unset")))?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let conn = cognia_core::sqlite::open_configured(
                &path,
                cognia_core::sqlite::SqliteOpenProfile::BalancedNormal,
            )?;
            conn.execute_batch(
                r#"
                CREATE TABLE IF NOT EXISTS workflow_run_mirror (
                    run_id          TEXT PRIMARY KEY,
                    workflow_id     TEXT NOT NULL,
                    status          TEXT NOT NULL,
                    last_step_id    TEXT,
                    snapshot_json   TEXT NOT NULL,
                    started_at      INTEGER NOT NULL,
                    updated_at      INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_run_mirror_status
                    ON workflow_run_mirror(status);
                CREATE INDEX IF NOT EXISTS idx_run_mirror_workflow
                    ON workflow_run_mirror(workflow_id);

                CREATE TABLE IF NOT EXISTS workflow_waitpoint (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
                    run_id TEXT NOT NULL, workflow_id TEXT NOT NULL, step_id TEXT NOT NULL,
                    event_key TEXT NOT NULL, correlation_id TEXT, title TEXT, message TEXT,
                    created_at INTEGER NOT NULL, not_before INTEGER NOT NULL, expires_at INTEGER,
                    resolution_json TEXT, notification_sent_at INTEGER,
                    resolution_notification_sent_at INTEGER, updated_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_workflow_waitpoint_pending
                    ON workflow_waitpoint(kind, status, created_at);
                CREATE INDEX IF NOT EXISTS idx_workflow_waitpoint_event
                    ON workflow_waitpoint(event_key, status, not_before);

                CREATE TABLE IF NOT EXISTS workflow_wait_event (
                    id TEXT PRIMARY KEY, event_key TEXT NOT NULL, correlation_id TEXT,
                    source TEXT NOT NULL, data_json TEXT, emitted_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL, consumed_by_waitpoint_id TEXT, consumed_at INTEGER
                );
                CREATE INDEX IF NOT EXISTS idx_workflow_wait_event_key
                    ON workflow_wait_event(event_key, emitted_at);
                CREATE INDEX IF NOT EXISTS idx_workflow_wait_event_expiry
                    ON workflow_wait_event(expires_at);
                "#,
            )?;
            conn.execute_batch(FILE_WATCH_SCHEMA)?;
            Ok(Mutex::new(conn))
        })
    }

    pub fn file_watch_listing(&self, key: &FileWatchKey) -> Result<Option<StoredListing>> {
        let conn = self.conn()?.lock();
        let Some(mut stored) = conn
            .query_row(
                "SELECT root, root_id, coverage, listed_at FROM file_watch_listing
                 WHERE workflow_id = ?1 AND trigger_id = ?2",
                params![key.workflow_id, key.trigger_id],
                |row| {
                    Ok(StoredListing {
                        root: row.get(0)?,
                        root_id: row.get::<_, Option<i64>>(1)?.map(|id| id as u64),
                        coverage: row.get(2)?,
                        listed_at: row.get(3)?,
                        entries: Default::default(),
                    })
                },
            )
            .optional()?
        else {
            return Ok(None);
        };
        let mut stmt = conn.prepare(
            "SELECT path, modified_ms, size, file_id FROM file_watch_entry
             WHERE workflow_id = ?1 AND trigger_id = ?2",
        )?;
        let rows = stmt.query_map(params![key.workflow_id, key.trigger_id], |row| {
            Ok((
                PathBuf::from(row.get::<_, String>(0)?),
                FileStamp {
                    modified_ms: row.get(1)?,
                    size: row.get::<_, i64>(2)? as u64,
                    file_id: row.get::<_, Option<i64>>(3)?.map(|id| id as u64),
                },
            ))
        })?;
        stored.entries = rows.collect::<rusqlite::Result<_>>()?;
        Ok(Some(stored))
    }

    /// The listed files below a directory.
    pub fn file_watch_listed_below(&self, key: &FileWatchKey, dir: &Path) -> Result<Vec<PathBuf>> {
        let Some(dir) = dir.to_str() else {
            return Ok(Vec::new());
        };
        let conn = self.conn()?.lock();
        // The names between `dir/` and the character after the separator.
        let separator = std::path::MAIN_SEPARATOR;
        let after = char::from(separator as u8 + 1);
        let mut stmt = conn.prepare(
            "SELECT path FROM file_watch_entry
             WHERE workflow_id = ?1 AND trigger_id = ?2 AND path > ?3 AND path < ?4",
        )?;
        let rows = stmt.query_map(
            params![
                key.workflow_id,
                key.trigger_id,
                format!("{dir}{separator}"),
                format!("{dir}{after}"),
            ],
            |row| Ok(PathBuf::from(row.get::<_, String>(0)?)),
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn replace_file_watch_listing(
        &self,
        key: &FileWatchKey,
        listing: &StoredListing,
    ) -> Result<()> {
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction()?;
        forget_listing(&tx, key)?;
        tx.execute(
            "INSERT INTO file_watch_listing
                 (workflow_id, trigger_id, root, root_id, coverage, listed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                key.workflow_id,
                key.trigger_id,
                listing.root,
                listing.root_id.map(|id| id as i64),
                listing.coverage,
                listing.listed_at,
            ],
        )?;
        write_entries(
            &tx,
            key,
            listing
                .entries
                .iter()
                .map(|(path, stamp)| (path, Some(stamp))),
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Account for some paths without walking the tree. Does nothing for a
    /// watch that has no listing.
    pub fn update_file_watch_listing(
        &self,
        key: &FileWatchKey,
        listed_at: i64,
        entries: &[(PathBuf, Option<FileStamp>)],
    ) -> Result<()> {
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction()?;
        let known = tx.execute(
            "UPDATE file_watch_listing SET listed_at = ?3
             WHERE workflow_id = ?1 AND trigger_id = ?2",
            params![key.workflow_id, key.trigger_id, listed_at],
        )?;
        if known == 1 {
            write_entries(
                &tx,
                key,
                entries.iter().map(|(path, stamp)| (path, stamp.as_ref())),
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn forget_file_watch_listing(&self, key: &FileWatchKey) -> Result<()> {
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction()?;
        forget_listing(&tx, key)?;
        tx.commit()?;
        Ok(())
    }

    /// The run a watch waits for, and whether only doubtful changes started it.
    pub fn file_watch_run(&self, key: &FileWatchKey) -> Result<Option<(String, bool)>> {
        let conn = self.conn()?.lock();
        Ok(conn
            .query_row(
                "SELECT run_id, follow_up FROM file_watch_run
                 WHERE workflow_id = ?1 AND trigger_id = ?2",
                params![key.workflow_id, key.trigger_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    pub fn hold_file_watch_run(
        &self,
        key: &FileWatchKey,
        run_id: &str,
        follow_up: bool,
    ) -> Result<()> {
        let conn = self.conn()?.lock();
        conn.execute(
            "INSERT OR REPLACE INTO file_watch_run (workflow_id, trigger_id, run_id, follow_up)
             VALUES (?1, ?2, ?3, ?4)",
            params![key.workflow_id, key.trigger_id, run_id, follow_up],
        )?;
        Ok(())
    }

    pub fn release_file_watch_run(&self, key: &FileWatchKey, run_id: &str) -> Result<()> {
        let conn = self.conn()?.lock();
        conn.execute(
            "DELETE FROM file_watch_run
             WHERE workflow_id = ?1 AND trigger_id = ?2 AND run_id = ?3",
            params![key.workflow_id, key.trigger_id, run_id],
        )?;
        Ok(())
    }

    /// Checkpoint and truncate the WAL file if the connection has been opened.
    pub fn checkpoint_truncate(&self) -> Result<()> {
        if let Some(mutex) = self.conn.get() {
            let conn = mutex.lock();
            cognia_core::sqlite::checkpoint_truncate(&conn)?;
        }
        Ok(())
    }

    /// Upsert (insert-or-update) a mirror row from a persist call. The first
    /// persist for a run id MUST include a snapshot; subsequent persists may
    /// omit it (the existing snapshot is preserved).
    pub fn persist(&self, input: &PersistRunStateInput) -> Result<()> {
        let status = RunStatus::parse(&input.status)
            .ok_or_else(|| MirrorError::InvalidStatus(input.status.clone()))?;
        let now = current_millis();
        let serialized_snapshot = input
            .snapshot
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

        let existing: Option<(String, i64)> = tx
            .query_row(
                "SELECT snapshot_json, started_at FROM workflow_run_mirror WHERE run_id = ?1",
                params![input.run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;

        let (snapshot_json, started_at) = match (serialized_snapshot, existing) {
            (Some(snapshot), Some((_, started_at))) => (snapshot, started_at),
            (Some(snapshot), None) => (snapshot, now),
            (None, Some((prior, started_at))) => (prior, started_at),
            (None, None) => return Err(MirrorError::MissingSnapshot(input.run_id.clone())),
        };

        tx.execute(
            r#"
            INSERT INTO workflow_run_mirror
                (run_id, workflow_id, status, last_step_id, snapshot_json, started_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(run_id) DO UPDATE SET
                status        = excluded.status,
                last_step_id  = excluded.last_step_id,
                snapshot_json = excluded.snapshot_json,
                updated_at    = excluded.updated_at
            "#,
            params![
                input.run_id,
                input.workflow_id,
                status.as_str(),
                input.last_step_id,
                snapshot_json,
                started_at,
                now,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// List every run whose status is still in flight. The TS boot path
    /// re-emits each as a `workflow:resume` event so the orchestrator picks
    /// up where the crashed run left off.
    pub fn list_in_flight(&self) -> Result<Vec<InFlightRunRow>> {
        let conn = self.conn()?.lock();
        let mut stmt = conn.prepare(
            r#"
            SELECT run_id, workflow_id, last_step_id, snapshot_json, started_at, status
            FROM workflow_run_mirror
            WHERE status IN ('pending', 'running', 'waiting', 'paused')
            ORDER BY started_at ASC
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            let snapshot_json: String = row.get(3)?;
            Ok(MirrorRowRaw {
                run_id: row.get(0)?,
                workflow_id: row.get(1)?,
                last_step_id: row.get(2)?,
                snapshot_json,
                started_at: row.get(4)?,
                status: row.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for raw in rows {
            let raw = raw?;
            let snapshot: JsonValue = serde_json::from_str(&raw.snapshot_json)?;
            out.push(InFlightRunRow {
                run_id: raw.run_id,
                workflow_id: raw.workflow_id,
                last_step_id: raw.last_step_id,
                snapshot,
                started_at: raw.started_at,
            });
        }
        Ok(out)
    }

    /// Drop a mirror row — called when TS marks a run as completed. We could
    /// alternatively keep the row for audit, but the durable Dexie history is
    /// the source of truth so the mirror exists only for crash recovery.
    pub fn ack_completed(&self, run_id: &str) -> Result<()> {
        let conn = self.conn()?.lock();
        conn.execute(
            "DELETE FROM workflow_run_mirror WHERE run_id = ?1",
            params![run_id],
        )?;
        Ok(())
    }

    /// Insert a durable checkpoint once and return the originally stored row.
    /// Retrying creation after a renderer restart must not extend its deadline.
    pub fn create_waitpoint(
        &self,
        waitpoint: &WorkflowWaitpointRow,
    ) -> Result<WorkflowWaitpointRow> {
        let resolution_json = waitpoint
            .resolution
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let conn = self.conn()?.lock();
        conn.execute(
            r#"
            INSERT OR IGNORE INTO workflow_waitpoint
                (id, kind, status, run_id, workflow_id, step_id, event_key,
                 correlation_id, title, message, created_at, not_before, expires_at,
                 resolution_json, notification_sent_at,
                 resolution_notification_sent_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                    ?13, ?14, ?15, ?16, ?17)
            "#,
            params![
                waitpoint.id,
                waitpoint.kind,
                waitpoint.status,
                waitpoint.run_id,
                waitpoint.workflow_id,
                waitpoint.step_id,
                waitpoint.key,
                waitpoint.correlation_id,
                waitpoint.title,
                waitpoint.message,
                waitpoint.created_at,
                waitpoint.not_before,
                waitpoint.expires_at,
                resolution_json,
                waitpoint.notification_sent_at,
                waitpoint.resolution_notification_sent_at,
                waitpoint.updated_at,
            ],
        )?;
        query_waitpoint(&conn, &waitpoint.id)?
            .ok_or_else(|| MirrorError::Sqlite(rusqlite::Error::QueryReturnedNoRows))
    }

    pub fn get_waitpoint(&self, waitpoint_id: &str) -> Result<Option<WorkflowWaitpointRow>> {
        let conn = self.conn()?.lock();
        query_waitpoint(&conn, waitpoint_id)
    }

    pub fn list_pending_waitpoints(&self) -> Result<Vec<WorkflowWaitpointRow>> {
        let conn = self.conn()?.lock();
        let mut stmt = conn.prepare(
            r#"
            SELECT id, kind, status, run_id, workflow_id, step_id, event_key,
                   correlation_id, title, message, created_at, not_before, expires_at,
                   resolution_json, notification_sent_at,
                   resolution_notification_sent_at, updated_at
            FROM workflow_waitpoint
            WHERE status = 'pending'
            ORDER BY created_at ASC, id ASC
            "#,
        )?;
        let rows = stmt.query_map([], read_waitpoint_raw)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?.into_waitpoint()?);
        }
        Ok(out)
    }

    /// Resolve a checkpoint with first-writer-wins compare-and-set semantics.
    ///
    /// A decision stamped after the waitpoint's deadline (`updated_at` is the
    /// decision time) loses to the deadline: only `timed_out` and `cancelled`
    /// may still settle an expired row. Otherwise a late answer written while
    /// no waiter was alive would stand against a wait that already timed out.
    pub fn decide_waitpoint(&self, input: &WorkflowWaitpointDecisionInput) -> Result<bool> {
        if !matches!(
            input.status.as_str(),
            "resolved" | "rejected" | "timed_out" | "cancelled"
        ) {
            return Err(MirrorError::InvalidWaitpointStatus(input.status.clone()));
        }
        let resolution_json = serde_json::to_string(&input.resolution)?;
        let conn = self.conn()?.lock();
        let changed = conn.execute(
            r#"
            UPDATE workflow_waitpoint
            SET status = ?2, resolution_json = ?3, updated_at = ?4
            WHERE id = ?1 AND status = 'pending'
              AND (expires_at IS NULL OR ?2 IN ('timed_out', 'cancelled') OR ?4 <= expires_at)
            "#,
            params![input.id, input.status, resolution_json, input.updated_at],
        )?;
        Ok(changed == 1)
    }

    pub fn persist_wait_event(&self, event: &WorkflowWaitEventRow) -> Result<()> {
        let data_json = event.data.as_ref().map(serde_json::to_string).transpose()?;
        let conn = self.conn()?.lock();
        conn.execute(
            r#"
            INSERT OR IGNORE INTO workflow_wait_event
                (id, event_key, correlation_id, source, data_json, emitted_at,
                 expires_at, consumed_by_waitpoint_id, consumed_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            "#,
            params![
                event.id,
                event.key,
                event.correlation_id,
                event.source,
                data_json,
                event.emitted_at,
                event.expires_at,
                event.consumed_by_waitpoint_id,
                event.consumed_at,
            ],
        )?;
        Ok(())
    }

    pub fn prune_wait_events(&self, now: i64) -> Result<usize> {
        let conn = self.conn()?.lock();
        Ok(conn.execute(
            "DELETE FROM workflow_wait_event WHERE expires_at <= ?1",
            params![now],
        )?)
    }

    #[cfg(test)]
    fn count_wait_events(&self) -> Result<usize> {
        let conn = self.conn()?.lock();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM workflow_wait_event", [], |row| {
            row.get(0)
        })?;
        Ok(count.max(0) as usize)
    }

    /// Total mirror row count — used by tests and the diagnostics tab.
    #[allow(dead_code)]
    pub fn count(&self) -> Result<usize> {
        let conn = self.conn()?.lock();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM workflow_run_mirror", [], |row| {
            row.get(0)
        })?;
        Ok(count.max(0) as usize)
    }
}

struct MirrorRowRaw {
    run_id: String,
    workflow_id: String,
    last_step_id: Option<String>,
    snapshot_json: String,
    started_at: i64,
    #[allow(dead_code)]
    status: String,
}

struct WaitpointRowRaw {
    id: String,
    kind: String,
    status: String,
    run_id: String,
    workflow_id: String,
    step_id: String,
    key: String,
    correlation_id: Option<String>,
    title: Option<String>,
    message: Option<String>,
    created_at: i64,
    not_before: i64,
    expires_at: Option<i64>,
    resolution_json: Option<String>,
    notification_sent_at: Option<i64>,
    resolution_notification_sent_at: Option<i64>,
    updated_at: i64,
}

impl WaitpointRowRaw {
    fn into_waitpoint(self) -> Result<WorkflowWaitpointRow> {
        Ok(WorkflowWaitpointRow {
            id: self.id,
            kind: self.kind,
            status: self.status,
            run_id: self.run_id,
            workflow_id: self.workflow_id,
            step_id: self.step_id,
            key: self.key,
            correlation_id: self.correlation_id,
            title: self.title,
            message: self.message,
            created_at: self.created_at,
            not_before: self.not_before,
            expires_at: self.expires_at,
            resolution: self
                .resolution_json
                .map(|value| serde_json::from_str(&value))
                .transpose()?,
            notification_sent_at: self.notification_sent_at,
            resolution_notification_sent_at: self.resolution_notification_sent_at,
            updated_at: self.updated_at,
        })
    }
}

fn forget_listing(tx: &rusqlite::Transaction<'_>, key: &FileWatchKey) -> Result<()> {
    for sql in [
        "DELETE FROM file_watch_entry WHERE workflow_id = ?1 AND trigger_id = ?2",
        "DELETE FROM file_watch_listing WHERE workflow_id = ?1 AND trigger_id = ?2",
    ] {
        tx.execute(sql, params![key.workflow_id, key.trigger_id])?;
    }
    Ok(())
}

fn write_entries<'a>(
    tx: &rusqlite::Transaction<'_>,
    key: &FileWatchKey,
    entries: impl Iterator<Item = (&'a PathBuf, Option<&'a FileStamp>)>,
) -> Result<()> {
    let mut put = tx.prepare(
        "INSERT OR REPLACE INTO file_watch_entry
             (workflow_id, trigger_id, path, modified_ms, size, file_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    let mut remove = tx.prepare(
        "DELETE FROM file_watch_entry
         WHERE workflow_id = ?1 AND trigger_id = ?2 AND path = ?3",
    )?;
    for (path, stamp) in entries {
        // Names that are not text are left out of a listing when it is taken.
        let Some(path) = path.to_str() else { continue };
        match stamp {
            Some(stamp) => put.execute(params![
                key.workflow_id,
                key.trigger_id,
                path,
                stamp.modified_ms,
                stamp.size as i64,
                stamp.file_id.map(|id| id as i64),
            ])?,
            None => remove.execute(params![key.workflow_id, key.trigger_id, path])?,
        };
    }
    Ok(())
}

fn read_waitpoint_raw(row: &rusqlite::Row<'_>) -> rusqlite::Result<WaitpointRowRaw> {
    Ok(WaitpointRowRaw {
        id: row.get(0)?,
        kind: row.get(1)?,
        status: row.get(2)?,
        run_id: row.get(3)?,
        workflow_id: row.get(4)?,
        step_id: row.get(5)?,
        key: row.get(6)?,
        correlation_id: row.get(7)?,
        title: row.get(8)?,
        message: row.get(9)?,
        created_at: row.get(10)?,
        not_before: row.get(11)?,
        expires_at: row.get(12)?,
        resolution_json: row.get(13)?,
        notification_sent_at: row.get(14)?,
        resolution_notification_sent_at: row.get(15)?,
        updated_at: row.get(16)?,
    })
}

fn query_waitpoint(conn: &Connection, waitpoint_id: &str) -> Result<Option<WorkflowWaitpointRow>> {
    let raw = conn
        .query_row(
            r#"
            SELECT id, kind, status, run_id, workflow_id, step_id, event_key,
                   correlation_id, title, message, created_at, not_before, expires_at,
                   resolution_json, notification_sent_at,
                   resolution_notification_sent_at, updated_at
            FROM workflow_waitpoint
            WHERE id = ?1
            "#,
            params![waitpoint_id],
            read_waitpoint_raw,
        )
        .optional()?;
    raw.map(WaitpointRowRaw::into_waitpoint).transpose()
}

fn current_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Resolve the on-disk path of the mirror DB. Lives next to the rest of
/// cognia's Tauri data so it shows up alongside `vectors.sqlite`.
pub fn default_mirror_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("cognia").join("workflow-runs.sqlite")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn snapshot() -> JsonValue {
        json!({
            "id": "wf_x",
            "schemaVersion": 1,
            "name": "test",
            "nodes": [],
            "edges": [],
        })
    }

    #[test]
    fn file_backed_open_is_lazy() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("workflow-runs.sqlite");
        let mirror = RunMirror::open(path.clone()).expect("register path");
        // `open` must NOT touch disk — the eager open used to run on the
        // synchronous Tauri startup path.
        assert!(!path.exists(), "mirror db created before first use");
        // First read opens + schema-inits the file.
        assert_eq!(mirror.list_in_flight().expect("list").len(), 0);
        assert!(path.exists(), "mirror db not created on first use");
    }

    fn stamp(modified_ms: i64) -> FileStamp {
        FileStamp {
            modified_ms,
            size: 3,
            file_id: Some(u64::MAX),
        }
    }

    fn listing(root: &str, paths: &[&str]) -> StoredListing {
        StoredListing {
            root: root.into(),
            root_id: Some(u64::MAX - 1),
            coverage: "all".into(),
            listed_at: 10,
            entries: paths.iter().map(|path| (path.into(), stamp(1))).collect(),
        }
    }

    #[test]
    fn copies_of_a_workflow_keep_their_own_file_watch_state() {
        let mirror = RunMirror::open_in_memory().unwrap();
        // Copying a workflow keeps its node ids.
        let (one, copy) = (
            FileWatchKey::new("wf-1", "t"),
            FileWatchKey::new("wf-2", "t"),
        );
        for (key, root) in [(&one, "/one"), (&copy, "/two")] {
            mirror
                .replace_file_watch_listing(key, &listing(root, &["a"]))
                .unwrap();
            mirror
                .hold_file_watch_run(key, root, root == "/two")
                .unwrap();
        }
        mirror.forget_file_watch_listing(&one).unwrap();
        mirror.release_file_watch_run(&one, "/one").unwrap();
        assert_eq!(mirror.file_watch_listing(&one).unwrap(), None);
        assert_eq!(mirror.file_watch_run(&one).unwrap(), None);
        assert_eq!(
            mirror.file_watch_listing(&copy).unwrap(),
            Some(listing("/two", &["a"]))
        );
        assert_eq!(
            mirror.file_watch_run(&copy).unwrap(),
            Some(("/two".into(), true))
        );
        // The end of an earlier run releases nothing.
        mirror.release_file_watch_run(&copy, "/one").unwrap();
        assert!(mirror.file_watch_run(&copy).unwrap().is_some());
    }

    #[test]
    fn a_file_watch_listing_follows_single_changes() {
        let mirror = RunMirror::open_in_memory().unwrap();
        let key = FileWatchKey::new("wf", "t");
        let update = [("gone".into(), None), ("new".into(), Some(stamp(7)))];
        // Without a listing there is nothing to keep up to date.
        mirror.update_file_watch_listing(&key, 20, &update).unwrap();
        assert_eq!(mirror.file_watch_listing(&key).unwrap(), None);

        mirror
            .replace_file_watch_listing(&key, &listing("/r", &["gone", "kept"]))
            .unwrap();
        mirror.update_file_watch_listing(&key, 20, &update).unwrap();
        let stored = mirror.file_watch_listing(&key).unwrap().unwrap();
        assert_eq!(stored.listed_at, 20);
        assert_eq!(
            stored.entries,
            [("kept".into(), stamp(1)), ("new".into(), stamp(7))].into()
        );
        // A new listing leaves nothing of the old one behind.
        mirror
            .replace_file_watch_listing(&key, &listing("/r", &["only"]))
            .unwrap();
        let stored = mirror.file_watch_listing(&key).unwrap().unwrap();
        assert_eq!(stored, listing("/r", &["only"]));
    }

    #[test]
    fn the_listed_files_below_a_directory_are_its_own() {
        let mirror = RunMirror::open_in_memory().unwrap();
        let key = FileWatchKey::new("wf", "t");
        let paths: Vec<String> = [
            ["dir", "a"],
            ["dir", "\u{10ffff}"],
            ["dir.d", "a"],
            ["dir0", "a"],
            ["other", "dir"],
        ]
        .iter()
        .map(|parts| parts.join(std::path::MAIN_SEPARATOR_STR))
        .chain(["dir".to_string()])
        .collect();
        let names: Vec<&str> = paths.iter().map(String::as_str).collect();
        mirror
            .replace_file_watch_listing(&key, &listing("/r", &names))
            .unwrap();
        let below = mirror
            .file_watch_listed_below(&key, Path::new("dir"))
            .unwrap();
        assert_eq!(
            below,
            paths[..2].iter().map(PathBuf::from).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_table_that_named_watches_by_node_alone_is_dropped() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("workflow-runs.sqlite");
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE file_watch_cursor (trigger_id TEXT PRIMARY KEY, workflow_id TEXT);
                 INSERT INTO file_watch_cursor VALUES ('t', 'wf');",
            )
            .unwrap();
        let mirror = RunMirror::open(path).unwrap();
        let key = FileWatchKey::new("wf", "t");
        assert_eq!(mirror.file_watch_listing(&key).unwrap(), None);
        let left: i64 = mirror
            .conn()
            .unwrap()
            .lock()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name = 'file_watch_cursor'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn first_persist_requires_a_snapshot() {
        let mirror = RunMirror::open_in_memory().unwrap();
        let input = PersistRunStateInput {
            run_id: "run_a".into(),
            workflow_id: "wf_x".into(),
            status: "running".into(),
            last_step_id: None,
            snapshot: None,
        };
        let err = mirror.persist(&input).unwrap_err();
        assert!(matches!(err, MirrorError::MissingSnapshot(_)));
    }

    #[test]
    fn first_persist_with_snapshot_succeeds_and_subsequent_persists_can_omit_it() {
        let mirror = RunMirror::open_in_memory().unwrap();
        mirror
            .persist(&PersistRunStateInput {
                run_id: "run_a".into(),
                workflow_id: "wf_x".into(),
                status: "running".into(),
                last_step_id: None,
                snapshot: Some(snapshot()),
            })
            .unwrap();
        // Second persist updates the row without a snapshot.
        mirror
            .persist(&PersistRunStateInput {
                run_id: "run_a".into(),
                workflow_id: "wf_x".into(),
                status: "running".into(),
                last_step_id: Some("n_a".into()),
                snapshot: None,
            })
            .unwrap();
        let in_flight = mirror.list_in_flight().unwrap();
        assert_eq!(in_flight.len(), 1);
        assert_eq!(in_flight[0].last_step_id.as_deref(), Some("n_a"));
        assert_eq!(in_flight[0].snapshot["name"], "test");
    }

    #[test]
    fn list_in_flight_only_returns_non_terminal_runs() {
        let mirror = RunMirror::open_in_memory().unwrap();
        for (run_id, status) in [
            ("run_a", "running"),
            ("run_b", "succeeded"),
            ("run_c", "failed"),
            ("run_d", "waiting"),
        ] {
            mirror
                .persist(&PersistRunStateInput {
                    run_id: run_id.into(),
                    workflow_id: "wf_x".into(),
                    status: status.into(),
                    last_step_id: None,
                    snapshot: Some(snapshot()),
                })
                .unwrap();
        }
        let ids: Vec<_> = mirror
            .list_in_flight()
            .unwrap()
            .into_iter()
            .map(|r| r.run_id)
            .collect();
        assert!(ids.contains(&"run_a".to_string()));
        assert!(ids.contains(&"run_d".to_string()));
        assert!(!ids.contains(&"run_b".to_string()));
        assert!(!ids.contains(&"run_c".to_string()));
    }

    #[test]
    fn ack_completed_removes_the_row() {
        let mirror = RunMirror::open_in_memory().unwrap();
        mirror
            .persist(&PersistRunStateInput {
                run_id: "run_a".into(),
                workflow_id: "wf_x".into(),
                status: "running".into(),
                last_step_id: None,
                snapshot: Some(snapshot()),
            })
            .unwrap();
        assert_eq!(mirror.count().unwrap(), 1);
        mirror.ack_completed("run_a").unwrap();
        assert_eq!(mirror.count().unwrap(), 0);
    }

    #[test]
    fn invalid_status_returns_an_error() {
        let mirror = RunMirror::open_in_memory().unwrap();
        let err = mirror
            .persist(&PersistRunStateInput {
                run_id: "run_a".into(),
                workflow_id: "wf_x".into(),
                status: "nonsense".into(),
                last_step_id: None,
                snapshot: Some(snapshot()),
            })
            .unwrap_err();
        assert!(matches!(err, MirrorError::InvalidStatus(_)));
    }

    #[test]
    fn started_at_is_preserved_across_persists() {
        let mirror = RunMirror::open_in_memory().unwrap();
        mirror
            .persist(&PersistRunStateInput {
                run_id: "run_a".into(),
                workflow_id: "wf_x".into(),
                status: "running".into(),
                last_step_id: None,
                snapshot: Some(snapshot()),
            })
            .unwrap();
        let first = mirror.list_in_flight().unwrap()[0].started_at;
        std::thread::sleep(std::time::Duration::from_millis(5));
        mirror
            .persist(&PersistRunStateInput {
                run_id: "run_a".into(),
                workflow_id: "wf_x".into(),
                status: "running".into(),
                last_step_id: Some("n".into()),
                snapshot: None,
            })
            .unwrap();
        let second = mirror.list_in_flight().unwrap()[0].started_at;
        assert_eq!(first, second);
    }

    fn waitpoint() -> WorkflowWaitpointRow {
        WorkflowWaitpointRow {
            id: "wait_1".into(),
            kind: "approval".into(),
            status: "pending".into(),
            run_id: "run_a".into(),
            workflow_id: "wf_x".into(),
            step_id: "approve".into(),
            key: "approval:wait_1".into(),
            correlation_id: None,
            title: Some("Approve".into()),
            message: None,
            created_at: 100,
            not_before: 100,
            expires_at: Some(500),
            resolution: None,
            notification_sent_at: None,
            resolution_notification_sent_at: None,
            updated_at: 100,
        }
    }

    #[test]
    fn waitpoint_create_is_idempotent_and_preserves_original_deadline() {
        let mirror = RunMirror::open_in_memory().unwrap();
        let first = mirror.create_waitpoint(&waitpoint()).unwrap();
        let mut duplicate = waitpoint();
        duplicate.expires_at = Some(900);
        duplicate.updated_at = 200;

        let second = mirror.create_waitpoint(&duplicate).unwrap();

        assert_eq!(first, second);
        assert_eq!(second.expires_at, Some(500));
        assert_eq!(mirror.list_pending_waitpoints().unwrap(), vec![first]);
    }

    #[test]
    fn waitpoint_decision_is_compare_and_set() {
        let mirror = RunMirror::open_in_memory().unwrap();
        mirror.create_waitpoint(&waitpoint()).unwrap();

        let approved = mirror
            .decide_waitpoint(&WorkflowWaitpointDecisionInput {
                id: "wait_1".into(),
                status: "resolved".into(),
                resolution: json!({"decision": "approve", "decidedAt": 200}),
                updated_at: 200,
            })
            .unwrap();
        let rejected = mirror
            .decide_waitpoint(&WorkflowWaitpointDecisionInput {
                id: "wait_1".into(),
                status: "rejected".into(),
                resolution: json!({"decision": "reject", "decidedAt": 300}),
                updated_at: 300,
            })
            .unwrap();

        assert!(approved);
        assert!(!rejected);
        let stored = mirror.get_waitpoint("wait_1").unwrap().unwrap();
        assert_eq!(stored.status, "resolved");
        assert_eq!(stored.resolution.unwrap()["decision"], "approve");
    }

    #[test]
    fn waitpoint_decision_after_the_deadline_loses_to_the_deadline() {
        let mirror = RunMirror::open_in_memory().unwrap();
        mirror.create_waitpoint(&waitpoint()).unwrap();

        // `waitpoint()` expires at 500: an answer stamped at 600 is too late.
        let late = mirror
            .decide_waitpoint(&WorkflowWaitpointDecisionInput {
                id: "wait_1".into(),
                status: "resolved".into(),
                resolution: json!({"outcome": "approved", "resolvedAt": 600}),
                updated_at: 600,
            })
            .unwrap();
        assert!(!late);
        assert_eq!(
            mirror.get_waitpoint("wait_1").unwrap().unwrap().status,
            "pending"
        );

        let expired = mirror
            .decide_waitpoint(&WorkflowWaitpointDecisionInput {
                id: "wait_1".into(),
                status: "timed_out".into(),
                resolution: json!({"outcome": "timed_out", "resolvedAt": 500}),
                updated_at: 600,
            })
            .unwrap();
        assert!(expired);
        assert_eq!(
            mirror.get_waitpoint("wait_1").unwrap().unwrap().status,
            "timed_out"
        );
    }

    #[test]
    fn waitpoint_decision_on_the_deadline_still_counts() {
        let mirror = RunMirror::open_in_memory().unwrap();
        mirror.create_waitpoint(&waitpoint()).unwrap();

        let on_time = mirror
            .decide_waitpoint(&WorkflowWaitpointDecisionInput {
                id: "wait_1".into(),
                status: "resolved".into(),
                resolution: json!({"outcome": "approved", "resolvedAt": 500}),
                updated_at: 500,
            })
            .unwrap();
        assert!(on_time);
    }

    #[test]
    fn wait_events_are_durable_and_pruned_after_expiry() {
        let mirror = RunMirror::open_in_memory().unwrap();
        mirror
            .persist_wait_event(&WorkflowWaitEventRow {
                id: "event_1".into(),
                key: "invoice.paid".into(),
                correlation_id: Some("invoice_1".into()),
                source: "connector".into(),
                data: Some(json!({"amount": 12})),
                emitted_at: 100,
                expires_at: 200,
                consumed_by_waitpoint_id: None,
                consumed_at: None,
            })
            .unwrap();

        assert_eq!(mirror.count_wait_events().unwrap(), 1);
        assert_eq!(mirror.prune_wait_events(199).unwrap(), 0);
        assert_eq!(mirror.prune_wait_events(200).unwrap(), 1);
        assert_eq!(mirror.count_wait_events().unwrap(), 0);
    }

    #[test]
    fn file_store_uses_balanced_wal_pragmas() {
        let dir = tempfile::tempdir().unwrap();
        let mirror = RunMirror::open(dir.path().join("workflow-runs.sqlite")).unwrap();
        assert!(mirror.list_in_flight().unwrap().is_empty());
        let conn = mirror.conn().unwrap().lock();
        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        let synchronous: i64 = conn
            .query_row("PRAGMA synchronous", [], |r| r.get(0))
            .unwrap();
        let busy_timeout: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .unwrap();
        let foreign_keys: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        assert_eq!(synchronous, 1);
        assert!(busy_timeout >= 5_000);
        assert_eq!(foreign_keys, 1);
        drop(conn);
        mirror.checkpoint_truncate().unwrap();
    }
}

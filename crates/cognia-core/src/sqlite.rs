//! Standardized SQLite connection configuration and WAL maintenance helpers.
//!
//! Every writable Cognia SQLite database shares one baseline PRAGMA policy:
//!
//! - `journal_mode = WAL` for concurrent readers alongside a writer.
//! - `busy_timeout = 5000ms` (configurable) so brief cross-connection locks
//!   retry instead of immediately failing with `SQLITE_BUSY`.
//! - `foreign_keys = ON` for referential integrity enforcement.
//! - `temp_store = MEMORY` and `cache_size = -8000` (~8 MiB) for predictable
//!   read/sort latency without excessive per-connection RAM.
//! - Tiered `synchronous`: [`SqliteOpenProfile::DurableFull`] (`FULL`) for
//!   authoritative state/security/session stores and
//!   [`SqliteOpenProfile::BalancedNormal`] (`NORMAL`) for rebuildable or
//!   high-churn caches/mirrors/queues.

use rusqlite::{Connection, OpenFlags};
use std::path::Path;
use std::time::Duration;

/// Default lock-wait budget before SQLite returns `SQLITE_BUSY`.
pub const DEFAULT_BUSY_TIMEOUT: Duration = Duration::from_millis(5_000);

/// Default per-connection page cache budget (~8 MiB; negative = KiB in SQLite).
pub const DEFAULT_CACHE_SIZE_KIB: i64 = -8_000;

/// Commit-durability tier for a writable SQLite store.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SqliteOpenProfile {
    /// `PRAGMA synchronous = FULL`: authoritative security, credentials,
    /// sessions, workspaces, environments, file-share, plugin state, provider
    /// profiles, and durable spools.
    DurableFull,
    /// `PRAGMA synchronous = NORMAL`: rebuildable or high-churn stores (jobs,
    /// scheduler metadata, workflow run mirror, vector index, companion bus,
    /// idempotency cache).
    BalancedNormal,
}

impl SqliteOpenProfile {
    /// SQLite `PRAGMA synchronous` keyword for this profile.
    pub const fn synchronous_pragma(self) -> &'static str {
        match self {
            Self::DurableFull => "FULL",
            Self::BalancedNormal => "NORMAL",
        }
    }

    /// Expected numeric value returned by `PRAGMA synchronous`.
    pub const fn synchronous_code(self) -> i64 {
        match self {
            Self::DurableFull => 2,
            Self::BalancedNormal => 1,
        }
    }
}

/// Apply the standardized PRAGMA profile to an already-open writable SQLite
/// connection using [`DEFAULT_BUSY_TIMEOUT`].
pub fn configure_connection(
    conn: &Connection,
    profile: SqliteOpenProfile,
) -> rusqlite::Result<()> {
    configure_connection_with_timeout(conn, profile, DEFAULT_BUSY_TIMEOUT)
}

/// Apply the standardized PRAGMA profile with an explicit `busy_timeout`.
pub fn configure_connection_with_timeout(
    conn: &Connection,
    profile: SqliteOpenProfile,
    busy_timeout: Duration,
) -> rusqlite::Result<()> {
    // Set busy_timeout FIRST so journal_mode = WAL itself waits if another
    // connection is briefly checkpointing or migrating the database.
    conn.busy_timeout(busy_timeout)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", profile.synchronous_pragma())?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "cache_size", DEFAULT_CACHE_SIZE_KIB)?;
    Ok(())
}

/// Apply read-safe PRAGMAs (`busy_timeout`, `foreign_keys`, `temp_store`,
/// `cache_size`) to a read-only SQLite connection without issuing write PRAGMAs.
pub fn configure_read_only_connection(
    conn: &Connection,
    busy_timeout: Duration,
) -> rusqlite::Result<()> {
    conn.busy_timeout(busy_timeout)?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "cache_size", DEFAULT_CACHE_SIZE_KIB)?;
    Ok(())
}

/// Open a file-backed SQLite database and apply [`configure_connection`].
pub fn open_configured(
    path: impl AsRef<Path>,
    profile: SqliteOpenProfile,
) -> rusqlite::Result<Connection> {
    open_configured_with_timeout(path, profile, DEFAULT_BUSY_TIMEOUT)
}

/// Open a file-backed SQLite database and apply
/// [`configure_connection_with_timeout`].
pub fn open_configured_with_timeout(
    path: impl AsRef<Path>,
    profile: SqliteOpenProfile,
    busy_timeout: Duration,
) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    configure_connection_with_timeout(&conn, profile, busy_timeout)?;
    Ok(conn)
}

/// Open an in-memory SQLite database and apply [`configure_connection`].
pub fn open_in_memory_configured(profile: SqliteOpenProfile) -> rusqlite::Result<Connection> {
    let conn = Connection::open_in_memory()?;
    configure_connection(&conn, profile)?;
    Ok(conn)
}

/// Open a file-backed SQLite database read-only (`SQLITE_OPEN_READ_ONLY |
/// SQLITE_OPEN_NO_MUTEX`) and apply [`configure_read_only_connection`].
pub fn open_read_only_configured(
    path: impl AsRef<Path>,
    busy_timeout: Duration,
) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    configure_read_only_connection(&conn, busy_timeout)?;
    Ok(conn)
}

/// Result of a `PRAGMA wal_checkpoint(...)` call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WalCheckpointStats {
    /// Non-zero if the checkpoint could not complete because another reader or
    /// writer held a lock.
    pub busy: i64,
    /// Total frames in the WAL file.
    pub log_frames: i64,
    /// Frames successfully moved into the main database file.
    pub checkpointed_frames: i64,
}

/// Run `PRAGMA wal_checkpoint(TRUNCATE)` (recommended on graceful shutdown or
/// periodic maintenance) to bound `-wal` file growth.
pub fn checkpoint_truncate(conn: &Connection) -> rusqlite::Result<WalCheckpointStats> {
    run_wal_checkpoint(conn, "TRUNCATE")
}

/// Run `PRAGMA wal_checkpoint(PASSIVE)` (non-blocking best-effort checkpoint).
pub fn checkpoint_passive(conn: &Connection) -> rusqlite::Result<WalCheckpointStats> {
    run_wal_checkpoint(conn, "PASSIVE")
}

fn run_wal_checkpoint(conn: &Connection, mode: &str) -> rusqlite::Result<WalCheckpointStats> {
    conn.query_row(&format!("PRAGMA wal_checkpoint({mode})"), [], |row| {
        Ok(WalCheckpointStats {
            busy: row.get(0)?,
            log_frames: row.get(1)?,
            checkpointed_frames: row.get(2)?,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn read_pragmas(conn: &Connection) -> (String, i64, i64, i64, i64, i64) {
        let journal_mode: String = conn
            .pragma_query_value(None, "journal_mode", |r| r.get(0))
            .unwrap();
        let synchronous: i64 = conn
            .pragma_query_value(None, "synchronous", |r| r.get(0))
            .unwrap();
        let foreign_keys: i64 = conn
            .pragma_query_value(None, "foreign_keys", |r| r.get(0))
            .unwrap();
        let busy_timeout: i64 = conn
            .pragma_query_value(None, "busy_timeout", |r| r.get(0))
            .unwrap();
        let temp_store: i64 = conn
            .pragma_query_value(None, "temp_store", |r| r.get(0))
            .unwrap();
        let cache_size: i64 = conn
            .pragma_query_value(None, "cache_size", |r| r.get(0))
            .unwrap();
        (
            journal_mode.to_ascii_lowercase(),
            synchronous,
            foreign_keys,
            busy_timeout,
            temp_store,
            cache_size,
        )
    }

    #[test]
    fn durable_full_file_connection_sets_standard_pragmas() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("durable.sqlite");
        let conn = open_configured(&path, SqliteOpenProfile::DurableFull).unwrap();
        let (journal, sync, fk, busy, temp, cache) = read_pragmas(&conn);
        assert_eq!(journal, "wal");
        assert_eq!(sync, SqliteOpenProfile::DurableFull.synchronous_code());
        assert_eq!(fk, 1);
        assert_eq!(busy, 5_000);
        assert_eq!(temp, 2); // MEMORY
        assert_eq!(cache, DEFAULT_CACHE_SIZE_KIB);
    }

    #[test]
    fn balanced_normal_file_connection_sets_normal_synchronous() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("balanced.sqlite");
        let conn = open_configured(&path, SqliteOpenProfile::BalancedNormal).unwrap();
        let (journal, sync, fk, busy, temp, cache) = read_pragmas(&conn);
        assert_eq!(journal, "wal");
        assert_eq!(sync, SqliteOpenProfile::BalancedNormal.synchronous_code());
        assert_eq!(fk, 1);
        assert_eq!(busy, 5_000);
        assert_eq!(temp, 2);
        assert_eq!(cache, DEFAULT_CACHE_SIZE_KIB);
    }

    #[test]
    fn in_memory_and_read_only_connections_configure_cleanly() {
        let mem = open_in_memory_configured(SqliteOpenProfile::DurableFull).unwrap();
        let (_, _, fk, busy, temp, cache) = read_pragmas(&mem);
        assert_eq!(fk, 1);
        assert_eq!(busy, 5_000);
        assert_eq!(temp, 2);
        assert_eq!(cache, DEFAULT_CACHE_SIZE_KIB);

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ro.sqlite");
        {
            let writer = open_configured(&path, SqliteOpenProfile::DurableFull).unwrap();
            writer
                .execute("CREATE TABLE items (id INTEGER PRIMARY KEY)", [])
                .unwrap();
        }
        let reader = open_read_only_configured(&path, DEFAULT_BUSY_TIMEOUT).unwrap();
        let (_, _, fk, busy, temp, cache) = read_pragmas(&reader);
        assert_eq!(fk, 1);
        assert_eq!(busy, 5_000);
        assert_eq!(temp, 2);
        assert_eq!(cache, DEFAULT_CACHE_SIZE_KIB);
    }

    #[test]
    fn checkpoint_truncate_flushes_and_truncates_wal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wal.sqlite");
        let conn = open_configured(&path, SqliteOpenProfile::BalancedNormal).unwrap();
        conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)", [])
            .unwrap();
        for i in 0..50 {
            conn.execute(
                "INSERT INTO kv (k, v) VALUES (?1, ?2)",
                rusqlite::params![format!("k{i}"), "x".repeat(256)],
            )
            .unwrap();
        }
        let stats = checkpoint_truncate(&conn).unwrap();
        assert_eq!(stats.busy, 0);
        let wal_path = Path::new(&format!("{}-wal", path.display())).to_path_buf();
        if wal_path.exists() {
            assert_eq!(std::fs::metadata(&wal_path).unwrap().len(), 0);
        }
    }

    #[test]
    fn busy_timeout_waits_for_concurrent_writer_instead_of_immediate_sqlite_busy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("contended.sqlite");
        let writer_a = open_configured(&path, SqliteOpenProfile::DurableFull).unwrap();
        writer_a
            .execute("CREATE TABLE log (id INTEGER PRIMARY KEY, val TEXT)", [])
            .unwrap();

        let (locked_tx, locked_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let path_b = path.clone();

        let handle = std::thread::spawn(move || {
            let mut conn = open_configured(&path_b, SqliteOpenProfile::DurableFull).unwrap();
            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .unwrap();
            tx.execute("INSERT INTO log (val) VALUES ('from-b')", [])
                .unwrap();
            locked_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            tx.commit().unwrap();
        });

        locked_rx.recv().unwrap();
        // Start writer A's write on a separate thread so we can release B while A is waiting.
        let path_a = path.clone();
        let waiter = std::thread::spawn(move || {
            let conn = open_configured(&path_a, SqliteOpenProfile::DurableFull).unwrap();
            conn.execute("INSERT INTO log (val) VALUES ('from-a')", [])
                .unwrap();
        });

        // Release B's transaction so A acquires the lock within its 5s busy_timeout.
        release_tx.send(()).unwrap();
        handle.join().unwrap();
        waiter.join().unwrap();

        let count: i64 = writer_a
            .query_row("SELECT COUNT(*) FROM log", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }
}

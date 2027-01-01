//! SQLite journal for background jobs — the source of truth.
//!
//! Deliberately Rust-side rather than Dexie: the renderer, a remote mobile
//! client, and the headless `cognia-server` binary all read the same rows
//! through the same RPC. A Dexie-backed journal would be invisible to the
//! latter two, which is exactly the gap that made scheduled-task linkage
//! impossible before.
//!
//! Pragmas and row-mapping idioms mirror
//! `cognia-scheduling/src/scheduler/metadata_store.rs`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

use cognia_core::sqlite::{self, SqliteOpenProfile};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::identity::{JobProcess, ProcessIdentity};
use crate::limits::{DETACHED_JOB_NOTICE, DETACHED_JOB_TTL};
use crate::types::{
    JobDelivery, JobError, JobNotify, JobOrigin, JobOwner, JobRecord, JobStatus, JobStopCause,
    MonitorDelivery, MonitorDeliveryState, MonitorRecord, MonitorStatus, Result, SettledAt,
};

pub(crate) fn map_sql_err(err: rusqlite::Error) -> JobError {
    JobError::Store(format!("jobs sqlite error: {err}"))
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT,
    status TEXT NOT NULL,
    exit_code INTEGER,
    pid INTEGER,
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    total_output_bytes INTEGER NOT NULL DEFAULT 0,
    dropped_output_bytes INTEGER NOT NULL DEFAULT 0,
    label TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs(owner_kind, owner_id);
-- Drives LRU eviction of log files: oldest finished job goes first.
CREATE INDEX IF NOT EXISTS idx_jobs_ended_at ON jobs(ended_at_ms);

-- Attribution survives owner promotion and Host/sidecar restarts. Separate
-- from the public job record so lifetime ownership keeps its existing API.
CREATE TABLE IF NOT EXISTS job_origins (
    job_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    child_run_id TEXT,
    dispatch_epoch INTEGER
);
CREATE INDEX IF NOT EXISTS idx_job_origins_session ON job_origins(session_id);

-- When the job's process started, by the system's clock. With `jobs.pid` it
-- names one process, so the next host lifetime can tell it from another
-- process that got the pid since. The host columns name the host process that
-- owns the job the same way: while that runs, the job is not up for takeover.
CREATE TABLE IF NOT EXISTS job_processes (
    job_id TEXT PRIMARY KEY,
    started_at_s INTEGER NOT NULL,
    host_pid INTEGER NOT NULL,
    host_started_at_s INTEGER NOT NULL
);

-- Monitors: "wake me when X happens". Persisted for the same reason jobs are —
-- an async watch has to survive a restart, be visible to a remote client, and
-- work on a headless host.
CREATE TABLE IF NOT EXISTS monitors (
    id TEXT PRIMARY KEY,
    condition_json TEXT NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT,
    status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    settled_at_ms INTEGER,
    expires_at_ms INTEGER,
    detail TEXT,
    label TEXT
);

CREATE INDEX IF NOT EXISTS idx_monitors_status ON monitors(status);
CREATE INDEX IF NOT EXISTS idx_monitors_owner ON monitors(owner_kind, owner_id);
CREATE INDEX IF NOT EXISTS idx_monitors_settled_at ON monitors(settled_at_ms);

-- The agent-facing contract of work an agent started (ADR-0249): the session
-- and run its end reports into, whether it reports, and who stopped a job.
-- Read back on every consumer start to settle what an event never reached.
CREATE TABLE IF NOT EXISTS job_deliveries (
    job_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT,
    notify TEXT NOT NULL DEFAULT 'on_exit',
    stopped_by TEXT,
    claimed_by TEXT,
    claimed_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_job_deliveries_session ON job_deliveries(session_id);

CREATE TABLE IF NOT EXISTS monitor_deliveries (
    monitor_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    claimed_by TEXT,
    claimed_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_monitor_deliveries_session ON monitor_deliveries(session_id);

-- When a job that no conversation holds is stopped, and whether its user was
-- told in advance. Also when a scheduled job reaches the limit its author set.
-- A job without a row has no end of its own.
CREATE TABLE IF NOT EXISTS job_deadlines (
    job_id TEXT PRIMARY KEY,
    due_at_ms INTEGER NOT NULL,
    reminded_at_ms INTEGER
);

-- The key a start was asked for with. Whoever lost the answer asks with the
-- same key again and gets what the first request started, not a second one.
CREATE TABLE IF NOT EXISTS start_keys (
    kind TEXT NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    start_key TEXT NOT NULL,
    started_id TEXT NOT NULL,
    PRIMARY KEY (kind, owner_kind, owner_id, start_key)
);
CREATE INDEX IF NOT EXISTS idx_start_keys_started ON start_keys(started_id);

-- Monitor outcomes that a blocking call was answered with, until the agent
-- process says that it got the answer. Nobody else may deliver them meanwhile.
CREATE TABLE IF NOT EXISTS monitor_answers (
    monitor_id TEXT PRIMARY KEY,
    sent_at_ms INTEGER NOT NULL
);
"#;

/// The end of a job that its conversation is still owed. Whoever delivers ends
/// goes by the same rule (`jobDeliveryState` in the background-task module).
const OWED_JOB: &str = "job_deliveries.notify = 'on_exit' \
     AND job_deliveries.claimed_by IS NULL \
     AND (job_deliveries.stopped_by IS NULL OR job_deliveries.stopped_by IN ('person', 'expired'))";

/// The outcome of a monitor that its conversation is still owed.
const OWED_MONITOR: &str = "monitor_deliveries.state = 'pending' \
     AND monitor_deliveries.claimed_by IS NULL \
     AND monitors.status NOT IN ('waiting', 'cancelled')";

/// A deadline a person is told about and may put off. The limit of a scheduled
/// job is its author's decision: it is kept, not asked about.
const EXTENDABLE: &str = "jobs.owner_kind != 'scheduledTask'";

/// Rows deleted in one transaction. Others wait for the store meanwhile.
const DELETE_BATCH: usize = 500;

/// Monitor rows with their delivery contract, when an agent registered them.
const MONITOR_SELECT: &str =
    "SELECT monitors.*, monitor_deliveries.session_id AS delivery_session_id, \
     monitor_deliveries.run_id AS delivery_run_id, \
     CASE WHEN monitor_answers.monitor_id IS NOT NULL AND monitor_deliveries.state = 'pending' \
          THEN 'sent' ELSE monitor_deliveries.state END AS delivery_state, \
     monitor_deliveries.claimed_by AS delivery_claimed_by \
     FROM monitors LEFT JOIN monitor_deliveries ON monitor_deliveries.monitor_id = monitors.id \
     LEFT JOIN monitor_answers ON monitor_answers.monitor_id = monitors.id";

/// How a job ended, for [`JobStore::record_end`].
pub(crate) struct JobEnd {
    pub(crate) status: JobStatus,
    pub(crate) exit_code: Option<i32>,
    pub(crate) ended_at_ms: i64,
    pub(crate) stopped_by: Option<JobStopCause>,
    pub(crate) total_output_bytes: u64,
    pub(crate) dropped_output_bytes: u64,
}

/// What a start was asked for beyond the job itself.
#[derive(Clone, Copy, Default)]
pub(crate) struct StartTerms<'a> {
    /// See [`crate::types::SpawnJobRequest::start_key`].
    pub(crate) key: Option<&'a str>,
    /// See [`crate::types::SpawnJobRequest::max_runtime_ms`].
    pub(crate) max_runtime_ms: Option<u64>,
}

/// What became of a monitor that was to be inserted.
pub(crate) enum MonitorInsert {
    Inserted,
    /// As many monitors as may wait do so already.
    Full,
    /// An earlier request with the same key registered this one.
    Known(Box<MonitorRecord>),
}

/// What a start key names. Jobs and monitors of one owner have their own keys.
#[derive(Clone, Copy)]
enum Started {
    Job,
    Monitor,
}

impl Started {
    fn as_str(self) -> &'static str {
        match self {
            Started::Job => "job",
            Started::Monitor => "monitor",
        }
    }
}

/// What `owner` started with `key`, if anything.
fn started_as(
    conn: &Connection,
    kind: Started,
    owner: &JobOwner,
    key: &str,
) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT started_id FROM start_keys \
         WHERE kind = ?1 AND owner_kind = ?2 AND owner_id = ?3 AND start_key = ?4",
        params![
            kind.as_str(),
            owner.kind_str(),
            owner.owner_id().unwrap_or_default(),
            key
        ],
        |row| row.get(0),
    )
    .optional()
}

fn remember_start(
    conn: &Connection,
    kind: Started,
    owner: &JobOwner,
    key: &str,
    started_id: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO start_keys (kind, owner_kind, owner_id, start_key, started_id) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            kind.as_str(),
            owner.kind_str(),
            owner.owner_id().unwrap_or_default(),
            key,
            started_id
        ],
    )
    .map(|_| ())
}

pub struct JobStore {
    pub(crate) conn: Mutex<Connection>,
    #[cfg(test)]
    fail_next_insert: std::sync::atomic::AtomicBool,
}

impl JobStore {
    pub fn new(path: PathBuf) -> Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = sqlite::open_configured(&path, SqliteOpenProfile::BalancedNormal)
            .map_err(map_sql_err)?;
        conn.execute_batch(SCHEMA).map_err(map_sql_err)?;
        conn.execute_batch(crate::persistent::store::SCHEMA)
            .map_err(map_sql_err)?;
        Ok(Self {
            conn: Mutex::new(conn),
            #[cfg(test)]
            fail_next_insert: std::sync::atomic::AtomicBool::new(false),
        })
    }

    /// Test seam — an isolated database with no file backing.
    pub fn new_in_memory() -> Result<Self> {
        let conn = sqlite::open_in_memory_configured(SqliteOpenProfile::BalancedNormal)
            .map_err(map_sql_err)?;
        conn.execute_batch(SCHEMA).map_err(map_sql_err)?;
        conn.execute_batch(crate::persistent::store::SCHEMA)
            .map_err(map_sql_err)?;
        Ok(Self {
            conn: Mutex::new(conn),
            #[cfg(test)]
            fail_next_insert: std::sync::atomic::AtomicBool::new(false),
        })
    }

    /// Checkpoint and truncate the WAL file on shutdown or periodic maintenance.
    pub fn checkpoint_truncate(&self) -> Result<()> {
        let conn = self.conn.lock();
        sqlite::checkpoint_truncate(&conn).map_err(map_sql_err)?;
        Ok(())
    }

    /// Delete the settled monitors that settled before `cutoff_ms`, and those
    /// beyond the `keep` that settled last. One whose outcome its conversation
    /// is still owed stays.
    pub(crate) fn prune_monitors(&self, cutoff_ms: i64, keep: usize) -> Result<usize> {
        let doomed = self.ids(
            &format!(
                "SELECT id FROM monitors \
                 WHERE status != 'waiting' \
                   AND NOT EXISTS (SELECT 1 FROM monitor_deliveries \
                     WHERE monitor_deliveries.monitor_id = monitors.id AND {OWED_MONITOR}) \
                   AND (COALESCE(settled_at_ms, created_at_ms) < ?1 OR id NOT IN ( \
                     SELECT id FROM monitors WHERE status != 'waiting' \
                     ORDER BY COALESCE(settled_at_ms, created_at_ms) DESC, id DESC LIMIT ?2))"
            ),
            params![cutoff_ms, keep as i64],
        )?;
        self.delete_rows(
            &doomed,
            &[
                "DELETE FROM monitor_deliveries WHERE monitor_id = ?1",
                "DELETE FROM monitor_answers WHERE monitor_id = ?1",
                "DELETE FROM start_keys WHERE started_id = ?1",
                "DELETE FROM monitors WHERE id = ?1",
            ],
        )?;
        Ok(doomed.len())
    }

    /// The ended jobs that history no longer keeps: those that ended before
    /// `cutoff_ms`, and those beyond the `keep` that ended last. Not one whose
    /// end its conversation is still owed, and not one of a persistent process,
    /// whose own layer drops it.
    ///
    /// The rows of a delegated child say that its processes have ended, so they
    /// go by age alone: many newer jobs must not turn "not confirmed" into "it
    /// started none".
    pub(crate) fn expired_history(&self, cutoff_ms: i64, keep: usize) -> Result<Vec<String>> {
        self.ids(
            &format!(
                "SELECT id FROM jobs \
                 WHERE status != 'running' AND owner_kind != 'persistentProcess' \
                   AND NOT EXISTS (SELECT 1 FROM job_deliveries \
                     WHERE job_deliveries.job_id = jobs.id AND {OWED_JOB}) \
                   AND (COALESCE(ended_at_ms, started_at_ms) < ?1 OR ( \
                     NOT EXISTS (SELECT 1 FROM job_origins \
                       WHERE job_origins.job_id = jobs.id AND job_origins.child_run_id IS NOT NULL) \
                     AND id NOT IN ( \
                       SELECT id FROM jobs \
                       WHERE status != 'running' AND owner_kind != 'persistentProcess' \
                       ORDER BY COALESCE(ended_at_ms, started_at_ms) DESC, id DESC LIMIT ?2)))"
            ),
            params![cutoff_ms, keep as i64],
        )
    }

    /// Delete everything stored of these jobs.
    pub(crate) fn delete_all(&self, ids: &[String]) -> Result<()> {
        self.delete_rows(
            ids,
            &[
                "DELETE FROM job_origins WHERE job_id = ?1",
                "DELETE FROM job_deliveries WHERE job_id = ?1",
                "DELETE FROM job_processes WHERE job_id = ?1",
                "DELETE FROM job_deadlines WHERE job_id = ?1",
                "DELETE FROM start_keys WHERE started_id = ?1",
                "DELETE FROM jobs WHERE id = ?1",
            ],
        )
    }

    fn ids(&self, query: &str, params: impl rusqlite::Params) -> Result<Vec<String>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(query).map_err(map_sql_err)?;
        let ids = stmt
            .query_map(params, |row| row.get(0))
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(map_sql_err)?;
        Ok(ids)
    }

    fn delete_rows(&self, ids: &[String], statements: &[&str]) -> Result<()> {
        for batch in ids.chunks(DELETE_BATCH) {
            let mut conn = self.conn.lock();
            let tx = conn.transaction().map_err(map_sql_err)?;
            for statement in statements {
                let mut delete = tx.prepare(statement).map_err(map_sql_err)?;
                for id in batch {
                    delete.execute([id]).map_err(map_sql_err)?;
                }
            }
            tx.commit().map_err(map_sql_err)?;
        }
        Ok(())
    }

    /// The origin session of every job that has one.
    pub(crate) fn origin_sessions(&self) -> Result<HashMap<String, String>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare("SELECT job_id, session_id FROM job_origins")
            .map_err(map_sql_err)?;
        let sessions = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(map_sql_err)?;
        Ok(sessions)
    }

    /// When each running job that has an extendable deadline is stopped.
    pub(crate) fn deadlines(&self) -> Result<HashMap<String, i64>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT job_id, due_at_ms FROM job_deadlines \
                 JOIN jobs ON jobs.id = job_id AND jobs.status = 'running' AND {EXTENDABLE}",
            ))
            .map_err(map_sql_err)?;
        let deadlines = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(map_sql_err)?;
        Ok(deadlines)
    }

    /// The jobs that were stopped because their time was up.
    pub(crate) fn expired_jobs(&self) -> Result<HashSet<String>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT jobs.id FROM job_deadlines \
                 JOIN jobs ON jobs.id = job_deadlines.job_id AND jobs.status = 'killed' \
                 WHERE jobs.ended_at_ms >= job_deadlines.due_at_ms",
            )
            .map_err(map_sql_err)?;
        let expired = stmt
            .query_map([], |row| row.get(0))
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(map_sql_err)?;
        Ok(expired)
    }

    /// Limit the time of every running session job, except of those that have a
    /// limit already: the agent process that owned them has ended. Counted from
    /// their start, but nobody loses a job without being told in time.
    pub(crate) fn limit_session_jobs(&self, now_ms: i64) -> Result<usize> {
        self.conn
            .lock()
            .execute(
                "INSERT INTO job_deadlines (job_id, due_at_ms) \
                 SELECT id, MAX(started_at_ms + ?1, ?2) FROM jobs \
                  WHERE status = 'running' AND owner_kind = 'session' \
                    AND id NOT IN (SELECT job_id FROM job_deadlines)",
                params![
                    DETACHED_JOB_TTL.as_millis() as i64,
                    now_ms + DETACHED_JOB_NOTICE.as_millis() as i64
                ],
            )
            .map_err(map_sql_err)
    }

    /// The session jobs that report into `conversation`, without those of a
    /// delegated child run: they end with their run and never return.
    pub(crate) fn session_jobs_of(&self, conversation: &str) -> Result<Vec<JobRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT jobs.* FROM job_deliveries \
                 JOIN jobs ON jobs.id = job_deliveries.job_id AND jobs.owner_kind = 'session' \
                 LEFT JOIN job_origins ON job_origins.job_id = jobs.id \
                 WHERE job_deliveries.session_id = ?1 AND job_origins.child_run_id IS NULL",
            )
            .map_err(map_sql_err)?;
        let jobs = stmt
            .query_map([conversation], row_to_job)
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(map_sql_err)?;
        Ok(jobs)
    }

    /// Make `session_id` the owner of these session jobs, and end their limit.
    pub(crate) fn give_to_session(&self, ids: &[&str], session_id: &str) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;
        for id in ids {
            for statement in [
                "UPDATE jobs SET owner_id = ?2 WHERE id = ?1",
                "UPDATE job_origins SET session_id = ?2 WHERE job_id = ?1",
            ] {
                tx.execute(statement, params![id, session_id])
                    .map_err(map_sql_err)?;
            }
            tx.execute("DELETE FROM job_deadlines WHERE job_id = ?1", [id])
                .map_err(map_sql_err)?;
        }
        tx.commit().map_err(map_sql_err)
    }

    /// The next time after `after_ms` at which a running job is due.
    pub(crate) fn next_due(&self, after_ms: i64) -> Result<Option<i64>> {
        self.conn
            .lock()
            .query_row(
                "SELECT MIN(due_at_ms) FROM job_deadlines \
                 JOIN jobs ON jobs.id = job_id AND jobs.status = 'running' \
                 WHERE due_at_ms > ?1",
                [after_ms],
                |row| row.get(0),
            )
            .map_err(map_sql_err)
    }

    /// Running jobs that are due at `at_ms`. With `unreminded` only those whose
    /// user is to be told and was not yet.
    pub(crate) fn jobs_due(&self, at_ms: i64, unreminded: bool) -> Result<Vec<(JobRecord, i64)>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT jobs.*, job_deadlines.due_at_ms FROM job_deadlines \
                 JOIN jobs ON jobs.id = job_deadlines.job_id AND jobs.status = 'running' \
                 WHERE job_deadlines.due_at_ms <= ?1 \
                   AND (NOT ?2 OR (job_deadlines.reminded_at_ms IS NULL AND {EXTENDABLE})) \
                 ORDER BY job_deadlines.due_at_ms",
            ))
            .map_err(map_sql_err)?;
        let due = stmt
            .query_map(params![at_ms, unreminded], |row| {
                Ok((row_to_job(row)?, row.get("due_at_ms")?))
            })
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(map_sql_err)?;
        Ok(due)
    }

    /// Record that the user was told that the job ends at `due_at_ms`. `false`
    /// when that was recorded already, or is no longer when it ends.
    pub(crate) fn mark_reminded(&self, job_id: &str, due_at_ms: i64, now_ms: i64) -> Result<bool> {
        let changed = self
            .conn
            .lock()
            .execute(
                "UPDATE job_deadlines SET reminded_at_ms = ?3 \
                 WHERE job_id = ?1 AND due_at_ms = ?2 AND reminded_at_ms IS NULL",
                params![job_id, due_at_ms, now_ms],
            )
            .map_err(map_sql_err)?;
        Ok(changed > 0)
    }

    /// Let a running job go on for `by_ms` more, and remind of the new end
    /// again. Returns when that is, or `None` for a job without an extendable
    /// deadline.
    pub(crate) fn extend_deadline(
        &self,
        job_id: &str,
        by_ms: i64,
        now_ms: i64,
    ) -> Result<Option<i64>> {
        self.conn
            .lock()
            .query_row(
                &format!(
                    "UPDATE job_deadlines \
                        SET due_at_ms = MAX(due_at_ms, ?3) + ?2, reminded_at_ms = NULL \
                      WHERE job_id = ?1 \
                        AND EXISTS (SELECT 1 FROM jobs \
                          WHERE id = ?1 AND status = 'running' AND {EXTENDABLE}) \
                      RETURNING due_at_ms"
                ),
                params![job_id, by_ms, now_ms],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sql_err)
    }

    pub(crate) fn origin_session(&self, job_id: &str) -> Result<Option<String>> {
        self.conn
            .lock()
            .query_row(
                "SELECT session_id FROM job_origins WHERE job_id = ?1",
                [job_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sql_err)
    }

    #[cfg(test)]
    pub(crate) fn fail_next_insert(&self) {
        self.fail_next_insert
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn insert(&self, rec: &JobRecord) -> Result<()> {
        self.insert_with_origin(rec, None)
    }

    pub(crate) fn insert_with_origin(
        &self,
        rec: &JobRecord,
        origin: Option<&JobOrigin>,
    ) -> Result<()> {
        self.insert_attributed(rec, origin, None, None, StartTerms::default())
    }

    /// The job that `owner` started with `key`, if there is one.
    pub(crate) fn job_started_as(&self, owner: &JobOwner, key: &str) -> Result<Option<JobRecord>> {
        let conn = self.conn.lock();
        let Some(id) = started_as(&conn, Started::Job, owner, key).map_err(map_sql_err)? else {
            return Ok(None);
        };
        conn.query_row("SELECT * FROM jobs WHERE id = ?1", [id], row_to_job)
            .optional()
            .map_err(map_sql_err)
    }

    /// Insert a job with its attribution and its delivery contract in one
    /// transaction: an exit can never be recorded for a job whose contract
    /// is missing. `process` is what lets a later host lifetime recognise the
    /// process ([`Self::job_process`]).
    pub(crate) fn insert_attributed(
        &self,
        rec: &JobRecord,
        origin: Option<&JobOrigin>,
        delivery: Option<&JobDelivery>,
        process: Option<&JobProcess>,
        terms: StartTerms,
    ) -> Result<()> {
        #[cfg(test)]
        if self
            .fail_next_insert
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(JobError::Store("injected journal write failure".into()));
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;
        tx.execute(
            r#"
            INSERT INTO jobs (
                id, command, cwd, owner_kind, owner_id, status, exit_code, pid,
                started_at_ms, ended_at_ms, total_output_bytes,
                dropped_output_bytes, label
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
            "#,
            params![
                rec.id,
                rec.command,
                rec.cwd,
                rec.owner.kind_str(),
                rec.owner.owner_id(),
                rec.status.as_str(),
                rec.exit_code,
                rec.pid,
                rec.started_at_ms,
                rec.ended_at_ms,
                rec.total_output_bytes as i64,
                rec.dropped_output_bytes as i64,
                rec.label,
            ],
        )
        .map_err(map_sql_err)?;
        if let Some(origin) = origin {
            tx.execute(
                "INSERT INTO job_origins (job_id, session_id, child_run_id, dispatch_epoch) VALUES (?1, ?2, ?3, ?4)",
                params![rec.id, origin.session_id, origin.child_run_id, origin.dispatch_epoch],
            ).map_err(map_sql_err)?;
        }
        if let Some(delivery) = delivery {
            tx.execute(
                "INSERT INTO job_deliveries (job_id, session_id, run_id, notify) VALUES (?1, ?2, ?3, ?4)",
                params![rec.id, delivery.session_id, delivery.run_id, notify_str(delivery.notify)],
            )
            .map_err(map_sql_err)?;
        }
        if let Some(process) = process {
            tx.execute(
                r#"
                INSERT INTO job_processes (job_id, started_at_s, host_pid, host_started_at_s)
                VALUES (?1, ?2, ?3, ?4)
                "#,
                params![
                    rec.id,
                    process.started_at as i64,
                    process.host.pid,
                    process.host.started_at as i64
                ],
            )
            .map_err(map_sql_err)?;
        }
        if let Some(key) = terms.key {
            remember_start(&tx, Started::Job, &rec.owner, key, &rec.id).map_err(map_sql_err)?;
        }
        // No conversation closes a detached job, so its time is limited.
        let detached = (rec.owner == JobOwner::App).then_some(DETACHED_JOB_TTL.as_millis() as i64);
        let limit = terms
            .max_runtime_ms
            .map(|limit| i64::try_from(limit).unwrap_or(i64::MAX));
        if let Some(runtime) = detached.into_iter().chain(limit).min() {
            tx.execute(
                "INSERT INTO job_deadlines (job_id, due_at_ms) VALUES (?1, ?2)",
                params![rec.id, rec.started_at_ms.saturating_add(runtime)],
            )
            .map_err(map_sql_err)?;
        }
        tx.commit().map_err(map_sql_err)?;
        Ok(())
    }

    /// What names the job's process and its host, if it could be read when the
    /// job started.
    pub(crate) fn job_process(&self, job_id: &str) -> Result<Option<JobProcess>> {
        self.conn
            .lock()
            .query_row(
                r#"
                SELECT started_at_s, host_pid, host_started_at_s
                  FROM job_processes WHERE job_id = ?1
                "#,
                [job_id],
                |row| {
                    Ok(JobProcess {
                        started_at: row.get::<_, i64>(0)? as u64,
                        host: ProcessIdentity {
                            pid: row.get(1)?,
                            started_at: row.get::<_, i64>(2)? as u64,
                        },
                    })
                },
            )
            .optional()
            .map_err(map_sql_err)
    }

    /// Record that `host` owns the job now.
    pub(crate) fn set_job_host(&self, job_id: &str, host: &ProcessIdentity) -> Result<()> {
        self.conn
            .lock()
            .execute(
                "UPDATE job_processes SET host_pid = ?2, host_started_at_s = ?3 WHERE job_id = ?1",
                params![job_id, host.pid, host.started_at as i64],
            )
            .map_err(map_sql_err)?;
        Ok(())
    }

    /// Record that no host owns the job: the next one that starts takes it
    /// over, also while the one that gave it up is still on its way out.
    pub(crate) fn clear_job_host(&self, job_id: &str) -> Result<()> {
        self.conn
            .lock()
            .execute(
                "UPDATE job_processes SET host_pid = 0, host_started_at_s = 0 WHERE job_id = ?1",
                [job_id],
            )
            .map_err(map_sql_err)?;
        Ok(())
    }

    /// The delivery contract of an agent-started job.
    pub fn job_delivery(&self, job_id: &str) -> Result<Option<JobDelivery>> {
        self.conn
            .lock()
            .query_row(
                "SELECT session_id, run_id, notify, stopped_by, claimed_by FROM job_deliveries \
                 WHERE job_id = ?1",
                [job_id],
                row_to_job_delivery,
            )
            .optional()
            .map_err(map_sql_err)
    }

    /// Record who stopped a job. The first cause wins: a teardown that lands
    /// after the agent's own `kill_shell` does not turn it into a wake.
    pub fn mark_job_stopped_by(&self, job_id: &str, cause: JobStopCause) -> Result<()> {
        self.conn
            .lock()
            .execute(
                "UPDATE job_deliveries SET stopped_by = ?2 WHERE job_id = ?1 AND stopped_by IS NULL",
                params![job_id, cause.as_str()],
            )
            .map_err(map_sql_err)?;
        Ok(())
    }

    /// The `limit` oldest ends after `after` that conversations are still owed,
    /// with their delivery contract.
    pub(crate) fn owed_jobs(
        &self,
        after: Option<&SettledAt>,
        limit: usize,
    ) -> Result<Vec<(JobRecord, JobDelivery)>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT jobs.*, job_deliveries.session_id AS delivery_session_id, \
                 job_deliveries.run_id AS delivery_run_id, job_deliveries.notify AS delivery_notify, \
                 job_deliveries.stopped_by AS delivery_stopped_by, \
                 job_deliveries.claimed_by AS delivery_claimed_by \
                 FROM jobs JOIN job_deliveries ON job_deliveries.job_id = jobs.id \
                 WHERE jobs.status != 'running' AND {OWED_JOB} \
                   AND (?1 IS NULL OR (COALESCE(jobs.ended_at_ms, jobs.started_at_ms), jobs.id) > (?1, ?2)) \
                 ORDER BY COALESCE(jobs.ended_at_ms, jobs.started_at_ms), jobs.id LIMIT ?3",
            ))
            .map_err(map_sql_err)?;
        let (at_ms, id) = SettledAt::parts(after);
        let rows = stmt
            .query_map(params![at_ms, id, limit as i64], |row| {
                Ok((
                    row_to_job(row)?,
                    JobDelivery {
                        session_id: row.get("delivery_session_id")?,
                        run_id: row.get("delivery_run_id")?,
                        notify: parse_notify(&row.get::<_, String>("delivery_notify")?),
                        stopped_by: row
                            .get::<_, Option<String>>("delivery_stopped_by")?
                            .as_deref()
                            .and_then(JobStopCause::parse),
                        claimed_by: row.get("delivery_claimed_by")?,
                    },
                ))
            })
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows)
    }

    /// Include promoted jobs, and legacy session-owned rows without attribution.
    pub(crate) fn list_by_origin_session(&self, session_id: &str) -> Result<Vec<JobRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT jobs.* FROM jobs LEFT JOIN job_origins ON jobs.id = job_origins.job_id
             WHERE job_origins.session_id = ?1 OR (job_origins.job_id IS NULL AND jobs.owner_kind = 'session' AND jobs.owner_id = ?1)
             ORDER BY jobs.started_at_ms DESC",
        ).map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![session_id], row_to_job)
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows)
    }

    /// Record a terminal transition. Idempotent: re-settling an already-terminal
    /// row is a no-op, so a racing waiter and an explicit kill cannot overwrite
    /// each other's verdict.
    pub fn settle(
        &self,
        id: &str,
        status: JobStatus,
        exit_code: Option<i32>,
        ended_at_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            r#"
            UPDATE jobs
               SET status = ?2, exit_code = ?3, ended_at_ms = ?4, pid = NULL
             WHERE id = ?1 AND status = 'running'
            "#,
            params![id, status.as_str(), exit_code, ended_at_ms],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    /// Record the end of a job with everything that belongs to it, in one
    /// transaction, and return the row and its delivery as they are now. The
    /// first verdict wins, as in [`Self::settle`]. `stopped_by` fills in a cause
    /// that could not be stored when the stop began.
    pub(crate) fn record_end(
        &self,
        id: &str,
        end: &JobEnd,
    ) -> Result<(Option<JobRecord>, Option<JobDelivery>)> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;
        if let Some(cause) = end.stopped_by {
            tx.execute(
                "UPDATE job_deliveries SET stopped_by = ?2 WHERE job_id = ?1 AND stopped_by IS NULL",
                params![id, cause.as_str()],
            )
            .map_err(map_sql_err)?;
        }
        tx.execute(
            "UPDATE jobs SET total_output_bytes = ?2, dropped_output_bytes = ?3 WHERE id = ?1",
            params![
                id,
                end.total_output_bytes as i64,
                end.dropped_output_bytes as i64
            ],
        )
        .map_err(map_sql_err)?;
        tx.execute(
            r#"
            UPDATE jobs
               SET status = ?2, exit_code = ?3, ended_at_ms = ?4, pid = NULL
             WHERE id = ?1 AND status = 'running'
            "#,
            params![id, end.status.as_str(), end.exit_code, end.ended_at_ms],
        )
        .map_err(map_sql_err)?;
        let record = tx
            .query_row("SELECT * FROM jobs WHERE id = ?1", [id], row_to_job)
            .optional()
            .map_err(map_sql_err)?;
        let delivery = tx
            .query_row(
                "SELECT session_id, run_id, notify, stopped_by, claimed_by FROM job_deliveries \
                 WHERE job_id = ?1",
                [id],
                row_to_job_delivery,
            )
            .optional()
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        Ok((record, delivery))
    }

    /// The id of every job that has a row.
    pub(crate) fn job_ids(&self) -> Result<std::collections::HashSet<String>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT id FROM jobs").map_err(map_sql_err)?;
        let ids = stmt
            .query_map([], |row| row.get(0))
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(map_sql_err)?;
        Ok(ids)
    }

    pub fn update_output_counters(&self, id: &str, total: u64, dropped: u64) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE jobs SET total_output_bytes = ?2, dropped_output_bytes = ?3 WHERE id = ?1",
            params![id, total as i64, dropped as i64],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<Option<JobRecord>> {
        let conn = self.conn.lock();
        conn.query_row("SELECT * FROM jobs WHERE id = ?1", params![id], row_to_job)
            .optional()
            .map_err(map_sql_err)
    }

    /// Every job, newest first.
    pub fn list_all(&self) -> Result<Vec<JobRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare("SELECT * FROM jobs ORDER BY started_at_ms DESC")
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], row_to_job)
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows)
    }

    /// Jobs belonging to one owner, newest first.
    pub fn list_by_owner(&self, owner: &JobOwner) -> Result<Vec<JobRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                r#"
                SELECT * FROM jobs
                 WHERE owner_kind = ?1 AND (owner_id IS ?2)
                 ORDER BY started_at_ms DESC
                "#,
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![owner.kind_str(), owner.owner_id()], row_to_job)
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows)
    }

    pub fn list_running(&self) -> Result<Vec<JobRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare("SELECT * FROM jobs WHERE status = 'running' ORDER BY started_at_ms ASC")
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], row_to_job)
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows)
    }

    /// Count of currently-running jobs, optionally scoped to one owner. Used
    /// for the per-session and global concurrency caps.
    pub fn count_running(&self, owner: Option<&JobOwner>) -> Result<usize> {
        let conn = self.conn.lock();
        let count: i64 = match owner {
            Some(o) => conn
                .query_row(
                    r#"
                    SELECT COUNT(*) FROM jobs
                     WHERE status = 'running' AND owner_kind = ?1 AND (owner_id IS ?2)
                    "#,
                    params![o.kind_str(), o.owner_id()],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?,
            None => conn
                .query_row(
                    "SELECT COUNT(*) FROM jobs WHERE status = 'running'",
                    [],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?,
        };
        Ok(count as usize)
    }

    /// Terminal jobs ordered oldest-finished-first — the LRU eviction order for
    /// reclaiming the global log budget.
    pub fn list_terminal_oldest_first(&self) -> Result<Vec<JobRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                r#"
                SELECT * FROM jobs
                 WHERE status != 'running'
                 ORDER BY COALESCE(ended_at_ms, started_at_ms) ASC
                "#,
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], row_to_job)
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows)
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        self.delete_all(&[id.to_string()])
    }
}

// ---------------------------------------------------------------------------
// Monitors
// ---------------------------------------------------------------------------

impl JobStore {
    pub fn insert_monitor(&self, rec: &MonitorRecord) -> Result<()> {
        self.insert_monitor_within(rec, usize::MAX, None)
            .map(|_| ())
    }

    /// Insert a monitor unless `max_waiting` of them wait already, or its owner
    /// registered one with `start_key` before. Both are looked at in the
    /// transaction that inserts it, or two at once could take the last place.
    pub(crate) fn insert_monitor_within(
        &self,
        rec: &MonitorRecord,
        max_waiting: usize,
        start_key: Option<&str>,
    ) -> Result<MonitorInsert> {
        let condition_json =
            serde_json::to_string(&rec.condition).map_err(|e| JobError::Store(e.to_string()))?;
        let mut conn = self.conn.lock();
        // A second host on the same data counts and inserts as well.
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        if let Some(key) = start_key {
            let known = started_as(&tx, Started::Monitor, &rec.owner, key).map_err(map_sql_err)?;
            if let Some(known) = known {
                let known = tx
                    .query_row(
                        &format!("{MONITOR_SELECT} WHERE monitors.id = ?1"),
                        [known],
                        row_to_monitor,
                    )
                    .map_err(map_sql_err)?;
                return Ok(MonitorInsert::Known(Box::new(known)));
            }
        }
        let waiting: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM monitors WHERE status = 'waiting'",
                [],
                |row| row.get(0),
            )
            .map_err(map_sql_err)?;
        if waiting as usize >= max_waiting {
            return Ok(MonitorInsert::Full);
        }
        tx.execute(
            r#"
            INSERT INTO monitors (
                id, condition_json, owner_kind, owner_id, status,
                created_at_ms, settled_at_ms, expires_at_ms, detail, label
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            "#,
            params![
                rec.id,
                condition_json,
                rec.owner.kind_str(),
                rec.owner.owner_id(),
                rec.status.as_str(),
                rec.created_at_ms,
                rec.settled_at_ms,
                rec.expires_at_ms,
                rec.detail,
                rec.label,
            ],
        )
        .map_err(map_sql_err)?;
        if let Some(delivery) = &rec.delivery {
            tx.execute(
                "INSERT INTO monitor_deliveries (monitor_id, session_id, run_id, state) VALUES (?1, ?2, ?3, ?4)",
                params![rec.id, delivery.session_id, delivery.run_id, delivery.state.as_str()],
            )
            .map_err(map_sql_err)?;
        }
        if let Some(key) = start_key {
            remember_start(&tx, Started::Monitor, &rec.owner, key, &rec.id).map_err(map_sql_err)?;
        }
        tx.commit().map_err(map_sql_err)?;
        Ok(MonitorInsert::Inserted)
    }

    /// Mark that a blocking `Monitor` call is answered with this monitor's
    /// outcome, so no consumer delivers it as long as the agent process may
    /// still say that it got the answer. A delivery a consumer already claimed
    /// stays claimed: the agent then hears the outcome twice, never not at all.
    /// Returns whether it was marked.
    pub(crate) fn mark_monitor_answered(&self, id: &str, now_ms: i64) -> Result<bool> {
        let changed = self
            .conn
            .lock()
            .execute(
                "INSERT INTO monitor_answers (monitor_id, sent_at_ms) \
                 SELECT monitor_id, ?2 FROM monitor_deliveries \
                  WHERE monitor_id = ?1 AND state = 'pending' AND claimed_by IS NULL \
                 ON CONFLICT(monitor_id) DO UPDATE SET sent_at_ms = excluded.sent_at_ms",
                params![id, now_ms],
            )
            .map_err(map_sql_err)?;
        Ok(changed > 0)
    }

    /// The agent process got the outcome that a blocking call was answered
    /// with: nobody delivers it any more, unless a consumer claimed it already.
    /// Returns whether that is news.
    pub(crate) fn confirm_monitor_answer(&self, id: &str) -> Result<bool> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;
        tx.execute("DELETE FROM monitor_answers WHERE monitor_id = ?1", [id])
            .map_err(map_sql_err)?;
        let changed = tx
            .execute(
                "UPDATE monitor_deliveries SET state = 'inline' \
                 WHERE monitor_id = ?1 AND state = 'pending' AND claimed_by IS NULL",
                [id],
            )
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(changed > 0)
    }

    /// Nobody said that the answer sent at or before `sent_by_ms` arrived: the
    /// conversation is owed the outcome again. Returns whether it was so.
    pub(crate) fn withdraw_monitor_answer(&self, id: &str, sent_by_ms: i64) -> Result<bool> {
        let changed = self
            .conn
            .lock()
            .execute(
                "DELETE FROM monitor_answers WHERE monitor_id = ?1 AND sent_at_ms <= ?2",
                params![id, sent_by_ms],
            )
            .map_err(map_sql_err)?;
        Ok(changed > 0)
    }

    /// Withdraw every answer: whoever they were sent to is gone.
    pub(crate) fn withdraw_monitor_answers(&self) -> Result<usize> {
        self.conn
            .lock()
            .execute("DELETE FROM monitor_answers", [])
            .map_err(map_sql_err)
    }

    /// Take the delivery of an ended agent-started job for `consumer`
    /// (ADR-0249 §7). Several consumers may hear one end (a window and a Host
    /// brain), and only the first to claim it delivers. The claimant may claim
    /// again (a reload retrying its own delivery). A job still running, one
    /// whose agent asked for no report, or one another consumer took is
    /// refused.
    pub fn claim_job_delivery(&self, job_id: &str, consumer: &str, now_ms: i64) -> Result<bool> {
        let changed = self
            .conn
            .lock()
            .execute(
                "UPDATE job_deliveries SET claimed_by = ?2, claimed_at_ms = COALESCE(claimed_at_ms, ?3) \
                 WHERE job_id = ?1 AND notify = 'on_exit' \
                   AND (claimed_by IS NULL OR claimed_by = ?2) \
                   AND EXISTS (SELECT 1 FROM jobs WHERE jobs.id = ?1 AND jobs.status != 'running')",
                params![job_id, consumer, now_ms],
            )
            .map_err(map_sql_err)?;
        Ok(changed > 0)
    }

    /// Take the delivery of a settled agent-registered monitor, as
    /// [`Self::claim_job_delivery`]. An outcome a blocking call returned
    /// inline is refused. One that such a call was answered with, and that may
    /// not have arrived, is an error: who delivers it is not decided yet.
    pub fn claim_monitor_delivery(
        &self,
        monitor_id: &str,
        consumer: &str,
        now_ms: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock();
        let undecided = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM monitor_answers WHERE monitor_id = ?1)",
                [monitor_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(map_sql_err)?;
        if undecided {
            return Err(JobError::Store(format!(
                "the answer with the outcome of {monitor_id} is not confirmed yet"
            )));
        }
        let changed = conn
            .execute(
                "UPDATE monitor_deliveries SET claimed_by = ?2, claimed_at_ms = COALESCE(claimed_at_ms, ?3) \
                 WHERE monitor_id = ?1 AND state = 'pending' \
                   AND (claimed_by IS NULL OR claimed_by = ?2) \
                   AND EXISTS (SELECT 1 FROM monitors WHERE monitors.id = ?1 AND monitors.status != 'waiting')",
                params![monitor_id, consumer, now_ms],
            )
            .map_err(map_sql_err)?;
        Ok(changed > 0)
    }

    /// The `limit` oldest outcomes after `after` that conversations are still
    /// owed.
    pub(crate) fn owed_monitors(
        &self,
        after: Option<&SettledAt>,
        limit: usize,
    ) -> Result<Vec<MonitorRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(&format!(
                "{MONITOR_SELECT} WHERE {OWED_MONITOR} AND monitor_answers.monitor_id IS NULL \
                   AND (?1 IS NULL OR (COALESCE(monitors.settled_at_ms, monitors.created_at_ms), monitors.id) > (?1, ?2)) \
                 ORDER BY COALESCE(monitors.settled_at_ms, monitors.created_at_ms), monitors.id LIMIT ?3"
            ))
            .map_err(map_sql_err)?;
        let (at_ms, id) = SettledAt::parts(after);
        let rows = stmt
            .query_map(params![at_ms, id, limit as i64], row_to_monitor)
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows)
    }

    /// Record a monitor's terminal outcome. Idempotent on the same principle as
    /// [`JobStore::settle`]: the first verdict wins, so a racing cancel and a
    /// fire cannot overwrite each other.
    pub fn settle_monitor(
        &self,
        id: &str,
        status: MonitorStatus,
        detail: Option<&str>,
        settled_at_ms: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock();
        let changed = conn
            .execute(
                r#"
                UPDATE monitors
                   SET status = ?2, detail = ?3, settled_at_ms = ?4
                 WHERE id = ?1 AND status = 'waiting'
                "#,
                params![id, status.as_str(), detail, settled_at_ms],
            )
            .map_err(map_sql_err)?;
        Ok(changed > 0)
    }

    pub fn get_monitor(&self, id: &str) -> Result<Option<MonitorRecord>> {
        let conn = self.conn.lock();
        conn.query_row(
            &format!("{MONITOR_SELECT} WHERE monitors.id = ?1"),
            params![id],
            row_to_monitor,
        )
        .optional()
        .map_err(map_sql_err)
    }

    pub fn list_monitors(&self, owner: Option<&JobOwner>) -> Result<Vec<MonitorRecord>> {
        let conn = self.conn.lock();
        let mut stmt = match owner {
            Some(_) => conn
                .prepare(&format!(
                    "{MONITOR_SELECT} WHERE monitors.owner_kind = ?1 AND (monitors.owner_id IS ?2) \
                     ORDER BY monitors.created_at_ms DESC"
                ))
                .map_err(map_sql_err)?,
            None => conn
                .prepare(&format!(
                    "{MONITOR_SELECT} ORDER BY monitors.created_at_ms DESC"
                ))
                .map_err(map_sql_err)?,
        };
        let rows = match owner {
            Some(o) => stmt
                .query_map(params![o.kind_str(), o.owner_id()], row_to_monitor)
                .map_err(map_sql_err)?
                .collect::<rusqlite::Result<Vec<_>>>(),
            None => stmt
                .query_map([], row_to_monitor)
                .map_err(map_sql_err)?
                .collect::<rusqlite::Result<Vec<_>>>(),
        }
        .map_err(map_sql_err)?;
        Ok(rows)
    }

    /// Boot recovery only needs unsettled watches. Filter before decoding so
    /// historical conditions cannot add work or prevent current watches from
    /// recovering. Uses the existing status index; no schema migration needed.
    pub fn list_waiting_monitors(&self) -> Result<Vec<MonitorRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(&format!(
                "{MONITOR_SELECT} WHERE monitors.status = 'waiting' ORDER BY monitors.created_at_ms DESC"
            ))
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], row_to_monitor)
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows)
    }
}

fn row_to_monitor(row: &Row<'_>) -> rusqlite::Result<MonitorRecord> {
    let owner_kind: String = row.get("owner_kind")?;
    let owner_id: Option<String> = row.get("owner_id")?;
    let owner = match owner_kind.as_str() {
        "session" => JobOwner::Session {
            session_id: owner_id.unwrap_or_default(),
        },
        "scheduledTask" => JobOwner::ScheduledTask {
            task_id: owner_id.unwrap_or_default(),
        },
        _ => JobOwner::App,
    };
    let condition_json: String = row.get("condition_json")?;
    let condition = serde_json::from_str(&condition_json).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let status_raw: String = row.get("status")?;
    Ok(MonitorRecord {
        id: row.get("id")?,
        condition,
        owner,
        status: MonitorStatus::parse(&status_raw).unwrap_or(MonitorStatus::Expired),
        created_at_ms: row.get("created_at_ms")?,
        settled_at_ms: row.get("settled_at_ms")?,
        expires_at_ms: row.get("expires_at_ms")?,
        detail: row.get("detail")?,
        label: row.get("label")?,
        delivery: match row.get::<_, Option<String>>("delivery_session_id")? {
            Some(session_id) => Some(MonitorDelivery {
                session_id,
                run_id: row.get("delivery_run_id")?,
                state: row
                    .get::<_, Option<String>>("delivery_state")?
                    .as_deref()
                    .and_then(MonitorDeliveryState::parse)
                    .unwrap_or(MonitorDeliveryState::Pending),
                claimed_by: row.get("delivery_claimed_by")?,
            }),
            None => None,
        },
    })
}

fn notify_str(notify: JobNotify) -> &'static str {
    match notify {
        JobNotify::OnExit => "on_exit",
        JobNotify::None => "none",
    }
}

fn parse_notify(raw: &str) -> JobNotify {
    if raw == "none" {
        JobNotify::None
    } else {
        JobNotify::OnExit
    }
}

fn row_to_job_delivery(row: &Row<'_>) -> rusqlite::Result<JobDelivery> {
    Ok(JobDelivery {
        session_id: row.get("session_id")?,
        run_id: row.get("run_id")?,
        notify: parse_notify(&row.get::<_, String>("notify")?),
        stopped_by: row
            .get::<_, Option<String>>("stopped_by")?
            .as_deref()
            .and_then(JobStopCause::parse),
        claimed_by: row.get("claimed_by")?,
    })
}

fn row_to_job(row: &Row<'_>) -> rusqlite::Result<JobRecord> {
    let owner_kind: String = row.get("owner_kind")?;
    let owner_id: Option<String> = row.get("owner_id")?;
    let owner = match owner_kind.as_str() {
        "session" => JobOwner::Session {
            session_id: owner_id.unwrap_or_default(),
        },
        "scheduledTask" => JobOwner::ScheduledTask {
            task_id: owner_id.unwrap_or_default(),
        },
        "persistentProcess" => JobOwner::PersistentProcess {
            instance_id: owner_id.unwrap_or_default(),
        },
        _ => JobOwner::App,
    };
    let status_raw: String = row.get("status")?;
    let total: i64 = row.get("total_output_bytes")?;
    let dropped: i64 = row.get("dropped_output_bytes")?;
    Ok(JobRecord {
        id: row.get("id")?,
        command: row.get("command")?,
        cwd: row.get("cwd")?,
        owner,
        status: JobStatus::parse(&status_raw).unwrap_or(JobStatus::Interrupted),
        exit_code: row.get("exit_code")?,
        pid: row.get::<_, Option<i64>>("pid")?.map(|p| p as u32),
        started_at_ms: row.get("started_at_ms")?,
        ended_at_ms: row.get("ended_at_ms")?,
        total_output_bytes: total.max(0) as u64,
        dropped_output_bytes: dropped.max(0) as u64,
        label: row.get("label")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(id: &str, owner: JobOwner, status: JobStatus, started: i64) -> JobRecord {
        JobRecord {
            id: id.into(),
            command: format!("cmd-{id}"),
            cwd: "/tmp".into(),
            owner,
            status,
            exit_code: None,
            pid: Some(4242),
            started_at_ms: started,
            ended_at_ms: if status.is_terminal() {
                Some(started + 100)
            } else {
                None
            },
            total_output_bytes: 0,
            dropped_output_bytes: 0,
            label: None,
        }
    }

    fn session(id: &str) -> JobOwner {
        JobOwner::Session {
            session_id: id.into(),
        }
    }

    #[test]
    fn origin_survives_reopen_independently_of_app_ownership() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jobs.sqlite");
        let record = rec("detached", JobOwner::App, JobStatus::Running, 1);
        let origin = JobOrigin {
            session_id: "origin".into(),
            child_run_id: Some("child".into()),
            dispatch_epoch: Some(7),
        };
        {
            let store = JobStore::new(path.clone()).unwrap();
            store.insert_with_origin(&record, Some(&origin)).unwrap();
        }
        let reopened = JobStore::new(path).unwrap();
        assert!(reopened
            .list_by_owner(&session("origin"))
            .unwrap()
            .is_empty());
        assert_eq!(
            reopened.list_by_origin_session("origin").unwrap()[0].id,
            "detached"
        );
        assert!(reopened.list_by_origin_session("other").unwrap().is_empty());
    }

    #[test]
    fn waiting_monitors_only_decode_pending_rows_in_newest_first_order() {
        let store = JobStore::new_in_memory().unwrap();
        assert!(store.list_waiting_monitors().unwrap().is_empty());
        {
            let conn = store.conn.lock();
            for status in ["fired", "cancelled", "expired", "unsatisfiable", "unknown"] {
                conn.execute("INSERT INTO monitors (id, condition_json, owner_kind, status, created_at_ms) VALUES (?1, '{broken', 'app', ?1, 99)", [status])
                    .unwrap();
            }
        }
        for created_at_ms in [1, 3, 2] {
            store
                .insert_monitor(&MonitorRecord {
                    id: format!("pending-{created_at_ms}"),
                    condition: crate::types::MonitorCondition::Upstream {
                        source: "source".into(),
                        id: "id".into(),
                    },
                    owner: session("owner"),
                    status: MonitorStatus::Waiting,
                    created_at_ms,
                    settled_at_ms: None,
                    expires_at_ms: Some(12345),
                    detail: None,
                    label: Some("watch".into()),
                    delivery: None,
                })
                .unwrap();
        }
        let rows = store.list_waiting_monitors().unwrap();
        assert_eq!(
            rows.iter().map(|row| row.created_at_ms).collect::<Vec<_>>(),
            vec![3, 2, 1]
        );
        assert!(rows.iter().all(|row| row.owner == session("owner")
            && row.status == MonitorStatus::Waiting
            && row.expires_at_ms == Some(12345)
            && row.label.as_deref() == Some("watch")));
        // Corruption of an active watch must still fail, rather than silently
        // discarding work the owner expects to recover.
        store
            .conn
            .lock()
            .execute(
                "UPDATE monitors SET condition_json = '{broken' WHERE id = 'pending-2'",
                [],
            )
            .unwrap();
        assert!(store.list_waiting_monitors().is_err());
    }

    #[test]
    fn waiting_monitor_query_uses_the_status_index() {
        let store = JobStore::new_in_memory().unwrap();
        let conn = store.conn.lock();
        let mut stmt = conn.prepare("EXPLAIN QUERY PLAN SELECT * FROM monitors WHERE status = 'waiting' ORDER BY created_at_ms DESC").unwrap();
        let plan = stmt
            .query_map([], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert!(
            plan.iter()
                .any(|step| step.contains("SEARCH monitors USING INDEX idx_monitors_status")),
            "{plan:?}"
        );
    }

    #[test]
    fn insert_and_get_round_trip_every_field() {
        let store = JobStore::new_in_memory().unwrap();
        let mut r = rec("j1", session("s1"), JobStatus::Running, 1_000);
        r.label = Some("dev server".into());
        r.total_output_bytes = 77;
        r.dropped_output_bytes = 3;
        store.insert(&r).unwrap();

        let got = store.get("j1").unwrap().expect("row should exist");
        assert_eq!(got.id, "j1");
        assert_eq!(got.command, "cmd-j1");
        assert_eq!(got.owner, session("s1"));
        assert_eq!(got.status, JobStatus::Running);
        assert_eq!(got.pid, Some(4242));
        assert_eq!(got.label.as_deref(), Some("dev server"));
        assert_eq!(got.total_output_bytes, 77);
        assert_eq!(got.dropped_output_bytes, 3);
    }

    #[test]
    fn get_returns_none_for_an_unknown_id() {
        let store = JobStore::new_in_memory().unwrap();
        assert!(store.get("nope").unwrap().is_none());
    }

    #[test]
    fn settle_records_the_exit_and_clears_the_pid() {
        let store = JobStore::new_in_memory().unwrap();
        store
            .insert(&rec("j1", session("s1"), JobStatus::Running, 1_000))
            .unwrap();
        store
            .settle("j1", JobStatus::Exited, Some(0), 2_000)
            .unwrap();

        let got = store.get("j1").unwrap().unwrap();
        assert_eq!(got.status, JobStatus::Exited);
        assert_eq!(got.exit_code, Some(0));
        assert_eq!(got.ended_at_ms, Some(2_000));
        assert_eq!(got.pid, None, "a settled job holds no pid");
    }

    #[test]
    fn settle_is_idempotent_so_a_race_cannot_rewrite_the_verdict() {
        // An explicit kill and the process waiter can both fire; whoever lands
        // first wins, and the loser must not overwrite the recorded outcome.
        let store = JobStore::new_in_memory().unwrap();
        store
            .insert(&rec("j1", session("s1"), JobStatus::Running, 1_000))
            .unwrap();
        store.settle("j1", JobStatus::Killed, None, 2_000).unwrap();
        store
            .settle("j1", JobStatus::Exited, Some(0), 3_000)
            .unwrap();

        let got = store.get("j1").unwrap().unwrap();
        assert_eq!(got.status, JobStatus::Killed);
        assert_eq!(got.ended_at_ms, Some(2_000));
    }

    #[test]
    fn list_by_owner_scopes_to_one_session() {
        let store = JobStore::new_in_memory().unwrap();
        store
            .insert(&rec("a", session("s1"), JobStatus::Running, 1))
            .unwrap();
        store
            .insert(&rec("b", session("s2"), JobStatus::Running, 2))
            .unwrap();
        store
            .insert(&rec("c", JobOwner::App, JobStatus::Running, 3))
            .unwrap();

        let s1 = store.list_by_owner(&session("s1")).unwrap();
        assert_eq!(s1.len(), 1);
        assert_eq!(s1[0].id, "a");

        let app = store.list_by_owner(&JobOwner::App).unwrap();
        assert_eq!(app.len(), 1);
        assert_eq!(app[0].id, "c");
    }

    #[test]
    fn count_running_supports_the_per_owner_and_global_caps() {
        let store = JobStore::new_in_memory().unwrap();
        store
            .insert(&rec("a", session("s1"), JobStatus::Running, 1))
            .unwrap();
        store
            .insert(&rec("b", session("s1"), JobStatus::Running, 2))
            .unwrap();
        store
            .insert(&rec("c", session("s2"), JobStatus::Running, 3))
            .unwrap();
        store
            .insert(&rec("d", session("s1"), JobStatus::Exited, 4))
            .unwrap();

        assert_eq!(store.count_running(Some(&session("s1"))).unwrap(), 2);
        assert_eq!(store.count_running(Some(&session("s2"))).unwrap(), 1);
        assert_eq!(store.count_running(None).unwrap(), 3);
    }

    #[test]
    fn what_names_a_process_lives_and_dies_with_its_job() {
        let store = JobStore::new_in_memory().unwrap();
        let host = |pid| ProcessIdentity {
            pid,
            started_at: 1_600_000_000,
        };
        let process = |host| JobProcess {
            started_at: 1_700_000_000,
            host,
        };
        let known = rec("known", session("s1"), JobStatus::Running, 1);
        store
            .insert_attributed(
                &known,
                None,
                None,
                Some(&process(host(7))),
                StartTerms::default(),
            )
            .unwrap();
        store
            .insert(&rec("unknown", session("s1"), JobStatus::Running, 2))
            .unwrap();
        assert_eq!(store.job_process("known").unwrap(), Some(process(host(7))));
        assert_eq!(store.job_process("unknown").unwrap(), None);
        store.set_job_host("known", &host(8)).unwrap();
        assert_eq!(store.job_process("known").unwrap(), Some(process(host(8))));
        store.delete("known").unwrap();
        assert_eq!(store.job_process("known").unwrap(), None);
    }

    #[test]
    fn terminal_jobs_come_back_oldest_finished_first_for_lru_eviction() {
        let store = JobStore::new_in_memory().unwrap();
        store
            .insert(&rec("new", session("s"), JobStatus::Exited, 5_000))
            .unwrap();
        store
            .insert(&rec("old", session("s"), JobStatus::Exited, 1_000))
            .unwrap();
        store
            .insert(&rec("live", session("s"), JobStatus::Running, 3_000))
            .unwrap();

        let ids: Vec<_> = store
            .list_terminal_oldest_first()
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(ids, vec!["old".to_string(), "new".to_string()]);
    }

    #[test]
    fn output_counters_update_in_place() {
        let store = JobStore::new_in_memory().unwrap();
        store
            .insert(&rec("j", session("s"), JobStatus::Running, 1))
            .unwrap();
        store.update_output_counters("j", 4_096, 128).unwrap();
        let got = store.get("j").unwrap().unwrap();
        assert_eq!(got.total_output_bytes, 4_096);
        assert_eq!(got.dropped_output_bytes, 128);
    }

    #[test]
    fn delete_removes_the_row() {
        let store = JobStore::new_in_memory().unwrap();
        store
            .insert(&rec("j", session("s"), JobStatus::Exited, 1))
            .unwrap();
        store.delete("j").unwrap();
        assert!(store.get("j").unwrap().is_none());
    }

    #[test]
    fn app_owned_rows_survive_the_null_owner_id_round_trip() {
        // `owner_id IS NULL` needs `IS`, not `=`, in the lookup — a plain `=`
        // silently matches nothing and app-owned jobs would vanish from lists.
        let store = JobStore::new_in_memory().unwrap();
        store
            .insert(&rec("app-job", JobOwner::App, JobStatus::Running, 1))
            .unwrap();
        assert_eq!(store.list_by_owner(&JobOwner::App).unwrap().len(), 1);
        assert_eq!(store.count_running(Some(&JobOwner::App)).unwrap(), 1);
    }

    #[test]
    fn file_store_uses_balanced_wal_pragmas_and_prunes_settled_monitors() {
        let dir = tempfile::tempdir().unwrap();
        let store = JobStore::new(dir.path().join("jobs.sqlite")).unwrap();
        {
            let conn = store.conn.lock();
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

            let plan: Vec<String> = conn
                .prepare("EXPLAIN QUERY PLAN SELECT id FROM monitors WHERE status != 'waiting' AND settled_at_ms < 500")
                .unwrap()
                .query_map([], |r| r.get(3))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert!(
                plan.iter()
                    .any(|step| step.contains("idx_monitors_settled_at")),
                "expected idx_monitors_settled_at index, got {plan:?}"
            );
        }

        let mk_monitor = |id: &str, status: MonitorStatus, settled: Option<i64>| MonitorRecord {
            id: id.into(),
            condition: crate::types::MonitorCondition::Upstream {
                source: "source".into(),
                id: id.into(),
            },
            owner: session("s1"),
            status,
            created_at_ms: 10,
            settled_at_ms: settled,
            expires_at_ms: None,
            detail: None,
            label: None,
            delivery: None,
        };
        store
            .insert_monitor(&mk_monitor("waiting-1", MonitorStatus::Waiting, None))
            .unwrap();
        store
            .insert_monitor(&mk_monitor("old-1", MonitorStatus::Fired, Some(100)))
            .unwrap();
        store
            .insert_monitor(&mk_monitor("old-2", MonitorStatus::Fired, Some(200)))
            .unwrap();
        store
            .insert_monitor(&mk_monitor("recent-1", MonitorStatus::Fired, Some(800)))
            .unwrap();

        let mut owed = mk_monitor("owed", MonitorStatus::Fired, Some(50));
        owed.delivery = Some(MonitorDelivery {
            session_id: "s1".into(),
            run_id: None,
            state: MonitorDeliveryState::Pending,
            claimed_by: None,
        });
        store.insert_monitor(&owed).unwrap();

        let left = || {
            let mut left: Vec<String> = store
                .list_monitors(None)
                .unwrap()
                .into_iter()
                .map(|monitor| monitor.id)
                .collect();
            left.sort();
            left
        };
        assert_eq!(store.prune_monitors(150, 100).unwrap(), 1, "by age");
        assert_eq!(left(), ["old-2", "owed", "recent-1", "waiting-1"]);
        assert_eq!(store.prune_monitors(0, 1).unwrap(), 1, "by count");
        assert_eq!(left(), ["owed", "recent-1", "waiting-1"]);
        assert!(store.claim_monitor_delivery("owed", "window", 1).unwrap());
        assert_eq!(store.prune_monitors(0, 1).unwrap(), 1);
        assert_eq!(left(), ["recent-1", "waiting-1"]);
        store.checkpoint_truncate().unwrap();
    }

    #[test]
    fn history_keeps_what_is_recent_or_still_owed() {
        let store = JobStore::new_in_memory().unwrap();
        let ended = |id: &str, owner: JobOwner, at: i64| {
            let mut record = rec(id, owner, JobStatus::Exited, at);
            record.ended_at_ms = Some(at);
            record
        };
        let delivery = |notify: JobNotify| JobDelivery {
            session_id: "s1".into(),
            run_id: None,
            notify,
            stopped_by: None,
            claimed_by: None,
        };
        let child = JobOrigin {
            session_id: "attempt".into(),
            child_run_id: Some("child".into()),
            dispatch_epoch: Some(1),
        };
        let server = JobOwner::PersistentProcess {
            instance_id: "i1".into(),
        };
        store.insert(&ended("old", session("s1"), 100)).unwrap();
        store.insert(&ended("server", server, 100)).unwrap();
        for (id, notify) in [("owed", JobNotify::OnExit), ("silent", JobNotify::None)] {
            let record = ended(id, session("s1"), 100);
            store
                .insert_attributed(
                    &record,
                    None,
                    Some(&delivery(notify)),
                    None,
                    StartTerms::default(),
                )
                .unwrap();
        }
        for (id, at) in [("old-child", 100), ("child", 500)] {
            store
                .insert_with_origin(&ended(id, JobOwner::App, at), Some(&child))
                .unwrap();
        }
        store
            .insert(&rec("running", session("s1"), JobStatus::Running, 1))
            .unwrap();
        for at in [600, 700, 800] {
            store
                .insert(&ended(&format!("r{at}"), session("s1"), at))
                .unwrap();
        }

        let mut by_age = store.expired_history(200, 100).unwrap();
        by_age.sort();
        assert_eq!(by_age, ["old", "old-child", "silent"]);
        store.delete_all(&by_age).unwrap();
        // The child's row still says that its processes ended.
        assert_eq!(store.expired_history(0, 2).unwrap(), ["r600"]);

        assert!(store.claim_job_delivery("owed", "window", 1).unwrap());
        assert_eq!(store.expired_history(200, 100).unwrap(), ["owed"]);
        assert_eq!(store.origin_sessions().unwrap().len(), 1);
    }

    #[test]
    fn jobs_without_their_agent_process_end_a_day_after_their_start_but_not_at_once() {
        const HOUR: i64 = 60 * 60 * 1000;
        let now = 100 * HOUR;
        let store = JobStore::new_in_memory().unwrap();
        for (id, owner, status, age) in [
            ("fresh", session("s"), JobStatus::Running, 2),
            ("old", session("s"), JobStatus::Running, 30),
            ("ended", session("s"), JobStatus::Exited, 2),
            ("detached", JobOwner::App, JobStatus::Running, 2),
        ] {
            store
                .insert(&rec(id, owner, status, now - age * HOUR))
                .unwrap();
        }
        assert_eq!(store.limit_session_jobs(now).unwrap(), 2);
        let expected = HashMap::from([
            ("fresh".to_string(), now + 22 * HOUR),
            // Its day is over, but its user is told an hour before.
            ("old".to_string(), now + HOUR),
            // Has had one from its start.
            ("detached".to_string(), now + 22 * HOUR),
        ]);
        assert_eq!(store.deadlines().unwrap(), expected);
        // The next restart does not move them.
        assert_eq!(store.limit_session_jobs(now + HOUR).unwrap(), 0);
        assert_eq!(store.deadlines().unwrap(), expected);
    }

    #[test]
    fn only_a_detached_job_has_a_deadline_and_it_can_be_moved() {
        let store = JobStore::new_in_memory().unwrap();
        let ttl = DETACHED_JOB_TTL.as_millis() as i64;
        for (id, owner) in [
            ("detached", JobOwner::App),
            ("ended", JobOwner::App),
            ("held", session("s1")),
            (
                "server",
                JobOwner::PersistentProcess {
                    instance_id: "i1".into(),
                },
            ),
        ] {
            store
                .insert(&rec(id, owner, JobStatus::Running, 1000))
                .unwrap();
        }
        store
            .settle("ended", JobStatus::Exited, Some(0), 2000)
            .unwrap();
        let due = 1000 + ttl;
        assert_eq!(
            store.deadlines().unwrap(),
            HashMap::from([("detached".to_string(), due)])
        );
        assert!(store.jobs_due(due - 1, false).unwrap().is_empty());
        assert_eq!(store.jobs_due(due, false).unwrap()[0].0.id, "detached");

        assert!(store.mark_reminded("detached", due, 5).unwrap());
        assert!(!store.mark_reminded("detached", due, 6).unwrap());
        assert!(store.jobs_due(due, true).unwrap().is_empty());
        let moved = store.extend_deadline("detached", ttl, 2000).unwrap();
        assert_eq!(moved, Some(due + ttl));
        assert!(!store.mark_reminded("detached", due, 7).unwrap());
        assert_eq!(store.jobs_due(due + ttl, true).unwrap().len(), 1);
        // Counted from now for one that is overdue.
        let now = due + 3 * ttl;
        let moved = store.extend_deadline("detached", ttl, now).unwrap();
        assert_eq!(moved, Some(now + ttl));
        for id in ["ended", "held", "server", "unknown"] {
            assert_eq!(store.extend_deadline(id, ttl, now).unwrap(), None, "{id}");
        }
        store.delete("detached").unwrap();
        assert!(store.deadlines().unwrap().is_empty());
    }

    #[test]
    fn owed_ends_come_in_pages_without_a_gap_or_a_repeat() {
        let store = JobStore::new_in_memory().unwrap();
        for n in 0..23 {
            let mut record = rec(&format!("job-{n:02}"), session("s1"), JobStatus::Exited, 1);
            // Several end within the same millisecond.
            record.ended_at_ms = Some(100 - (n / 5));
            let delivery = JobDelivery {
                session_id: format!("chat-{}", n % 3),
                run_id: None,
                notify: if n == 7 {
                    JobNotify::None
                } else {
                    JobNotify::OnExit
                },
                stopped_by: None,
                claimed_by: None,
            };
            store
                .insert_attributed(&record, None, Some(&delivery), None, StartTerms::default())
                .unwrap();
        }
        store
            .mark_job_stopped_by("job-08", JobStopCause::Agent)
            .unwrap();
        store
            .mark_job_stopped_by("job-09", JobStopCause::Expired)
            .unwrap();
        store.claim_job_delivery("job-10", "window", 1).unwrap();

        let mut seen: Vec<(i64, String)> = Vec::new();
        loop {
            let after = seen.last().map(|(at_ms, id)| {
                serde_json::from_value(serde_json::json!({ "atMs": at_ms, "id": id })).unwrap()
            });
            let page = store.owed_jobs(after.as_ref(), 4).unwrap();
            if page.is_empty() {
                break;
            }
            seen.extend(
                page.into_iter()
                    .map(|(job, _)| (job.ended_at_ms.unwrap(), job.id)),
            );
        }
        assert!(seen.is_sorted());
        let mut ids: Vec<&str> = seen.iter().map(|(_, id)| id.as_str()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!((seen.len(), ids.len()), (20, 20));
        assert!(ids.contains(&"job-09"));
    }
}

//! Rows of the persistent processes and of their approvals, beside the jobs.

use std::collections::BTreeMap;

use rusqlite::{params, OptionalExtension, Row};

use super::types::{
    InstanceKey, ProcessReason, ProcessRecord, ProcessRules, ProcessScope, ProcessState,
};
use crate::store::{map_sql_err, JobStore};
use crate::types::{JobError, Result};

pub(crate) const SCHEMA: &str = r#"
-- One row per instance, kept after its end: it holds the port the instance gets
-- again, and why it ended.
CREATE TABLE IF NOT EXISTS persistent_processes (
    instance_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    declaration_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    root TEXT NOT NULL,
    instance_key TEXT NOT NULL,
    label TEXT NOT NULL,
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    declaration_digest TEXT NOT NULL,
    options_digest TEXT NOT NULL,
    options_json TEXT,
    state TEXT NOT NULL,
    reason TEXT,
    detail TEXT,
    ports_json TEXT NOT NULL,
    rules_json TEXT NOT NULL,
    job_id TEXT,
    pid INTEGER,
    started_at_ms INTEGER NOT NULL,
    ready_at_ms INTEGER,
    ended_at_ms INTEGER,
    exit_code INTEGER,
    output_offset INTEGER NOT NULL DEFAULT 0,
    released_until_ms INTEGER,
    revision INTEGER NOT NULL,
    UNIQUE (account_id, owner_id, declaration_id, scope, root, instance_key)
);
CREATE INDEX IF NOT EXISTS idx_persistent_processes_root ON persistent_processes(root);

-- The user agreed to run this declaration in this directory.
CREATE TABLE IF NOT EXISTS persistent_process_approvals (
    account_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    declaration_digest TEXT NOT NULL,
    root TEXT NOT NULL,
    approved_at_ms INTEGER NOT NULL,
    PRIMARY KEY (account_id, owner_id, declaration_digest, root)
);
"#;

/// The user agreed to run one declaration in one directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessApproval {
    pub declaration_digest: String,
    pub root: String,
    /// Milliseconds since the Unix epoch.
    pub approved_at: i64,
}

fn json_error(error: serde_json::Error) -> JobError {
    JobError::Store(format!("persistent process row: {error}"))
}

impl JobStore {
    pub(crate) fn save_process(&self, record: &ProcessRecord) -> Result<()> {
        let ports = serde_json::to_string(&record.ports).map_err(json_error)?;
        let rules = serde_json::to_string(&record.rules).map_err(json_error)?;
        let options = record.options.as_ref().map(serde_json::Value::to_string);
        self.conn
            .lock()
            .execute(
                r#"
                INSERT INTO persistent_processes (
                    instance_id, account_id, owner_id, declaration_id, scope, root,
                    instance_key, label, command, cwd, declaration_digest, options_digest,
                    state, reason, detail, ports_json, rules_json, job_id, pid,
                    started_at_ms, ready_at_ms, ended_at_ms, exit_code, output_offset,
                    released_until_ms, revision, options_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                          ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27)
                ON CONFLICT (instance_id) DO UPDATE SET
                    label = excluded.label, command = excluded.command, cwd = excluded.cwd,
                    declaration_digest = excluded.declaration_digest,
                    options_digest = excluded.options_digest,
                    options_json = excluded.options_json, state = excluded.state,
                    reason = excluded.reason, detail = excluded.detail,
                    ports_json = excluded.ports_json, rules_json = excluded.rules_json,
                    job_id = excluded.job_id, pid = excluded.pid,
                    started_at_ms = excluded.started_at_ms, ready_at_ms = excluded.ready_at_ms,
                    ended_at_ms = excluded.ended_at_ms, exit_code = excluded.exit_code,
                    output_offset = excluded.output_offset,
                    released_until_ms = excluded.released_until_ms, revision = excluded.revision
                WHERE excluded.revision > persistent_processes.revision
                "#,
                params![
                    record.instance_id,
                    record.key.account_id,
                    record.key.owner_id,
                    record.key.declaration_id,
                    record.key.scope.as_str(),
                    record.key.root,
                    record.key.key,
                    record.label,
                    record.command,
                    record.cwd,
                    record.declaration_digest,
                    record.options_digest,
                    record.state.as_str(),
                    record.reason.map(ProcessReason::as_str),
                    record.detail,
                    ports,
                    rules,
                    record.job_id,
                    record.pid,
                    record.started_at,
                    record.ready_at,
                    record.ended_at,
                    record.exit_code,
                    record.output_offset as i64,
                    record.released_until,
                    record.revision as i64,
                    options,
                ],
            )
            .map_err(map_sql_err)?;
        Ok(())
    }

    /// Every instance, the newest start first. A row that cannot be read is
    /// left out: it must not hide the others.
    pub(crate) fn list_processes(&self) -> Result<Vec<ProcessRecord>> {
        let conn = self.conn.lock();
        let mut statement = conn
            .prepare("SELECT * FROM persistent_processes ORDER BY started_at_ms DESC")
            .map_err(map_sql_err)?;
        let rows = statement
            .query_map([], |row| Ok(row_to_process(row)))
            .map_err(map_sql_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_sql_err)?;
        Ok(rows
            .into_iter()
            .filter_map(|row| match row {
                Ok(record) => Some(record),
                Err(error) => {
                    log::warn!("persistent processes: unreadable row skipped: {error}");
                    None
                }
            })
            .collect())
    }

    pub(crate) fn delete_process(&self, instance_id: &str) -> Result<()> {
        self.conn
            .lock()
            .execute(
                "DELETE FROM persistent_processes WHERE instance_id = ?1",
                [instance_id],
            )
            .map_err(map_sql_err)?;
        Ok(())
    }

    /// Whether the user agreed to run this declaration in this directory.
    pub fn process_approved(
        &self,
        account_id: &str,
        owner_id: &str,
        declaration_digest: &str,
        root: &str,
    ) -> Result<bool> {
        self.conn
            .lock()
            .query_row(
                "SELECT 1 FROM persistent_process_approvals WHERE account_id = ?1 \
                 AND owner_id = ?2 AND declaration_digest = ?3 AND root = ?4",
                [account_id, owner_id, declaration_digest, root],
                |_| Ok(()),
            )
            .optional()
            .map(|found| found.is_some())
            .map_err(map_sql_err)
    }

    pub fn approve_process(
        &self,
        account_id: &str,
        owner_id: &str,
        declaration_digest: &str,
        root: &str,
        now_ms: i64,
    ) -> Result<()> {
        self.conn
            .lock()
            .execute(
                "INSERT OR IGNORE INTO persistent_process_approvals \
                 (account_id, owner_id, declaration_digest, root, approved_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![account_id, owner_id, declaration_digest, root, now_ms],
            )
            .map_err(map_sql_err)?;
        Ok(())
    }

    /// What the user agreed to for this owner, the newest first.
    pub fn list_process_approvals(
        &self,
        account_id: &str,
        owner_id: &str,
    ) -> Result<Vec<ProcessApproval>> {
        let conn = self.conn.lock();
        let mut statement = conn
            .prepare(
                "SELECT declaration_digest, root, approved_at_ms \
                 FROM persistent_process_approvals WHERE account_id = ?1 AND owner_id = ?2 \
                 ORDER BY approved_at_ms DESC, root",
            )
            .map_err(map_sql_err)?;
        let rows = statement
            .query_map([account_id, owner_id], |row| {
                Ok(ProcessApproval {
                    declaration_digest: row.get(0)?,
                    root: row.get(1)?,
                    approved_at: row.get(2)?,
                })
            })
            .map_err(map_sql_err)?;
        rows.collect::<std::result::Result<_, _>>()
            .map_err(map_sql_err)
    }

    /// Take the agreements back. `None` stands for every value.
    pub fn revoke_process_approvals(
        &self,
        account_id: Option<&str>,
        owner_id: Option<&str>,
        root: Option<&str>,
    ) -> Result<usize> {
        self.conn
            .lock()
            .execute(
                "DELETE FROM persistent_process_approvals \
                 WHERE (?1 IS NULL OR account_id = ?1) AND (?2 IS NULL OR owner_id = ?2) \
                   AND (?3 IS NULL OR root = ?3)",
                params![account_id, owner_id, root],
            )
            .map_err(map_sql_err)
    }
}

fn row_to_process(row: &Row<'_>) -> std::result::Result<ProcessRecord, String> {
    fn get<T: rusqlite::types::FromSql>(
        row: &Row<'_>,
        name: &str,
    ) -> std::result::Result<T, String> {
        row.get(name).map_err(|error| format!("{name}: {error}"))
    }
    let scope: String = get(row, "scope")?;
    let state: String = get(row, "state")?;
    let ports: String = get(row, "ports_json")?;
    let rules: String = get(row, "rules_json")?;
    Ok(ProcessRecord {
        instance_id: get(row, "instance_id")?,
        key: InstanceKey {
            account_id: get(row, "account_id")?,
            owner_id: get(row, "owner_id")?,
            declaration_id: get(row, "declaration_id")?,
            scope: ProcessScope::parse(&scope).ok_or_else(|| format!("scope {scope}"))?,
            root: get(row, "root")?,
            key: get(row, "instance_key")?,
        },
        label: get(row, "label")?,
        command: get(row, "command")?,
        cwd: get(row, "cwd")?,
        declaration_digest: get(row, "declaration_digest")?,
        options_digest: get(row, "options_digest")?,
        // Only used to offer the start again. Without it the user starts anew.
        options: get::<Option<String>>(row, "options_json")?
            .and_then(|options| serde_json::from_str(&options).ok()),
        state: ProcessState::parse(&state).ok_or_else(|| format!("state {state}"))?,
        reason: get::<Option<String>>(row, "reason")?
            .as_deref()
            .and_then(ProcessReason::parse),
        detail: get(row, "detail")?,
        ports: serde_json::from_str::<BTreeMap<String, u16>>(&ports)
            .map_err(|error| format!("ports: {error}"))?,
        rules: serde_json::from_str::<ProcessRules>(&rules)
            .map_err(|error| format!("rules: {error}"))?,
        job_id: get(row, "job_id")?,
        pid: get(row, "pid")?,
        started_at: get(row, "started_at_ms")?,
        ready_at: get(row, "ready_at_ms")?,
        ended_at: get(row, "ended_at_ms")?,
        exit_code: get(row, "exit_code")?,
        output_offset: get::<i64>(row, "output_offset")?.max(0) as u64,
        released_until: get(row, "released_until_ms")?,
        revision: get::<i64>(row, "revision")?.max(0) as u64,
        unsaved: false,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::persistent::types::{Exposure, ReadyCheck, Stdin, StopSignal};

    pub(crate) fn record(id: &str, root: &str) -> ProcessRecord {
        ProcessRecord {
            instance_id: id.into(),
            key: InstanceKey {
                account_id: "account".into(),
                owner_id: "owner".into(),
                declaration_id: "web".into(),
                scope: ProcessScope::Workspace,
                root: root.into(),
                key: id.into(),
            },
            label: "Web".into(),
            command: "serve --port 4100".into(),
            cwd: root.into(),
            declaration_digest: "declaration".into(),
            options_digest: "options".into(),
            options: Some(serde_json::json!({ "params": { "mode": "dev" } })),
            state: ProcessState::Ready,
            reason: None,
            detail: None,
            ports: BTreeMap::from([("http".into(), 4100)]),
            rules: ProcessRules {
                ready: ReadyCheck::Listen {
                    port: "http".into(),
                },
                exposure: Exposure::Loopback,
                start_timeout_ms: 60_000,
                stop_signal: StopSignal::Terminate,
                stop_timeout_ms: 3_000,
                stdin: Stdin::Open,
            },
            job_id: Some("job".into()),
            pid: Some(42),
            started_at: 1,
            ready_at: Some(2),
            ended_at: None,
            exit_code: None,
            output_offset: 7,
            released_until: None,
            revision: 3,
            unsaved: false,
        }
    }

    #[test]
    fn a_record_survives_the_round_trip_and_an_older_write_does_not_win() {
        let store = JobStore::new_in_memory().unwrap();
        let first = record("a", "/repo");
        store.save_process(&first).unwrap();
        assert_eq!(store.list_processes().unwrap(), vec![first.clone()]);

        let mut newer = first.clone();
        newer.state = ProcessState::Failed;
        newer.reason = Some(ProcessReason::OutputFlood);
        newer.detail = Some("70 MiB in one second".into());
        newer.revision = 5;
        store.save_process(&newer).unwrap();
        let mut late = first;
        late.revision = 4;
        store.save_process(&late).unwrap();
        assert_eq!(store.list_processes().unwrap(), vec![newer]);

        store.delete_process("a").unwrap();
        assert!(store.list_processes().unwrap().is_empty());
    }

    #[test]
    fn a_row_that_cannot_be_read_does_not_hide_the_others() {
        let store = JobStore::new_in_memory().unwrap();
        store.save_process(&record("a", "/repo")).unwrap();
        store.save_process(&record("b", "/repo")).unwrap();
        store
            .conn
            .lock()
            .execute(
                "UPDATE persistent_processes SET rules_json = '{}' WHERE instance_id = 'a'",
                [],
            )
            .unwrap();
        let left = store.list_processes().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].instance_id, "b");
    }

    #[test]
    fn an_approval_is_for_one_declaration_in_one_directory() {
        let store = JobStore::new_in_memory().unwrap();
        store.approve_process("a", "p", "d1", "/repo", 1).unwrap();
        store.approve_process("a", "p", "d1", "/repo", 2).unwrap();
        assert!(store.process_approved("a", "p", "d1", "/repo").unwrap());
        assert_eq!(
            store.list_process_approvals("a", "p").unwrap(),
            [ProcessApproval {
                declaration_digest: "d1".into(),
                root: "/repo".into(),
                approved_at: 1,
            }]
        );
        assert!(store.list_process_approvals("b", "p").unwrap().is_empty());
        for (account, owner, digest, root) in [
            ("b", "p", "d1", "/repo"),
            ("a", "q", "d1", "/repo"),
            ("a", "p", "d2", "/repo"),
            ("a", "p", "d1", "/other"),
        ] {
            assert!(!store
                .process_approved(account, owner, digest, root)
                .unwrap());
        }
        assert_eq!(
            store
                .revoke_process_approvals(None, Some("q"), None)
                .unwrap(),
            0
        );
        assert_eq!(
            store
                .revoke_process_approvals(None, Some("p"), None)
                .unwrap(),
            1
        );
        assert!(!store.process_approved("a", "p", "d1", "/repo").unwrap());
    }
}

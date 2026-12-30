//! Persistent metadata store for system scheduler tasks.
//!
//! Platform schedulers can lose rich task configuration when listing/querying tasks.
//! This store keeps canonical trigger/action configuration for Cognia-managed tasks.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension, Row};

use super::error::{Result, SchedulerError};
use super::service::{now_iso, StoredRegistration};
use super::types::{
    RunLevel, SystemTask, SystemTaskAction, SystemTaskStatus, SystemTaskTrigger, TaskMetadataState,
};

/// The form two ids of the same OS task share (Task Scheduler names are
/// case-insensitive and may or may not carry the leading `\`).
pub(crate) fn normalize_id(id: &str) -> String {
    id.trim().trim_start_matches('\\').to_lowercase()
}

fn map_sql_err(err: rusqlite::Error) -> SchedulerError {
    SchedulerError::Internal(format!("scheduler metadata sqlite error: {err}"))
}

struct MetadataSnapshot {
    data_version: i64,
    changes: u64,
    tasks: Arc<HashMap<String, StoredRegistration>>,
}

pub struct SchedulerMetadataStore {
    conn: Mutex<Connection>,
    snapshot: Mutex<Option<MetadataSnapshot>>,
}

impl SchedulerMetadataStore {
    pub fn new(path: PathBuf) -> Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }

        let mut conn = cognia_core::sqlite::open_configured(
            &path,
            cognia_core::sqlite::SqliteOpenProfile::BalancedNormal,
        )
        .map_err(map_sql_err)?;
        let schema = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        schema
            .execute_batch(
                r#"
            CREATE TABLE IF NOT EXISTS scheduler_task_metadata (
                task_id TEXT PRIMARY KEY,
                normalized_id TEXT NOT NULL,
                name TEXT NOT NULL,
                description TEXT,
                trigger_json TEXT NOT NULL,
                action_json TEXT NOT NULL,
                run_level_json TEXT NOT NULL,
                tags_json TEXT NOT NULL,
                created_at TEXT,
                updated_at TEXT,
                last_seen_at TEXT NOT NULL,
                native_definition BLOB
            );

            CREATE INDEX IF NOT EXISTS idx_scheduler_task_metadata_normalized_id
                ON scheduler_task_metadata(normalized_id);
            CREATE INDEX IF NOT EXISTS idx_scheduler_task_metadata_name
                ON scheduler_task_metadata(name);
            "#,
            )
            .map_err(map_sql_err)?;

        let versioned: bool = schema.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('scheduler_task_metadata') WHERE name = 'native_definition')",
            [], |row| row.get(0),
        ).map_err(map_sql_err)?;
        if !versioned {
            schema
                .execute(
                    "ALTER TABLE scheduler_task_metadata ADD COLUMN native_definition BLOB",
                    [],
                )
                .map_err(map_sql_err)?;
        }
        schema.commit().map_err(map_sql_err)?;

        Ok(Self {
            conn: Mutex::new(conn),
            snapshot: Mutex::new(None),
        })
    }

    /// Checkpoint and truncate the WAL file on shutdown or periodic maintenance.
    pub fn checkpoint_truncate(&self) -> Result<()> {
        let conn = self.conn.lock();
        cognia_core::sqlite::checkpoint_truncate(&conn).map_err(map_sql_err)?;
        Ok(())
    }

    pub fn upsert_task(&self, task: &SystemTask) -> Result<()> {
        let trigger_json = serde_json::to_string(&task.trigger)
            .map_err(|e| SchedulerError::Serialization(e.to_string()))?;
        let action_json = serde_json::to_string(&task.action)
            .map_err(|e| SchedulerError::Serialization(e.to_string()))?;
        let run_level_json = serde_json::to_string(&task.run_level)
            .map_err(|e| SchedulerError::Serialization(e.to_string()))?;
        let tags_json = serde_json::to_string(&task.tags)
            .map_err(|e| SchedulerError::Serialization(e.to_string()))?;

        let conn = self.conn.lock();
        conn.execute(
            r#"
            INSERT INTO scheduler_task_metadata (
                task_id, normalized_id, name, description,
                trigger_json, action_json, run_level_json, tags_json,
                created_at, updated_at, last_seen_at, native_definition
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            ON CONFLICT(task_id) DO UPDATE SET
                normalized_id = excluded.normalized_id,
                name = excluded.name,
                description = excluded.description,
                trigger_json = excluded.trigger_json,
                action_json = excluded.action_json,
                run_level_json = excluded.run_level_json,
                tags_json = excluded.tags_json,
                created_at = COALESCE(scheduler_task_metadata.created_at, excluded.created_at),
                updated_at = excluded.updated_at,
                last_seen_at = excluded.last_seen_at,
                native_definition = excluded.native_definition
            "#,
            params![
                task.id,
                normalize_id(&task.id),
                task.name,
                task.description,
                trigger_json,
                action_json,
                run_level_json,
                tags_json,
                task.created_at,
                task.updated_at,
                now_iso(),
                task.native_definition,
            ],
        )
        .map_err(map_sql_err)?;

        Ok(())
    }

    #[cfg(test)]
    pub(super) fn writes(&self) -> u64 {
        self.conn.lock().total_changes()
    }

    pub fn delete_task(&self, task_id: &str) -> Result<()> {
        let normalized = normalize_id(task_id);
        let conn = self.conn.lock();
        conn.execute(
            "DELETE FROM scheduler_task_metadata WHERE task_id = ?1 OR normalized_id = ?2",
            params![task_id, normalized],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }

    pub(super) fn snapshot(&self) -> Result<Arc<HashMap<String, StoredRegistration>>> {
        let conn = self.conn.lock();
        let changes = conn.total_changes();
        let data_version: i64 = conn
            .query_row("PRAGMA data_version", [], |r| r.get(0))
            .map_err(map_sql_err)?;
        let mut snapshot = self.snapshot.lock();
        if let Some(cached) = snapshot.as_ref() {
            if (cached.changes, cached.data_version) == (changes, data_version) {
                return Ok(Arc::clone(&cached.tasks));
            }
        }
        let mut query = conn
            .prepare(
                "SELECT task_id, name, description, trigger_json, action_json,
                    run_level_json, tags_json, created_at, updated_at, native_definition
             FROM scheduler_task_metadata ORDER BY updated_at",
            )
            .map_err(map_sql_err)?;
        let mut rows = HashMap::new();
        let mut cursor = query.query([]).map_err(map_sql_err)?;
        while let Some(row) = cursor.next().map_err(map_sql_err)? {
            match Self::row_to_task(row) {
                Ok(task) => {
                    rows.insert(normalize_id(&task.id), StoredRegistration::new(task)?);
                }
                Err(
                    rusqlite::Error::FromSqlConversionFailure(..)
                    | rusqlite::Error::InvalidColumnType(..),
                ) => {
                    if let Ok(id) = row.get::<_, String>(0) {
                        rows.remove(&normalize_id(&id));
                    }
                    log::warn!("A scheduler metadata row could not be decoded. Using its native definition.");
                }
                Err(error) => return Err(map_sql_err(error)),
            }
        }
        let tasks = Arc::new(rows);
        *snapshot = Some(MetadataSnapshot {
            data_version,
            changes,
            tasks: Arc::clone(&tasks),
        });
        Ok(tasks)
    }

    pub fn get_task_metadata(
        &self,
        task_id: &str,
        name_hint: Option<&str>,
    ) -> Result<Option<SystemTask>> {
        let normalized = normalize_id(task_id);
        let conn = self.conn.lock();

        let by_id = conn
            .query_row(
                r#"
                SELECT
                    task_id, name, description, trigger_json, action_json,
                    run_level_json, tags_json, created_at, updated_at, native_definition
                FROM scheduler_task_metadata
                WHERE task_id = ?1 OR normalized_id = ?2
                LIMIT 1
                "#,
                params![task_id, normalized],
                Self::row_to_task,
            )
            .optional()
            .map_err(map_sql_err)?;

        if by_id.is_some() {
            return Ok(by_id);
        }

        if let Some(name) = name_hint {
            let by_name = conn
                .query_row(
                    r#"
                    SELECT
                        task_id, name, description, trigger_json, action_json,
                        run_level_json, tags_json, created_at, updated_at, native_definition
                    FROM scheduler_task_metadata
                    WHERE name = ?1
                    ORDER BY updated_at DESC
                    LIMIT 1
                    "#,
                    params![name],
                    Self::row_to_task,
                )
                .optional()
                .map_err(map_sql_err)?;
            return Ok(by_name);
        }

        Ok(None)
    }

    fn row_to_task(row: &Row<'_>) -> rusqlite::Result<SystemTask> {
        let trigger_json: String = row.get(3)?;
        let action_json: String = row.get(4)?;
        let run_level_json: String = row.get(5)?;
        let tags_json: String = row.get(6)?;

        let trigger: SystemTaskTrigger = serde_json::from_str(&trigger_json).map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(err))
        })?;
        let action: SystemTaskAction = serde_json::from_str(&action_json).map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(err))
        })?;
        let run_level: RunLevel = serde_json::from_str(&run_level_json).map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(err))
        })?;
        let tags: Vec<String> = serde_json::from_str(&tags_json).map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(err))
        })?;

        let id: String = row.get(0)?;
        let name: String = row.get(1)?;
        let description: Option<String> = row.get(2)?;
        let created_at: Option<String> = row.get(7)?;
        let updated_at: Option<String> = row.get(8)?;

        let mut task = SystemTask {
            id,
            name,
            description,
            trigger,
            action,
            run_level,
            status: SystemTaskStatus::Unknown,
            requires_admin: false,
            tags,
            created_at,
            updated_at,
            last_run_at: None,
            next_run_at: None,
            last_result: None,
            metadata_state: TaskMetadataState::Full,
            registration_revision: None,
            registration_identity: None,
            native_definition: row.get(9)?,
        };
        task.requires_admin = task.check_requires_admin();
        Ok(task)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn make_task(id: &str, name: &str) -> SystemTask {
        SystemTask {
            id: id.to_string(),
            name: name.to_string(),
            description: Some("desc".to_string()),
            trigger: SystemTaskTrigger::Interval {
                seconds: 60,
                start_at: None,
            },
            action: SystemTaskAction::RunCommand {
                command: "/bin/echo".to_string(),
                args: vec!["hello".to_string()],
                working_dir: None,
                env: std::collections::HashMap::new(),
            },
            run_level: RunLevel::User,
            status: SystemTaskStatus::Enabled,
            requires_admin: false,
            tags: vec!["scheduler".to_string()],
            created_at: Some(now_iso()),
            updated_at: Some(now_iso()),
            last_run_at: None,
            next_run_at: None,
            last_result: None,
            metadata_state: TaskMetadataState::Full,
            registration_revision: None,
            registration_identity: None,
            native_definition: None,
        }
    }

    #[test]
    fn legacy_metadata_stays_unverified_until_a_new_registration() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("metadata.sqlite");
        let mut task = make_task("Cognia_old", "name");
        let store = SchedulerMetadataStore::new(path.clone()).unwrap();
        store.upsert_task(&task).unwrap();
        store
            .conn
            .lock()
            .execute_batch("ALTER TABLE scheduler_task_metadata DROP COLUMN native_definition")
            .unwrap();
        drop(store);
        let store = SchedulerMetadataStore::new(path).unwrap();
        let before = store.snapshot().unwrap();
        assert_eq!(before["cognia_old"].task.name, task.name);
        assert_eq!(before["cognia_old"].task.native_definition, None);
        task.native_definition = Some([1; 32]);
        store.upsert_task(&task).unwrap();
        assert_eq!(
            store.snapshot().unwrap()["cognia_old"]
                .task
                .native_definition,
            Some([1; 32])
        );
    }

    #[test]
    fn unchanged_metadata_snapshot_is_shared_and_observes_other_connections() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("meta.sqlite");
        let first = SchedulerMetadataStore::new(path.clone()).unwrap();
        let other = SchedulerMetadataStore::new(path).unwrap();
        let before = first.snapshot().unwrap();
        assert!(Arc::ptr_eq(&before, &first.snapshot().unwrap()));
        other.upsert_task(&make_task("task-1", "每日报告")).unwrap();
        let after = first.snapshot().unwrap();
        assert_eq!(after["task-1"].task.name, "每日报告");
        first.delete_task("task-1").unwrap();
        assert!(first.snapshot().unwrap().is_empty());
    }

    #[test]
    fn upsert_get_and_delete_metadata() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("scheduler_meta.db");
        let store = SchedulerMetadataStore::new(db_path).expect("store");

        let task = make_task("TaskA", "Task A");
        store.upsert_task(&task).expect("upsert");

        let loaded = store
            .get_task_metadata("TaskA", None)
            .expect("get")
            .expect("task exists");
        assert_eq!(loaded.id, "TaskA");
        assert_eq!(loaded.name, "Task A");
        assert_eq!(loaded.metadata_state, TaskMetadataState::Full);

        store.delete_task("TaskA").expect("delete");
        let missing = store
            .get_task_metadata("TaskA", None)
            .expect("get after delete");
        assert!(missing.is_none());
    }

    #[test]
    fn resolves_by_normalized_id_and_name_hint() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("scheduler_meta_lookup.db");
        let store = SchedulerMetadataStore::new(db_path).expect("store");

        let task = make_task("\\Cognia_Task_1", "Cognia Task");
        store.upsert_task(&task).expect("upsert");

        let by_normalized = store
            .get_task_metadata("cognia_task_1", None)
            .expect("lookup")
            .expect("exists");
        assert_eq!(by_normalized.id, "\\Cognia_Task_1");

        let by_name = store
            .get_task_metadata("missing-id", Some("Cognia Task"))
            .expect("lookup by name")
            .expect("exists by name");
        assert_eq!(by_name.name, "Cognia Task");
    }

    #[test]
    fn file_store_uses_balanced_wal_pragmas() {
        let dir = tempdir().expect("tempdir");
        let store = SchedulerMetadataStore::new(dir.path().join("scheduler_metadata.sqlite"))
            .expect("open");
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
        drop(conn);
        store.checkpoint_truncate().unwrap();
    }
}

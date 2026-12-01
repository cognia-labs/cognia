//! Durable encrypted ingress spool for Marketplace integrations.
//!
//! Delivery metadata lives beside the workflow run mirror in SQLite. Raw bodies
//! are stored through `cognia-secrets`, whose single-keychain store encrypts
//! values with AES-256-GCM. A delivery is removed only after the renderer
//! normalizes and persists its canonical event envelope.

use std::path::PathBuf;

use cognia_secrets::keyring_secrets;
use once_cell::sync::OnceCell;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const SECRET_NAMESPACE: &str = "integration-ingress-spool";
const MAX_QUEUED_DELIVERIES: i64 = 10_000;

#[derive(Debug, thiserror::Error)]
pub enum SpoolError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("secret store: {0}")]
    Secret(String),
    #[error("serde_json: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("integration ingress spool is full")]
    Full,
    #[error("integration ingress spool body is unavailable")]
    Corrupt,
    #[error("integration ingress route was removed")]
    RouteRetired,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpoolDelivery {
    pub route_id: String,
    pub delivery_id: String,
    pub event_type: Option<String>,
    pub headers: std::collections::BTreeMap<String, String>,
    pub body: String,
    pub received_at: String,
    pub attempts: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpoolDeadLetter {
    pub route_id: String,
    pub delivery_id: String,
    pub event_type: Option<String>,
    pub received_at: String,
    pub attempts: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnqueueOutcome {
    Inserted,
    Duplicate,
}

pub struct IntegrationSpool {
    path: Option<PathBuf>,
    conn: OnceCell<Mutex<Connection>>,
}

impl IntegrationSpool {
    pub fn open(path: PathBuf) -> Self {
        Self {
            path: Some(path),
            conn: OnceCell::new(),
        }
    }

    pub fn open_in_memory() -> Self {
        let conn = cognia_core::sqlite::open_in_memory_configured(
            cognia_core::sqlite::SqliteOpenProfile::DurableFull,
        )
        .expect("integration spool memory db");
        init_schema(&conn).expect("integration spool schema");
        let cell = OnceCell::new();
        let _ = cell.set(Mutex::new(conn));
        Self {
            path: None,
            conn: cell,
        }
    }

    fn conn(&self) -> Result<&Mutex<Connection>, SpoolError> {
        self.conn.get_or_try_init(|| {
            let path = self.path.clone().ok_or_else(|| {
                SpoolError::Secret("integration spool path is unavailable".into())
            })?;
            let conn = cognia_core::sqlite::open_configured(
                &path,
                cognia_core::sqlite::SqliteOpenProfile::DurableFull,
            )?;
            init_schema(&conn)?;
            Ok(Mutex::new(conn))
        })
    }

    /// Checkpoint and truncate the WAL file if the connection has been opened.
    pub fn checkpoint_truncate(&self) -> Result<(), SpoolError> {
        if let Some(mutex) = self.conn.get() {
            let conn = mutex.lock();
            cognia_core::sqlite::checkpoint_truncate(&conn)?;
        }
        Ok(())
    }

    pub fn enqueue(&self, delivery: &SpoolDelivery) -> Result<EnqueueOutcome, SpoolError> {
        let headers_json = serde_json::to_string(&delivery.headers)?;
        let secret_key = secret_key(&delivery.route_id, &delivery.delivery_id);

        // Phase 1: fast pre-check before touching the OS keyring so we avoid
        // keyring I/O on retired routes, duplicates, or a full queue.
        {
            let conn = self.conn()?.lock();
            let retired: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM integration_ingress_retired_routes WHERE route_id = ?1)",
                params![delivery.route_id],
                |row| row.get(0),
            )?;
            if retired {
                return Err(SpoolError::RouteRetired);
            }
            let duplicate: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM integration_ingress_spool WHERE route_id = ?1 AND delivery_id = ?2",
                    params![delivery.route_id, delivery.delivery_id],
                    |row| row.get(0),
                )
                .optional()?;
            if duplicate.is_some() {
                return Ok(EnqueueOutcome::Duplicate);
            }
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM integration_ingress_spool WHERE status != 'deadlettered'",
                [],
                |row| row.get(0),
            )?;
            if count >= MAX_QUEUED_DELIVERIES {
                return Err(SpoolError::Full);
            }
        }

        // Phase 2: persist the encrypted body in the OS keyring OUTSIDE the
        // SQLite mutex/transaction so keyring latency never blocks SQLite.
        keyring_secrets::set(SECRET_NAMESPACE, &secret_key, &delivery.body)
            .map_err(SpoolError::Secret)?;

        // Phase 3: serialize the authoritative check + insert with purge_route
        // across connections/processes under an IMMEDIATE transaction.
        let outcome = (|| -> Result<EnqueueOutcome, (SpoolError, bool)> {
            let mut connection = self.conn().map_err(|e| (e, true))?.lock();
            let tx = connection
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|e| (SpoolError::from(e), true))?;
            let retired: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM integration_ingress_retired_routes WHERE route_id = ?1)",
                    params![delivery.route_id],
                    |row| row.get(0),
                )
                .map_err(|e| (SpoolError::from(e), true))?;
            if retired {
                return Err((SpoolError::RouteRetired, true));
            }
            let duplicate: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM integration_ingress_spool WHERE route_id = ?1 AND delivery_id = ?2",
                    params![delivery.route_id, delivery.delivery_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| (SpoolError::from(e), true))?;
            if duplicate.is_some() {
                return Ok(EnqueueOutcome::Duplicate);
            }
            let count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM integration_ingress_spool WHERE status != 'deadlettered'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| (SpoolError::from(e), true))?;
            if count >= MAX_QUEUED_DELIVERIES {
                return Err((SpoolError::Full, true));
            }
            tx.execute(
                r#"
                INSERT INTO integration_ingress_spool
                    (route_id, delivery_id, event_type, headers_json, secret_key,
                     received_at, status, attempts, next_attempt_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued', 0, NULL)
                "#,
                params![
                    delivery.route_id,
                    delivery.delivery_id,
                    delivery.event_type,
                    headers_json,
                    secret_key,
                    delivery.received_at,
                ],
            )
            .map_err(|e| (SpoolError::from(e), true))?;
            tx.commit().map_err(|e| (SpoolError::from(e), true))?;
            Ok(EnqueueOutcome::Inserted)
        })();

        match outcome {
            Ok(result) => Ok(result),
            Err((error, should_clear_secret)) => {
                if should_clear_secret {
                    let _ = keyring_secrets::clear(SECRET_NAMESPACE, &secret_key);
                }
                Err(error)
            }
        }
    }

    pub fn pending(&self, limit: usize) -> Result<Vec<SpoolDelivery>, SpoolError> {
        // Read candidate metadata under the SQLite lock, then drop the lock
        // before calling the OS keyring per delivery.
        let candidates = {
            let conn = self.conn()?.lock();
            let mut statement = conn.prepare(
                r#"
                SELECT route_id, delivery_id, event_type, headers_json, secret_key,
                       received_at, attempts
                FROM integration_ingress_spool
                WHERE status IN ('queued', 'retry_wait')
                  AND (next_attempt_at IS NULL OR next_attempt_at <= ?1)
                ORDER BY received_at ASC
                LIMIT ?2
                "#,
            )?;
            let now = chrono::Utc::now().timestamp_millis();
            let rows = statement.query_map(params![now, limit as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, u8>(6)?,
                ))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };

        let mut deliveries = Vec::new();
        for (route_id, delivery_id, event_type, headers_json, secret_key, received_at, attempts) in
            candidates
        {
            let Some(body) =
                keyring_secrets::get(SECRET_NAMESPACE, &secret_key).map_err(SpoolError::Secret)?
            else {
                continue;
            };
            deliveries.push(SpoolDelivery {
                route_id,
                delivery_id,
                event_type,
                headers: serde_json::from_str(&headers_json)?,
                body,
                received_at,
                attempts,
            });
        }
        Ok(deliveries)
    }

    pub fn ack(&self, route_id: &str, delivery_id: &str) -> Result<(), SpoolError> {
        let secret_key: Option<String> = {
            let mut conn = self.conn()?.lock();
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let key = tx
                .query_row(
                    "SELECT secret_key FROM integration_ingress_spool WHERE route_id = ?1 AND delivery_id = ?2",
                    params![route_id, delivery_id],
                    |row| row.get(0),
                )
                .optional()?;
            tx.execute(
                "DELETE FROM integration_ingress_spool WHERE route_id = ?1 AND delivery_id = ?2",
                params![route_id, delivery_id],
            )?;
            tx.commit()?;
            key
        };
        if let Some(secret_key) = secret_key {
            keyring_secrets::clear(SECRET_NAMESPACE, &secret_key).map_err(SpoolError::Secret)?;
        }
        Ok(())
    }

    /// Terminal route removal includes every pending delivery and dead letter.
    /// Clear each encrypted body before its row so failed secret deletion keeps
    /// a durable retry handle. Independent rows are still attempted on failure.
    pub fn purge_route(&self, route_id: &str) -> Result<usize, SpoolError> {
        // Phase 1: retire the route and snapshot its delivery rows atomically,
        // then drop the SQLite lock before calling the OS keyring.
        let rows = {
            let mut conn = self.conn()?.lock();
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            // A webhook handler may already hold a cloned route when unregister
            // runs. Its late enqueue must fail, including after a Host restart.
            tx.execute(
                "INSERT OR IGNORE INTO integration_ingress_retired_routes(route_id) VALUES (?1)",
                params![route_id],
            )?;
            let rows = {
                let mut statement = tx.prepare(
                    "SELECT delivery_id, secret_key FROM integration_ingress_spool WHERE route_id = ?1",
                )?;
                let mapped = statement.query_map(params![route_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?;
                mapped.collect::<Result<Vec<_>, _>>()?
            };
            tx.commit()?;
            rows
        };

        // Phase 2: clear secrets outside SQLite.
        let mut cleared_ids = Vec::with_capacity(rows.len());
        let mut failed = false;
        for (delivery_id, secret_key) in rows {
            if keyring_secrets::clear(SECRET_NAMESPACE, &secret_key).is_err() {
                failed = true;
                continue;
            }
            cleared_ids.push(delivery_id);
        }

        // Phase 3: batch-delete cleared rows in a single SQLite transaction.
        let mut purged = 0;
        if !cleared_ids.is_empty() {
            let mut conn = self.conn()?.lock();
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            for delivery_id in &cleared_ids {
                match tx.execute(
                    "DELETE FROM integration_ingress_spool WHERE route_id = ?1 AND delivery_id = ?2",
                    params![route_id, delivery_id],
                ) {
                    Ok(count) => purged += count,
                    Err(_) => failed = true,
                }
            }
            tx.commit()?;
        }

        if failed {
            // Never include vendor payloads or secret-store error text.
            return Err(SpoolError::Secret("route purge incomplete".into()));
        }
        Ok(purged)
    }

    pub fn nack(&self, route_id: &str, delivery_id: &str) -> Result<(), SpoolError> {
        let conn = self.conn()?.lock();
        let attempts: Option<u8> = conn
            .query_row(
                "SELECT attempts FROM integration_ingress_spool WHERE route_id = ?1 AND delivery_id = ?2",
                params![route_id, delivery_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(attempts) = attempts else {
            return Ok(());
        };
        let next_attempt = attempts.saturating_add(1);
        let status = if next_attempt >= 5 {
            "deadlettered"
        } else {
            "retry_wait"
        };
        let delay_ms = 1_000_i64 * 2_i64.pow(next_attempt.saturating_sub(1) as u32);
        conn.execute(
            r#"
            UPDATE integration_ingress_spool
            SET attempts = ?3, status = ?4, next_attempt_at = ?5
            WHERE route_id = ?1 AND delivery_id = ?2
            "#,
            params![
                route_id,
                delivery_id,
                next_attempt,
                status,
                chrono::Utc::now().timestamp_millis() + delay_ms,
            ],
        )?;
        Ok(())
    }

    pub fn deadletters(&self, limit: usize) -> Result<Vec<SpoolDeadLetter>, SpoolError> {
        let conn = self.conn()?.lock();
        let mut statement = conn.prepare(
            r#"
            SELECT route_id, delivery_id, event_type, received_at, attempts
            FROM integration_ingress_spool
            WHERE status = 'deadlettered'
            ORDER BY received_at DESC
            LIMIT ?1
            "#,
        )?;
        let rows = statement.query_map(params![limit as i64], |row| {
            Ok(SpoolDeadLetter {
                route_id: row.get(0)?,
                delivery_id: row.get(1)?,
                event_type: row.get(2)?,
                received_at: row.get(3)?,
                attempts: row.get(4)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn deadletter(
        &self,
        route_id: &str,
        delivery_id: &str,
    ) -> Result<Option<SpoolDelivery>, SpoolError> {
        let conn = self.conn()?.lock();
        let row = conn
            .query_row(
                r#"
                SELECT event_type, headers_json, secret_key, received_at, attempts
                FROM integration_ingress_spool
                WHERE route_id = ?1 AND delivery_id = ?2 AND status = 'deadlettered'
                "#,
                params![route_id, delivery_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, u8>(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((event_type, headers_json, secret_key, received_at, attempts)) = row else {
            return Ok(None);
        };
        let Some(body) =
            keyring_secrets::get(SECRET_NAMESPACE, &secret_key).map_err(SpoolError::Secret)?
        else {
            return Ok(None);
        };
        Ok(Some(SpoolDelivery {
            route_id: route_id.to_string(),
            delivery_id: delivery_id.to_string(),
            event_type,
            headers: serde_json::from_str(&headers_json)?,
            body,
            received_at,
            attempts,
        }))
    }

    pub fn requeue(&self, route_id: &str, delivery_id: &str) -> Result<bool, SpoolError> {
        let secret_key = {
            let conn = self.conn()?.lock();
            conn.query_row(
                r#"
                SELECT secret_key FROM integration_ingress_spool
                WHERE route_id = ?1 AND delivery_id = ?2 AND status = 'deadlettered'
                "#,
                params![route_id, delivery_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        };
        let Some(secret_key) = secret_key else {
            return Ok(false);
        };
        if keyring_secrets::get(SECRET_NAMESPACE, &secret_key)
            .map_err(SpoolError::Secret)?
            .is_none()
        {
            return Err(SpoolError::Corrupt);
        }
        let conn = self.conn()?.lock();
        let changed = conn.execute(
            r#"
            UPDATE integration_ingress_spool
            SET status = 'queued', attempts = 0, next_attempt_at = NULL
            WHERE route_id = ?1 AND delivery_id = ?2 AND status = 'deadlettered'
            "#,
            params![route_id, delivery_id],
        )?;
        Ok(changed > 0)
    }
}

fn init_schema(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        r#"
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS integration_ingress_spool (
            route_id       TEXT NOT NULL,
            delivery_id    TEXT NOT NULL,
            event_type     TEXT,
            headers_json   TEXT NOT NULL,
            secret_key     TEXT NOT NULL,
            received_at    TEXT NOT NULL,
            status         TEXT NOT NULL,
            attempts       INTEGER NOT NULL,
            next_attempt_at INTEGER,
            PRIMARY KEY (route_id, delivery_id)
        );
        CREATE INDEX IF NOT EXISTS idx_integration_spool_status
            ON integration_ingress_spool(status, next_attempt_at);
        CREATE TABLE IF NOT EXISTS integration_ingress_retired_routes (
            route_id TEXT PRIMARY KEY NOT NULL
        );
        "#,
    )
}

fn secret_key(route_id: &str, delivery_id: &str) -> String {
    let digest = Sha256::digest(format!("{route_id}\0{delivery_id}").as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn delivery() -> SpoolDelivery {
        SpoolDelivery {
            route_id: "route-1".into(),
            delivery_id: "delivery-1".into(),
            event_type: Some("issue.created".into()),
            headers: BTreeMap::from([("x-delivery-id".into(), "delivery-1".into())]),
            body: r#"{"id":"1"}"#.into(),
            received_at: "2026-07-28T00:00:00.000Z".into(),
            attempts: 0,
        }
    }

    #[test]
    fn purge_route_removes_all_pending_and_deadletters_and_preserves_other_routes() {
        let spool = IntegrationSpool::open_in_memory();
        for index in 0..503 {
            let mut row = delivery();
            row.route_id = "purged-route".into();
            row.delivery_id = format!("delivery-{index}");
            spool.enqueue(&row).unwrap();
            if index != 0 {
                for _ in 0..5 {
                    spool.nack(&row.route_id, &row.delivery_id).unwrap();
                }
            }
        }
        let mut other = delivery();
        other.route_id = "kept-route".into();
        spool.enqueue(&other).unwrap();
        assert_eq!(spool.purge_route("purged-route").unwrap(), 503);
        assert_eq!(spool.purge_route("purged-route").unwrap(), 0);
        let mut late = delivery();
        late.route_id = "purged-route".into();
        assert!(matches!(
            spool.enqueue(&late),
            Err(SpoolError::RouteRetired)
        ));
        assert!(spool.deadletters(1000).unwrap().is_empty());
        assert_eq!(spool.pending(10).unwrap().len(), 1);
        for index in 0..503 {
            assert!(keyring_secrets::get(
                SECRET_NAMESPACE,
                &secret_key("purged-route", &format!("delivery-{index}"))
            )
            .unwrap()
            .is_none());
        }
        assert!(keyring_secrets::get(
            SECRET_NAMESPACE,
            &secret_key("kept-route", &other.delivery_id)
        )
        .unwrap()
        .is_some());
    }

    #[test]
    fn terminal_route_fence_survives_spool_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("spool.sqlite");
        let mut row = delivery();
        row.route_id = "retired-after-restart".into();
        {
            let spool = IntegrationSpool::open(path.clone());
            spool.enqueue(&row).unwrap();
            assert_eq!(spool.purge_route(&row.route_id).unwrap(), 1);
        }
        let reopened = IntegrationSpool::open(path);
        assert!(matches!(
            reopened.enqueue(&row),
            Err(SpoolError::RouteRetired)
        ));
        assert_eq!(reopened.purge_route(&row.route_id).unwrap(), 0);
        assert!(reopened.pending(10).unwrap().is_empty());
    }

    #[test]
    fn encrypts_deduplicates_retries_and_acknowledges_deliveries() {
        let spool = IntegrationSpool::open_in_memory();
        assert_eq!(
            spool.enqueue(&delivery()).unwrap(),
            EnqueueOutcome::Inserted
        );
        assert_eq!(
            spool.enqueue(&delivery()).unwrap(),
            EnqueueOutcome::Duplicate
        );
        assert_eq!(spool.pending(10).unwrap()[0].body, r#"{"id":"1"}"#);
        spool.nack("route-1", "delivery-1").unwrap();
        assert!(spool.pending(10).unwrap().is_empty());
        spool.ack("route-1", "delivery-1").unwrap();
        assert!(spool.pending(10).unwrap().is_empty());
    }

    #[test]
    fn lists_details_and_requeues_deadletters() {
        let spool = IntegrationSpool::open_in_memory();
        let mut deadletter = delivery();
        deadletter.route_id = "route-deadletter".into();
        deadletter.delivery_id = "delivery-deadletter".into();
        spool.enqueue(&deadletter).unwrap();
        for _ in 0..5 {
            spool
                .nack("route-deadletter", "delivery-deadletter")
                .unwrap();
        }

        assert_eq!(
            spool.deadletters(10).unwrap(),
            vec![SpoolDeadLetter {
                route_id: "route-deadletter".into(),
                delivery_id: "delivery-deadletter".into(),
                event_type: Some("issue.created".into()),
                received_at: "2026-07-28T00:00:00.000Z".into(),
                attempts: 5,
            }]
        );
        let detail = spool
            .deadletter("route-deadletter", "delivery-deadletter")
            .unwrap()
            .expect("detail");
        assert_eq!(detail.body, r#"{"id":"1"}"#);
        assert_eq!(
            detail.headers.get("x-delivery-id").map(String::as_str),
            Some("delivery-1")
        );
        assert!(spool
            .requeue("route-deadletter", "delivery-deadletter")
            .unwrap());
        assert!(spool.deadletters(10).unwrap().is_empty());
        assert_eq!(spool.pending(10).unwrap().len(), 1);
        assert!(!spool.requeue("route-1", "missing").unwrap());
    }

    #[test]
    fn refuses_to_requeue_when_encrypted_body_is_missing() {
        let spool = IntegrationSpool::open_in_memory();
        let mut row = delivery();
        row.route_id = "route-corrupt".into();
        row.delivery_id = "delivery-corrupt".into();
        spool.enqueue(&row).unwrap();
        for _ in 0..5 {
            spool.nack(&row.route_id, &row.delivery_id).unwrap();
        }
        keyring_secrets::clear(
            SECRET_NAMESPACE,
            &secret_key(&row.route_id, &row.delivery_id),
        )
        .unwrap();

        assert!(matches!(
            spool.requeue(&row.route_id, &row.delivery_id),
            Err(SpoolError::Corrupt)
        ));
        assert_eq!(spool.deadletters(10).unwrap().len(), 1);
    }

    #[test]
    fn file_store_uses_durable_wal_pragmas() {
        let dir = tempfile::tempdir().unwrap();
        let spool = IntegrationSpool::open(dir.path().join("integration-spool.sqlite"));
        let conn = spool.conn().unwrap().lock();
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
        assert_eq!(synchronous, 2);
        assert!(busy_timeout >= 5_000);
        assert_eq!(foreign_keys, 1);
        drop(conn);
        spool.checkpoint_truncate().unwrap();
    }
}

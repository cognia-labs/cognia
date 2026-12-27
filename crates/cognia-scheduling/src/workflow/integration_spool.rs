//! Durable encrypted ingress spool for Marketplace integrations.
//!
//! Delivery metadata lives beside the workflow run mirror in SQLite. Raw bodies
//! are stored through `cognia-secrets`, whose single-keychain store encrypts
//! values with AES-256-GCM. A delivery is removed only after the renderer
//! normalizes and persists its canonical event envelope.
//!
//! A row is `queued` or `retry_wait` while it waits, `claimed` while one reader
//! holds it, and `deadlettered` once it is set aside for a person.
//! `next_attempt_at` is when a row that is not a dead letter may be claimed
//! (again); a claim sets it to its own end, so a reader that dies gives the row
//! back by itself. On a dead letter the column holds the time it was set aside.

use std::path::PathBuf;

use cognia_problem::paging::{Page, PageRequest, PagingError};
use cognia_secrets::keyring_secrets;
use once_cell::sync::OnceCell;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const SECRET_NAMESPACE: &str = "integration-ingress-spool";
const MAX_QUEUED_DELIVERIES: i64 = 10_000;
/// Failed attempts before a delivery is set aside as a dead letter.
const MAX_ATTEMPTS: u8 = 5;
/// How long one reader holds the deliveries it claimed.
const CLAIM_LEASE_MS: i64 = 5 * 60 * 1_000;
/// Wait before a delivery that was handed back unprocessed is offered again.
const RELEASE_DELAY_MS: i64 = 60 * 1_000;
/// The kept window of dead letters. The integrations page states both numbers
/// (`integrations.json`, `subscriptions.deadLetterRetention`).
const DEAD_LETTER_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1_000;
const MAX_DEAD_LETTERS_PER_ROUTE: i64 = 1_000;
/// Dead letters removed per call, so one claim never deletes a whole backlog.
const PRUNE_BATCH: usize = 200;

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
    #[error("{0}")]
    Paging(#[from] PagingError),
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

/// A delivery held by one reader. Only this token settles it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedDelivery {
    #[serde(flatten)]
    pub delivery: SpoolDelivery,
    pub claim_token: String,
    /// Epoch milliseconds. After this another reader may claim the delivery.
    pub claim_expires_at: i64,
}

/// Why a delivery was set aside.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DeadLetterReason {
    /// Every attempt to handle it failed.
    AttemptsExhausted,
    /// The stored body is gone, so there is nothing left to handle. The sender
    /// can still deliver it again.
    BodyMissing,
}

impl DeadLetterReason {
    fn column(self) -> &'static str {
        match self {
            Self::AttemptsExhausted => "attempts_exhausted",
            Self::BodyMissing => "body_missing",
        }
    }

    fn from_column(value: &str) -> Self {
        if value == Self::BodyMissing.column() {
            Self::BodyMissing
        } else {
            Self::AttemptsExhausted
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpoolDeadLetter {
    pub route_id: String,
    pub delivery_id: String,
    pub event_type: Option<String>,
    pub received_at: String,
    pub attempts: u8,
    pub reason: DeadLetterReason,
    /// Epoch milliseconds: when it was set aside, and when it is deleted.
    pub failed_at: i64,
    pub expires_at: i64,
}

/// One page of a route's dead letters, newest first, with the size of both of
/// the route's lists.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpoolDeadLetterPage {
    #[serde(flatten)]
    pub page: Page<SpoolDeadLetter>,
    /// Dead letters of the route, on every page.
    pub total: i64,
    /// Deliveries of the route that still wait or are being handled.
    pub waiting: i64,
}

/// What asking for a dead letter to be tried again did.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RequeueOutcome {
    Requeued,
    NotFound,
    /// The queue has no free place. The dead letter stays as it was.
    QueueFull,
    BodyMissing,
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

    /// Store a verified delivery. One that is already here waits its turn and is
    /// a duplicate; one that was set aside is taken up again, because the sender
    /// delivering it once more is how a lost body comes back.
    pub fn enqueue(&self, delivery: &SpoolDelivery) -> Result<EnqueueOutcome, SpoolError> {
        let headers_json = serde_json::to_string(&delivery.headers)?;
        let secret_key = secret_key(&delivery.route_id, &delivery.delivery_id);

        // Phase 1: fast pre-check before touching the OS keyring so we avoid
        // keyring I/O on retired routes, duplicates, or a full queue.
        if admit(&*self.conn()?.lock(), delivery)? == Admission::Duplicate {
            return Ok(EnqueueOutcome::Duplicate);
        }

        // Phase 2: persist the encrypted body in the OS keyring OUTSIDE the
        // SQLite mutex/transaction so keyring latency never blocks SQLite.
        keyring_secrets::set(SECRET_NAMESPACE, &secret_key, &delivery.body)
            .map_err(SpoolError::Secret)?;

        // Phase 3: serialize the authoritative check + insert with purge_route
        // across connections/processes under an IMMEDIATE transaction.
        let outcome = self.insert_admitted(delivery, &headers_json, &secret_key);
        if outcome.is_err() && !self.holds(delivery).unwrap_or(true) {
            // Only a body no row names may go: a concurrent delivery of the same
            // id, or the dead letter this one would have revived, still needs it.
            let _ = keyring_secrets::clear(SECRET_NAMESPACE, &secret_key);
        }
        outcome
    }

    fn insert_admitted(
        &self,
        delivery: &SpoolDelivery,
        headers_json: &str,
        secret_key: &str,
    ) -> Result<EnqueueOutcome, SpoolError> {
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if admit(&tx, delivery)? == Admission::Duplicate {
            return Ok(EnqueueOutcome::Duplicate);
        }
        tx.execute(
            r#"
            INSERT OR REPLACE INTO integration_ingress_spool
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
        )?;
        tx.commit()?;
        Ok(EnqueueOutcome::Inserted)
    }

    fn holds(&self, delivery: &SpoolDelivery) -> Result<bool, SpoolError> {
        Ok(self.conn()?.lock().query_row(
            "SELECT EXISTS(SELECT 1 FROM integration_ingress_spool WHERE route_id = ?1 AND delivery_id = ?2)",
            params![delivery.route_id, delivery.delivery_id],
            |row| row.get(0),
        )?)
    }

    /// Take up to `limit` due deliveries of `route_ids` for one reader.
    ///
    /// The rows are claimed and stay out of every other reader's sight until
    /// they are settled with their token or the claim ends. A claim that ends
    /// charges no attempt: only [`Self::nack`] by its holder does.
    ///
    /// Routes that are not named are left alone, so a paused account or a
    /// plugin that is not loaded keeps its backlog and its attempts. The named
    /// ones share the page one delivery at a time, so a busy route cannot fill
    /// it alone.
    ///
    /// A delivery whose body no longer exists is set aside and does not count
    /// towards the page. When the secret store itself cannot be read, nothing is
    /// known about any body: the rows go back as they were and this fails.
    pub fn claim(
        &self,
        route_ids: &[String],
        limit: usize,
    ) -> Result<Vec<ClaimedDelivery>, SpoolError> {
        self.prune_dead_letters(None);
        let mut deliveries = Vec::new();
        while deliveries.len() < limit {
            let rows = self.claim_rows(route_ids, limit - deliveries.len())?;
            if rows.is_empty() {
                break;
            }
            for (index, row) in rows.iter().enumerate() {
                match keyring_secrets::get(SECRET_NAMESPACE, &row.secret_key) {
                    Ok(Some(body)) => deliveries.push(row.with_body(body)?),
                    Ok(None) => self.set_aside(row, DeadLetterReason::BodyMissing)?,
                    Err(error) => {
                        self.unclaim(&rows[index..])?;
                        if deliveries.is_empty() {
                            return Err(SpoolError::Secret(error));
                        }
                        return Ok(deliveries);
                    }
                }
            }
        }
        Ok(deliveries)
    }

    fn claim_rows(&self, route_ids: &[String], limit: usize) -> Result<Vec<Row>, SpoolError> {
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let now = now_ms();
        let mut due: Vec<(usize, Row)> = Vec::new();
        {
            let mut statement = tx.prepare_cached(
                r#"
                SELECT route_id, delivery_id, event_type, headers_json, secret_key,
                       received_at, attempts, next_attempt_at
                FROM integration_ingress_spool
                WHERE route_id = ?1 AND status != 'deadlettered'
                  AND (next_attempt_at IS NULL OR next_attempt_at <= ?2)
                ORDER BY received_at, delivery_id
                LIMIT ?3
                "#,
            )?;
            for route_id in route_ids.iter().collect::<std::collections::BTreeSet<_>>() {
                let rows = statement
                    .query_map(params![route_id, now, limit as i64], Row::read)?
                    .collect::<Result<Vec<_>, _>>()?;
                due.extend(rows.into_iter().enumerate());
            }
        }
        // First every route's oldest delivery, then every route's second, and so on.
        due.sort_by(|(left_turn, left), (right_turn, right)| {
            (left_turn, &left.received_at, &left.route_id).cmp(&(
                right_turn,
                &right.received_at,
                &right.route_id,
            ))
        });
        due.truncate(limit);
        let claim_token = uuid::Uuid::new_v4().to_string();
        let claim_expires_at = now + CLAIM_LEASE_MS;
        let mut rows = Vec::with_capacity(due.len());
        for (_, mut row) in due {
            tx.execute(
                r#"
                UPDATE integration_ingress_spool
                SET status = 'claimed', claim_token = ?3, next_attempt_at = ?4
                WHERE route_id = ?1 AND delivery_id = ?2
                "#,
                params![row.route_id, row.delivery_id, claim_token, claim_expires_at],
            )?;
            row.claim_token = claim_token.clone();
            row.claim_expires_at = claim_expires_at;
            rows.push(row);
        }
        tx.commit()?;
        Ok(rows)
    }

    /// Give claimed rows back exactly as they were before the claim.
    fn unclaim(&self, rows: &[Row]) -> Result<(), SpoolError> {
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        for row in rows {
            tx.execute(
                r#"
                UPDATE integration_ingress_spool
                SET status = 'retry_wait', claim_token = NULL, next_attempt_at = ?4
                WHERE route_id = ?1 AND delivery_id = ?2 AND claim_token = ?3
                "#,
                params![
                    row.route_id,
                    row.delivery_id,
                    row.claim_token,
                    row.next_attempt_at
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    fn set_aside(&self, row: &Row, reason: DeadLetterReason) -> Result<(), SpoolError> {
        self.conn()?.lock().execute(
            r#"
            UPDATE integration_ingress_spool
            SET status = 'deadlettered', dead_reason = ?4, next_attempt_at = ?5, claim_token = NULL
            WHERE route_id = ?1 AND delivery_id = ?2 AND claim_token = ?3
            "#,
            params![
                row.route_id,
                row.delivery_id,
                row.claim_token,
                reason.column(),
                now_ms()
            ],
        )?;
        self.prune_dead_letters(Some(&row.route_id));
        Ok(())
    }

    /// Remove a handled delivery. `false` when `claim_token` is no longer the
    /// delivery's current claim; nothing changes then.
    pub fn ack(
        &self,
        route_id: &str,
        delivery_id: &str,
        claim_token: &str,
    ) -> Result<bool, SpoolError> {
        let secret_key: Option<String> = self
            .conn()?
            .lock()
            .query_row(
                r#"
                DELETE FROM integration_ingress_spool
                WHERE route_id = ?1 AND delivery_id = ?2 AND claim_token = ?3
                RETURNING secret_key
                "#,
                params![route_id, delivery_id, claim_token],
                |row| row.get(0),
            )
            .optional()?;
        let Some(secret_key) = secret_key else {
            return Ok(false);
        };
        keyring_secrets::clear(SECRET_NAMESPACE, &secret_key).map_err(SpoolError::Secret)?;
        Ok(true)
    }

    /// Give a delivery back. `release` means it was never tried, so no attempt
    /// is charged; otherwise it waits out its backoff, or is set aside once the
    /// attempts are used up. `false` as for [`Self::ack`].
    pub fn nack(
        &self,
        route_id: &str,
        delivery_id: &str,
        claim_token: &str,
        release: bool,
    ) -> Result<bool, SpoolError> {
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let attempts: Option<u8> = tx
            .query_row(
                "SELECT attempts FROM integration_ingress_spool
                 WHERE route_id = ?1 AND delivery_id = ?2 AND claim_token = ?3",
                params![route_id, delivery_id, claim_token],
                |row| row.get(0),
            )
            .optional()?;
        let Some(attempts) = attempts else {
            return Ok(false);
        };
        let now = now_ms();
        let (status, attempts, next_attempt_at) = if release {
            ("retry_wait", attempts, now + RELEASE_DELAY_MS)
        } else {
            let attempts = attempts.saturating_add(1);
            if attempts >= MAX_ATTEMPTS {
                ("deadlettered", attempts, now)
            } else {
                let delay = 1_000_i64 * 2_i64.pow(u32::from(attempts - 1));
                ("retry_wait", attempts, now + delay)
            }
        };
        tx.execute(
            r#"
            UPDATE integration_ingress_spool
            SET attempts = ?3, status = ?4, next_attempt_at = ?5, claim_token = NULL,
                dead_reason = ?6
            WHERE route_id = ?1 AND delivery_id = ?2
            "#,
            params![
                route_id,
                delivery_id,
                attempts,
                status,
                next_attempt_at,
                DeadLetterReason::AttemptsExhausted.column(),
            ],
        )?;
        tx.commit()?;
        drop(conn);
        if status == "deadlettered" {
            self.prune_dead_letters(Some(route_id));
        }
        Ok(true)
    }

    /// Terminal route removal includes every waiting delivery and dead letter.
    /// Batches are independent, so one that fails does not keep the others.
    pub fn purge_route(&self, route_id: &str) -> Result<usize, SpoolError> {
        // Retire the route and snapshot its delivery rows atomically, then drop
        // the SQLite lock before calling the OS keyring.
        let rows = {
            let mut conn = self.conn()?.lock();
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            // A webhook handler may already hold a cloned route when unregister
            // runs. Its late enqueue must fail, including after a Host restart.
            tx.execute(
                "INSERT OR IGNORE INTO integration_ingress_retired_routes(route_id) VALUES (?1)",
                params![route_id],
            )?;
            let rows = tx
                .prepare(
                    "SELECT route_id, delivery_id, secret_key FROM integration_ingress_spool
                     WHERE route_id = ?1",
                )?
                .query_map(params![route_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?
                .collect::<Result<Vec<(String, String, String)>, _>>()?;
            tx.commit()?;
            rows
        };
        let mut purged = 0;
        let mut failed = false;
        for batch in rows.chunks(PRUNE_BATCH) {
            match self.delete_rows(batch, "1 = 1") {
                Ok(count) => purged += count,
                Err(_) => failed = true,
            }
        }
        if failed {
            // Never include vendor payloads or secret-store error text.
            return Err(SpoolError::Secret("route purge incomplete".into()));
        }
        Ok(purged)
    }

    /// One page of a route's dead letters, the one set aside last first. The
    /// cursor names the last row by time and id, so rows added or removed while
    /// a person walks the pages neither repeat nor hide another row.
    pub fn deadletters(
        &self,
        route_id: &str,
        request: &PageRequest,
    ) -> Result<SpoolDeadLetterPage, SpoolError> {
        let after = request
            .cursor()?
            .map(|cursor| parse_cursor(&cursor))
            .transpose()?;
        let (failed_at, delivery_id) = after.unwrap_or((i64::MAX, String::new()));
        let page_size = request.page_size_or(DEAD_LETTER_PAGE_SIZE) as usize;
        let conn = self.conn()?.lock();
        let count = |sql: &str| conn.query_row(sql, params![route_id], |row| row.get::<_, i64>(0));
        let total = count(
            "SELECT COUNT(*) FROM integration_ingress_spool
             WHERE route_id = ?1 AND status = 'deadlettered'",
        )?;
        let waiting = count(
            "SELECT COUNT(*) FROM integration_ingress_spool
             WHERE route_id = ?1 AND status != 'deadlettered'",
        )?;
        let mut statement = conn.prepare_cached(DEAD_LETTER_PAGE_SQL)?;
        let mut items = statement
            .query_map(
                params![route_id, failed_at, delivery_id, page_size as i64 + 1],
                |row| {
                    let failed_at: i64 = row.get(4)?;
                    Ok(SpoolDeadLetter {
                        route_id: route_id.to_string(),
                        delivery_id: row.get(0)?,
                        event_type: row.get(1)?,
                        received_at: row.get(2)?,
                        attempts: row.get(3)?,
                        reason: DeadLetterReason::from_column(&row.get::<_, String>(5)?),
                        failed_at,
                        expires_at: failed_at + DEAD_LETTER_RETENTION_MS,
                    })
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let more = items.len() > page_size;
        items.truncate(page_size);
        let next = items
            .last()
            .filter(|_| more)
            .map(|last| format!("{}:{}", last.failed_at, last.delivery_id));
        Ok(SpoolDeadLetterPage {
            page: Page::from_cursor(items, next),
            total,
            waiting,
        })
    }

    /// Delete dead letters outside their kept window, a batch at a time: the ones
    /// past the age limit, or `route_id`'s oldest beyond the number a route may
    /// keep. A failure only delays the clean-up, so it never fails the caller.
    fn prune_dead_letters(&self, route_id: Option<&str>) {
        let expired = || -> Result<Vec<(String, String, String)>, SpoolError> {
            let conn = self.conn()?.lock();
            let read = |row: &rusqlite::Row<'_>| Ok((row.get(0)?, row.get(1)?, row.get(2)?));
            let batch = PRUNE_BATCH as i64;
            let rows = match route_id {
                None => conn
                    .prepare_cached(AGED_DEAD_LETTERS_SQL)?
                    .query_map(params![now_ms() - DEAD_LETTER_RETENTION_MS, batch], read)?
                    .collect::<Result<Vec<_>, _>>()?,
                Some(route_id) => conn
                    .prepare_cached(SURPLUS_DEAD_LETTERS_SQL)?
                    .query_map(params![route_id, batch, MAX_DEAD_LETTERS_PER_ROUTE], read)?
                    .collect::<Result<Vec<_>, _>>()?,
            };
            Ok(rows)
        };
        if let Err(error) =
            expired().and_then(|rows| self.delete_rows(&rows, "status = 'deadlettered'"))
        {
            log::warn!("integration ingress dead-letter clean-up failed: {error}");
        }
    }

    /// Delete `(route, delivery, secret key)` rows that still match `condition`.
    /// Bodies go before their rows: a row left behind is what a retry finds.
    fn delete_rows(
        &self,
        rows: &[(String, String, String)],
        condition: &str,
    ) -> Result<usize, SpoolError> {
        if rows.is_empty() {
            return Ok(0);
        }
        let keys: Vec<String> = rows.iter().map(|(_, _, key)| key.clone()).collect();
        keyring_secrets::clear_many(SECRET_NAMESPACE, &keys).map_err(SpoolError::Secret)?;
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut deleted = 0;
        {
            let mut statement = tx.prepare(&format!(
                "DELETE FROM integration_ingress_spool
                 WHERE route_id = ?1 AND delivery_id = ?2 AND {condition}"
            ))?;
            for (route_id, delivery_id, _) in rows {
                deleted += statement.execute(params![route_id, delivery_id])?;
            }
        }
        tx.commit()?;
        Ok(deleted)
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

    /// Put a dead letter back into the queue with all its attempts. It takes a
    /// place like a new delivery does; when there is none it stays where it is.
    pub fn requeue(&self, route_id: &str, delivery_id: &str) -> Result<RequeueOutcome, SpoolError> {
        const DEAD: &str = "SELECT secret_key FROM integration_ingress_spool
             WHERE route_id = ?1 AND delivery_id = ?2 AND status = 'deadlettered'";
        let find = |conn: &Connection| -> Result<Option<String>, SpoolError> {
            Ok(conn
                .query_row(DEAD, params![route_id, delivery_id], |row| row.get(0))
                .optional()?)
        };
        let Some(secret_key) = find(&*self.conn()?.lock())? else {
            return Ok(RequeueOutcome::NotFound);
        };
        let has_body = keyring_secrets::get(SECRET_NAMESPACE, &secret_key)
            .map_err(SpoolError::Secret)?
            .is_some();
        let mut conn = self.conn()?.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if find(&tx)?.is_none() {
            return Ok(RequeueOutcome::NotFound);
        }
        if !has_body {
            tx.execute(
                "UPDATE integration_ingress_spool SET dead_reason = ?3
                 WHERE route_id = ?1 AND delivery_id = ?2",
                params![
                    route_id,
                    delivery_id,
                    DeadLetterReason::BodyMissing.column()
                ],
            )?;
            tx.commit()?;
            return Ok(RequeueOutcome::BodyMissing);
        }
        if !has_free_place(&tx)? {
            return Ok(RequeueOutcome::QueueFull);
        }
        tx.execute(
            r#"
            UPDATE integration_ingress_spool
            SET status = 'queued', attempts = 0, next_attempt_at = NULL
            WHERE route_id = ?1 AND delivery_id = ?2
            "#,
            params![route_id, delivery_id],
        )?;
        tx.commit()?;
        Ok(RequeueOutcome::Requeued)
    }
}

const DEAD_LETTER_PAGE_SIZE: u32 = 100;

const DEAD_LETTER_PAGE_SQL: &str = r#"
    SELECT delivery_id, event_type, received_at, attempts, next_attempt_at, dead_reason
    FROM integration_ingress_spool
    WHERE route_id = ?1 AND status = 'deadlettered'
      AND (next_attempt_at, delivery_id) < (?2, ?3)
    ORDER BY next_attempt_at DESC, delivery_id DESC
    LIMIT ?4
"#;

const AGED_DEAD_LETTERS_SQL: &str = r#"
    SELECT route_id, delivery_id, secret_key FROM integration_ingress_spool
    WHERE status = 'deadlettered' AND next_attempt_at < ?1
    LIMIT ?2
"#;

const SURPLUS_DEAD_LETTERS_SQL: &str = r#"
    SELECT route_id, delivery_id, secret_key FROM integration_ingress_spool
    WHERE route_id = ?1 AND status = 'deadlettered'
    ORDER BY next_attempt_at DESC, delivery_id DESC
    LIMIT ?2 OFFSET ?3
"#;

fn parse_cursor(cursor: &str) -> Result<(i64, String), SpoolError> {
    cursor
        .split_once(':')
        .and_then(|(at, id)| Some((at.parse().ok()?, id.to_string())))
        .ok_or(SpoolError::Paging(PagingError::PageToken))
}

struct Row {
    route_id: String,
    delivery_id: String,
    event_type: Option<String>,
    headers_json: String,
    secret_key: String,
    received_at: String,
    attempts: u8,
    next_attempt_at: Option<i64>,
    claim_token: String,
    claim_expires_at: i64,
}

impl Row {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            route_id: row.get(0)?,
            delivery_id: row.get(1)?,
            event_type: row.get(2)?,
            headers_json: row.get(3)?,
            secret_key: row.get(4)?,
            received_at: row.get(5)?,
            attempts: row.get(6)?,
            next_attempt_at: row.get(7)?,
            claim_token: String::new(),
            claim_expires_at: 0,
        })
    }

    fn with_body(&self, body: String) -> Result<ClaimedDelivery, SpoolError> {
        Ok(ClaimedDelivery {
            delivery: SpoolDelivery {
                route_id: self.route_id.clone(),
                delivery_id: self.delivery_id.clone(),
                event_type: self.event_type.clone(),
                headers: serde_json::from_str(&self.headers_json)?,
                body,
                received_at: self.received_at.clone(),
                attempts: self.attempts,
            },
            claim_token: self.claim_token.clone(),
            claim_expires_at: self.claim_expires_at,
        })
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(PartialEq, Eq)]
enum Admission {
    Free,
    Duplicate,
}

/// Whether the queue takes this delivery: the route still exists, the delivery
/// is not already waiting, and there is a free place.
fn admit(conn: &Connection, delivery: &SpoolDelivery) -> Result<Admission, SpoolError> {
    let retired: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM integration_ingress_retired_routes WHERE route_id = ?1)",
        params![delivery.route_id],
        |row| row.get(0),
    )?;
    if retired {
        return Err(SpoolError::RouteRetired);
    }
    let waiting: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM integration_ingress_spool
                       WHERE route_id = ?1 AND delivery_id = ?2 AND status != 'deadlettered')",
        params![delivery.route_id, delivery.delivery_id],
        |row| row.get(0),
    )?;
    if waiting {
        return Ok(Admission::Duplicate);
    }
    if !has_free_place(conn)? {
        return Err(SpoolError::Full);
    }
    Ok(Admission::Free)
}

/// Every way into the active queue asks this inside its own write transaction,
/// so the limit holds whatever arrives at the same moment.
fn has_free_place(conn: &Connection) -> Result<bool, SpoolError> {
    let active: i64 = conn.query_row(
        "SELECT COUNT(*) FROM integration_ingress_spool WHERE status != 'deadlettered'",
        [],
        |row| row.get(0),
    )?;
    Ok(active < MAX_QUEUED_DELIVERIES)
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
            claim_token    TEXT,
            dead_reason    TEXT NOT NULL DEFAULT 'attempts_exhausted',
            PRIMARY KEY (route_id, delivery_id)
        );
        CREATE TABLE IF NOT EXISTS integration_ingress_retired_routes (
            route_id TEXT PRIMARY KEY NOT NULL
        );
        "#,
    )?;
    for (column, declaration) in [
        ("claim_token", "TEXT"),
        ("dead_reason", "TEXT NOT NULL DEFAULT 'attempts_exhausted'"),
    ] {
        let present: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('integration_ingress_spool') WHERE name = ?1)",
            params![column],
            |row| row.get(0),
        )?;
        if !present {
            conn.execute_batch(&format!(
                "ALTER TABLE integration_ingress_spool ADD COLUMN {column} {declaration}"
            ))?;
        }
    }
    // Partial indexes keep the active queue and the dead letters apart, so
    // neither the capacity count nor a claim walks over old failures. The full
    // index on `status` has to go for that: SQLite prefers it for the count.
    conn.execute_batch(
        r#"
        DROP INDEX IF EXISTS idx_integration_spool_status;
        CREATE INDEX IF NOT EXISTS idx_integration_spool_active
            ON integration_ingress_spool(route_id, received_at, delivery_id)
            WHERE status != 'deadlettered';
        CREATE INDEX IF NOT EXISTS idx_integration_spool_dead
            ON integration_ingress_spool(route_id, next_attempt_at, delivery_id)
            WHERE status = 'deadlettered';
        CREATE INDEX IF NOT EXISTS idx_integration_spool_dead_age
            ON integration_ingress_spool(next_attempt_at)
            WHERE status = 'deadlettered';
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

    fn row(route_id: &str, delivery_id: &str) -> SpoolDelivery {
        SpoolDelivery {
            route_id: route_id.into(),
            delivery_id: delivery_id.into(),
            ..delivery()
        }
    }

    fn routes(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    fn ids(claimed: &[ClaimedDelivery]) -> Vec<&str> {
        claimed
            .iter()
            .map(|claim| claim.delivery.delivery_id.as_str())
            .collect()
    }

    /// Every wait and claim on the spool has run out.
    fn elapse(spool: &IntegrationSpool) {
        spool
            .conn()
            .unwrap()
            .lock()
            .execute(
                "UPDATE integration_ingress_spool SET next_attempt_at = 0
                 WHERE status != 'deadlettered'",
                [],
            )
            .unwrap();
    }

    fn fail_until_dead(spool: &IntegrationSpool, route_id: &str) {
        for _ in 0..MAX_ATTEMPTS {
            elapse(spool);
            for claim in spool.claim(&routes(&[route_id]), 1_000).unwrap() {
                let id = &claim.delivery.delivery_id;
                assert!(spool.nack(route_id, id, &claim.claim_token, false).unwrap());
            }
        }
    }

    fn dead(spool: &IntegrationSpool, route_id: &str) -> SpoolDeadLetterPage {
        spool
            .deadletters(route_id, &PageRequest::default())
            .unwrap()
    }

    fn drop_body(delivery: &SpoolDelivery) {
        keyring_secrets::clear(
            SECRET_NAMESPACE,
            &secret_key(&delivery.route_id, &delivery.delivery_id),
        )
        .unwrap();
    }

    /// Fill the queue without touching the secret store, which is not measured.
    fn fill(spool: &IntegrationSpool, route_id: &str, count: i64, status: &str) {
        let mut conn = spool.conn().unwrap().lock();
        let tx = conn.transaction().unwrap();
        for index in 0..count {
            tx.execute(
                "INSERT INTO integration_ingress_spool
                 (route_id, delivery_id, headers_json, secret_key, received_at, status, attempts, next_attempt_at)
                 VALUES (?1, ?2, '{}', 'none', ?3, ?4, 0, ?5)",
                params![
                    route_id,
                    format!("fill-{index:06}"),
                    format!("2026-07-28T00:00:00.{index:06}Z"),
                    status,
                    now_ms() + index
                ],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    #[test]
    fn a_claimed_delivery_is_read_once_and_only_its_holder_settles_it() {
        let spool = IntegrationSpool::open_in_memory();
        spool.enqueue(&row("claims", "one")).unwrap();
        let first = spool.claim(&routes(&["claims"]), 10).unwrap().remove(0);
        assert_eq!(first.delivery.body, delivery().body);
        for _ in 0..4 {
            assert!(spool.claim(&routes(&["claims"]), 10).unwrap().is_empty());
        }

        // The holder died. The next claim is a new one and has lost nothing.
        elapse(&spool);
        let second = spool.claim(&routes(&["claims"]), 10).unwrap().remove(0);
        assert_eq!(second.delivery.attempts, 0);
        assert_ne!(second.claim_token, first.claim_token);

        // What the first holder says now changes nothing, five times over.
        for _ in 0..5 {
            assert!(!spool
                .nack("claims", "one", &first.claim_token, false)
                .unwrap());
            assert!(!spool.ack("claims", "one", &first.claim_token).unwrap());
        }
        assert!(spool
            .nack("claims", "one", &second.claim_token, false)
            .unwrap());
        assert!(!spool
            .nack("claims", "one", &second.claim_token, false)
            .unwrap());
        elapse(&spool);
        let third = spool.claim(&routes(&["claims"]), 10).unwrap().remove(0);
        assert_eq!(third.delivery.attempts, 1);
        assert!(spool.ack("claims", "one", &third.claim_token).unwrap());
        elapse(&spool);
        assert!(spool.claim(&routes(&["claims"]), 10).unwrap().is_empty());
    }

    #[test]
    fn a_late_answer_still_counts_while_nobody_else_took_the_delivery() {
        let spool = IntegrationSpool::open_in_memory();
        spool.enqueue(&row("late", "one")).unwrap();
        let claim = spool.claim(&routes(&["late"]), 10).unwrap().remove(0);
        elapse(&spool);
        assert!(spool.ack("late", "one", &claim.claim_token).unwrap());
    }

    #[test]
    fn a_released_delivery_waits_and_charges_no_attempt() {
        let spool = IntegrationSpool::open_in_memory();
        spool.enqueue(&row("released", "one")).unwrap();
        for _ in 0..10 {
            elapse(&spool);
            let claim = spool.claim(&routes(&["released"]), 10).unwrap().remove(0);
            assert_eq!(claim.delivery.attempts, 0);
            assert!(spool
                .nack("released", "one", &claim.claim_token, true)
                .unwrap());
            assert!(spool.claim(&routes(&["released"]), 10).unwrap().is_empty());
        }
        assert_eq!(dead(&spool, "released").total, 0);
    }

    #[test]
    fn routes_nobody_named_keep_their_backlog_and_attempts() {
        let spool = IntegrationSpool::open_in_memory();
        spool.enqueue(&row("paused", "waiting")).unwrap();
        spool.enqueue(&row("live", "due")).unwrap();
        for _ in 0..6 {
            elapse(&spool);
            assert_eq!(ids(&spool.claim(&routes(&["live"]), 10).unwrap()), ["due"]);
        }
        assert!(spool.claim(&[], 10).unwrap().is_empty());
        assert_eq!(dead(&spool, "paused").waiting, 1);
        let resumed = spool.claim(&routes(&["paused"]), 10).unwrap();
        assert_eq!(resumed[0].delivery.attempts, 0);
    }

    #[test]
    fn a_busy_route_shares_the_page_with_a_quiet_one() {
        let spool = IntegrationSpool::open_in_memory();
        for index in 0..20 {
            spool
                .enqueue(&row("busy", &format!("busy-{index:02}")))
                .unwrap();
        }
        let mut quiet = row("quiet", "quiet-1");
        quiet.received_at = "2026-07-29T00:00:00.000Z".into();
        spool.enqueue(&quiet).unwrap();
        let page = spool.claim(&routes(&["busy", "quiet"]), 4).unwrap();
        assert_eq!(ids(&page), ["busy-00", "quiet-1", "busy-01", "busy-02"]);
    }

    #[test]
    fn deliveries_whose_body_is_gone_do_not_hide_the_ones_behind_them() {
        let spool = IntegrationSpool::open_in_memory();
        for index in 0..100 {
            let lost = row("lost", &format!("lost-{index:03}"));
            spool.enqueue(&lost).unwrap();
            drop_body(&lost);
        }
        let mut whole = row("lost", "whole");
        whole.received_at = "2026-07-29T00:00:00.000Z".into();
        spool.enqueue(&whole).unwrap();

        assert_eq!(
            ids(&spool.claim(&routes(&["lost"]), 100).unwrap()),
            ["whole"]
        );
        let page = dead(&spool, "lost");
        assert_eq!((page.total, page.waiting), (100, 1));
        assert!(page
            .page
            .items
            .iter()
            .all(|item| item.reason == DeadLetterReason::BodyMissing && item.attempts == 0));
        assert_eq!(
            spool.requeue("lost", "lost-000").unwrap(),
            RequeueOutcome::BodyMissing
        );

        // The sender delivering it again brings the body back.
        assert_eq!(
            spool.enqueue(&row("lost", "lost-000")).unwrap(),
            EnqueueOutcome::Inserted
        );
        assert_eq!(
            ids(&spool.claim(&routes(&["lost"]), 100).unwrap()),
            ["lost-000"]
        );
    }

    #[test]
    fn dead_letters_of_one_route_are_paged_past_any_number_of_others() {
        let spool = IntegrationSpool::open_in_memory();
        fill(&spool, "mine", 7, "deadlettered");
        fill(&spool, "other", 600, "deadlettered");
        let mut seen = Vec::new();
        let mut request = PageRequest {
            page_size: Some(3),
            page_token: None,
        };
        loop {
            let page = spool.deadletters("mine", &request).unwrap();
            assert_eq!(page.waiting, 0);
            seen.extend(page.page.items.iter().map(|item| item.delivery_id.clone()));
            let Some(token) = page.page.next_page_token else {
                break;
            };
            // A failure that arrives between two pages shifts nothing.
            fill_one_dead(&spool, "mine", seen.len());
            request.page_token = Some(cognia_problem::paging::PageToken::decode(&token).unwrap());
        }
        let expected: Vec<String> = (0..7).rev().map(|n| format!("fill-{n:06}")).collect();
        assert_eq!(seen, expected);

        request.page_token = Some(cognia_problem::paging::PageToken::Cursor("nonsense".into()));
        assert!(matches!(
            spool.deadletters("mine", &request),
            Err(SpoolError::Paging(_))
        ));
    }

    fn fill_one_dead(spool: &IntegrationSpool, route_id: &str, index: usize) {
        spool
            .conn()
            .unwrap()
            .lock()
            .execute(
                "INSERT INTO integration_ingress_spool
                 (route_id, delivery_id, headers_json, secret_key, received_at, status, attempts, next_attempt_at)
                 VALUES (?1, ?2, '{}', 'none', '2026-07-30T00:00:00Z', 'deadlettered', 5, ?3)",
                params![route_id, format!("new-{index}"), now_ms() + 60_000],
            )
            .unwrap();
    }

    #[test]
    fn a_dead_letter_can_be_read_and_put_back_with_all_its_attempts() {
        let spool = IntegrationSpool::open_in_memory();
        spool.enqueue(&row("again", "one")).unwrap();
        fail_until_dead(&spool, "again");
        let page = dead(&spool, "again");
        assert_eq!((page.total, page.waiting), (1, 0));
        let item = &page.page.items[0];
        assert_eq!(item.reason, DeadLetterReason::AttemptsExhausted);
        assert_eq!(item.attempts, MAX_ATTEMPTS);
        assert_eq!(item.expires_at - item.failed_at, DEAD_LETTER_RETENTION_MS);
        let detail = spool.deadletter("again", "one").unwrap().expect("detail");
        assert_eq!(detail.body, delivery().body);
        assert!(spool.claim(&routes(&["again"]), 10).unwrap().is_empty());

        assert_eq!(
            spool.requeue("again", "one").unwrap(),
            RequeueOutcome::Requeued
        );
        assert_eq!(
            spool.requeue("again", "one").unwrap(),
            RequeueOutcome::NotFound
        );
        assert_eq!(
            spool.claim(&routes(&["again"]), 10).unwrap()[0]
                .delivery
                .attempts,
            0
        );
    }

    #[test]
    fn putting_a_dead_letter_back_needs_a_free_place_like_any_delivery() {
        let spool = IntegrationSpool::open_in_memory();
        for id in ["one", "two"] {
            spool.enqueue(&row("full", id)).unwrap();
        }
        fail_until_dead(&spool, "full");
        fill(&spool, "filler", MAX_QUEUED_DELIVERIES, "queued");

        assert_eq!(
            spool.requeue("full", "one").unwrap(),
            RequeueOutcome::QueueFull
        );
        assert!(matches!(
            spool.enqueue(&row("full", "one")),
            Err(SpoolError::Full)
        ));
        assert!(spool.deadletter("full", "one").unwrap().is_some());

        spool
            .conn()
            .unwrap()
            .lock()
            .execute(
                "DELETE FROM integration_ingress_spool WHERE delivery_id = 'fill-000000'",
                [],
            )
            .unwrap();
        assert_eq!(
            spool.requeue("full", "one").unwrap(),
            RequeueOutcome::Requeued
        );
        assert_eq!(
            spool.requeue("full", "two").unwrap(),
            RequeueOutcome::QueueFull
        );
    }

    #[test]
    fn dead_letters_leave_by_age_and_beyond_the_kept_number() {
        let spool = IntegrationSpool::open_in_memory();
        for id in ["old", "recent"] {
            spool.enqueue(&row("kept", id)).unwrap();
        }
        fail_until_dead(&spool, "kept");
        let set_failed_at = |id: &str, at: i64| {
            spool
                .conn()
                .unwrap()
                .lock()
                .execute(
                    "UPDATE integration_ingress_spool SET next_attempt_at = ?2 WHERE delivery_id = ?1",
                    params![id, at],
                )
                .unwrap()
        };
        set_failed_at("old", now_ms() - DEAD_LETTER_RETENTION_MS - 1);
        set_failed_at("recent", now_ms() - DEAD_LETTER_RETENTION_MS + 60_000);
        spool.claim(&[], 1).unwrap();
        let left = dead(&spool, "kept");
        assert_eq!(left.page.items[0].delivery_id, "recent");
        assert_eq!(left.total, 1);
        assert_eq!(
            keyring_secrets::get(SECRET_NAMESPACE, &secret_key("kept", "old")).unwrap(),
            None
        );

        fill(&spool, "kept", MAX_DEAD_LETTERS_PER_ROUTE, "deadlettered");
        spool.enqueue(&row("kept", "newest")).unwrap();
        fail_until_dead(&spool, "kept");
        assert_eq!(dead(&spool, "kept").total, MAX_DEAD_LETTERS_PER_ROUTE);
        assert!(spool.deadletter("kept", "recent").unwrap().is_none());
    }

    #[test]
    fn neither_the_capacity_count_nor_the_page_walks_the_other_list() {
        let spool = IntegrationSpool::open_in_memory();
        let conn = spool.conn().unwrap().lock();
        let plan = |sql: &str, arguments: &[&dyn rusqlite::ToSql]| -> String {
            conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
                .unwrap()
                .query_map(arguments, |row| row.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .join("; ")
        };
        let count = plan(
            "SELECT COUNT(*) FROM integration_ingress_spool WHERE status != 'deadlettered'",
            &[],
        );
        assert!(count.contains("idx_integration_spool_active"), "{count}");
        for sql in [DEAD_LETTER_PAGE_SQL, SURPLUS_DEAD_LETTERS_SQL] {
            let page = plan(
                sql,
                &[&"r" as &dyn rusqlite::ToSql, &1_i64, &1_i64, &1_i64][..sql.matches('?').count()],
            );
            assert!(page.contains("idx_integration_spool_dead"), "{page}");
            assert!(!page.contains("TEMP B-TREE"), "{page}");
        }
        let aged = plan(AGED_DEAD_LETTERS_SQL, &[&1_i64, &1_i64]);
        assert!(aged.contains("idx_integration_spool_dead_age"), "{aged}");
    }

    #[test]
    fn purge_route_removes_waiting_and_dead_rows_and_preserves_other_routes() {
        let spool = IntegrationSpool::open_in_memory();
        for index in 0..503 {
            spool
                .enqueue(&row("purged-route", &format!("delivery-{index}")))
                .unwrap();
        }
        let held = spool
            .claim(&routes(&["purged-route"]), 1)
            .unwrap()
            .remove(0);
        let other = row("kept-route", "delivery-1");
        spool.enqueue(&other).unwrap();
        assert_eq!(spool.purge_route("purged-route").unwrap(), 503);
        assert_eq!(spool.purge_route("purged-route").unwrap(), 0);
        assert!(!spool
            .ack(
                "purged-route",
                &held.delivery.delivery_id,
                &held.claim_token
            )
            .unwrap());
        assert!(matches!(
            spool.enqueue(&row("purged-route", "late")),
            Err(SpoolError::RouteRetired)
        ));
        assert_eq!(dead(&spool, "kept-route").waiting, 1);
        for id in ["delivery-0", "delivery-502", "late"] {
            assert!(
                keyring_secrets::get(SECRET_NAMESPACE, &secret_key("purged-route", id))
                    .unwrap()
                    .is_none()
            );
        }
        assert_eq!(
            ids(&spool.claim(&routes(&["kept-route"]), 10).unwrap()).len(),
            1
        );
    }

    #[test]
    fn terminal_route_fence_survives_spool_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("spool.sqlite");
        let retired = row("retired-after-restart", "one");
        {
            let spool = IntegrationSpool::open(path.clone());
            spool.enqueue(&retired).unwrap();
            assert_eq!(spool.purge_route(&retired.route_id).unwrap(), 1);
        }
        let reopened = IntegrationSpool::open(path);
        assert!(matches!(
            reopened.enqueue(&retired),
            Err(SpoolError::RouteRetired)
        ));
        assert_eq!(reopened.purge_route(&retired.route_id).unwrap(), 0);
    }

    #[test]
    fn claims_settlements_and_an_older_table_survive_a_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("spool.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE integration_ingress_spool (
                    route_id TEXT NOT NULL, delivery_id TEXT NOT NULL, event_type TEXT,
                    headers_json TEXT NOT NULL, secret_key TEXT NOT NULL,
                    received_at TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL,
                    next_attempt_at INTEGER, PRIMARY KEY (route_id, delivery_id));",
            )
            .unwrap();
        }
        let claim = {
            let spool = IntegrationSpool::open(path.clone());
            for id in ["done", "held"] {
                spool.enqueue(&row("reopened", id)).unwrap();
            }
            let claimed = spool.claim(&routes(&["reopened"]), 10).unwrap();
            assert!(spool
                .ack("reopened", "done", &claimed[0].claim_token)
                .unwrap());
            claimed[1].clone()
        };
        let reopened = IntegrationSpool::open(path);
        assert!(reopened
            .claim(&routes(&["reopened"]), 10)
            .unwrap()
            .is_empty());
        elapse(&reopened);
        assert_eq!(
            ids(&reopened.claim(&routes(&["reopened"]), 10).unwrap()),
            ["held"]
        );
        assert!(!reopened
            .ack("reopened", "held", &claim.claim_token)
            .unwrap());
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

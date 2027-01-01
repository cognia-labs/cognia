//! Persistent storage abstraction and PostgreSQL/in-memory implementations for the ops controller.
//!
//! Manages deployment target registrations, operation lifecycles, idempotency
//! keys, release bundle history, recovery points, admin leases, and audit logs.

use crate::model::*;
use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use cognia_deployment::agent_protocol::{
    is_running_release_unknown, CollectedLogs, LogCursor, RETAINED_AGENT_BUNDLE_LIMIT,
};
use cognia_deployment::{DeploymentTarget, DeploymentTopology, OperationKind, OperationState};
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod};
use parking_lot::Mutex;
use rustls::{ClientConfig, RootCertStore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tokio_postgres::{Config, Row};
use tokio_postgres_rustls::MakeRustlsConnect;
use uuid::Uuid;

/// Error variants returned by [`Store`] operations.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("record not found")]
    NotFound,
    #[error("invalid operation transition")]
    InvalidTransition,
    #[error("idempotency key was already used for a different mutation")]
    IdempotencyConflict,
    #[error("admin lease is missing, expired, consumed, or does not match the operation")]
    AdminLeaseInvalid,
    #[error("database error: {0}")]
    Database(String),
}

/// Async storage backend for deployment targets, operations, backups, and agent state.
#[async_trait]
pub trait Store: Send + Sync {
    /// Registers or updates a deployment target idempotently for `tenant_id` and returns its detail.
    async fn register_target(
        &self,
        tenant_id: &str,
        target: DeploymentTarget,
        idempotency_key: &str,
    ) -> Result<ServerDetail, StoreError>;
    /// Lists summary records for all deployment targets belonging to `tenant_id`.
    async fn list_servers(&self, tenant_id: &str) -> Result<Vec<ServerSummary>, StoreError>;
    /// Fetches detailed target metadata, revision, and capabilities for a single server.
    async fn get_server(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<ServerDetail>, StoreError>;
    /// The registered `DeploymentTarget` an agent operation is signed with, and its revision.
    async fn get_deployment_target(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<(DeploymentTarget, i64)>, StoreError>;
    /// Returns up to `limit` recent diagnostic log entries collected for `target_id`.
    async fn list_logs(
        &self,
        tenant_id: &str,
        target_id: &str,
        limit: usize,
    ) -> Result<Vec<LogEntry>, StoreError>;
    /// Lists verified and unverified backup recovery points recorded for `target_id`.
    async fn list_backups(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Vec<RecoveryPoint>, StoreError>;
    /// The agent bundles the target has run, newest first (ADR-0183): at most
    /// the current one and the retention limit before it. A succeeded deploy,
    /// upgrade or rollback records its release's bundle.
    async fn list_release_bundles(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Vec<ReleaseBundle>, StoreError>;
    /// Enqueues a new operation, enforcing idempotency keys and optional single-use admin leases.
    async fn create_operation(&self, input: NewOperation) -> Result<Operation, StoreError>;
    /// Looks up a previously created operation by its tenant-scoped idempotency key.
    async fn operation_by_idempotency(
        &self,
        tenant_id: &str,
        idempotency_key: &str,
    ) -> Result<Option<Operation>, StoreError>;
    /// Fetches a single operation record by tenant and operation UUID.
    async fn get_operation(
        &self,
        tenant_id: &str,
        id: Uuid,
    ) -> Result<Option<Operation>, StoreError>;
    /// Cancel a still-queued operation.
    ///
    /// Only `queued` is cancellable, and that is a product rule rather than a
    /// storage limitation: claiming an operation takes the target lock and
    /// starts the agent acting on the host, so a controller-side "cancelled"
    /// for anything past `queued` would report work as stopped while it is
    /// still running. Returns `InvalidTransition` for an operation an agent
    /// already claimed.
    async fn cancel_operation(&self, tenant_id: &str, id: Uuid) -> Result<Operation, StoreError>;
    /// Recent operations for the tenant, newest first.
    ///
    /// Without this the only way a client learns an operation exists is the
    /// response that queued it or the live event stream — so a reload emptied
    /// the history, and work started on another device was invisible.
    async fn list_operations(
        &self,
        tenant_id: &str,
        target_id: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<Operation>, i64), StoreError>;
    /// The full state-change trail of one operation, oldest first.
    async fn list_operation_events(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
    ) -> Result<Vec<OperationEvent>, StoreError>;
    /// Returns tenant operation events strictly newer than `event_id` for SSE replay and polling.
    async fn events_after(
        &self,
        tenant_id: &str,
        event_id: i64,
    ) -> Result<Vec<OperationEvent>, StoreError>;
    /// Mints a short-lived, single-use admin lease authorizing `operation` on `target_id`.
    async fn create_admin_lease(
        &self,
        tenant_id: &str,
        subject: &str,
        target_id: &str,
        operation: OperationKind,
        ttl: Duration,
    ) -> Result<AdminLease, StoreError>;
    /// Checks whether a supplied admin lease token is active and matches the tenant, subject, target, and operation.
    async fn validate_admin_lease(
        &self,
        tenant_id: &str,
        subject: &str,
        target_id: &str,
        operation: OperationKind,
        token: &str,
    ) -> Result<bool, StoreError>;
    /// Issues a time-limited one-time enrollment token for registering a deploy agent on `target_id`.
    async fn create_enrollment_token(
        &self,
        tenant_id: &str,
        target_id: &str,
        created_by: &str,
        ttl: Duration,
    ) -> Result<EnrollmentToken, StoreError>;
    /// Consumes a valid one-time enrollment token and returns the tenant/target grant it unlocks.
    async fn consume_enrollment(&self, token: &str) -> Result<EnrollmentGrant, StoreError>;
    /// Persists an enrolled deploy agent and its issued client certificate fingerprint and expiry.
    async fn register_agent(
        &self,
        grant: &EnrollmentGrant,
        agent_id: &str,
        certificate_fingerprint: &str,
        certificate_expires_at: DateTime<Utc>,
    ) -> Result<(), StoreError>;
    /// Verifies an agent ID, target ID, and mTLS certificate fingerprint against enrolled records.
    async fn authenticate_agent(
        &self,
        agent_id: &str,
        target_id: &str,
        certificate_fingerprint: &str,
    ) -> Result<Option<AgentIdentity>, StoreError>;
    /// Updates last-seen timestamp and optional workload readiness health for a connected agent's target.
    async fn record_agent_heartbeat(
        &self,
        tenant_id: &str,
        target_id: &str,
        ready: Option<bool>,
    ) -> Result<(), StoreError>;
    /// Where the last stored log collection of `target_id` stopped.
    async fn log_cursor(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<LogCursor>, StoreError>;
    /// Lease the operation `worker` should work on next to it.
    ///
    /// An operation this agent was given and never answered comes first; it
    /// stays `reconciling` and carries what was sent. Otherwise the oldest
    /// queued one, if no operation holds the target: an operation holds its
    /// target from its claim until it ends, however long its lease is expired.
    async fn claim_operation_for_target(
        &self,
        tenant_id: &str,
        target_id: &str,
        worker: &AgentWorker,
        lease_seconds: i64,
    ) -> Result<Option<ClaimedOperation>, StoreError>;
    /// Record that `payload` is about to be sent to the agent: the operation is
    /// `executing` from here on, and only that agent can say how it ended.
    async fn dispatch_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        payload: &Value,
    ) -> Result<Operation, StoreError>;
    /// Renew an agent's lease on an operation.
    ///
    /// `tenant_id` is taken from the agent's authenticated identity, not from
    /// the wire: it exists so the statement can run inside the tenant's own
    /// row-level-security scope (ADR-0149 §8) rather than reaching an
    /// operation id straight out of the pool.
    async fn heartbeat_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        lease_seconds: i64,
    ) -> Result<bool, StoreError>;
    /// Advance an operation `worker` holds the lease on, or settle one its
    /// agent was given, lease or not: a result that arrives late is still the
    /// result. `tenant_id` is the agent's authenticated tenant — see
    /// `heartbeat_operation`.
    async fn transition_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        next: OperationState,
        result: Option<Value>,
        error: Option<OpsErrorBody>,
    ) -> Result<Operation, StoreError>;
    /// Give up `worker`'s lease on an operation it sent out and has no result
    /// for. Returns whether it held one.
    async fn mark_result_unknown(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        error: OpsErrorBody,
    ) -> Result<bool, StoreError>;
    /// End a `reconciling` operation without a result, on an operator's word.
    /// Returns `InvalidTransition` for an operation in any other state.
    async fn close_operation(
        &self,
        tenant_id: &str,
        id: Uuid,
        closed_by: &str,
    ) -> Result<Operation, StoreError>;
    /// Settle the leases that ran out, over all tenants. An operation no agent
    /// was given goes back to the queue and frees its target; one that was sent
    /// out becomes `reconciling` and keeps it.
    async fn expire_leases(&self) -> Result<u64, StoreError>;
    /// Delete the log lines stored `retention` ago or earlier, over all
    /// tenants and at most `limit` of them, oldest first. Returns how many were
    /// deleted. Log cursors stay, so a deleted line is not collected again.
    async fn delete_expired_logs(
        &self,
        retention: Duration,
        limit: usize,
    ) -> Result<usize, StoreError>;
}

/// What a `reconciling` operation says until its agent answers.
fn result_unknown_error() -> OpsErrorBody {
    OpsErrorBody {
        code: "agent_result_unknown".into(),
        message: "the agent stopped reporting on this operation before it sent a result".into(),
        details: None,
    }
}

fn closed_error(closed_by: &str) -> OpsErrorBody {
    OpsErrorBody {
        code: "operation_result_unknown".into(),
        message: "closed without a result from the agent".into(),
        details: Some(json!({ "closedBy": closed_by })),
    }
}

#[derive(Default)]
struct MemoryData {
    servers: HashMap<(String, String), ServerDetail>,
    targets: HashMap<(String, String), DeploymentTarget>,
    /// In the order they were created.
    operations: Vec<MemoryOperation>,
    /// The operation that holds each target.
    target_locks: HashMap<(String, String), Uuid>,
    log_cursors: HashMap<(String, String), LogCursor>,
    idempotency: HashMap<(String, String), Uuid>,
    events: Vec<TenantOperationEvent>,
    leases: HashMap<String, MemoryLease>,
    enrollment_tokens: HashMap<String, MemoryEnrollment>,
    agents: HashMap<String, AgentIdentity>,
    target_registrations: HashMap<(String, String), (Value, ServerDetail)>,
    recovery_points: Vec<(String, RecoveryPoint)>,
    /// Newest first by insertion, so equal timestamps cannot reorder them.
    release_bundles: HashMap<(String, String), Vec<ReleaseBundle>>,
    /// In the order they were collected.
    logs: Vec<MemoryLog>,
    next_log_id: i64,
}

struct MemoryLog {
    tenant_id: String,
    collected_at: DateTime<Utc>,
    entry: LogEntry,
}

struct MemoryOperation {
    operation: Operation,
    lease: Option<(String, DateTime<Utc>)>,
    dispatched_agent: Option<String>,
    dispatched_payload: Option<Value>,
}

impl MemoryOperation {
    fn holds_lease(&self, owner: Option<&str>) -> bool {
        self.lease.as_ref().is_some_and(|(held_by, expires_at)| {
            *expires_at > Utc::now() && owner.is_none_or(|owner| held_by == owner)
        })
    }
}

impl MemoryData {
    fn operation_mut(
        &mut self,
        tenant_id: &str,
        id: Uuid,
    ) -> Result<&mut MemoryOperation, StoreError> {
        self.operations
            .iter_mut()
            .find(|entry| entry.operation.id == id && entry.operation.tenant_id == tenant_id)
            .ok_or(StoreError::NotFound)
    }

    /// What the `operations_append_event` trigger does in PostgreSQL.
    fn record_event(&mut self, operation: &Operation) {
        let id = self.events.len() as i64 + 1;
        self.events.push(TenantOperationEvent {
            tenant_id: operation.tenant_id.clone(),
            event: OperationEvent {
                id,
                operation_id: operation.id,
                target_id: operation.target_id.clone(),
                state: operation.state,
                timestamp: operation.updated_at,
                message: format!("operation {}", operation_state_string(operation.state)),
            },
        });
    }

    fn release_target(&mut self, operation_id: Uuid) {
        self.target_locks.retain(|_, held_by| *held_by != operation_id);
    }
}

struct MemoryLease {
    tenant_id: String,
    subject: String,
    target_id: String,
    operation: OperationKind,
    expires_at: DateTime<Utc>,
}

struct MemoryEnrollment {
    tenant_id: String,
    target_id: String,
    expires_at: DateTime<Utc>,
}

/// Mutex-guarded in-memory [`Store`] implementation used in tests and local development.
#[derive(Default)]
pub struct InMemoryStore {
    inner: Mutex<MemoryData>,
}

#[async_trait]
impl Store for InMemoryStore {
    async fn register_target(
        &self,
        tenant_id: &str,
        target: DeploymentTarget,
        idempotency_key: &str,
    ) -> Result<ServerDetail, StoreError> {
        let config = serde_json::to_value(&target)
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let key = (tenant_id.to_owned(), idempotency_key.to_owned());
        let mut data = self.inner.lock();
        if let Some((registered_config, detail)) = data.target_registrations.get(&key) {
            return if registered_config == &config {
                Ok(detail.clone())
            } else {
                Err(StoreError::IdempotencyConflict)
            };
        }
        let target_key = (tenant_id.to_owned(), target.metadata.id.clone());
        let known = data.servers.get(&target_key);
        let revision = known.map_or(1, |detail| detail.target_revision + 1);
        let mut detail = target_detail(&target, revision);
        if let Some(known) = known {
            // A registration changes what should run, not what was seen running.
            detail.summary.health = known.summary.health;
            detail.summary.release_digest = known.summary.release_digest.clone();
            detail.summary.release_unknown = known.summary.release_unknown;
            detail.summary.last_seen_at = known.summary.last_seen_at;
        }
        data.servers.insert(target_key.clone(), detail.clone());
        data.targets.insert(target_key, target);
        data.target_registrations
            .insert(key, (config, detail.clone()));
        Ok(detail)
    }

    async fn list_servers(&self, tenant_id: &str) -> Result<Vec<ServerSummary>, StoreError> {
        Ok(self
            .inner
            .lock()
            .servers
            .iter()
            .filter(|((tenant, _), _)| tenant == tenant_id)
            .map(|(_, detail)| current_summary(detail.summary.clone()))
            .collect())
    }

    async fn get_server(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<ServerDetail>, StoreError> {
        Ok(self
            .inner
            .lock()
            .servers
            .get(&(tenant_id.into(), target_id.into()))
            .cloned()
            .map(|mut detail| {
                detail.summary = current_summary(detail.summary);
                detail
            }))
    }

    async fn get_deployment_target(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<(DeploymentTarget, i64)>, StoreError> {
        let data = self.inner.lock();
        let key = (tenant_id.into(), target_id.into());
        Ok(data
            .targets
            .get(&key)
            .cloned()
            .zip(data.servers.get(&key).map(|server| server.target_revision)))
    }

    async fn list_logs(
        &self,
        tenant_id: &str,
        target_id: &str,
        limit: usize,
    ) -> Result<Vec<LogEntry>, StoreError> {
        let data = self.inner.lock();
        Ok(data
            .logs
            .iter()
            .rev()
            .filter(|log| log.tenant_id == tenant_id && log.entry.server_id == target_id)
            .take(limit.min(1000))
            .map(|log| log.entry.clone())
            .collect())
    }

    async fn list_backups(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Vec<RecoveryPoint>, StoreError> {
        Ok(self
            .inner
            .lock()
            .recovery_points
            .iter()
            .filter(|(tenant, point)| tenant == tenant_id && point.server_id == target_id)
            .map(|(_, point)| point.clone())
            .collect())
    }

    async fn list_release_bundles(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Vec<ReleaseBundle>, StoreError> {
        Ok(self
            .inner
            .lock()
            .release_bundles
            .get(&(tenant_id.to_owned(), target_id.to_owned()))
            .cloned()
            .unwrap_or_default())
    }

    async fn create_operation(&self, input: NewOperation) -> Result<Operation, StoreError> {
        let mut data = self.inner.lock();
        let key = (input.tenant_id.clone(), input.idempotency_key);
        if let Some(id) = data.idempotency.get(&key) {
            let id = *id;
            return data
                .operation_mut(&input.tenant_id, id)
                .map(|entry| entry.operation.clone());
        }
        if input.kind.requires_admin_lease() {
            let token = input
                .admin_lease
                .as_deref()
                .ok_or(StoreError::AdminLeaseInvalid)?;
            let lease = data
                .leases
                .remove(&hash_token(token))
                .ok_or(StoreError::AdminLeaseInvalid)?;
            if lease.tenant_id != input.tenant_id
                || lease.subject != input.created_by
                || lease.target_id != input.target_id
                || lease.operation != input.kind
                || lease.expires_at <= Utc::now()
            {
                return Err(StoreError::AdminLeaseInvalid);
            }
        }
        let now = Utc::now();
        let operation = Operation {
            id: Uuid::new_v4(),
            tenant_id: input.tenant_id.clone(),
            target_id: input.target_id,
            kind: input.kind,
            state: OperationState::Queued,
            request: input.request,
            result: None,
            error: None,
            created_by: input.created_by,
            created_at: now,
            updated_at: now,
        };
        data.idempotency.insert(key, operation.id);
        data.record_event(&operation);
        data.operations.push(MemoryOperation {
            operation: operation.clone(),
            lease: None,
            dispatched_agent: None,
            dispatched_payload: None,
        });
        Ok(operation)
    }

    async fn operation_by_idempotency(
        &self,
        tenant_id: &str,
        idempotency_key: &str,
    ) -> Result<Option<Operation>, StoreError> {
        let mut data = self.inner.lock();
        let id = data
            .idempotency
            .get(&(tenant_id.into(), idempotency_key.into()))
            .copied();
        Ok(id
            .and_then(|id| data.operation_mut(tenant_id, id).ok())
            .map(|entry| entry.operation.clone()))
    }

    async fn get_operation(
        &self,
        tenant_id: &str,
        id: Uuid,
    ) -> Result<Option<Operation>, StoreError> {
        Ok(self
            .inner
            .lock()
            .operation_mut(tenant_id, id)
            .ok()
            .map(|entry| entry.operation.clone()))
    }

    async fn cancel_operation(&self, tenant_id: &str, id: Uuid) -> Result<Operation, StoreError> {
        let mut data = self.inner.lock();
        let operation = &mut data.operation_mut(tenant_id, id)?.operation;
        if operation.state != OperationState::Queued {
            return Err(StoreError::InvalidTransition);
        }
        operation.state = OperationState::Cancelled;
        operation.updated_at = Utc::now();
        let operation = operation.clone();
        data.record_event(&operation);
        Ok(operation)
    }

    async fn list_operations(
        &self,
        tenant_id: &str,
        target_id: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<Operation>, i64), StoreError> {
        let data = self.inner.lock();
        let mut operations: Vec<Operation> = data
            .operations
            .iter()
            .map(|entry| &entry.operation)
            .filter(|operation| {
                operation.tenant_id == tenant_id
                    && target_id.is_none_or(|id| operation.target_id == id)
            })
            .cloned()
            .collect();
        // Newest first, then by id so a batch created in the same millisecond
        // still comes back in a stable order rather than HashMap order.
        operations.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        operations.truncate(limit);
        let cursor = data
            .events
            .iter()
            .rev()
            .find(|item| item.tenant_id == tenant_id)
            .map_or(0, |item| item.event.id);
        Ok((operations, cursor))
    }

    async fn list_operation_events(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
    ) -> Result<Vec<OperationEvent>, StoreError> {
        Ok(self
            .inner
            .lock()
            .events
            .iter()
            .filter(|item| item.tenant_id == tenant_id && item.event.operation_id == operation_id)
            .map(|item| item.event.clone())
            .collect())
    }

    async fn events_after(
        &self,
        tenant_id: &str,
        event_id: i64,
    ) -> Result<Vec<OperationEvent>, StoreError> {
        Ok(self
            .inner
            .lock()
            .events
            .iter()
            .filter(|item| item.tenant_id == tenant_id && item.event.id > event_id)
            .map(|item| item.event.clone())
            .collect())
    }

    async fn create_admin_lease(
        &self,
        tenant_id: &str,
        subject: &str,
        target_id: &str,
        operation: OperationKind,
        ttl: Duration,
    ) -> Result<AdminLease, StoreError> {
        let token = Uuid::new_v4().to_string();
        let expires_at = Utc::now() + ttl;
        self.inner.lock().leases.insert(
            hash_token(&token),
            MemoryLease {
                tenant_id: tenant_id.into(),
                subject: subject.into(),
                target_id: target_id.into(),
                operation,
                expires_at,
            },
        );
        Ok(AdminLease { token, expires_at })
    }

    async fn validate_admin_lease(
        &self,
        tenant_id: &str,
        subject: &str,
        target_id: &str,
        operation: OperationKind,
        token: &str,
    ) -> Result<bool, StoreError> {
        Ok(self
            .inner
            .lock()
            .leases
            .get(&hash_token(token))
            .is_some_and(|lease| {
                lease.tenant_id == tenant_id
                    && lease.subject == subject
                    && lease.target_id == target_id
                    && lease.operation == operation
                    && lease.expires_at > Utc::now()
            }))
    }

    async fn create_enrollment_token(
        &self,
        tenant_id: &str,
        target_id: &str,
        _created_by: &str,
        ttl: Duration,
    ) -> Result<EnrollmentToken, StoreError> {
        let token = Uuid::new_v4().to_string();
        let expires_at = Utc::now() + ttl;
        self.inner.lock().enrollment_tokens.insert(
            hash_token(&token),
            MemoryEnrollment {
                tenant_id: tenant_id.into(),
                target_id: target_id.into(),
                expires_at,
            },
        );
        Ok(EnrollmentToken { token, expires_at })
    }

    async fn consume_enrollment(&self, token: &str) -> Result<EnrollmentGrant, StoreError> {
        let enrollment = self
            .inner
            .lock()
            .enrollment_tokens
            .remove(&hash_token(token))
            .filter(|enrollment| enrollment.expires_at > Utc::now())
            .ok_or(StoreError::NotFound)?;
        Ok(EnrollmentGrant {
            tenant_id: enrollment.tenant_id,
            target_id: enrollment.target_id,
        })
    }

    async fn register_agent(
        &self,
        grant: &EnrollmentGrant,
        agent_id: &str,
        certificate_fingerprint: &str,
        _certificate_expires_at: DateTime<Utc>,
    ) -> Result<(), StoreError> {
        let mut data = self.inner.lock();
        let identity = AgentIdentity {
            tenant_id: grant.tenant_id.clone(),
            target_id: grant.target_id.clone(),
            agent_id: agent_id.into(),
        };
        data.agents.insert(certificate_fingerprint.into(), identity);
        Ok(())
    }

    async fn authenticate_agent(
        &self,
        agent_id: &str,
        target_id: &str,
        certificate_fingerprint: &str,
    ) -> Result<Option<AgentIdentity>, StoreError> {
        Ok(self
            .inner
            .lock()
            .agents
            .get(certificate_fingerprint)
            .filter(|identity| identity.agent_id == agent_id && identity.target_id == target_id)
            .cloned())
    }

    async fn record_agent_heartbeat(
        &self,
        tenant_id: &str,
        target_id: &str,
        ready: Option<bool>,
    ) -> Result<(), StoreError> {
        let mut data = self.inner.lock();
        let server = data
            .servers
            .get_mut(&(tenant_id.into(), target_id.into()))
            .ok_or(StoreError::NotFound)?;
        server.summary.health = match ready {
            Some(true) => ServerHealth::Healthy,
            Some(false) => ServerHealth::Unavailable,
            None => ServerHealth::Unknown,
        };
        server.summary.last_seen_at = Some(Utc::now());
        Ok(())
    }

    async fn log_cursor(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<LogCursor>, StoreError> {
        Ok(self
            .inner
            .lock()
            .log_cursors
            .get(&(tenant_id.into(), target_id.into()))
            .cloned())
    }

    async fn claim_operation_for_target(
        &self,
        tenant_id: &str,
        target_id: &str,
        worker: &AgentWorker,
        lease_seconds: i64,
    ) -> Result<Option<ClaimedOperation>, StoreError> {
        let mut data = self.inner.lock();
        let target = (tenant_id.to_owned(), target_id.to_owned());
        let lease = (
            worker.lease_owner(),
            Utc::now() + Duration::seconds(lease_seconds),
        );
        let held = data.target_locks.contains_key(&target);
        let ours = |entry: &&mut MemoryOperation| {
            entry.operation.tenant_id == tenant_id && entry.operation.target_id == target_id
        };
        if let Some(entry) = data.operations.iter_mut().filter(ours).find(|entry| {
            entry.operation.state == OperationState::Reconciling
                && entry.dispatched_agent.as_ref() == Some(&worker.agent_id)
                && entry.dispatched_payload.is_some()
                && !entry.holds_lease(None)
        }) {
            entry.lease = Some(lease);
            entry.operation.updated_at = Utc::now();
            return Ok(Some(ClaimedOperation {
                operation: entry.operation.clone(),
                dispatched_payload: entry.dispatched_payload.clone(),
            }));
        }
        if held {
            return Ok(None);
        }
        let Some(entry) = data
            .operations
            .iter_mut()
            .filter(ours)
            .find(|entry| entry.operation.state == OperationState::Queued)
        else {
            return Ok(None);
        };
        entry.lease = Some(lease);
        entry.operation.state = OperationState::Validating;
        entry.operation.updated_at = Utc::now();
        let operation = entry.operation.clone();
        data.target_locks.insert(target, operation.id);
        data.record_event(&operation);
        Ok(Some(ClaimedOperation {
            operation,
            dispatched_payload: None,
        }))
    }

    async fn dispatch_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        payload: &Value,
    ) -> Result<Operation, StoreError> {
        let mut data = self.inner.lock();
        let entry = data.operation_mut(tenant_id, operation_id)?;
        if !entry.holds_lease(Some(&worker.lease_owner())) {
            return Err(StoreError::NotFound);
        }
        if entry.operation.state != OperationState::Preparing {
            return Err(StoreError::InvalidTransition);
        }
        entry.dispatched_agent = Some(worker.agent_id.clone());
        entry.dispatched_payload = Some(payload.clone());
        entry.operation.state = OperationState::Executing;
        entry.operation.updated_at = Utc::now();
        let operation = entry.operation.clone();
        data.record_event(&operation);
        Ok(operation)
    }

    async fn heartbeat_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        lease_seconds: i64,
    ) -> Result<bool, StoreError> {
        let mut data = self.inner.lock();
        let owner = worker.lease_owner();
        let Ok(entry) = data.operation_mut(tenant_id, operation_id) else {
            return Ok(false);
        };
        if !entry.holds_lease(Some(&owner)) {
            return Ok(false);
        }
        entry.lease = Some((owner, Utc::now() + Duration::seconds(lease_seconds)));
        entry.operation.updated_at = Utc::now();
        Ok(true)
    }

    async fn transition_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        next: OperationState,
        result: Option<Value>,
        error: Option<OpsErrorBody>,
    ) -> Result<Operation, StoreError> {
        let mut data = self.inner.lock();
        let entry = data.operation_mut(tenant_id, operation_id)?;
        let given_to_this_agent = entry.dispatched_agent.as_ref() == Some(&worker.agent_id)
            && !entry.operation.state.is_terminal();
        if !given_to_this_agent && !entry.holds_lease(Some(&worker.lease_owner())) {
            return Err(StoreError::NotFound);
        }
        if !entry.operation.state.can_transition_to(next) {
            return Err(StoreError::InvalidTransition);
        }
        let settlement = Settlement::of(&entry.operation, next, result)?;
        if next.is_terminal() {
            entry.lease = None;
        }
        entry.operation.state = next;
        entry.operation.result = settlement.result.clone();
        entry.operation.error = error;
        entry.operation.updated_at = Utc::now();
        let operation = entry.operation.clone();
        if next.is_terminal() {
            data.release_target(operation_id);
        }
        data.record_event(&operation);
        settlement.apply_to(&mut data, &operation);
        Ok(operation)
    }

    async fn mark_result_unknown(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        error: OpsErrorBody,
    ) -> Result<bool, StoreError> {
        let mut data = self.inner.lock();
        let Ok(entry) = data.operation_mut(tenant_id, operation_id) else {
            return Ok(false);
        };
        let already = entry.operation.state == OperationState::Reconciling;
        if !entry.holds_lease(Some(&worker.lease_owner()))
            || !(already
                || entry
                    .operation
                    .state
                    .can_transition_to(OperationState::Reconciling))
        {
            return Ok(false);
        }
        entry.lease = None;
        entry.operation.state = OperationState::Reconciling;
        entry.operation.error = Some(error);
        entry.operation.updated_at = Utc::now();
        let operation = entry.operation.clone();
        if !already {
            data.record_event(&operation);
        }
        Ok(true)
    }

    async fn close_operation(
        &self,
        tenant_id: &str,
        id: Uuid,
        closed_by: &str,
    ) -> Result<Operation, StoreError> {
        let mut data = self.inner.lock();
        let entry = data.operation_mut(tenant_id, id)?;
        if entry.operation.state != OperationState::Reconciling {
            return Err(StoreError::InvalidTransition);
        }
        entry.lease = None;
        entry.operation.state = OperationState::Failed;
        entry.operation.error = Some(closed_error(closed_by));
        entry.operation.updated_at = Utc::now();
        let operation = entry.operation.clone();
        data.release_target(id);
        data.record_event(&operation);
        if operation.kind.activates_release() {
            let target = (tenant_id.to_owned(), operation.target_id.clone());
            if let Some(server) = data.servers.get_mut(&target) {
                server.summary.release_unknown = true;
            }
        }
        Ok(operation)
    }

    async fn expire_leases(&self) -> Result<u64, StoreError> {
        let mut data = self.inner.lock();
        let now = Utc::now();
        let mut expired = Vec::new();
        for entry in &mut data.operations {
            let ran_out = entry
                .lease
                .as_ref()
                .is_some_and(|(_, expires_at)| *expires_at <= now);
            let operation = &mut entry.operation;
            operation.state = match operation.state {
                OperationState::Validating | OperationState::Preparing if ran_out => {
                    OperationState::Queued
                }
                OperationState::Executing | OperationState::Verifying if ran_out => {
                    operation.error = Some(result_unknown_error());
                    OperationState::Reconciling
                }
                _ => continue,
            };
            operation.updated_at = now;
            entry.lease = None;
            expired.push(entry.operation.clone());
        }
        for operation in &expired {
            if operation.state == OperationState::Queued {
                data.release_target(operation.id);
            }
            data.record_event(operation);
        }
        Ok(expired.len() as u64)
    }

    async fn delete_expired_logs(
        &self,
        retention: Duration,
        limit: usize,
    ) -> Result<usize, StoreError> {
        let mut data = self.inner.lock();
        let cutoff = Utc::now() - retention;
        let mut deleted = 0;
        data.logs.retain(|log| {
            let expired = deleted < limit && log.collected_at <= cutoff;
            deleted += usize::from(expired);
            !expired
        });
        Ok(deleted)
    }
}

/// Open a transaction with `app.tenant_id` bound — ADR-0149 §8.
///
/// Every tenant-scoped statement in `PgStore` runs inside one of these, so
/// row-level security filters it whether or not the statement remembered its
/// own `WHERE tenant_id = $1`. Before this the isolation was the `WHERE`
/// clause, which meant one forgotten predicate in any of ~30 statements served
/// another tenant's servers, logs and operations.
///
/// Transaction-local — the `true` in `set_config` — is the security property,
/// not a detail. A session-level setting on a POOLED connection outlives the
/// request and hands the next caller the previous caller's tenant, and it
/// fails OPEN.
async fn tenant_scope<'a>(
    client: &'a mut deadpool_postgres::Client,
    tenant_id: &str,
) -> Result<deadpool_postgres::Transaction<'a>, StoreError> {
    let transaction = client.transaction().await.map_err(database_error)?;
    transaction
        .execute(cognia_tenant_auth::rls::SET_TENANT_SQL, &[&tenant_id])
        .await
        .map_err(database_error)?;
    Ok(transaction)
}

/// `app.cross_tenant`, the escape the policies in `0002_tenant_isolation.sql`
/// honour.
///
/// Four statements need it, and each says so where it is used:
///
///   * `consume_enrollment` and `authenticate_agent` are CREDENTIAL lookups.
///     The caller presents a secret and the row tells it which tenant it is
///     in, so the tenant is the query's output — there is nothing to bind
///     before running it.
///   * `expire_leases` and `delete_expired_logs` are global sweeps whose whole
///     job is to cross tenants.
///
/// Nothing else may use this. Widening the list is widening the blast radius
/// of a bug back to what it was before RLS.
async fn cross_tenant_scope<'a>(
    client: &'a mut deadpool_postgres::Client,
) -> Result<deadpool_postgres::Transaction<'a>, StoreError> {
    let transaction = client.transaction().await.map_err(database_error)?;
    transaction
        .execute(SET_CROSS_TENANT_SQL, &[])
        .await
        .map_err(database_error)?;
    Ok(transaction)
}

/// Transaction-local, exactly like `SET_TENANT_SQL`, so the escape cannot
/// outlive the statement that needed it.
pub const SET_CROSS_TENANT_SQL: &str = "SELECT set_config('app.cross_tenant', 'on', true)";

/// In order: a policy in a later file calls `ops_tenant_visible` from 0002.
const MIGRATIONS: [&str; 5] = [
    include_str!("../migrations/0001_init.sql"),
    include_str!("../migrations/0002_tenant_isolation.sql"),
    include_str!("../migrations/0003_release_bundles.sql"),
    include_str!("../migrations/0004_operation_results.sql"),
    include_str!("../migrations/0005_log_retention.sql"),
];

/// PostgreSQL-backed [`Store`] enforcing row-level tenant isolation and transactional leases.
pub struct PgStore {
    pool: Pool,
}

impl PgStore {
    /// Connects to PostgreSQL over TLS, builds a connection pool, and applies schema migrations.
    pub async fn connect(database_url: &str, max_connections: usize) -> anyhow::Result<Self> {
        let config: Config = database_url.parse()?;
        let native_certificates = rustls_native_certs::load_native_certs();
        if !native_certificates.errors.is_empty() {
            tracing::warn!(
                errors = ?native_certificates.errors,
                "some native root certificates could not be loaded"
            );
        }
        let mut root_store = RootCertStore::empty();
        for certificate in native_certificates.certs {
            root_store.add(certificate)?;
        }
        let tls = MakeRustlsConnect::new(
            ClientConfig::builder()
                .with_root_certificates(root_store)
                .with_no_client_auth(),
        );
        let manager = Manager::from_config(
            config,
            tls,
            ManagerConfig {
                recycling_method: RecyclingMethod::Fast,
            },
        );
        let pool = Pool::builder(manager)
            .max_size(max_connections)
            .build()
            .map_err(|error| anyhow::anyhow!(error))?;
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    async fn migrate(&self) -> anyhow::Result<()> {
        let mut client = self.pool.get().await?;
        // One transaction: every start runs every migration again, and a
        // later one may replace what an earlier one just put back. The lock
        // keeps controllers that start together from doing so at once.
        let transaction = client.transaction().await?;
        transaction
            .batch_execute(
                "SELECT pg_advisory_xact_lock(hashtextextended('cognia-ops-controller:migrate', 0))",
            )
            .await?;
        // DDL is not itself row-level-security-gated, so this runs unscoped
        // (ADR-0149 §8).
        for migration in MIGRATIONS {
            transaction.batch_execute(migration).await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    async fn client(&self) -> Result<deadpool_postgres::Client, StoreError> {
        self.pool
            .get()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))
    }
}

#[async_trait]
impl Store for PgStore {
    async fn register_target(
        &self,
        tenant_id: &str,
        target: DeploymentTarget,
        idempotency_key: &str,
    ) -> Result<ServerDetail, StoreError> {
        let config = serde_json::to_value(&target)
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let request_hash = hex::encode(Sha256::digest(config.to_string().as_bytes()));
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        transaction
            .query_one(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
                &[&format!("{tenant_id}:{idempotency_key}")],
            )
            .await
            .map_err(database_error)?;
        if let Some(row) = transaction
            .query_opt(
                "SELECT r.request_hash, r.target_id, r.response, t.config=$3 AS is_current
                 FROM target_registrations r JOIN deployment_targets t
                   ON t.tenant_id=r.tenant_id AND t.id=r.target_id
                 WHERE r.tenant_id=$1 AND r.idempotency_key=$2",
                &[&tenant_id, &idempotency_key, &config],
            )
            .await
            .map_err(database_error)?
        {
            let stored_hash: String = row.get("request_hash");
            if stored_hash != request_hash {
                return Err(StoreError::IdempotencyConflict);
            }
            let response: Option<Value> = row.get("response");
            if let Some(answered) =
                response.and_then(|response| serde_json::from_value(response).ok())
            {
                return Ok(answered);
            }
            // Registered before the answer was kept. The target as it is now is
            // that answer only while nothing registered it again.
            if !row.get::<_, bool>("is_current") {
                return Err(StoreError::IdempotencyConflict);
            }
            let target_id: String = row.get("target_id");
            let row = transaction
                .query_one(
                    "SELECT r.*, t.revision, t.production_certified, t.certification_issues
                     FROM server_reports r JOIN deployment_targets t
                       ON t.tenant_id=r.tenant_id AND t.id=r.id
                     WHERE r.tenant_id=$1 AND r.id=$2",
                    &[&tenant_id, &target_id],
                )
                .await
                .map_err(database_error)?;
            return server_detail_from_row(&row);
        }

        let issues = target
            .production_certification_issues()
            .into_iter()
            .map(|issue| format!("{issue:?}"))
            .collect::<Vec<_>>();
        let production_certified = issues.is_empty();
        let topology = target.spec.topology.as_str();
        let public_url = target.spec.public_url.to_string();
        let target_id = target.metadata.id.clone();
        let label = target.metadata.label.clone();
        transaction
            .query_one(
                "INSERT INTO deployment_targets
                   (tenant_id, id, label, config, revision, production_certified, certification_issues)
                 VALUES ($1, $2, $3, $4, 1, $5, $6)
                 ON CONFLICT (tenant_id, id) DO UPDATE SET
                   label=EXCLUDED.label, config=EXCLUDED.config,
                   revision=deployment_targets.revision + 1,
                   production_certified=EXCLUDED.production_certified,
                   certification_issues=EXCLUDED.certification_issues, updated_at=now()
                 RETURNING revision",
                &[
                    &tenant_id,
                    &target_id,
                    &label,
                    &config,
                    &production_certified,
                    &issues,
                ],
            )
            .await
            .map_err(database_error)?;
        transaction
            .execute(
                "INSERT INTO server_reports
                   (tenant_id, id, label, topology, public_url, health)
                 VALUES ($1, $2, $3, $4, $5, 'unknown')
                 ON CONFLICT (tenant_id, id) DO UPDATE SET
                   label=EXCLUDED.label, topology=EXCLUDED.topology, public_url=EXCLUDED.public_url",
                &[&tenant_id, &target_id, &label, &topology, &public_url],
            )
            .await
            .map_err(database_error)?;
        let row = transaction
            .query_one(
                "SELECT r.*, t.revision, t.production_certified, t.certification_issues
                 FROM server_reports r JOIN deployment_targets t
                   ON t.tenant_id=r.tenant_id AND t.id=r.id
                 WHERE r.tenant_id=$1 AND r.id=$2",
                &[&tenant_id, &target_id],
            )
            .await
            .map_err(database_error)?;
        let detail = server_detail_from_row(&row)?;
        let response = serde_json::to_value(&detail)
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .execute(
                "INSERT INTO target_registrations
                   (tenant_id, idempotency_key, request_hash, target_id, response)
                 VALUES ($1, $2, $3, $4, $5)",
                &[
                    &tenant_id,
                    &idempotency_key,
                    &request_hash,
                    &target_id,
                    &response,
                ],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(detail)
    }

    async fn list_servers(&self, tenant_id: &str) -> Result<Vec<ServerSummary>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let rows = transaction
            .query(
                "SELECT id, label, topology, public_url, health, release_digest, release_unknown,
                   last_seen_at
                 FROM server_reports WHERE tenant_id=$1 ORDER BY label",
                &[&tenant_id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        rows.iter().map(server_from_row).collect()
    }

    async fn get_server(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<ServerDetail>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let row = transaction
            .query_opt(
                "SELECT r.*, t.revision, t.production_certified, t.certification_issues
                 FROM server_reports r JOIN deployment_targets t
                   ON t.tenant_id=r.tenant_id AND t.id=r.id
                 WHERE r.tenant_id=$1 AND r.id=$2",
                &[&tenant_id, &target_id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        row.map(|row| server_detail_from_row(&row)).transpose()
    }

    async fn get_deployment_target(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<(DeploymentTarget, i64)>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let row = transaction
            .query_opt(
                "SELECT config, revision FROM deployment_targets WHERE tenant_id=$1 AND id=$2",
                &[&tenant_id, &target_id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        row.map(|row| {
            serde_json::from_value(row.get("config"))
                .map(|target| (target, row.get("revision")))
                .map_err(|error| StoreError::Database(error.to_string()))
        })
        .transpose()
    }

    async fn list_logs(
        &self,
        tenant_id: &str,
        target_id: &str,
        limit: usize,
    ) -> Result<Vec<LogEntry>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let limit = i64::try_from(limit.min(1000)).unwrap_or(1000);
        let rows = transaction
            .query(
                "SELECT id, target_id, timestamp, level, component, message FROM log_entries
                 WHERE tenant_id=$1 AND target_id=$2 ORDER BY id DESC LIMIT $3",
                &[&tenant_id, &target_id, &limit],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(rows
            .iter()
            .map(|row| LogEntry {
                id: row.get("id"),
                server_id: row.get("target_id"),
                timestamp: row.get("timestamp"),
                level: row.get("level"),
                component: row.get("component"),
                message: row.get("message"),
            })
            .collect())
    }

    async fn list_backups(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Vec<RecoveryPoint>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let rows = transaction
            .query(
                "SELECT id, target_id, created_at, kind, manifest_sha256, size_bytes, verified
                 FROM recovery_points WHERE tenant_id=$1 AND target_id=$2 ORDER BY created_at DESC",
                &[&tenant_id, &target_id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        rows.iter().map(recovery_point_from_row).collect()
    }

    async fn list_release_bundles(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Vec<ReleaseBundle>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let rows = transaction
            .query(
                "SELECT image, first_active_at, last_active_at
                 FROM release_bundles WHERE tenant_id=$1 AND target_id=$2
                 ORDER BY last_active_at DESC, image",
                &[&tenant_id, &target_id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(rows
            .iter()
            .map(|row| ReleaseBundle {
                image: row.get("image"),
                first_active_at: row.get("first_active_at"),
                last_active_at: row.get("last_active_at"),
            })
            .collect())
    }

    async fn create_operation(&self, input: NewOperation) -> Result<Operation, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, &input.tenant_id).await?;
        let kind = serde_json::to_value(input.kind)
            .map_err(|error| StoreError::Database(error.to_string()))?
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let id = Uuid::new_v4();
        let row = transaction
            .query_one(
                "INSERT INTO operations
                   (id, tenant_id, target_id, kind, state, request, created_by, idempotency_key)
                 VALUES ($1,$2,$3,$4,'queued',$5,$6,$7)
                 ON CONFLICT (tenant_id, idempotency_key) DO UPDATE
                   SET idempotency_key=EXCLUDED.idempotency_key
                 RETURNING *, (xmax = 0) AS inserted",
                &[
                    &id,
                    &input.tenant_id,
                    &input.target_id,
                    &kind,
                    &input.request,
                    &input.created_by,
                    &input.idempotency_key,
                ],
            )
            .await
            .map_err(database_error)?;
        let inserted: bool = row.get("inserted");
        let operation = operation_from_row(&row)?;
        if operation.target_id != input.target_id
            || operation.kind != input.kind
            || operation.request != input.request
        {
            return Err(StoreError::IdempotencyConflict);
        }
        if inserted && input.kind.requires_admin_lease() {
            let token = input
                .admin_lease
                .as_deref()
                .ok_or(StoreError::AdminLeaseInvalid)?;
            let changed = transaction
                .execute(
                    "UPDATE admin_leases SET consumed_at=now()
                     WHERE token_hash=$1 AND tenant_id=$2 AND subject=$3 AND target_id=$4
                       AND operation=$5 AND expires_at>now() AND consumed_at IS NULL",
                    &[
                        &hash_token(token),
                        &input.tenant_id,
                        &input.created_by,
                        &input.target_id,
                        &kind,
                    ],
                )
                .await
                .map_err(database_error)?;
            if changed != 1 {
                return Err(StoreError::AdminLeaseInvalid);
            }
        }
        transaction.commit().await.map_err(database_error)?;
        Ok(operation)
    }

    async fn operation_by_idempotency(
        &self,
        tenant_id: &str,
        idempotency_key: &str,
    ) -> Result<Option<Operation>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let row = transaction
            .query_opt(
                "SELECT * FROM operations WHERE tenant_id=$1 AND idempotency_key=$2",
                &[&tenant_id, &idempotency_key],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        row.map(|row| operation_from_row(&row)).transpose()
    }

    async fn get_operation(
        &self,
        tenant_id: &str,
        id: Uuid,
    ) -> Result<Option<Operation>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let row = transaction
            .query_opt(
                "SELECT * FROM operations WHERE tenant_id=$1 AND id=$2",
                &[&tenant_id, &id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        row.map(|row| operation_from_row(&row)).transpose()
    }

    async fn cancel_operation(&self, tenant_id: &str, id: Uuid) -> Result<Operation, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        // The `state='queued'` predicate is the whole concurrency story: an
        // agent claim flips the row to `validating` in the same table, so a
        // cancel racing a claim loses here rather than double-transitioning.
        // `operations_append_event` writes the SSE event for the state change.
        let row = transaction
            .query_opt(
                "UPDATE operations SET state='cancelled', updated_at=now()
                 WHERE tenant_id=$1 AND id=$2 AND state='queued' RETURNING *",
                &[&tenant_id, &id],
            )
            .await
            .map_err(database_error)?;
        if let Some(row) = row {
            transaction.commit().await.map_err(database_error)?;
            return operation_from_row(&row);
        }
        Err(unchanged_operation(&transaction, tenant_id, id).await?)
    }

    async fn list_operations(
        &self,
        tenant_id: &str,
        target_id: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<Operation>, i64), StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        // Read the cursor first. A change racing with the page can be seen twice
        // and reconciled by version, but must not fall between the page and SSE.
        let cursor: i64 = transaction
            .query_one(
                "SELECT COALESCE(MAX(id), 0) FROM operation_events WHERE tenant_id=$1",
                &[&tenant_id],
            )
            .await
            .map_err(database_error)?
            .get(0);
        // `$2::text IS NULL` keeps one prepared statement for both the whole
        // fleet and a single target.
        let rows = transaction
            .query(
                "SELECT * FROM operations
                 WHERE tenant_id=$1 AND ($2::text IS NULL OR target_id=$2)
                 ORDER BY created_at DESC, id DESC LIMIT $3",
                &[&tenant_id, &target_id, &(limit as i64)],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok((
            rows.iter()
                .map(operation_from_row)
                .collect::<Result<_, _>>()?,
            cursor,
        ))
    }

    async fn list_operation_events(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
    ) -> Result<Vec<OperationEvent>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let rows = transaction
            .query(
                "SELECT id, operation_id, target_id, state, created_at, message
                 FROM operation_events WHERE tenant_id=$1 AND operation_id=$2
                 ORDER BY id LIMIT 1000",
                &[&tenant_id, &operation_id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        rows.iter().map(event_from_row).collect()
    }

    async fn events_after(
        &self,
        tenant_id: &str,
        event_id: i64,
    ) -> Result<Vec<OperationEvent>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let rows = transaction
            .query(
                "SELECT id, operation_id, target_id, state, created_at, message
                 FROM operation_events WHERE tenant_id=$1 AND id>$2 ORDER BY id LIMIT 1000",
                &[&tenant_id, &event_id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        rows.iter().map(event_from_row).collect()
    }

    async fn create_admin_lease(
        &self,
        tenant_id: &str,
        subject: &str,
        target_id: &str,
        operation: OperationKind,
        ttl: Duration,
    ) -> Result<AdminLease, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let token = Uuid::new_v4().to_string();
        let token_hash = hash_token(&token);
        let expires_at = Utc::now() + ttl;
        let operation = operation_kind_string(operation);
        transaction
            .execute(
                "INSERT INTO admin_leases
                 (token_hash, tenant_id, subject, target_id, operation, expires_at)
                 VALUES ($1,$2,$3,$4,$5,$6)",
                &[
                    &token_hash,
                    &tenant_id,
                    &subject,
                    &target_id,
                    &operation,
                    &expires_at,
                ],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(AdminLease { token, expires_at })
    }

    async fn validate_admin_lease(
        &self,
        tenant_id: &str,
        subject: &str,
        target_id: &str,
        operation: OperationKind,
        token: &str,
    ) -> Result<bool, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let operation = operation_kind_string(operation);
        let row = transaction
            .query_one(
                "SELECT EXISTS(SELECT 1 FROM admin_leases
                 WHERE token_hash=$1 AND tenant_id=$2 AND subject=$3 AND target_id=$4
                   AND operation=$5 AND expires_at>now() AND consumed_at IS NULL)",
                &[
                    &hash_token(token),
                    &tenant_id,
                    &subject,
                    &target_id,
                    &operation,
                ],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(row.get(0))
    }

    async fn create_enrollment_token(
        &self,
        tenant_id: &str,
        target_id: &str,
        created_by: &str,
        ttl: Duration,
    ) -> Result<EnrollmentToken, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let token = Uuid::new_v4().to_string();
        let token_hash = hash_token(&token);
        let expires_at = Utc::now() + ttl;
        transaction
            .execute(
                "INSERT INTO agent_enrollment_tokens
                 (token_hash, tenant_id, target_id, created_by, expires_at)
                 VALUES ($1,$2,$3,$4,$5)",
                &[
                    &token_hash,
                    &tenant_id,
                    &target_id,
                    &created_by,
                    &expires_at,
                ],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(EnrollmentToken { token, expires_at })
    }

    async fn consume_enrollment(&self, token: &str) -> Result<EnrollmentGrant, StoreError> {
        let mut client = self.client().await?;
        // A credential lookup: the enrollment token IS the secret, and the row
        // is what tells us which tenant it belongs to. There is no tenant to
        // bind before running it — see `cross_tenant_scope`.
        let transaction = cross_tenant_scope(&mut client).await?;
        let row = transaction
            .query_opt(
                "UPDATE agent_enrollment_tokens SET consumed_at=now()
                 WHERE token_hash=$1 AND expires_at>now() AND consumed_at IS NULL
                 RETURNING tenant_id, target_id",
                &[&hash_token(token)],
            )
            .await
            .map_err(database_error)?
            .ok_or(StoreError::NotFound)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(EnrollmentGrant {
            tenant_id: row.get("tenant_id"),
            target_id: row.get("target_id"),
        })
    }

    async fn register_agent(
        &self,
        grant: &EnrollmentGrant,
        agent_id: &str,
        certificate_fingerprint: &str,
        certificate_expires_at: DateTime<Utc>,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, &grant.tenant_id).await?;
        transaction
            .execute(
                "INSERT INTO deploy_agents
                 (agent_id, tenant_id, target_id, certificate_fingerprint, certificate_expires_at)
                 VALUES ($1,$2,$3,$4,$5)
                 ON CONFLICT (tenant_id, target_id, agent_id) DO UPDATE SET
                   certificate_fingerprint=EXCLUDED.certificate_fingerprint,
                   certificate_expires_at=EXCLUDED.certificate_expires_at,
                   revoked_at=NULL, updated_at=now()",
                &[
                    &agent_id,
                    &grant.tenant_id,
                    &grant.target_id,
                    &certificate_fingerprint,
                    &certificate_expires_at,
                ],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(())
    }

    async fn authenticate_agent(
        &self,
        agent_id: &str,
        target_id: &str,
        certificate_fingerprint: &str,
    ) -> Result<Option<AgentIdentity>, StoreError> {
        let mut client = self.client().await?;
        // The other credential lookup. The agent presents its certificate
        // fingerprint and the row answers WHICH tenant it belongs to, so the
        // tenant cannot be bound before the query — see `cross_tenant_scope`.
        let transaction = cross_tenant_scope(&mut client).await?;
        let row = transaction
            .query_opt(
                "SELECT tenant_id, target_id, agent_id FROM deploy_agents
                 WHERE agent_id=$1 AND target_id=$2 AND certificate_fingerprint=$3
                   AND certificate_expires_at>now() AND revoked_at IS NULL",
                &[&agent_id, &target_id, &certificate_fingerprint],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(row.map(|row| AgentIdentity {
            tenant_id: row.get("tenant_id"),
            target_id: row.get("target_id"),
            agent_id: row.get("agent_id"),
        }))
    }

    async fn record_agent_heartbeat(
        &self,
        tenant_id: &str,
        target_id: &str,
        ready: Option<bool>,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let updated = transaction
            .execute(
                "UPDATE server_reports SET health=CASE $3::boolean
                    WHEN true THEN 'healthy' WHEN false THEN 'unavailable' ELSE 'unknown' END,
                    last_seen_at=now() WHERE tenant_id=$1 AND id=$2",
                &[&tenant_id, &target_id, &ready],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        if updated == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    async fn log_cursor(
        &self,
        tenant_id: &str,
        target_id: &str,
    ) -> Result<Option<LogCursor>, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let row = transaction
            .query_opt(
                "SELECT source_timestamp, lines FROM log_cursors
                 WHERE tenant_id=$1 AND target_id=$2",
                &[&tenant_id, &target_id],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(row.map(|row| LogCursor {
            timestamp: row.get("source_timestamp"),
            lines: u32::try_from(row.get::<_, i64>("lines")).unwrap_or(u32::MAX),
        }))
    }

    async fn claim_operation_for_target(
        &self,
        tenant_id: &str,
        target_id: &str,
        worker: &AgentWorker,
        lease_seconds: i64,
    ) -> Result<Option<ClaimedOperation>, StoreError> {
        let owner = worker.lease_owner();
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let unanswered = transaction
            .query_opt(
                "UPDATE operations SET lease_owner=$1,
                   lease_expires_at=now() + make_interval(secs => $2::bigint), updated_at=now()
                 WHERE id=(
                   SELECT id FROM operations
                   WHERE tenant_id=$3 AND target_id=$4 AND state='reconciling'
                     AND dispatched_agent=$5 AND dispatched_payload IS NOT NULL
                     AND (lease_expires_at IS NULL OR lease_expires_at<=now())
                   ORDER BY created_at
                   FOR UPDATE SKIP LOCKED LIMIT 1
                 ) RETURNING *",
                &[&owner, &lease_seconds, &tenant_id, &target_id, &worker.agent_id],
            )
            .await
            .map_err(database_error)?;
        let row = match unanswered {
            Some(row) => Some(row),
            None => transaction
                .query_opt(
                    "WITH candidate AS (
                       SELECT o.id, o.tenant_id, o.target_id FROM operations o
                       WHERE o.state='queued' AND o.tenant_id=$3 AND o.target_id=$4
                       ORDER BY o.created_at
                       FOR UPDATE SKIP LOCKED LIMIT 1
                     ), acquired AS (
                       INSERT INTO target_operation_locks (tenant_id, target_id, operation_id)
                       SELECT tenant_id, target_id, id FROM candidate
                       ON CONFLICT (tenant_id, target_id) DO NOTHING
                       RETURNING tenant_id, target_id, operation_id
                     )
                     UPDATE operations o SET state='validating', lease_owner=$1,
                       lease_expires_at=now() + make_interval(secs => $2::bigint), updated_at=now()
                     FROM acquired a WHERE o.id=a.operation_id RETURNING o.*",
                    &[&owner, &lease_seconds, &tenant_id, &target_id],
                )
                .await
                .map_err(database_error)?,
        };
        transaction.commit().await.map_err(database_error)?;
        row.map(|row| {
            let operation = operation_from_row(&row)?;
            let dispatched_payload = (operation.state == OperationState::Reconciling)
                .then(|| row.get("dispatched_payload"))
                .flatten();
            Ok(ClaimedOperation {
                operation,
                dispatched_payload,
            })
        })
        .transpose()
    }

    async fn dispatch_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        payload: &Value,
    ) -> Result<Operation, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let row = transaction
            .query_opt(
                "UPDATE operations SET state='executing', dispatched_agent=$3,
                   dispatched_payload=$4, updated_at=now()
                 WHERE id=$1 AND lease_owner=$2 AND lease_expires_at>now()
                   AND state='preparing' RETURNING *",
                &[
                    &operation_id,
                    &worker.lease_owner(),
                    &worker.agent_id,
                    payload,
                ],
            )
            .await
            .map_err(database_error)?
            .ok_or(StoreError::NotFound)?;
        transaction.commit().await.map_err(database_error)?;
        operation_from_row(&row)
    }

    async fn heartbeat_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        lease_seconds: i64,
    ) -> Result<bool, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let renewed = transaction
            .execute(
                "UPDATE operations SET lease_expires_at=now() + make_interval(secs => $3::bigint), updated_at=now()
                 WHERE id=$1 AND lease_owner=$2 AND lease_expires_at>now()",
                &[&operation_id, &worker.lease_owner(), &lease_seconds],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(renewed == 1)
    }

    async fn transition_operation(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        next: OperationState,
        result: Option<Value>,
        error: Option<OpsErrorBody>,
    ) -> Result<Operation, StoreError> {
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let row = transaction
            .query_opt(
                "SELECT * FROM operations WHERE id=$1 AND (
                   (lease_owner=$2 AND lease_expires_at>now())
                   OR (dispatched_agent=$3 AND state IN ('executing','verifying','reconciling'))
                 ) FOR UPDATE",
                &[&operation_id, &worker.lease_owner(), &worker.agent_id],
            )
            .await
            .map_err(database_error)?
            .ok_or(StoreError::NotFound)?;
        let current = operation_from_row(&row)?;
        if !current.state.can_transition_to(next) {
            return Err(StoreError::InvalidTransition);
        }
        let settlement = Settlement::of(&current, next, result)?;
        let error_value = error
            .map(serde_json::to_value)
            .transpose()
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let row = transaction
            .query_one(
                "UPDATE operations SET state=$2, result=$3, error=$4, updated_at=now(),
                   lease_owner=CASE WHEN $5 THEN NULL ELSE lease_owner END,
                   lease_expires_at=CASE WHEN $5 THEN NULL ELSE lease_expires_at END
                 WHERE id=$1 RETURNING *",
                &[
                    &operation_id,
                    &operation_state_string(next),
                    &settlement.result,
                    &error_value,
                    &next.is_terminal(),
                ],
            )
            .await
            .map_err(database_error)?;
        if next.is_terminal() {
            transaction
                .execute(
                    "DELETE FROM target_operation_locks WHERE operation_id=$1",
                    &[&operation_id],
                )
                .await
                .map_err(database_error)?;
        }
        settlement.store(&transaction, &current).await?;
        transaction.commit().await.map_err(database_error)?;
        operation_from_row(&row)
    }

    async fn mark_result_unknown(
        &self,
        tenant_id: &str,
        operation_id: Uuid,
        worker: &AgentWorker,
        error: OpsErrorBody,
    ) -> Result<bool, StoreError> {
        let error =
            serde_json::to_value(error).map_err(|error| StoreError::Database(error.to_string()))?;
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let marked = transaction
            .execute(
                "UPDATE operations SET state='reconciling', error=$3, lease_owner=NULL,
                   lease_expires_at=NULL, updated_at=now()
                 WHERE id=$1 AND lease_owner=$2 AND lease_expires_at>now()
                   AND state IN ('executing','verifying','reconciling')",
                &[&operation_id, &worker.lease_owner(), &error],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(marked == 1)
    }

    async fn close_operation(
        &self,
        tenant_id: &str,
        id: Uuid,
        closed_by: &str,
    ) -> Result<Operation, StoreError> {
        let error = serde_json::to_value(closed_error(closed_by))
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let mut client = self.client().await?;
        let transaction = tenant_scope(&mut client, tenant_id).await?;
        let row = transaction
            .query_opt(
                "UPDATE operations SET state='failed', error=$3, lease_owner=NULL,
                   lease_expires_at=NULL, updated_at=now()
                 WHERE tenant_id=$1 AND id=$2 AND state='reconciling' RETURNING *",
                &[&tenant_id, &id, &error],
            )
            .await
            .map_err(database_error)?;
        let Some(row) = row else {
            return Err(unchanged_operation(&transaction, tenant_id, id).await?);
        };
        let operation = operation_from_row(&row)?;
        transaction
            .execute(
                "DELETE FROM target_operation_locks WHERE operation_id=$1",
                &[&id],
            )
            .await
            .map_err(database_error)?;
        if operation.kind.activates_release() {
            transaction
                .execute(
                    "UPDATE server_reports SET release_unknown=TRUE WHERE tenant_id=$1 AND id=$2",
                    &[&tenant_id, &operation.target_id],
                )
                .await
                .map_err(database_error)?;
        }
        transaction.commit().await.map_err(database_error)?;
        Ok(operation)
    }

    async fn expire_leases(&self) -> Result<u64, StoreError> {
        let error = serde_json::to_value(result_unknown_error())
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let mut client = self.client().await?;
        // Cross-tenant on purpose: a lease expires on wall-clock time, not on
        // whose tenant it belongs to, and a per-tenant sweep would need a list
        // of tenants that only this query can produce.
        let transaction = cross_tenant_scope(&mut client).await?;
        let settled: i64 = transaction
            .query_one(
                "WITH expired AS (
                   SELECT id FROM operations
                   WHERE state IN ('validating','preparing','executing','verifying')
                     AND lease_expires_at<=now()
                   FOR UPDATE SKIP LOCKED
                 ), settled AS (
                   UPDATE operations o SET
                     state=CASE WHEN o.state IN ('validating','preparing')
                       THEN 'queued' ELSE 'reconciling' END,
                     error=CASE WHEN o.state IN ('validating','preparing')
                       THEN o.error ELSE $1 END,
                     lease_owner=NULL, lease_expires_at=NULL, updated_at=now()
                   FROM expired e WHERE o.id=e.id
                   RETURNING o.id, o.state
                 ), freed AS (
                   DELETE FROM target_operation_locks l USING settled s
                   WHERE l.operation_id=s.id AND s.state='queued'
                 )
                 SELECT count(*) FROM settled",
                &[&error],
            )
            .await
            .map_err(database_error)?
            .get(0);
        transaction.commit().await.map_err(database_error)?;
        Ok(settled.unsigned_abs())
    }

    async fn delete_expired_logs(
        &self,
        retention: Duration,
        limit: usize,
    ) -> Result<usize, StoreError> {
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let mut client = self.client().await?;
        // Cross-tenant on purpose: retention is the controller's setting, and a
        // tenant that is not used any more has logs that expire too.
        let transaction = cross_tenant_scope(&mut client).await?;
        let deleted = transaction
            .execute(
                "WITH expired AS (
                   SELECT id FROM log_entries
                   WHERE collected_at<=now() - make_interval(secs => $1::bigint)
                   ORDER BY collected_at LIMIT $2
                   FOR UPDATE SKIP LOCKED
                 )
                 DELETE FROM log_entries l USING expired e WHERE l.id=e.id",
                &[&retention.num_seconds(), &limit],
            )
            .await
            .map_err(database_error)?;
        transaction.commit().await.map_err(database_error)?;
        Ok(usize::try_from(deleted).unwrap_or(usize::MAX))
    }
}

/// Why an operation in the wrong state was not changed: "no such operation" and
/// "it is past that" are told apart, because only the second one is worth
/// explaining to the user.
async fn unchanged_operation(
    transaction: &deadpool_postgres::Transaction<'_>,
    tenant_id: &str,
    id: Uuid,
) -> Result<StoreError, StoreError> {
    let exists = transaction
        .query_opt(
            "SELECT 1 FROM operations WHERE tenant_id=$1 AND id=$2",
            &[&tenant_id, &id],
        )
        .await
        .map_err(database_error)?
        .is_some();
    Ok(if exists {
        StoreError::InvalidTransition
    } else {
        StoreError::NotFound
    })
}

/// What an operation's new state changes besides the operation itself. Built
/// before either store writes anything, so a result that does not validate
/// changes nothing.
#[derive(Default)]
struct Settlement {
    /// What the operation keeps as its result.
    result: Option<Value>,
    recovery_points: Vec<RecoveryPoint>,
    release_digest: Option<String>,
    release_unknown: Option<bool>,
    agent_bundle: Option<String>,
    log_lines: Vec<(DateTime<Utc>, String)>,
    log_cursor: Option<LogCursor>,
}

impl Settlement {
    fn of(
        operation: &Operation,
        next: OperationState,
        result: Option<Value>,
    ) -> Result<Self, StoreError> {
        let mut settlement = Self {
            result,
            ..Self::default()
        };
        if !next.is_terminal() {
            return Ok(settlement);
        }
        let result = settlement.result.as_ref();
        let succeeded = next == OperationState::Succeeded;
        match operation.kind {
            // A backup that failed half way still reports what it finished.
            OperationKind::Backup
                if succeeded || result.is_some_and(|r| r.get("recoveryPoints").is_some()) =>
            {
                settlement.recovery_points = recovery_points_from_result(operation, result)?;
            }
            OperationKind::Deploy | OperationKind::Upgrade | OperationKind::Rollback => {
                if succeeded || next == OperationState::RolledBack {
                    settlement.release_digest = release_image(result, "serverImage");
                    settlement.agent_bundle = release_image(result, "agentBundleImage");
                    settlement.release_unknown = Some(false);
                } else if is_running_release_unknown(result) {
                    settlement.release_unknown = Some(true);
                }
            }
            OperationKind::CollectLogs if succeeded => {
                let collected = collected_logs(result)?;
                settlement.result = Some(json!({
                    "collected": collected.lines.len(),
                    "truncated": collected.truncated,
                    "cursor": collected.cursor,
                }));
                settlement.log_cursor = collected.cursor;
                settlement.log_lines = collected
                    .lines
                    .into_iter()
                    .map(|line| {
                        let at = DateTime::parse_from_rfc3339(&line.timestamp).map_err(|error| {
                            StoreError::Database(format!("invalid collected log line: {error}"))
                        })?;
                        Ok((at.with_timezone(&Utc), bounded_log_line(line.message)))
                    })
                    .collect::<Result<_, StoreError>>()?;
            }
            _ => {}
        }
        Ok(settlement)
    }

    fn apply_to(self, data: &mut MemoryData, operation: &Operation) {
        let target = (operation.tenant_id.clone(), operation.target_id.clone());
        for point in self.recovery_points {
            data.recovery_points.retain(|(tenant, existing)| {
                tenant != &operation.tenant_id
                    || existing.server_id != operation.target_id
                    || existing.id != point.id
            });
            data.recovery_points
                .push((operation.tenant_id.clone(), point));
        }
        for (timestamp, message) in self.log_lines {
            data.next_log_id += 1;
            let entry = LogEntry {
                id: data.next_log_id,
                server_id: operation.target_id.clone(),
                timestamp,
                level: "info".into(),
                component: "cognia-server".into(),
                message,
            };
            data.logs.push(MemoryLog {
                tenant_id: operation.tenant_id.clone(),
                collected_at: Utc::now(),
                entry,
            });
        }
        if let Some(cursor) = self.log_cursor {
            data.log_cursors.insert(target.clone(), cursor);
        }
        if let Some(server) = data.servers.get_mut(&target) {
            if self.release_digest.is_some() {
                server.summary.release_digest = self.release_digest;
            }
            if let Some(unknown) = self.release_unknown {
                server.summary.release_unknown = unknown;
            }
        }
        if let Some(image) = self.agent_bundle {
            let bundles = data.release_bundles.entry(target).or_default();
            let now = Utc::now();
            let first_active_at = match bundles.iter().position(|bundle| bundle.image == image) {
                Some(index) => bundles.remove(index).first_active_at,
                None => now,
            };
            bundles.insert(
                0,
                ReleaseBundle {
                    image,
                    first_active_at,
                    last_active_at: now,
                },
            );
            bundles.truncate(KEPT_RELEASE_BUNDLES as usize);
        }
    }

    async fn store(
        &self,
        transaction: &deadpool_postgres::Transaction<'_>,
        operation: &Operation,
    ) -> Result<(), StoreError> {
        let (tenant_id, target_id) = (&operation.tenant_id, &operation.target_id);
        if self.release_digest.is_some() || self.release_unknown.is_some() {
            transaction
                .execute(
                    "UPDATE server_reports SET release_digest=COALESCE($3, release_digest),
                       release_unknown=COALESCE($4, release_unknown)
                     WHERE tenant_id=$1 AND id=$2",
                    &[
                        tenant_id,
                        target_id,
                        &self.release_digest,
                        &self.release_unknown,
                    ],
                )
                .await
                .map_err(database_error)?;
        }
        if let Some(image) = &self.agent_bundle {
            transaction
                .execute(
                    "INSERT INTO release_bundles (tenant_id, target_id, image)
                     VALUES ($1,$2,$3)
                     ON CONFLICT (tenant_id, target_id, image)
                     DO UPDATE SET last_active_at=now()",
                    &[tenant_id, target_id, image],
                )
                .await
                .map_err(database_error)?;
            transaction
                .execute(
                    "DELETE FROM release_bundles
                     WHERE tenant_id=$1 AND target_id=$2 AND image NOT IN (
                       SELECT image FROM release_bundles
                       WHERE tenant_id=$1 AND target_id=$2
                       ORDER BY last_active_at DESC, image
                       LIMIT $3
                     )",
                    &[tenant_id, target_id, &KEPT_RELEASE_BUNDLES],
                )
                .await
                .map_err(database_error)?;
        }
        for point in &self.recovery_points {
            let kind = serde_json::to_value(point.kind)
                .map_err(|error| StoreError::Database(error.to_string()))?
                .as_str()
                .unwrap_or_default()
                .to_owned();
            transaction
                .execute(
                    "INSERT INTO recovery_points
                       (tenant_id, target_id, id, kind, manifest_sha256, size_bytes, verified, created_at)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                     ON CONFLICT (tenant_id, target_id, id) DO UPDATE SET
                       kind=EXCLUDED.kind,
                       manifest_sha256=EXCLUDED.manifest_sha256,
                       size_bytes=EXCLUDED.size_bytes,
                       verified=EXCLUDED.verified,
                       created_at=EXCLUDED.created_at",
                    &[
                        tenant_id,
                        target_id,
                        &point.id,
                        &kind,
                        &point.manifest_sha256,
                        &point.size_bytes,
                        &point.verified,
                        &point.created_at,
                    ],
                )
                .await
                .map_err(database_error)?;
        }
        if !self.log_lines.is_empty() {
            let (timestamps, messages): (Vec<_>, Vec<_>) = self
                .log_lines
                .iter()
                .map(|(timestamp, message)| (*timestamp, message.as_str()))
                .unzip();
            transaction
                .execute(
                    "INSERT INTO log_entries
                       (tenant_id, target_id, timestamp, level, component, message)
                     SELECT $1, $2, line.at, 'info', 'cognia-server', line.message
                     FROM unnest($3::timestamptz[], $4::text[])
                       WITH ORDINALITY AS line(at, message, position)
                     ORDER BY line.position",
                    &[tenant_id, target_id, &timestamps, &messages],
                )
                .await
                .map_err(database_error)?;
        }
        if let Some(cursor) = &self.log_cursor {
            transaction
                .execute(
                    "INSERT INTO log_cursors (tenant_id, target_id, source_timestamp, lines)
                     VALUES ($1,$2,$3,$4)
                     ON CONFLICT (tenant_id, target_id) DO UPDATE SET
                       source_timestamp=EXCLUDED.source_timestamp, lines=EXCLUDED.lines",
                    &[
                        tenant_id,
                        target_id,
                        &cursor.timestamp,
                        &i64::from(cursor.lines),
                    ],
                )
                .await
                .map_err(database_error)?;
        }
        Ok(())
    }
}

/// The current bundle plus the ones a release may retain.
const KEPT_RELEASE_BUNDLES: i64 = RETAINED_AGENT_BUNDLE_LIMIT as i64 + 1;

/// The digest-pinned image in `field` of the release a deploy, upgrade or
/// rollback left running: its own, or the one it put back.
fn release_image(result: Option<&Value>, field: &str) -> Option<String> {
    let result = result?;
    result
        .get("release")
        .or_else(|| result.get("restoredRelease"))
        .and_then(|release| release.get(field))
        .and_then(Value::as_str)
        .filter(|image| cognia_deployment::image_digest(image).is_some())
        .map(str::to_owned)
}

fn collected_logs(result: Option<&Value>) -> Result<CollectedLogs, StoreError> {
    serde_json::from_value(result.cloned().unwrap_or_default())
        .map_err(|error| StoreError::Database(format!("invalid collect-logs result: {error}")))
}

fn bounded_log_line(mut line: String) -> String {
    let mut end = line.len().min(64 * 1024);
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    line.truncate(end);
    line
}

fn recovery_points_from_result(
    operation: &Operation,
    result: Option<&Value>,
) -> Result<Vec<RecoveryPoint>, StoreError> {
    let report: AgentBackupResult = serde_json::from_value(
        result
            .cloned()
            .ok_or_else(|| StoreError::Database("backup result is missing".into()))?,
    )
    .map_err(|error| StoreError::Database(format!("invalid backup result: {error}")))?;
    if report.recovery_points.is_empty() {
        return Err(StoreError::Database(
            "backup result contains no recovery points".into(),
        ));
    }
    report
        .recovery_points
        .into_iter()
        .map(|point| {
            if point.id.is_empty()
                || point.id.len() > 128
                || point.size_bytes < 0
                || point.manifest_sha256.len() != 64
                || !point
                    .manifest_sha256
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit())
            {
                return Err(StoreError::Database(
                    "backup recovery point failed validation".into(),
                ));
            }
            Ok(RecoveryPoint {
                id: point.id,
                server_id: operation.target_id.clone(),
                created_at: point.created_at,
                kind: point.kind,
                manifest_sha256: point.manifest_sha256,
                size_bytes: point.size_bytes,
                verified: point.verified,
            })
        })
        .collect()
}

fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn database_error(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

fn operation_kind_string(kind: OperationKind) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

fn operation_state_string(state: OperationState) -> String {
    serde_json::to_value(state)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

fn operation_from_row(row: &Row) -> Result<Operation, StoreError> {
    let kind: String = row.get("kind");
    let state: String = row.get("state");
    Ok(Operation {
        id: row.get("id"),
        tenant_id: row.get("tenant_id"),
        target_id: row.get("target_id"),
        kind: serde_json::from_value(Value::String(kind))
            .map_err(|error| StoreError::Database(error.to_string()))?,
        state: serde_json::from_value(Value::String(state))
            .map_err(|error| StoreError::Database(error.to_string()))?,
        request: row.get("request"),
        result: row.get("result"),
        error: row
            .get::<_, Option<Value>>("error")
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| StoreError::Database(error.to_string()))?,
        created_by: row.get("created_by"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

fn current_summary(mut summary: ServerSummary) -> ServerSummary {
    // Three missed 20-second agent heartbeats invalidate the last workload check.
    if summary
        .last_seen_at
        .is_some_and(|seen| seen <= Utc::now() - Duration::seconds(60))
    {
        summary.health = ServerHealth::Unavailable;
    }
    summary
}

fn server_from_row(row: &Row) -> Result<ServerSummary, StoreError> {
    let health: String = row.get("health");
    Ok(current_summary(ServerSummary {
        id: row.get("id"),
        label: row.get("label"),
        topology: row.get("topology"),
        public_url: row.get("public_url"),
        health: serde_json::from_value(Value::String(health))
            .map_err(|error| StoreError::Database(error.to_string()))?,
        release_digest: row.get("release_digest"),
        release_unknown: row.get("release_unknown"),
        last_seen_at: row.get("last_seen_at"),
    }))
}

fn server_detail_from_row(row: &Row) -> Result<ServerDetail, StoreError> {
    let topology: String = row.get("topology");
    let topology: DeploymentTopology = serde_json::from_value(Value::String(topology))
        .map_err(|error| StoreError::Database(error.to_string()))?;
    Ok(ServerDetail {
        summary: server_from_row(row)?,
        target_revision: row.get("revision"),
        production_certified: row.get("production_certified"),
        certification_issues: row.get("certification_issues"),
        capabilities: topology.into(),
    })
}

fn target_detail(target: &DeploymentTarget, revision: i64) -> ServerDetail {
    let certification_issues = target
        .production_certification_issues()
        .into_iter()
        .map(|issue| format!("{issue:?}"))
        .collect::<Vec<_>>();
    ServerDetail {
        summary: ServerSummary {
            id: target.metadata.id.clone(),
            label: target.metadata.label.clone(),
            topology: target.spec.topology.as_str().into(),
            public_url: target.spec.public_url.to_string(),
            health: ServerHealth::Unknown,
            release_digest: None,
            release_unknown: false,
            last_seen_at: None,
        },
        target_revision: revision,
        production_certified: certification_issues.is_empty(),
        certification_issues,
        capabilities: target.spec.topology.into(),
    }
}

fn recovery_point_from_row(row: &Row) -> Result<RecoveryPoint, StoreError> {
    let kind: String = row.get("kind");
    Ok(RecoveryPoint {
        id: row.get("id"),
        server_id: row.get("target_id"),
        created_at: row.get("created_at"),
        kind: serde_json::from_value(Value::String(kind))
            .map_err(|error| StoreError::Database(error.to_string()))?,
        manifest_sha256: row.get("manifest_sha256"),
        size_bytes: row.get("size_bytes"),
        verified: row.get("verified"),
    })
}

fn event_from_row(row: &Row) -> Result<OperationEvent, StoreError> {
    let state: String = row.get("state");
    Ok(OperationEvent {
        id: row.get("id"),
        operation_id: row.get("operation_id"),
        target_id: row.get("target_id"),
        state: serde_json::from_value(Value::String(state))
            .map_err(|error| StoreError::Database(error.to_string()))?,
        timestamp: row.get("created_at"),
        message: row.get("message"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The production half of this file.
    ///
    /// Split at the test module, because every structural assertion below
    /// searches for a string it also *contains* — scanning the whole file
    /// would count the assertion itself as a use.
    fn production_source() -> &'static str {
        const SOURCE: &str = include_str!("store.rs");
        SOURCE.split("#[cfg(test)]").next().expect("source prefix")
    }

    #[test]
    fn postgres_lease_seconds_are_bound_as_i64() {
        use tokio_postgres::types::{ToSql, Type};
        assert!(<i64 as ToSql>::accepts(&Type::INT8));
        assert!(!<i64 as ToSql>::accepts(&Type::FLOAT8));
        let sql = production_source();
        assert_eq!(sql.matches("make_interval(secs => $2::bigint)").count(), 2);
        assert_eq!(sql.matches("make_interval(secs => $3::bigint)").count(), 1);
    }

    #[test]
    fn only_the_controller_schedules_global_lease_recovery() {
        assert!(!production_source().contains("self.expire_leases("));
        assert!(!include_str!("agent_gateway.rs").contains(".expire_leases("));
        assert_eq!(
            include_str!("main.rs").matches(".expire_leases(").count(),
            1
        );
    }

    /// The lines go by when the controller stored them, of every tenant. What a
    /// target's clock said does not matter, in either direction.
    #[tokio::test(start_paused = true)]
    async fn the_controller_deletes_logs_it_has_held_past_the_retention() {
        assert_eq!(
            include_str!("main.rs")
                .matches("enforce_log_retention(")
                .count(),
            1
        );
        let store = InMemoryStore::default();
        let clock = |value: &str| value.parse::<DateTime<Utc>>().unwrap();
        for (tenant, days_held, timestamp) in [
            ("tenant-a", 31, clock("2100-01-01T00:00:00Z")),
            ("tenant-b", 31, Utc::now()),
            ("tenant-a", 29, clock("2001-01-01T00:00:00Z")),
        ] {
            store.inner.lock().logs.push(MemoryLog {
                tenant_id: tenant.into(),
                collected_at: Utc::now() - Duration::days(days_held),
                entry: LogEntry {
                    id: days_held,
                    server_id: "staging".into(),
                    timestamp,
                    level: "info".into(),
                    component: "cognia-server".into(),
                    message: String::new(),
                },
            });
        }
        let held = || {
            let data = store.inner.lock();
            data.logs.iter().map(|log| log.entry.id).collect::<Vec<_>>()
        };
        let run = async |days| {
            let year = std::time::Duration::from_secs(365 * 24 * 60 * 60);
            let sweeps = crate::enforce_log_retention(&store, days);
            assert!(tokio::time::timeout(year, sweeps).await.is_err());
        };
        run(0).await;
        assert_eq!(held(), [31, 31, 29], "0 keeps every line");
        run(30).await;
        assert_eq!(held(), [29]);
    }

    #[tokio::test]
    async fn stale_agent_reports_are_unavailable_for_both_fleet_and_detail() {
        let store = InMemoryStore::default();
        let key = ("tenant-a".into(), "staging".into());
        store.inner.lock().servers.insert(
            key,
            ServerDetail {
                summary: ServerSummary {
                    id: "staging".into(),
                    label: "Staging".into(),
                    topology: "compose".into(),
                    public_url: "https://staging.example".into(),
                    health: ServerHealth::Healthy,
                    release_digest: None,
                    release_unknown: false,
                    last_seen_at: Some(Utc::now() - Duration::seconds(61)),
                },
                target_revision: 1,
                production_certified: false,
                certification_issues: Vec::new(),
                capabilities: DeploymentTopology::Compose.into(),
            },
        );
        assert!(matches!(
            store.list_servers("tenant-a").await.unwrap()[0].health,
            ServerHealth::Unavailable
        ));
        assert!(matches!(
            store
                .get_server("tenant-a", "staging")
                .await
                .unwrap()
                .unwrap()
                .summary
                .health,
            ServerHealth::Unavailable
        ));
        store
            .record_agent_heartbeat("tenant-a", "staging", None)
            .await
            .unwrap();
        assert!(matches!(
            store.list_servers("tenant-a").await.unwrap()[0].health,
            ServerHealth::Unknown
        ));
        store
            .record_agent_heartbeat("tenant-a", "staging", Some(true))
            .await
            .unwrap();
        assert!(matches!(
            store.list_servers("tenant-a").await.unwrap()[0].health,
            ServerHealth::Healthy
        ));
        store
            .record_agent_heartbeat("tenant-a", "staging", Some(false))
            .await
            .unwrap();
        assert!(matches!(
            store.list_servers("tenant-a").await.unwrap()[0].health,
            ServerHealth::Unavailable
        ));
    }

    /// The migration with its `--` comments removed, for the same reason:
    /// the comments name the mistakes the assertions look for.
    fn rls_statements() -> String {
        MIGRATIONS
            .into_iter()
            .flat_map(str::lines)
            .filter(|line| !line.trim_start().starts_with("--"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn squeeze(value: &str) -> String {
        value.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// Table names declared in any migration that carry a `tenant_id`.
    fn tenant_tables() -> Vec<String> {
        let mut tables = Vec::new();
        for block in MIGRATIONS
            .into_iter()
            .flat_map(|sql| sql.split("CREATE TABLE IF NOT EXISTS ").skip(1))
        {
            let (name, rest) = block.split_once(" (").expect("table header");
            let body = rest.split("\n);").next().expect("table body");
            if body.contains("tenant_id") {
                tables.push(name.trim().to_string());
            }
        }
        tables
    }

    /// ADR-0149 §8. The list is read from the schema, not hand-kept, so table
    /// thirteen fails here on the day it is added rather than shipping without
    /// a policy — which is the failure mode that looks fine in review.
    #[test]
    fn every_tenant_table_is_protected_by_row_level_security() {
        let tables = tenant_tables();
        // A sweep that found no tables would pass every assertion below.
        assert!(tables.len() >= 14, "only found {tables:?}");
        assert!(tables.iter().any(|table| table == "log_cursors"));
        let statements = squeeze(&rls_statements());

        for table in &tables {
            assert!(
                statements.contains(&format!("ALTER TABLE {table} ENABLE ROW LEVEL SECURITY;")),
                "{table} is never ENABLEd"
            );
            assert!(
                statements.contains(&format!("ALTER TABLE {table} FORCE ROW LEVEL SECURITY;")),
                // Without FORCE the table owner is exempt, and the controller
                // connects as the owner: every policy would be silently off.
                "{table} is ENABLEd but not FORCEd, so its policy does nothing"
            );
            assert!(
                statements.contains(&format!("ON {table} USING (ops_tenant_visible(tenant_id))")),
                "{table} has no tenant policy"
            );
        }
    }

    /// The predicate must not gain a `::uuid` cast copied from
    /// `cognia-services/services/diagnostic-server`, whose `tenant_id` is a UUID. Here it is
    /// TEXT, and a cast would raise per row — turning a clean deny into a 500.
    #[test]
    fn the_policy_does_not_cast_the_tenant_to_a_uuid() {
        assert!(!rls_statements().contains("::uuid"));
    }

    /// Both settings must be transaction-local. A session-level setting on a
    /// POOLED connection outlives the request, hands the next caller the
    /// previous caller's tenant, and fails OPEN.
    #[test]
    fn both_scope_settings_are_transaction_local() {
        assert!(cognia_tenant_auth::rls::SET_TENANT_SQL.ends_with(", true)"));
        assert!(SET_CROSS_TENANT_SQL.ends_with(", true)"));
    }

    /// Only the four statements RLS cannot answer may bypass it. Widening
    /// this list widens the blast radius of a bug back to what it was before
    /// row-level security existed, so it is pinned rather than trusted.
    #[test]
    fn the_cross_tenant_escape_has_exactly_four_users() {
        let uses = production_source()
            .matches("cross_tenant_scope(&mut client).await?")
            .count();
        assert_eq!(
            uses, 4,
            "expected consume_enrollment, authenticate_agent, expire_leases and delete_expired_logs"
        );
    }

    /// Every pooled client in `PgStore` is immediately put into a scope. A
    /// statement issued straight off `self.client()` would run with no
    /// `app.tenant_id` bound — which under these policies returns nothing, so
    /// the failure is a silently empty list rather than a leak. Still a bug.
    #[test]
    fn no_statement_runs_outside_a_scope() {
        let source = production_source();
        let acquisitions = source.matches("self.client().await?").count();
        let scopes = source.matches("tenant_scope(&mut client").count();
        assert!(acquisitions >= 20, "only found {acquisitions} acquisitions");
        assert_eq!(
            acquisitions, scopes,
            "every acquired client must open a tenant or cross-tenant scope"
        );
    }

    #[test]
    fn malformed_backup_results_are_never_materialized() {
        let operation = Operation {
            id: Uuid::new_v4(),
            tenant_id: "tenant".into(),
            target_id: "staging".into(),
            kind: OperationKind::Backup,
            state: OperationState::Verifying,
            request: json!({}),
            result: None,
            error: None,
            created_by: "operator".into(),
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        for malformed in [
            json!({ "stdout": "ok" }),
            json!({ "recoveryPoints": [] }),
            json!({ "recoveryPoints": [{ "id": "backup-1" }] }),
        ] {
            assert!(
                Settlement::of(&operation, OperationState::Succeeded, Some(malformed)).is_err()
            );
        }
        assert!(Settlement::of(&operation, OperationState::Failed, None).is_ok());
    }

    fn release_operation(kind: OperationKind, tenant: &str, result: Value) -> Operation {
        Operation {
            id: Uuid::new_v4(),
            tenant_id: tenant.into(),
            target_id: "staging".into(),
            kind,
            state: OperationState::Succeeded,
            request: json!({}),
            result: Some(result),
            error: None,
            created_by: "operator".into(),
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    fn bundle(byte: char) -> String {
        format!(
            "ghcr.io/cognia/cognia-agent-bundle@sha256:{}",
            byte.to_string().repeat(64)
        )
    }

    fn settle(data: &mut MemoryData, operation: &Operation) {
        Settlement::of(operation, operation.state, operation.result.clone())
            .unwrap()
            .apply_to(data, operation);
    }

    fn bundle_images(data: &MemoryData, tenant: &str) -> Vec<String> {
        data.release_bundles
            .get(&(tenant.to_owned(), "staging".to_owned()))
            .map(|bundles| bundles.iter().map(|bundle| bundle.image.clone()).collect())
            .unwrap_or_default()
    }

    #[test]
    fn release_bundles_are_recorded_newest_first_and_pruned_to_what_can_be_retained() {
        let mut data = MemoryData::default();
        for byte in ['1', '2', '3', '4'] {
            let operation = release_operation(
                OperationKind::Upgrade,
                "tenant-a",
                json!({ "release": { "serverImage": "s", "agentBundleImage": bundle(byte) } }),
            );
            settle(&mut data, &operation);
        }
        assert_eq!(
            bundle_images(&data, "tenant-a"),
            vec![bundle('4'), bundle('3'), bundle('2')],
            "the current bundle and RETAINED_AGENT_BUNDLE_LIMIT before it"
        );
        let first_seen =
            data.release_bundles[&("tenant-a".into(), "staging".into())][1].first_active_at;

        // A rollback to the release carrying bundle 3 makes it current again
        // and keeps when it was first seen.
        let rollback = release_operation(
            OperationKind::Rollback,
            "tenant-a",
            json!({ "release": { "agentBundleImage": bundle('3') } }),
        );
        settle(&mut data, &rollback);
        assert_eq!(
            bundle_images(&data, "tenant-a"),
            vec![bundle('3'), bundle('4'), bundle('2')]
        );
        assert_eq!(
            data.release_bundles[&("tenant-a".into(), "staging".into())][0].first_active_at,
            first_seen
        );

        // Releases without a pinned bundle, and operations that are not
        // releases, leave the history alone.
        for operation in [
            release_operation(
                OperationKind::Upgrade,
                "tenant-a",
                json!({ "release": { "serverImage": "s" } }),
            ),
            release_operation(
                OperationKind::Upgrade,
                "tenant-a",
                json!({ "release": { "agentBundleImage": "ghcr.io/cognia/cognia-agent-bundle:latest" } }),
            ),
            release_operation(
                OperationKind::CollectStatus,
                "tenant-a",
                json!({ "release": { "agentBundleImage": bundle('5') } }),
            ),
        ] {
            settle(&mut data, &operation);
        }
        assert_eq!(
            bundle_images(&data, "tenant-a"),
            vec![bundle('3'), bundle('4'), bundle('2')]
        );
        assert!(bundle_images(&data, "tenant-b").is_empty());
    }

    /// Lines are stored with the time the server wrote them, and the
    /// operation keeps what was collected, not the lines a second time.
    #[test]
    fn collected_logs_are_bounded_and_kept_once() {
        let operation = Operation {
            kind: OperationKind::CollectLogs,
            ..release_operation(OperationKind::CollectLogs, "tenant-a", json!({}))
        };
        let result = json!({
            "lines": [
                { "timestamp": "2026-08-01T10:00:00.000000001Z", "message": "é".repeat(40_000) },
                { "timestamp": "2026-08-01T10:00:01Z", "message": "ready" }
            ],
            "cursor": { "timestamp": "2026-08-01T10:00:01Z", "lines": 1 },
            "truncated": true
        });
        let settlement =
            Settlement::of(&operation, OperationState::Succeeded, Some(result)).unwrap();
        assert_eq!(settlement.log_lines[0].1.len(), 64 * 1024);
        assert_eq!(
            settlement.log_lines[1].0.to_rfc3339(),
            "2026-08-01T10:00:01+00:00"
        );
        assert_eq!(
            settlement.result,
            Some(json!({
                "collected": 2,
                "truncated": true,
                "cursor": { "timestamp": "2026-08-01T10:00:01Z", "lines": 1 }
            }))
        );
        for malformed in [None, Some(json!({ "stdout": "line" }))] {
            assert!(
                Settlement::of(&operation, OperationState::Succeeded, malformed).is_err()
            );
        }
    }
}

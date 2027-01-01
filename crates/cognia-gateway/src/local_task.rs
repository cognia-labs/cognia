//! Isolated loopback-only task Gateway for local protocol translation.
//!
//! When a local desktop turn (for example, Claude Code against OpenAI, DeepSeek,
//! Ollama, or Gemini) requires Anthropic↔provider protocol translation, it must
//! not require a user-created reusable Gateway API key, must not touch manual
//! Gateway `enabled`/LAN bind settings, and must isolate task credentials from
//! the manual listener.
//!
//! Lifecycle:
//!   1. Validate owner account + account generation + allowed task operations.
//!   2. Deduplicate by `(account_generation, request_id)` — identical retries
//!      return the active lease, mismatched payloads are rejected.
//!   3. Mint an independent scoped route ticket into `task_tickets` FIRST.
//!   4. Register the lease, then ensure a transient loopback (`127.0.0.1:0`)
//!      listener backed by an empty manual key ring and `task_tickets` only
//!      (`persist_keys = false`). The lease comes first because the listener
//!      stops with the last one.
//!   5. Re-verify authority/generation after bind; clean up immediately on race.
//!   6. Enforce a bounded claim deadline until first authenticated use, and
//!      shut down the transient listener automatically when active leases hit 0
//!      or the account locks/switches.

use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::Duration;

use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::api_keys::GatewayApiKey;
use crate::host::GatewayHost;
use crate::route_ticket::{
    InMemoryTicketMetaStore, MintRequest, RouteTicketRegistry, TicketOperation,
};
use crate::server::{
    spawn_server_with_options, RequestObserver, ServerHandle, ServerSpawnOptions,
};
use crate::types::{BindInterface, GatewayConfig, GatewayError};
use crate::GatewayState;

/// Default window for a caller to make its first authenticated request before
/// an unclaimed local task lease is revoked automatically (handles lost IPC
/// responses or aborted launches).
pub const DEFAULT_CLAIM_DEADLINE_MS: i64 = 30_000;
const MIN_CLAIM_DEADLINE_MS: i64 = 1_000;
const MAX_CLAIM_DEADLINE_MS: i64 = 120_000;
/// How often a lease is checked again once its claim window is over.
const LEASE_CHECK_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareLocalTaskRequest {
    pub request_id: String,
    #[serde(default)]
    pub expected_owner_account_id: Option<String>,
    #[serde(default)]
    pub expected_account_generation: Option<u64>,
    #[serde(default)]
    pub claim_deadline_ms: Option<i64>,
    pub mint: MintRequest,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreparedLocalTask {
    pub ticket_id: String,
    pub secret: String,
    pub bound_port: u16,
    pub account_generation: u64,
    pub lease_handle: String,
    pub claim_deadline_ms: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseLocalTaskRequest {
    pub lease_handle: String,
    #[serde(default)]
    pub expected_account_generation: Option<u64>,
}

#[derive(Debug, Clone)]
struct ActiveLease {
    lease_handle: String,
    request_id: String,
    request_digest: String,
    ticket_id: String,
    secret: String,
    account_generation: u64,
    owner_account_id: Option<String>,
    claim_deadline_at_ms: i64,
    claimed: bool,
}

#[derive(Default)]
struct LocalTaskInner {
    server: Option<ServerHandle>,
    bound_port: Option<u16>,
    leases: HashMap<String, ActiveLease>,
    /// `(account_generation, request_id)` -> `lease_handle`
    dedup: HashMap<(u64, String), String>,
    next_seq: u64,
}

struct NoopTaskObserver;

impl RequestObserver for NoopTaskObserver {
    fn on_call(
        &self,
        _route: &str,
        _status: axum::http::StatusCode,
        _remote_ip: std::net::IpAddr,
    ) {
    }
}

pub struct LocalTaskGateway {
    /// Serializes listener acquisition/teardown across async awaits without
    /// ever holding `inner`'s synchronous mutex across an `.await`.
    acquire_lock: tokio::sync::Mutex<()>,
    inner: Mutex<LocalTaskInner>,
    /// Dedicated ticket registry completely isolated from the manual Gateway.
    pub(crate) tickets: Arc<RouteTicketRegistry>,
    /// Permanently empty key ring so manual Gateway API keys are always denied
    /// on the task port.
    empty_keys: Arc<RwLock<Vec<GatewayApiKey>>>,
    /// Loopback-only transient config (`port: 0`), never persisted to disk.
    task_config: Arc<RwLock<GatewayConfig>>,
}

impl Default for LocalTaskGateway {
    fn default() -> Self {
        Self::new()
    }
}

/// The user's gateway settings as a task's own listener applies them.
///
/// Everything is carried over, so a setting added later (masking, a stripped
/// field, a retry rule) holds for tasks without a second list to keep in step.
/// What is replaced decides who can reach the manual gateway and what it
/// offers them. Neither concerns a task: its ticket is already bound to its
/// models.
fn task_config_from(live: &GatewayConfig) -> GatewayConfig {
    GatewayConfig {
        enabled: false,
        port: 0,
        bind_interface: BindInterface::Loopback,
        allowlist: vec!["127.0.0.1/32".into()],
        public_origin: None,
        exposed_models: Vec::new(),
        hide_raw_provider_models: false,
        rate_limit_per_min: live.rate_limit_per_min.max(600),
        ..live.clone()
    }
}

impl LocalTaskGateway {
    pub fn new() -> Self {
        Self {
            acquire_lock: tokio::sync::Mutex::new(()),
            inner: Mutex::new(LocalTaskInner::default()),
            tickets: Arc::new(RouteTicketRegistry::new(Arc::new(
                InMemoryTicketMetaStore::default(),
            ))),
            empty_keys: Arc::new(RwLock::new(Vec::new())),
            task_config: Arc::new(RwLock::new(task_config_from(&GatewayConfig::default()))),
        }
    }

    /// Apply the user's gateway settings to the tasks, those already running
    /// included. A listener reads all but its bind-time fields per request.
    pub(crate) fn follow_config(&self, live: &GatewayConfig) {
        *self.task_config.write() = task_config_from(live);
    }

    pub fn bound_port(&self) -> Option<u16> {
        self.inner.lock().bound_port
    }

    pub fn active_lease_count(&self) -> usize {
        self.inner.lock().leases.len()
    }

    fn validate_task_operations(ops: &Option<Vec<TicketOperation>>) -> Result<(), GatewayError> {
        let Some(list) = ops.as_ref() else {
            return Ok(());
        };
        if list.is_empty() {
            return Err(GatewayError::InvalidConfig(
                "local task ticket requires at least one allowed operation".into(),
            ));
        }
        for op in list {
            if !matches!(
                op,
                TicketOperation::Chat
                    | TicketOperation::Responses
                    | TicketOperation::Models
                    | TicketOperation::CountTokens
            ) {
                return Err(GatewayError::InvalidConfig(format!(
                    "operation {op:?} is not permitted on the local task gateway"
                )));
            }
        }
        Ok(())
    }

    fn digest_request(req: &PrepareLocalTaskRequest) -> Result<String, GatewayError> {
        let overrides_summary: Vec<_> = req
            .mint
            .provider_overrides
            .iter()
            .map(|p| {
                let mut kh = Sha256::new();
                if let Some(k) = p.api_key.as_deref() {
                    kh.update(k.as_bytes());
                }
                for k in &p.api_keys {
                    kh.update(b"|");
                    kh.update(k.as_bytes());
                }
                serde_json::json!({
                    "id": p.id,
                    "deploymentId": p.deployment_id,
                    "protocol": p.protocol,
                    "baseUrl": p.base_url,
                    "enabled": p.enabled,
                    "models": p.models,
                    "keyDigest": hex::encode(kh.finalize()),
                })
            })
            .collect();
        let canonical = serde_json::to_vec(&serde_json::json!({
            "expectedOwnerAccountId": req.expected_owner_account_id,
            "expectedAccountGeneration": req.expected_account_generation,
            "claimDeadlineMs": req.claim_deadline_ms,
            "sessionId": req.mint.session_id,
            "parentSessionId": req.mint.parent_session_id,
            "executionFingerprint": req.mint.execution_fingerprint,
            "model": req.mint.model,
            "candidates": req.mint.candidates,
            "modelBindings": req.mint.model_bindings,
            "selectorDeployments": req.mint.selector_deployments,
            "strictSelectors": req.mint.strict_selectors,
            "credentialAffinity": req.mint.credential_affinity,
            "allowAuthFailover": req.mint.allow_auth_failover,
            "routePolicy": req.mint.route_policy,
            "ttlMs": req.mint.ttl_ms,
            "operations": req.mint.operations,
            "budget": req.mint.budget,
            "providerOverrides": overrides_summary,
        }))
        .map_err(|e| GatewayError::InvalidConfig(format!("cannot hash task request: {e}")))?;
        let mut hasher = Sha256::new();
        hasher.update(canonical);
        Ok(hex::encode(hasher.finalize()))
    }

    fn check_authority(
        gateway: &GatewayState,
        expected_owner: Option<&str>,
        expected_generation: Option<u64>,
    ) -> Result<(Option<String>, u64), GatewayError> {
        let account = gateway.account.read();
        if account.required && account.owner_account_id.is_none() {
            return Err(GatewayError::InvalidConfig(
                "unlock the Cognia account before preparing a local gateway task".into(),
            ));
        }
        if let Some(expected) = expected_owner {
            if account.owner_account_id.as_deref() != Some(expected) {
                return Err(GatewayError::InvalidConfig(
                    "Cognia account owner changed while preparing the local task".into(),
                ));
            }
        } else if account.required {
            return Err(GatewayError::InvalidConfig(
                "local task preparation requires an explicit owner account id".into(),
            ));
        }
        if let Some(expected_gen) = expected_generation {
            if account.generation != expected_gen {
                return Err(GatewayError::InvalidConfig(
                    "Cognia account generation changed while preparing the local task".into(),
                ));
            }
        }
        Ok((account.owner_account_id.clone(), account.generation))
    }

    /// Mint a scoped local task ticket and acquire the isolated loopback listener.
    pub async fn prepare(
        &self,
        gateway: &GatewayState,
        host: Arc<dyn GatewayHost>,
        request: PrepareLocalTaskRequest,
        now_ms: i64,
    ) -> Result<PreparedLocalTask, GatewayError> {
        let request_id = request.request_id.trim().to_owned();
        if request_id.is_empty() || request_id.len() > 128 {
            return Err(GatewayError::InvalidConfig(
                "local task requestId must be 1..=128 characters".into(),
            ));
        }
        Self::validate_task_operations(&request.mint.operations)?;
        let claim_window_ms = request
            .claim_deadline_ms
            .unwrap_or(DEFAULT_CLAIM_DEADLINE_MS)
            .clamp(MIN_CLAIM_DEADLINE_MS, MAX_CLAIM_DEADLINE_MS);
        let request_digest = Self::digest_request(&request)?;

        let _acquire_guard = self.acquire_lock.lock().await;

        // Clean up any abandoned leases before checking dedup or listener state.
        self.sweep_unclaimed(now_ms);

        let (owner_account_id, account_generation) = Self::check_authority(
            gateway,
            request.expected_owner_account_id.as_deref(),
            request.expected_account_generation,
        )?;

        // Deduplicate by (account_generation, request_id).
        {
            let inner = self.inner.lock();
            if let Some(existing_handle) = inner.dedup.get(&(account_generation, request_id.clone()))
            {
                if let Some(lease) = inner.leases.get(existing_handle) {
                    if lease.request_digest != request_digest {
                        return Err(GatewayError::InvalidConfig(
                            "duplicate local task requestId with mismatched parameters".into(),
                        ));
                    }
                    if let Some(port) = inner.bound_port {
                        if self.tickets.is_live(&lease.ticket_id, now_ms) {
                            return Ok(PreparedLocalTask {
                                ticket_id: lease.ticket_id.clone(),
                                secret: lease.secret.clone(),
                                bound_port: port,
                                account_generation: lease.account_generation,
                                lease_handle: lease.lease_handle.clone(),
                                claim_deadline_ms: lease.claim_deadline_at_ms,
                            });
                        }
                    }
                }
            }
        }

        // Allocate an independent, generation-bound lease handle so every task
        // gets its own isolated ticket_id and stale teardowns cannot touch it.
        let lease_handle = {
            let mut inner = self.inner.lock();
            inner.next_seq = inner.next_seq.saturating_add(1);
            format!(
                "ltl-{}-{}-{}",
                account_generation,
                inner.next_seq,
                uuid::Uuid::new_v4().simple()
            )
        };

        let mut scoped_mint = request.mint;
        scoped_mint.execution_fingerprint = format!(
            "local-task:{}:{}",
            lease_handle, scoped_mint.execution_fingerprint
        );

        // Step 1: Mint scoped ticket into isolated task registry BEFORE starting
        // any listener.
        let minted = {
            let snapshot = gateway.snapshot.read();
            self.tickets
                .mint_owned(scoped_mint, snapshot.as_ref(), now_ms, owner_account_id.clone())
                .map_err(|e| GatewayError::InvalidConfig(e.to_string()))?
        };
        let ticket_id = minted.ticket.ticket_id.clone();

        // Step 2: Register the lease BEFORE looking at the listener. Release and
        // sweep do not wait for `acquire_lock` and stop the listener with the
        // last lease, so without this they could stop the one this call is
        // about to hand out.
        let claim_deadline_at_ms = now_ms.saturating_add(claim_window_ms);
        let need_spawn = {
            let mut inner = self.inner.lock();
            inner.leases.insert(
                lease_handle.clone(),
                ActiveLease {
                    lease_handle: lease_handle.clone(),
                    request_id: request_id.clone(),
                    request_digest,
                    ticket_id: ticket_id.clone(),
                    secret: minted.secret.clone(),
                    account_generation,
                    owner_account_id: owner_account_id.clone(),
                    claim_deadline_at_ms,
                    claimed: false,
                },
            );
            inner
                .dedup
                .insert((account_generation, request_id), lease_handle.clone());
            inner.server.is_none()
        };

        // Step 3: Ensure the transient loopback listener is bound and running.
        self.follow_config(&gateway.config.read());
        if need_spawn {
            let spawned = spawn_server_with_options(
                gateway.account.clone(),
                gateway.account_changes.clone(),
                host,
                self.task_config.clone(),
                self.empty_keys.clone(),
                gateway.snapshot.clone(),
                gateway.decisions.clone(),
                gateway.key_rotation.clone(),
                gateway.route_planner.clone(),
                gateway.key_cooldown.clone(),
                gateway.concurrency.clone(),
                Arc::new(NoopTaskObserver),
                self.tickets.clone(),
                gateway.leases.clone(),
                crate::runs::RunsState::detached(),
                ServerSpawnOptions {
                    persist_keys: false,
                },
            )
            .await;
            match spawned {
                Ok(handle) => {
                    let mut inner = self.inner.lock();
                    inner.bound_port = Some(handle.bound_port);
                    inner.server = Some(handle);
                }
                Err(err) => {
                    self.drop_lease(&lease_handle);
                    return Err(err);
                }
            }
        }

        // Step 4: Recheck owner + account generation after async bind.
        if let Err(err) = Self::check_authority(
            gateway,
            owner_account_id.as_deref(),
            Some(account_generation),
        ) {
            self.drop_lease(&lease_handle);
            return Err(err);
        }

        // The lease can be gone although the account is the same: its deadline
        // passed while the listener was starting.
        let bound_port = {
            let mut inner = self.inner.lock();
            match inner.bound_port {
                Some(port) if inner.leases.contains_key(&lease_handle) => port,
                _ => {
                    Self::stop_if_idle(&mut inner);
                    return Err(GatewayError::InvalidConfig(
                        "local task lease ended while its listener was starting".into(),
                    ));
                }
            }
        };

        tokio::spawn(Self::watch_lease(
            Arc::downgrade(&gateway.local_tasks),
            lease_handle.clone(),
            Duration::from_millis((claim_window_ms + 50).max(50) as u64),
            LEASE_CHECK_INTERVAL,
        ));

        Ok(PreparedLocalTask {
            ticket_id,
            secret: minted.secret,
            bound_port,
            account_generation,
            lease_handle,
            claim_deadline_ms: claim_deadline_at_ms,
        })
    }

    /// Check one lease until it is gone, even if no further IPC arrives: first
    /// for an abandoned acquisition, then for a task that made a request and
    /// died without a release, whose ticket ends later.
    async fn watch_lease(
        gateway: Weak<Self>,
        lease_handle: String,
        first_check: Duration,
        interval: Duration,
    ) {
        let mut wait = first_check;
        loop {
            tokio::time::sleep(wait).await;
            let Some(tasks) = gateway.upgrade() else {
                return;
            };
            tasks.sweep_unclaimed(chrono::Utc::now().timestamp_millis());
            if !tasks.inner.lock().leases.contains_key(&lease_handle) {
                return;
            }
            wait = interval;
        }
    }

    /// Release one generation-bound lease. A stale or unknown handle is a safe
    /// no-op returning `false` and never affects newer leases or manual Gateway.
    pub fn release(&self, request: ReleaseLocalTaskRequest) -> bool {
        let mut inner = self.inner.lock();
        let Some(existing) = inner.leases.get(&request.lease_handle) else {
            return false;
        };
        if let Some(expected_gen) = request.expected_account_generation {
            if existing.account_generation != expected_gen {
                return false;
            }
        }
        self.remove_lease(&mut inner, &request.lease_handle);
        Self::stop_if_idle(&mut inner);
        true
    }

    /// End a lease that `prepare` could not finish.
    fn drop_lease(&self, lease_handle: &str) {
        let mut inner = self.inner.lock();
        self.remove_lease(&mut inner, lease_handle);
        Self::stop_if_idle(&mut inner);
    }

    fn remove_lease(&self, inner: &mut LocalTaskInner, lease_handle: &str) {
        let Some(removed) = inner.leases.remove(lease_handle) else {
            return;
        };
        let request = (removed.account_generation, removed.request_id);
        if inner.dedup.get(&request) == Some(&removed.lease_handle) {
            inner.dedup.remove(&request);
        }
        self.tickets.revoke(&removed.ticket_id);
    }

    /// Stop the listener once no lease needs it.
    fn stop_if_idle(inner: &mut LocalTaskInner) {
        if !inner.leases.is_empty() {
            return;
        }
        if let Some(handle) = inner.server.take() {
            handle.drain();
        }
        inner.bound_port = None;
    }

    /// Expire unclaimed leases whose claim deadline passed at `now_ms`, as well
    /// as any lease whose underlying route ticket expired or was revoked.
    /// Shuts down the transient loopback listener once active leases reach 0.
    pub fn sweep_unclaimed(&self, now_ms: i64) -> usize {
        self.tickets.sweep_expired(now_ms);
        let mut inner = self.inner.lock();
        let mut expired = Vec::new();
        for (handle, lease) in inner.leases.iter_mut() {
            if !lease.claimed && self.tickets.has_authenticated_use(&lease.ticket_id) {
                lease.claimed = true;
            }
            let ticket_live = self.tickets.is_live(&lease.ticket_id, now_ms);
            let unclaimed_past_deadline = !lease.claimed && now_ms >= lease.claim_deadline_at_ms;
            if !ticket_live || unclaimed_past_deadline {
                expired.push(handle.clone());
            }
        }
        for handle in &expired {
            self.remove_lease(&mut inner, handle);
        }
        Self::stop_if_idle(&mut inner);
        expired.len()
    }

    /// Hand the listener to a caller that drains it. Its tickets stay valid, so
    /// running tasks may finish.
    pub(crate) fn take_listener(&self) -> Option<ServerHandle> {
        let mut inner = self.inner.lock();
        inner.bound_port = None;
        inner.server.take()
    }

    /// Revoke every active task ticket and stop the transient listener on
    /// account lock, switch, or vault invalidation.
    pub fn invalidate_all(&self) {
        let mut inner = self.inner.lock();
        for ticket in self.tickets.list() {
            self.tickets.revoke(&ticket.ticket_id);
        }
        for lease in inner.leases.values() {
            self.tickets.revoke(&lease.ticket_id);
        }
        inner.leases.clear();
        inner.dedup.clear();
        if let Some(handle) = inner.server.take() {
            handle.drain();
        }
        inner.bound_port = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::NoopGatewayHost;
    use crate::route_ticket::{TicketAffinity, TicketCandidate};
    use crate::snapshot::RoutingSnapshot;
    use std::collections::BTreeMap;

    fn sample_snapshot(base_url: &str) -> RoutingSnapshot {
        serde_json::from_value(serde_json::json!({
            "generatedAtMs": 1_700_000_000_000i64,
            "providers": [
                {
                    "id": "openai",
                    "deploymentId": "openai",
                    "protocol": "openai",
                    "baseUrl": base_url,
                    "apiKey": "sk-upstream-test",
                    "enabled": true,
                    "models": ["gpt-6.1-sol"]
                }
            ],
            "aliases": []
        }))
        .unwrap()
    }

    fn sample_mint(session_id: &str, fp: &str) -> MintRequest {
        let mut bindings = BTreeMap::new();
        bindings.insert("gpt-6.1-sol".into(), "gpt-6.1-sol".into());
        MintRequest {
            session_id: session_id.into(),
            parent_session_id: None,
            execution_fingerprint: fp.into(),
            candidates: vec![TicketCandidate {
                deployment_id: "openai".into(),
                model_id: "gpt-6.1-sol".into(),
            }],
            model_bindings: bindings,
            selector_deployments: BTreeMap::new(),
            strict_selectors: false,
            provider_overrides: Vec::new(),
            credential_affinity: TicketAffinity::SessionSticky,
            allow_auth_failover: false,
            route_policy: "gateway-required".into(),
            ttl_ms: None,
            model: Some("gpt-6.1-sol".into()),
            operations: Some(vec![
                TicketOperation::Chat,
                TicketOperation::Models,
                TicketOperation::CountTokens,
            ]),
            budget: None,
        }
    }

    #[tokio::test]
    async fn cold_prepare_works_without_manual_key_and_does_not_mutate_manual_config() {
        let state = GatewayState::new();
        state.keys.write().clear();
        state.set_snapshot(sample_snapshot("http://127.0.0.1:9"));
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);

        // Manual gateway must remain stopped and disabled.
        assert!(!state.status().running);
        assert!(!state.config().enabled);

        let now = chrono::Utc::now().timestamp_millis();
        let prepared = state
            .prepare_local_task(
                host,
                PrepareLocalTaskRequest {
                    request_id: "req-1".into(),
                    expected_owner_account_id: None,
                    expected_account_generation: Some(state.status().account_generation),
                    claim_deadline_ms: Some(10_000),
                    mint: sample_mint("sess-1", "fp-1"),
                },
                now,
            )
            .await
            .expect("local task should bind loopback without any manual API key");

        assert!(prepared.bound_port > 0);
        // Manual gateway remains completely untouched.
        assert!(!state.status().running);
        assert!(!state.config().enabled);
        assert_eq!(state.local_tasks.active_lease_count(), 1);
        // Task ticket lives in isolated registry, NOT manual registry.
        assert!(state.local_tasks.tickets.is_live(&prepared.ticket_id, now));
        assert!(!state.tickets.is_live(&prepared.ticket_id, now));

        assert!(state.release_local_task(ReleaseLocalTaskRequest {
            lease_handle: prepared.lease_handle.clone(),
            expected_account_generation: Some(prepared.account_generation),
        }));
        assert_eq!(state.local_tasks.active_lease_count(), 0);
        assert!(state.local_tasks.bound_port().is_none());
        assert!(!state.local_tasks.tickets.is_live(&prepared.ticket_id, now));
    }

    #[tokio::test]
    async fn deduplicates_identical_request_id_and_rejects_mismatched_reuse() {
        let state = GatewayState::new();
        state.keys.write().clear();
        state.set_snapshot(sample_snapshot("http://127.0.0.1:9"));
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);
        let now = chrono::Utc::now().timestamp_millis();

        let first = state
            .prepare_local_task(
                host.clone(),
                PrepareLocalTaskRequest {
                    request_id: "dup-1".into(),
                    expected_owner_account_id: None,
                    expected_account_generation: Some(state.status().account_generation),
                    claim_deadline_ms: Some(10_000),
                    mint: sample_mint("sess-1", "fp-1"),
                },
                now,
            )
            .await
            .unwrap();

        let retry = state
            .prepare_local_task(
                host.clone(),
                PrepareLocalTaskRequest {
                    request_id: "dup-1".into(),
                    expected_owner_account_id: None,
                    expected_account_generation: Some(state.status().account_generation),
                    claim_deadline_ms: Some(10_000),
                    mint: sample_mint("sess-1", "fp-1"),
                },
                now + 100,
            )
            .await
            .unwrap();
        assert_eq!(retry, first);

        let mismatch = state
            .prepare_local_task(
                host,
                PrepareLocalTaskRequest {
                    request_id: "dup-1".into(),
                    expected_owner_account_id: None,
                    expected_account_generation: Some(state.status().account_generation),
                    claim_deadline_ms: Some(10_000),
                    mint: sample_mint("sess-2", "fp-different"),
                },
                now + 200,
            )
            .await;
        assert!(mismatch.is_err());

        state.release_local_task(ReleaseLocalTaskRequest {
            lease_handle: first.lease_handle,
            expected_account_generation: Some(first.account_generation),
        });
    }

    #[tokio::test]
    async fn unclaimed_lease_expires_and_shuts_down_listener_under_controlled_clock() {
        let state = GatewayState::new();
        state.keys.write().clear();
        state.set_snapshot(sample_snapshot("http://127.0.0.1:9"));
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);
        let now = chrono::Utc::now().timestamp_millis();

        let prepared = state
            .prepare_local_task(
                host,
                PrepareLocalTaskRequest {
                    request_id: "unclaimed-1".into(),
                    expected_owner_account_id: None,
                    expected_account_generation: Some(state.status().account_generation),
                    claim_deadline_ms: Some(5_000),
                    mint: sample_mint("sess-1", "fp-1"),
                },
                now,
            )
            .await
            .unwrap();

        assert_eq!(state.local_tasks.sweep_unclaimed(now + 4_999), 0);
        assert_eq!(state.local_tasks.active_lease_count(), 1);

        assert_eq!(state.local_tasks.sweep_unclaimed(now + 5_000), 1);
        assert_eq!(state.local_tasks.active_lease_count(), 0);
        assert!(state.local_tasks.bound_port().is_none());
        assert!(!state
            .local_tasks
            .tickets
            .is_live(&prepared.ticket_id, now + 5_000));
    }

    #[tokio::test]
    async fn a_claimed_lease_nobody_releases_ends_with_its_ticket() {
        let state = GatewayState::new();
        state.keys.write().clear();
        state.set_snapshot(sample_snapshot("http://127.0.0.1:9"));
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);
        // The shortest ticket lives for a minute. This one has a second left.
        let mut mint = sample_mint("sess-1", "fp-1");
        mint.ttl_ms = Some(60_000);
        let minted_at = chrono::Utc::now().timestamp_millis() - 59_000;
        let prepared = state
            .prepare_local_task(
                host,
                PrepareLocalTaskRequest {
                    request_id: "crashed-1".into(),
                    expected_owner_account_id: None,
                    expected_account_generation: Some(state.status().account_generation),
                    claim_deadline_ms: Some(120_000),
                    mint,
                },
                minted_at,
            )
            .await
            .unwrap();
        let handle = prepared.lease_handle;
        state
            .local_tasks
            .inner
            .lock()
            .leases
            .get_mut(&handle)
            .unwrap()
            .claimed = true;

        // The check after the claim window finds a lease in use.
        assert_eq!(
            state
                .local_tasks
                .sweep_unclaimed(chrono::Utc::now().timestamp_millis()),
            0
        );
        let watch = LocalTaskGateway::watch_lease(
            Arc::downgrade(&state.local_tasks),
            handle,
            Duration::from_millis(1),
            Duration::from_millis(20),
        );
        tokio::time::timeout(Duration::from_secs(10), watch)
            .await
            .expect("the watch ends with the lease");
        assert_eq!(state.local_tasks.active_lease_count(), 0);
        assert!(state.local_tasks.bound_port().is_none());
    }

    fn prepare_request(
        state: &GatewayState,
        request_id: &str,
        claim_deadline_ms: i64,
    ) -> PrepareLocalTaskRequest {
        PrepareLocalTaskRequest {
            request_id: request_id.into(),
            expected_owner_account_id: None,
            expected_account_generation: Some(state.status().account_generation),
            claim_deadline_ms: Some(claim_deadline_ms),
            mint: sample_mint(&format!("sess-{request_id}"), "fp"),
        }
    }

    #[test]
    fn a_task_keeps_the_users_settings_and_its_own_door() {
        let live = GatewayConfig {
            enabled: true,
            port: 9_001,
            bind_interface: BindInterface::Lan,
            allowlist: vec!["10.0.0.0/8".into()],
            public_origin: Some("https://gw.example.com".into()),
            exposed_models: vec!["only-this".into()],
            hide_raw_provider_models: true,
            rate_limit_per_min: 5,
            privacy_mode: crate::types::GatewayPrivacyMode::Mask,
            middleware_enabled: true,
            max_retries: 2,
            retry_status_codes: vec![503],
            stripped_request_fields: vec!["metadata.user_id".into()],
            ..GatewayConfig::default()
        };
        let task = serde_json::to_value(task_config_from(&live)).unwrap();
        let mut expected = serde_json::to_value(&live).unwrap();
        for (field, value) in [
            ("enabled", serde_json::json!(false)),
            ("port", serde_json::json!(0)),
            ("bindInterface", serde_json::json!("loopback")),
            ("allowlist", serde_json::json!(["127.0.0.1/32"])),
            ("publicOrigin", serde_json::Value::Null),
            ("exposedModels", serde_json::json!([])),
            ("hideRawProviderModels", serde_json::json!(false)),
            ("rateLimitPerMin", serde_json::json!(600)),
        ] {
            assert!(expected.get(field).is_some(), "{field} is not a setting");
            expected[field] = value;
        }
        assert_eq!(task, expected);
    }

    #[tokio::test]
    async fn a_setting_changed_later_reaches_the_running_listener() {
        let state = GatewayState::new();
        state.set_snapshot(sample_snapshot("http://127.0.0.1:9"));
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);
        let now = chrono::Utc::now().timestamp_millis();
        let first = state
            .prepare_local_task(host.clone(), prepare_request(&state, "one", 30_000), now)
            .await
            .unwrap();

        let mut next = state.config();
        next.privacy_mode = crate::types::GatewayPrivacyMode::Mask;
        state.update_config(next).unwrap();
        assert_eq!(
            state.local_tasks.task_config.read().privacy_mode,
            crate::types::GatewayPrivacyMode::Mask
        );

        // A setting written without `update_config` arrives with the next task.
        state.config.write().max_retries = 3;
        let second = state
            .prepare_local_task(host, prepare_request(&state, "two", 30_000), now)
            .await
            .unwrap();
        assert_eq!(second.bound_port, first.bound_port);
        assert_eq!(state.local_tasks.task_config.read().max_retries, 3);
        state.local_tasks.invalidate_all();
    }

    #[tokio::test]
    async fn a_release_during_prepare_leaves_the_new_task_a_listener() {
        let state = GatewayState::new();
        state.set_snapshot(sample_snapshot("http://127.0.0.1:9"));
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);
        let now = chrono::Utc::now().timestamp_millis();
        let old = state
            .prepare_local_task(host.clone(), prepare_request(&state, "old", 30_000), now)
            .await
            .unwrap();

        // Hold the settings so the new task stops between looking at the
        // listener and handing out its port, and release the old one there.
        let state = Arc::new(state);
        let held = state.config.write();
        let request = PrepareLocalTaskRequest {
            request_id: "new".into(),
            expected_owner_account_id: None,
            expected_account_generation: Some(old.account_generation),
            claim_deadline_ms: Some(30_000),
            mint: sample_mint("sess-new", "fp"),
        };
        let preparing = {
            let state = state.clone();
            std::thread::spawn(move || {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap()
                    .block_on(state.prepare_local_task(host, request, now))
            })
        };
        let waited = std::time::Instant::now();
        while state.local_tasks.active_lease_count() < 2 {
            assert!(
                waited.elapsed() < Duration::from_secs(10),
                "the new lease is registered before the listener is relied on"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(state.release_local_task(ReleaseLocalTaskRequest {
            lease_handle: old.lease_handle,
            expected_account_generation: None,
        }));
        drop(held);

        let new = preparing.join().unwrap().expect("the new task is served");
        assert_eq!(new.bound_port, old.bound_port);
        assert_eq!(state.local_tasks.bound_port(), Some(new.bound_port));
        state.local_tasks.invalidate_all();
    }

    #[tokio::test]
    async fn a_task_that_cannot_start_leaves_no_lease() {
        let state = GatewayState::new();
        state.set_snapshot(sample_snapshot("http://127.0.0.1:9"));
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);
        let now = chrono::Utc::now().timestamp_millis();
        let prepared = state
            .prepare_local_task(host, prepare_request(&state, "gone", 30_000), now)
            .await
            .unwrap();
        state.local_tasks.drop_lease(&prepared.lease_handle);
        assert_eq!(state.local_tasks.active_lease_count(), 0);
        assert!(state.local_tasks.inner.lock().dedup.is_empty());
        assert!(state.local_tasks.bound_port().is_none());
        assert!(!state.local_tasks.tickets.is_live(&prepared.ticket_id, now));
    }

    #[tokio::test]
    async fn stale_release_cannot_revoke_newer_lease_and_account_lock_invalidates_all() {
        let state = GatewayState::new();
        state.keys.write().clear();
        state.activate_account("acct-1");
        let gen = state.status().account_generation;
        state
            .try_set_account_snapshot(sample_snapshot("http://127.0.0.1:9"), Some("acct-1"), Some(gen))
            .unwrap();
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);
        let now = chrono::Utc::now().timestamp_millis();

        let lease_a = state
            .prepare_local_task(
                host.clone(),
                PrepareLocalTaskRequest {
                    request_id: "req-a".into(),
                    expected_owner_account_id: Some("acct-1".into()),
                    expected_account_generation: Some(gen),
                    claim_deadline_ms: Some(30_000),
                    mint: sample_mint("sess-shared", "same-fp"),
                },
                now,
            )
            .await
            .unwrap();

        let lease_b = state
            .prepare_local_task(
                host.clone(),
                PrepareLocalTaskRequest {
                    request_id: "req-b".into(),
                    expected_owner_account_id: Some("acct-1".into()),
                    expected_account_generation: Some(gen),
                    claim_deadline_ms: Some(30_000),
                    mint: sample_mint("sess-shared", "same-fp"),
                },
                now + 10,
            )
            .await
            .unwrap();

        assert_ne!(lease_a.ticket_id, lease_b.ticket_id);
        assert_ne!(lease_a.lease_handle, lease_b.lease_handle);

        // Releasing lease_a must NOT revoke lease_b or shut down listener.
        assert!(state.release_local_task(ReleaseLocalTaskRequest {
            lease_handle: lease_a.lease_handle.clone(),
            expected_account_generation: Some(gen),
        }));
        assert!(state.local_tasks.tickets.is_live(&lease_b.ticket_id, now + 20));
        assert!(state.local_tasks.bound_port().is_some());

        // Wrong owner must be rejected.
        let wrong_owner = state
            .prepare_local_task(
                host,
                PrepareLocalTaskRequest {
                    request_id: "req-c".into(),
                    expected_owner_account_id: Some("acct-other".into()),
                    expected_account_generation: Some(gen),
                    claim_deadline_ms: Some(30_000),
                    mint: sample_mint("sess-shared", "same-fp"),
                },
                now + 30,
            )
            .await;
        assert!(wrong_owner.is_err());

        // Locking the account revokes all task tickets and stops the task listener.
        state.lock_account();
        assert_eq!(state.local_tasks.active_lease_count(), 0);
        assert!(state.local_tasks.bound_port().is_none());
        assert!(!state.local_tasks.tickets.is_live(&lease_b.ticket_id, now + 40));
    }

    #[tokio::test]
    async fn real_loopback_request_isolates_task_and_manual_credentials() {
        // Spin up a minimal upstream stub returning OpenAI chat completion JSON.
        let upstream_app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(|| async {
                axum::Json(serde_json::json!({
                    "id": "chatcmpl-local-task",
                    "object": "chat.completion",
                    "created": 1_700_000_000,
                    "model": "gpt-6.1-sol",
                    "choices": [{
                        "index": 0,
                        "message": { "role": "assistant", "content": "isolated-ok" },
                        "finish_reason": "stop"
                    }],
                    "usage": { "prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8 }
                }))
            }),
        );
        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        let state = GatewayState::new();
        state.keys.write().clear();
        // Start a manual listener with its own API key on an ephemeral port.
        let manual_key = state
            .create_key("manual".into(), vec![], None, None, None)
            .unwrap();
        {
            let mut cfg = state.config.write();
            cfg.port = 0;
            cfg.bind_interface = BindInterface::Loopback;
        }
        state.set_snapshot(sample_snapshot(&format!("http://127.0.0.1:{upstream_port}")));
        let host: Arc<dyn GatewayHost> = Arc::new(NoopGatewayHost);
        state.start(host.clone()).await.unwrap();
        let manual_port = state.status().bound_port.unwrap();

        let now = chrono::Utc::now().timestamp_millis();
        let prepared = state
            .prepare_local_task(
                host,
                PrepareLocalTaskRequest {
                    request_id: "real-http-1".into(),
                    expected_owner_account_id: None,
                    expected_account_generation: Some(state.status().account_generation),
                    claim_deadline_ms: Some(30_000),
                    mint: sample_mint("sess-http", "fp-http"),
                },
                now,
            )
            .await
            .unwrap();
        assert_ne!(prepared.bound_port, manual_port);

        let client = reqwest::Client::new();
        let body = serde_json::json!({
            "model": "gpt-6.1-sol",
            "max_tokens": 32,
            "messages": [{ "role": "user", "content": "hi" }]
        });

        // 1. Task secret succeeds on task port and reaches upstream.
        let ok_res = client
            .post(format!("http://127.0.0.1:{}/v1/messages", prepared.bound_port))
            .header("x-api-key", &prepared.secret)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(ok_res.status(), reqwest::StatusCode::OK);
        let ok_text = ok_res.text().await.unwrap();
        assert!(ok_text.contains("isolated-ok"), "unexpected body: {ok_text}");

        // 2. Manual Gateway API key MUST be rejected on task port (401).
        let manual_on_task = client
            .post(format!("http://127.0.0.1:{}/v1/messages", prepared.bound_port))
            .header("x-api-key", &manual_key.secret)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(manual_on_task.status(), reqwest::StatusCode::UNAUTHORIZED);

        // 3. Task secret MUST be rejected on manual port (401).
        let task_on_manual = client
            .post(format!("http://127.0.0.1:{manual_port}/v1/messages"))
            .header("x-api-key", &prepared.secret)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(task_on_manual.status(), reqwest::StatusCode::UNAUTHORIZED);

        // 4. Releasing task stops task listener while manual listener keeps running.
        assert!(state.release_local_task(ReleaseLocalTaskRequest {
            lease_handle: prepared.lease_handle,
            expected_account_generation: Some(prepared.account_generation),
        }));
        assert!(state.local_tasks.bound_port().is_none());
        assert!(state.status().running);
        assert_eq!(state.status().bound_port, Some(manual_port));
        let _ = state.stop();
    }
}

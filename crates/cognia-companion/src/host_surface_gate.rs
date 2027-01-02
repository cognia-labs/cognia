//! Admission over the Host's one standing authority (`crate::standing`):
//! cached standing expires no later than five seconds after the lookup
//! started, including negative results, and the standing-change stream drops
//! it sooner. Run fencing stays in the collab server.
#![allow(clippy::result_large_err)]

use std::{collections::HashMap, sync::Arc, time::{Duration, Instant}};

use axum::http::StatusCode;
use cognia_problem::Problem;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::{json, Value};

use crate::{deployment::{deployment_mode, DeploymentMode}, middleware::DeviceContext};
use crate::host_surface_policy::{SurfaceClass, POLICY};
use cognia_external_agent::spawn_authority::{ExecutionAdmission, PlacementBinding};

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub struct Person { pub org: String, pub user: String }

impl Person {
    /// The person's partition on this Host: the one place a partition is
    /// derived from a standing answer (ADR-0253).
    pub fn partition(&self) -> crate::person_partition::PersonPartition {
        crate::person_partition::PersonPartition::new(self.org.clone(), self.user.clone())
    }
}

#[derive(Clone, Debug)]
pub struct Refusal { pub status: StatusCode, pub code: &'static str }

fn forbidden(code: &'static str) -> Refusal { Refusal { status: StatusCode::FORBIDDEN, code } }
fn unavailable(code: &'static str) -> Refusal { Refusal { status: StatusCode::SERVICE_UNAVAILABLE, code } }

/// Refusals that describe how this Host is deployed, not a passing outage: no
/// client retry can change them, and a paired client that read them as "the
/// Host is down" marked its RPC plane unavailable and resynced in a loop.
const PERMANENT_UNAVAILABLE: [&str; 2] = ["execution_isolation_unavailable", "model_access_unavailable"];

impl From<Refusal> for Problem {
    fn from(refusal: Refusal) -> Self {
        let problem = Problem::with_status(refusal.status, refusal.code, refusal.code);
        if PERMANENT_UNAVAILABLE.contains(&refusal.code) { problem.retryable(false) } else { problem }
    }
}

#[async_trait::async_trait]
pub trait StandingProvider: Send + Sync {
    fn person(&self, principal: &DeviceContext) -> Result<Person, Refusal>;
    async fn run_grant(&self, _binding: &PlacementBinding, _recipient: &str, _device: &str,
        _action: cognia_tenant_auth::private_actions::PrivateAction)
        -> Option<cognia_tenant_auth::private_actions::ExplicitResourceGrant> { None }
    /// Admission standing. Live execution decisions always ask the plane.
    async fn actions(&self, person: &Person, workspace: Option<&str>) -> Result<Vec<String>, Refusal>;
    /// Organization standing asked now ([`crate::standing::Freshness::Fresh`]):
    /// execution and organization-policy writes must see a departure at once.
    async fn fresh_actions(&self, person: &Person) -> Result<Vec<String>, Refusal> { self.actions(person, None).await }
}

type CacheKey = (Person, Option<String>);
type CacheValue = (Instant, Result<Vec<String>, Refusal>);
const CACHE_LIMIT: usize = 1024;
const CACHE_TTL: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(crate) struct AdmissionCache { entries: HashMap<CacheKey, CacheValue> }

impl AdmissionCache {
    pub(crate) fn forget_person(&mut self, person: &Person) { self.entries.retain(|(cached, _), _| cached != person); }
    pub(crate) fn forget_org(&mut self, org: &str) { self.entries.retain(|(cached, _), _| cached.org != org); }
    pub(crate) fn clear(&mut self) { self.entries.clear(); }

    pub(crate) fn get(&self, key: &CacheKey, now: Instant) -> Option<Result<Vec<String>, Refusal>> {
        self.entries.get(key).filter(|(at, _)| now.saturating_duration_since(*at) < CACHE_TTL)
            .map(|(_, result)| result.clone())
    }

    pub(crate) fn insert(&mut self, key: CacheKey, started: Instant, now: Instant, result: Result<Vec<String>, Refusal>) {
        self.entries.retain(|_, (at, _)| now.saturating_duration_since(*at) < CACHE_TTL);
        // A slow lookup must neither extend the TTL nor overwrite fresher
        // standing from a concurrent admission for the same principal.
        if now.saturating_duration_since(started) >= CACHE_TTL
            || self.entries.get(&key).is_some_and(|(at, _)| *at > started) { return; }
        if self.entries.len() >= CACHE_LIMIT && !self.entries.contains_key(&key) {
            if let Some(oldest) = self.entries.iter().min_by_key(|(_, (at, _))| *at).map(|(key, _)| key.clone()) {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(key, (started, result));
    }
}

/// The live provider: the verified device binding, then the standing
/// authority. In-flight requests are not single-flighted.
struct LiveStanding;
static LIVE: LiveStanding = LiveStanding;

#[async_trait::async_trait]
impl StandingProvider for LiveStanding {
    async fn run_grant(&self, binding: &PlacementBinding, recipient: &str, device: &str,
        action: cognia_tenant_auth::private_actions::PrivateAction)
        -> Option<cognia_tenant_auth::private_actions::ExplicitResourceGrant> {
        crate::workspace_access::run_grant(binding, recipient, device, action).await
    }
    async fn fresh_actions(&self, person: &Person) -> Result<Vec<String>, Refusal> {
        crate::standing::authority().actions(person, None, crate::standing::Freshness::Fresh).await
    }
    fn person(&self, principal: &DeviceContext) -> Result<Person, Refusal> {
        let store = crate::security_store::security_store()
            .ok_or_else(|| forbidden("host_principal_unbound"))?;
        bound_device_person(&store, principal)
    }

    async fn actions(&self, person: &Person, workspace: Option<&str>) -> Result<Vec<String>, Refusal> {
        let mut actions = crate::standing::authority().actions(person, workspace, crate::standing::Freshness::Fresh).await?;
        // Organization roles cannot act as platform operators. This also
        // excludes unscoped event streams and claiming unassigned mounts.
        actions.retain(|action| action != "host.global-surfaces");
        Ok(actions)
    }
}

/// The person a device principal is bound to on this Host, if any.
pub fn bound_person(principal: &DeviceContext) -> Option<Person> {
    LIVE.person(principal).ok()
}

fn bound_device_person(
    store: &crate::security_store::SecurityStore,
    principal: &DeviceContext,
) -> Result<Person, Refusal> {
    bound_device_keys(store, &principal.scope, &principal.tenant_id, &principal.device_id)
}

fn bound_device_keys(store: &crate::security_store::SecurityStore, scope: &str, tenant: &str, device: &str)
    -> Result<Person, Refusal> {
    let unbound = || forbidden("host_principal_unbound");
    // Management routes label a DPoP-proved device as owner. That label does
    // not give it the loopback service principal's authority.
    if !matches!(scope, "device" | "owner") {
        return Err(unbound());
    }
    let binding = store
        .active_oidc_device_person(tenant, device)
        .map_err(|_| unbound())?
        .ok_or_else(unbound)?;
    Ok(Person {
        org: binding.org_id.to_string(),
        user: binding.user_id.to_string(),
    })
}

pub(crate) fn map_authority_error(error: crate::workspace_access::WorkspaceAccessError) -> Refusal {
    use crate::workspace_access::WorkspaceAccessError::*;
    match error {
        OrgSuspended => forbidden("org_suspended"),
        // ADR-0253 §8: the collaboration plane answers a non-member 404. A
        // bare 403 is the Host's own credential refused (a scope that does
        // not cover the org): its outage, never a reason to depart anyone.
        Upstream { status: 404 } => forbidden("person_not_member"),
        Unauthorized | Upstream { status: 400..=499 } => unavailable("host_authority_unavailable"),
        InvalidTarget(_) => forbidden("workspace_unresolved"),
        _ => unavailable("host_authority_unavailable"),
    }
}

/// The only exception to skipping new checks in single-user mode is an
/// operator explicitly disabling execution. Invalid settings also refuse.
pub fn execution_enabled() -> bool {
    let value = match std::env::var("COGNIA_EXECUTION") {
        Ok(value) => Some(value),
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => return false,
    };
    cognia_environment::policy::ExecutionSetting::parse(value.as_deref())
        .is_ok_and(|setting| setting == cognia_environment::policy::ExecutionSetting::Enabled)
}

pub fn execution_available() -> bool {
    availability(deployment_mode(), execution_enabled(), crate::environment_pool::installed().is_some())
}

pub(crate) fn require_execution_path(personal: bool) -> Result<(), &'static str> {
    if deployment_mode() != DeploymentMode::MultiTenant { return Ok(()); }
    if !crate::standing::execution_ready() { return Err("standing_stream_frozen"); }
    use cognia_sandbox_pool::capability_proof::CapabilityPath;
    let flags = cognia_core::deployment::OrgCapabilitySwitches::from_env();
    let path = if personal {
        if !flags.personal_execution { return Err("personal_execution_disabled"); }
        CapabilityPath::PersonalExecution
    } else {
        if !flags.workspace_execution { return Err("workspace_execution_disabled"); }
        CapabilityPath::WorkspaceExecution
    };
    cognia_sandbox_pool::boot::require_active_proof(path).map_err(|_| "execution_isolation_unavailable")
}

/// A task cancelled while waiting for the plane has not handed execution
/// to the provider. Its matching release also fences a delayed commit.
struct PendingPermit(Option<PlacementBinding>);

impl PendingPermit {
    async fn cancel(&mut self) {
        let Some(binding) = self.0.as_ref() else { return };
        match cognia_external_agent::spawn_authority::settle_execution(binding).await {
            Ok(()) => self.0 = None,
            Err(error) => log::warn!("unused permit settlement pending: {error}"),
        }
    }
}

impl Drop for PendingPermit {
    fn drop(&mut self) {
        if let Some(binding) = self.0.take() {
            tokio::spawn(async move {
                if let Err(error) = cognia_external_agent::spawn_authority::settle_execution(&binding).await {
                    log::warn!("cancelled permit settlement pending: {error}");
                }
            });
        }
    }
}

/// Commit authority called by the actual runtime after queueing and image
/// preparation. Recheck every authority used for the prepared placement.
pub async fn commit_execution(admission: ExecutionAdmission,
    charge: cognia_external_agent::spawn_authority::ExecutionCharge) -> Result<(), &'static str> {
    use crate::auth_lease::{ExecutionPermit, RUN_AUTH_RENEW_INTERVAL};
    let b = &admission.binding;
    let personal = person_execution_owner(b).is_some();
    let actor = Person { org: b.org_id.clone(), user: b.actor_user_id.clone() };
    let revision = {
        let gate = STANDING_ADMISSION_GATE.lock();
        if gate.is_frozen() { return Err("standing_stream_frozen"); }
        gate.revocation_watermark(&actor.org, &actor.user).max(1)
    };
    let started = Instant::now();
    let current = tokio::time::timeout(RUN_AUTH_RENEW_INTERVAL,
        LIVE.actions(&actor, (!personal).then_some(b.workspace_id.as_str()))).await
        .map_err(|_| "host_authority_unavailable")?.map_err(|e| e.code)?;
    if !personal && !admission.actions.iter().all(|a| current.contains(a)) {
        return Err("execution_standing_changed");
    }
    if !execution_enabled() { return Err("execution_disabled"); }
    require_execution_path(personal)?;
    let host = std::env::var("COGNIA_DEPLOYMENT_ID").map_err(|_| "host_identity_missing")?;
    if host.trim().is_empty() || std::env::var("COGNIA_COLLAB_ORG_ID").as_deref() != Ok(&b.org_id) {
        return Err("host_org_mismatch");
    }
    use cognia_sandbox_pool::capability_proof::CapabilityPath;
    let path = if personal { CapabilityPath::PersonalExecution } else { CapabilityPath::WorkspaceExecution };
    let proof = || cognia_sandbox_pool::boot::verify_execution_proof(path, &charge)
        .map_err(|_| "execution_isolation_unavailable");
    proof()?;
    let mut pending = PendingPermit(Some(b.clone()));
    let confirmed = match crate::workspace_access::reserve_execution(b, &charge).await {
        Ok(confirmed) => confirmed,
        Err(code) => {
            if matches!(code, "execution_authority_unavailable" | "execution_authority_malformed") {
                pending.cancel().await;
            } else {
                // Explicit refusals, including a duplicate operation, give
                // this request no authority to release the original run.
                pending.0 = None;
            }
            return Err(code);
        }
    };
    let permit = ExecutionPermit {
        permit_id: confirmed.permit_id, org_id: b.org_id.clone(), subject_id: b.actor_user_id.clone(),
        host_id: confirmed.host_id, operation_id: b.run_id.clone(), request_digest: confirmed.request_digest,
        auth_revision: revision, expires_at: started + RUN_AUTH_RENEW_INTERVAL,
    };
    let outcome = (|| {
        proof()?;
        if !crate::standing::execution_ready() { return Err("standing_stream_frozen"); }
        let mut gate = STANDING_ADMISSION_GATE.lock();
        if personal && !PERSON_EXECUTION_LEASES.lock().values().any(|l| &l.binding == b
            && l.auth_lease.is_valid_at(Instant::now(), revision)) {
            return Err("person_lease_inactive");
        }
        gate.consume_permit(&permit, &host, &admission.binding.scratch_path(), Instant::now())
    })();
    if outcome.is_ok() {
        pending.0 = None;
        if !personal {
            crate::standing::authority().track_workspace(actor, b.workspace_id.clone());
        }
    } else {
        pending.cancel().await;
    }
    outcome
}

/// P6d probes the local driver only; remote providers cannot attest mounts.
pub async fn person_execution_available() -> bool {
    if !execution_enabled() || require_execution_path(true).is_err() { return false; }
    let Some(pool) = crate::environment_pool::installed() else { return false; };
    let status = match pool.providers.as_ref() {
        Some(providers) => match providers.member("local") {
            Some(local) => local.status.clone(),
            None => return false,
        },
        None => pool.status.clone(),
    };
    let Ok(Ok(tiers)) = tokio::time::timeout(Duration::from_secs(10), status.available_tiers()).await else { return false; };
    if !person_execution_tiers(true, Some(&tiers)) { return false; }
    tokio::task::spawn_blocking(move || {
        use cognia_sandbox_pool::admission::SandboxAdmission;
        crate::environment_pool::person_environment_spec(&pool.admission).is_ok_and(|spec| pool.admission.recheck(&spec, &tiers).is_ok())
    }).await.unwrap_or(false)
}
pub fn person_execution_tiers(enabled: bool, tiers: Option<&[cognia_environment::spec::IsolationTier]>) -> bool {
    enabled && tiers.is_some_and(|tiers| tiers.iter().any(|tier| *tier >= cognia_environment::spec::IsolationTier::Gvisor))
}
pub async fn person_execution_standing(person: &crate::person_partition::PersonPartition) -> Result<(), Problem> {
    LIVE.fresh_actions(&Person { org: person.org_id.clone(), user: person.user_id.clone() }).await
        .map(|_| ()).map_err(Problem::from)
}

#[cfg(any(test, feature = "test-support"))]
pub use crate::standing::test_support as person_standing_test_support;

/// Process-wide ADR-0272 Q1/F06 standing admission gate tracking revocation
/// watermarks, one-use execution permits, and bounded 30s run authorization leases.
static STANDING_ADMISSION_GATE: Lazy<Mutex<crate::auth_lease::StandingAdmissionGate>> =
    Lazy::new(Default::default);

pub fn standing_admission_gate() -> &'static Mutex<crate::auth_lease::StandingAdmissionGate> {
    &STANDING_ADMISSION_GATE
}

/// Authorize a private member resource action through the unified
/// `cognia-tenant-auth` private-action matrix (ADR-0272 §3.2).
pub fn authorize_private_resource_surface(
    caller: &cognia_tenant_auth::private_actions::PrivateResourceCaller<'_>,
    action: cognia_tenant_auth::private_actions::PrivateAction,
) -> Result<(), Refusal> {
    cognia_tenant_auth::actions::authorize_private_action(caller, action)
        .map_err(|_| forbidden("private_resource_action_forbidden"))
}

/// Validate that a Host/service/bot identity call does not confuse the three
/// separated service identity classes (ADR-0272 §3.3).
pub fn validate_host_service_identity(
    kind: crate::auth_lease::ServiceIdentityKind,
    acting_for_member: bool,
    verified_actor_bound: bool,
    requests_internal_service_exception: bool,
) -> Result<(), Refusal> {
    crate::auth_lease::validate_service_identity_call(
        kind,
        acting_for_member,
        verified_actor_bound,
        requests_internal_service_exception,
    )
    .map_err(forbidden)
}

/// P6e lifecycle hooks captured at spawn. The exact generation is compared
/// before renewal/revocation, so delayed exits cannot retire replacements.
/// Also binds a Q1 30-second [`crate::auth_lease::RunAuthLease`] so expired
/// or standing-revoked leases stop renewing immediately.
struct PersonExecutionLease {
    binding: PlacementBinding,
    auth_lease: crate::auth_lease::RunAuthLease,
    keep: Arc<dyn Fn(i64) -> bool + Send + Sync>,
    revoke: Arc<dyn Fn() + Send + Sync>,
}
static PERSON_EXECUTION_LEASES: Lazy<Mutex<HashMap<String, PersonExecutionLease>>> = Lazy::new(Default::default);
pub fn person_execution_lease_bind(id: &str, binding: &PlacementBinding,
    keep: Arc<dyn Fn(i64) -> bool + Send + Sync>, revoke: Arc<dyn Fn() + Send + Sync>) -> Result<(), &'static str> {
    let gate = STANDING_ADMISSION_GATE.lock();
    if gate.is_frozen() { return Err("standing_stream_frozen"); }
    let mut leases = PERSON_EXECUTION_LEASES.lock();
    if leases.contains_key(id) { return Err("credential_delivery_refused"); }
    let now = Instant::now();
    let revision = gate.revocation_watermark(&binding.org_id, &binding.actor_user_id).max(1);
    let auth_lease = crate::auth_lease::RunAuthLease::issue(id, &binding.org_id,
        &binding.actor_user_id, revision, now, now, None)?;
    if !keep(auth_lease.remaining_at(Instant::now()).as_millis() as i64) {
        return Err("credential_delivery_refused");
    }
    leases.insert(id.into(), PersonExecutionLease { binding: binding.clone(), auth_lease, keep, revoke });
    Ok(())
}

/// A local check never moves the authorization horizon. Only the supervisor's
/// fresh, generation-matched response may do that.
pub fn person_execution_lease_refresh(id: &str, binding: &PlacementBinding) -> bool {
    update_lease(id, binding, None)
}

fn update_lease(id: &str, binding: &PlacementBinding, query: Option<Instant>) -> bool {
    let removed = {
        let gate = STANDING_ADMISSION_GATE.lock();
        let mut leases = PERSON_EXECUTION_LEASES.lock();
        let Some(lease) = leases.get_mut(id).filter(|l| &l.binding == binding) else { return false };
        let now = Instant::now();
        let watermark = gate.revocation_watermark(&binding.org_id, &binding.actor_user_id);
        if !gate.is_frozen() && lease.auth_lease.is_valid_at(now, watermark) {
            let Some(start) = query else { return true };
            if start < lease.auth_lease.issued_at { return true; }
            if let Ok(next) = crate::auth_lease::RunAuthLease::issue(id, &binding.org_id,
                &binding.actor_user_id, lease.auth_lease.auth_revision, start, now, None) {
                let ttl = next.remaining_at(Instant::now()).as_millis() as i64;
                if ttl > 0 && (lease.keep)(ttl) {
                    lease.auth_lease = next;
                    return true;
                }
            }
        }
        leases.remove(id)
    };
    if let Some(lease) = removed { (lease.revoke)(); }
    false
}

/// Start at bind time, including time queued for a sandbox. Filesystem
/// measurements and lifecycle locks cannot delay authorization renewal.
pub fn supervise_person_execution(id: String, binding: PlacementBinding) {
    tokio::spawn(async move {
        let person = Person { org: binding.org_id.clone(), user: binding.actor_user_id.clone() };
        let interval = crate::auth_lease::RUN_AUTH_RENEW_INTERVAL;
        // Schedule from the previous start. A slow authority response
        // must not shift every subsequent renewal towards the deadline.
        let mut next = tokio::time::Instant::now() + interval;
        loop {
            tokio::time::sleep_until(next).await;
            next = tokio::time::Instant::now() + interval;
            if !person_execution_lease_refresh(&id, &binding) { break; }
            let started = Instant::now();
            if !matches!(tokio::time::timeout(interval, LIVE.fresh_actions(&person)).await, Ok(Ok(_))) {
                person_execution_lease_revoke(&id, &binding);
                break;
            }
            if !update_lease(&id, &binding, Some(started)) { break; }
        }
    });
}

pub fn person_execution_lease_revoke(id: &str, binding: &PlacementBinding) {
    let lease = {
        let mut leases = PERSON_EXECUTION_LEASES.lock();
        if leases.get(id).is_some_and(|lease| lease.binding == *binding) { leases.remove(id) } else { None }
    };
    if let Some(lease) = lease { (lease.revoke)(); }
}

/// Only an authoritative departure advances the subject watermark.
pub(crate) fn revoke_member_leases(org: &str, user: Option<&str>) {
    let removed = {
        let mut gate = STANDING_ADMISSION_GATE.lock();
        let mut leases = PERSON_EXECUTION_LEASES.lock();
        let mut subjects = std::collections::BTreeSet::new();
        if let Some(user) = user { subjects.insert(user.to_owned()); }
        let removed: Vec<_> = leases.extract_if(|_, lease| lease.binding.org_id == org
            && user.is_none_or(|u| u == lease.binding.actor_user_id)).collect();
        subjects.extend(removed.iter().map(|(_, l)| l.binding.actor_user_id.clone()));
        for subject in subjects {
            let next = gate.revocation_watermark(org, &subject).max(1).saturating_add(1);
            gate.record_revocation(org, &subject, next);
        }
        removed
    };
    for (_, lease) in removed { (lease.revoke)(); }
}

/// The people with a live sandboxed run on this Host (ADR-0253 §3 sweep).
pub fn person_execution_lease_people() -> Vec<crate::person_partition::PersonPartition> {
    let mut people: Vec<_> = PERSON_EXECUTION_LEASES.lock().values()
        .filter_map(|lease| person_execution_owner(&lease.binding)).collect();
    people.sort_by(|a, b| a.local_account_id.cmp(&b.local_account_id));
    people.dedup();
    people
}

/// Why the Host stopped a run it placed, by agent id, for the run's exit
/// event (ADR-0253 §3). A person run carries its own reason; this covers
/// runs placed in an organization workspace.
static RUN_STOP_REASONS: Lazy<Mutex<HashMap<String, &'static str>>> = Lazy::new(Default::default);
pub fn run_stop_reason(id: &str) -> Option<&'static str> {
    RUN_STOP_REASONS.lock().get(id).copied()
}
pub fn forget_run_stop_reason(id: &str) {
    RUN_STOP_REASONS.lock().remove(id);
}

/// A run may already exist in the backend before its record is durable.
/// Consult both indexes, taking actual placement only from the live backend.
/// Incomplete inventory still permits stopping positively identified runs.
async fn live_workspace_bindings(directory: &std::path::Path,
    backend: &dyn cognia_external_agent::exec_backend::ExecBackend) -> (Vec<(String, PlacementBinding)>, bool) {
    use cognia_external_agent::process::ExternalAgentProcessState::{Starting, Stopped, Failed};
    let path = directory.join("companion/execution-bindings.json");
    let records = tokio::task::spawn_blocking(move || ExecutionBindings(path).read()).await;
    let mut ids: std::collections::HashSet<_> = backend.list().await.into_iter().collect();
    let mut complete = false;
    if let Ok(Ok(records)) = records {
        ids.extend(records.keys().filter_map(|key| key.strip_prefix("external-agent:").map(str::to_owned)));
        complete = true;
    }
    let mut runs = Vec::new();
    for id in ids {
        if matches!(backend.status(&id).await, None | Some(Stopped | Failed)) { continue; }
        // RunnerReservation exposes a starting id during image preparation,
        // before there is a placement. It must still pass commit_execution.
        // Recheck status so an already running, unreadable placement fails.
        let info = backend.get_info(&id).await;
        if (info.is_err() || info.as_ref().is_ok_and(|value|
            value.pointer("/placement/kind").and_then(Value::as_str) == Some("waiting")))
            && matches!(backend.status(&id).await, None | Some(Starting | Stopped | Failed)) { continue; }
        let binding = info.ok().and_then(|info| info.pointer("/placement/binding").cloned())
            .and_then(|value| serde_json::from_value::<PlacementBinding>(value).ok());
        match binding {
            Some(binding) if person_execution_owner(&binding).is_none() => runs.push((id, binding)),
            None => complete = false,
            _ => {}
        }
    }
    (runs, complete)
}

/// ADR-0253 §3 `workspace_removed`: stop the runs `user` placed in
/// `workspace`, each recorded as `revoked_during_run`. Their other runs and
/// every other person's run in that workspace go on. Returns the stopped ids.
pub async fn stop_workspace_executions(directory: &std::path::Path, backend: &dyn cognia_external_agent::exec_backend::ExecBackend,
    org: &str, user: &str, workspace: &str, timeout: Duration) -> Result<Vec<String>, &'static str> {
    tokio::time::timeout(timeout, async {
        use cognia_external_agent::process::ExternalAgentProcessState::{Stopped, Failed};
        use futures_util::StreamExt;
        let (runs, complete) = live_workspace_bindings(directory, backend).await;
        let placed = runs.into_iter().filter(|(_, binding)|
            binding.org_id == org && binding.actor_user_id == user && binding.workspace_id == workspace);
        let mut stops = futures_util::stream::iter(placed).map(|(id, expected)| async move {
            let _run = person_execution_run_lock(&id).lock_owned().await;
            if matches!(backend.status(&id).await, None | Some(Stopped | Failed)) { return Ok(None); }
            // Neither a reused agent id nor a replacement of the same owner
            // may be stopped using a check for the previous generation.
            let info = backend.get_info(&id).await.map_err(|_| "execution_binding_store_unavailable")?;
            let binding = info.pointer("/placement/binding").cloned()
                .and_then(|value| serde_json::from_value::<PlacementBinding>(value).ok())
                .ok_or("execution_binding_store_unavailable")?;
            if binding != expected { return Ok(None); }
            RUN_STOP_REASONS.lock().insert(id.clone(), crate::standing::REVOKED_DURING_RUN);
            if backend.kill(&id).await.is_err() {
                forget_run_stop_reason(&id);
                return Err("execution_binding_store_unavailable");
            }
            while !matches!(backend.status(&id).await, None | Some(Stopped | Failed)) {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Ok(Some(id))
        }).buffer_unordered(8);
        let mut stopped = Vec::new();
        let mut failed = (!complete).then_some("execution_binding_store_unavailable");
        while let Some(result) = stops.next().await {
            match result {
                Ok(Some(id)) => stopped.push(id),
                Ok(None) => {}
                Err(code) => failed = Some(code),
            }
        }
        failed.map_or(Ok(stopped), Err)
    }).await.map_err(|_| "execution_stop_timeout")?
}

/// Every live run placed in an organization workspace, as the person who
/// placed it and the workspace (ADR-0253 §3).
pub async fn active_workspace_placements(directory: &std::path::Path,
    backend: &dyn cognia_external_agent::exec_backend::ExecBackend) -> crate::standing::WorkspaceInventory {
    let (runs, complete) = live_workspace_bindings(directory, backend).await;
    let mut placements: Vec<_> = runs.into_iter().map(|(_, binding)|
        (Person { org: binding.org_id, user: binding.actor_user_id }, binding.workspace_id)).collect();
    placements.sort_by(|a, b| (&a.0.org, &a.0.user, &a.1).cmp(&(&b.0.org, &b.0.user, &b.1)));
    placements.dedup();
    crate::standing::WorkspaceInventory { placements, complete }
}

/// P6d ownership is derived from a Host binding, never from event/request ids.
pub fn person_execution_owner(binding: &PlacementBinding) -> Option<crate::person_partition::PersonPartition> {
    let person = crate::person_partition::PersonPartition::new(binding.org_id.clone(), binding.actor_user_id.clone());
    (binding.workspace_id == format!("person:{}", person.local_account_id)).then_some(person)
}
/// Serializes partition execution with purge. Weak slots do not retain accounts.
pub fn person_execution_lock(account: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: Lazy<Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>> = Lazy::new(Default::default);
    let mut locks = LOCKS.lock();
    locks.retain(|_, lock| lock.strong_count() != 0);
    let lock = locks.get(account).and_then(std::sync::Weak::upgrade).unwrap_or_else(|| Arc::new(tokio::sync::Mutex::new(())));
    locks.insert(account.into(), Arc::downgrade(&lock));
    lock
}

/// P6d purge and RPC controls share the same agent-id fence. A persisted
/// record alone cannot authorize killing a replacement owned by someone else.
pub fn person_execution_run_lock(id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: Lazy<Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>> = Lazy::new(Default::default);
    let mut locks = LOCKS.lock();
    locks.retain(|_, lock| lock.strong_count() != 0);
    let lock = locks.get(id).and_then(std::sync::Weak::upgrade).unwrap_or_else(|| Arc::new(tokio::sync::Mutex::new(())));
    locks.insert(id.into(), Arc::downgrade(&lock));
    lock
}

fn availability(mode: DeploymentMode, enabled: bool, sandboxes: bool) -> bool {
    enabled && (mode == DeploymentMode::SingleUser || sandboxes)
}

pub async fn authorize(capability: &str, arm: Option<&str>, principal: &DeviceContext, workspace: Option<&str>) -> Result<(), Problem> {
    authorize_entry(capability, arm, false, principal, workspace).await
}

/// Stream adapters can launch work without a manifest descriptor (PTY/ACP).
/// Their explicit execution flag does not make observation capabilities
/// execution-wide; the main events/RPC carrier stays available.
/// Direct browser/ACP execution has no Host-bound placement and is inert on
/// multi-tenant Hosts until a sandbox-aware socket adapter exists (Rule 7).
pub async fn authorize_channel(capability: &str, execution: bool, principal: &DeviceContext) -> Result<(), Problem> {
    authorize_entry(capability, None, execution, principal, None).await
}

async fn authorize_entry(capability: &str, arm: Option<&str>, execution_channel: bool,
    principal: &DeviceContext, workspace: Option<&str>) -> Result<(), Problem> {
    let enabled = execution_enabled();
    if deployment_mode() == DeploymentMode::MultiTenant && !crate::jwt::is_service_scope(Some(&principal.scope)) {
        let flags = cognia_core::deployment::OrgCapabilitySwitches::from_env();
        let policy = POLICY.as_ref().map_err(|_| Problem::from(forbidden("host_surface_forbidden")))?;
        if !flags.org_data && (policy.get(capability).is_some_and(|e| e.class == SurfaceClass::HostData)
            || arm.is_some_and(|cmd| policy.person_host_state_capability(cmd).is_some())) {
            return Err(unavailable("org_data_disabled").into());
        }
    }
    let result = if channel_execution_refused(deployment_mode(), enabled, execution_channel) {
        Err(unavailable("execution_isolation_unavailable"))
    } else {
        decide(deployment_mode(), enabled, crate::environment_pool::installed().is_some(),
            &LIVE, capability, arm, principal, workspace).await
    };
    if let Err(refusal) = &result {
        crate::audit::record_async("host_surface_authorize", &principal.device_id, &principal.scope, "deny",
            json!({ "capability": capability, "arm": arm, "code": refusal.code })).await;
    }
    result.map_err(Problem::from)
}

fn channel_execution_refused(mode: DeploymentMode, enabled: bool, execution: bool) -> bool {
    execution && (!enabled || mode == DeploymentMode::MultiTenant)
}

pub async fn decide(mode: DeploymentMode, execution: bool, sandboxes: bool, provider: &dyn StandingProvider,
    capability: &str, arm: Option<&str>, principal: &DeviceContext, workspace: Option<&str>) -> Result<(), Refusal> {
    if capability == crate::org_policy::CAPABILITY {
        return org_policy_standing(mode, provider, principal).await.map(|_| ());
    }
    // No policy parse, identity/store read or provider call on the legacy path.
    if mode == DeploymentMode::SingleUser && execution { return Ok(()); }
    decide_with_person_fleet(mode, execution, sandboxes, provider, capability, arm, principal, workspace,
        crate::person_partition::fleet().is_some()).await
}

async fn org_policy_standing(mode: DeploymentMode, provider: &dyn StandingProvider, principal: &DeviceContext) -> Result<Option<Person>, Refusal> {
    crate::org_policy::require_mode(mode)
        .map_err(|problem| Refusal { status: problem.status_code(), code: crate::org_policy::ORG_SCOPE_UNAVAILABLE })?;
    if crate::jwt::is_service_scope(Some(&principal.scope)) { return Ok(None); }
    let person = provider.person(principal)?;
    let actions = provider.fresh_actions(&person).await?;
    if !actions.iter().any(|action| action == "org.policy.manage") { return Err(forbidden("host_surface_forbidden")); }
    Ok(Some(person))
}

pub async fn org_policy_person(principal: &DeviceContext) -> Result<Person, Problem> {
    org_policy_standing(deployment_mode(), &LIVE, principal).await
        .and_then(|person| person.ok_or_else(|| forbidden("host_principal_unbound")))
        .map_err(Problem::from)
}

#[allow(clippy::too_many_arguments)]
async fn decide_with_person_fleet(mode: DeploymentMode, execution: bool, sandboxes: bool, provider: &dyn StandingProvider,
    capability: &str, arm: Option<&str>, principal: &DeviceContext, workspace: Option<&str>, person_fleet: bool) -> Result<(), Refusal> {
    if principal.scope == "person-brain" {
        return crate::person_chat::person_caller(principal, arm.unwrap_or_default()).map(|_| ())
            .map_err(|_| forbidden("host_surface_forbidden"));
    }
    // No policy parse, identity/store read or provider call on the legacy path.
    if mode == DeploymentMode::SingleUser && execution { return Ok(()); }
    let policy = POLICY.as_ref().map_err(|_| forbidden("host_surface_forbidden"))?;
    let entry = policy.get(capability)
        .ok_or_else(|| forbidden("host_surface_forbidden"))?;
    if !execution && policy.command_executes(capability, arm) {
        return Err(unavailable("execution_isolation_unavailable"));
    }
    if mode == DeploymentMode::SingleUser { return Ok(()); }
    // P5d is deliberately separate from commandOverrides: this data standing
    // applies only to tenant devices on a Host that can actually partition it.
    if person_fleet && !crate::jwt::is_service_scope(Some(principal.scope.as_ref()))
        && arm.is_some_and(|arm| policy.person_host_state_capability(arm).is_some()) {
        person_data_standing(provider, principal).await?;
        return Ok(());
    }
    let entry = arm.and_then(|arm| policy.command_overrides.get(arm)).unwrap_or(entry);
    let (action, workspace) = match entry.class {
        SurfaceClass::Client => return Ok(()),
        SurfaceClass::HostData => {
            if crate::jwt::is_service_scope(Some(principal.scope.as_ref())) { return Ok(()); }
            if !person_fleet { return Err(forbidden("host_data_unpartitioned")); }
            person_data_standing(provider, principal).await?;
            return Ok(());
        },
        SurfaceClass::OperatorOnly => return if crate::jwt::is_service_scope(Some(principal.scope.as_ref())) { Ok(()) } else { Err(forbidden("host_surface_forbidden")) },
        SurfaceClass::OrgAction => (entry.action.as_deref(), None),
        // Raw workspace actions retain their org fallback; never use a renderer id here.
        SurfaceClass::WorkspaceAction => (entry.fallback_org_action.as_deref(), None),
        SurfaceClass::SandboxedExecution => {
            if !sandboxes { return Err(unavailable("execution_isolation_unavailable")); }
            let workspace = workspace.filter(|workspace| !workspace.trim().is_empty())
                .ok_or_else(|| forbidden("workspace_unresolved"))?;
            // P4 binds mounts/placement to this admitted workspace and actor.
            (Some("execution.request"), Some(workspace))
        }
    };
    let action = action.ok_or_else(|| forbidden("host_surface_forbidden"))?;
    let person = provider.person(principal)?;
    let actions = provider.actions(&person, workspace).await?;
    if actions.iter().any(|value| value == action) { Ok(()) } else { Err(forbidden("host_surface_forbidden")) }
}

/// A successful org-only lookup is live non-guest standing: the collaboration
/// authority refuses workspace/session-only guests. Members may have zero org
/// management actions; requiring an action here would exclude ordinary members.
async fn person_data_standing(provider: &dyn StandingProvider, principal: &DeviceContext) -> Result<Person, Refusal> {
    let person = provider.person(principal)?;
    provider.actions(&person, None).await?;
    Ok(person)
}

/// Whether `principal` acts inside a person partition on this Host: a tenant
/// caller on a multi-tenant Host. The operator's service scope and every
/// single-user Host act for the Host itself (ADR-0253).
fn partitioned_caller(principal: &DeviceContext) -> bool {
    deployment_mode() == DeploymentMode::MultiTenant && !crate::jwt::is_service_scope(Some(principal.scope.as_ref()))
}

/// Operation reads have no command args. Re-resolve the current verified
/// person and standing rather than trusting the receipt's historical device.
pub(crate) async fn operation_person(principal: &DeviceContext) -> Result<Option<crate::person_partition::PersonPartition>, Problem> {
    if !partitioned_caller(principal) { return Ok(None); }
    let person = person_data_standing(&LIVE, principal).await
        .map_err(Problem::from)?;
    Ok(Some(person.partition()))
}

/// What one device's event stream may carry (P6e live replies).
///
/// `/ws/events` and the relay data channel deliver the Host's frames. A frame
/// with no partition stamp is Host-wide (git status, fleet, connectors, the
/// operator's own sessions) and needs `host.observe`, which an org member
/// holds only through `host.global-surfaces`. Without a stream at all a member
/// never saw their own transcript move, their chat stream or their agent's
/// live reply: all partition-stamped. So on a Host with person partitions a
/// member with data standing gets exactly the frames of their partition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EventsAudience {
    /// Every frame the connection's other visibility rules allow.
    Host,
    /// Only frames stamped with this person partition account.
    Partition(String),
}

impl EventsAudience {
    /// Whether this audience may receive `frame`.
    pub fn allows(&self, frame: &crate::event_bus::EventFrame) -> bool {
        match self {
            Self::Host => true,
            Self::Partition(account) => frame.partition_account_id.as_deref() == Some(account.as_str()),
        }
    }
}

/// Decide a device's event audience now. Called when its socket ticket is
/// issued and again while the stream lives, so a demotion or departure takes
/// effect without a reconnect.
pub async fn events_audience(principal: &DeviceContext) -> Result<EventsAudience, Problem> {
    if deployment_mode() == DeploymentMode::MultiTenant && !crate::jwt::is_service_scope(Some(&principal.scope))
        && !cognia_core::deployment::OrgCapabilitySwitches::from_env().org_data {
        return Err(unavailable("org_data_disabled").into());
    }
    let result = events_audience_with(deployment_mode(), execution_enabled(),
        crate::environment_pool::installed().is_some(), &LIVE, principal,
        crate::person_partition::fleet().is_some()).await;
    if let Err(refusal) = &result {
        crate::audit::record_async("host_surface_authorize", &principal.device_id, &principal.scope, "deny",
            json!({ "capability": "host.observe", "arm": "events", "code": refusal.code })).await;
    }
    result.map_err(Problem::from)
}

async fn events_audience_with(mode: DeploymentMode, execution: bool, sandboxes: bool, provider: &dyn StandingProvider,
    principal: &DeviceContext, person_fleet: bool) -> Result<EventsAudience, Refusal> {
    let whole = decide_with_person_fleet(mode, execution, sandboxes, provider, "host.observe", None, principal,
        None, person_fleet).await;
    match whole {
        Ok(()) => Ok(EventsAudience::Host),
        Err(refusal) if refusal.code == "host_surface_forbidden" && mode == DeploymentMode::MultiTenant
            && person_fleet && !crate::jwt::is_service_scope(Some(principal.scope.as_ref())) => {
            let person = person_data_standing(provider, principal).await?;
            Ok(EventsAudience::Partition(person.partition().local_account_id))
        }
        Err(refusal) => Err(refusal),
    }
}

pub async fn person_partition(capability: &str, command: &str, principal: &DeviceContext)
    -> Result<Option<crate::person_partition::PersonPartition>, Problem> {
    if principal.scope == "person-brain" {
        return crate::person_chat::person_caller(principal, command).map(Some);
    }
    if !partitioned_caller(principal) { return Ok(None); }
    let policy = POLICY.as_ref().map_err(|_| Problem::with_status(StatusCode::FORBIDDEN, "host_surface_forbidden", "invalid Host policy"))?;
    if crate::browser_gateway::is_browser_rpc(command) {
        let person = person_data_standing(&LIVE, principal).await.map_err(Problem::from)?;
        return Ok(Some(person.partition()));
    }
    let partition_host_state = crate::person_partition::fleet().is_some()
        && policy.person_host_state_capability(command).is_some();
    if policy.command_overrides.contains_key(command)
        || (!partition_host_state && !policy.get(capability).is_some_and(|entry| entry.class == SurfaceClass::HostData)) { return Ok(None); }
    // The normal gate already checked standing. Reuse its bounded cache and
    // derive authority only from the verified binding, never from args.
    let person = person_data_standing(&LIVE, principal).await
        .map_err(Problem::from)?;
    Ok(Some(person.partition()))
}

/// Legacy explicit browser scopes, retained for single-user compatibility.
/// Multi-tenant execution uses execution_workspace and Host record lookup;
/// a generic workspaceId on a later request never grants authority.
pub fn command_workspace<'a>(command: &str, args: &'a Value) -> Option<&'a str> {
    match command {
        // browser_gateway::dispatch reads this exact field for both commands.
        "browser_session_ensure" | "browser_profile_delete" => args.get("workspaceId")?.as_str(),
        _ => None,
    }
}

/// Host-owned execution records. Brain-owned sessions, workflow runs, goals,
/// rooms and tasks deliberately have no resolver here: their execution is
/// still in the Host process and remains inert in multi-tenant mode (Rule 7).
pub trait ExecutionBindingLookup: Send + Sync {
    fn binding(&self, id: &str) -> Result<Option<PlacementBinding>, Refusal>;
}

fn record_id<'a>(command: &str, args: &'a Value) -> Option<&'a str> {
    match command {
        "spawn_external_agent" => args.pointer("/config/id")?.as_str(),
        "environment_task_shell_exec" => args.get("owner")?.as_str(),
        "get_external_agent_status" | "send_to_external_agent" | "kill_external_agent" =>
            args.get("agent_id").or_else(|| args.get("agentId"))?.as_str(),
        _ => None,
    }
}

fn record_key(command: &str, id: &str) -> String {
    format!("{}:{id}", if command == "environment_task_shell_exec" { "task-shell" } else { "external-agent" })
}

fn record_command(command: &str) -> bool {
    matches!(command, "get_external_agent_status" | "send_to_external_agent" | "kill_external_agent")
}

/// Host-brain arms on a multi-tenant Host. Pool availability never makes Host
/// JS/sidecar code isolated, so an arm that launches work stays inert for every
/// principal; no client id can lift this. A non-executing arm
/// (`nonExecutionCommands`: ownership leases, settings, state flags) called by
/// the loopback service principal is the Host's own brain managing its own
/// runtime (the connector runtime lease is required for readiness). Tenant
/// callers have no workspace to resolve it against.
fn host_brain_refusal(executes: bool, service: bool) -> Option<Refusal> {
    if executes { return Some(unavailable("execution_isolation_unavailable")); }
    if service { return None; }
    Some(forbidden("workspace_unresolved"))
}

fn host_brain_execution(capability: &str, command: &str) -> bool {
    (POLICY.as_ref().ok().and_then(|policy| policy.get(capability))
        .is_some_and(|entry| entry.class == SurfaceClass::SandboxedExecution) && !record_command(command))
        || matches!(command, "external_agent_admit_run" | "external_agent_run_turn" | "external_agent_cancel_run"
            | "external_agent_release_run" | "external_agent_resolve_decision")
}

/// Pure resolution: creation alone consumes workspaceId; every subsequent
/// operation ignores it and reads the immutable Host record instead.
pub fn execution_workspace(command: &str, args: &Value, lookup: &dyn ExecutionBindingLookup)
    -> Result<Option<String>, Refusal> {
    if matches!(command, "spawn_external_agent" | "environment_task_shell_exec") {
        return Ok(args.get("workspaceId").and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty()).map(str::to_owned));
    }
    match record_id(command, args) {
        Some(id) => Ok(lookup.binding(&record_key(command, id))?.map(|binding| binding.workspace_id)),
        None => Ok(None),
    }
}

/// Stored beside the Host's other companion state. Only a successful Host
/// creation can replace an execution generation; controls never change it.
struct ExecutionBindings(std::path::PathBuf);
static BINDING_WRITER: Mutex<()> = Mutex::new(());
const EXECUTION_BINDING_LIMIT: usize = 1024;
const EXECUTION_BINDING_BYTES: u64 = 2 * 1024 * 1024;
impl ExecutionBindings {
    fn read(&self) -> Result<HashMap<String, PlacementBinding>, Refusal> {
        match std::fs::File::open(&self.0) {
            Ok(file) => {
                use std::io::Read;
                let mut bytes = Vec::new();
                file.take(EXECUTION_BINDING_BYTES + 1).read_to_end(&mut bytes)
                    .map_err(|_| unavailable("execution_binding_store_unavailable"))?;
                if bytes.len() as u64 > EXECUTION_BINDING_BYTES { return Err(unavailable("execution_binding_store_full")); }
                serde_json::from_slice(&bytes).map_err(|_| unavailable("execution_binding_store_unavailable"))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(_) => Err(unavailable("execution_binding_store_unavailable")),
        }
    }
    fn insert(&self, id: &str, binding: &PlacementBinding) -> Result<(), Refusal> {
        let _guard = BINDING_WRITER.lock();
        let mut records = self.read()?;
        if let Some(existing) = records.get(id) {
            if existing == binding { return Ok(()); }
            if existing.org_id != binding.org_id || existing.workspace_id != binding.workspace_id
                || existing.actor_user_id != binding.actor_user_id { return Err(forbidden("execution_binding_exists")); }
        } else if records.len() >= EXECUTION_BINDING_LIMIT {
            return Err(unavailable("execution_binding_store_full"));
        }
        records.insert(id.to_owned(), binding.clone());
        self.write(&records)
    }
    fn remove(&self, id: &str, expected: &PlacementBinding) -> Result<(), Refusal> {
        let _guard = BINDING_WRITER.lock();
        let mut records = self.read()?;
        // An old exit/kill must never remove a newer generation with this id.
        if records.get(id) != Some(expected) { return Ok(()); }
        records.remove(id);
        self.write(&records)
    }
    fn write(&self, records: &HashMap<String, PlacementBinding>) -> Result<(), Refusal> {
        let bytes = serde_json::to_vec(records).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        if bytes.len() as u64 > EXECUTION_BINDING_BYTES { return Err(unavailable("execution_binding_store_full")); }
        let parent = self.0.parent().ok_or_else(|| unavailable("execution_binding_store_unavailable"))?;
        std::fs::create_dir_all(parent).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        use std::io::Write;
        file.write_all(&bytes)
            .and_then(|_| file.as_file().sync_all()).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        file.persist(&self.0).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        Ok(())
    }
}
impl ExecutionBindingLookup for ExecutionBindings {
    fn binding(&self, id: &str) -> Result<Option<PlacementBinding>, Refusal> {
        Ok(self.read()?.remove(id))
    }
}
impl ExecutionBindingLookup for HashMap<String, PlacementBinding> {
    fn binding(&self, id: &str) -> Result<Option<PlacementBinding>, Refusal> {
        Ok(self.get(id).cloned())
    }
}

/// The mount root is a separate Host authority from a caller's workspaceId.
/// First assignment requires the existing Host-global administration action;
/// ordinary execution permission never assigns an arbitrary Host directory.
struct WorkspaceMounts {
    path: std::path::PathBuf,
    base: Option<std::path::PathBuf>,
    /// The Host's own spawn policy, which placed every person workspace. A
    /// person mount is checked against it, never against a policy rebuilt
    /// from this store's directory (ADR-0253 G16).
    person_policy: Option<cognia_external_agent::presets::SpawnPolicy>,
}
impl WorkspaceMounts {
    fn new(path: std::path::PathBuf, base: Option<std::path::PathBuf>) -> Self {
        Self { path, base, person_policy: None }
    }
    fn with_person_policy(mut self, policy: Option<cognia_external_agent::presets::SpawnPolicy>) -> Self {
        self.person_policy = policy;
        self
    }
    fn read(&self) -> Result<HashMap<String, String>, Refusal> {
        match std::fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| unavailable("execution_binding_store_unavailable")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(_) => Err(unavailable("execution_binding_store_unavailable")),
        }
    }
    fn key(decision: &ExecutionAdmission) -> String {
        serde_json::to_string(&(&decision.binding.org_id, &decision.binding.workspace_id)).expect("identity serializes")
    }
    #[cfg(test)]
    fn authorize(&self, decision: &ExecutionAdmission, cwd: &str) -> Result<(), Refusal> {
        self.authorized_root(decision, cwd).map(|_| ())
    }
    fn authorized_root(&self, decision: &ExecutionAdmission, cwd: &str) -> Result<std::path::PathBuf, Refusal> {
        if let Some(person) = person_execution_owner(&decision.binding) {
            let policy = self.person_policy.as_ref().ok_or_else(|| unavailable("execution_isolation_unavailable"))?;
            let root = cognia_external_agent::person_workspace::person_workspace_path(policy, &person.local_account_id)
                .map_err(|_| forbidden("workspace_mount_forbidden"))?;
            let canonical = root.canonicalize().map_err(|_| forbidden("workspace_mount_forbidden"))?;
            if canonical != root { return Err(forbidden("workspace_mount_forbidden")); }
            cognia_external_agent::person_workspace::person_workspace_cwd(&canonical, Some(cwd))
                .map_err(|_| forbidden("workspace_mount_forbidden"))?;
            return Ok(canonical);
        }
        let base = self.base.as_ref().ok_or_else(|| forbidden("workspace_root_unconfigured"))?
            .canonicalize().map_err(|_| forbidden("workspace_root_unconfigured"))?;
        if !base.is_dir() { return Err(forbidden("workspace_root_unconfigured")); }
        let supplied = std::path::Path::new(cwd);
        let cwd = supplied.canonicalize().map_err(|_| forbidden("workspace_mount_forbidden"))?;
        // The operator base itself cannot be claimed by an org administrator.
        if cwd == base || !cwd.starts_with(&base) || cwd != supplied || !cwd.is_dir() { return Err(forbidden("workspace_mount_forbidden")); }
        let roots = self.read()?;
        let key = Self::key(decision);
        if roots.iter().any(|(other, root)| other != &key
            && (cwd.starts_with(root) || std::path::Path::new(root).starts_with(&cwd))) {
            return Err(forbidden("workspace_root_claimed"));
        }
        match roots.get(&key) {
            // The driver mounts cwd itself. Accepting an arbitrary child
            // would let a writable sibling replace it with a symlink between
            // canonicalization and the daemon's bind. Mount the assigned root.
            Some(root) if cwd == std::path::Path::new(root) => Ok(cwd),
            Some(_) => Err(forbidden("workspace_mount_forbidden")),
            None if decision.binding.shared_workspace_root(&base).is_ok_and(|root| root == cwd) => Ok(cwd),
            None if decision.has("host.global-surfaces") && deployment_mode() != DeploymentMode::MultiTenant => Ok(cwd),
            None => Err(forbidden("workspace_unresolved")),
        }
    }
    fn persist(&self, decision: &ExecutionAdmission, cwd: &str) -> Result<(), Refusal> {
        let _guard = BINDING_WRITER.lock();
        let canonical = self.authorized_root(decision, cwd)?;
        let mut roots = self.read()?;
        let key = Self::key(decision);
        if roots.contains_key(&key) { return Ok(()); }
        roots.insert(key, canonical.to_string_lossy().into_owned());
        let parent = self.path.parent().ok_or_else(|| unavailable("execution_binding_store_unavailable"))?;
        std::fs::create_dir_all(parent).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        use std::io::Write;
        file.write_all(&serde_json::to_vec(&roots).map_err(|_| unavailable("execution_binding_store_unavailable"))?)
            .and_then(|_| file.as_file().sync_all()).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        file.persist(&self.path).map_err(|_| unavailable("execution_binding_store_unavailable"))?;
        Ok(())
    }
}

/// `cwd` must be the canonical path returned by Host SpawnPolicy, never the
/// caller's raw path. Checks run before staging/probing/starting a container.
pub async fn authorize_execution_mount(state: &crate::SharedState, cwd: &str) -> Result<(), Problem> {
    let Some(decision) = cognia_external_agent::spawn_authority::execution_admission() else { return Ok(()); };
    let root = state.runtime.execution_binding_root(state);
    let base = state.runtime.execution_workspace_base(state);
    let policy = state.runtime.execution_spawn_policy(state);
    let cwd = cwd.to_owned();
    let result = tokio::task::spawn_blocking(move || {
        root.ok_or_else(|| unavailable("execution_binding_store_unavailable"))
            // Claim under the writer lock BEFORE a container can see the path.
            // Concurrent org creations cannot both run before one loses CAS.
            .and_then(|root| WorkspaceMounts::new(root.join("companion/workspace-mounts.json"), base)
                .with_person_policy(policy).persist(&decision, &cwd))
    }).await.unwrap_or_else(|_| Err(unavailable("execution_binding_store_unavailable")));
    result.map_err(Problem::from)
}

/// ADR-0269 §4 (decided 2026-12-12): on a multi-user Host only a person's
/// brain, code this Host ships, declares a start's origin. A device that
/// declares one is refused, as is anyone who writes an origin or an owner
/// on the placement itself: the Host stamps both.
fn refuse_client_origin(args: &Value, principal: &DeviceContext) -> Result<(), Refusal> {
    let on_placement = ["/config/sandbox/origin", "/config/sandbox/owner", "/placement/origin", "/placement/owner"]
        .iter()
        .any(|pointer| args.pointer(pointer).is_some());
    if on_placement || (args.get("origin").is_some() && principal.scope != "person-brain") {
        return Err(forbidden("placement_origin_client_supplied"));
    }
    Ok(())
}

async fn resolve_execution_admission(provider: &dyn StandingProvider, lookup: &dyn ExecutionBindingLookup,
    command: &str, args: &Value, principal: &DeviceContext) -> Result<ExecutionAdmission, Refusal> {
    if args.pointer("/config/sandbox/binding").is_some() || args.pointer("/placement/binding").is_some() {
        return Err(forbidden("placement_binding_client_supplied"));
    }
    refuse_client_origin(args, principal)?;
    if principal.scope == "person-brain" {
        let person = crate::person_chat::person_caller(principal, command).map_err(|_| forbidden("host_surface_forbidden"))?;
        return person_resolve_execution(provider, lookup, command, args, &person).await;
    }
    let workspace = execution_workspace(command, args, lookup)?.ok_or_else(|| forbidden("workspace_unresolved"))?;
    let person = provider.person(principal)?;
    let id = record_id(command, args).filter(|id| !id.is_empty()).ok_or_else(|| forbidden("workspace_unresolved"))?;
    let existing = lookup.binding(&record_key(command, id))?;
    let creating = matches!(command, "spawn_external_agent" | "environment_task_shell_exec");
    let binding = match existing {
        Some(binding) => {
            // A device/operator may never take control of a personal run.
            if person_execution_owner(&binding).is_some() { return Err(forbidden("host_surface_forbidden")); }
            if binding.org_id != person.org || (creating && (binding.workspace_id != workspace || binding.actor_user_id != person.user)) {
                return Err(forbidden("execution_binding_exists"));
            }
            if creating { PlacementBinding { run_id: uuid::Uuid::new_v4().to_string(), ..binding } } else { binding }
        }
        None if creating => PlacementBinding { org_id: person.org.clone(), workspace_id: workspace.clone(), actor_user_id: person.user.clone(), run_id: uuid::Uuid::new_v4().to_string() },
        None => return Err(forbidden("workspace_unresolved")),
    };
    authorize_bound_execution(provider, command, &principal.device_id, &person, binding).await
}

/// Reading the current device link again prevents a queued operation from
/// retaining the previous person's authority after re-pairing or withdrawal.
pub async fn recheck_device_control(command: &str, device_id: &str, tenant_id: Option<&str>,
    scope: Option<&str>, binding: &PlacementBinding) -> Result<(), Problem> {
    if deployment_mode() == DeploymentMode::SingleUser { return Ok(()); }
    let store = crate::security_store::security_store()
        .ok_or_else(|| forbidden("host_principal_unbound"))?;
    let person = bound_device_keys(&store, scope.unwrap_or_default(), tenant_id.unwrap_or_default(), device_id)?;
    authorize_bound_execution(&LIVE, command, device_id, &person, binding.clone()).await?;
    Ok(())
}

async fn authorize_bound_execution(provider: &dyn StandingProvider, command: &str, device: &str,
    person: &Person, binding: PlacementBinding) -> Result<ExecutionAdmission, Refusal> {
    if person_execution_owner(&binding).is_some() || binding.org_id != person.org {
        return Err(forbidden("host_surface_forbidden"));
    }
    let actions = provider.actions(person, Some(&binding.workspace_id)).await?;
    let admission = ExecutionAdmission { binding, actions };
    admission.workspace_read_only().map_err(forbidden)?;
    use cognia_tenant_auth::private_actions::{PrivateAction, PrivateResourceCaller};
    let action = match command {
        "kill_external_agent" => PrivateAction::StopRun,
        "send_to_external_agent" => PrivateAction::AppendInput,
        _ => PrivateAction::ReadPrivateContent,
    };
    if admission.binding.actor_user_id == person.user {
        authorize_private_resource_surface(&PrivateResourceCaller::ResourceOwner { device_within_scope: true }, action)?;
    } else {
        if !matches!(command, "get_external_agent_status" | "kill_external_agent") {
            return Err(forbidden("private_resource_action_forbidden"));
        }
        let grant = provider.run_grant(&admission.binding, &person.user, device, action)
            .await.ok_or_else(|| forbidden("private_resource_action_forbidden"))?;
        authorize_private_resource_surface(&PrivateResourceCaller::ExplicitGrantee {
            grant: &grant, caller_org_id: &person.org, caller_user_id: &person.user,
            caller_device_id: device, target_resource_id: &admission.binding.run_id,
            target_generation: grant.resource_generation, desktop_kind: None,
            now_ms: chrono::Utc::now().timestamp_millis(),
        }, action)?;
    }
    Ok(admission)
}

async fn person_resolve_execution(provider: &dyn StandingProvider, lookup: &dyn ExecutionBindingLookup,
    command: &str, args: &Value, person: &crate::person_partition::PersonPartition) -> Result<ExecutionAdmission, Refusal> {
    provider.fresh_actions(&Person { org: person.org_id.clone(), user: person.user_id.clone() }).await?;
    let id = record_id(command, args).filter(|id| !id.is_empty()).ok_or_else(|| forbidden("workspace_unresolved"))?;
    let existing = lookup.binding(&record_key(command, id))?;
    if existing.as_ref().is_some_and(|binding| person_execution_owner(binding).as_ref() != Some(person)) {
        return Err(forbidden("host_surface_forbidden"));
    }
    let binding = if command == "spawn_external_agent" {
        PlacementBinding { org_id: person.org_id.clone(), workspace_id: format!("person:{}", person.local_account_id),
            actor_user_id: person.user_id.clone(), run_id: uuid::Uuid::new_v4().to_string() }
    } else { existing.ok_or_else(|| forbidden("host_surface_forbidden"))? };
    Ok(ExecutionAdmission { binding, actions: vec!["execution.request".into(), "workspace.write".into(), "credential.use".into()] })
}

/// Called only after sandbox creation succeeds. A failed spawn must not bind
/// a pre-existing legacy process that happened to use the same record id.
pub async fn persist_execution_binding(state: &crate::SharedState, command: &str, args: &Value, cwd: &str) -> Result<(), Problem> {
    let Some(decision) = cognia_external_agent::spawn_authority::execution_admission() else { return Ok(()); };
    if !matches!(command, "spawn_external_agent" | "environment_task_shell_exec") { return Ok(()); }
    // Capture typed authority before crossing the task-local boundary.
    let directory = state.runtime.execution_binding_root(state);
    let base = state.runtime.execution_workspace_base(state);
    let policy = state.runtime.execution_spawn_policy(state);
    let workspace = person_execution_owner(&decision.binding).is_none().then(|| (
        Person { org: decision.binding.org_id.clone(), user: decision.binding.actor_user_id.clone() },
        decision.binding.workspace_id.clone(),
    ));
    let key = record_id(command, args).map(|id| record_key(command, id));
    let cwd = cwd.to_owned();
    let result = tokio::task::spawn_blocking(move || {
        let directory = directory.ok_or_else(|| unavailable("execution_binding_store_unavailable"))?;
        let key = key.ok_or_else(|| forbidden("workspace_unresolved"))?;
        WorkspaceMounts::new(directory.join("companion/workspace-mounts.json"), base)
            .with_person_policy(policy).persist(&decision, &cwd)?;
        ExecutionBindings(directory.join("companion/execution-bindings.json"))
            .insert(&key, &decision.binding)
    }).await.unwrap_or_else(|_| Err(unavailable("execution_binding_store_unavailable")));
    result.map_err(Problem::from)?;
    if let Some((person, workspace)) = workspace {
        crate::standing::authority().track_workspace(person, workspace);
    }
    Ok(())
}

/// Host lifecycle cleanup uses the exact generation captured at spawn. This
/// synchronous helper belongs on a blocking worker, including event callbacks.
pub fn forget_execution_record(directory: &std::path::Path, command: &str, id: &str, expected: &PlacementBinding) -> Result<(), Problem> {
    // Terminal status/reaping may be observed without an exit callback. Retire
    // the exact run's ticket even if persistence cleanup subsequently fails.
    person_execution_lease_revoke(id, expected);
    ExecutionBindings(directory.join("companion/execution-bindings.json")).remove(&record_key(command, id), expected)
        .map_err(Problem::from)
}

pub async fn forget_execution_binding(state: &crate::SharedState, command: &str, id: &str) -> Result<(), Problem> {
    let Some(decision) = cognia_external_agent::spawn_authority::execution_admission() else { return Ok(()); };
    let directory = state.runtime.execution_binding_root(state);
    let command = command.to_owned(); let id = id.to_owned();
    tokio::task::spawn_blocking(move || {
        let directory = directory.ok_or_else(|| Problem::with_status(StatusCode::SERVICE_UNAVAILABLE, "execution_binding_store_unavailable", "execution binding directory unavailable"))?;
        forget_execution_record(&directory, &command, &id, &decision.binding)
    }).await.unwrap_or_else(|_| Err(Problem::with_status(StatusCode::SERVICE_UNAVAILABLE, "execution_binding_store_unavailable", "execution binding cleanup failed")))
}

/// Reconcile orphaned records after backend reaping/restart, before admitting
/// another creation. Snapshot generations make concurrent exits/replacements
/// safe; a failed lookup never deletes an active generation by id alone.
pub async fn prune_execution_records(directory: std::path::PathBuf, backend: Arc<dyn cognia_external_agent::exec_backend::ExecBackend>) -> Result<(), Problem> {
    let root = directory.clone();
    let records = tokio::task::spawn_blocking(move || ExecutionBindings(root.join("companion/execution-bindings.json")).read())
        .await.unwrap_or_else(|_| Err(unavailable("execution_binding_store_unavailable")))
        .map_err(Problem::from)?;
    let mut retired = Vec::new();
    for (key, binding) in records {
        if let Some(id) = key.strip_prefix("external-agent:") {
            use cognia_external_agent::process::ExternalAgentProcessState::{Stopped, Failed};
            if matches!(backend.status(id).await, None | Some(Stopped | Failed)) { retired.push((key, binding)); }
        }
    }
    tokio::task::spawn_blocking(move || {
        let store = ExecutionBindings(directory.join("companion/execution-bindings.json"));
        for (key, binding) in retired {
            if let Some(id) = key.strip_prefix("external-agent:") { person_execution_lease_revoke(id, &binding); }
            store.remove(&key, &binding)?;
        }
        Ok(())
    }).await.unwrap_or_else(|_| Err(unavailable("execution_binding_store_unavailable")))
        .map_err(Problem::from)
}

/// Why a member run a previous Host process left behind was ended (ADR-0253 §7).
pub const HOST_RESTARTED: &str = "host_restarted";

/// One execution record [`retire_runs_after_restart`] ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetiredRun {
    pub agent_id: String,
    pub binding: PlacementBinding,
    /// The member partition the run belonged to; `None` for a device's run.
    pub person: Option<crate::person_partition::PersonPartition>,
    /// The run's process was still alive and had to be stopped.
    pub stopped: bool,
}

/// Boot reconciliation of execution records (ADR-0253 §7, G24). Runs before
/// the Host admits a member: no lease, watchdog or brain of the previous
/// process survives a restart, so every member run on record is ended here,
/// its process stopped if it is somehow still alive, its record retired and an
/// audit entry written. A device's run whose process is gone is retired too;
/// one that is still alive keeps its record, as `prune_execution_records`
/// would. A run that will not stop keeps its record, so a later prune or purge
/// still finds it.
pub async fn retire_runs_after_restart(directory: std::path::PathBuf,
    backend: Arc<dyn cognia_external_agent::exec_backend::ExecBackend>, timeout: Duration) -> Result<Vec<RetiredRun>, Problem> {
    use cognia_external_agent::process::ExternalAgentProcessState::{Stopped, Failed};
    let root = directory.clone();
    let records = tokio::task::spawn_blocking(move || ExecutionBindings(root.join("companion/execution-bindings.json")).read())
        .await.unwrap_or_else(|_| Err(unavailable("execution_binding_store_unavailable")))
        .map_err(Problem::from)?;
    let mut retired = Vec::new();
    for (key, binding) in records {
        let Some(id) = key.strip_prefix("external-agent:") else { continue };
        let person = person_execution_owner(&binding);
        let live = !matches!(backend.status(id).await, None | Some(Stopped | Failed));
        if live && person.is_none() { continue; }
        if live {
            let stopped = tokio::time::timeout(timeout, async {
                backend.kill(id).await?;
                loop {
                    if matches!(backend.status(id).await, None | Some(Stopped | Failed)) { return Ok::<_, String>(()); }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }).await;
            if !matches!(stopped, Ok(Ok(()))) {
                log::warn!("member run {id} from a previous Host process did not stop; its record is kept");
                continue;
            }
        }
        retired.push(RetiredRun { agent_id: id.to_owned(), binding, person, stopped: live });
    }
    let store_root = directory.clone();
    let removals: Vec<(String, PlacementBinding)> = retired.iter()
        .map(|run| (record_key("spawn_external_agent", &run.agent_id), run.binding.clone())).collect();
    tokio::task::spawn_blocking(move || {
        let store = ExecutionBindings(store_root.join("companion/execution-bindings.json"));
        for (key, binding) in removals { store.remove(&key, &binding)?; }
        Ok(())
    }).await.unwrap_or_else(|_| Err(unavailable("execution_binding_store_unavailable")))
        .map_err(Problem::from)?;
    for run in &retired {
        person_execution_lease_revoke(&run.agent_id, &run.binding);
        let Some(person) = &run.person else { continue };
        crate::audit::record_async("person_run_ended", "host-boot", "service", "deny",
            json!({ "accountId": person.local_account_id, "agentId": run.agent_id, "kind": "sandboxed",
                "code": HOST_RESTARTED, "stopped": run.stopped })).await;
    }
    Ok(retired)
}

/// P6d purge holds person_execution_lock. Kill through the same backend and
/// wait for terminal state before removing any directory or authority record.
pub async fn person_stop_execution(directory: Option<&std::path::Path>, person: &crate::person_partition::PersonPartition,
    backend: &dyn cognia_external_agent::exec_backend::ExecBackend, timeout: Duration) -> Result<usize, &'static str> {
    tokio::time::timeout(timeout, async {
        let records = match directory {
            Some(directory) => ExecutionBindings(directory.join("companion/execution-bindings.json")).read().map_err(|_| "person_storage_failed")?,
            None => HashMap::new(),
        };
        let mut ids: std::collections::HashSet<String> = records.iter().filter(|(_, binding)| person_execution_owner(binding).as_ref() == Some(person))
            .filter_map(|(key, _)| key.strip_prefix("external-agent:").map(str::to_owned)).collect();
        // Cover an early exit/creation whose persistence was interrupted too.
        for id in backend.list().await {
            let info = backend.get_info(&id).await.map_err(|_| "person_brain_busy")?;
            if info.pointer("/placement/binding").cloned().and_then(|value| serde_json::from_value::<PlacementBinding>(value).ok())
                .and_then(|binding| person_execution_owner(&binding)).as_ref() == Some(person) { ids.insert(id); }
        }
        let count = ids.len();
        use cognia_external_agent::process::ExternalAgentProcessState::{Stopped, Failed};
        for id in ids {
            let _run = person_execution_run_lock(&id).lock_owned().await;
            let mut lease_binding = PERSON_EXECUTION_LEASES.lock().get(&id)
                .filter(|lease| person_execution_owner(&lease.binding).as_ref() == Some(person)).map(|lease| lease.binding.clone())
                .or_else(|| records.get(&format!("external-agent:{id}")).cloned());
            if !matches!(backend.status(&id).await, None | Some(Stopped | Failed)) {
                let info = backend.get_info(&id).await.map_err(|_| "person_brain_busy")?;
                let binding = info.pointer("/placement/binding").cloned()
                    .and_then(|value| serde_json::from_value::<PlacementBinding>(value).ok());
                if binding.as_ref().and_then(person_execution_owner).as_ref() != Some(person) { return Err("person_brain_busy"); }
                lease_binding = binding;
                backend.kill(&id).await.map_err(|_| "person_brain_busy")?;
            }
            while !matches!(backend.status(&id).await, None | Some(Stopped | Failed)) {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            if let Some(binding) = lease_binding { person_execution_lease_revoke(&id, &binding); }
        }
        Ok(count)
    }).await.map_err(|_| "person_brain_busy")?
}

pub fn person_remove_execution_records(directory: &std::path::Path, person: &crate::person_partition::PersonPartition) -> Result<(), &'static str> {
    let _guard = BINDING_WRITER.lock();
    let store = ExecutionBindings(directory.join("companion/execution-bindings.json"));
    let mut records = store.read().map_err(|_| "person_storage_failed")?;
    records.retain(|_, binding| person_execution_owner(binding).as_ref() != Some(person));
    store.write(&records).map_err(|_| "person_storage_failed")?;
    let mounts = WorkspaceMounts::new(directory.join("companion/workspace-mounts.json"), None);
    let mut roots = mounts.read().map_err(|_| "person_storage_failed")?;
    roots.remove(&serde_json::to_string(&(&person.org_id, format!("person:{}", person.local_account_id))).map_err(|_| "person_storage_failed")?);
    let parent = mounts.path.parent().ok_or("person_storage_failed")?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| "person_storage_failed")?;
    use std::io::Write;
    file.write_all(&serde_json::to_vec(&roots).map_err(|_| "person_storage_failed")?)
        .and_then(|_| file.as_file().sync_all()).map_err(|_| "person_storage_failed")?;
    file.persist(&mounts.path).map_err(|_| "person_storage_failed")?;
    Ok(())
}

/// Admission for the two container dispatch paths and their recorded controls.
/// The typed decision is scoped over dispatch; it never enters request args.
pub(crate) fn member_desktop_command(name: &str) -> bool {
    matches!(name, "managed_desktop_quote" | "managed_desktop_authorize"
        | "managed_desktop_create" | "managed_desktop_list" | "managed_desktop_health"
        | "managed_desktop_monitor" | "managed_desktop_delete" | "managed_desktop_org_get"
        | "managed_desktop_org_set" | "managed_desktop_org_pause" | "managed_desktop_org_disk_delete"
        | "managed_desktop_disk_delete" | "remote_desktop_session_open"
        | "remote_desktop_session_renew" | "remote_desktop_session_close")
}

pub(crate) async fn authorize_member_viewer(principal: &DeviceContext, attaching: bool) -> Result<(), Problem> {
    let member = person_data_standing(&LIVE, principal).await.map_err(Problem::from)?;
    if std::env::var("COGNIA_COLLAB_ORG_ID").as_deref() != Ok(member.org.as_str()) {
        return Err(forbidden("host_org_mismatch").into());
    }
    if attaching && (!execution_enabled() || !cognia_core::deployment::OrgCapabilitySwitches::from_env().member_desktop) {
        return Err(unavailable("managed_desktop_member_disabled").into());
    }
    Ok(())
}

pub async fn authorize_execution(state: &crate::SharedState, capability: &str, command: &str,
    principal: &DeviceContext, args: &Value) -> Result<Option<ExecutionAdmission>, Problem> {
    // P6d execution arms take partition admission; P6c remains tool-less.
    if principal.scope == "person-brain" {
        crate::person_chat::person_caller(principal, command)?;
        if !matches!(command, "spawn_external_agent" | "get_external_agent_status" | "kill_external_agent" | "send_to_external_agent") {
            return Ok(None);
        }
        if command == "spawn_external_agent" && args.pointer("/config/sandbox").is_some() {
            return Err(Problem::with_status(StatusCode::FORBIDDEN, "placement_client_supplied", "placement_client_supplied"));
        }
        if command == "spawn_external_agent" && !person_execution_available().await {
            return Err(unavailable("execution_isolation_unavailable").into());
        }
        let result = async {
            let directory = state.runtime.execution_binding_root(state).ok_or_else(|| unavailable("execution_binding_store_unavailable"))?;
            let store = tokio::task::spawn_blocking(move || ExecutionBindings(directory.join("companion/execution-bindings.json")).read())
                .await.map_err(|_| unavailable("execution_binding_store_unavailable"))??;
            if command == "spawn_external_agent" && store.len() >= EXECUTION_BINDING_LIMIT { return Err(unavailable("execution_binding_store_full")); }
            resolve_execution_admission(&LIVE, &store, command, args, principal).await.map(Some)
        }.await;
        return result.map_err(Problem::from);
    }
    if deployment_mode() == DeploymentMode::SingleUser {
        authorize(capability, Some(command), principal, command_workspace(command, args)).await?;
        return Ok(None);
    }
    POLICY.as_ref().map_err(|_| Problem::with_status(StatusCode::FORBIDDEN, "host_surface_forbidden", "invalid Host policy"))?;
    if member_desktop_command(command) && partitioned_caller(principal) {
        // Only the typed member RPCs reach the allocator, which independently
        // validates its member, policy, consent and provider receipts.
        authorize_member_viewer(principal, false).await?;
        return Ok(None);
    }
    if crate::browser_gateway::is_browser_rpc(command) && partitioned_caller(principal) {
        // The browser gateway resolves the session's trusted workspace and
        // validates standing there. It runs inside the caller's fleet scope.
        if !cfg!(feature = "workspace-runtime-exec") || !execution_enabled()
            || !cognia_core::deployment::OrgCapabilitySwitches::from_env().org_data
            || crate::person_partition::fleet().is_none() {
            return Err(unavailable("execution_isolation_unavailable").into());
        }
        require_execution_path(false).map_err(|code| Problem::from(unavailable(code)))?;
        person_data_standing(&LIVE, principal).await.map_err(Problem::from)?;
        return Ok(None);
    }
    let container = matches!(command, "spawn_external_agent" | "environment_task_shell_exec");
    let recorded = record_command(command);
    let brain = host_brain_execution(capability, command);
    if !container && !recorded && !brain {
        authorize(capability, Some(command), principal, command_workspace(command, args)).await?;
        return Ok(None);
    }
    let result = async {
        let service = crate::jwt::is_service_scope(Some(principal.scope.as_ref()));
        if command == "environment_task_shell_exec" && service {
            return Err(unavailable("execution_isolation_unavailable"));
        }
        if brain {
            let executes = POLICY.as_ref().is_ok_and(|policy| policy.command_executes(capability, Some(command)));
            return host_brain_refusal(executes, service).map_or(Ok(None), Err);
        }
        if !execution_enabled() || crate::environment_pool::installed().is_none() {
            return Err(unavailable("execution_isolation_unavailable"));
        }
        if container {
            require_execution_path(false).map_err(unavailable)?;
            state.runtime.prune_execution_bindings(state).await
                .map_err(|problem| unavailable(if problem.code == "execution_binding_store_full" { "execution_binding_store_full" } else { "execution_binding_store_unavailable" }))?;
        }
        let directory = state.runtime.execution_binding_root(state).ok_or_else(|| unavailable("execution_binding_store_unavailable"))?;
        let store = tokio::task::spawn_blocking(move || {
            ExecutionBindings(directory.join("companion/execution-bindings.json")).read()
        }).await.map_err(|_| unavailable("execution_binding_store_unavailable"))??;
        if container && store.len() >= EXECUTION_BINDING_LIMIT
            && !record_id(command, args).is_some_and(|id| store.contains_key(&record_key(command, id))) {
            return Err(unavailable("execution_binding_store_full"));
        }
        resolve_execution_admission(&LIVE, &store, command, args, principal).await.map(Some)
    }.await;
    if let Err(refusal) = &result {
        crate::audit::record_async("host_surface_authorize", &principal.device_id, &principal.scope, "deny",
            json!({ "capability": capability, "arm": command, "code": refusal.code })).await;
    }
    result.map_err(Problem::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use cognia_external_agent::exec_backend::ExecBackend;
    use cognia_external_agent::process::{ExternalAgentEventSink, ExternalAgentProcessState, ExternalAgentSpawnConfig};
    /// Runs by id with the state and placement each reports.
    struct Runs(Mutex<HashMap<String, (ExternalAgentProcessState, PlacementBinding)>>);
    #[async_trait::async_trait]
    impl ExecBackend for Runs {
        async fn spawn(&self, _: ExternalAgentSpawnConfig, _: Arc<dyn ExternalAgentEventSink>) -> Result<String, String> { unreachable!() }
        async fn send(&self, _: &str, _: &str) -> Result<(), String> { unreachable!() }
        async fn kill(&self, id: &str) -> Result<(), String> {
            self.0.lock().get_mut(id).ok_or("unknown")?.0 = ExternalAgentProcessState::Stopped;
            Ok(())
        }
        async fn kill_all(&self) -> Result<(), String> { unreachable!() }
        async fn status(&self, id: &str) -> Option<ExternalAgentProcessState> { self.0.lock().get(id).map(|run| run.0.clone()) }
        async fn list(&self) -> Vec<String> { self.0.lock().keys().cloned().collect() }
        async fn is_running(&self, _: &str) -> Result<bool, String> { unreachable!() }
        async fn get_info(&self, id: &str) -> Result<Value, String> {
            if id == "unpublished" { return Err("pending".into()); }
            Ok(json!({ "placement": { "binding": self.0.lock().get(id).ok_or("unknown")?.1 } }))
        }
        async fn set_running(&self, _: &str) -> Result<(), String> { unreachable!() }
        async fn set_failed(&self, _: &str) -> Result<(), String> { unreachable!() }
        fn kind(&self) -> &'static str { "adr0253-runs" }
    }

    #[tokio::test]
    async fn a_queued_reservation_does_not_freeze_its_own_commit() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Runs(Mutex::new(HashMap::from([("unpublished".into(), (
            ExternalAgentProcessState::Starting,
            PlacementBinding { org_id: "org_queue".into(), workspace_id: "ws_a".into(), actor_user_id: "ada".into(), run_id: "r".into() },
        ))])));
        let queue = active_workspace_placements(temp.path(), &backend).await;
        assert!(queue.complete);
        assert!(queue.placements.is_empty());
        backend.0.lock().get_mut("unpublished").unwrap().0 = ExternalAgentProcessState::Running;
        assert!(!active_workspace_placements(temp.path(), &backend).await.complete);
    }

    #[tokio::test]
    async fn adr0253_a_workspace_removal_stops_only_the_placers_runs_there() {
        let temp = tempfile::tempdir().unwrap();
        let placed = |user: &str, workspace: &str, run: &str| PlacementBinding {
            org_id: "org_adr0253_ws".into(), workspace_id: workspace.into(), actor_user_id: user.into(), run_id: run.into() };
        let runs = [
            ("adr0253-ada-a", placed("usr_ada", "ws_a", "1"), ExternalAgentProcessState::Running),
            ("adr0253-ada-b", placed("usr_ada", "ws_b", "2"), ExternalAgentProcessState::Running),
            ("adr0253-bob-a", placed("usr_bob", "ws_a", "3"), ExternalAgentProcessState::Running),
            ("adr0253-ada-done", placed("usr_ada", "ws_a", "4"), ExternalAgentProcessState::Stopped),
            // The id was reused by someone else's run since it was recorded.
            ("adr0253-ada-reused", placed("usr_ada", "ws_a", "5"), ExternalAgentProcessState::Running),
        ];
        let store = ExecutionBindings(temp.path().join("companion/execution-bindings.json"));
        let backend = Runs(Mutex::new(HashMap::new()));
        for (id, binding, state) in &runs {
            store.insert(&format!("external-agent:{id}"), binding).unwrap();
            let live = if *id == "adr0253-ada-reused" { placed("usr_cy", "ws_a", "6") } else { binding.clone() };
            backend.0.lock().insert(id.to_string(), (state.clone(), live));
        }
        let stopped = stop_workspace_executions(temp.path(), &backend, "org_adr0253_ws", "usr_ada", "ws_a", Duration::from_secs(5)).await.unwrap();
        assert_eq!(stopped, vec!["adr0253-ada-a".to_string()]);
        assert_eq!(run_stop_reason("adr0253-ada-a"), Some(crate::standing::REVOKED_DURING_RUN));
        for id in ["adr0253-ada-b", "adr0253-bob-a", "adr0253-ada-reused"] {
            assert_eq!(backend.0.lock()[id].0, ExternalAgentProcessState::Running, "{id}");
            assert_eq!(run_stop_reason(id), None);
        }
        forget_run_stop_reason("adr0253-ada-a");
        assert_eq!(run_stop_reason("adr0253-ada-a"), None);
    }

    /// F38: what the standing sweep re-checks per workspace — each live run
    /// placed in an organization workspace, never a finished one or a
    /// person-partition run (whose standing is the person's own).
    #[tokio::test]
    async fn adr0253_live_workspace_placements_are_listed_for_the_standing_sweep() {
        let temp = tempfile::tempdir().unwrap();
        let ada = crate::person_partition::PersonPartition::new("org_f38".into(), "usr_ada".into());
        let placed = |user: &str, workspace: &str, run: &str| PlacementBinding {
            org_id: "org_f38".into(), workspace_id: workspace.into(), actor_user_id: user.into(), run_id: run.into() };
        let runs = [
            ("f38-ada-a", placed("usr_ada", "ws_a", "1"), ExternalAgentProcessState::Running),
            ("f38-ada-a-again", placed("usr_ada", "ws_a", "2"), ExternalAgentProcessState::Running),
            ("f38-bob-b", placed("usr_bob", "ws_b", "3"), ExternalAgentProcessState::Running),
            ("f38-ada-done", placed("usr_ada", "ws_c", "4"), ExternalAgentProcessState::Stopped),
            ("f38-member", placed("usr_ada", &format!("person:{}", ada.local_account_id), "5"), ExternalAgentProcessState::Running),
        ];
        let store = ExecutionBindings(temp.path().join("companion/execution-bindings.json"));
        let backend = Runs(Mutex::new(HashMap::new()));
        for (id, binding, state) in &runs {
            store.insert(&format!("external-agent:{id}"), binding).unwrap();
            backend.0.lock().insert(id.to_string(), (state.clone(), binding.clone()));
        }
        let inventory = active_workspace_placements(temp.path(), &backend).await;
        assert!(inventory.complete);
        let person = |user: &str| Person { org: "org_f38".into(), user: user.into() };
        assert_eq!(inventory.placements, vec![(person("usr_ada"), "ws_a".to_string()), (person("usr_bob"), "ws_b".to_string())]);
        // A lost binding write and a damaged ledger must not hide a live
        // placement from either the sweep or the stop path.
        std::fs::remove_file(&store.0).unwrap();
        let missing = active_workspace_placements(temp.path(), &backend).await;
        assert_eq!(missing.placements, inventory.placements);
        std::fs::write(&store.0, b"{").unwrap();
        let damaged = active_workspace_placements(temp.path(), &backend).await;
        assert!(!damaged.complete);
        assert_eq!(damaged.placements, inventory.placements);
        assert!(stop_workspace_executions(temp.path(), &backend, "org_f38", "usr_ada", "ws_a",
            Duration::from_secs(1)).await.is_err());
        for id in ["f38-ada-a", "f38-ada-a-again"] {
            assert_eq!(backend.0.lock()[id].0, ExternalAgentProcessState::Stopped);
            forget_run_stop_reason(id);
        }
        assert_eq!(backend.0.lock()["f38-bob-b"].0, ExternalAgentProcessState::Running);
        assert_eq!(backend.0.lock()["f38-member"].0, ExternalAgentProcessState::Running);
    }

    #[tokio::test]
    async fn adr0253_a_restart_retires_every_member_run_and_only_dead_device_runs() {
        let temp = tempfile::tempdir().unwrap();
        let ada = crate::person_partition::PersonPartition::new("org_adr0253_boot".into(), "usr_ada".into());
        let member = |run: &str| PlacementBinding { org_id: ada.org_id.clone(), workspace_id: format!("person:{}", ada.local_account_id),
            actor_user_id: ada.user_id.clone(), run_id: run.into() };
        let device = |run: &str| PlacementBinding { org_id: ada.org_id.clone(), workspace_id: "ws_a".into(),
            actor_user_id: "usr_bob".into(), run_id: run.into() };
        let runs = [
            // Still alive somehow: stopped, then retired.
            ("adr0253-boot-live", member("1"), Some(ExternalAgentProcessState::Running)),
            // Its process went with the old Host.
            ("adr0253-boot-gone", member("2"), None),
            ("adr0253-device-live", device("3"), Some(ExternalAgentProcessState::Running)),
            ("adr0253-device-done", device("4"), Some(ExternalAgentProcessState::Stopped)),
        ];
        let store = ExecutionBindings(temp.path().join("companion/execution-bindings.json"));
        let backend = Arc::new(Runs(Mutex::new(HashMap::new())));
        for (id, binding, state) in &runs {
            store.insert(&format!("external-agent:{id}"), binding).unwrap();
            if let Some(state) = state { backend.0.lock().insert(id.to_string(), (state.clone(), binding.clone())); }
        }
        // A shell record is not an agent run and is left alone.
        store.insert("task-shell:adr0253-shell", &member("5")).unwrap();
        let mut retired = retire_runs_after_restart(temp.path().into(), backend.clone(), Duration::from_secs(5)).await.unwrap();
        retired.sort_by(|a, b| a.agent_id.cmp(&b.agent_id));
        assert_eq!(retired, vec![
            RetiredRun { agent_id: "adr0253-boot-gone".into(), binding: member("2"), person: Some(ada.clone()), stopped: false },
            RetiredRun { agent_id: "adr0253-boot-live".into(), binding: member("1"), person: Some(ada.clone()), stopped: true },
            RetiredRun { agent_id: "adr0253-device-done".into(), binding: device("4"), person: None, stopped: false },
        ]);
        assert_eq!(backend.0.lock()["adr0253-boot-live"].0, ExternalAgentProcessState::Stopped);
        assert_eq!(backend.0.lock()["adr0253-device-live"].0, ExternalAgentProcessState::Running);
        let left = store.read().unwrap();
        let mut keys: Vec<_> = left.keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["external-agent:adr0253-device-live", "task-shell:adr0253-shell"]);
        // A second boot finds nothing more to do.
        assert!(retire_runs_after_restart(temp.path().into(), backend, Duration::from_secs(5)).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn adr0253_a_member_run_that_will_not_stop_keeps_its_record() {
        struct Stuck;
        #[async_trait::async_trait]
        impl ExecBackend for Stuck {
            async fn spawn(&self, _: ExternalAgentSpawnConfig, _: Arc<dyn ExternalAgentEventSink>) -> Result<String, String> { unreachable!() }
            async fn send(&self, _: &str, _: &str) -> Result<(), String> { unreachable!() }
            async fn kill(&self, _: &str) -> Result<(), String> { Err("daemon unreachable".into()) }
            async fn kill_all(&self) -> Result<(), String> { unreachable!() }
            async fn status(&self, _: &str) -> Option<ExternalAgentProcessState> { Some(ExternalAgentProcessState::Running) }
            async fn list(&self) -> Vec<String> { vec![] }
            async fn is_running(&self, _: &str) -> Result<bool, String> { unreachable!() }
            async fn get_info(&self, _: &str) -> Result<Value, String> { unreachable!() }
            async fn set_running(&self, _: &str) -> Result<(), String> { unreachable!() }
            async fn set_failed(&self, _: &str) -> Result<(), String> { unreachable!() }
            fn kind(&self) -> &'static str { "adr0253-stuck" }
        }
        let temp = tempfile::tempdir().unwrap();
        let ada = crate::person_partition::PersonPartition::new("org_adr0253_stuck".into(), "usr_ada".into());
        let binding = PlacementBinding { org_id: ada.org_id.clone(), workspace_id: format!("person:{}", ada.local_account_id),
            actor_user_id: ada.user_id.clone(), run_id: "1".into() };
        let store = ExecutionBindings(temp.path().join("companion/execution-bindings.json"));
        store.insert("external-agent:adr0253-stuck", &binding).unwrap();
        assert!(retire_runs_after_restart(temp.path().into(), Arc::new(Stuck), Duration::from_millis(200)).await.unwrap().is_empty());
        assert_eq!(store.read().unwrap().len(), 1);
    }

    #[test]
    fn adr0253_lease_people_are_the_owners_of_live_person_runs() {
        let person = crate::person_partition::PersonPartition::new("org_adr0253_lease".into(), "usr_adr0253_lease".into());
        let binding = PlacementBinding { org_id: person.org_id.clone(), workspace_id: format!("person:{}", person.local_account_id),
            actor_user_id: person.user_id.clone(), run_id: "adr0253-lease".into() };
        person_execution_lease_bind("adr0253-lease", &binding, Arc::new(|_| true), Arc::new(|| {})).unwrap();
        assert!(person_execution_lease_people().contains(&person));
        person_execution_lease_revoke("adr0253-lease", &binding);
        assert!(!person_execution_lease_people().contains(&person));
    }

    #[test]
    fn terminal_lease_cleanup_does_not_revoke_siblings_or_drop_expired_callbacks() {
        let first = PlacementBinding { org_id: "org_parallel_cleanup".into(), workspace_id: "person:a".into(),
            actor_user_id: "usr_a".into(), run_id: "first".into() };
        let second = PlacementBinding { run_id: "second".into(), ..first.clone() };
        let revoked = Arc::new(AtomicUsize::new(0));
        for (id, binding) in [("parallel-first", &first), ("parallel-second", &second)] {
            let hit = revoked.clone();
            person_execution_lease_bind(id, binding, Arc::new(|_| true), Arc::new(move || { hit.fetch_add(1, Ordering::SeqCst); })).unwrap();
        }
        person_execution_lease_revoke("parallel-first", &first);
        assert!(person_execution_lease_refresh("parallel-second", &second));
        PERSON_EXECUTION_LEASES.lock().get_mut("parallel-second").unwrap().auth_lease.expires_at = Instant::now();
        assert!(!person_execution_lease_refresh("parallel-second", &second));
        person_execution_lease_revoke("parallel-second", &second);
        assert_eq!(revoked.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    #[ignore = "real timer, crosses the original 30 second authorization horizon"]
    async fn healthy_renewals_outlive_the_initial_deadline_and_outage_revokes_once() {
        let org = "org_long_lease";
        let standing = crate::standing::test_support::Installed::new(org);
        let member = crate::person_partition::PersonPartition::new(org.into(), "usr_long".into());
        let binding = PlacementBinding { org_id: org.into(), workspace_id: format!("person:{}", member.local_account_id),
            actor_user_id: member.user_id, run_id: "long".into() };
        let revoked = Arc::new(AtomicUsize::new(0));
        let hit = revoked.clone();
        person_execution_lease_bind("long", &binding, Arc::new(|ttl| ttl > 0 && ttl <= 30_000),
            Arc::new(move || { hit.fetch_add(1, Ordering::SeqCst); })).unwrap();
        supervise_person_execution("long".into(), binding.clone());
        tokio::time::sleep(Duration::from_secs(32)).await;
        assert!(person_execution_lease_refresh("long", &binding));
        standing.refuse("host_authority_unavailable");
        tokio::time::timeout(Duration::from_secs(12), async {
            while revoked.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }).await.unwrap();
        assert!(!person_execution_lease_refresh("long", &binding));
        person_execution_lease_revoke("long", &binding);
        assert_eq!(revoked.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn p6e_run_lease_hooks_compare_generation_and_revoke_once() {
        let first = PlacementBinding { org_id:"org_p6e_hooks".into(),workspace_id:"person:p6e".into(),actor_user_id:"usr_p6e".into(),run_id:"first".into() };
        let second = PlacementBinding { run_id:"second".into(),..first.clone() };
        let revoked = Arc::new(AtomicUsize::new(0)); let hit = revoked.clone();
        person_execution_lease_bind("p6e-hooks",&first,Arc::new(|_| true),Arc::new(move || { hit.fetch_add(1,Ordering::SeqCst); })).unwrap();
        assert!(person_execution_lease_refresh("p6e-hooks",&first));
        assert!(!person_execution_lease_refresh("p6e-hooks",&second));
        person_execution_lease_revoke("p6e-hooks",&second); assert_eq!(revoked.load(Ordering::SeqCst),0);
        person_execution_lease_revoke("p6e-hooks",&first); person_execution_lease_revoke("p6e-hooks",&first);
        assert_eq!(revoked.load(Ordering::SeqCst),1);
        assert!(!person_execution_lease_refresh("p6e-hooks",&first));
    }

    #[tokio::test]
    async fn p6e_terminal_record_cleanup_revokes_run_lease_without_exit_callback() {
        for reaped in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let id = format!("p6e-terminal-{reaped}");
            let binding = PlacementBinding { org_id:"org_p6e_terminal".into(), workspace_id:"person:p6e".into(),
                actor_user_id:"usr_p6e_terminal".into(), run_id:id.clone() };
            let store = ExecutionBindings(root.path().join("companion/execution-bindings.json"));
            store.insert(&format!("external-agent:{id}"), &binding).unwrap();
            let revoked = Arc::new(AtomicUsize::new(0));
            let hit = revoked.clone();
            person_execution_lease_bind(&id, &binding, Arc::new(|_| true), Arc::new(move || { hit.fetch_add(1, Ordering::SeqCst); })).unwrap();
            if reaped {
                prune_execution_records(root.path().into(), Arc::new(cognia_external_agent::exec_backend::DisabledExecBackend)).await.unwrap();
            } else {
                forget_execution_record(root.path(), "get_external_agent_status", &id, &binding).unwrap();
            }
            assert_eq!(revoked.load(Ordering::SeqCst), 1, "reaped={reaped}");
            assert!(!person_execution_lease_refresh(&id, &binding));
            assert!(store.read().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn p6d_partition_admission_fences_foreign_runs_and_rechecks_standing() {
        struct PersonStanding(std::sync::atomic::AtomicBool);
        #[async_trait::async_trait]
        impl StandingProvider for PersonStanding {
            fn person(&self, _: &DeviceContext) -> Result<Person, Refusal> { panic!("must not resolve a device"); }
            async fn actions(&self, _: &Person, workspace: Option<&str>) -> Result<Vec<String>, Refusal> {
                assert!(workspace.is_none());
                if self.0.load(Ordering::SeqCst) { Ok(vec![]) } else { Err(forbidden("host_surface_forbidden")) }
            }
        }
        let provider = PersonStanding(std::sync::atomic::AtomicBool::new(true));
        let a = crate::person_partition::PersonPartition::new("org_p6d_gate".into(), "usr_p6d_a".into());
        let b = crate::person_partition::PersonPartition::new(a.org_id.clone(), "usr_p6d_b".into());
        let mut records = HashMap::new();
        let args = json!({"config":{"id":"p6d-agent"},"workspaceId":"foreign-workspace"});
        let decision = person_resolve_execution(&provider, &records, "spawn_external_agent", &args, &a).await.unwrap();
        assert_eq!(decision.binding.org_id, a.org_id);
        assert_eq!(decision.binding.actor_user_id, a.user_id);
        assert_eq!(decision.binding.workspace_id, format!("person:{}", a.local_account_id));
        assert!(!decision.binding.run_id.is_empty());
        assert_eq!(decision.workspace_read_only(), Ok(false));
        assert!(decision.has("credential.use"));
        records.insert("external-agent:p6d-agent".into(), decision.binding.clone());
        for command in ["get_external_agent_status", "kill_external_agent"] {
            let args = json!({"agentId":"p6d-agent","workspaceId":"forged"});
            assert_eq!(person_resolve_execution(&provider, &records, command, &args, &a).await.unwrap().binding, decision.binding);
            assert_eq!(person_resolve_execution(&provider, &records, command, &args, &b).await.unwrap_err().code, "host_surface_forbidden");
        }
        provider.0.store(false, Ordering::SeqCst);
        assert_eq!(person_resolve_execution(&provider, &records, "spawn_external_agent", &args, &a).await.unwrap_err().code, "host_surface_forbidden");
    }

    #[test]
    fn p6d_execution_requires_enabled_local_gvisor_tier() {
        use cognia_environment::spec::IsolationTier::{Container, Gvisor, Vm};
        for tiers in [None, Some(vec![]), Some(vec![Container])] {
            assert!(!person_execution_tiers(true, tiers.as_deref()));
        }
        assert!(!person_execution_tiers(false, Some(&[Gvisor])));
        assert!(person_execution_tiers(true, Some(&[Container, Gvisor])));
        assert!(person_execution_tiers(true, Some(&[Vm])));
    }

    #[test]
    fn p6d_person_mounts_and_record_purge_leave_other_partitions_intact() {
        let temp = tempfile::tempdir().unwrap();
        let policy = cognia_external_agent::presets::SpawnPolicy::from_env(temp.path());
        // cognia-server keeps the binding store under `<data>/.cognia` and
        // spawns with `<data>`'s policy: the check must use the Host's policy.
        let store_dir = temp.path().join(".cognia");
        let unwired = WorkspaceMounts::new(store_dir.join("companion/workspace-mounts.json"), None);
        let mounts = WorkspaceMounts::new(store_dir.join("companion/workspace-mounts.json"), None)
            .with_person_policy(Some(policy.clone()));
        let store = ExecutionBindings(store_dir.join("companion/execution-bindings.json"));
        let a = crate::person_partition::PersonPartition::new("org_p6d_mount".into(), "usr_p6d_mount_a".into());
        let b = crate::person_partition::PersonPartition::new(a.org_id.clone(), "usr_p6d_mount_b".into());
        let mut roots = Vec::new();
        for person in [&a, &b] {
            let (root, _) = cognia_external_agent::person_workspace::person_workspace_prepare(&policy, &person.local_account_id, None, 1024).unwrap();
            let decision = ExecutionAdmission { binding:PlacementBinding { org_id:person.org_id.clone(), actor_user_id:person.user_id.clone(),
                workspace_id:format!("person:{}",person.local_account_id),run_id:person.local_account_id.clone() },actions:vec!["execution.request".into(),"workspace.write".into(),"credential.use".into()] };
            assert_eq!(unwired.persist(&decision, root.to_str().unwrap()).unwrap_err().code, "execution_isolation_unavailable");
            mounts.persist(&decision, root.to_str().unwrap()).unwrap();
            store.insert(&format!("external-agent:{}",person.local_account_id), &decision.binding).unwrap();
            roots.push((root, decision));
        }
        assert_eq!(mounts.authorize(&roots[0].1, roots[1].0.to_str().unwrap()).unwrap_err().code, "workspace_mount_forbidden");
        let child = roots[0].0.join("child"); std::fs::create_dir(&child).unwrap();
        mounts.authorize(&roots[0].1, child.to_str().unwrap()).unwrap();
        person_remove_execution_records(&store_dir, &a).unwrap();
        let records = store.read().unwrap();
        assert_eq!(records.len(), 1); assert_eq!(records.values().next().unwrap(), &roots[1].1.binding);
        let remaining = mounts.read().unwrap();
        assert_eq!(remaining.len(), 1); assert_eq!(remaining.values().next().unwrap(), roots[1].0.to_str().unwrap());
    }

    #[tokio::test]
    async fn p6c_tool_less_admission_ignores_execution_switch_only_for_closed_person_commands() {
        let _slot = crate::ws_bridge::test_support::lock_slot().await;
        let person = crate::person_partition::PersonPartition::new("org_p6c_gate".into(), "usr_p6c_gate".into());
        let (_installed, _) = crate::person_partition::person_test_support::Installed::new(vec![person.clone()]);
        let mut principal = device("person-brain"); principal.tenant_id = person.local_account_id;
        let provider = Fake { result:0, calls:AtomicUsize::new(0), workspaces:Mutex::new(vec![]) };
        for command in ["agent_send", "agent_interrupt", "person_model_ticket_mint", "person_model_title_complete"] {
            decide_with_person_fleet(DeploymentMode::MultiTenant, false, false, &provider,
                "agent.run", Some(command), &principal, None, true).await.unwrap();
        }
        assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, false, false, &provider,
            "agent.run", Some("agent_start"), &principal, None, true).await.unwrap_err().code, "host_surface_forbidden");
        assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, false, false, &provider,
            "agent.run", Some("agent_send"), &device("service"), None, true).await.unwrap_err().code, "execution_isolation_unavailable");
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn p6b_org_commands_require_live_owner_or_admin_standing_without_host_approval() {
        let policy = POLICY.as_ref().unwrap();
        let entry = policy.get(crate::org_policy::CAPABILITY).unwrap();
        assert_eq!(entry.class, SurfaceClass::OrgAction);
        assert_eq!(entry.action.as_deref(), Some("org.policy.manage"));
        assert!(crate::org_policy::COMMANDS.iter().all(|command| !policy.command_overrides.contains_key(*command)));
        struct OrgStanding { role: Option<cognia_tenant_auth::OrgRole>, bound: bool }
        #[async_trait::async_trait]
        impl StandingProvider for OrgStanding {
            fn person(&self, _: &DeviceContext) -> Result<Person, Refusal> {
                if !self.bound { return Err(forbidden("host_principal_unbound")); }
                Ok(Person { org: "org_p6a_standing".into(), user: "usr_p6a_standing".into() })
            }
            async fn actions(&self, _: &Person, workspace: Option<&str>) -> Result<Vec<String>, Refusal> {
                assert!(workspace.is_none());
                Ok(cognia_tenant_auth::actions::org_actions_for(self.role).into_iter().map(|action|
                    serde_json::to_value(action).unwrap().as_str().unwrap().to_string()).collect())
            }
        }
        use cognia_tenant_auth::OrgRole;
        for command in crate::org_policy::COMMANDS {
            assert_eq!(crate::command_manifest::descriptor(command).unwrap().approval,
                crate::command_manifest::CommandApproval::None);
            for role in [OrgRole::Owner, OrgRole::Admin] {
                let provider = OrgStanding { role: Some(role), bound: true };
                assert!(decide(DeploymentMode::MultiTenant, true, false, &provider,
                    crate::org_policy::CAPABILITY, Some(command), &device("device"), Some("forged")).await.is_ok());
            }
            for provider in [OrgStanding { role: Some(OrgRole::Member), bound: true }, OrgStanding { role: None, bound: true }] {
                assert_eq!(decide(DeploymentMode::MultiTenant, true, false, &provider,
                    crate::org_policy::CAPABILITY, Some(command), &device("device"), None).await.unwrap_err().code, "host_surface_forbidden");
            }
            let unbound = OrgStanding { role: Some(OrgRole::Admin), bound: false };
            assert_eq!(decide(DeploymentMode::MultiTenant, true, false, &unbound,
                crate::org_policy::CAPABILITY, Some(command), &device("device"), None).await.unwrap_err().code, "host_principal_unbound");
            assert!(decide(DeploymentMode::MultiTenant, true, false, &unbound,
                crate::org_policy::CAPABILITY, Some(command), &device("service"), None).await.is_ok());
            assert!(decide(DeploymentMode::MultiTenant, true, false, &unbound,
                crate::org_policy::CAPABILITY, Some(command), &device("person-brain"), None).await.is_err());
            assert_eq!(decide(DeploymentMode::SingleUser, true, false, &unbound,
                crate::org_policy::CAPABILITY, Some(command), &device("service"), None).await.unwrap_err().status, StatusCode::CONFLICT);
        }
    }

    #[test]
    fn p6a_legacy_single_user_and_desktop_paths_stay_unchanged() {
        host_data_single_user_keeps_zero_policy_and_provider_calls();
    }

    #[test]
    fn p5_single_user_admission_retains_all_manifest_paths() {
        host_data_single_user_keeps_zero_policy_and_provider_calls();
        admission_reads_only_the_current_devices_verified_person();
    }

    #[tokio::test]
    async fn p5_data_admission_requires_org_standing_and_preserves_overrides_and_legacy() {
        for result in [0, 1] { // A member can legitimately have no org-admin actions.
            let provider = Fake { result, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
            for arm in ["message_send", "session_list", "issue_create", "register_push_token", "sync_list_tables"] {
                decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &provider,
                    "client.write", Some(arm), &device("device"), Some("forged"), true).await.unwrap();
            }
            assert!(provider.workspaces.lock().iter().all(Option::is_none));
            for arm in ["pet_dnd_set"] {
                decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &provider,
                    "client.write", Some(arm), &device("device"), None, true).await.unwrap();
            }
            if result == 1 {
                assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &provider,
                    "client.write", Some("app_settings_update"), &device("device"), None, true).await.unwrap_err().code, "host_surface_forbidden");
            }
        }
        assert_eq!(map_authority_error(crate::workspace_access::WorkspaceAccessError::Upstream { status: 404 }).code, "person_not_member");
        for (result, expected) in [(2, "host_authority_unavailable"), (3, "host_principal_unbound"), (4, "person_not_member")] {
            let provider = Fake { result, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
            assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &provider,
                "client.read", Some("session_list"), &device("device"), None, true).await.unwrap_err().code, expected);
            decide_with_person_fleet(DeploymentMode::SingleUser, true, false, &provider,
                "client.read", Some("session_list"), &device("device"), None, true).await.unwrap();
            assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &provider,
                "client.read", Some("session_list"), &device("device"), None, false).await.unwrap_err().code, "host_data_unpartitioned");
        }
    }

    #[test]
    fn p4_direct_execution_channels_stay_inert_and_single_user_keeps_its_behavior() {
        for enabled in [false, true] {
            assert!(!channel_execution_refused(DeploymentMode::MultiTenant, enabled, false));
            assert!(channel_execution_refused(DeploymentMode::MultiTenant, enabled, true));
            assert_eq!(channel_execution_refused(DeploymentMode::SingleUser, enabled, true), !enabled);
            assert!(!channel_execution_refused(DeploymentMode::SingleUser, enabled, false));
        }
        for command in ["agent_send", "workflow_trigger_manual", "execution_run_create", "team_run_start", "goal_create", "room_send", "codex_app_task_create"] {
            let capability = if command.starts_with("workflow_") { "workflow.run" } else { "agent.run" };
            assert!(host_brain_execution(capability, command), "{command}");
        }
        assert!(!host_brain_execution("agent.run", "get_external_agent_status"));
    }

    #[test]
    fn multi_tenant_host_brain_admits_only_its_own_non_executing_arms() {
        let policy = POLICY.as_ref().unwrap();
        // The operator brain's connector-runtime lease: under agent.run, declared non-executing.
        for command in ["connectors_runtime_lease_acquire", "connectors_runtime_lease_renew", "connectors_runtime_lease_release"] {
            assert!(host_brain_execution("agent.run", command), "{command}");
            assert!(!policy.command_executes("agent.run", Some(command)), "{command}");
        }
        assert!(policy.command_executes("agent.run", Some("agent_send")));
        assert!(host_brain_refusal(false, true).is_none());
        assert_eq!(host_brain_refusal(false, false).unwrap().code, "workspace_unresolved");
        for service in [false, true] {
            assert_eq!(host_brain_refusal(true, service).unwrap().code, "execution_isolation_unavailable");
        }
    }

    fn p4_binding() -> PlacementBinding {
        PlacementBinding { org_id: "org_a".into(), workspace_id: "workspace-real".into(), actor_user_id: "usr_owner".into(), run_id: "run-host".into() }
    }

    #[test]
    fn p4_records_survive_restart_and_ignore_forged_workspace_and_aliases() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("bindings.json");
        let store = ExecutionBindings(path.clone());
        let key = record_key("spawn_external_agent", "agent");
        store.insert(&key, &p4_binding()).unwrap();
        store.insert(&key, &p4_binding()).unwrap();
        let mut forged = p4_binding(); forged.workspace_id = "forged".into();
        assert_eq!(store.insert(&key, &forged).unwrap_err().code, "execution_binding_exists");
        let reopened = ExecutionBindings(path);
        for arm in ["send_to_external_agent", "kill_external_agent", "get_external_agent_status"] {
            let args = json!({"agent_id":"agent", "agentId":"legacy", "workspaceId":"forged"});
            assert_eq!(execution_workspace(arm, &args, &reopened).unwrap().as_deref(), Some("workspace-real"));
            assert_eq!(execution_workspace(arm, &json!({"agentId":"legacy", "workspaceId":"forged"}), &reopened).unwrap(), None);
        }
    }

    #[test]
    fn member_viewer_routes_exclude_operator_and_global_execution_surfaces() {
        for command in ["managed_desktop_list", "managed_desktop_quote", "managed_desktop_disk_delete",
            "managed_desktop_org_disk_delete", "remote_desktop_session_open"] {
            assert!(member_desktop_command(command));
        }
        for command in ["managed_desktop_config_save", "managed_desktop_release_status",
            "managed_desktop_delegation_create", "shell_exec", "remote_desktop_target_save"] {
            assert!(!member_desktop_command(command));
        }
    }

    #[test]
    fn first_project_mount_requires_the_provisioned_root_for_this_org_and_project() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let roots = WorkspaceMounts::new(base.join("bindings.json"), Some(base.clone()));
        let mut a = ExecutionAdmission { binding: p4_binding(), actions: vec!["execution.request".into()] };
        let path = base.join(a.binding.workspace_subpath());
        std::fs::create_dir_all(&path).unwrap();
        let supplied = path.to_str().unwrap();
        roots.authorize(&a, supplied).unwrap();
        a.binding.org_id.push('b');
        assert!(roots.authorize(&a, supplied).is_err());
        a.binding = p4_binding();
        a.binding.workspace_id.push('b');
        assert!(roots.authorize(&a, supplied).is_err());
        a.binding = p4_binding();
        roots.persist(&a, supplied).unwrap();
        roots.authorize(&a, supplied).unwrap();
    }

    #[test]
    fn p4_workspace_roots_need_host_authority_and_cannot_be_borrowed_by_another_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let workspace = base.join("a"); let nested = workspace.join("subdir"); let other = base.join("another");
        std::fs::create_dir_all(&nested).unwrap(); std::fs::create_dir_all(&other).unwrap();
        let root = workspace.to_str().unwrap();
        let roots = WorkspaceMounts::new(temp.path().join("roots.json"), Some(base));
        let mut decision = ExecutionAdmission { binding: p4_binding(), actions: vec!["execution.request".into(), "workspace.read".into()] };
        assert_eq!(roots.authorize(&decision, root).unwrap_err().code, "workspace_unresolved");
        decision.actions.push("host.global-surfaces".into());
        roots.persist(&decision, root).unwrap();
        decision.actions.retain(|action| action != "host.global-surfaces");
        roots.authorize(&decision, root).unwrap();
        assert_eq!(roots.authorize(&decision, nested.to_str().unwrap()).unwrap_err().code, "workspace_mount_forbidden");
        assert_eq!(roots.authorize(&decision, other.to_str().unwrap()).unwrap_err().code, "workspace_mount_forbidden");
        decision.binding.actor_user_id = "usr_other".into();
        roots.authorize(&decision, root).unwrap();
        decision.binding.workspace_id = "workspace-other".into();
        assert_eq!(roots.authorize(&decision, root).unwrap_err().code, "workspace_root_claimed");
    }

    #[test]
    fn p4_review_root_claims_require_operator_base_and_exclude_other_orgs_and_nested_paths() {
        let temp = tempfile::tempdir().unwrap(); let base = temp.path().canonicalize().unwrap().join("base");
        let workspace = base.join("parent/child"); std::fs::create_dir_all(&workspace).unwrap();
        let outside = temp.path().canonicalize().unwrap().join("outside"); std::fs::create_dir_all(&outside).unwrap();
        let mut decision = ExecutionAdmission { binding: p4_binding(), actions: vec!["host.global-surfaces".into()] };
        let missing = WorkspaceMounts::new(temp.path().join("missing.json"), None);
        assert_eq!(missing.persist(&decision, workspace.to_str().unwrap()).unwrap_err().code, "workspace_root_unconfigured");
        let roots = WorkspaceMounts::new(temp.path().join("roots.json"), Some(base.clone()));
        assert_eq!(roots.persist(&decision, outside.to_str().unwrap()).unwrap_err().code, "workspace_mount_forbidden");
        assert_eq!(roots.persist(&decision, base.to_str().unwrap()).unwrap_err().code, "workspace_mount_forbidden");
        roots.persist(&decision, workspace.to_str().unwrap()).unwrap();
        decision.binding.org_id = "org_other".into();
        for path in [workspace.as_path(), workspace.parent().unwrap()] {
            assert_eq!(roots.persist(&decision, path.to_str().unwrap()).unwrap_err().code, "workspace_root_claimed");
        }
        let nested = workspace.join("nested"); std::fs::create_dir_all(&nested).unwrap();
        assert_eq!(roots.persist(&decision, nested.to_str().unwrap()).unwrap_err().code, "workspace_root_claimed");
        #[cfg(unix)] {
            let link = base.join("symlink"); std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert_eq!(roots.persist(&decision, link.to_str().unwrap()).unwrap_err().code, "workspace_mount_forbidden");
        }
        assert_eq!(roots.read().unwrap().len(), 1);
        let concurrent = WorkspaceMounts::new(temp.path().join("concurrent.json"), Some(base));
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let first = scope.spawn(|| { barrier.wait(); concurrent.persist(&decision, workspace.to_str().unwrap()) });
            let mut other = decision.clone(); other.binding.org_id = "org_racer".into();
            let concurrent = &concurrent; let workspace = &workspace; let barrier = &barrier;
            let second = scope.spawn(move || { barrier.wait(); concurrent.persist(&other, workspace.to_str().unwrap()) });
            [first.join().unwrap(), second.join().unwrap()]
        });
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(results.into_iter().find_map(Result::err).unwrap().code, "workspace_root_claimed");
    }

    #[tokio::test]
    async fn p4_review_each_creation_gets_a_fresh_generation_and_cleanup_is_generation_safe_and_bounded() {
        let temp = tempfile::tempdir().unwrap(); let store = ExecutionBindings(temp.path().join("bindings.json"));
        let provider = Fake { result: 0, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        let args = json!({"workspaceId":"workspace-real", "config":{"id":"same-id"}});
        let first = resolve_execution_admission(&provider, &store, "spawn_external_agent", &args, &device("device")).await.unwrap();
        let key = record_key("spawn_external_agent", "same-id"); store.insert(&key, &first.binding).unwrap();
        let second = resolve_execution_admission(&provider, &store, "spawn_external_agent", &args, &device("device")).await.unwrap();
        assert_ne!(first.binding.run_id, second.binding.run_id);
        assert_ne!(first.binding.scratch_path(), second.binding.scratch_path());
        store.insert(&key, &second.binding).unwrap();
        store.remove(&key, &first.binding).unwrap();
        assert_eq!(store.binding(&key).unwrap(), Some(second.binding.clone()));
        store.remove(&key, &second.binding).unwrap();
        assert_eq!(execution_workspace("kill_external_agent", &json!({"agentId":"same-id", "workspaceId":"forged"}), &store).unwrap(), None);
        let task = record_key("environment_task_shell_exec", "task");
        // The public lifecycle helper uses the production companion subdir.
        let production = ExecutionBindings(temp.path().join("companion/execution-bindings.json"));
        production.insert(&task, &first.binding).unwrap();
        forget_execution_record(temp.path(), "environment_task_shell_exec", "task", &first.binding).unwrap();
        assert!(production.read().unwrap().is_empty());
        let records = (0..EXECUTION_BINDING_LIMIT).map(|id| (format!("external-agent:{id}"), first.binding.clone())).collect();
        store.write(&records).unwrap();
        assert_eq!(store.insert("external-agent:overflow", &second.binding).unwrap_err().code, "execution_binding_store_full");
        store.remove("external-agent:0", &first.binding).unwrap();
        store.insert("external-agent:replacement", &second.binding).unwrap();
        assert_eq!(store.read().unwrap().len(), EXECUTION_BINDING_LIMIT);
        std::fs::write(&store.0, vec![b' '; EXECUTION_BINDING_BYTES as usize + 1]).unwrap();
        assert_eq!(store.read().unwrap_err().code, "execution_binding_store_full");
    }

    #[tokio::test]
    async fn p4_creation_stamps_the_gate_person_and_later_actors_need_fresh_standing() {
        let temp = tempfile::tempdir().unwrap();
        let store = ExecutionBindings(temp.path().join("bindings.json"));
        let provider = Fake { result: 0, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        let args = json!({"workspaceId":"workspace-real", "config":{"id":"new"}});
        let admitted = resolve_execution_admission(&provider, &store, "spawn_external_agent", &args, &device("device")).await.unwrap();
        assert_eq!(admitted.binding.org_id, "org_a");
        assert_eq!(admitted.binding.actor_user_id, "usr_a");
        assert_eq!(admitted.binding.workspace_id, "workspace-real");
        assert!(uuid::Uuid::parse_str(&admitted.binding.run_id).is_ok());
        assert!(store.read().unwrap().is_empty(), "admission itself creates no record");
        store.insert(&record_key("spawn_external_agent", "existing"), &p4_binding()).unwrap();
        let args = json!({"agentId":"existing", "workspaceId":"forged"});
        for command in ["get_external_agent_status", "send_to_external_agent", "kill_external_agent"] {
            assert_eq!(resolve_execution_admission(&provider, &store, command, &args, &device("device"))
                .await.unwrap_err().code, "private_resource_action_forbidden");
        }
        store.insert(&record_key("spawn_external_agent", "own"), &admitted.binding).unwrap();
        let own = json!({"agentId":"own"});
        assert_eq!(resolve_execution_admission(&provider, &store, "get_external_agent_status", &own,
            &device("device")).await.unwrap().binding, admitted.binding);
        assert!(provider.workspaces.lock().iter().all(|workspace| workspace.as_deref() == Some("workspace-real")));
        let denied = Fake { result: 1, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        let actor = provider.person(&device("device")).unwrap();
        assert_eq!(authorize_bound_execution(&denied, "kill_external_agent", "device", &actor, admitted.binding.clone())
            .await.unwrap_err().code, "execution_request_forbidden");
        assert_eq!(authorize_bound_execution(&provider, "kill_external_agent", "device", &actor, p4_binding())
            .await.unwrap_err().code, "private_resource_action_forbidden");
        assert_eq!(resolve_execution_admission(&denied, &store, "get_external_agent_status", &args, &device("device")).await.unwrap_err().code, "execution_request_forbidden");
        for args in [json!({"workspaceId":"workspace-real", "config":{"id":"new", "sandbox":{"binding":null}}}),
            json!({"workspaceId":"workspace-real", "placement":{"binding":{"orgId":"org_a"}}, "owner":"task"})] {
            assert_eq!(resolve_execution_admission(&provider, &store, "spawn_external_agent", &args, &device("device")).await.unwrap_err().code, "placement_binding_client_supplied");
        }
        // ADR-0269 §4 (2026-12-12): a device on a multi-user Host may not
        // declare an origin, and nobody writes one on the placement.
        for args in [json!({"workspaceId":"workspace-real", "origin":"person", "config":{"id":"new"}}),
            json!({"workspaceId":"workspace-real", "origin":"derived", "config":{"id":"new"}}),
            json!({"workspaceId":"workspace-real", "config":{"id":"new", "sandbox":{"origin":"person"}}}),
            json!({"workspaceId":"workspace-real", "placement":{"owner":"usr_b"}, "owner":"task"})] {
            assert_eq!(resolve_execution_admission(&provider, &store, "environment_task_shell_exec", &args, &device("device")).await.unwrap_err().code, "placement_origin_client_supplied", "{args}");
        }
    }

    /// Only a person's brain declares an origin; even it cannot write one on
    /// the placement.
    #[test]
    fn only_a_persons_brain_declares_an_origin() {
        let declared = json!({"origin":"person", "config":{"id":"a"}});
        assert!(refuse_client_origin(&declared, &device("person-brain")).is_ok());
        assert!(refuse_client_origin(&json!({"config":{"id":"a"}}), &device("device")).is_ok());
        for scope in ["device", "service", "operator"] {
            assert_eq!(refuse_client_origin(&declared, &device(scope)).unwrap_err().code, "placement_origin_client_supplied", "{scope}");
        }
        let on_placement = json!({"origin":"person", "config":{"id":"a", "sandbox":{"origin":"person"}}});
        assert_eq!(refuse_client_origin(&on_placement, &device("person-brain")).unwrap_err().code, "placement_origin_client_supplied");
    }
    #[tokio::test]
    async fn p5d_host_state_gate_requires_fleet_person_and_standing_only_in_multi_tenant() {
        for arm in ["host_state_status", "host_state_snapshot", "host_state_submit", "host_feature_manifest", "session_attach", "session_detach"] {
            let capability = if arm == "host_state_submit" { "workspace.write" } else { "host.observe" };
            let member = Fake { result: 1, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
            for execution in [false, true] {
                assert!(decide_with_person_fleet(DeploymentMode::MultiTenant, execution, false, &member,
                    capability, Some(arm), &device("device"), None, true).await.is_ok(), "{arm}");
                assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, execution, false, &member,
                    capability, Some(arm), &device("device"), None, false).await.unwrap_err().code, "host_surface_forbidden");
                assert!(decide_with_person_fleet(DeploymentMode::SingleUser, execution, false, &member,
                    capability, Some(arm), &device("device"), None, true).await.is_ok());
            }
            let unbound = Fake { result: 3, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
            assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &unbound,
                capability, Some(arm), &device("device"), None, true).await.unwrap_err().code, "host_principal_unbound");
            let revoked = Fake { result: 4, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
            assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &revoked,
                capability, Some(arm), &device("device"), None, true).await.unwrap_err().code, "person_not_member");
            assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &member,
                capability, Some(arm), &device("service"), None, true).await.unwrap_err().code, "host_surface_forbidden");
        }
    }

    #[tokio::test]
    async fn member_unread_writes_require_a_partition_and_live_membership() {
        for arm in ["session_mark_read", "session_mark_unread", "session_set_attention"] {
            let member = Fake { result: 1, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
            for execution in [false, true] {
                decide_with_person_fleet(DeploymentMode::MultiTenant, execution, false, &member,
                    "host.observe", Some(arm), &device("device"), Some("forged"), true).await.unwrap();
            }
            assert!(member.workspaces.lock().iter().all(Option::is_none));
            assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &member,
                "host.observe", Some(arm), &device("device"), None, false).await.unwrap_err().code, "host_surface_forbidden");
            for (result, code) in [(3, "host_principal_unbound"), (4, "person_not_member")] {
                let provider = Fake { result, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
                assert_eq!(decide_with_person_fleet(DeploymentMode::MultiTenant, true, false, &provider,
                    "host.observe", Some(arm), &device("device"), None, true).await.unwrap_err().code, code);
            }
        }
    }

    struct Fake { result: u8, calls: AtomicUsize, workspaces: Mutex<Vec<Option<String>>> }
    #[async_trait::async_trait]
    impl StandingProvider for Fake {
        fn person(&self, _: &DeviceContext) -> Result<Person, Refusal> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.result == 3 { return Err(forbidden("host_principal_unbound")); }
            Ok(Person { org: "org_a".into(), user: "usr_a".into() })
        }
        async fn actions(&self, _: &Person, workspace: Option<&str>) -> Result<Vec<String>, Refusal> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.workspaces.lock().push(workspace.map(str::to_string));
            match self.result {
                0 => Ok(vec!["host.global-surfaces".into(), "execution.request".into(), "workspace.read".into()]),
                1 => Ok(vec![]),
                4 => Err(map_authority_error(crate::workspace_access::WorkspaceAccessError::Upstream { status: 404 })),
                _ => Err(unavailable("host_authority_unavailable")),
            }
        }
    }
    fn device(scope: &str) -> DeviceContext { DeviceContext { device_id: "device".into(), tenant_id: "tenant".into(), scope: scope.into(), granted_scopes: vec![], authorization_capabilities: None } }

    /// P6e — an org member's event stream carries only their own partition;
    /// an owner keeps the whole Host's; nobody else gets a stream.
    #[tokio::test]
    async fn p6e_member_event_streams_narrow_to_their_partition() {
        let audience = |result: u8, mode: DeploymentMode, fleet: bool, scope: &'static str| async move {
            let provider = Fake { result, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
            events_audience_with(mode, false, false, &provider, &device(scope), fleet).await
        };
        let member = crate::person_partition::PersonPartition::new("org_a".into(), "usr_a".into());
        assert_eq!(audience(0, DeploymentMode::MultiTenant, true, "device").await.unwrap(), EventsAudience::Host);
        assert_eq!(audience(1, DeploymentMode::MultiTenant, true, "device").await.unwrap(),
            EventsAudience::Partition(member.local_account_id.clone()));
        // Without partitions there is nothing of a member's own to send.
        assert_eq!(audience(1, DeploymentMode::MultiTenant, false, "device").await.unwrap_err().code, "host_surface_forbidden");
        // A person no longer bound, or no longer in the org, gets no stream.
        assert_eq!(audience(3, DeploymentMode::MultiTenant, true, "device").await.unwrap_err().code, "host_principal_unbound");
        assert_eq!(audience(4, DeploymentMode::MultiTenant, true, "device").await.unwrap_err().code, "person_not_member");
        // A single-user Host is unchanged.
        assert_eq!(audience(1, DeploymentMode::SingleUser, false, "device").await.unwrap(), EventsAudience::Host);

        let frame = |account: Option<&str>| crate::event_bus::EventFrame { event_type: "transcript://live".into(), seq: 1,
            payload: json!({}), ts_ms: 0, target_device_id: None, partition_account_id: account.map(str::to_string) };
        let narrowed = EventsAudience::Partition(member.local_account_id.clone());
        assert!(narrowed.allows(&frame(Some(&member.local_account_id))));
        assert!(!narrowed.allows(&frame(Some("pb_someone_else"))));
        assert!(!narrowed.allows(&frame(None)), "a Host-wide frame never reaches a member");
        assert!(EventsAudience::Host.allows(&frame(None)));
    }

    /// P6e — a refusal that only a different deployment could lift tells a
    /// paired client not to retry, so it does not read the Host as down.
    #[test]
    fn p6e_deployment_refusals_are_not_retryable_and_outages_are() {
        for code in PERMANENT_UNAVAILABLE {
            let problem = Problem::from(unavailable(code));
            assert_eq!((problem.status, problem.retryable), (503, false), "{code}");
        }
        for code in ["execution_binding_store_unavailable", "execution_binding_store_full", "host_authority_unavailable"] {
            assert!(Problem::from(unavailable(code)).retryable, "{code}");
        }
        assert!(!Problem::from(forbidden("host_surface_forbidden")).retryable);
    }

    #[tokio::test]
    async fn host_data_all_manifest_data_arms_refuse_tenants_until_p5() {
        let manifest: Value = serde_json::from_str(include_str!("../../../protocol/companion-commands.json")).unwrap();
        let policy = POLICY.as_ref().unwrap();
        let provider = Fake { result: 0, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        let mut refused = std::collections::BTreeSet::new();
        for command in manifest["commands"].as_array().unwrap() {
            let capability = command["capability"].as_str().unwrap();
            let arm = command["arm"].as_str().unwrap();
            if !matches!(capability, "client.read" | "client.write") || policy.command_overrides.contains_key(arm) { continue; }
            refused.insert(arm);
            for scope in ["device", "owner", "unknown"] {
                for enabled in [false, true] {
                    for sandboxes in [false, true] {
                        let refusal = decide(DeploymentMode::MultiTenant, enabled, sandboxes, &provider,
                            capability, Some(arm), &device(scope), Some("forged-workspace")).await.unwrap_err();
                        assert_eq!(refusal.status, StatusCode::FORBIDDEN, "{scope}/{arm}");
                        assert_eq!(refusal.code, "host_data_unpartitioned", "{scope}/{arm}");
                    }
                }
            }
        }
        for arm in ["message_send", "files_library_upload_init", "pet_dnd_set", "issue_create", "register_push_token"] {
            assert!(refused.contains(arm), "missing pinned write {arm}");
        }
        let reads: Vec<_> = manifest["commands"].as_array().unwrap().iter()
            .filter(|command| command["capability"] == "client.read").collect();
        assert_eq!(reads.len(), 20, "review the read inventory when the manifest changes");
        assert!(reads.iter().all(|command| refused.contains(command["arm"].as_str().unwrap())));
        assert_eq!(refused.len(), 53, "61 data arms minus eight Host-global overrides");
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0, "standing cannot authorize an unpartitioned store");
    }

    #[tokio::test]
    async fn host_data_eight_global_overrides_still_use_org_standing() {
        let policy = POLICY.as_ref().unwrap();
        let arms = ["adapter_update_policy", "app_settings_update", "mcp_set_enabled", "mcp_set_tool_rules",
            "plugin_cogset_activate", "plugin_install_origin_record", "plugin_set_enabled", "skill_set_enabled"];
        assert_eq!(policy.command_overrides.keys().map(String::as_str).collect::<Vec<_>>(), arms);
        for scope in ["device", "owner"] {
            for standing in 0..3 {
                let provider = Fake { result: standing, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
                for arm in arms {
                    let result = decide(DeploymentMode::MultiTenant, true, false, &provider,
                        "client.write", Some(arm), &device(scope), Some("ignored-workspace")).await;
                    if standing == 0 { assert!(result.is_ok(), "{scope}/{arm}"); }
                    else {
                        let refusal = result.unwrap_err();
                        assert_eq!(refusal.status, if standing == 1 { StatusCode::FORBIDDEN } else { StatusCode::SERVICE_UNAVAILABLE });
                        assert_eq!(refusal.code, if standing == 1 { "host_surface_forbidden" } else { "host_authority_unavailable" });
                    }
                }
                assert_eq!(provider.calls.load(Ordering::SeqCst), arms.len() * 2);
                assert!(provider.workspaces.lock().iter().all(Option::is_none));
            }
        }
    }

    #[tokio::test]
    async fn host_data_service_retains_brain_data_without_new_standing_bypasses() {
        let manifest: Value = serde_json::from_str(include_str!("../../../protocol/companion-commands.json")).unwrap();
        let policy = POLICY.as_ref().unwrap();
        let provider = Fake { result: 3, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        let service = device("service");
        for command in manifest["commands"].as_array().unwrap() {
            let capability = command["capability"].as_str().unwrap();
            let arm = command["arm"].as_str().unwrap();
            if !matches!(capability, "client.read" | "client.write") || policy.command_overrides.contains_key(arm) { continue; }
            for enabled in [false, true] {
                assert!(decide(DeploymentMode::MultiTenant, enabled, false, &provider,
                    capability, Some(arm), &service, None).await.is_ok(), "{arm}");
            }
        }
        assert!(decide(DeploymentMode::MultiTenant, true, false, &provider, "service.internal", None, &service, None).await.is_ok());
        assert_eq!(decide(DeploymentMode::MultiTenant, true, false, &provider,
            "unclassified", None, &service, None).await.unwrap_err().code, "host_surface_forbidden");
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
        // LiveStanding refuses service identities: they cannot borrow tenant
        // standing. The new class must not exempt overrides or other classes.
        assert_eq!(LiveStanding.person(&service).unwrap_err().code, "host_principal_unbound");
        for arm in policy.command_overrides.keys() {
            assert_eq!(decide(DeploymentMode::MultiTenant, true, true, &provider,
                "client.write", Some(arm), &service, None).await.unwrap_err().code, "host_principal_unbound", "{arm}");
        }
        for capability in ["host.admin", "workspace.write"] {
            assert_eq!(decide(DeploymentMode::MultiTenant, true, true, &provider,
                capability, None, &service, None).await.unwrap_err().code, "host_principal_unbound");
        }
        for arm in ["plugin_set_enabled", "plugin_cogset_activate"] {
            assert_eq!(decide(DeploymentMode::MultiTenant, false, true, &provider,
                "client.write", Some(arm), &service, None).await.unwrap_err().code, "execution_isolation_unavailable");
        }
        assert!(provider.workspaces.lock().is_empty());
    }

    #[tokio::test]
    async fn host_data_single_user_keeps_zero_policy_and_provider_calls() {
        // Pin the unchanged first statements as well as behavior: a global
        // Lazy may already be initialized by concurrent tests, so checking its
        // initialization state alone cannot prove that this path never reads it.
        let source = include_str!("host_surface_gate.rs");
        let body = source.split_once("pub async fn decide(").unwrap().1
            .split_once("-> Result<(), Refusal> {").unwrap().1;
        assert!(body.contains("\n    // No policy parse, identity/store read or provider call on the legacy path.\n    if mode == DeploymentMode::SingleUser && execution { return Ok(()); }\n"));
        let provider = Fake { result: 3, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        let manifest: Value = serde_json::from_str(include_str!("../../../protocol/companion-commands.json")).unwrap();
        for scope in ["device", "owner", "service"] {
            for command in manifest["commands"].as_array().unwrap() {
                if command["capability"] == crate::org_policy::CAPABILITY {
                    assert_eq!(decide(DeploymentMode::SingleUser, true, false, &provider,
                        crate::org_policy::CAPABILITY, command["arm"].as_str(), &device(scope), None).await.unwrap_err().code, "org_scope_unavailable");
                    continue;
                }
                assert!(decide(DeploymentMode::SingleUser, true, false, &provider,
                    command["capability"].as_str().unwrap(), command["arm"].as_str(), &device(scope), None).await.is_ok());
            }
            // Even an invalid capability bypasses policy on the legacy path.
            assert!(decide(DeploymentMode::SingleUser, true, false, &provider,
                "unclassified", None, &device(scope), None).await.is_ok());
        }
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn admission_cache_bounds_positive_negative_and_unavailable_standing_to_five_seconds() {
        let now = Instant::now();
        let key = (Person { org: "org_a".into(), user: "usr_a".into() }, None);
        let mut cache = AdmissionCache::default();
        for result in [Ok(vec!["execution.request".into()]), Ok(vec![]), Err(unavailable("host_authority_unavailable"))] {
            cache.insert(key.clone(), now, now, result.clone());
            let cached = cache.get(&key, now + Duration::from_millis(4999)).unwrap();
            assert_eq!(cached.as_ref().map(Vec::len).map_err(|error| error.code), result.as_ref().map(Vec::len).map_err(|error| error.code));
            assert!(cache.get(&key, now + CACHE_TTL).is_none());
        }
        assert!(cache.get(&(key.0.clone(), Some("workspace".into())), now).is_none());
        assert!(cache.get(&(Person { org: "org_b".into(), ..key.0.clone() }, None), now).is_none());
        assert!(cache.get(&(Person { user: "usr_b".into(), ..key.0.clone() }, None), now).is_none());
        cache.insert(key.clone(), now + Duration::from_secs(1), now + Duration::from_secs(1), Ok(vec![]));
        cache.insert(key.clone(), now, now + Duration::from_secs(2), Ok(vec!["stale grant".into()]));
        assert!(cache.get(&key, now + Duration::from_secs(2)).unwrap().unwrap().is_empty());
        for index in 0..CACHE_LIMIT + 10 {
            cache.insert((key.0.clone(), Some(index.to_string())), now, now, Ok(vec![]));
        }
        assert_eq!(cache.entries.len(), CACHE_LIMIT);
        let slow = (key.0, Some("too slow".into()));
        cache.insert(slow.clone(), now, now + CACHE_TTL, Ok(vec![]));
        assert!(cache.get(&slow, now + CACHE_TTL).is_none());
        assert!(cache.entries.len() <= CACHE_LIMIT);
    }

    #[tokio::test]
    async fn all_surface_classes_mode_and_standing_matrix() {
        for mode in [DeploymentMode::SingleUser, DeploymentMode::MultiTenant] {
            for capability in ["client.local", "client.read", "service.internal", "host.admin", "workspace.write", "agent.run"] {
                for standing in 0..3 {
                    let provider = Fake { result: standing, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
                    let result = decide(mode, true, true, &provider, capability, None, &device("device"), Some("project-1")).await;
                    let allowed = mode == DeploymentMode::SingleUser || capability == "client.local" || (!matches!(capability, "client.read" | "service.internal") && standing == 0);
                    assert_eq!(result.is_ok(), allowed, "{mode:?}/{capability}/{standing}");
                    if mode == DeploymentMode::SingleUser || matches!(capability, "client.local" | "client.read" | "service.internal") {
                        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
                    } else if standing == 2 { assert_eq!(result.unwrap_err().code, "host_authority_unavailable"); }
                    if capability == "workspace.write" { assert!(provider.workspaces.lock().iter().all(Option::is_none)); }
                }
            }
        }
    }

    #[tokio::test]
    async fn isolation_missing_workspace_unknown_surface_and_service_scope() {
        let provider = Fake { result: 0, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        let multi = DeploymentMode::MultiTenant;
        assert!(decide(multi, true, false, &provider, "service.internal", None, &device("service"), None).await.is_ok());
        assert_eq!(decide(multi, true, true, &provider, "agent.run", None, &device("device"), None).await.unwrap_err().code, "workspace_unresolved");
        for mode in [multi, DeploymentMode::SingleUser] {
            assert_eq!(decide(mode, false, true, &provider, "agent.run", Some("agent_send"), &device("service"), Some("p")).await.unwrap_err().code, "execution_isolation_unavailable");
        }
        assert_eq!(decide(multi, true, false, &provider, "agent.run", None, &device("device"), Some("p")).await.unwrap_err().code, "execution_isolation_unavailable");
        assert!(decide(multi, true, true, &provider, "unclassified", None, &device("service"), None).await.is_err());
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
        let unbound = Fake { result: 3, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        for capability in ["host.admin", "workspace.write", "agent.run"] {
            assert_eq!(decide(multi, true, true, &unbound, capability, None, &device("device"), Some("p")).await.unwrap_err().code, "host_principal_unbound");
        }
        assert!(unbound.workspaces.lock().is_empty(), "unbound identities never query collaboration standing");
    }

    #[tokio::test]
    async fn disabled_execution_is_arm_specific_in_both_modes_and_every_scope() {
        let provider = Fake { result: 0, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
        let manifest: Value = serde_json::from_str(include_str!("../../../protocol/companion-commands.json")).unwrap();
        for mode in [DeploymentMode::SingleUser, DeploymentMode::MultiTenant] {
            for scope in ["device", "owner", "service"] {
                for arm in &POLICY.as_ref().unwrap().execution_commands {
                    let command = manifest["commands"].as_array().unwrap().iter()
                        .find(|command| command["arm"].as_str() == Some(arm.as_str())).unwrap();
                    let refusal = decide(mode, false, false, &provider,
                        command["capability"].as_str().unwrap(), Some(arm), &device(scope), None).await.unwrap_err();
                    assert_eq!(refusal.status, StatusCode::SERVICE_UNAVAILABLE, "{mode:?}/{scope}/{arm}");
                    assert_eq!(refusal.code, "execution_isolation_unavailable");
                }
                assert_eq!(decide(mode, false, false, &provider, "agent.worker", None,
                    &device(scope), None).await.unwrap_err().code, "execution_isolation_unavailable");
            }
        }
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
        for capability in ["client.local", "client.read", "client.write", "host.observe", "host.admin", "workspace.read", "workspace.write", "service.internal", "agent.run", "workflow.run", "terminal.open", "process.spawn", "host.execute"] {
            assert!(!POLICY.as_ref().unwrap().executes(capability));
        }
        for (capability, arm) in [("client.local", "acp_terminal_output"), ("client.read", "session_list"), ("client.write", "message_update"), ("host.observe", "host_state_status"), ("host.admin", "host_runtime_status"), ("workspace.read", "git_status"), ("process.spawn", "plugin_list")] {
            for mode in [DeploymentMode::SingleUser, DeploymentMode::MultiTenant] {
                let result = decide(mode, false, false, &provider, capability, Some(arm), &device("device"), None).await;
                if mode == DeploymentMode::MultiTenant && matches!(capability, "client.read" | "client.write") {
                    assert_eq!(result.unwrap_err().code, "host_data_unpartitioned", "{arm}");
                } else { assert!(result.is_ok(), "{mode:?}/{arm}"); }
            }
        }
    }

    #[tokio::test]
    async fn host_global_client_writes_require_org_standing_only_in_multi_tenant() {
        for mode in [DeploymentMode::SingleUser, DeploymentMode::MultiTenant] {
            for standing in 0..3 {
                let provider = Fake { result: standing, calls: AtomicUsize::new(0), workspaces: Mutex::new(vec![]) };
                for arm in POLICY.as_ref().unwrap().command_overrides.keys() {
                    let result = decide(mode, true, true, &provider, "client.write", Some(arm), &device("device"), None).await;
                    assert_eq!(result.is_ok(), mode == DeploymentMode::SingleUser || standing == 0, "{mode:?}/{arm}");
                    if mode == DeploymentMode::MultiTenant && standing == 1 {
                        let refusal = result.unwrap_err();
                        assert_eq!(refusal.status, StatusCode::FORBIDDEN);
                        assert_eq!(refusal.code, "host_surface_forbidden");
                    }
                }
                if mode == DeploymentMode::SingleUser { assert_eq!(provider.calls.load(Ordering::SeqCst), 0); }
                // Per-user data remains dormant until person partitioning.
                for (capability, arm) in [("client.write", "pet_dnd_set"), ("client.read", "session_list"), ("client.write", "files_library_rename")] {
                    let result = decide(mode, true, false, &provider, capability, Some(arm), &device("device"), None).await;
                    if mode == DeploymentMode::MultiTenant {
                        assert_eq!(result.unwrap_err().code, "host_data_unpartitioned", "{arm}");
                    } else { assert!(result.is_ok(), "{arm}"); }
                }
            }
        }
    }

    #[test]
    fn admission_reads_only_the_current_devices_verified_person() {
        use crate::security_store::{SecurityStore, VerifiedDevicePerson};
        use cognia_tenant_auth::{OrgId, UserId};
        let store = SecurityStore::in_memory().unwrap();
        let bound = VerifiedDevicePerson {
            user_id: UserId::parse("usr_verified").unwrap(),
            org_id: OrgId::parse("org_verified").unwrap(),
        };
        let challenge = store.issue_challenge("tenant", 100, 60).unwrap();
        store
            .register_oidc_device(
                "tenant",
                "oidc-subject",
                &bound,
                &challenge.id,
                &challenge.nonce,
                "device",
                "Web",
                "pem",
                "thumb",
                "member",
                101,
            )
            .unwrap();
        for scope in ["device", "owner"] {
            let person = bound_device_person(&store, &device(scope)).unwrap();
            assert_eq!(
                person,
                Person {
                    org: "org_verified".into(),
                    user: "usr_verified".into()
                }
            );
        }
        let mut other = device("device");
        other.tenant_id = "another-tenant".into();
        assert_eq!(
            bound_device_person(&store, &other).unwrap_err().code,
            "host_principal_unbound"
        );
        assert!(bound_device_person(&store, &device("service")).is_err());
        store
            .assign_device_user("tenant", "device", None, 102)
            .unwrap();
        assert_eq!(
            bound_device_person(&store, &device("device"))
                .unwrap_err()
                .code,
            "host_principal_unbound"
        );
        store
            .adopt_unowned_devices("tenant", "usr_verified", 103)
            .unwrap();
        assert_eq!(
            bound_device_person(&store, &device("device"))
                .unwrap_err()
                .code,
            "host_principal_unbound"
        );
    }

    #[test]
    fn generic_or_session_args_cannot_supply_an_execution_workspace() {
        let args = json!({ "workspaceId": "p", "projectId": "forged", "sessionId": "s" });
        assert_eq!(command_workspace("browser_session_ensure", &args), Some("p"));
        assert_eq!(command_workspace("agent_send", &args), None);
        assert_eq!(command_workspace("workflow_trigger_manual", &args), None);
        struct Missing;
        impl ExecutionBindingLookup for Missing {
            fn binding(&self, _: &str) -> Result<Option<PlacementBinding>, Refusal> { Ok(None) }
        }
        assert_eq!(execution_workspace("spawn_external_agent", &args, &Missing).unwrap().as_deref(), Some("p"));
        for arm in ["get_external_agent_status", "send_to_external_agent", "kill_external_agent", "agent_send", "workflow_trigger_manual"] {
            assert_eq!(execution_workspace(arm, &args, &Missing).unwrap(), None, "{arm}");
        }
        // The remaining agent/workflow commands are session/run/deployment-
        // scoped today. Review new arms here before admitting a new argument.
        let manifest: Value = serde_json::from_str(include_str!("../../../protocol/companion-commands.json")).unwrap();
        for command in manifest["commands"].as_array().unwrap() {
            if matches!(command["capability"].as_str(), Some("agent.run" | "workflow.run")) {
                let arm = command["arm"].as_str().unwrap();
                assert_eq!(command_workspace(arm, &args),
                    if matches!(arm, "browser_session_ensure" | "browser_profile_delete") { Some("p") } else { None }, "{arm}");
            }
        }
    }

    #[test]
    fn auth_config_execution_availability_preserves_the_single_user_default() {
        for mode in [DeploymentMode::SingleUser, DeploymentMode::MultiTenant] {
            for sandboxes in [false, true] {
                assert!(!availability(mode, false, sandboxes));
                assert_eq!(availability(mode, true, sandboxes), mode == DeploymentMode::SingleUser || sandboxes);
            }
        }
    }

    #[test]
    fn authority_transport_malformed_and_explicit_denials_have_distinct_statuses() {
        use crate::workspace_access::WorkspaceAccessError::*;
        // ADR-0253 §8: the Host's own credential being refused, or any other
        // failure to resolve standing, is the authority's outage, not a denial.
        for error in [NotConfigured, Unreachable("offline".into()), Malformed("invalid JSON".into()),
            Upstream { status: 503 }, Unauthorized, Upstream { status: 400 }, Upstream { status: 403 }] {
            let refusal = map_authority_error(error);
            assert_eq!(refusal.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(refusal.code, "host_authority_unavailable");
        }
        let refusal = map_authority_error(Upstream { status: 404 });
        assert_eq!(refusal.status, StatusCode::FORBIDDEN);
        assert_eq!(refusal.code, "person_not_member");
        let refusal = map_authority_error(OrgSuspended);
        assert_eq!((refusal.status, refusal.code), (StatusCode::FORBIDDEN, "org_suspended"));
    }
}

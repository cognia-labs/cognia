//! P5 person authority and the server-installed fleet boundary.
//! Never deserialized from RPC arguments. Desktop Hosts install no fleet and
//! retain host_data_unpartitioned. A person brain's pet arms answer
//! `headless-host`: the pet keeps no per-person surface on a Host.
use std::{future::Future, sync::Arc};
use parking_lot::RwLock;
use serde::Serialize;
pub use async_trait::async_trait;
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PersonPartition {
    pub org_id: String,
    pub user_id: String,
    pub local_account_id: String,
}

impl PersonPartition {
    pub fn new(org_id: String, user_id: String) -> Self {
        let mut hash = Sha256::new();
        hash.update(org_id.as_bytes());
        hash.update([0]);
        hash.update(user_id.as_bytes());
        let local_account_id = format!("pb_{}", &hex::encode(hash.finalize())[..24]);
        Self { org_id, user_id, local_account_id }
    }
    /// The partition a verified device binding belongs to (ADR-0253).
    pub fn of(person: &crate::security_store::VerifiedDevicePerson) -> Self {
        Self::new(person.org_id.to_string(), person.user_id.to_string())
    }

    /// Derive a non-reusable physical partition key combining the deterministic
    /// logical alias `pb_*` with `membership_epoch` and `data_generation`
    /// (ADR-0272 §6). Re-entering the same organization allocates a new epoch
    /// and generation so delayed writes, old backups, or in-flight purge jobs
    /// can never touch the new generation.
    pub fn physical_key(&self, membership_epoch: u64, data_generation: u64) -> PhysicalPartitionKey {
        PhysicalPartitionKey {
            logical_alias: self.local_account_id.clone(),
            org_id: self.org_id.clone(),
            user_id: self.user_id.clone(),
            membership_epoch: membership_epoch.max(1),
            data_generation: data_generation.max(1),
        }
    }
}

/// Non-reusable physical partition coordinates (ADR-0272 §6 / Q2).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalPartitionKey {
    pub logical_alias: String,
    pub org_id: String,
    pub user_id: String,
    pub membership_epoch: u64,
    pub data_generation: u64,
}

impl PhysicalPartitionKey {
    pub fn physical_dir_name(&self) -> String {
        format!(
            "{}_ep{}_gen{}",
            self.logical_alias, self.membership_epoch, self.data_generation
        )
    }

    pub fn envelope_key_name(&self) -> String {
        format!("dek:{}:{}", self.org_id, self.physical_dir_name())
    }

    pub fn ws_slot_key(&self) -> String {
        format!("ws:{}:{}", self.org_id, self.physical_dir_name())
    }

    pub fn index_prefix(&self) -> String {
        format!("idx/{}/{}/", self.org_id, self.physical_dir_name())
    }
}

/// Q2 approved offboarding quarantine duration (30 days in milliseconds).
pub const Q2_QUARANTINE_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// Offboarding & disposal lifecycle for one physical member partition (ADR-0272 §6 / Q2).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, serde::Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum PartitionLifecycleState {
    Active,
    Quarantined {
        quarantined_at_ms: i64,
        retention_expires_at_ms: i64,
        owner_export_requested: bool,
    },
    Purging {
        target_generation: u64,
        started_at_ms: i64,
    },
    Purged {
        purged_at_ms: i64,
        receipt_digest: String,
        /// True while encrypted historical backups inside backup retention still exist.
        incomplete_until_backup_expiry_ms: Option<i64>,
    },
}

impl PartitionLifecycleState {
    /// Immediately quarantine a departing member's partition for Q2 (30 days).
    pub fn enter_offboarding_quarantine(now_ms: i64) -> Self {
        Self::Quarantined {
            quarantined_at_ms: now_ms,
            retention_expires_at_ms: now_ms.saturating_add(Q2_QUARANTINE_RETENTION_MS),
            owner_export_requested: false,
        }
    }

    /// Gate irreversible purge: forbids admin-only or premature deletion before
    /// the Q2 retention window expires and independent disposal confirmation arrives.
    pub fn begin_purge(
        &self,
        target_generation: u64,
        now_ms: i64,
        independent_disposal_confirmed: bool,
    ) -> Result<Self, &'static str> {
        match self {
            Self::Quarantined {
                retention_expires_at_ms,
                ..
            } => {
                if !independent_disposal_confirmed {
                    return Err("purge_requires_independent_disposal_confirmation");
                }
                if now_ms < *retention_expires_at_ms {
                    return Err("purge_blocked_by_q2_quarantine_retention");
                }
                Ok(Self::Purging {
                    target_generation,
                    started_at_ms: now_ms,
                })
            }
            Self::Active => Err("must_quarantine_before_purge"),
            Self::Purging { .. } | Self::Purged { .. } => Err("partition_already_purging_or_purged"),
        }
    }
}

/// Gate applied before any backup restore becomes readable (ADR-0272 §6).
/// Verifies owner + generation, replays revocations & deletion tombstones so
/// deleted/revoked data never resurrects, and rotates the partition generation.
pub fn validate_backup_restore(
    backup_owner: &str,
    expected_owner: &str,
    backup_generation: u64,
    revoked_generations: &[u64],
    tombstones_replayed: bool,
    keys_rotated: bool,
) -> Result<u64, &'static str> {
    if backup_owner != expected_owner {
        return Err("backup_restore_owner_mismatch");
    }
    if revoked_generations.contains(&backup_generation) {
        return Err("backup_generation_revoked_cannot_resurrect");
    }
    if !tombstones_replayed {
        return Err("backup_restore_requires_tombstone_and_revocation_replay");
    }
    if !keys_rotated {
        return Err("backup_restore_requires_key_and_generation_rotation");
    }
    Ok(backup_generation.saturating_add(1))
}

/// When this Host process started, in ms since the epoch. A person brain the
/// Host starts is told it (`COGNIA_HOST_BOOTED_AT`), so the brain can tell a
/// turn the Host's restart interrupted from one its own crash lost
/// (ADR-0253 §7). The serve path reads it first thing at boot.
pub fn host_booted_at_ms() -> i64 {
    static BOOTED: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *BOOTED.get_or_init(|| chrono::Utc::now().timestamp_millis())
}

tokio::task_local! { static PARTITION: Option<PersonPartition>; }
pub fn current() -> Option<PersonPartition> {
    PARTITION.try_with(Clone::clone).ok().flatten()
}
pub async fn scope<T>(partition: Option<PersonPartition>, future: impl Future<Output = T>) -> T {
    PARTITION.scope(partition, future).await
}

pub use crate::security_store::PersonReceiptScope;
tokio::task_local! { static RECEIPT_SCOPE: Option<PersonReceiptScope>; }
pub fn receipt_scope() -> Option<PersonReceiptScope> { RECEIPT_SCOPE.try_with(Clone::clone).ok().flatten() }
pub async fn scope_receipts<T>(scope: Option<PersonReceiptScope>, future: impl Future<Output = T>) -> T {
    RECEIPT_SCOPE.scope(scope, future).await
}

/// One supervisor's live child authority. The read fence spans socket install;
/// invalidation takes the write fence and disconnects the slot before return.
/// Neither this state nor its random child generation is persisted.
pub struct PersonBrainAuthority {
    local_account_id: String,
    generation: RwLock<Option<String>>,
    admission: RwLock<Arc<std::sync::atomic::AtomicBool>>,
    stopped: std::sync::atomic::AtomicBool,
    /// Told after every change of `generation`; see [`CallerBrain::gone`].
    changes: tokio::sync::watch::Sender<()>,
}
impl PersonBrainAuthority {
    pub fn new(local_account_id: String) -> Arc<Self> {
        Arc::new(Self {
            local_account_id,
            generation: RwLock::new(None),
            admission: RwLock::new(Arc::new(std::sync::atomic::AtomicBool::new(false))),
            stopped: std::sync::atomic::AtomicBool::new(false),
            changes: tokio::sync::watch::Sender::new(()),
        })
    }
    pub fn begin_child(self: &Arc<Self>) -> Option<PersonChildGeneration> {
        let mut current = self.generation.write();
        if self.stopped.load(std::sync::atomic::Ordering::SeqCst) {
            return None;
        }
        crate::ws_bridge::disconnect_account(&self.local_account_id);
        let generation = uuid::Uuid::new_v4().to_string();
        *current = Some(generation.clone());
        let admission = Arc::new(std::sync::atomic::AtomicBool::new(false));
        *self.admission.write() = admission.clone();
        self.changes.send_replace(());
        Some(PersonChildGeneration {
            authority: self.clone(),
            generation,
            admission,
        })
    }
    pub fn current(&self) -> Option<String> {
        self.generation.read().clone()
    }
    pub fn accepts(&self, generation: &str) -> bool {
        self.generation.read().as_deref() == Some(generation)
    }
    pub fn admit(&self, generation: &str, install: impl FnOnce()) -> bool {
        let current = self.generation.read();
        if current.as_deref() != Some(generation) {
            return false;
        }
        self.admission
            .read()
            .store(true, std::sync::atomic::Ordering::SeqCst);
        install();
        true
    }
    pub fn invalidate(&self) {
        let mut current = self.generation.write();
        *current = None;
        self.changes.send_replace(());
        crate::ws_bridge::disconnect_account(&self.local_account_id);
    }
    pub fn stop(&self) {
        self.stopped
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.invalidate();
    }
}
pub struct PersonChildGeneration {
    authority: Arc<PersonBrainAuthority>,
    generation: String,
    admission: Arc<std::sync::atomic::AtomicBool>,
}
impl PersonChildGeneration {
    pub fn was_admitted(&self) -> bool {
        self.admission.load(std::sync::atomic::Ordering::SeqCst)
    }
    /// Revoke under the admission fence, retaining whether this child ever
    /// admitted a bridge even when hello and disconnect occurred between polls.
    pub fn revoke(self) -> bool {
        self.revoke_current();
        self.was_admitted()
    }

    fn revoke_current(&self) {
        let mut current = self.authority.generation.write();
        if current.as_deref() == Some(&self.generation) {
            *current = None;
            self.authority.changes.send_replace(());
            crate::ws_bridge::disconnect_account(&self.authority.local_account_id);
        }
    }
}
impl Drop for PersonChildGeneration {
    fn drop(&mut self) {
        self.revoke_current();
    }
}

/// Why the Host ended a sandboxed run whose brain is gone.
pub const PERSON_BRAIN_STOPPED: &str = "person_brain_stopped";

tokio::task_local! { static CALLER_GENERATION: String; }
/// Run a person brain's request as the child its token was minted for. That
/// child may end, and another take over, while the request still runs.
pub async fn scope_caller_generation<T>(generation: String, future: impl Future<Output = T>) -> T {
    CALLER_GENERATION.scope(generation, future).await
}

/// The child [`scope_caller_generation`] named, for work the request hands to
/// another task.
pub fn caller_generation() -> Option<String> {
    CALLER_GENERATION.try_with(Clone::clone).ok()
}

/// The brain child a request came from. A sandboxed run it starts must not
/// outlive it: only that child reads the run's output and stops it when idle,
/// and a later child of the same person knows nothing of the run.
#[derive(Clone)]
pub struct CallerBrain {
    authority: Arc<PersonBrainAuthority>,
    generation: String,
}
impl CallerBrain {
    pub fn is_alive(&self) -> bool {
        self.authority.accepts(&self.generation)
    }
    /// Resolves once this child is no longer the person's live brain.
    pub async fn gone(&self) {
        // Subscribed before the check, so a change in between is not missed.
        let mut changes = self.authority.changes.subscribe();
        while self.is_alive() {
            if changes.changed().await.is_err() {
                return;
            }
        }
    }
}
/// The live brain child behind the current request, or `None` when it has
/// ended by now. A request that did not pass the middleware names no child
/// and counts as the current one's.
pub fn caller_brain(local_account_id: &str) -> Option<CallerBrain> {
    let authority = fleet()?.bridge_authority(local_account_id)?;
    let generation = caller_generation().or_else(|| authority.current())?;
    let brain = CallerBrain { authority, generation };
    brain.is_alive().then_some(brain)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonBrainStatus {
    #[serde(rename = "accountId")]
    pub local_account_id: String,
    pub last_used_ms: i64,
    pub running: bool,
    pub parked: bool,
    pub restart_count: u64,
    pub ready: bool,
    pub in_flight: usize,
    pub rss_bytes: u64,
}

/// Held across the entire admitted dispatch, including cancellation. Dropping
/// the guard releases the request; no child can be evicted while it is held.
pub trait PersonRequest: Send + Sync { fn receipt_scope(&self) -> PersonReceiptScope; }
#[async_trait::async_trait]
pub trait PersonBrainFleet: Send + Sync {
    async fn acquire(&self, person: &PersonPartition) -> Result<Box<dyn PersonRequest>, &'static str>;
    fn accepts_bridge(&self, local_account_id: &str, generation: &str) -> bool;
    fn bridge_authority(&self, local_account_id: &str) -> Option<Arc<PersonBrainAuthority>>;
    fn receipt_scope(&self, local_account_id: &str) -> Option<PersonReceiptScope>;
    fn person(&self, local_account_id: &str) -> Option<PersonPartition>;
    fn statuses(&self) -> Vec<PersonBrainStatus>;
    /// Known org people, including parked brains; no server dependency.
    fn org_people(&self, org: &str) -> Vec<String> {
        self.statuses().iter().filter_map(|status| self.person(&status.local_account_id))
            .filter(|person| person.org_id == org).map(|person| person.user_id).collect()
    }
    async fn list(&self) -> Result<serde_json::Value, String>;
    async fn purge(&self, person: &PersonPartition) -> Result<(), &'static str>;
}
static FLEET: RwLock<Option<Arc<dyn PersonBrainFleet>>> = RwLock::new(None);
pub fn install(fleet: Option<Arc<dyn PersonBrainFleet>>) { *FLEET.write() = fleet; }
pub fn fleet() -> Option<Arc<dyn PersonBrainFleet>> { FLEET.read().clone() }

/// Match live person binding for both live and replayed events. A device
/// reassignment or a duplicated device id must not inherit the old audience.
pub fn event_visible(frame: &crate::event_bus::EventFrame, device: &str, tenant: Option<&str>) -> bool {
    if frame.partition_account_id.is_none() { return true; }
    let Some(store) = crate::security_store::security_store() else { return false; };
    event_visible_in_store(frame, device, tenant, &store)
}
fn event_visible_in_store(frame: &crate::event_bus::EventFrame, device: &str, tenant: Option<&str>, store: &crate::security_store::SecurityStore) -> bool {
    let Some(account) = frame.partition_account_id.as_deref() else { return true; };
    if !frame.visible_to(device) { return false; }
    if device == format!("brain-{account}") && tenant == Some(account) { return true; }
    let person = match tenant {
        Some(tenant) => store.active_oidc_device_person(tenant, device),
        None => store.person_for_account_device(device),
    };
    person.ok().flatten().is_some_and(|person| PersonPartition::of(&person).local_account_id == account)
}

/// The devices a person-partition event may wake by push. One frame stands
/// for every device bound to the person when it is delivered
/// (`person_chat::person_publish_to`), so the partition's push registry is
/// screened against that binding, as the event stream screens its sockets. A
/// frame a producer addressed to one device stays with that device.
pub fn push_devices(frame: &crate::event_bus::EventFrame, registry: &crate::push::PushTokenRegistry) -> Vec<String> {
    let Some(store) = crate::security_store::security_store() else { return Vec::new(); };
    push_devices_in_store(frame, registry, &store)
}
fn push_devices_in_store(frame: &crate::event_bus::EventFrame, registry: &crate::push::PushTokenRegistry,
    store: &crate::security_store::SecurityStore) -> Vec<String> {
    if frame.partition_account_id.is_none() { return Vec::new(); }
    let candidates = match frame.target_device_id.as_deref() {
        Some(device) => vec![device.to_string()],
        None => registry.device_ids(),
    };
    let mut devices: Vec<String> = candidates.into_iter()
        .filter(|device| event_visible_in_store(frame, device, None, store)).collect();
    devices.sort();
    devices
}

pub async fn list_handler() -> Result<axum::Json<serde_json::Value>, cognia_problem::Problem> {
    let fleet = fleet().ok_or_else(|| person_problem("host_data_unpartitioned"))?;
    fleet.list().await.map(axum::Json).map_err(|_| person_problem("person_storage_failed"))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PurgePerson { org: String, user: String }
pub async fn purge_handler(axum::Json(body): axum::Json<PurgePerson>) -> Result<axum::Json<serde_json::Value>, cognia_problem::Problem> {
    let fleet = fleet().ok_or_else(|| person_problem("host_data_unpartitioned"))?;
    let person = PersonPartition::new(body.org, body.user);
    fleet.purge(&person).await.map_err(person_problem)?;
    Ok(axum::Json(serde_json::json!({ "accountId": person.local_account_id, "purged": true })))
}
/// ADR-0253 §8: the one status and retry flag of each code a member can see
/// from the person-partition path (`protocol/person-partition-problems.json`).
/// A code outside that list (an execution or workspace refusal passed through
/// by a purge) keeps the transient answer it always had.
pub fn person_problem_status(code: &str) -> (axum::http::StatusCode, bool) {
    use axum::http::StatusCode;
    match code {
        "person_not_member" | "org_suspended" | "session_partition_mismatch" | "host_surface_forbidden"
            | "host_data_unpartitioned" => (StatusCode::FORBIDDEN, false),
        "person_purging" => (StatusCode::CONFLICT, false),
        "person_brain_busy" => (StatusCode::CONFLICT, true),
        "person_storage_failed" => (StatusCode::INTERNAL_SERVER_ERROR, false),
        _ => (StatusCode::SERVICE_UNAVAILABLE, true),
    }
}
pub fn person_problem(code: &'static str) -> cognia_problem::Problem {
    let (status, retryable) = person_problem_status(code);
    cognia_problem::Problem::with_status(status, code, code).retryable(retryable)
}

/// P6c shared fake fleet: tests exercise the actual middleware/dispatcher
/// without spawning a brain or opening a listener.
#[cfg(any(test, feature = "test-support"))]
pub mod person_test_support {
    use super::*;
    pub struct PersonFleet {
        pub people: Vec<PersonPartition>,
        pub generation: String,
        pub active: std::sync::atomic::AtomicBool,
        /// One live brain per person, on `generation`.
        pub brains: std::collections::HashMap<String, Arc<PersonBrainAuthority>>,
    }
    struct Request(PersonReceiptScope);
    impl PersonRequest for Request { fn receipt_scope(&self) -> PersonReceiptScope { self.0.clone() } }
    #[async_trait::async_trait]
    impl PersonBrainFleet for PersonFleet {
        async fn acquire(&self, person: &PersonPartition) -> Result<Box<dyn PersonRequest>, &'static str> {
            if self.person(&person.local_account_id).is_none() { return Err("person_brain_starting"); }
            Ok(Box::new(Request(PersonReceiptScope { local_account_id:person.local_account_id.clone(), data_generation:"p6c-data".into() })))
        }
        fn accepts_bridge(&self, account: &str, generation: &str) -> bool {
            self.active.load(std::sync::atomic::Ordering::SeqCst) && generation == self.generation && self.person(account).is_some()
        }
        fn bridge_authority(&self, account: &str) -> Option<Arc<PersonBrainAuthority>> { self.brains.get(account).cloned() }
        fn receipt_scope(&self, account: &str) -> Option<PersonReceiptScope> {
            self.person(account).map(|person| PersonReceiptScope { local_account_id:person.local_account_id, data_generation:"p6c-data".into() })
        }
        fn person(&self, account: &str) -> Option<PersonPartition> { self.people.iter().find(|p| p.local_account_id == account).cloned() }
        fn statuses(&self) -> Vec<PersonBrainStatus> { vec![] }
        async fn list(&self) -> Result<serde_json::Value, String> { Ok(serde_json::json!({"persons":[]})) }
        async fn purge(&self, _: &PersonPartition) -> Result<(), &'static str> { Ok(()) }
    }
    pub struct Installed(Option<Arc<dyn PersonBrainFleet>>);
    impl Installed {
        pub fn new(people: Vec<PersonPartition>) -> (Self, Arc<PersonFleet>) {
            let previous = fleet();
            let generation = "p6c-generation".to_string();
            let brains = people.iter().map(|person| (person.local_account_id.clone(),
                live_authority(&person.local_account_id, &generation))).collect();
            let fleet = Arc::new(PersonFleet { people, generation, active:std::sync::atomic::AtomicBool::new(true), brains });
            install(Some(fleet.clone()));
            (Self(previous), fleet)
        }
    }
    impl Drop for Installed { fn drop(&mut self) { install(self.0.take()); } }
    fn live_authority(account: &str, generation: &str) -> Arc<PersonBrainAuthority> {
        let authority = PersonBrainAuthority::new(account.into());
        *authority.generation.write() = Some(generation.into());
        authority
    }
    /// A live brain outside any fleet, with the authority that ends it.
    pub fn live_brain(account: &str) -> (Arc<PersonBrainAuthority>, CallerBrain) {
        let generation = "live-brain".to_string();
        let authority = live_authority(account, &generation);
        (authority.clone(), CallerBrain { authority, generation })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adr0253_every_problem_code_answers_with_its_catalog_status_and_retry_flag() {
        let catalog: serde_json::Value =
            serde_json::from_str(include_str!("../../../protocol/person-partition-problems.json")).unwrap();
        let codes = catalog["codes"].as_array().unwrap();
        assert!(!codes.is_empty());
        for entry in codes {
            let code = entry["code"].as_str().unwrap();
            let (status, retryable) = person_problem_status(code);
            assert_eq!(u64::from(status.as_u16()), entry["status"].as_u64().unwrap(), "{code}");
            assert_eq!(retryable, entry["retryable"].as_bool().unwrap(), "{code}");
        }
    }
    #[test]
    fn admission_latch_is_per_child_and_survives_revocation() {
        let authority = PersonBrainAuthority::new("admission-test".into());
        let child = authority.begin_child().unwrap();
        let id = authority.current().unwrap();
        assert!(!child.was_admitted());
        assert!(authority.admit(&id, || {}));
        assert!(child.revoke());
        assert!(!authority.accepts(&id));
        let next = authority.begin_child().unwrap();
        assert!(!next.was_admitted());
        assert!(!authority.admit(&id, || panic!("stale generation installed a bridge")));
        assert!(!next.revoke());
    }

    #[tokio::test]
    async fn a_request_stays_with_the_brain_child_that_sent_it() {
        let person = PersonPartition::new("org_caller_brain".into(), "usr_caller_brain".into());
        let account = person.local_account_id.clone();
        let _slot = crate::ws_bridge::test_support::lock_slot().await;
        let (_installed, fleet) = person_test_support::Installed::new(vec![person]);
        let authority = fleet.brains[&account].clone();
        let first = authority.begin_child().unwrap();
        let sent_by_first = authority.current().unwrap();
        scope_caller_generation(sent_by_first, async {
            let brain = caller_brain(&account).unwrap();
            assert!(brain.is_alive());
            let waiting = tokio::spawn({ let brain = brain.clone(); async move { brain.gone().await } });
            tokio::task::yield_now().await;
            assert!(!waiting.is_finished());
            drop(first); // The child exited.
            waiting.await.unwrap();
            let _second = authority.begin_child().unwrap();
            assert!(!brain.is_alive(), "a successor does not take the request over");
            brain.gone().await;
            assert!(caller_brain(&account).is_none());
        }).await;
        // Outside the request, the live child is the second one's successor.
        let _third = authority.begin_child().unwrap();
        let brain = caller_brain(&account).unwrap();
        authority.stop();
        brain.gone().await;
        assert!(caller_brain(&account).is_none());
    }

    #[test]
    fn p5_event_replay_requires_current_person_binding_and_hides_routing_metadata() {
        use crate::security_store::{SecurityStore, VerifiedDevicePerson};
        use cognia_tenant_auth::{OrgId, UserId};
        let store = SecurityStore::in_memory().unwrap();
        let person = VerifiedDevicePerson { org_id: OrgId::parse("org_p5a").unwrap(), user_id: UserId::parse("usr_p5a").unwrap() };
        let challenge = store.issue_challenge("tenant-p5", 100, 60).unwrap();
        store.register_oidc_device("tenant-p5", "subject", &person, &challenge.id, &challenge.nonce,
            "p5-device", "Web", "pem", "thumb", "member", 101).unwrap();
        let partition = PersonPartition::new(person.org_id.to_string(), person.user_id.to_string());
        let bus = crate::event_bus::EventBus::new();
        let frame = bus.publish_person("sync://invalidate".into(), serde_json::json!({"table":"messages"}), partition.local_account_id);
        assert!(event_visible_in_store(&frame, "p5-device", Some("tenant-p5"), &store));
        assert!(event_visible_in_store(&frame, "p5-device", None, &store));
        assert!(!event_visible_in_store(&frame, "someone-else", Some("tenant-p5"), &store));
        assert!(!event_visible_in_store(&frame, "p5-device", Some("tenant-other"), &store));
        let wire = serde_json::to_value(&frame).unwrap();
        assert!(wire.get("partition_account_id").is_none());
        store.assign_device_user("tenant-p5", "p5-device", Some("usr_p5b"), 102).unwrap();
        assert!(!event_visible_in_store(&frame, "p5-device", Some("tenant-p5"), &store));
        let legacy = bus.publish("sync://invalidate".into(), serde_json::json!({"table":"messages"}));
        assert!(event_visible(&legacy, "any-device", None));
        assert!(person_problem("person_brain_capacity").retryable);
    }

    #[test]
    fn push_wakes_only_the_persons_currently_bound_devices() {
        use crate::push::{PushProvider, PushTokenRecord, PushTokenRegistry};
        use crate::security_store::{SecurityStore, VerifiedDevicePerson};
        use cognia_tenant_auth::{OrgId, UserId};
        let store = SecurityStore::in_memory().unwrap();
        let ada = VerifiedDevicePerson { org_id: OrgId::parse("org_push").unwrap(), user_id: UserId::parse("usr_push_ada").unwrap() };
        let bob = VerifiedDevicePerson { org_id: ada.org_id.clone(), user_id: UserId::parse("usr_push_bob").unwrap() };
        for (device, person) in [("ada-phone", &ada), ("ada-tablet", &ada), ("bob-phone", &bob)] {
            let challenge = store.issue_challenge("tenant-push", 100, 60).unwrap();
            store.register_oidc_device("tenant-push", device, person, &challenge.id, &challenge.nonce,
                device, "Web", "pem", device, "member", 101).unwrap();
        }
        let partition = PersonPartition::new(ada.org_id.to_string(), ada.user_id.to_string());
        let registry = PushTokenRegistry::new().for_account(&partition.local_account_id);
        // A token the registry kept for a device now someone else's, and one never paired.
        for device in ["ada-phone", "ada-tablet", "bob-phone", "unpaired"] {
            registry.register(PushTokenRecord { device_id: device.into(), provider: PushProvider::Fcm,
                token: format!("token-{device}"), app_version: None, device_locale: None, registered_at: 1 });
        }
        let bus = crate::event_bus::EventBus::new();
        let event = bus.publish_person("claude://message-added".into(), serde_json::json!({"sessionId":"s"}), partition.local_account_id.clone());
        assert_eq!(push_devices_in_store(&event, &registry, &store), vec!["ada-phone", "ada-tablet"]);
        // A device moved to someone else stops being woken by this partition.
        store.assign_device_user("tenant-push", "ada-tablet", Some(bob.user_id.as_str()), 102).unwrap();
        assert_eq!(push_devices_in_store(&event, &registry, &store), vec!["ada-phone"]);
        let host = bus.publish("claude://message-added".into(), serde_json::json!({}));
        assert!(push_devices_in_store(&host, &registry, &store).is_empty());
    }

    #[tokio::test]
    async fn p5_partition_identity_and_task_local_are_not_caller_args() {
        let a = PersonPartition::new("org".into(), "user".into());
        assert_eq!(a.local_account_id, "pb_693259bd42dbe0fbdd073e21");
        assert_ne!(a.local_account_id, PersonPartition::new("orgu".into(), "ser".into()).local_account_id);
        assert!(current().is_none());
        scope(Some(a.clone()), async {
            assert_eq!(current(), Some(a));
            assert!(tokio::spawn(async { current() }).await.unwrap().is_none());
        }).await;
        assert!(current().is_none());
    }

    #[test]
    fn brain_status_keeps_its_account_id_wire_key() {
        let status = PersonBrainStatus { local_account_id: "pb_693259bd42dbe0fbdd073e21".into(), last_used_ms: 1,
            running: true, parked: false, restart_count: 0, ready: true, in_flight: 0, rss_bytes: 0 };
        let wire = serde_json::to_value(&status).unwrap();
        assert_eq!(wire["accountId"], "pb_693259bd42dbe0fbdd073e21");
        assert!(wire.get("localAccountId").is_none());
    }

    #[test]
    fn reentry_generates_disjoint_physical_keys_and_enforces_q2_quarantine_and_restore_replay() {
        let p = PersonPartition::new("org_acme".into(), "usr_c".into());
        let first_epoch = p.physical_key(1, 1);
        let reentered = p.physical_key(2, 1);
        assert_eq!(first_epoch.logical_alias, reentered.logical_alias);
        assert_ne!(first_epoch.physical_dir_name(), reentered.physical_dir_name());
        assert_ne!(first_epoch.envelope_key_name(), reentered.envelope_key_name());
        assert_ne!(first_epoch.ws_slot_key(), reentered.ws_slot_key());
        assert_ne!(first_epoch.index_prefix(), reentered.index_prefix());

        let now = 1_700_000_000_000;
        let q = PartitionLifecycleState::enter_offboarding_quarantine(now);
        // Unconfirmed or premature purge is blocked by Q2 30-day retention
        assert_eq!(
            q.begin_purge(1, now + Q2_QUARANTINE_RETENTION_MS, false),
            Err("purge_requires_independent_disposal_confirmation")
        );
        assert_eq!(
            q.begin_purge(1, now + 1000, true),
            Err("purge_blocked_by_q2_quarantine_retention")
        );
        assert!(matches!(
            q.begin_purge(1, now + Q2_QUARANTINE_RETENTION_MS, true),
            Ok(PartitionLifecycleState::Purging { target_generation: 1, .. })
        ));

        // Backup restore rejects wrong owner, revoked generation, un-replayed tombstones, un-rotated keys
        assert_eq!(
            validate_backup_restore("usr_a", "usr_admin", 1, &[], true, true),
            Err("backup_restore_owner_mismatch")
        );
        assert_eq!(
            validate_backup_restore("usr_a", "usr_a", 1, &[1], true, true),
            Err("backup_generation_revoked_cannot_resurrect")
        );
        assert_eq!(
            validate_backup_restore("usr_a", "usr_a", 2, &[1], false, true),
            Err("backup_restore_requires_tombstone_and_revocation_replay")
        );
        assert_eq!(
            validate_backup_restore("usr_a", "usr_a", 2, &[1], true, false),
            Err("backup_restore_requires_key_and_generation_rotation")
        );
        assert_eq!(
            validate_backup_restore("usr_a", "usr_a", 2, &[1], true, true),
            Ok(3)
        );
    }
}

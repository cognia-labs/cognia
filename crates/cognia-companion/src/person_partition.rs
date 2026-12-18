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
}
impl PersonBrainAuthority {
    pub fn new(local_account_id: String) -> Arc<Self> {
        Arc::new(Self {
            local_account_id,
            generation: RwLock::new(None),
            admission: RwLock::new(Arc::new(std::sync::atomic::AtomicBool::new(false))),
            stopped: std::sync::atomic::AtomicBool::new(false),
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
            crate::ws_bridge::disconnect_account(&self.authority.local_account_id);
        }
    }
}
impl Drop for PersonChildGeneration {
    fn drop(&mut self) {
        self.revoke_current();
    }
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
        fn bridge_authority(&self, _: &str) -> Option<Arc<PersonBrainAuthority>> { None }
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
            let fleet = Arc::new(PersonFleet { people, generation:"p6c-generation".into(), active:std::sync::atomic::AtomicBool::new(true) });
            install(Some(fleet.clone()));
            (Self(previous), fleet)
        }
    }
    impl Drop for Installed { fn drop(&mut self) { install(self.0.take()); } }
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
}

//! P5 server-only process fleet. Reuses BrainSupervisor, including its crash
//! backoff and shutdown. The companion owns admission and the task-local;
//! this module owns keys, capacity, process lifetime and operator purge.
use std::{collections::BTreeMap, sync::{Arc, atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering}}, time::Duration};
use cognia_companion::{person_partition::{PersonPartition, PersonBrainAuthority, PersonBrainFleet, PersonBrainStatus, PersonReceiptScope, PersonRequest, PhysicalPartitionKey, validate_backup_restore}, ws_bridge, SharedState};
use tokio::{sync::{watch, Mutex}, task::JoinHandle};
use cognia_companion::workspace_access::{CollabServiceConfig, PartitionPurgePhase, PartitionPurgeState, WorkspaceAccessError};
use crate::brain::{BrainConfig, BrainSupervisor};

const METADATA_SERVICE: &str = "com.cognia.person-brains";
// A purge removes the active account, never the generation high-water mark.
const GENERATION_SERVICE: &str = "com.cognia.person-generations";
const QUARANTINE_SERVICE: &str = "com.cognia.person-quarantine";
const CONTENT_KEY_SERVICE: &str = "com.cognia.account-content";

fn default_epoch() -> u64 { 1 }

#[derive(serde::Serialize, serde::Deserialize)]
struct Metadata {
    org: String, user: String, #[serde(default)] data_generation: Option<String>,
    /// Monotonic membership epoch + numeric generation for physical partition keys (ADR-0272 §3.1/Q2).
    #[serde(default = "default_epoch")] membership_epoch: u64,
    #[serde(default = "default_epoch")] numeric_generation: u64,
    #[serde(default)] revoked_generations: Vec<u64>,
    /// ADR-0253 §6: persist intent before admission. A confirmed refusal,
    /// offboarding quarantine, or completed purge releases the marker.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")] purging: bool,
}
fn metadata_for(person: &PersonPartition, service: &str) -> Result<Option<Metadata>, &'static str> {
    let raw = cognia_secrets::secret_store::get(service, &person.local_account_id)
        .map_err(|_| "person_storage_failed")?;
    let metadata = raw.map(|raw| serde_json::from_str::<Metadata>(&raw))
        .transpose().map_err(|_| "person_storage_failed")?;
    if metadata.as_ref().is_some_and(|m| m.org != person.org_id || m.user != person.user_id
        || m.membership_epoch == 0 || m.numeric_generation == 0) {
        return Err("person_partition_identity_mismatch");
    }
    Ok(metadata)
}

fn save_metadata(person: &PersonPartition, service: &str, meta: &Metadata) -> Result<(), &'static str> {
    let raw = serde_json::to_string(meta).map_err(|_| "person_storage_failed")?;
    cognia_secrets::secret_store::set(service, &person.local_account_id, &raw).map_err(|_| "person_storage_failed")
}

fn brain_root(base: &std::path::Path, account: &str) -> Result<std::path::PathBuf, &'static str> {
    if !valid_account(account) { return Err("person_partition_identity_mismatch"); }
    let base = base.canonicalize().map_err(|_| "person_storage_failed")?;
    let root = base.join("persons").join(account);
    if cognia_external_agent::opaque_mount::resolve_confined_subpath(&base, &std::path::Path::new("persons").join(account)).is_err() {
        return Err("person_storage_failed");
    }
    Ok(root)
}

struct Usage {
    in_flight: AtomicUsize,
    last_used_ms: AtomicI64,
    /// When the brain last reported a run of its own (not persisted). A member
    /// agent turn outlives the request that started it, so `in_flight` alone
    /// would let the reaper or an eviction stop the brain mid-turn.
    last_busy_ms: AtomicI64,
}
impl Usage {
    fn last_active_ms(&self) -> i64 {
        self.last_used_ms.load(Ordering::SeqCst).max(self.last_busy_ms.load(Ordering::SeqCst))
    }
}
struct RequestGuard(Arc<Usage>, PersonReceiptScope);
impl PersonRequest for RequestGuard { fn receipt_scope(&self) -> PersonReceiptScope { self.1.clone() } }
impl Drop for RequestGuard {
    fn drop(&mut self) {
        self.0.last_used_ms.store(now_ms(), Ordering::SeqCst);
        self.0.in_flight.fetch_sub(1, Ordering::SeqCst);
    }
}
struct Entry {
    person: PersonPartition,
    usage: Arc<Usage>,
    supervisor: Option<Arc<BrainSupervisor>>,
    task: Option<JoinHandle<()>>,
    persisted_last_used_ms: i64,
    /// Flips to `true` once a stopped brain's process has been joined. Until
    /// then its data directory and socket slot are still its own.
    stopped: Option<watch::Receiver<bool>>,
    /// Set while an operator purge removes this person; nothing starts them.
    purging: Arc<AtomicBool>,
}
impl Entry {
    /// Signal the brain to stop and join it in the background, so no caller
    /// waits for a child process while holding the fleet's lock. The returned
    /// receiver turns `true` when the brain is gone.
    fn begin_stop(&mut self) -> Option<watch::Receiver<bool>> {
        if let Some(supervisor) = self.supervisor.take() { supervisor.shutdown(); }
        if let Some(task) = self.task.take() {
            let (done, stopped) = watch::channel(false);
            let account = self.person.local_account_id.clone();
            tokio::spawn(async move {
                let _ = task.await;
                ws_bridge::disconnect_account(&account);
                let _ = done.send(true);
            });
            self.stopped = Some(stopped);
        }
        self.pending_stop()
    }
    /// The stop still in progress, if any.
    fn pending_stop(&self) -> Option<watch::Receiver<bool>> {
        self.stopped.as_ref().filter(|stopped| !*stopped.borrow()).cloned()
    }
    /// Whether this entry still holds a brain: running, or stopping.
    fn occupies_slot(&self) -> bool { self.task.is_some() || self.pending_stop().is_some() }
}
async fn wait_stopped(stopped: Option<watch::Receiver<bool>>) {
    // A joiner that went away with the runtime has nothing left to wait for.
    if let Some(mut stopped) = stopped { let _ = stopped.wait_for(|done| *done).await; }
}
struct PurgeMarker {
    flag: Arc<AtomicBool>,
    durable: bool,
    supervisor: Option<Arc<BrainSupervisor>>,
}
impl PurgeMarker {
    fn revoke_child(&mut self) {
        if let Some(supervisor) = self.supervisor.take() { supervisor.shutdown(); }
    }
}
impl Drop for PurgeMarker {
    fn drop(&mut self) {
        if self.durable {
            // A cancelled Begin may already have committed at the plane.
            self.revoke_child();
        } else {
            self.flag.store(false, Ordering::SeqCst);
        }
    }
}
#[derive(Debug, PartialEq, Eq)]
enum PurgeAdmission { Recorded, Quarantined }
fn purge_admission_error(error: WorkspaceAccessError) -> &'static str {
    match error {
        WorkspaceAccessError::Upstream { status: 409 } => "person_brain_busy",
        _ => "host_authority_unavailable",
    }
}
/// Keep purge excluded from key creation through installation in the fleet.
struct PreparedPerson {
    _lock: tokio::sync::OwnedMutexGuard<()>,
    config: BrainConfig,
    receipt_scope: PersonReceiptScope,
}
/// What one locked pass of `acquire` decided.
enum Admission { Ready(RequestGuard), Prepare, Wait(watch::Receiver<bool>), Probe(Vec<(String, Arc<Usage>)>) }

pub struct Fleet {
    template: BrainConfig,
    state: SharedState,
    ledger: Arc<cognia_companion::security_store::SecurityStore>,
    entries: Mutex<BTreeMap<String, Entry>>,
    // Snapshots never block an HTTP /healthz reader on lifecycle I/O.
    snapshots: parking_lot::RwLock<BTreeMap<String, PersonBrainStatus>>,
    people: parking_lot::RwLock<BTreeMap<String, PersonPartition>>,
    active_accounts: parking_lot::RwLock<BTreeMap<String, Arc<PersonBrainAuthority>>>,
    data_scopes: parking_lot::RwLock<BTreeMap<String, PersonReceiptScope>>,
    /// An interrupted purge can resume only for the recorded physical generation.
    interrupted_purges: parking_lot::Mutex<Vec<PhysicalPartitionKey>>,
    idle: Duration,
    maximum: usize,
    stopping: AtomicBool,
    person_exec: Arc<dyn cognia_external_agent::exec_backend::ExecBackend>,
    /// Tests stand in for the wired runtime's binding root.
    #[cfg(test)]
    records_root: parking_lot::Mutex<Option<std::path::PathBuf>>,
}
fn now_ms() -> i64 { chrono::Utc::now().timestamp_millis() }
fn standing_person(person: &PersonPartition) -> cognia_companion::host_surface_gate::Person {
    cognia_companion::host_surface_gate::Person { org: person.org_id.clone(), user: person.user_id.clone() }
}
/// How long a departure waits for interrupted work to report its end before
/// it stops what is left.
const DEPARTURE_SETTLE: Duration = Duration::from_secs(10);
/// One admission's total wait for person brains to answer an activity ping.
const ACTIVITY_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// Whether the account's brain says it is running something: its member agent
/// turns hold execution-broker leases, and the count rides each heartbeat pong.
/// A report gone stale reads as not running, so a hung brain is still reaped.
fn reports_runs(local_account_id: &str, now: i64) -> bool {
    ws_bridge::account_activity(local_account_id).and_then(|report| report.fresh_runs(now)).is_some_and(|runs| runs > 0)
}
/// A zero count only rules out turns whose requests ended before the report.
/// Protect unconfirmed requests for three heartbeats, not a hung brain forever.
fn may_be_running(local_account_id: &str, usage: &Usage, now: i64) -> bool {
    let report = ws_bridge::account_activity(local_account_id);
    let last = usage.last_used_ms.load(Ordering::SeqCst);
    report.and_then(|report| report.fresh_runs(now)).is_some_and(|runs| runs > 0)
        || (report.is_none_or(|report| report.reported_at_ms <= last)
            && now.saturating_sub(last) <= 3 * ws_bridge::BRAIN_HEARTBEAT.as_millis() as i64)
}
fn positive_env(name: &str, default: u64) -> Result<u64, String> {
    match std::env::var(name) {
        Ok(value) => value.parse::<u64>().ok().filter(|n| *n > 0).ok_or_else(|| format!("{name} must be a positive integer")),
        Err(std::env::VarError::NotPresent) => Ok(default),
        Err(_) => Err(format!("{name} is not valid Unicode")),
    }
}
fn valid_account(id: &str) -> bool {
    id.len() == 27 && id.starts_with("pb_") && id[3..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
impl Fleet {
    /// Where the spawn path persisted execution records and workspace mounts:
    /// the runtime's binding root (`<data>/.cognia` on the server), not the
    /// brain template's data dir. None means no binding store, so no person
    /// run was ever admitted and only the backend scan can find one.
    fn execution_records_root(&self) -> Option<std::path::PathBuf> {
        #[cfg(test)]
        if let Some(root) = self.records_root.lock().clone() { return Some(root); }
        self.state.runtime.execution_binding_root(&self.state)
    }
    pub fn new(template: BrainConfig, state: SharedState) -> Result<Arc<Self>, String> {
        cognia_external_agent::person_workspace::person_workspace_max_bytes()?;
        Self::with_limits(template, state, Duration::from_secs(positive_env("COGNIA_PERSON_BRAIN_IDLE_SECS", 900)?),
            usize::try_from(positive_env("COGNIA_PERSON_BRAINS_MAX", 8)?).map_err(|_| "person brain cap is too large")?,
            cognia_companion::security_store::security_store().ok_or("person receipt ledger unavailable")?,
            cognia_companion_rpc::headless::headless_services().ok_or("person execution backend unavailable")?.exec.clone())
    }
    fn with_limits(template: BrainConfig, state: SharedState, idle: Duration, maximum: usize,
        ledger: Arc<cognia_companion::security_store::SecurityStore>,
        person_exec: Arc<dyn cognia_external_agent::exec_backend::ExecBackend>) -> Result<Arc<Self>, String> {
        if valid_account(&template.local_account_id) { return Err("operator account uses the reserved person namespace".into()); }
        let mut entries = BTreeMap::new();
        let mut data_scopes = BTreeMap::new();
        let mut interrupted_purges = Vec::new();
        let root = template.data_dir.join("persons");
        if root.exists() {
            for directory in std::fs::read_dir(&root).map_err(|e| e.to_string())? {
                let directory = directory.map_err(|e| e.to_string())?;
                let account = directory.file_name().to_string_lossy().into_owned();
                if !valid_account(&account) { continue; }
                if !directory.file_type().map_err(|e| e.to_string())?.is_dir() { return Err("person partition is not a directory".into()); }
                brain_root(&template.data_dir, &account)?;
                if let Some(value) = cognia_secrets::secret_store::get(METADATA_SERVICE, &account)? {
                    let metadata: Metadata = serde_json::from_str(&value).map_err(|e| e.to_string())?;
                    let person = PersonPartition::new(metadata.org, metadata.user);
                    if person.local_account_id != account { return Err("person partition identity mismatch".into()); }
                    let physical_key = PhysicalPartitionKey {
                        logical_alias: person.local_account_id.clone(),
                        org_id: person.org_id.clone(),
                        user_id: person.user_id.clone(),
                        membership_epoch: metadata.membership_epoch,
                        data_generation: metadata.numeric_generation,
                    };
                    if !metadata.purging {
                        let history = metadata_for(&person, GENERATION_SERVICE)?;
                        if metadata.revoked_generations.contains(&physical_key.data_generation)
                            || history.is_some_and(|m| m.numeric_generation >= physical_key.data_generation) {
                            // Quarantined members may rejoin only on a new generation.
                            continue;
                        }
                        cognia_external_agent::person_workspace::register_person_volume(
                            &account, &person.org_id, physical_key.membership_epoch, physical_key.data_generation)?;
                    }
                    if let Some(generation) = metadata.data_generation {
                        uuid::Uuid::parse_str(&generation).map_err(|_| "invalid person data generation")?;
                        data_scopes.insert(account.clone(), PersonReceiptScope { local_account_id: account.clone(), data_generation: generation });
                    }
                    let last = std::fs::read_to_string(directory.path().join("last-used"))
                        .ok().and_then(|s| s.parse().ok()).unwrap_or(0);
                    let entry = Self::entry(person.clone(), last);
                    if metadata.purging {
                        entry.purging.store(true, Ordering::SeqCst);
                        interrupted_purges.push(physical_key);
                    }
                    entries.insert(account, entry);
                }
            }
        }
        let people = entries.iter().map(|(account, entry)| (account.clone(), entry.person.clone())).collect();
        let fleet = Arc::new(Self { template, state, ledger, entries: Mutex::new(entries), snapshots: Default::default(),
            people: parking_lot::RwLock::new(people), active_accounts: Default::default(), data_scopes: parking_lot::RwLock::new(data_scopes),
            interrupted_purges: parking_lot::Mutex::new(interrupted_purges), idle, maximum, stopping: AtomicBool::new(false), person_exec,
            #[cfg(test)] records_root: Default::default() });
        Ok(fleet)
    }
    fn entry(person: PersonPartition, last: i64) -> Entry {
        Entry { person, usage: Arc::new(Usage { in_flight: AtomicUsize::new(0), last_used_ms: AtomicI64::new(last), last_busy_ms: AtomicI64::new(0) }), supervisor: None, task: None, persisted_last_used_ms: last,
            stopped: None, purging: Arc::new(AtomicBool::new(false)) }
    }
    pub fn start_idle_reaper(self: &Arc<Self>) -> JoinHandle<()> {
        let fleet = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(fleet) = fleet.upgrade() else { break; };
                if fleet.stopping.load(Ordering::SeqCst) { break; }
                fleet.reap().await;
            }
        })
    }
    /// Resolve each recorded intent independently (ADR-0253 §6). A generation
    /// retired before admission enters quarantine. An unconfirmed intent still
    /// blocks startup until the next boot or operator retry.
    pub fn resume_interrupted_purges(self: &Arc<Self>) {
        let pending = std::mem::take(&mut *self.interrupted_purges.lock());
        for key in pending {
            let person = PersonPartition::new(key.org_id, key.user_id);
            let version = (key.membership_epoch, key.data_generation);
            let fleet = Arc::clone(self);
            tokio::spawn(async move {
                if let Err(code) = fleet.purge_generation(&person, Some(version)).await {
                    log::error!("resumed person partition purge failed ({code}): {}", person.local_account_id);
                }
            });
        }
    }
    /// Verify a partition backup restore against owner, revoked generations,
    /// tombstone replay, and key rotation before exposing restored data (ADR-0272 §6).
    pub fn verify_partition_restore(
        &self,
        person: &PersonPartition,
        backup_owner: &str,
        backup_generation: u64,
        tombstones_replayed: bool,
        keys_rotated: bool,
    ) -> Result<u64, &'static str> {
        let mut revoked = metadata_for(person, METADATA_SERVICE)?.map(|m| m.revoked_generations).unwrap_or_default();
        if let Some(history) = metadata_for(person, GENERATION_SERVICE)? {
            revoked.extend(history.revoked_generations);
        }
        validate_backup_restore(
            backup_owner,
            &person.user_id,
            backup_generation,
            &revoked,
            tombstones_replayed,
            keys_rotated,
        )
    }

    async fn reserve_purge(
        &self,
        person: &PersonPartition,
        check: impl AsyncFnOnce() -> Result<(), &'static str>,
    ) -> Result<PurgeMarker, &'static str> {
        let marker = {
            let mut entries = self.entries.lock().await;
            if entries.get(&person.local_account_id).is_some_and(|entry|
                entry.usage.in_flight.load(Ordering::SeqCst) != 0
                    || (!entry.purging.load(Ordering::SeqCst) && reports_runs(&person.local_account_id, now_ms()))) {
                return Err("person_brain_busy");
            }
            let entry = entries.entry(person.local_account_id.clone()).or_insert_with(|| Self::entry(person.clone(), 0));
            let durable = entry.purging.swap(true, Ordering::SeqCst);
            let marker = PurgeMarker { flag: entry.purging.clone(), durable, supervisor: entry.supervisor.clone() };
            if durable {
                let stopped = self.stop_entry(entry);
                drop(entries);
                wait_stopped(stopped).await;
                return Ok(marker);
            }
            if entry.task.is_none() {
                return Ok(marker);
            }
            marker
        };
        // Check can reject a known reservation before we write durable intent.
        // Begin still decides admission under the plane's standing fence.
        check().await?;
        if reports_runs(&person.local_account_id, now_ms()) {
            return Err("person_brain_busy");
        }
        Ok(marker)
    }

    async fn admit_purge(
        &self,
        person: &PersonPartition,
        marker: &mut PurgeMarker,
        begin: impl AsyncFnOnce((u64, u64), PartitionPurgePhase) -> Result<PartitionPurgeState, WorkspaceAccessError>,
    ) -> Result<PurgeAdmission, &'static str> {
        let mut meta = metadata_for(person, METADATA_SERVICE)?.ok_or("host_data_unpartitioned")?;
        let version = (meta.membership_epoch, meta.numeric_generation);
        let fresh = !meta.purging;
        if fresh {
            if meta.revoked_generations.contains(&meta.numeric_generation)
                || metadata_for(person, GENERATION_SERVICE)?
                    .is_some_and(|past| past.numeric_generation >= meta.numeric_generation)
            {
                return Err("host_data_unpartitioned");
            }
            // Persist intent before Begin can commit. Keep the generation intact
            // until admission, so an explicit refusal can restore the same account.
            meta.purging = true;
            save_metadata(person, METADATA_SERVICE, &meta)?;
        }
        marker.durable = true;
        let phase = if fresh { PartitionPurgePhase::Begin } else { PartitionPurgePhase::Resume };
        match begin(version, phase).await {
            Ok(PartitionPurgeState::Purging | PartitionPurgeState::Purged) => {
                marker.revoke_child();
                self.record_purge(person).map(|()| PurgeAdmission::Recorded)
            }
            Ok(PartitionPurgeState::Quarantined) if !fresh && !meta.revoked_generations.contains(&meta.numeric_generation) => {
                self.retain_generation(person, meta)?;
                marker.durable = false;
                Ok(PurgeAdmission::Quarantined)
            }
            Ok(_) => Err("host_authority_unavailable"),
            Err(error) => {
                if fresh && matches!(error, WorkspaceAccessError::Upstream { status: 400 | 401 | 403 | 404 | 409 | 422 }) {
                    meta.purging = false;
                    save_metadata(person, METADATA_SERVICE, &meta)?;
                    marker.durable = false;
                }
                Err(purge_admission_error(error))
            }
        }
    }

    /// Record the purge durably before anything is removed.
    fn record_purge(&self, person: &PersonPartition) -> Result<(), &'static str> {
        let root = brain_root(&self.template.data_dir, &person.local_account_id)?;
        std::fs::create_dir_all(&root).map_err(|_| "person_storage_failed")?;
        let data_generation = self.data_scopes.read().get(&person.local_account_id).map(|scope| scope.data_generation.clone());
        let existing = metadata_for(person, METADATA_SERVICE)?.or(metadata_for(person, GENERATION_SERVICE)?);
        let membership_epoch = existing.as_ref().map_or(1, |m| m.membership_epoch);
        let numeric_generation = existing.as_ref().map_or(1, |m| m.numeric_generation);
        let mut revoked_generations = existing.map_or_else(Vec::new, |m| m.revoked_generations);
        if !revoked_generations.contains(&numeric_generation) {
            revoked_generations.push(numeric_generation);
        }
        let metadata = Metadata {
            org: person.org_id.clone(), user: person.user_id.clone(), data_generation,
            membership_epoch, numeric_generation, revoked_generations, purging: true,
        };
        save_metadata(person, METADATA_SERVICE, &metadata)?;
        cognia_external_agent::person_workspace::unregister_person_volume(
            &person.local_account_id, membership_epoch, numeric_generation);
        Ok(())
    }

    // One encrypted history record survives deletion of the logical account.
    // A quarantined key is accessible only to the recovery service.
    fn quarantine(&self, person: &PersonPartition) -> Result<(), &'static str> {
        let Some(meta) = metadata_for(person, METADATA_SERVICE)? else { return Ok(()); };
        if meta.purging || meta.revoked_generations.contains(&meta.numeric_generation) { return Ok(()); }
        self.retain_generation(person, meta)
    }

    fn retain_generation(&self, person: &PersonPartition, mut meta: Metadata) -> Result<(), &'static str> {
        use cognia_secrets::secret_store::{apply_batch, SecretMutation::{Delete, Set}};
        if metadata_for(person, GENERATION_SERVICE)?.is_some_and(|past| past.numeric_generation >= meta.numeric_generation) {
            return Err("host_data_unpartitioned");
        }
        let account = &person.local_account_id;
        let id = person.physical_key(meta.membership_epoch, meta.numeric_generation).envelope_key_name();
        let key = cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE, account)
            .map_err(|_| "person_storage_failed")?.ok_or("person_storage_failed")?;
        let state = cognia_companion::person_partition::PartitionLifecycleState::enter_offboarding_quarantine(now_ms());
        let retained = serde_json::json!({"state":state,"key":key}).to_string();
        meta.purging = false;
        meta.revoked_generations.push(meta.numeric_generation);
        let retired = serde_json::to_string(&meta).map_err(|_| "person_storage_failed")?;
        apply_batch(&[
            Set { service: QUARANTINE_SERVICE, account: &id, value: &retained },
            Set { service: GENERATION_SERVICE, account, value: &retired },
            Set { service: METADATA_SERVICE, account, value: &retired },
            Delete { service: CONTENT_KEY_SERVICE, account },
        ]).map_err(|_| "person_storage_failed")?;
        cognia_external_agent::person_workspace::unregister_person_volume(
            &person.local_account_id, meta.membership_epoch, meta.numeric_generation);
        self.data_scopes.write().remove(&person.local_account_id);
        Ok(())
    }

    fn snapshot(entry: &Entry) -> PersonBrainStatus {
        let status = entry.supervisor.as_ref().map(|sup| sup.status());
        PersonBrainStatus {
            local_account_id: entry.person.local_account_id.clone(),
            last_used_ms: entry.usage.last_used_ms.load(Ordering::SeqCst),
            running: status.as_ref().is_some_and(|s| s.running),
            parked: status.as_ref().is_some_and(|s| s.parked),
            restart_count: status.as_ref().map_or(0, |s| s.restart_count),
            ready: status.as_ref().is_some_and(|s| s.ready),
            in_flight: entry.usage.in_flight.load(Ordering::SeqCst),
            rss_bytes: status.map_or(0, |s| s.rss_bytes),
        }
    }
    fn refresh(&self, entries: &BTreeMap<String, Entry>) {
        *self.snapshots.write() = entries.iter()
            .map(|(account, entry)| (account.clone(), Self::snapshot(entry))).collect();
    }
    /// Revoke the brain's bridge authority now and begin stopping it; await
    /// the result with [`wait_stopped`] after releasing the lock.
    fn stop_entry(&self, entry: &mut Entry) -> Option<watch::Receiver<bool>> {
        if let Some(authority) = self.active_accounts.write().remove(&entry.person.local_account_id) { authority.stop(); }
        let stopped = entry.begin_stop();
        self.snapshots.write().insert(entry.person.local_account_id.clone(), Self::snapshot(entry));
        stopped
    }

    fn persist_usage(&self, entry: &mut Entry) {
        let last = entry.usage.last_used_ms.load(Ordering::SeqCst);
        if last == entry.persisted_last_used_ms { return; }
        let path = self.template.data_dir.join("persons").join(&entry.person.local_account_id).join("last-used");
        match std::fs::write(path, last.to_string()) {
            Ok(()) => entry.persisted_last_used_ms = last,
            Err(error) => log::warn!("person last-use persistence failed: {error}"),
        }
    }

    async fn reap(&self) {
        let stopping: Vec<_> = {
            let mut entries = self.entries.lock().await;
            let mut stopping = Vec::new();
            for entry in entries.values_mut() {
                self.persist_usage(entry);
                let now = now_ms();
                if entry.task.is_some() && may_be_running(&entry.person.local_account_id, &entry.usage, now) {
                    // Idle time counts from the end of the brain's last run.
                    if reports_runs(&entry.person.local_account_id, now) { entry.usage.last_busy_ms.store(now, Ordering::SeqCst); }
                    continue;
                }
                if entry.task.is_some() && entry.usage.in_flight.load(Ordering::SeqCst) == 0
                    && now.saturating_sub(entry.usage.last_active_ms()) as u128 >= self.idle.as_millis() { stopping.push(self.stop_entry(entry)); }
            }
            self.refresh(&entries);
            stopping
        };
        for stopped in stopping { wait_stopped(stopped).await; }
    }
    pub async fn shutdown(&self) {
        self.shutdown_until(tokio::time::Instant::now() + Duration::from_secs(30)).await;
    }
    pub async fn shutdown_until(&self, drain_deadline: tokio::time::Instant) {
        self.stopping.store(true, Ordering::SeqCst);
        let mut entries = self.entries.lock().await;
        // Server drain precedes this call. Remaining requests are allowed to
        // finish before their children are stopped.
        loop {
            if entries.values().all(|entry| entry.usage.in_flight.load(Ordering::SeqCst) == 0) { break; }
            if tokio::time::Instant::now() >= drain_deadline {
                log::warn!("person requests exceeded the drain deadline");
                break;
            }
            drop(entries);
            tokio::time::sleep(Duration::from_millis(25)).await;
            entries = self.entries.lock().await;
        }
        let mut stopping = Vec::new();
        for entry in entries.values_mut() { self.persist_usage(entry); stopping.push(self.stop_entry(entry)); }
        self.refresh(&entries);
        drop(entries);
        for stopped in stopping { wait_stopped(stopped).await; }
    }

    // Serialize key creation with other starts and purge of this account.
    // The lock travels with the blocking task, even if its caller is cancelled.
    async fn prepare_person(&self, person: &PersonPartition) -> Result<Option<PreparedPerson>, &'static str> {
        let lock = cognia_companion::host_surface_gate::person_execution_lock(&person.local_account_id).lock_owned().await;
        {
            let entries = self.entries.lock().await;
            if let Some(entry) = entries.get(&person.local_account_id) {
                if entry.purging.load(Ordering::SeqCst) { return Err("person_purging"); }
                // Another request may have finished this same start while we waited.
                if entry.occupies_slot() { return Ok(None); }
            }
            if self.stopping.load(Ordering::SeqCst) { return Err("person_brain_stopping"); }
            if let Some(code) = cognia_companion::standing::authority().revocation(&standing_person(person)) { return Err(code); }
        }
        let mut config = self.template.clone();
        let existing_scope = self.data_scopes.read().get(&person.local_account_id).cloned();
        let person = person.clone();
        tokio::task::spawn_blocking(move || {
            let base = brain_root(&config.data_dir, &person.local_account_id)?;
            let existing = metadata_for(&person, METADATA_SERVICE)?;
            if existing.as_ref().is_some_and(|m| m.purging) { return Err("person_purging"); }
            let history = metadata_for(&person, GENERATION_SERVICE)?;
            let previous = existing.as_ref().or(history.as_ref());
            let mut revoked_generations = previous.map(|m| m.revoked_generations.clone()).unwrap_or_default();
            if let Some(history) = &history {
                for generation in &history.revoked_generations {
                    if !revoked_generations.contains(generation) { revoked_generations.push(*generation); }
                }
            }
            let key_existed = cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE, &person.local_account_id)
                .map_err(|_| "person_storage_failed")?.is_some();
            let reuse = existing.as_ref().is_some_and(|meta| key_existed
                && !revoked_generations.contains(&meta.numeric_generation)
                && history.as_ref().is_none_or(|old| old.numeric_generation < meta.numeric_generation));
            let (membership_epoch, numeric_generation) = match previous {
                Some(prev) if reuse => (prev.membership_epoch, prev.numeric_generation),
                Some(prev) => (
                    prev.membership_epoch.max(history.as_ref().map_or(0, |m| m.membership_epoch))
                        .checked_add(1).ok_or("person_storage_failed")?,
                    prev.numeric_generation.max(revoked_generations.iter().copied().max().unwrap_or(0))
                        .checked_add(1).ok_or("person_storage_failed")?,
                ),
                None => (1, 1),
            };
            let root = cognia_external_agent::opaque_mount::resolve_confined_subpath(
                &config.data_dir, &std::path::Path::new("persons").join(&person.local_account_id)
                    .join(format!("ep{membership_epoch}_gen{numeric_generation}")))
                .map_err(|_| "person_storage_failed")?;
            if !root.starts_with(&base) { return Err("person_storage_failed"); }
            if cognia_core::deployment::deployment_mode() == cognia_core::deployment::DeploymentMode::MultiTenant {
                crate::brain::verify_person_data_disk(&root)?;
            }
            std::fs::create_dir_all(&root).map_err(|_| "person_storage_failed")?;
            if key_existed && !reuse && previous.is_some() {
                cognia_secrets::secret_store::delete(CONTENT_KEY_SERVICE, &person.local_account_id).map_err(|_| "person_storage_failed")?;
            }
            let key = cognia_companion_rpc::headless::get_or_create_account_content_key(&person.local_account_id).map_err(|_| "person_storage_failed")?;
            let receipt_scope = if reuse { existing_scope } else { None }
                .unwrap_or_else(|| PersonReceiptScope { local_account_id: person.local_account_id.clone(), data_generation: uuid::Uuid::new_v4().to_string() });
            let metadata = serde_json::to_string(&Metadata {
                org: person.org_id.clone(),
                user: person.user_id.clone(),
                data_generation: Some(receipt_scope.data_generation.clone()),
                membership_epoch,
                numeric_generation,
                revoked_generations,
                purging: false,
            }).map_err(|_| "person_storage_failed")?;
            cognia_secrets::secret_store::set(METADATA_SERVICE, &person.local_account_id, &metadata).map_err(|_| "person_storage_failed")?;
            cognia_external_agent::person_workspace::register_person_volume(
                &person.local_account_id, &person.org_id, membership_epoch, numeric_generation)?;
            config.local_account_id = person.local_account_id.clone(); config.account_content_key = key; config.data_dir = root;
            Ok(Some(PreparedPerson { _lock: lock, config, receipt_scope }))
        }).await.map_err(|_| "person_storage_failed")?
    }

    /// One pass of `acquire` under the fleet lock. It never waits: a brain
    /// that must stop first is signalled here and awaited by the caller with
    /// the lock released, after which the pass runs again on fresh state.
    fn admit_locked(&self, entries: &mut BTreeMap<String, Entry>, person: &PersonPartition,
        prepared: &mut Option<PreparedPerson>) -> Result<Admission, &'static str> {
        // ADR-0253 §3: under the fleet lock, so a revocation's brain stop
        // cannot be overtaken by an admission that looked before it.
        if let Some(code) = cognia_companion::standing::authority().revocation(&standing_person(person)) { return Err(code); }
        if let Some(entry) = entries.get(&person.local_account_id) {
            if entry.purging.load(Ordering::SeqCst) { return Err("person_purging"); }
            // The person's previous brain is still going; its data is in use.
            if let Some(stopped) = entry.pending_stop() { return Ok(Admission::Wait(stopped)); }
        }
        let running = entries.get(&person.local_account_id).is_some_and(|entry| entry.task.is_some()
            && entry.supervisor.as_ref().is_some_and(|sup| !sup.is_stopping()));
        if !running {
            if let Some(entry) = entries.get_mut(&person.local_account_id) {
                if entry.task.is_some() {
                    if let Some(stopped) = self.stop_entry(entry) { return Ok(Admission::Wait(stopped)); }
                }
            }
            if entries.values().filter(|entry| entry.occupies_slot()).count() >= self.maximum {
                let now = now_ms();
                let oldest = entries.iter().filter(|(key, entry)| entry.task.is_some() && entry.usage.in_flight.load(Ordering::SeqCst) == 0
                        && !may_be_running(key, &entry.usage, now))
                    .min_by_key(|(_, entry)| entry.usage.last_active_ms()).map(|(key, _)| key.clone());
                // A brain that is already stopping frees its slot soon.
                let stopped = match oldest {
                    Some(oldest) => self.stop_entry(entries.get_mut(&oldest).expect("selected entry")),
                    None => entries.values().find_map(Entry::pending_stop),
                };
                if let Some(stopped) = stopped { return Ok(Admission::Wait(stopped)); }
                let unconfirmed: Vec<_> = entries.iter().filter(|(key, entry)| entry.task.is_some() && entry.usage.in_flight.load(Ordering::SeqCst) == 0
                        && may_be_running(key, &entry.usage, now) && !reports_runs(key, now))
                    .map(|(key, entry)| (key.clone(), entry.usage.clone())).collect();
                return if unconfirmed.is_empty() { Err("person_brain_capacity") } else { Ok(Admission::Probe(unconfirmed)) };
            }
            let Some(PreparedPerson { _lock, config, receipt_scope }) = prepared.take() else {
                return Ok(Admission::Prepare);
            };
            self.data_scopes.write().insert(person.local_account_id.clone(), receipt_scope);
            let supervisor = BrainSupervisor::new_person(config, self.state.clone());
            self.people.write().insert(person.local_account_id.clone(), person.clone());
            self.active_accounts.write().insert(person.local_account_id.clone(), supervisor.person_authority().expect("person supervisor authority"));
            let task = supervisor.start();
            let entry = entries.entry(person.local_account_id.clone()).or_insert_with(|| Self::entry(person.clone(), now_ms()));
            entry.supervisor = Some(supervisor); entry.task = Some(task); entry.stopped = None;
            entry.persisted_last_used_ms = 0;
        }
        let entry = entries.get(&person.local_account_id).expect("started entry");
        entry.usage.in_flight.fetch_add(1, Ordering::SeqCst);
        entry.usage.last_used_ms.store(now_ms(), Ordering::SeqCst);
        let guard = RequestGuard(entry.usage.clone(), self.data_scopes.read().get(&person.local_account_id).expect("persisted person data generation").clone());
        self.snapshots.write().insert(person.local_account_id.clone(), Self::snapshot(entry));
        Ok(Admission::Ready(guard))
    }
}

#[cognia_companion::person_partition::async_trait]
impl PersonBrainFleet for Fleet {
    async fn acquire(&self, person: &PersonPartition) -> Result<Box<dyn PersonRequest>, &'static str> {
        if self.stopping.load(Ordering::SeqCst) { return Err("person_brain_stopping"); }
        // A brain runs only for a member (ADR-0253 §3); its own requests are
        // then exempt, because a negative change stops it.
        cognia_companion::standing::authority().admit(&standing_person(person)).await?;
        let mut probed = false;
        let mut prepared = None;
        let guard = loop {
            let admission = {
                let mut entries = self.entries.lock().await;
                if self.stopping.load(Ordering::SeqCst) { return Err("person_brain_stopping"); }
                self.admit_locked(&mut entries, person, &mut prepared)?
            };
            match admission {
                Admission::Ready(guard) => break guard,
                Admission::Prepare => {
                    prepared = self.prepare_person(person).await?;
                    // The physical generation is known only after preparation.
                    // Bind it at the plane before launching Node or publishing data.
                    if prepared.is_some() {
                        cognia_companion::standing::authority().actions(&standing_person(person), None,
                            cognia_companion::standing::Freshness::Fresh).await.map_err(|error| error.code)?;
                    }
                }
                Admission::Wait(stopped) => wait_stopped(Some(stopped)).await,
                Admission::Probe(accounts) => {
                    if probed { return Err("person_brain_capacity"); }
                    probed = true;
                    let deadline = tokio::time::Instant::now() + ACTIVITY_PROBE_TIMEOUT;
                    for (account, _) in &accounts { ws_bridge::request_account_activity(account); }
                    loop {
                        if self.stopping.load(Ordering::SeqCst) { return Err("person_brain_stopping"); }
                        if accounts.iter().all(|(account, usage)| ws_bridge::account_activity(account)
                            .is_some_and(|report| report.reported_at_ms > usage.last_used_ms.load(Ordering::SeqCst))) { break; }
                        if tokio::time::Instant::now() >= deadline { break; }
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                }
            }
        };
        let deadline = tokio::time::Instant::now() + self.template.ready_timeout;
        loop {
            if ws_bridge::connected_person_runtime_health(&person.local_account_id)
                .is_some_and(|health| health.required_ready()) { return Ok(Box::new(guard)); }
            if self.stopping.load(Ordering::SeqCst) { return Err("person_brain_stopping"); }
            if tokio::time::Instant::now() >= deadline { return Err("person_brain_starting"); }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    fn accepts_bridge(&self, local_account_id: &str, generation: &str) -> bool {
        self.bridge_authority(local_account_id).is_some_and(|active| active.accepts(generation))
    }
    fn bridge_authority(&self, local_account_id: &str) -> Option<Arc<PersonBrainAuthority>> {
        // Keep the active generation valid until its requests have drained.
        self.active_accounts.read().get(local_account_id).cloned()
    }
    fn receipt_scope(&self, local_account_id: &str) -> Option<PersonReceiptScope> { self.data_scopes.read().get(local_account_id).cloned() }
    fn person(&self, local_account_id: &str) -> Option<PersonPartition> {
        self.people.read().get(local_account_id).cloned()
    }
    fn org_people(&self, org: &str) -> Vec<String> {
        self.people.read().values().filter(|person| person.org_id == org).map(|person| person.user_id.clone()).collect()
    }
    fn statuses(&self) -> Vec<PersonBrainStatus> { self.snapshots.read().values().cloned().collect() }
    async fn list(&self) -> Result<serde_json::Value, String> {
        let people: Vec<_> = self.entries.lock().await.values()
            .map(|entry| (entry.person.clone(), Self::snapshot(entry))).collect();
        // A cache miss may call the collaboration plane. Limit those calls
        // independently of the historical roster and preserve account order.
        const STANDING_CONCURRENCY: usize = 8;
        let mut checks = tokio::task::JoinSet::new();
        let mut list = Vec::with_capacity(people.len());
        let mut people = people.into_iter();
        loop {
            while checks.len() < STANDING_CONCURRENCY {
                let Some((person, status)) = people.next() else { break; };
                let index = list.len();
                list.push(serde_json::to_value(status).map_err(|e| e.to_string())?);
                checks.spawn(async move {
                    let standing = match cognia_companion::standing::authority()
                        .actions(&standing_person(&person), None, cognia_companion::standing::Freshness::Cached).await {
                        Ok(_) => "member",
                        Err(refusal) if refusal.code == "person_not_member" => "not-member",
                        Err(refusal) if refusal.code == "org_suspended" => "org-suspended",
                        Err(_) => "unresolved",
                    };
                    (index, standing)
                });
            }
            let Some(check) = checks.join_next().await else { break; };
            let (index, standing) = check.map_err(|error| error.to_string())?;
            list[index]["standing"] = standing.into();
        }
        Ok(serde_json::json!({ "persons": list }))
    }
    async fn purge(&self, person: &PersonPartition) -> Result<(), &'static str> {
        self.purge_generation(person, None).await
    }
}

impl Fleet {
    async fn purge_generation(&self, person: &PersonPartition, resume: Option<(u64, u64)>) -> Result<(), &'static str> {
        use cognia_core::deployment::{deployment_mode, DeploymentMode};
        let plane = if deployment_mode() == DeploymentMode::MultiTenant {
            Some(CollabServiceConfig::from_env().ok_or("host_authority_unavailable")?)
        } else {
            None
        };
        let _person_execution = cognia_companion::host_surface_gate::person_execution_lock(&person.local_account_id).lock_owned().await;
        if let Some(version) = resume {
            if !metadata_for(person, METADATA_SERVICE)?.is_some_and(|meta|
                meta.purging && (meta.membership_epoch, meta.numeric_generation) == version)
            {
                return Ok(());
            }
        }
        let mut marker = self.reserve_purge(person, async || {
            if let Some(config) = &plane {
                let meta = metadata_for(person, METADATA_SERVICE)?.ok_or("host_data_unpartitioned")?;
                config.purge_partition(person, (meta.membership_epoch, meta.numeric_generation), PartitionPurgePhase::Check)
                    .await.map_err(purge_admission_error)?;
            }
            Ok(())
        }).await?;
        let recorded = if let Some(config) = &plane {
            self.admit_purge(person, &mut marker, async |version, phase| {
                config.purge_partition(person, version, phase).await
            }).await
        } else {
            marker.revoke_child();
            let result = self.record_purge(person).map(|()| PurgeAdmission::Recorded);
            marker.durable = result.is_ok();
            result
        };
        if marker.durable {
            marker.revoke_child();
            let stopped = {
                let mut entries = self.entries.lock().await;
                let entry = entries.get_mut(&person.local_account_id).expect("the purge holds the person's execution lock");
                self.stop_entry(entry)
            };
            wait_stopped(stopped).await;
        }
        let result = match recorded {
            Ok(PurgeAdmission::Recorded) => self.purge_stopped(person, plane.as_ref()).await,
            Ok(PurgeAdmission::Quarantined) if resume.is_some() => {
                log::info!("offboarded partition quarantined before purge admission: {}", person.local_account_id);
                return Ok(());
            }
            Ok(PurgeAdmission::Quarantined) => Err("host_data_unpartitioned"),
            Err(code) => Err(code),
        };
        let mut entries = self.entries.lock().await;
        if result.is_ok() {
            entries.remove(&person.local_account_id);
            self.people.write().remove(&person.local_account_id);
            self.data_scopes.write().remove(&person.local_account_id);
        } else if !marker.durable && entries.get(&person.local_account_id).is_some_and(|entry| entry.task.is_none() && entry.stopped.is_none()
            && !self.people.read().contains_key(&person.local_account_id)) {
            // A placeholder for a person the fleet never knew, whose purge
            // was never recorded. A recorded one keeps refusing the person.
            entries.remove(&person.local_account_id);
        }
        drop(marker);
        self.refresh(&entries);
        drop(entries);
        let root = result?;
        // Keep the intent and its boot discovery directory through the last
        // cancellable wait. The execution lock still excludes key creation.
        cognia_secrets::secret_store::delete(METADATA_SERVICE, &person.local_account_id).map_err(|_| "person_storage_failed")?;
        if plane.is_none() {
            match std::fs::remove_dir(root) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::DirectoryNotEmpty => (),
                Err(error) => log::warn!("could not remove empty partition directory after purge: {}", error.kind()),
            }
        }
        if resume.is_some() {
            log::info!("resumed person partition purge finished: {}", person.local_account_id);
        }
        cognia_companion::audit::record_async("person_partition_purge", "local-operator", "service", "allow",
            serde_json::json!({ "accountId": person.local_account_id })).await;
        Ok(())
    }
}

/// ADR-0253 §3: what this Host does when a member's standing ends.
#[cognia_companion::person_partition::async_trait]
impl cognia_companion::standing::DepartureEnforcer for Fleet {
    fn active_people(&self) -> Vec<cognia_companion::host_surface_gate::Person> {
        let running: Vec<String> = self.snapshots.read().values().filter(|status| status.running).map(|status| status.local_account_id.clone()).collect();
        let people = self.people.read();
        let mut active: Vec<_> = running.iter().filter_map(|account| people.get(account)).map(standing_person).collect();
        active.extend(cognia_companion::host_surface_gate::person_execution_lease_people().iter().map(standing_person));
        active
    }
    async fn depart(&self, person: &cognia_companion::host_surface_gate::Person, code: &'static str) {
        self.depart_person(&person.partition(), code).await;
    }
    async fn workspace_removed(&self, person: &cognia_companion::host_surface_gate::Person,
        workspace: &str) -> Result<(), &'static str> {
        let records = self.execution_records_root().ok_or("execution_binding_store_unavailable")?;
        let stopped = cognia_companion::host_surface_gate::stop_workspace_executions(&records, self.person_exec.as_ref(),
            &person.org, &person.user, workspace, DEPARTURE_SETTLE).await.inspect_err(|code|
                log::warn!("workspace departure left runs for {}: {code}", person.user))?;
        for id in stopped {
            cognia_companion::audit::record_async("person_run_revoked", "standing-authority", "service", "deny",
                serde_json::json!({"orgId":person.org,"userId":person.user,"workspaceId":workspace,"agentId":id,
                    "kind":"sandboxed","code":cognia_companion::standing::REVOKED_DURING_RUN})).await;
        }
        Ok(())
    }
    async fn active_workspaces(&self) -> cognia_companion::standing::WorkspaceInventory {
        let Some(records) = self.execution_records_root() else { return Default::default() };
        cognia_companion::host_surface_gate::active_workspace_placements(&records, self.person_exec.as_ref()).await
    }
}

impl Fleet {
    /// Stop everything this Host runs for `person` and keep their data: their
    /// tool-less turns end as `revoked_during_run`, their sandboxed runs are
    /// stopped by their watchdogs (woken by the revocation) or here after
    /// [`DEPARTURE_SETTLE`], then their brain stops. Nothing restarts it: brain
    /// start asks standing.
    pub(crate) async fn depart_person(&self, person: &PersonPartition, code: &'static str) {
        use cognia_companion::standing::REVOKED_DURING_RUN;
        let services = cognia_companion_rpc::headless::headless_services();
        let mut chats = Vec::new();
        if let Some(services) = &services {
            let live: std::collections::HashSet<String> = services.sidecar.live_session_ids().into_iter().collect();
            for session in cognia_companion::person_chat::PERSON_SESSIONS.sessions_of(&person.local_account_id) {
                if !live.contains(&session) { continue; }
                cognia_companion::person_chat::mark_turn_revoked(&session, REVOKED_DURING_RUN);
                if let Err(error) = cognia_sidecar::commands::claude_interrupt_impl(&services.sidecar, session.clone()).await {
                    log::warn!("departure could not interrupt a member turn: {error}");
                }
                cognia_companion::audit::record_async("person_run_revoked", &format!("brain-{}", person.local_account_id), "person-brain", "deny",
                    serde_json::json!({"accountId":person.local_account_id,"sessionId":session,"kind":"tool-less","code":REVOKED_DURING_RUN,"standing":code})).await;
                chats.push(session);
            }
        }
        let deadline = tokio::time::Instant::now() + DEPARTURE_SETTLE;
        let leased = || cognia_companion::host_surface_gate::person_execution_lease_people().contains(person);
        while leased() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let runs = cognia_companion::host_surface_gate::person_stop_execution(self.execution_records_root().as_deref(), person,
            self.person_exec.as_ref(), DEPARTURE_SETTLE).await;
        if let Err(code) = runs { log::warn!("departure could not stop every run of {}: {code}", person.local_account_id); }
        // Let the brain write what the interrupted work ended with.
        let still_live = |chats: &[String]| services.as_ref().is_some_and(|services| {
            let live = services.sidecar.live_session_ids();
            chats.iter().any(|session| live.contains(session))
        });
        while (still_live(&chats) || reports_runs(&person.local_account_id, now_ms())) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let live = services.as_ref().map(|services| services.sidecar.live_session_ids()).unwrap_or_default();
        for session in chats.iter().filter(|session| !live.contains(session)) {
            cognia_companion::person_chat::forget_turn_revoked(session);
        }
        self.stop_person(person).await;
        if code == "person_not_member" {
            let _lock = cognia_companion::host_surface_gate::person_execution_lock(&person.local_account_id).lock_owned().await;
            if cognia_companion::standing::authority().partition_revocation(person) == Some("person_not_member") {
                if let Err(error) = self.quarantine(person) {
                    log::error!("person partition quarantine failed: {error}");
                }
            }
        }
        cognia_companion::audit::record_async("person_standing_departure", "standing-authority", "service", "deny",
            serde_json::json!({"accountId":person.local_account_id,"code":code,"turns":chats.len(),"runs":runs.unwrap_or(0)})).await;
    }

    /// Stop `person`'s brain, keeping their partition. Only while they are
    /// still revoked: a lookup since the departure began may have found them a
    /// member again, and their new brain is then theirs to keep. Checked under
    /// the fleet lock, as admission is.
    async fn stop_person(&self, person: &PersonPartition) {
        let stopped = {
            let mut entries = self.entries.lock().await;
            if cognia_companion::standing::authority().partition_revocation(person).is_none() { return; }
            let stopped = entries.get_mut(&person.local_account_id).and_then(|entry| {
                self.persist_usage(entry);
                self.stop_entry(entry)
            });
            self.refresh(&entries);
            stopped
        };
        wait_stopped(stopped).await;
    }

    /// The purge's data removal, with the person's brain already stopped and
    /// their purge marker set.
    async fn purge_stopped(&self, person: &PersonPartition, plane: Option<&CollabServiceConfig>) -> Result<std::path::PathBuf, &'static str> {
        let records = self.execution_records_root();
        let stopped = cognia_companion::host_surface_gate::person_stop_execution(records.as_deref(), person,
            self.person_exec.as_ref(), Duration::from_secs(10)).await.map_err(|code| {
                cognia_companion::audit::record("person_execution_purge", "local-operator", "service", "deny",
                    serde_json::json!({"accountId":person.local_account_id,"code":code}));
                code
            })?;
        let policy = cognia_external_agent::presets::SpawnPolicy::from_env(&self.template.data_dir);
        let meta = metadata_for(person, METADATA_SERVICE)?.filter(|m| m.purging).ok_or("person_purging")?;
        let version = (meta.membership_epoch, meta.numeric_generation);
        save_metadata(person, GENERATION_SERVICE, &meta)?;
        cognia_external_agent::person_workspace::person_workspace_remove_generation(
            &policy, &person.local_account_id, &person.org_id, meta.membership_epoch, meta.numeric_generation)
            .map_err(|_| "person_storage_failed")?;
        if let Some(records) = &records {
            cognia_companion::host_surface_gate::person_remove_execution_records(records, person)?;
        }
        cognia_companion::audit::record_async("person_execution_purge", "local-operator", "service", "allow",
            serde_json::json!({"accountId":person.local_account_id,"stoppedRuns":stopped})).await;
        self.ledger.purge_person_receipts(&person.local_account_id).map_err(|_| "person_storage_failed")?;
        // ADR-0253 §6: what the Host keeps about the person outside the data
        // root goes too. Each step is idempotent, so a resumed purge repeats it.
        cognia_companion::person_chat::PERSON_SESSIONS.forget_person(&person.local_account_id)?;
        cognia_companion::org_policy::person_forget_usage(&person.org_id, &person.user_id).map_err(|error| {
            log::error!("person usage could not be removed: {error}");
            "person_storage_failed"
        })?;
        let redacted = self.state.event_bus.forget_partition(&person.local_account_id);
        cognia_companion::audit::record_async("person_partition_forget", "local-operator", "service", "allow",
            serde_json::json!({"accountId":person.local_account_id,"redactedFrames":redacted})).await;
        // Destroy the DEK before removing any data; a partially failed purge
        // remains inaccessible and may be retried idempotently.
        cognia_secrets::secret_store::delete(CONTENT_KEY_SERVICE, &person.local_account_id).map_err(|_| "person_storage_failed")?;
        self.state.push_tokens.forget_account(&person.local_account_id);
        let root = brain_root(&self.template.data_dir, &person.local_account_id)?;
        let generation = root.join(format!("ep{}_gen{}", meta.membership_epoch, meta.numeric_generation));
        if plane.is_some() {
            // Never remove the mounted directory or walk the logical alias.
            // A missing or replaced disk leaves the durable purge pending.
            crate::brain::verify_person_data_disk(&generation)?;
            empty_generation(&generation).map_err(|_| "person_storage_failed")?;
        } else if generation.try_exists().map_err(|_| "person_storage_failed")? {
            std::fs::remove_dir_all(generation).map_err(|_| "person_storage_failed")?;
        }
        // Preserve any independently quarantined generations. A first-generation
        // legacy account may contain its data directly under the alias.
        if version == (1, 1) && plane.is_none() {
            empty_generation(&root).map_err(|_| "person_storage_failed")?;
        }
        if let Some(config) = plane {
            config
                .purge_partition(person, version, PartitionPurgePhase::Complete)
                .await
                .map_err(|_| "host_authority_unavailable")?;
        }
        Ok(root)
    }
}

fn empty_generation(root: &std::path::Path) -> std::io::Result<()> {
    for child in std::fs::read_dir(root)? {
        let child = child?;
        #[cfg(target_os = "linux")]
        if child.file_name() == "lost+found" {
            use std::os::unix::fs::MetadataExt;
            let metadata = child.metadata()?;
            // ext4 reserves this directory for privileged filesystem recovery.
            if metadata.is_dir() && metadata.uid() == 0 && metadata.mode() & 0o077 == 0 {
                continue;
            }
        }
        if child.file_type()?.is_dir() {
            std::fs::remove_dir_all(child.path())?;
        } else {
            std::fs::remove_file(child.path())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generation_cleanup_preserves_the_mount_and_sibling_disks() {
        let base = tempfile::tempdir().unwrap();
        let disk = base.path().join("ep2_gen2");
        let old = base.path().join("ep1_gen1");
        std::fs::create_dir_all(disk.join("home")).unwrap();
        std::fs::write(disk.join("home/record"), b"private").unwrap();
        std::fs::create_dir(&old).unwrap();
        std::fs::write(old.join("record"), b"quarantined").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&old, disk.join("alias")).unwrap();
        empty_generation(&disk).unwrap();
        empty_generation(&disk).unwrap();
        assert_eq!(std::fs::read_dir(&disk).unwrap().count(), 0);
        assert_eq!(std::fs::read(old.join("record")).unwrap(), b"quarantined");
    }

    use cognia_companion::ws_bridge::test_support::{lock_slot, clear_socket_for_testing, install_person_socket_for_testing};
    /// The fixtures' organization is a member everywhere: brain start asks.
    static P5_STANDING: std::sync::LazyLock<cognia_companion::host_surface_gate::person_standing_test_support::Installed> =
        std::sync::LazyLock::new(|| cognia_companion::host_surface_gate::person_standing_test_support::Installed::new("p5-test-org"));
    fn fixture(root: &std::path::Path, maximum: usize) -> Arc<Fleet> {
        std::sync::LazyLock::force(&P5_STANDING);
        let mut config = crate::brain::tests::test_config(root.join("missing-brain.mjs"), Duration::from_millis(100));
        config.data_dir = root.into();
        Fleet::with_limits(config, crate::brain::tests::test_state(), Duration::from_secs(1), maximum,
            cognia_companion::security_store::SecurityStore::in_memory().unwrap(),
            cognia_companion_rpc::headless::HeadlessServices::stub_for_tests().exec.clone()).unwrap()
    }
    fn person(user: &str) -> PersonPartition { PersonPartition::new("p5-test-org".into(), user.into()) }

    #[tokio::test]
    async fn adr0272_departure_quarantines_the_original_data_and_rejoin_rotates_the_generation() {
        use cognia_companion::standing::{authority, Freshness};
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 2);
        let org = "org_adr0253_departure";
        let standing = cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(org);
        let ada = PersonPartition::new(org.into(), "usr_departure_ada".into());
        let bob = PersonPartition::new(org.into(), "usr_departure_bob".into());
        let _ada_socket = install_person_socket_for_testing(&fleet.state, &ada.local_account_id);
        drop(fleet.acquire(&ada).await.unwrap());
        let scope = fleet.receipt_scope(&ada.local_account_id).unwrap();
        let root = brain_root(temp.path(), &ada.local_account_id).unwrap();
        let archived = root.join("ep1_gen1/record");
        std::fs::write(&archived, b"ciphertext").unwrap();
        let _bob_socket = install_person_socket_for_testing(&fleet.state, &bob.local_account_id);
        drop(fleet.acquire(&bob).await.unwrap());
        // Ada leaves: the plane refuses her, the authority revokes her.
        standing.refuse("person_not_member");
        assert_eq!(authority().actions(&standing_person(&ada), None, Freshness::Fresh).await.unwrap_err().code, "person_not_member");
        fleet.depart_person(&ada, "person_not_member").await;
        assert!(!ws_bridge::account_connected(&ada.local_account_id), "the departed brain still runs");
        assert!(ws_bridge::account_connected(&bob.local_account_id), "a departure stopped someone else's brain");
        assert_eq!(fleet.receipt_scope(&ada.local_account_id), None);
        let history = metadata_for(&ada, GENERATION_SERVICE).unwrap().unwrap();
        assert_eq!(history.revoked_generations, vec![1]);
        assert!(cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE, &ada.local_account_id).unwrap().is_none());
        let archived_key = ada.physical_key(1, 1).envelope_key_name();
        assert!(cognia_secrets::secret_store::get(QUARANTINE_SERVICE, &archived_key).unwrap().is_some());
        assert!(matches!(fleet.acquire(&ada).await, Err("person_not_member")));
        // Re-added: once the cached refusal expires, a lookup after the
        // revocation finds her a member again.
        standing.admit();
        authority().invalidate_person(&standing_person(&ada));
        let _ada_again = install_person_socket_for_testing(&fleet.state, &ada.local_account_id);
        drop(fleet.acquire(&ada).await.unwrap());
        let rejoined = fleet.receipt_scope(&ada.local_account_id).unwrap();
        assert_eq!(rejoined.local_account_id, scope.local_account_id);
        assert_ne!(rejoined.data_generation, scope.data_generation);
        let current = metadata_for(&ada, METADATA_SERVICE).unwrap().unwrap();
        assert_eq!((current.membership_epoch, current.numeric_generation), (2, 2));
        assert_eq!(std::fs::read(archived).unwrap(), b"ciphertext");
        assert!(root.join("ep2_gen2").is_dir());
        assert!(!root.join("ep2_gen2/record").exists());
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn adr0253_the_fleet_reports_people_with_runs_and_departs_through_the_enforcer() {
        use cognia_companion::standing::{authority, DepartureEnforcer, Freshness};
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 2);
        let org = "org_adr0253_enforcer";
        let standing = cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(org);
        let ada = PersonPartition::new(org.into(), "usr_enforcer_ada".into());
        // A live sandboxed run makes its person active, brain or not.
        let binding = cognia_external_agent::spawn_authority::PlacementBinding { org_id: ada.org_id.clone(),
            workspace_id: format!("person:{}", ada.local_account_id), actor_user_id: ada.user_id.clone(), run_id: "adr0253-enforcer".into() };
        cognia_companion::host_surface_gate::person_execution_lease_bind("adr0253-enforcer", &binding, Arc::new(|_| true), Arc::new(|| {})).unwrap();
        assert!(fleet.active_people().contains(&standing_person(&ada)));
        cognia_companion::host_surface_gate::person_execution_lease_revoke("adr0253-enforcer", &binding);
        assert!(!fleet.active_people().contains(&standing_person(&ada)));
        let _socket = install_person_socket_for_testing(&fleet.state, &ada.local_account_id);
        drop(fleet.acquire(&ada).await.unwrap());
        standing.refuse("person_not_member");
        let _ = authority().actions(&standing_person(&ada), None, Freshness::Fresh).await;
        DepartureEnforcer::depart(fleet.as_ref(), &standing_person(&ada), "person_not_member").await;
        assert!(!ws_bridge::account_connected(&ada.local_account_id));
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn adr0253_a_departure_spares_a_brain_admitted_after_a_rejoin() {
        use cognia_companion::standing::{authority, Freshness};
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 2);
        let org = "org_adr0253_rejoin";
        let standing = cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(org);
        let ada = PersonPartition::new(org.into(), "usr_rejoin_ada".into());
        standing.refuse("person_not_member");
        let _ = authority().actions(&standing_person(&ada), None, Freshness::Fresh).await;
        // Re-added while the departure is still settling.
        standing.admit();
        authority().actions(&standing_person(&ada), None, Freshness::Fresh).await.unwrap();
        let _socket = install_person_socket_for_testing(&fleet.state, &ada.local_account_id);
        drop(fleet.acquire(&ada).await.unwrap());
        fleet.stop_person(&ada).await;
        assert!(ws_bridge::account_connected(&ada.local_account_id), "a stale departure stopped a member's brain");
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn adr0253_brain_start_asks_standing_and_a_suspension_refuses_it() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 2);
        let org = "org_adr0253_brain_start";
        let standing = cognia_companion::host_surface_gate::person_standing_test_support::Installed::new(org);
        let ada = PersonPartition::new(org.into(), "usr_brain_start".into());
        standing.refuse("org_suspended");
        assert!(matches!(fleet.acquire(&ada).await, Err("org_suspended")));
        standing.refuse("host_authority_unavailable");
        cognia_companion::standing::authority().invalidate_org(org);
        assert!(matches!(fleet.acquire(&ada).await, Err("host_authority_unavailable")));
        assert!(fleet.receipt_scope(&ada.local_account_id).is_none(), "a refused person got a partition");
        let listed = fleet.list().await.unwrap();
        assert!(listed["persons"].as_array().unwrap().is_empty());
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn p6d_fleet_purge_removes_workspace_records_and_preserves_other_partition() {
        let _slot = lock_slot().await;
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(),2);
        let a = person("p6d-purge-a"); let b = person("p6d-purge-b");
        let policy = cognia_external_agent::presets::SpawnPolicy::from_env(temp.path());
        let mut roots = Vec::new(); let mut bindings = serde_json::Map::new(); let mut mounts = serde_json::Map::new();
        for person in [&a,&b] {
            cognia_external_agent::person_workspace::register_person_volume(
                &person.local_account_id, &person.org_id, 1, 1).unwrap();
            let (root,_) = cognia_external_agent::person_workspace::person_workspace_prepare(&policy,&person.local_account_id,None,1024).unwrap();
            std::fs::write(root.join("file"),"personal data").unwrap();
            std::fs::create_dir_all(temp.path().join("persons").join(&person.local_account_id)).unwrap();
            fleet.entries.lock().await.insert(person.local_account_id.clone(),Fleet::entry(person.clone(),0));
            fleet.people.write().insert(person.local_account_id.clone(),person.clone());
            cognia_companion_rpc::headless::get_or_create_account_content_key(&person.local_account_id).unwrap();
            bindings.insert(format!("external-agent:{}",person.local_account_id),serde_json::json!({"orgId":person.org_id,"workspaceId":format!("person:{}",person.local_account_id),"actorUserId":person.user_id,"runId":person.local_account_id}));
            mounts.insert(serde_json::to_string(&(&person.org_id,format!("person:{}",person.local_account_id))).unwrap(),serde_json::json!(root.to_str().unwrap()));
            roots.push(root);
        }
        // The spawn path writes under the runtime's binding root, which is not
        // the brain template's data dir; a purge reading the latter would
        // leave the records behind.
        *fleet.records_root.lock() = Some(temp.path().join(".cognia"));
        let directory = temp.path().join(".cognia/companion"); std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("execution-bindings.json"),serde_json::to_vec(&bindings).unwrap()).unwrap();
        std::fs::write(directory.join("workspace-mounts.json"),serde_json::to_vec(&mounts).unwrap()).unwrap();
        fleet.purge(&a).await.unwrap();
        assert!(!roots[0].exists()); assert!(roots[1].join("file").exists());
        assert!(!temp.path().join("persons").join(&a.local_account_id).exists());
        assert!(cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE,&a.local_account_id).unwrap().is_none());
        assert!(cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE,&b.local_account_id).unwrap().is_some());
        for file in ["execution-bindings.json","workspace-mounts.json"] {
            let value: serde_json::Value = serde_json::from_slice(&std::fs::read(directory.join(file)).unwrap()).unwrap();
            assert_eq!(value.as_object().unwrap().len(),1);
            assert!(!value.to_string().contains(&a.local_account_id));
            assert!(value.to_string().contains(&b.local_account_id));
        }
    }

    #[test]
    fn p6b_usage_people_include_parked_members_only_in_their_org() {
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = PersonPartition::new("org_p6b_one".into(), "usr_p6b_one".into());
        let b = PersonPartition::new("org_p6b_other".into(), "usr_p6b_other".into());
        fleet.people.write().insert(a.local_account_id.clone(), a);
        fleet.people.write().insert(b.local_account_id.clone(), b);
        assert!(fleet.statuses().is_empty());
        assert_eq!(fleet.org_people("org_p6b_one"), vec!["usr_p6b_one"]);
        assert!(fleet.org_people("org_p6b_unknown").is_empty());
    }

    #[tokio::test]
    async fn p5_eviction_and_server_restart_revoke_child_tokens_but_keep_data_generation() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("generation-a"); let b = person("generation-b");
        let _socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let request = fleet.acquire(&a).await.unwrap();
        let scope = request.receipt_scope();
        let authority = fleet.bridge_authority(&a.local_account_id).unwrap();
        let _child = authority.begin_child().unwrap();
        let _socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let old = authority.current().unwrap();
        assert!(fleet.accepts_bridge(&a.local_account_id, &old));
        drop(request);
        fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.store(now_ms() - 1, Ordering::SeqCst);
        report_account_activity_for_testing(&a.local_account_id, 0, now_ms());
        let _b = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        drop(fleet.acquire(&b).await.unwrap()); // capacity eviction
        assert!(!fleet.accepts_bridge(&a.local_account_id, &old));
        assert!(!authority.accepts(&old));
        fleet.entries.lock().await.get(&b.local_account_id).unwrap().usage.last_used_ms.store(now_ms() - 1, Ordering::SeqCst);
        report_account_activity_for_testing(&b.local_account_id, 0, now_ms());
        let _socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let request = fleet.acquire(&a).await.unwrap();
        assert_eq!(request.receipt_scope(), scope);
        let next_authority = fleet.bridge_authority(&a.local_account_id).unwrap();
        let _child = next_authority.begin_child().unwrap();
        let next = next_authority.current().unwrap();
        assert_ne!(next, old);
        assert!(!fleet.accepts_bridge(&a.local_account_id, &old));
        drop(request); fleet.shutdown().await;
        assert!(!next_authority.accepts(&next));
        let restarted = fixture(temp.path(), 1);
        assert_eq!(restarted.receipt_scope(&a.local_account_id), Some(scope));
        assert!(!restarted.accepts_bridge(&a.local_account_id, &next));
        restarted.shutdown().await;
    }

    /// The watchdog of a sandboxed run stops it once the brain that started it
    /// is gone, so both ways the fleet ends an idle brain must say so.
    #[tokio::test]
    async fn runs_learn_when_the_fleet_evicts_or_reaps_the_brain_that_started_them() {
        use cognia_companion::{person_partition as partition, ws_bridge::test_support::report_account_activity_for_testing};
        struct Restore(Option<Arc<dyn PersonBrainFleet>>);
        impl Drop for Restore { fn drop(&mut self) { partition::install(self.0.take()); } }
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let _restore = Restore(partition::fleet());
        partition::install(Some(fleet.clone()));
        let a = person("runs-a"); let b = person("runs-b");
        let gone = |brain: partition::CallerBrain| async move {
            tokio::time::timeout(Duration::from_secs(2), brain.gone()).await.is_ok()
        };
        let _a_socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        drop(fleet.acquire(&a).await.unwrap());
        let _a_child = fleet.bridge_authority(&a.local_account_id).unwrap().begin_child().unwrap();
        let brain = partition::caller_brain(&a.local_account_id).unwrap();
        assert!(brain.is_alive());
        // `b` needs the only place.
        let _a_socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.store(now_ms() - 1, Ordering::SeqCst);
        report_account_activity_for_testing(&a.local_account_id, 0, now_ms());
        let _b_socket = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        drop(fleet.acquire(&b).await.unwrap());
        assert!(gone(brain).await);
        assert!(partition::caller_brain(&a.local_account_id).is_none());
        // Then `b` goes idle.
        let _b_child = fleet.bridge_authority(&b.local_account_id).unwrap().begin_child().unwrap();
        let brain = partition::caller_brain(&b.local_account_id).unwrap();
        fleet.entries.lock().await.get(&b.local_account_id).unwrap().usage.last_used_ms.store(0, Ordering::SeqCst);
        fleet.reap().await;
        assert!(gone(brain).await);
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn p5_fleet_capacity_never_evicts_in_flight_and_uses_idle_lru() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("capacity-a"); let b = person("capacity-b");
        let _a_socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let a_request = fleet.acquire(&a).await.unwrap();
        assert!(matches!(fleet.acquire(&b).await, Err("person_brain_capacity")));
        assert!(ws_bridge::account_connected(&a.local_account_id));
        // Even an artificially old last use cannot stop an in-flight brain.
        fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.store(0, Ordering::SeqCst);
        fleet.reap().await;
        assert!(ws_bridge::account_connected(&a.local_account_id));
        drop(a_request);
        fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.store(now_ms() - 1, Ordering::SeqCst);
        report_account_activity_for_testing(&a.local_account_id, 0, now_ms());
        let _b_socket = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        let b_request = fleet.acquire(&b).await.unwrap();
        assert!(!ws_bridge::account_connected(&a.local_account_id));
        assert!(ws_bridge::account_connected(&b.local_account_id));
        drop(b_request);
        fleet.entries.lock().await.get(&b.local_account_id).unwrap().usage.last_used_ms.store(0, Ordering::SeqCst);
        fleet.reap().await;
        assert!(!ws_bridge::account_connected(&b.local_account_id));
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn fleet_keeps_a_brain_up_while_it_reports_member_turns() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("busy-a"); let b = person("busy-b");
        let _a_socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        // The turn's request returned; the turn runs on in the brain.
        drop(fleet.acquire(&a).await.unwrap());
        report_account_activity_for_testing(&a.local_account_id, 1, now_ms());
        fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.store(0, Ordering::SeqCst);
        fleet.reap().await;
        assert!(ws_bridge::account_connected(&a.local_account_id), "the reaper stopped a brain mid-turn");
        assert_eq!(fleet.purge(&a).await, Err("person_brain_busy"));
        let _b_socket = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        assert!(matches!(fleet.acquire(&b).await, Err("person_brain_capacity")), "eviction stopped a brain mid-turn");
        assert!(ws_bridge::account_connected(&a.local_account_id));
        // The turn ended: idle time counts from then, not from the last request.
        report_account_activity_for_testing(&a.local_account_id, 0, now_ms());
        fleet.reap().await;
        assert!(ws_bridge::account_connected(&a.local_account_id));
        // A report gone stale is not a reason to keep a brain: it may be hung.
        let stale = now_ms() - 4 * ws_bridge::BRAIN_HEARTBEAT.as_millis() as i64;
        report_account_activity_for_testing(&a.local_account_id, 1, stale);
        let request = fleet.acquire(&b).await.unwrap();
        assert!(!ws_bridge::account_connected(&a.local_account_id));
        assert!(ws_bridge::account_connected(&b.local_account_id));
        drop(request); fleet.shutdown().await;
    }

    #[tokio::test]
    async fn fleet_unconfirmed_activity_obeys_request_order_and_freshness() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await; clear_socket_for_testing();
        let state = crate::brain::tests::test_state(); let a = person("activity-window-a");
        let _socket = install_person_socket_for_testing(&state, &a.local_account_id);
        let entry = Fleet::entry(a.clone(), 1_000);
        let window = 3 * ws_bridge::BRAIN_HEARTBEAT.as_millis() as i64;
        assert!(may_be_running(&a.local_account_id, &entry.usage, 1_000));
        assert!(may_be_running(&a.local_account_id, &entry.usage, 1_000 + window));
        assert!(!may_be_running(&a.local_account_id, &entry.usage, 1_001 + window));
        for at in [999, 1_000] {
            report_account_activity_for_testing(&a.local_account_id, 0, at);
            assert!(may_be_running(&a.local_account_id, &entry.usage, 1_001));
            assert!(!may_be_running(&a.local_account_id, &entry.usage, 1_001 + window));
        }
        report_account_activity_for_testing(&a.local_account_id, 0, 1_001);
        assert!(!may_be_running(&a.local_account_id, &entry.usage, 1_001));
        report_account_activity_for_testing(&a.local_account_id, 1, 1_001 + window);
        assert!(may_be_running(&a.local_account_id, &entry.usage, 1_001 + window));
        assert!(!may_be_running(&a.local_account_id, &entry.usage, 1_002 + 2 * window));
        clear_socket_for_testing();
    }

    #[tokio::test]
    async fn fleet_protects_unconfirmed_turns_until_a_bounded_activity_probe() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let mut fleet = fixture(temp.path(), 1);
        Arc::get_mut(&mut fleet).unwrap().idle = Duration::from_millis(1);
        let a = person("unconfirmed-a"); let b = person("unconfirmed-b");
        let mut socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        drop(fleet.acquire(&a).await.unwrap());
        let last = fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.load(Ordering::SeqCst);
        report_account_activity_for_testing(&a.local_account_id, 0, last - 1);
        tokio::time::sleep(Duration::from_millis(10)).await;
        fleet.reap().await;
        assert!(ws_bridge::account_connected(&a.local_account_id), "the reaper trusted a report from before the request ended");
        assert_eq!(fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_busy_ms.load(Ordering::SeqCst), 0);
        let started = tokio::time::Instant::now();
        let attempt = { let fleet = fleet.clone(); tokio::spawn(async move { fleet.acquire(&b).await.map(drop) }) };
        let ping = tokio::time::timeout(Duration::from_secs(1), socket.recv()).await.unwrap().unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(ping.to_text().unwrap()).unwrap()["type"], "ping");
        assert!(fleet.entries.try_lock().is_ok(), "activity probing held the fleet lock");
        assert_eq!(tokio::time::timeout(Duration::from_secs(3), attempt).await.unwrap().unwrap(), Err("person_brain_capacity"));
        assert!(started.elapsed() >= ACTIVITY_PROBE_TIMEOUT, "the activity probe did not wait for a report");
        assert!(socket.try_recv().is_err(), "an admission probed more than once");
        assert!(ws_bridge::account_connected(&a.local_account_id));
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn fleet_activity_probe_allows_eviction_after_a_later_idle_report() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("probe-a"); let b = person("probe-b");
        let mut socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        drop(fleet.acquire(&a).await.unwrap());
        let last = fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.load(Ordering::SeqCst);
        report_account_activity_for_testing(&a.local_account_id, 0, last);
        let _b_socket = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        let report = { let account = a.local_account_id.clone(); tokio::spawn(async move {
            let ping = socket.recv().await.unwrap();
            assert_eq!(serde_json::from_str::<serde_json::Value>(ping.to_text().unwrap()).unwrap()["type"], "ping");
            tokio::time::sleep(Duration::from_millis(50)).await;
            report_account_activity_for_testing(&account, 0, now_ms());
        }) };
        let request = tokio::time::timeout(Duration::from_secs(1), fleet.acquire(&b)).await.unwrap().unwrap();
        report.await.unwrap();
        assert!(!ws_bridge::account_connected(&a.local_account_id));
        assert!(ws_bridge::account_connected(&b.local_account_id));
        drop(request); fleet.shutdown().await;
    }

    #[tokio::test]
    async fn cold_person_preparation_does_not_block_warm_admission_or_refresh_other_people() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let warm = person("warm");
        let cold = person("cold");
        let _warm = install_person_socket_for_testing(&fleet.state, &warm.local_account_id);
        let _cold = install_person_socket_for_testing(&fleet.state, &cold.local_account_id);
        let first = fleet.acquire(&warm).await.unwrap();
        let lock = cognia_companion::host_surface_gate::person_execution_lock(&cold.local_account_id).lock_owned().await;
        let mut pending = Box::pin(fleet.acquire(&cold));
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut pending).await.is_err());
        drop(tokio::time::timeout(Duration::from_secs(1), fleet.acquire(&warm)).await.unwrap().unwrap());
        drop(lock);
        let second = pending.await.unwrap();
        drop(first);
        // A warm admission does not rebuild the historic roster.
        let historical = person("historical");
        fleet.entries.lock().await.insert(historical.local_account_id.clone(), Fleet::entry(historical.clone(), 0));
        drop(fleet.acquire(&cold).await.unwrap());
        assert!(!fleet.snapshots.read().contains_key(&historical.local_account_id));
        let list = fleet.list().await.unwrap();
        let listed = list["persons"].as_array().unwrap();
        assert_eq!(listed.len(), 3);
        assert!(listed.iter().all(|status| status["standing"] == "member"));
        drop(second);
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn fleet_waits_for_required_runtimes_after_person_hello() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 1);
        let a = person("starting");
        let _socket = ws_bridge::test_support::install_person_socket_with_capabilities_for_testing(
            &fleet.state, &a.local_account_id, &["runtime-health"],
        );
        assert!(matches!(fleet.acquire(&a).await, Err("person_brain_starting")));
        assert!(!fleet.statuses()[0].ready);
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn fleet_shutdown_drains_while_the_request_still_has_its_bridge() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("draining");
        let _socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let request = fleet.acquire(&a).await.unwrap();
        let mut drain = Box::pin(fleet.shutdown());
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut drain).await.is_err());
        assert!(ws_bridge::account_connected(&a.local_account_id));
        assert!(matches!(fleet.acquire(&a).await, Err("person_brain_stopping")));
        drop(request);
        tokio::time::timeout(Duration::from_secs(1), drain).await.unwrap();
        assert!(!ws_bridge::account_connected(&a.local_account_id));
    }

    #[tokio::test]
    async fn a_stuck_request_cannot_extend_the_shutdown_deadline() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 1);
        let a = person("stuck");
        let _socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let request = fleet.acquire(&a).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), fleet.shutdown_until(tokio::time::Instant::now()))
            .await.unwrap();
        assert!(!ws_bridge::account_connected(&a.local_account_id));
        drop(request);
    }

    #[tokio::test]
    async fn fleet_activity_probe_observes_shutdown() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("probe-stop-a"); let b = person("probe-stop-b");
        let mut socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        drop(fleet.acquire(&a).await.unwrap());
        let attempt = { let fleet = fleet.clone(); tokio::spawn(async move { fleet.acquire(&b).await.map(drop) }) };
        tokio::time::timeout(Duration::from_secs(1), socket.recv()).await.unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(1), fleet.shutdown()).await.unwrap();
        assert_eq!(tokio::time::timeout(Duration::from_secs(1), attempt).await.unwrap().unwrap(), Err("person_brain_stopping"));
    }

    #[tokio::test]
    async fn fleet_evicts_a_brain_silent_since_an_old_request() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("silent-a"); let b = person("silent-b");
        let _a_socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        drop(fleet.acquire(&a).await.unwrap());
        let last = now_ms() - 3 * ws_bridge::BRAIN_HEARTBEAT.as_millis() as i64 - 1;
        fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.store(last, Ordering::SeqCst);
        let _b_socket = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        let request = tokio::time::timeout(Duration::from_secs(1), fleet.acquire(&b)).await.unwrap().unwrap();
        assert!(!ws_bridge::account_connected(&a.local_account_id));
        drop(request); fleet.shutdown().await;
    }

    /// An entry whose brain process exits only when the returned sender fires.
    async fn slow_to_stop(fleet: &Fleet, person: &PersonPartition) -> tokio::sync::oneshot::Sender<()> {
        let (exit, exited) = tokio::sync::oneshot::channel::<()>();
        let mut entry = Fleet::entry(person.clone(), 0);
        entry.task = Some(tokio::spawn(async move { let _ = exited.await; }));
        fleet.people.write().insert(person.local_account_id.clone(), person.clone());
        fleet.entries.lock().await.insert(person.local_account_id.clone(), entry);
        exit
    }

    #[tokio::test]
    async fn fleet_stops_brains_without_holding_its_lock() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 2);
        let a = person("slow-stop-a"); let b = person("slow-stop-b");
        let exit = slow_to_stop(&fleet, &a).await;
        // The reaper stops the idle brain and waits for its process...
        let reaping = { let fleet = fleet.clone(); tokio::spawn(async move { fleet.reap().await }) };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!reaping.is_finished());
        // ...while every other member is still served.
        let _b_socket = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        let b_request = tokio::time::timeout(Duration::from_secs(5), fleet.acquire(&b)).await
            .expect("another member waited on a stopping brain").unwrap();
        // The same member waits for their old brain: its data is still in use.
        let _a_socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let a_attempt = { let fleet = fleet.clone(); let a = a.clone(); tokio::spawn(async move { fleet.acquire(&a).await.map(drop) }) };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!a_attempt.is_finished());
        assert!(fleet.entries.lock().await.get(&a.local_account_id).unwrap().task.is_none(), "a second brain started over the first");
        exit.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), reaping).await.unwrap().unwrap();
        // Joining the old brain disconnected its slot; the restarted one reconnects.
        let _a_socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        tokio::time::timeout(Duration::from_secs(5), a_attempt).await.unwrap().unwrap().unwrap();
        drop(b_request); fleet.shutdown().await;
    }

    fn purge_marker() -> PurgeMarker {
        PurgeMarker {
            flag: Arc::new(AtomicBool::new(true)),
            durable: false,
            supervisor: None,
        }
    }

    #[tokio::test]
    async fn purge_admission_capacity_refusal_and_cancelled_check_preserve_the_running_brain() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-running");
        let account = &member.local_account_id;
        let _socket = install_person_socket_for_testing(&fleet.state, account);
        drop(fleet.acquire(&member).await.unwrap());
        let task = fleet.entries.lock().await[account].task.as_ref().unwrap().id();
        let authority = fleet.bridge_authority(account).unwrap();
        report_account_activity_for_testing(account, 0, now_ms());
        let refused = fleet.reserve_purge(&member, async || {
            assert_eq!(fleet.acquire(&member).await.err(), Some("person_purging"));
            Err(purge_admission_error(WorkspaceAccessError::Upstream { status: 409 }))
        }).await;
        assert_eq!(refused.err(), Some("person_brain_busy"));
        let intervening = fleet.reserve_purge(&member, async || {
            report_account_activity_for_testing(account, 1, now_ms());
            Ok(())
        }).await;
        assert_eq!(intervening.err(), Some("person_brain_busy"));
        report_account_activity_for_testing(account, 0, now_ms());
        let (entered, waiting) = tokio::sync::oneshot::channel();
        {
            let checking = fleet.reserve_purge(&member, async || {
                entered.send(()).unwrap();
                std::future::pending().await
            });
            tokio::select! {
                _ = checking => panic!("capacity check finished"),
                _ = waiting => (),
            }
        }
        drop(fleet.acquire(&member).await.unwrap());
        assert!(Arc::ptr_eq(&authority, &fleet.bridge_authority(account).unwrap()));
        assert_eq!(fleet.entries.lock().await[account].task.as_ref().unwrap().id(), task);
        assert!(!metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn purge_admission_late_reservation_preserves_the_live_child_after_a_successful_check() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-late-reservation");
        let account = &member.local_account_id;
        let _socket = install_person_socket_for_testing(&fleet.state, account);
        drop(fleet.acquire(&member).await.unwrap());
        let authority = fleet.bridge_authority(account).unwrap();
        let _child = authority.begin_child().unwrap();
        let _socket = install_person_socket_for_testing(&fleet.state, account);
        let generation = authority.current().unwrap();
        let task = fleet.entries.lock().await[account].task.as_ref().unwrap().id();
        report_account_activity_for_testing(account, 0, now_ms());
        let _lock = cognia_companion::host_surface_gate::person_execution_lock(account).lock_owned().await;
        let mut checked = false;
        let mut marker = fleet.reserve_purge(&member, async || {
            checked = true;
            Ok(())
        }).await.unwrap();
        let result = fleet.admit_purge(&member, &mut marker, async |_, phase| {
            assert!(checked && matches!(phase, PartitionPurgePhase::Begin));
            assert_eq!(fleet.acquire(&member).await.err(), Some("person_purging"));
            Err(WorkspaceAccessError::Upstream { status: 409 })
        }).await;
        assert_eq!(result, Err("person_brain_busy"));
        drop(marker);
        assert!(fleet.accepts_bridge(account, &generation));
        assert!(authority.accepts(&generation));
        assert_eq!(fleet.entries.lock().await[account].task.as_ref().unwrap().id(), task);
        assert!(!metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
        drop(_lock);
        drop(fleet.acquire(&member).await.unwrap());
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn purge_admission_cancellation_during_begin_revokes_the_child_and_preserves_intent() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-cancelled");
        let account = &member.local_account_id;
        let _socket = install_person_socket_for_testing(&fleet.state, account);
        drop(fleet.acquire(&member).await.unwrap());
        let authority = fleet.bridge_authority(account).unwrap();
        let supervisor = fleet.entries.lock().await[account].supervisor.clone().unwrap();
        let _child = authority.begin_child().unwrap();
        let generation = authority.current().unwrap();
        let (admitted, cancelled) = tokio::sync::oneshot::channel();
        {
            let _lock = cognia_companion::host_surface_gate::person_execution_lock(account).lock_owned().await;
            let mut marker = fleet.reserve_purge(&member, async || Ok(())).await.unwrap();
            let admission = fleet.admit_purge(&member, &mut marker, async |_, phase| {
                assert!(matches!(phase, PartitionPurgePhase::Begin));
                assert!(metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
                assert!(authority.accepts(&generation));
                admitted.send(()).unwrap();
                std::future::pending().await
            });
            tokio::select! {
                _ = admission => panic!("no acknowledgement was delivered"),
                _ = cancelled => (),
            }
        }
        assert!(supervisor.is_stopping());
        assert!(!authority.accepts(&generation));
        assert!(!fleet.accepts_bridge(account, &generation));
        assert_eq!(fleet.acquire(&member).await.err(), Some("person_purging"));
        let intent = metadata_for(&member, METADATA_SERVICE).unwrap().unwrap();
        assert!(intent.purging && intent.revoked_generations.is_empty());
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn purge_admission_revokes_the_child_even_if_recording_admission_fails() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-write-failure");
        let account = &member.local_account_id;
        let _socket = install_person_socket_for_testing(&fleet.state, account);
        drop(fleet.acquire(&member).await.unwrap());
        let authority = fleet.bridge_authority(account).unwrap();
        let _child = authority.begin_child().unwrap();
        let generation = authority.current().unwrap();
        let _lock = cognia_companion::host_surface_gate::person_execution_lock(account).lock_owned().await;
        let mut marker = fleet.reserve_purge(&member, async || Ok(())).await.unwrap();
        let result = fleet.admit_purge(&member, &mut marker, async |_, phase| {
            assert!(matches!(phase, PartitionPurgePhase::Begin));
            assert!(authority.accepts(&generation));
            cognia_secrets::secret_store::fail_next_mutation_for_test(METADATA_SERVICE, account);
            Ok(PartitionPurgeState::Purging)
        }).await;
        assert_eq!(result, Err("person_storage_failed"));
        assert!(!authority.accepts(&generation));
        assert!(!fleet.accepts_bridge(account, &generation));
        assert!(marker.durable);
        drop(marker);
        drop(_lock);
        assert!(metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
        assert_eq!(fleet.acquire(&member).await.err(), Some("person_purging"));
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn purge_admission_resume_awaits_a_cancelled_purges_last_child() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-stopping");
        let exit = slow_to_stop(&fleet, &member).await;
        let mut marker = fleet.reserve_purge(&member, async || Ok(())).await.unwrap();
        marker.durable = true;
        let stopped = fleet.stop_entry(fleet.entries.lock().await.get_mut(&member.local_account_id).unwrap());
        drop((marker, stopped));
        let resume = fleet.reserve_purge(&member, async || panic!("durable retry must not preflight"));
        tokio::pin!(resume);
        tokio::select! {
            biased;
            _ = &mut resume => panic!("the previous child still owns the data"),
            _ = tokio::task::yield_now() => (),
        }
        assert_eq!(fleet.acquire(&member).await.err(), Some("person_purging"));
        drop(exit);
        let marker = tokio::time::timeout(Duration::from_secs(5), resume).await.unwrap().unwrap();
        assert!(marker.durable);
        assert!(fleet.entries.lock().await[&member.local_account_id].pending_stop().is_none());
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn purge_admission_refusal_preserves_the_current_partition() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-active");
        let _socket = install_person_socket_for_testing(&fleet.state, &member.local_account_id);
        drop(fleet.acquire(&member).await.unwrap());
        let read = || cognia_secrets::secret_store::get(METADATA_SERVICE, &member.local_account_id)
            .unwrap().unwrap();
        let original = read();
        for status in [409, 403, 404] {
            let mut marker = purge_marker();
            let result = fleet.admit_purge(&member, &mut marker, async |version, phase| {
                assert_eq!(version, (1, 1));
                assert!(matches!(phase, PartitionPurgePhase::Begin));
                Err(WorkspaceAccessError::Upstream { status })
            }).await;
            assert_eq!(result, Err(if status == 409 { "person_brain_busy" } else { "host_authority_unavailable" }));
            assert_eq!(read(), original);
            assert!(!marker.durable);
        }
        fleet.shutdown().await;
        assert!(fixture(temp.path(), 2).interrupted_purges.lock().is_empty());
    }

    #[tokio::test]
    async fn purge_admission_never_synthesizes_or_reuses_a_quarantined_generation() {
        let _slot = lock_slot().await;
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-missing");
        let mut marker = purge_marker();
        assert!(fleet.admit_purge(&member, &mut marker, async |_, _| panic!("nothing to admit")).await.is_err());
        assert!(metadata_for(&member, METADATA_SERVICE).unwrap().is_none());
        assert!(!brain_root(temp.path(), &member.local_account_id).unwrap().exists());
        let meta = Metadata {
            org: member.org_id.clone(), user: member.user_id.clone(), data_generation: None,
            membership_epoch: 2, numeric_generation: 4, revoked_generations: vec![4], purging: false,
        };
        save_metadata(&member, METADATA_SERVICE, &meta).unwrap();
        assert!(fleet.admit_purge(&member, &mut marker, async |_, _| panic!("quarantined generation")).await.is_err());
        assert!(!metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
        assert!(!marker.durable);
    }

    #[tokio::test]
    async fn purge_admission_offboarding_before_delivery_retires_the_key_and_allows_clean_rejoin() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-offboarded");
        let account = &member.local_account_id;
        let _socket = install_person_socket_for_testing(&fleet.state, account);
        drop(fleet.acquire(&member).await.unwrap());
        let old_scope = fleet.receipt_scope(account).unwrap();
        let root = brain_root(temp.path(), account).unwrap();
        let archived = root.join("ep1_gen1/record");
        std::fs::write(&archived, b"retained").unwrap();
        let mut marker = purge_marker();
        let result = fleet.admit_purge(&member, &mut marker, async |version, phase| {
            assert!(matches!(phase, PartitionPurgePhase::Begin));
            assert_eq!(version, (1, 1));
            Err(WorkspaceAccessError::Unreachable("not delivered".into()))
        }).await;
        assert_eq!(result, Err("host_authority_unavailable"));
        fleet.shutdown().await;
        let restarted = fixture(temp.path(), 2);
        let retained = member.physical_key(1, 1).envelope_key_name();
        let read = |service: &str, id: &str| cognia_secrets::secret_store::get(service, id).unwrap();
        restarted.quarantine(&member).unwrap();
        assert!(read(QUARANTINE_SERVICE, &retained).is_none());
        assert!(read(CONTENT_KEY_SERVICE, account).is_some());
        let flag = restarted.entries.lock().await[account].purging.clone();
        let mut retry = PurgeMarker { flag, durable: true, supervisor: None };
        let denied = restarted.admit_purge(&member, &mut retry, async |_, phase| {
            assert!(matches!(phase, PartitionPurgePhase::Resume));
            Err(WorkspaceAccessError::Upstream { status: 403 })
        }).await;
        assert!(denied.is_err() && retry.durable);
        assert_eq!(restarted.acquire(&member).await.err(), Some("person_purging"));
        cognia_secrets::secret_store::fail_next_mutation_for_test(CONTENT_KEY_SERVICE, account);
        let failed = restarted.admit_purge(&member, &mut retry, async |_, _| {
            Ok(PartitionPurgeState::Quarantined)
        }).await;
        assert_eq!(failed, Err("person_storage_failed"));
        assert!(retry.durable && metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
        assert!(read(CONTENT_KEY_SERVICE, account).is_some());
        assert!(read(QUARANTINE_SERVICE, &retained).is_none());
        assert!(read(GENERATION_SERVICE, account).is_none());
        let retained_state = restarted.admit_purge(&member, &mut retry, async |version, phase| {
            assert_eq!(version, (1, 1));
            assert!(matches!(phase, PartitionPurgePhase::Resume));
            Ok(PartitionPurgeState::Quarantined)
        }).await;
        assert_eq!(retained_state, Ok(PurgeAdmission::Quarantined));
        assert!(!retry.durable);
        drop(retry);
        assert!(read(QUARANTINE_SERVICE, &retained).is_some());
        assert!(read(CONTENT_KEY_SERVICE, account).is_none());
        assert!(restarted.receipt_scope(account).is_none());
        let meta = metadata_for(&member, METADATA_SERVICE).unwrap().unwrap();
        assert!(!meta.purging);
        assert_eq!(meta.revoked_generations, vec![1]);
        assert!(fixture(temp.path(), 2).interrupted_purges.lock().is_empty());
        let _new_socket = install_person_socket_for_testing(&restarted.state, account);
        drop(restarted.acquire(&member).await.unwrap());
        let current = metadata_for(&member, METADATA_SERVICE).unwrap().unwrap();
        assert_eq!((current.membership_epoch, current.numeric_generation), (2, 2));
        assert_ne!(restarted.receipt_scope(account).unwrap().data_generation, old_scope.data_generation);
        assert_eq!(std::fs::read(archived).unwrap(), b"retained");
        assert!(!root.join("ep2_gen2/record").exists());
        restarted.shutdown().await;
    }

    #[tokio::test]
    async fn purge_admission_delayed_boot_retry_cannot_begin_a_new_purge() {
        let _slot = lock_slot().await;
        for (generation, pending) in [(1, false), (2, false), (2, true)] {
            let temp = tempfile::tempdir().unwrap();
            let member = person(&format!("purge-admission-replaced-{generation}-{pending}"));
            fixture(temp.path(), 2).record_purge(&member).unwrap();
            let restarted = fixture(temp.path(), 2);
            assert_eq!(restarted.interrupted_purges.lock().len(), 1);
            let lock = cognia_companion::host_surface_gate::person_execution_lock(&member.local_account_id);
            let manual_retry = lock.lock_owned().await;
            restarted.resume_interrupted_purges();
            let weak = Arc::downgrade(&restarted);
            drop(restarted);
            tokio::task::yield_now().await;
            assert_eq!(weak.strong_count(), 1);

            let replacement = Metadata {
                org: member.org_id.clone(), user: member.user_id.clone(), data_generation: None,
                membership_epoch: generation, numeric_generation: generation, revoked_generations: vec![1], purging: pending,
            };
            save_metadata(&member, METADATA_SERVICE, &replacement).unwrap();
            let root = brain_root(temp.path(), &member.local_account_id).unwrap();
            let disk = root.join(format!("ep{generation}_gen{generation}"));
            std::fs::create_dir_all(&disk).unwrap();
            std::fs::write(disk.join("record"), b"kept").unwrap();
            drop(manual_retry);
            tokio::time::timeout(Duration::from_secs(5), async {
                while weak.strong_count() != 0 { tokio::task::yield_now().await; }
            }).await.unwrap();
            let preserved = metadata_for(&member, METADATA_SERVICE).unwrap().unwrap();
            assert_eq!(preserved.purging, pending);
            assert_eq!(preserved.revoked_generations, vec![1]);
            assert_eq!(std::fs::read(disk.join("record")).unwrap(), b"kept");
        }
    }

    #[tokio::test]
    async fn purge_admission_resumes_the_same_version_after_a_lost_acknowledgement() {
        let _slot = lock_slot().await;
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-interrupted");
        std::fs::create_dir_all(brain_root(temp.path(), &member.local_account_id).unwrap()).unwrap();
        save_metadata(&member, METADATA_SERVICE, &Metadata {
            org: member.org_id.clone(), user: member.user_id.clone(), data_generation: None,
            membership_epoch: 3, numeric_generation: 7, revoked_generations: vec![5], purging: false,
        }).unwrap();
        let mut marker = purge_marker();
        let result = fleet.admit_purge(&member, &mut marker, async |version, phase| {
            assert!(matches!(phase, PartitionPurgePhase::Begin));
            assert_eq!(version, (3, 7));
            assert!(metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
            Err(WorkspaceAccessError::Unreachable("lost reply".into()))
        }).await;
        assert_eq!(result, Err("host_authority_unavailable"));
        assert!(marker.durable);
        let restarted = fixture(temp.path(), 2);
        assert_eq!(restarted.interrupted_purges.lock().len(), 1);
        assert_eq!(restarted.acquire(&member).await.err(), Some("person_purging"));
        let mut retry = purge_marker();
        restarted.admit_purge(&member, &mut retry, async |version, phase| {
            assert!(matches!(phase, PartitionPurgePhase::Resume));
            assert_eq!(version, (3, 7));
            Ok(PartitionPurgeState::Purging)
        }).await.unwrap();
        let admitted = metadata_for(&member, METADATA_SERVICE).unwrap().unwrap();
        assert_eq!(admitted.revoked_generations, vec![5, 7]);
        assert!(retry.durable && admitted.purging);

        save_metadata(&member, GENERATION_SERVICE, &admitted).unwrap();
        let unconfirmed = fixture(temp.path(), 2);
        assert_eq!(unconfirmed.interrupted_purges.lock().len(), 1);
        let mut resumed = purge_marker();
        let result = unconfirmed.admit_purge(&member, &mut resumed, async |version, _| {
            assert_eq!(version, (3, 7));
            Err(WorkspaceAccessError::Upstream { status: 403 })
        }).await;
        assert!(result.is_err() && resumed.durable);
        assert!(metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
        assert!(unconfirmed.admit_purge(&member, &mut resumed, async |_, _| {
            Ok(PartitionPurgeState::Quarantined)
        }).await.is_err());
        assert!(resumed.durable);
        assert!(metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().purging);
        unconfirmed.admit_purge(&member, &mut resumed, async |version, _| {
            assert_eq!(version, (3, 7));
            Ok(PartitionPurgeState::Purged)
        }).await.unwrap();
        assert_eq!(metadata_for(&member, METADATA_SERVICE).unwrap().unwrap().revoked_generations, vec![5, 7]);
    }

    #[tokio::test]
    async fn purge_admission_cancelled_after_cleanup_keeps_the_exact_intent_for_retry() {
        let _slot = lock_slot().await;
        clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap();
        let fleet = fixture(temp.path(), 2);
        let member = person("purge-admission-finalization");
        let account = &member.local_account_id;
        let disk = brain_root(temp.path(), account).unwrap().join("ep1_gen1");
        std::fs::create_dir_all(&disk).unwrap();
        let record = disk.join("record");
        std::fs::write(&record, b"erase").unwrap();
        let exit = slow_to_stop(&fleet, &member).await;
        let purging = {
            let fleet = fleet.clone();
            let member = member.clone();
            tokio::spawn(async move { fleet.purge(&member).await })
        };
        let entries = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let entries = fleet.entries.lock().await;
                if entries[account].pending_stop().is_some() { break entries; }
                drop(entries);
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        drop(exit);
        tokio::time::timeout(Duration::from_secs(5), async {
            while record.exists() { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert!(!purging.is_finished());
        purging.abort();
        assert!(purging.await.unwrap_err().is_cancelled());
        assert!(entries[account].purging.load(Ordering::SeqCst));
        drop(entries);
        let pending = metadata_for(&member, METADATA_SERVICE).unwrap().expect("pending purge lost its durable intent");
        assert!(pending.purging);
        assert_eq!((pending.membership_epoch, pending.numeric_generation), (1, 1));
        let restarted = fixture(temp.path(), 2);
        assert_eq!(restarted.interrupted_purges.lock().as_slice(), &[member.physical_key(1, 1)]);
        drop(restarted);
        assert_eq!(fleet.acquire(&member).await.err(), Some("person_purging"));
        tokio::time::timeout(Duration::from_secs(5), fleet.purge(&member)).await.unwrap().unwrap();
        assert!(metadata_for(&member, METADATA_SERVICE).unwrap().is_none());
        assert!(!fleet.entries.lock().await.contains_key(account));
        let _socket = install_person_socket_for_testing(&fleet.state, account);
        drop(fleet.acquire(&member).await.unwrap());
        let current = metadata_for(&member, METADATA_SERVICE).unwrap().unwrap();
        assert_eq!((current.membership_epoch, current.numeric_generation), (2, 2));
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn a_purge_holds_only_its_own_person_while_their_brain_stops() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 2);
        let a = person("slow-purge-a"); let b = person("slow-purge-b");
        std::fs::create_dir_all(temp.path().join("persons").join(&a.local_account_id)).unwrap();
        let exit = slow_to_stop(&fleet, &a).await;
        let purging = { let fleet = fleet.clone(); let a = a.clone(); tokio::spawn(async move { fleet.purge(&a).await }) };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!purging.is_finished());
        // Nothing restarts the member being removed...
        assert_eq!(fleet.acquire(&a).await.err(), Some("person_purging"));
        // ...and nobody else waits for the purge.
        let _b_socket = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        drop(tokio::time::timeout(Duration::from_secs(5), fleet.acquire(&b)).await.unwrap().unwrap());
        exit.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(15), purging).await.unwrap().unwrap().unwrap();
        assert!(fleet.entries.lock().await.get(&a.local_account_id).is_none());
        assert!(fleet.person(&a.local_account_id).is_none());
        assert!(!temp.path().join("persons").join(&a.local_account_id).exists());
        // A cancelled purge was already recorded (ADR-0253 §6): the person
        // stays refused until a purge finishes, and the record says so.
        let c = person("slow-purge-c");
        let exit = slow_to_stop(&fleet, &c).await;
        let cancelled = { let fleet = fleet.clone(); let c = c.clone(); tokio::spawn(async move { fleet.purge(&c).await }) };
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancelled.abort(); let _ = cancelled.await;
        assert!(fleet.entries.lock().await.get(&c.local_account_id).unwrap().purging.load(Ordering::SeqCst));
        assert_eq!(fleet.acquire(&c).await.err(), Some("person_purging"));
        let recorded: Metadata = serde_json::from_str(&cognia_secrets::secret_store::get(METADATA_SERVICE, &c.local_account_id).unwrap().unwrap()).unwrap();
        assert!(recorded.purging);
        drop(exit);
        tokio::time::timeout(Duration::from_secs(15), fleet.purge(&c)).await.unwrap().unwrap();
        assert!(fleet.entries.lock().await.get(&c.local_account_id).is_none());
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn p5_fleet_chooses_oldest_idle_partition_and_coalesces_same_person() {
        use cognia_companion::ws_bridge::test_support::report_account_activity_for_testing;
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 2);
        let a = person("lru-a"); let b = person("lru-b"); let c = person("lru-c");
        let _a = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let first = fleet.acquire(&a).await.unwrap();
        let original_task = fleet.entries.lock().await.get(&a.local_account_id).unwrap().task.as_ref().unwrap().id();
        let second = fleet.acquire(&a).await.unwrap();
        assert_eq!(fleet.entries.lock().await.get(&a.local_account_id).unwrap().task.as_ref().unwrap().id(), original_task);
        drop(first); drop(second);
        let _b = install_person_socket_for_testing(&fleet.state, &b.local_account_id);
        drop(fleet.acquire(&b).await.unwrap());
        fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.last_used_ms.store(now_ms() - 100, Ordering::SeqCst);
        report_account_activity_for_testing(&a.local_account_id, 0, now_ms());
        let _c = install_person_socket_for_testing(&fleet.state, &c.local_account_id);
        let request = fleet.acquire(&c).await.unwrap();
        assert!(!ws_bridge::account_connected(&a.local_account_id));
        assert!(ws_bridge::account_connected(&b.local_account_id));
        assert!(ws_bridge::account_connected(&c.local_account_id));
        let health = serde_json::to_string(&fleet.statuses()).unwrap();
        assert!(!health.contains("p5-test-org") && !health.contains("lru-c"));
        drop(request); fleet.shutdown().await;
    }

    #[tokio::test]
    async fn p5_fleet_readiness_timeout_and_cancel_release_request_leases() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("timeout-a");
        assert!(matches!(fleet.acquire(&a).await, Err("person_brain_starting")));
        assert_eq!(fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.in_flight.load(Ordering::SeqCst), 0);
        let attempt = { let fleet = fleet.clone(); let a = a.clone(); tokio::spawn(async move { fleet.acquire(&a).await }) };
        tokio::time::sleep(Duration::from_millis(20)).await;
        attempt.abort(); let _ = attempt.await;
        assert_eq!(fleet.entries.lock().await.get(&a.local_account_id).unwrap().usage.in_flight.load(Ordering::SeqCst), 0);
        fleet.shutdown().await;
    }

    #[tokio::test]
    async fn adr0253_a_recorded_purge_refuses_the_person_and_finishes_after_a_restart() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        // The session fence writes through the installed store; hold it.
        let _store_guard = cognia_companion::security_store::test_guard();
        struct Restore(Option<Arc<cognia_companion::security_store::SecurityStore>>);
        impl Drop for Restore { fn drop(&mut self) { cognia_companion::security_store::install_security_store(self.0.take()); } }
        let _restore = Restore(cognia_companion::security_store::security_store());
        cognia_companion::security_store::install_security_store(Some(cognia_companion::security_store::SecurityStore::in_memory().unwrap()));
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 2);
        let gone = person("adr0253-purge-gone"); let kept = person("adr0253-purge-kept");
        // A Host that stopped mid-purge: the purge is recorded, the data and
        // the key are still there.
        fleet.record_purge(&gone).unwrap();
        cognia_companion_rpc::headless::get_or_create_account_content_key(&gone.local_account_id).unwrap();
        let root = temp.path().join("persons").join(&gone.local_account_id);
        std::fs::write(root.join("encrypted-data"), "ciphertext").unwrap();
        fleet.shutdown().await;
        let restarted = fixture(temp.path(), 2);
        let _socket = install_person_socket_for_testing(&restarted.state, &gone.local_account_id);
        assert_eq!(restarted.acquire(&gone).await.err(), Some("person_purging"), "nothing starts them meanwhile");
        // What the Host keeps about them outside the data root.
        let bus = &restarted.state.event_bus;
        let frame = bus.publish_person("claude://message".into(), serde_json::json!({"text":"private"}), gone.local_account_id.clone());
        bus.publish_person("claude://message".into(), serde_json::json!({"text":"kept"}), kept.local_account_id.clone());
        let sessions = &cognia_companion::person_chat::PERSON_SESSIONS;
        sessions.bind("adr0253-purge-gone-session", Some(&gone)).unwrap();
        sessions.bind("adr0253-purge-kept-session", Some(&kept)).unwrap();
        assert_eq!(restarted.interrupted_purges.lock().len(), 1);
        restarted.resume_interrupted_purges();
        assert!(restarted.interrupted_purges.lock().is_empty(), "taken once");
        tokio::time::timeout(Duration::from_secs(10), async {
            while cognia_secrets::secret_store::get(METADATA_SERVICE, &gone.local_account_id).unwrap().is_some() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.expect("resumed purge finishes");
        assert!(!root.exists());
        assert!(cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE, &gone.local_account_id).unwrap().is_none());
        assert_eq!(sessions.owner_account("adr0253-purge-gone-session"), None);
        assert_eq!(sessions.owner_account("adr0253-purge-kept-session"), Some(kept.local_account_id.clone()));
        let cognia_companion::event_bus::SubscribeResult::Ok { replay, .. } = bus.subscribe(Some(frame.seq - 1), now_ms()) else {
            panic!("replay");
        };
        assert_eq!(replay[0].seq, frame.seq);
        assert_eq!(replay[0].payload, serde_json::Value::Null);
        assert_eq!(replay[1].payload, serde_json::json!({"text":"kept"}));
        // Afterwards the person may start again, with an empty partition.
        restarted.acquire(&gone).await.map(drop).unwrap();
        assert!(!root.join("encrypted-data").exists());
        restarted.shutdown().await;
    }

    #[tokio::test]
    async fn p5_purge_refuses_busy_destroys_key_and_data_and_rejoin_is_empty() {
        let _slot = lock_slot().await; clear_socket_for_testing();
        let temp = tempfile::tempdir().unwrap(); let fleet = fixture(temp.path(), 1);
        let a = person("purge-a");
        let _socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let request = fleet.acquire(&a).await.unwrap();
        let old_scope = request.receipt_scope();
        let receipt_key = old_scope.key("purge-receipt");
        let cognia_companion::security_store::IdempotencyDecision::Started { operation_id } =
            fleet.ledger.begin_idempotent_operation("tenant", "device", "host", &receipt_key, "hash", 100).unwrap() else { panic!("new operation"); };
        fleet.ledger.complete_idempotent_operation("tenant", "device", &receipt_key, "{\"result\":\"old\"}", true, 102).unwrap();
        let key = cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE, &a.local_account_id).unwrap().unwrap();
        let root = temp.path().join("persons").join(&a.local_account_id);
        std::fs::write(root.join("encrypted-data"), "old ciphertext").unwrap();
        assert_eq!(fleet.purge(&a).await, Err("person_brain_busy"));
        assert!(root.exists()); drop(request);
        fleet.purge(&a).await.unwrap(); fleet.purge(&a).await.unwrap();
        assert!(!root.exists());
        assert!(cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE, &a.local_account_id).unwrap().is_none());
        assert!(fleet.person(&a.local_account_id).is_none());
        assert!(fleet.receipt_scope(&a.local_account_id).is_none());
        assert!(fleet.ledger.operation("tenant", "device", &operation_id).unwrap().is_none());
        let _new_socket = install_person_socket_for_testing(&fleet.state, &a.local_account_id);
        let request = fleet.acquire(&a).await.unwrap();
        let new_key = cognia_secrets::secret_store::get(CONTENT_KEY_SERVICE, &a.local_account_id).unwrap().unwrap();
        let new_scope = request.receipt_scope();
        assert_ne!(new_scope.data_generation, old_scope.data_generation);
        let marker = metadata_for(&a, METADATA_SERVICE).unwrap().unwrap();
        assert!(marker.membership_epoch > 1 && marker.numeric_generation > 1);
        assert!(marker.revoked_generations.contains(&1));
        assert!(root.join(format!("ep{}_gen{}", marker.membership_epoch, marker.numeric_generation)).is_dir());
        assert_ne!(new_key, key); assert!(!root.join("encrypted-data").exists());
        drop(request); fleet.shutdown().await;
        // Metadata is encrypted and survives restart, never exposed in health.
        let loaded = fixture(temp.path(), 1);
        assert_eq!(loaded.receipt_scope(&a.local_account_id), Some(new_scope));
        assert_eq!(loaded.person(&a.local_account_id), Some(a));
        loaded.shutdown().await;
    }
}

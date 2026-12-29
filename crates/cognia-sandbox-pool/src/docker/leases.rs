//! Capacity leases for both halves of the driver (ADR-0269).
//!
//! A remote member's ledger lives in its `RemoteParts`. The local driver's is
//! built the first time a start needs it, from what the daemon's machine has
//! (`GET /info`) less what the Host keeps for itself, unless the deployment
//! states the budget ([`LocalCapacityConfig`]).
//!
//! An ephemeral local container takes its lease once its spec is admitted,
//! before any bundle is staged, any image probed or anything created; the
//! lease rides on the registry entry and is released only once the
//! container's removal is confirmed.
//!
//! A persistent runtime is charged while it runs: acquisition takes the lease
//! before it creates or restarts the container, a runtime found running after
//! a Host restart is charged what its [`SIZE_LABEL`] records, and a watcher
//! gives the CPU and memory back once the runtime has stopped (it idles out on
//! its own) and the rest once it is gone. Sessions on one runtime are bounded
//! by [`LocalCapacityConfig::max_sessions`]; a session beyond it waits for one
//! to end, it never starts a second instance.

use super::*;
use crate::capacity::{Budget, CapacityLedger, Lease, LeaseRequest, Origin, Resources, WaitReport};
use cognia_external_agent::container_backend::{
    PERSISTENT_RUNTIME_LABEL, TASK_SHELL_RUNTIME_LABEL,
};
use cognia_external_agent::sandbox_receipt::{ReceiptWait, WaitReason};

/// What the instance was charged (`cpu-memory-storage-volume`, millicores and
/// MiB), so a Host that adopts it after a restart charges it the same.
pub const SIZE_LABEL: &str = "cognia.size";

/// The provider id the local driver reports in its waiting placements.
pub(super) const LOCAL_PROVIDER: &str = "local";

pub(super) fn size_label(size: &Resources) -> String {
    format!(
        "{}-{}-{}-{}",
        size.cpu_millis, size.memory_mib, size.ephemeral_storage_mib, size.volume_mib
    )
}

/// What an adopted instance holds: its [`SIZE_LABEL`], or one instance and no
/// resources for one created before the label existed.
pub(super) fn adopted_size(labels: &BTreeMap<String, String>) -> Resources {
    let parts: Vec<u64> = labels
        .get(SIZE_LABEL)
        .map(|value| {
            value
                .split('-')
                .filter_map(|part| part.parse().ok())
                .collect()
        })
        .unwrap_or_default();
    match parts.as_slice() {
        [cpu, memory, storage, volume] => Resources {
            cpu_millis: *cpu,
            memory_mib: *memory,
            ephemeral_storage_mib: *storage,
            volume_mib: *volume,
            instances: 1,
        },
        _ => Resources {
            instances: 1,
            ..Resources::default()
        },
    }
}

/// What a local container spec asks for: its CPU quota, memory limit and root
/// disk cap are the admitted size class's (`local_runner_spec`). The
/// workspace is a bind mount or a shared volume nothing caps, so it is not
/// charged.
pub(super) fn spec_request(spec: &RunnerSpec) -> Resources {
    const MIB: i64 = 1024 * 1024;
    Resources {
        cpu_millis: (spec.nano_cpus.max(0) / 1_000_000) as u64,
        memory_mib: (spec.memory_bytes.max(0) / MIB) as u64,
        ephemeral_storage_mib: spec.labels.get("cognia.ephemeral-mib").and_then(|value| value.parse().ok())
            .unwrap_or_else(|| spec.storage_bytes.map_or(0, |bytes| (bytes.max(0) / MIB) as u64)),
        volume_mib: spec.labels.get("cognia.writable-mib").and_then(|value| value.parse().ok()).unwrap_or(0),
        instances: 1,
    }
}

/// Who asks a ledger for capacity, and where its wait is reported. A task
/// shell or a snapshot runtime has no agent to report to.
pub(super) struct LeaseAsk {
    pub(super) request: Resources,
    pub(super) origin: Origin,
    pub(super) owner: String,
    pub(super) agent_id: String,
    pub(super) sink: Option<Arc<dyn ExternalAgentEventSink>>,
    /// Where the waits this ask had are recorded, for the run's receipt.
    pub(super) waits: WaitLog,
}

/// The waits one start had for capacity (ADR-0269 C8): a session slot and
/// then a runtime's lease are two waits of one start.
#[derive(Clone, Default)]
pub(super) struct WaitLog(Arc<parking_lot::Mutex<Vec<ReceiptWait>>>);

impl WaitLog {
    pub(super) fn record(&self, wait: ReceiptWait) {
        self.0.lock().push(wait);
    }

    /// The start's wait as its receipt shows it: the time it spent waiting
    /// in all, named by the longest of its waits. `None`: it never waited.
    pub(super) fn summary(&self) -> Option<ReceiptWait> {
        let waits = self.0.lock();
        let longest = waits.iter().max_by_key(|wait| wait.queued_ms)?;
        Some(ReceiptWait {
            queued_ms: waits
                .iter()
                .fold(0u64, |total, wait| total.saturating_add(wait.queued_ms)),
            ..longest.clone()
        })
    }
}

impl LeaseAsk {
    /// The band and the share a placement's Host stamp puts its start in
    /// (ADR-0269 §4): the stamped origin, derived when there is none, and
    /// the admitted person, else this Host's one owner.
    pub(super) fn of(
        placement: &SandboxPlacement,
        request: Resources,
        agent_id: String,
        sink: Option<Arc<dyn ExternalAgentEventSink>>,
    ) -> Self {
        Self {
            request,
            origin: placement.origin().into(),
            owner: charge_owner(placement),
            agent_id,
            sink,
            waits: WaitLog::default(),
        }
    }
}

/// Whose share a placement's start is charged to: the person admission
/// stamped, else the binding's actor (a runtime adopted from a placement
/// that predates the stamp), else this Host's one owner.
pub(super) fn charge_owner(placement: &SandboxPlacement) -> String {
    placement
        .owner()
        .map(str::to_owned)
        .or_else(|| placement.binding().map(|binding| binding.actor_user_id.clone()))
        .unwrap_or_else(|| HOST_OWNER.to_string())
}

/// The owner of every start on a Host without admission.
pub(super) const HOST_OWNER: &str = "host";

/// The placement a start reports while it waits for capacity (ADR-0269):
/// the final placement replaces it once the start gets its lease. `reason`
/// is `ledger` when this Host's share is full, `provider_full` when the
/// provider itself refused for quota (its message in `detail`), `sessions`
/// when a persistent runtime already serves as many sessions as it may.
pub(super) fn waiting_placement(
    provider: &str,
    report: &WaitReport,
    reason: &str,
    detail: Option<&str>,
) -> Value {
    let mut placement = json!({
        "kind": "waiting",
        "provider": provider,
        "reason": reason,
        "wait": report,
    });
    if let Some(detail) = detail {
        placement["detail"] = json!(detail);
    }
    placement
}

/// The variables a deployment states the local budget with. Each is a
/// positive integer; an unset one is derived from the daemon's machine.
pub const CPU_MILLIS_ENV: &str = "COGNIA_SANDBOX_CPU_MILLIS";
pub const MEMORY_MIB_ENV: &str = "COGNIA_SANDBOX_MEMORY_MIB";
/// Charged only where the daemon enforces a root disk cap.
pub const STORAGE_MIB_ENV: &str = "COGNIA_SANDBOX_STORAGE_MIB";
pub const RESERVE_CPU_MILLIS_ENV: &str = "COGNIA_SANDBOX_RESERVE_CPU_MILLIS";
pub const RESERVE_MEMORY_MIB_ENV: &str = "COGNIA_SANDBOX_RESERVE_MEMORY_MIB";
pub const MAX_SESSIONS_ENV: &str = "COGNIA_SANDBOX_MAX_SESSIONS";
/// The size class whose one start the local ledger keeps for a person
/// (ADR-0269 §4), or `none`. Unset: the largest class this Host admits.
pub const RESERVED_SIZE_CLASS_ENV: &str = "COGNIA_SANDBOX_RESERVED_SIZE_CLASS";

/// Sessions one persistent runtime serves at once.
pub const DEFAULT_MAX_SESSIONS: u64 = 4;

/// What the Host keeps for itself by default: one core or a tenth of the CPU,
/// whichever is more, and 2 GiB or a tenth of the memory.
const HOST_RESERVE_CPU_MILLIS: u64 = 1000;
const HOST_RESERVE_MEMORY_MIB: u64 = 2048;

/// The deployment's word on the local budget (ADR-0269 C2) and on the share
/// it keeps for a person (C4).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalCapacityConfig {
    pub cpu_millis: Option<u64>,
    pub memory_mib: Option<u64>,
    pub storage_mib: Option<u64>,
    pub reserve_cpu_millis: Option<u64>,
    pub reserve_memory_mib: Option<u64>,
    pub max_sessions: u64,
    /// [`RESERVED_SIZE_CLASS_ENV`]; checked against the admitted classes
    /// when the ledger is built.
    pub reserved_size_class: Option<String>,
}

impl Default for LocalCapacityConfig {
    fn default() -> Self {
        Self {
            cpu_millis: None,
            memory_mib: None,
            storage_mib: None,
            reserve_cpu_millis: None,
            reserve_memory_mib: None,
            max_sessions: DEFAULT_MAX_SESSIONS,
            reserved_size_class: None,
        }
    }
}

impl LocalCapacityConfig {
    pub fn from_env() -> Result<Self, String> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let read = |name: &str| -> Result<Option<u64>, String> {
            match get(name).filter(|value| !value.trim().is_empty()) {
                None => Ok(None),
                Some(value) => match value.trim().parse::<u64>() {
                    Ok(0) | Err(_) => {
                        Err(format!("{name} must be a positive integer, not {value:?}"))
                    }
                    Ok(number) => Ok(Some(number)),
                },
            }
        };
        Ok(Self {
            cpu_millis: read(CPU_MILLIS_ENV)?,
            memory_mib: read(MEMORY_MIB_ENV)?,
            storage_mib: read(STORAGE_MIB_ENV)?,
            reserve_cpu_millis: read(RESERVE_CPU_MILLIS_ENV)?,
            reserve_memory_mib: read(RESERVE_MEMORY_MIB_ENV)?,
            max_sessions: read(MAX_SESSIONS_ENV)?.unwrap_or(DEFAULT_MAX_SESSIONS),
            reserved_size_class: get(RESERVED_SIZE_CLASS_ENV)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
        })
    }
}

/// The default reserve: `floor` or a tenth of `total`, whichever is more, but
/// never more than half, so a small machine (a 2 GiB container VM) still
/// leaves something to run on rather than refusing every start.
fn host_reserve(total: u64, floor: u64) -> u64 {
    floor.max(total / 10).min(total / 2)
}

/// The local driver's budget: the daemon's machine less the Host's reserve,
/// unless the deployment states it. Disk is charged only when the daemon
/// enforces a root disk cap and the deployment says how much there is; the
/// workspace and the instance count are not charged locally.
pub fn local_budget(
    capacity: cognia_external_agent::container_backend::HostCapacity,
    config: &LocalCapacityConfig,
    storage_enforced: bool,
) -> Budget {
    let cpu_total = capacity.cpus.saturating_mul(1000);
    let memory_total = capacity.memory_bytes / (1024 * 1024);
    let cpu = config.cpu_millis.unwrap_or_else(|| {
        let reserve = config
            .reserve_cpu_millis
            .unwrap_or_else(|| host_reserve(cpu_total, HOST_RESERVE_CPU_MILLIS));
        cpu_total.saturating_sub(reserve)
    });
    let memory = config.memory_mib.unwrap_or_else(|| {
        let reserve = config
            .reserve_memory_mib
            .unwrap_or_else(|| host_reserve(memory_total, HOST_RESERVE_MEMORY_MIB));
        memory_total.saturating_sub(reserve)
    });
    Budget {
        cpu_millis: Some(cpu),
        memory_mib: Some(memory),
        ephemeral_storage_mib: config.storage_mib.filter(|_| storage_enforced),
        volume_mib: None,
        instances: None,
    }
}

/// How soon a runtime that idled out gives its CPU and memory back.
pub(super) const RUNTIME_POLL: Duration = Duration::from_secs(15);
/// How often a stopped runtime is checked for removal.
const STOPPED_POLL: Duration = Duration::from_secs(60);

/// One persistent runtime container's charge.
pub(super) struct RuntimeCharge {
    /// Bumped whenever acquisition charges the runtime as running, so a poll
    /// that read its state before a restart cannot release the new lease.
    generation: u64,
    running: bool,
    size: Resources,
    held: Option<Lease>,
}

#[cfg(test)]
impl RuntimeCharge {
    pub(super) fn generation_for_tests(&self) -> u64 {
        self.generation
    }
}

impl DockerSandboxBackend {
    /// The local driver's ledger, built on first use.
    pub(super) async fn local_ledger(&self) -> Result<&CapacityLedger, SandboxSpawnError> {
        self.local_ledger
            .get_or_try_init(|| async {
                let capacity = self.api.host_capacity().await.map_err(|error| {
                    SandboxSpawnError::fault(
                        "sandbox_daemon_unreachable",
                        format!("the container daemon did not say what it can run: {error}"),
                    )
                })?;
                let storage = self.container.storage_quota().await == StorageQuota::Enforced;
                let reserve = Resources::reserved_for(
                    &self.admission.size_classes(),
                    self.config.capacity.reserved_size_class.as_deref(),
                )
                .map_err(|error| {
                    SandboxSpawnError::refused(
                        "sandbox_capacity_config_invalid",
                        format!("{RESERVED_SIZE_CLASS_ENV}: {error}"),
                    )
                })?;
                Ok(CapacityLedger::new(
                    local_budget(capacity, &self.config.capacity, storage),
                    reserve,
                ))
            })
            .await
    }

    pub(super) async fn preparation_slot(&self) -> Arc<tokio::sync::OwnedSemaphorePermit> {
        self.adjust_preparations();
        Arc::new(
            self.prepare_slots
                .clone()
                .acquire_owned()
                .await
                .expect("preparation semaphore stays open"),
        )
    }

    /// The key holder may have returned its slot while waiting for capacity.
    /// If every slot waits behind it, even a granted lease cannot resume.
    /// Queue for the key without a slot, then regain one before doing work.
    pub(super) async fn lock_for_preparation(
        &self,
        lock: Arc<tokio::sync::Mutex<()>>,
        prepare: &mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> tokio::sync::OwnedMutexGuard<()> {
        if let Ok(guard) = lock.clone().try_lock_owned() {
            return guard;
        }
        let gave_back = prepare.take().is_some();
        let guard = lock.lock_owned().await;
        if gave_back {
            *prepare = Some(self.preparation_slot().await);
        }
        guard
    }

    /// Wait on `ledger` for `ask`, reporting the wait as a `waiting`
    /// placement and giving the preparation slot back meanwhile, so a full
    /// ledger never holds a slot other starts could prepare with.
    pub(super) async fn take_lease(
        &self,
        ledger: &CapacityLedger,
        provider: &str,
        ask: &LeaseAsk,
        reason: WaitReason,
        deadline: tokio::time::Instant,
        prepare: &mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<Lease, SandboxSpawnError> {
        let mut gave_back = false;
        let asked = std::time::Instant::now();
        let mut last: Option<WaitReport> = None;
        let leased = ledger
            .acquire(
                LeaseRequest {
                    op_id: format!("{}:{}", ask.agent_id, uuid::Uuid::new_v4()),
                    request: ask.request,
                    origin: ask.origin,
                    owner: ask.owner.clone(),
                },
                deadline.saturating_duration_since(tokio::time::Instant::now()),
                |report| {
                    gave_back |= prepare.take().is_some();
                    if let Some(sink) = ask.sink.as_ref() {
                        sink.sandbox_placement(
                            &ask.agent_id,
                            &waiting_placement(
                                provider,
                                report,
                                super::receipts::reason_name(reason),
                                None,
                            ),
                        );
                    }
                    last = Some(report.clone());
                },
            )
            .await
            .map_err(|refusal| {
                SandboxSpawnError::refused(
                    refusal.code(),
                    format!("the {provider} sandbox capacity: {refusal}"),
                )
            })?;
        if let Some(wait) = super::receipts::waited(asked.elapsed(), reason, last.as_ref()) {
            ask.waits.record(wait);
        }
        if gave_back {
            *prepare = Some(self.preparation_slot().await);
        }
        Ok(leased)
    }

    /// The session ledger of the persistent runtime `key`.
    pub(super) fn runtime_sessions(&self, key: &str) -> CapacityLedger {
        self.runtime_sessions
            .lock()
            .entry(key.to_string())
            .or_insert_with(|| {
                CapacityLedger::new(
                    Budget {
                        instances: Some(self.config.capacity.max_sessions),
                        ..Budget::default()
                    },
                    Resources::default(),
                )
            })
            .clone()
    }

    /// Record `container` as a running runtime holding `lease`, or, without
    /// one, charge it `size` past the budget when nothing charges it as
    /// running (the watcher saw it stopped while acquisition restarted it).
    pub(super) fn charge_runtime_running(
        &self,
        container: &str,
        size: Resources,
        lease: Option<Lease>,
    ) {
        let ledger = self.local_ledger.get().cloned();
        let mut charges = self.runtime_charges.lock();
        let new = !charges.contains_key(container);
        let charge = charges
            .entry(container.to_string())
            .or_insert(RuntimeCharge {
                generation: 0,
                running: false,
                size,
                held: None,
            });
        charge.size = size;
        match lease {
            Some(lease) => {
                charge.held = Some(lease);
                charge.running = true;
                charge.generation += 1;
            }
            None if !charge.running => {
                if let Some(ledger) = ledger {
                    charge.held = Some(ledger.charge_existing(
                        &format!("runtime:{container}:{}", uuid::Uuid::new_v4()),
                        size,
                        "host",
                    ));
                }
                charge.running = true;
                charge.generation += 1;
            }
            None => {}
        }
        drop(charges);
        if new {
            self.watch_runtime(container.to_string());
        }
    }

    /// Follow `container` until it is gone: once it stops, keep only its root
    /// disk charged; once it is removed, nothing.
    fn watch_runtime(&self, container: String) {
        let own = self.own.clone();
        tokio::spawn(async move {
            loop {
                let running = {
                    let Some(backend) = own.upgrade() else { return };
                    let charges = backend.runtime_charges.lock();
                    let Some(charge) = charges.get(&container) else {
                        return;
                    };
                    charge.running
                };
                tokio::time::sleep(if running { RUNTIME_POLL } else { STOPPED_POLL }).await;
                let Some(backend) = own.upgrade() else { return };
                let Some(generation) = backend
                    .runtime_charges
                    .lock()
                    .get(&container)
                    .map(|charge| charge.generation)
                else {
                    return;
                };
                let state = match backend.api.inspect_runtime(&container).await {
                    Ok(state) => state,
                    Err(error) => {
                        log::debug!(
                            "runtime {container} could not be inspected for its charge: {error}"
                        );
                        continue;
                    }
                };
                backend.settle_runtime_charge(
                    &container,
                    generation,
                    state.map(|state| state.running),
                );
            }
        });
    }

    /// Apply what the watcher saw: `None` the container is gone, `Some(false)`
    /// it stopped. Ignored when acquisition charged it again since the read.
    pub(super) fn settle_runtime_charge(
        &self,
        container: &str,
        generation: u64,
        running: Option<bool>,
    ) {
        let ledger = self.local_ledger.get().cloned();
        let mut charges = self.runtime_charges.lock();
        let Some(charge) = charges.get_mut(container) else {
            return;
        };
        if charge.generation != generation {
            return;
        }
        match running {
            None => {
                charges.remove(container);
            }
            Some(false) if charge.running => {
                charge.running = false;
                // A stopped container keeps its writable layer; only a disk
                // the daemon caps is charged at all.
                let disk = Resources {
                    ephemeral_storage_mib: charge.size.ephemeral_storage_mib,
                    ..Resources::default()
                };
                charge.held = ledger.map(|ledger| {
                    ledger.charge_existing(&format!("stopped:{container}"), disk, "host")
                });
            }
            Some(_) => {}
        }
    }

    /// After a restart: charge every persistent runtime of this deployment
    /// before anything else can start, a running one in full and a stopped
    /// one its disk.
    pub(super) async fn adopt_local_runtimes(&self) -> Vec<String> {
        if self.local_ledger().await.is_err() {
            return Vec::new();
        }
        let owned = match self.container.list_owned().await {
            Ok(owned) => owned,
            Err(error) => {
                log::warn!("persistent runtimes could not be listed for their capacity: {error}");
                return Vec::new();
            }
        };
        let mut adopted = Vec::new();
        for item in owned {
            let label = |key: &str| item.labels.get(key).map(String::as_str);
            if item.deployment() != Some(self.config.deployment_id.as_str())
                || label(PERSISTENT_RUNTIME_LABEL) != Some("1")
                || label(TASK_SHELL_RUNTIME_LABEL) == Some("1")
                || self.runtime_charges.lock().contains_key(&item.id)
            {
                continue;
            }
            let running = match self.api.inspect_runtime(&item.id).await {
                Ok(Some(state)) => state.running,
                Ok(None) => continue,
                Err(error) => {
                    log::warn!(
                        "runtime {} could not be inspected for its capacity: {error}",
                        item.id
                    );
                    continue;
                }
            };
            let size = adopted_size(&item.labels);
            self.charge_runtime_running(&item.id, size, None);
            if !running {
                let generation = self
                    .runtime_charges
                    .lock()
                    .get(&item.id)
                    .map_or(0, |charge| charge.generation);
                self.settle_runtime_charge(&item.id, generation, Some(false));
            }
            adopted.push(item.id);
        }
        adopted
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::persistent::{runtime_key, RuntimePurpose, RuntimeWait};
    use crate::docker::tests::{admitted, report, spec, Harness};
    use cognia_external_agent::container_backend::HostCapacity;

    const GIB: u64 = 1024 * 1024 * 1024;

    fn machine(cpus: u64, memory_gib: u64) -> HostCapacity {
        HostCapacity {
            cpus,
            memory_bytes: memory_gib * GIB,
        }
    }

    #[test]
    fn the_host_keeps_a_core_and_two_gib_or_a_tenth() {
        let budget = local_budget(machine(8, 16), &LocalCapacityConfig::default(), false);
        assert_eq!(budget.cpu_millis, Some(7000));
        assert_eq!(budget.memory_mib, Some(14 * 1024));
        // A tenth once that is more.
        let budget = local_budget(machine(64, 256), &LocalCapacityConfig::default(), false);
        assert_eq!(budget.cpu_millis, Some(64_000 - 6400));
        assert_eq!(budget.memory_mib, Some(256 * 1024 - 256 * 1024 / 10));
        // The workspace and the instance count are not charged locally.
        assert_eq!(budget.volume_mib, None);
        assert_eq!(budget.instances, None);
    }

    #[test]
    fn a_small_machine_keeps_at_most_half_for_the_host() {
        let budget = local_budget(machine(1, 2), &LocalCapacityConfig::default(), false);
        assert_eq!(budget.cpu_millis, Some(500));
        assert_eq!(budget.memory_mib, Some(1024));
    }

    #[test]
    fn a_deployment_can_state_the_budget_or_the_reserve() {
        let stated = LocalCapacityConfig {
            cpu_millis: Some(3000),
            reserve_memory_mib: Some(4096),
            ..LocalCapacityConfig::default()
        };
        let budget = local_budget(machine(8, 16), &stated, false);
        assert_eq!(
            budget.cpu_millis,
            Some(3000),
            "a stated budget is not reduced again"
        );
        assert_eq!(budget.memory_mib, Some(12 * 1024));
    }

    #[test]
    fn disk_is_charged_only_where_the_daemon_caps_it_and_its_size_is_known() {
        let config = LocalCapacityConfig {
            storage_mib: Some(100_000),
            ..LocalCapacityConfig::default()
        };
        assert_eq!(
            local_budget(machine(8, 16), &config, true).ephemeral_storage_mib,
            Some(100_000)
        );
        assert_eq!(
            local_budget(machine(8, 16), &config, false).ephemeral_storage_mib,
            None
        );
        assert_eq!(
            local_budget(machine(8, 16), &LocalCapacityConfig::default(), true)
                .ephemeral_storage_mib,
            None
        );
    }

    #[test]
    fn the_budget_variables_are_positive_integers() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| value.to_string())
            }
        };
        assert_eq!(
            LocalCapacityConfig::from_lookup(env(&[])).unwrap(),
            LocalCapacityConfig::default()
        );
        let read = LocalCapacityConfig::from_lookup(env(&[
            (CPU_MILLIS_ENV, "6000"),
            (MAX_SESSIONS_ENV, "2"),
            (STORAGE_MIB_ENV, " "),
        ]))
        .unwrap();
        assert_eq!(read.cpu_millis, Some(6000));
        assert_eq!(read.max_sessions, 2);
        assert_eq!(read.storage_mib, None);
        for bad in ["0", "-1", "two"] {
            let error = LocalCapacityConfig::from_lookup(move |name: &str| {
                (name == MEMORY_MIB_ENV).then(|| bad.to_string())
            })
            .unwrap_err();
            assert!(error.contains(MEMORY_MIB_ENV), "{error}");
        }
    }

    fn runner() -> RunnerSpec {
        RunnerSpec {
            name: "agent".into(),
            image: "image".into(),
            cmd: vec!["init-agent".into(), "--".into(), "sh".into()],
            env: Vec::new(),
            workspace_env: BTreeMap::new(),
            working_dir: WORKSPACE_TARGET.into(),
            mount: None,
            seccomp_json: None,
            memory_bytes: 3 * 1024 * 1024 * 1024,
            nano_cpus: 1_500_000_000,
            pids_limit: 512,
            storage_bytes: Some(8 * 1024 * 1024 * 1024),
            network_mode: "none".into(),
            labels: BTreeMap::new(),
            entrypoint: None,
            user: None,
            extra_mounts: Vec::new(),
            runtime: None,
            cap_drop: Vec::new(),
            cap_add: Vec::new(),
            read_only_rootfs: false,
            tmpfs: Vec::new(),
            writable_dirs: Vec::new(),
        }
    }

    #[test]
    fn a_spec_asks_for_its_size_classes_cpu_memory_and_root_disk() {
        let mut spec = runner();
        assert_eq!(
            spec_request(&spec),
            Resources {
                cpu_millis: 1500,
                memory_mib: 3 * 1024,
                ephemeral_storage_mib: 8 * 1024,
                volume_mib: 0,
                instances: 1,
            }
        );
        spec.storage_bytes = None;
        assert_eq!(spec_request(&spec).ephemeral_storage_mib, 0);
        spec.labels.insert("cognia.ephemeral-mib".into(), "512".into());
        spec.labels.insert("cognia.writable-mib".into(), "100".into());
        assert_eq!(spec_request(&spec).ephemeral_storage_mib, 512);
        assert_eq!(spec_request(&spec).volume_mib, 100);
    }

    // Poll the actual acquisition up to the point it queues. No sleeps or
    // assumptions about Tokio task ordering are needed to stage contention.
    async fn assert_waiting(future: impl std::future::Future) {
        tokio::select! {
            biased;
            _ = future => panic!("expected acquisition to be waiting"),
            _ = std::future::ready(()) => {}
        }
    }

    fn task_shell_backend() -> (
        Arc<DockerSandboxBackend>,
        EnvironmentSpec,
        Arc<tokio::sync::Mutex<()>>,
    ) {
        let environment = spec(EgressTier::Off, None);
        let backend = Harness::new(
            admitted(environment.clone(), IsolationTier::Container),
            report(Vec::new(), Vec::new()),
            0,
        )
        .backend;
        let key = runtime_key(&runner(), &environment, RuntimePurpose::TaskShell).unwrap();
        let lock = backend.stage_lock(&format!("runtime:{key}"));
        (backend, environment, lock)
    }

    async fn capacity_resume() -> (usize, Option<Duration>) {
        let (backend, environment, lock) = task_shell_backend();
        let slots = &backend.prepare_slots;
        let slot = || Some(Arc::new(slots.clone().try_acquire_owned().unwrap()));
        let mut prepare = slot();
        let guard = lock.lock().await;
        let ledger = CapacityLedger::new(
            Budget {
                instances: Some(1),
                ..Budget::default()
            },
            Resources::default(),
        );
        let ask = LeaseAsk {
            request: spec_request(&runner()),
            origin: Origin::Derived,
            owner: HOST_OWNER.into(),
            agent_id: "leader".into(),
            sink: None,
            waits: WaitLog::default(),
        };
        let held = ledger.charge_existing("busy", ask.request, HOST_OWNER);
        let mut leader = Box::pin(backend.take_lease(
            &ledger,
            LOCAL_PROVIDER,
            &ask,
            WaitReason::Ledger,
            tokio::time::Instant::now() + Duration::from_secs(60),
            &mut prepare,
        ));
        assert_waiting(&mut leader).await;
        assert_eq!(ledger.view().waiting_derived, 1);
        assert_eq!(slots.available_permits(), MAX_CONCURRENT_PREPARES);
        let mut permits = Vec::from_iter((0..MAX_CONCURRENT_PREPARES).map(|_| slot()));
        let mut followers = Vec::new();
        for permit in &mut permits {
            let mut follower = Box::pin(backend.acquire_runtime(
                runner(),
                None,
                &environment,
                RuntimePurpose::TaskShell,
                RuntimeWait::unreported(permit),
            ));
            assert_waiting(&mut follower).await;
            followers.push(follower);
        }
        let free = slots.available_permits();
        let started = std::time::Instant::now();
        drop(held);
        let resumed = tokio::time::timeout(Duration::from_millis(100), leader)
            .await
            .ok()
            .map(|result| {
                let elapsed = started.elapsed();
                drop(result.unwrap());
                assert!(prepare.is_some());
                elapsed
            });
        drop(prepare);
        drop(followers);
        drop(permits);
        drop(guard);
        assert_eq!(slots.available_permits(), MAX_CONCURRENT_PREPARES);
        assert_eq!(ledger.view().held.instances, 0);
        assert!(lock.try_lock().is_ok());
        (free, resumed)
    }

    #[tokio::test(start_paused = true)]
    async fn a_capacity_grant_can_resume_with_a_full_cohort_of_key_waiters() {
        let (free, resumed) = capacity_resume().await;
        assert!(
            resumed.is_some(),
            "same-key waiters blocked a granted lease"
        );
        assert_eq!(free, MAX_CONCURRENT_PREPARES);
    }

    #[tokio::test]
    async fn cancelling_during_slot_reacquisition_releases_the_runtime_key() {
        let (backend, environment, lock) = task_shell_backend();
        let guard = lock.lock().await;
        let slots = &backend.prepare_slots;
        let mut prepare = Some(Arc::new(slots.clone().try_acquire_owned().unwrap()));
        let mut follower = Box::pin(backend.acquire_runtime(
            runner(),
            None,
            &environment,
            RuntimePurpose::TaskShell,
            RuntimeWait::unreported(&mut prepare),
        ));
        assert_waiting(&mut follower).await;
        let busy = slots
            .try_acquire_many(MAX_CONCURRENT_PREPARES as u32)
            .expect("a queued start returns its slot");
        drop(guard);
        assert_waiting(&mut follower).await;
        assert!(lock.try_lock().is_err());
        drop(follower);
        assert!(lock.try_lock().is_ok());
        assert!(prepare.is_none());
        drop(busy);
        assert_eq!(slots.available_permits(), MAX_CONCURRENT_PREPARES);
    }

    #[tokio::test]
    #[ignore = "real-clock capacity grant benchmark"]
    async fn measure_capacity_resume_under_key_contention() {
        for i in 0..32 {
            let (free, resumed) = capacity_resume().await;
            if i >= 2 {
                eprintln!(
                    "sample={} free={free} resume_ns={:?}",
                    i - 1,
                    resumed.map(|d| d.as_nanos())
                );
            }
        }
    }

    #[test]
    fn an_adopted_runtime_is_charged_the_size_its_label_records() {
        let size = Resources {
            cpu_millis: 2000,
            memory_mib: 4096,
            ephemeral_storage_mib: 10_240,
            volume_mib: 20_480,
            instances: 1,
        };
        let labels = BTreeMap::from([(SIZE_LABEL.to_string(), size_label(&size))]);
        assert_eq!(size_label(&size), "2000-4096-10240-20480");
        assert_eq!(adopted_size(&labels), size);
        // One created before the label existed counts as an instance.
        assert_eq!(
            adopted_size(&BTreeMap::new()),
            Resources {
                instances: 1,
                ..Resources::default()
            }
        );
    }
}

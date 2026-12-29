//! The Step ① sandbox driver: one container per agent on one Docker daemon
//! (ADR-0182/0183).
//!
//! A spawn that carries a placement takes this path instead of the legacy
//! runner. What happens, in order:
//!
//! 1. ask the daemon which OCI runtimes it has, so admission knows what
//!    isolation tiers can actually be attested;
//! 2. re-admit the spec ([`crate::admission`]);
//! 3. stage the agent bundle's libc-independent half into a named volume;
//! 4. run [`cognia_sandboxd`]'s `probe` inside the user's image, with that
//!    volume mounted read-only, to learn its libc, its shell, the target user
//!    and which bundled commands it can run;
//! 5. map the spawn's command onto one of those ([`crate::command`]);
//! 6. stage the probed libc tree into the volume the agent will mount;
//! 7. start the user's image with `init-agent` as its entrypoint, which
//!    switches to the target user and execs the agent with inherited stdio —
//!    so ACP over container attach works exactly as it does for the legacy
//!    runner, and [`RunnerRegistry`] handles the agent identically.
//!
//! Steps 3, 4 and 6 are skipped once their results are on the daemon: the
//! volumes are reference-counted by name and the probe is cached per (user
//! image, bundle) in the environment store.
//!
//! # Transitional in Step ①
//!
//! Two things here are deliberately weaker than ADR-0182's end state, are
//! labeled as such on the type, in the placement the UI renders, and in a test:
//!
//! - **Egress.** `off` cuts networking. Local `allowlist` uses network=none
//!   and a container-owned exec relay to the Host FilteringProxy. Execution
//!   waits for a versioned lease handshake; `on` keeps the configured network.
//! - **Agent rootfs.** Helper containers (`install`, `probe`) are closed
//!   programs and run `cap-drop ALL` + a read-only rootfs. The agent
//!   container keeps a writable rootfs: the image is user-authored, its own
//!   entrypoint conventions and mid-task package installs write where they
//!   will, and the spec has no channel yet to declare writable roots. What it
//!   does get is `cap-drop ALL` plus the few capabilities `init-agent`
//!   needs, `no-new-privileges`, and the size class's PID/CPU/memory bounds.
//!
//! [`container_env`] drops the ambient-credential names the local launcher
//! clears (`cognia_sandboxd::env::AMBIENT_CREDENTIAL_ENV`) before the
//! container sees them, so `init-agent` also scrubs an image-baked copy. A
//! managed gateway task's lease (`COGNIA_GATEWAY_TASK_CONFIG` /
//! `COGNIA_GATEWAY_TOKEN`) is not in that list — it is minted per task and is
//! exactly the ingress the ambient names would bypass. The placement says
//! In multi-tenant mode `credentials.mode` distinguishes brokered leases,
//! injected plaintext/configuration readable by the child, and no credentials
//! (Rule 7). Single-user reports retain `gateway-lease` / `none` exactly.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Duration;

use async_trait::async_trait;
use cognia_environment::image::PinnedImage;
use cognia_environment::spec::{
    DeclaredUser, EgressTier, EnvironmentSpec, IsolationTier, SandboxLifecycleKind, SpecUser,
};
use cognia_exec_sandbox::types::NetworkPolicy;
use cognia_external_agent::container_backend::{
    default_instance_id, deployment_id_from_env, ownership_labels, reap_owned_orphans,
    remove_owned, sanitize_container_name, ContainerApi, RegistryAuth, RunnerAttachments,
    RunnerEvent, RunnerHostSettings, RunnerMount, RunnerRegistry, RunnerReservation,
    RunnerRunError, RunnerSpec, RunningRunner, SandboxDockerApi, StorageQuota, VolumeMount,
    VolumeRemoval, DEPLOYMENT_LABEL, OWNER_LABEL, OWNER_VALUE, SCHEMA_LABEL, SCHEMA_VERSION,
    WORKSPACE_TARGET,
};
use cognia_external_agent::exec_backend::ExecBackend;
use cognia_external_agent::process::{
    ExternalAgentEventSink, ExternalAgentProcessState, ExternalAgentSandboxPolicy,
    ExternalAgentSpawnConfig, SandboxNetworkMode,
};
use cognia_external_agent::sandbox_receipt::{FilesRecovery, StartKind};
use cognia_external_agent::sandbox_routing_backend::{
    SandboxExecBackend, SandboxPlacement, SandboxSpawnError,
};
use cognia_sandboxd::env::{
    encode_runtime_config_env, LifecyclePhase, RuntimeConfigV1, AMBIENT_CREDENTIAL_ENV,
};
use cognia_sandboxd::layout::{Libc, INJECTION_ROOT};
use cognia_sandboxd::passwd::UserSpec;
use cognia_sandboxd::probe::{Ownership, ProbeCode, ProbeReport, PROBE_REPORT_VERSION};
use parking_lot::Mutex;
use serde_json::{json, Value};

pub use self::leases::{
    local_budget, LocalCapacityConfig, CPU_MILLIS_ENV, DEFAULT_MAX_SESSIONS, MAX_SESSIONS_ENV,
    MEMORY_MIB_ENV, RESERVE_CPU_MILLIS_ENV, RESERVE_MEMORY_MIB_ENV, SIZE_LABEL, STORAGE_MIB_ENV,
};
use crate::admission::{AdmittedSandbox, SandboxAdmission};
use crate::capacity::{CapacityLedger, Lease, Origin};
use crate::command::{bundled_invocation, BundledInvocation};
use crate::probe_cache::ProbeCacheEntry;
use crate::status::SandboxDriverStatus;

mod egress;
mod leases;
mod persistent;
mod ports;
mod receipts;
mod remote_prep;
mod retained_tasks;
mod services;
mod snapshots;
mod task_shell;

pub use remote_prep::{EXPIRES_AT_LABEL, PROVIDER_LABEL};

/// Label carrying the bundle digest a staged volume holds, so a sweep can tell
/// a volume for a retired bundle from one still in use.
pub const BUNDLE_DIGEST_LABEL: &str = "cognia.bundle-digest";

/// Label carrying which stage a volume holds (`core`, `glibc`, `musl`).
pub const BUNDLE_STAGE_LABEL: &str = "cognia.bundle-stage";

pub use crate::probe_cache::PROBE_CACHE_VERSION;

/// The uid a plain-container sandbox runs as when nothing declares a user
/// (ADR-0183 "Which user the agent runs as").
pub const CONTAINER_TIER_UID: u32 = 10001;

/// The OCI runtime a gVisor sandbox asks the daemon for.
pub const GVISOR_RUNTIME: &str = "runsc";

/// How this driver names itself to a console.
pub const DRIVER_NAME: &str = "docker";

/// Staging copies a few hundred MiB between local filesystems.
const STAGE_TIMEOUT: Duration = Duration::from_secs(300);

/// The probe reads a handful of files and writes one marker.
const PROBE_TIMEOUT: Duration = Duration::from_secs(120);

/// How much of a helper container's output is kept. A probe report is a few
/// KiB; anything near this is a container printing something else entirely.
const MAX_CAPTURED_OUTPUT: usize = 1024 * 1024;

/// Bound preparation pressure, not the number of running agents. Waiting
/// spawns retain their identity and remain cancellable.
const MAX_CONCURRENT_PREPARES: usize = 4;
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(30);

/// How this Host lays out sandbox containers. The workspace, limits and
/// network defaults are the legacy runner's, read from the same variables, so
/// the two can never disagree about where a workspace is.
#[derive(Clone, Debug)]
pub struct DockerSandboxConfig {
    pub deployment_id: String,
    /// Identifies THIS process on every container it creates.
    pub instance_id: String,
    pub host: RunnerHostSettings,
    /// The local driver's capacity budget and session bound (ADR-0269).
    pub capacity: LocalCapacityConfig,
}

impl DockerSandboxConfig {
    /// The configuration of a driver over a remote provider (ADR-0221). A
    /// remote instance mounts nothing from this Host and its bounds come
    /// from the size class, so the runner settings are inert placeholders:
    /// no workspace root, no Host network, the default PID bound.
    pub fn remote(deployment_id: &str) -> Result<Self, String> {
        Ok(Self {
            deployment_id: deployment_id_from_env(deployment_id)?,
            instance_id: default_instance_id(),
            host: RunnerHostSettings {
                workspaces_dir: std::path::PathBuf::from(WORKSPACE_TARGET),
                workspaces_volume: None,
                seccomp_json: None,
                memory_bytes: 0,
                nano_cpus: 0,
                pids_limit: 512,
                network_mode: "none".to_string(),
            },
            capacity: LocalCapacityConfig::default(),
        })
    }

    pub fn from_env(default_deployment_id: &str) -> Result<Self, String> {
        Ok(Self {
            deployment_id: deployment_id_from_env(default_deployment_id)?,
            instance_id: default_instance_id(),
            host: RunnerHostSettings::from_env()?,
            capacity: LocalCapacityConfig::from_env()?,
        })
    }
}

/// Which half of the bundle a volume holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    /// The manifest, the supervisor, the static tools and the CA bundle. What
    /// the probe needs, and all it is allowed to see.
    Core,
    /// Core plus one libc tree: what an agent mounts. Core is staged into it
    /// as well rather than nested under a second mount, so each volume the
    /// agent container mounts is self-contained.
    Libc(Libc),
}

impl Stage {
    fn suffix(self) -> &'static str {
        match self {
            Self::Core => "core",
            Self::Libc(libc) => libc.as_str(),
        }
    }

    /// The `install` invocations that fill a volume of this stage, in order.
    fn installs(self) -> Vec<Vec<String>> {
        let core = vec![
            "install".to_string(),
            "--stage".to_string(),
            "core".to_string(),
        ];
        match self {
            Self::Core => vec![core],
            Self::Libc(libc) => vec![
                core,
                vec![
                    "install".to_string(),
                    "--stage".to_string(),
                    "libc".to_string(),
                    "--libc".to_string(),
                    libc.as_str().to_string(),
                ],
            ],
        }
    }
}

/// Why a helper container did not produce a result.
enum RunFailure {
    /// The image is not on the daemon and could not be pulled.
    Pull(String),
    /// The daemon refused to create or start the container.
    Start(String),
    Timeout,
    Egress(SandboxSpawnError),
}

struct Completed {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    code: Option<i64>,
}

impl Completed {
    fn stderr_tail(&self) -> String {
        let text = String::from_utf8_lossy(&self.stderr);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            String::from_utf8_lossy(&self.stdout).trim().to_string()
        } else {
            trimmed.to_string()
        }
    }
}

/// One container per agent, on one Docker daemon.
pub struct DockerSandboxBackend {
    api: Arc<dyn SandboxDockerApi>,
    /// The same daemon through the narrower trait the shared helpers take.
    container: Arc<dyn ContainerApi>,
    admission: Arc<dyn SandboxAdmission>,
    config: DockerSandboxConfig,
    workspace_roots: Option<std::path::PathBuf>,
    runners: RunnerRegistry,
    /// One lock per bundle volume: `install` stages through a pid-derived
    /// name, and every staging container is PID 1, so two concurrent installs
    /// into one volume would share it.
    stage_locks: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
    /// Preparation holds a shared lease across gaps between Docker mounts.
    /// A sweep takes an exclusive lease before deleting a retired bundle.
    bundle_locks: Mutex<HashMap<String, Weak<tokio::sync::RwLock<()>>>>,
    snapshot_workspace_locks: Mutex<HashMap<String, Weak<tokio::sync::RwLock<()>>>>,
    prepare_slots: Arc<tokio::sync::Semaphore>,
    port_slots: Arc<tokio::sync::Semaphore>,
    service_bridges: Mutex<HashMap<String, services::ServiceLease>>,
    egress_leases: Mutex<HashMap<String, egress::EgressLease>>,
    retained_tasks: Mutex<retained_tasks::RetainedTasks>,
    snapshot_forks: Mutex<snapshots::ForkIndex>,
    pending_tool_hosts: Mutex<HashMap<String, services::PendingToolHost>>,
    /// Per-exec cancellation triggers keyed by `operation_id` for task shells (X8).
    /// Each entry carries a unique monotonic token so concurrent/duplicate
    /// operation IDs never overwrite or prematurely drop another run's trigger.
    task_shell_cancels: Mutex<HashMap<String, Vec<(u64, tokio::sync::watch::Sender<bool>)>>>,
    next_task_shell_cancel_token: std::sync::atomic::AtomicU64,
    own: Weak<Self>,
    /// Volumes this process has already filled. The install itself is
    /// idempotent (it records the manifest digest in a marker), so this only
    /// saves a container start.
    staged: Mutex<BTreeSet<String>>,
    /// Present when the container surface is a remote provider (ADR-0221):
    /// preparation provisions instances instead of staging volumes.
    remote: Option<remote_prep::RemoteParts>,
    /// The local driver's capacity ledger (ADR-0269), built from the
    /// daemon's `/info` the first time a start needs it.
    local_ledger: tokio::sync::OnceCell<CapacityLedger>,
    /// Persistent runtime containers this process charges, by container id.
    runtime_charges: Mutex<HashMap<String, leases::RuntimeCharge>>,
    /// The session ledger of each persistent runtime, by runtime key.
    runtime_sessions: Mutex<HashMap<String, CapacityLedger>>,
}

impl DockerSandboxBackend {
    pub fn new(
        api: Arc<dyn SandboxDockerApi>,
        admission: Arc<dyn SandboxAdmission>,
        config: DockerSandboxConfig,
    ) -> Arc<Self> {
        Self::build(api, admission, config, None)
    }

    fn build(
        api: Arc<dyn SandboxDockerApi>,
        admission: Arc<dyn SandboxAdmission>,
        config: DockerSandboxConfig,
        remote: Option<remote_prep::RemoteParts>,
    ) -> Arc<Self> {
        let roots = std::env::var_os("COGNIA_WORKSPACE_ROOTS_DIR").map(std::path::PathBuf::from);
        Self::build_with_roots(api, admission, config, remote, roots)
    }

    fn build_with_roots(
        api: Arc<dyn SandboxDockerApi>,
        admission: Arc<dyn SandboxAdmission>,
        config: DockerSandboxConfig,
        remote: Option<remote_prep::RemoteParts>,
        workspace_roots: Option<std::path::PathBuf>,
    ) -> Arc<Self> {
        let container: Arc<dyn ContainerApi> = api.clone();
        let prepares = remote
            .as_ref()
            .and_then(|parts| parts.provisioner.max_concurrent_prepares())
            .map(usize::from)
            .unwrap_or(MAX_CONCURRENT_PREPARES);
        Arc::new_cyclic(|own| Self {
            own: own.clone(),
            runners: RunnerRegistry::new(Arc::clone(&container)),
            api,
            container,
            admission,
            config,
            workspace_roots,
            stage_locks: Mutex::new(HashMap::new()),
            bundle_locks: Mutex::new(HashMap::new()),
            snapshot_workspace_locks: Mutex::new(HashMap::new()),
            prepare_slots: Arc::new(tokio::sync::Semaphore::new(prepares)),
            staged: Mutex::new(BTreeSet::new()),
            port_slots: Arc::new(tokio::sync::Semaphore::new(64)),
            service_bridges: Mutex::new(HashMap::new()),
            egress_leases: Mutex::new(HashMap::new()),
            retained_tasks: Mutex::new(retained_tasks::RetainedTasks::default()),
            snapshot_forks: Mutex::new(snapshots::ForkIndex::default()),
            pending_tool_hosts: Mutex::new(HashMap::new()),
            task_shell_cancels: Mutex::new(HashMap::new()),
            next_task_shell_cancel_token: std::sync::atomic::AtomicU64::new(1),
            remote,
            local_ledger: tokio::sync::OnceCell::new(),
            runtime_charges: Mutex::new(HashMap::new()),
            runtime_sessions: Mutex::new(HashMap::new()),
        })
    }

    /// Tiers this daemon can attest. A plain container always; gVisor when
    /// `runsc` is registered, which is how a single-host deployment offers the
    /// stronger tier without being configured for it (ADR-0182).
    pub async fn available_tiers(&self) -> Result<Vec<IsolationTier>, SandboxSpawnError> {
        if let Some(remote) = self.remote.as_ref() {
            return remote.provisioner.tiers().await;
        }
        let runtimes = self.api.runtimes().await.map_err(|error| {
            SandboxSpawnError::fault(
                "sandbox_daemon_unreachable",
                format!("the container daemon did not answer: {error}"),
            )
        })?;
        let mut tiers = vec![IsolationTier::Container];
        if runtimes.iter().any(|name| name == GVISOR_RUNTIME) {
            tiers.push(IsolationTier::Gvisor);
        }
        Ok(tiers)
    }

    fn volume_name(&self, bundle_digest: &str, stage: Stage) -> String {
        format!(
            "cognia-{}-bundle-{}-{}",
            self.config.deployment_id,
            digest12(bundle_digest),
            stage.suffix()
        )
    }

    /// Labels for a bundle volume. Unlike a container it carries no instance
    /// label: a volume is shared by every process of this deployment, which is
    /// what makes staging a once-per-bundle cost rather than a per-boot one.
    fn volume_labels(&self, bundle_digest: &str, stage: Stage) -> BTreeMap<String, String> {
        BTreeMap::from([
            (OWNER_LABEL.to_string(), OWNER_VALUE.to_string()),
            (
                DEPLOYMENT_LABEL.to_string(),
                self.config.deployment_id.clone(),
            ),
            (SCHEMA_LABEL.to_string(), SCHEMA_VERSION.to_string()),
            (BUNDLE_DIGEST_LABEL.to_string(), bundle_digest.to_string()),
            (BUNDLE_STAGE_LABEL.to_string(), stage.suffix().to_string()),
        ])
    }

    fn stage_lock(&self, volume: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.stage_locks.lock();
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(volume).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(volume.to_string(), Arc::downgrade(&lock));
        lock
    }

    fn bundle_lock(&self, digest: &str) -> Arc<tokio::sync::RwLock<()>> {
        let mut locks = self.bundle_locks.lock();
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(digest).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(tokio::sync::RwLock::new(()));
        locks.insert(digest.to_string(), Arc::downgrade(&lock));
        lock
    }

    /// Fill (or confirm) the volume for `stage` and return its name.
    async fn ensure_staged(
        &self,
        bundle: &PinnedImage,
        stage: Stage,
        leases: OperationLeases,
    ) -> Result<String, SandboxSpawnError> {
        let volume = self.volume_name(&bundle.digest, stage);
        if self.staged.lock().contains(&volume) {
            return Ok(volume);
        }
        let lock = self.stage_lock(&volume);
        let guard = Arc::new(lock.lock_owned().await);
        if self.staged.lock().contains(&volume) {
            return Ok(volume);
        }

        self.api
            .ensure_volume(&volume, &self.volume_labels(&bundle.digest, stage))
            .await
            .map_err(|error| {
                SandboxSpawnError::fault(
                    "sandbox_volume_unavailable",
                    format!("the bundle volume {volume} could not be created: {error}"),
                )
            })?;

        let auth = self.admission.registry_auth(&bundle.registry)?;
        for install in stage.installs() {
            let spec = RunnerSpec {
                workspace_env: BTreeMap::new(),
                name: sanitize_container_name(&format!("stage-{volume}-{}", install[2])),
                image: bundle.canonical(),
                // The bundle image's own entrypoint is the supervisor.
                entrypoint: None,
                cmd: install
                    .iter()
                    .cloned()
                    .chain([
                        "--from".to_string(),
                        cognia_sandboxd::layout::BUNDLE_ROOT.to_string(),
                        "--to".to_string(),
                        INJECTION_ROOT.to_string(),
                    ])
                    .collect(),
                env: Vec::new(),
                working_dir: "/".to_string(),
                // No workspace: staging reads the bundle image and writes the
                // volume, and must not be able to touch project files.
                mount: None,
                seccomp_json: self.config.host.seccomp_json.clone(),
                memory_bytes: self.config.host.memory_bytes,
                nano_cpus: self.config.host.nano_cpus,
                pids_limit: self.config.host.pids_limit,
                storage_bytes: None,
                // Nothing in `install` talks to the network; the daemon pulls.
                network_mode: "none".to_string(),
                labels: ownership_labels(
                    &format!("bundle-stage-{}", stage.suffix()),
                    &self.config.instance_id,
                    &self.config.deployment_id,
                ),
                user: Some("0".to_string()),
                extra_mounts: vec![VolumeMount {
                    volume: volume.clone(),
                    target: INJECTION_ROOT.to_string(),
                    read_only: false,
                }],
                runtime: None,
                // `install` writes only inside the mounted volume and the
                // files it creates are root-owned, so it needs no
                // capabilities and no writable rootfs at all.
                cap_drop: vec!["ALL".to_string()],
                cap_add: Vec::new(),
                read_only_rootfs: true,
                tmpfs: vec!["/tmp".to_string()],
                writable_dirs: Vec::new(),
            };
            let completed = self
                .run_once(
                    spec,
                    auth.clone(),
                    STAGE_TIMEOUT,
                    OperationLeases {
                        _stage: Some(guard.clone()),
                        ..leases.clone()
                    },
                )
                .await
                .map_err(|failure| match failure {
                    RunFailure::Egress(error) => error,
                    RunFailure::Pull(error) => SandboxSpawnError::fault(
                        "bundle_unavailable",
                        format!("the agent bundle image could not be pulled: {error}"),
                    ),
                    RunFailure::Start(error) => SandboxSpawnError::fault(
                        "sandbox_bundle_stage_failed",
                        format!("the bundle staging container did not start: {error}"),
                    ),
                    RunFailure::Timeout => SandboxSpawnError::fault(
                        "sandbox_bundle_stage_failed",
                        "staging the agent bundle timed out".to_string(),
                    ),
                })?;
            if completed.code != Some(0) {
                return Err(SandboxSpawnError::fault(
                    "sandbox_bundle_stage_failed",
                    format!(
                        "staging the agent bundle exited {:?}: {}",
                        completed.code,
                        completed.stderr_tail()
                    ),
                ));
            }
        }
        self.staged.lock().insert(volume.clone());
        Ok(volume)
    }

    /// The probe report for this (user image, bundle, user) — cached when one
    /// is still valid, and run in the user's image when not.
    async fn probe_image(
        &self,
        admitted: &AdmittedSandbox,
        core_volume: &str,
        mount: &RunnerMount,
        cwd: &str,
        target: (&UserSpec, bool),
        leases: OperationLeases,
    ) -> Result<ProbeReport, SandboxSpawnError> {
        let (user, match_owner) = target;
        let image = self.admission.runtime_image(&admitted.spec)?;
        let image_digest = admitted
            .spec
            .image
            .registry_image()
            .map(|image| image.digest)
            .or_else(|| admitted.spec.image.image_id().map(str::to_string))
            .expect("validated image identity");
        let bundle = admitted.admission.bundle.image();

        let owner = host_owner(Path::new(cwd));
        // What a tenant's workspace or a read-only mount answers is true for
        // that start only: it is neither read from the cache nor recorded.
        let reusable = !self.multi_tenant() && !matches!(mount, RunnerMount::ReadOnly { .. });
        let mut leases = leases;
        if reusable {
            // Recheck after waiting: another cold spawn may have populated the
            // cache. Still validate the user and workspace owner on every hit.
            let lock = self.stage_lock(&format!("probe:{}:{}", image_digest, bundle.digest));
            leases._stage = Some(Arc::new(lock.lock_owned().await));
            let cached = self
                .admission
                .cached_probe(&image_digest, &bundle.digest)
                .and_then(|entry| cached_report(&entry, user, match_owner, owner));
            if let Some(report) = cached {
                return refuse_probe(&report).map_or(Ok(report), Err);
            }
        }
        // The probe proves the workspace writable with a marker file whose name
        // is the same in every container, so one workspace is probed at a time.
        let lock = self.stage_lock(&format!("probe-mount:{mount:?}"));
        leases._mount = Some(Arc::new(lock.lock_owned().await));

        let mut cmd = vec![
            "probe".to_string(),
            "--root".to_string(),
            "/".to_string(),
            "--bundle".to_string(),
            INJECTION_ROOT.to_string(),
            "--workspace".to_string(),
            WORKSPACE_TARGET.to_string(),
            // Print the report instead of writing it: every volume the probe
            // container mounts is read-only.
            "--out".to_string(),
            "-".to_string(),
            "--user".to_string(),
            user.to_string(),
        ];
        if match_owner {
            cmd.push("--match-workspace-owner".to_string());
        }

        let mut spec = RunnerSpec {
            workspace_env: BTreeMap::new(),
            name: sanitize_container_name(&format!("probe-{}", digest12(&image_digest))),
            image: image.clone(),
            entrypoint: Some(vec![format!("{INJECTION_ROOT}/bin/cognia-sandboxd")]),
            cmd,
            env: Vec::new(),
            working_dir: "/".to_string(),
            // The workspace is mounted as the agent will have it: permission
            // bits say nothing about a read-only mount, so the probe proves
            // writability by writing, and needs the real thing to do it.
            mount: Some(mount.clone()),
            seccomp_json: self.config.host.seccomp_json.clone(),
            memory_bytes: self.config.host.memory_bytes,
            nano_cpus: self.config.host.nano_cpus,
            pids_limit: self.config.host.pids_limit,
            storage_bytes: None,
            network_mode: "none".to_string(),
            labels: ownership_labels(
                "image-probe",
                &self.config.instance_id,
                &self.config.deployment_id,
            ),
            // Root, so it can read `/etc/passwd` and answer for a user other
            // than itself. It reads the image and writes one marker file.
            user: Some("0".to_string()),
            extra_mounts: vec![VolumeMount {
                volume: core_volume.to_string(),
                target: INJECTION_ROOT.to_string(),
                read_only: true,
            }],
            runtime: runtime_for(admitted.admission.actual_tier),
            // The probe reads the image and writes its writability marker
            // into the workspace mount — as root, into a directory owned by
            // the target uid, which takes DAC_OVERRIDE. Everything else is
            // dropped, and nothing outside the mounts is writable.
            cap_drop: vec!["ALL".to_string()],
            cap_add: vec!["DAC_OVERRIDE".to_string()],
            read_only_rootfs: true,
            tmpfs: vec!["/tmp".to_string()],
            writable_dirs: Vec::new(),
        };

        if self.multi_tenant() {
            let decision = cognia_external_agent::spawn_authority::execution_admission()
                .ok_or_else(|| SandboxSpawnError::refused("placement_binding_required", "missing probe authority"))?;
            apply_organization_limits(&mut spec, &decision.binding, &admitted.admission.size_class)?;
        }
        let auth = admitted
            .spec
            .image
            .registry_image()
            .map(|image| self.admission.registry_auth(&image.registry))
            .transpose()?
            .flatten();
        let completed = self
            .run_once(
                spec,
                auth,
                PROBE_TIMEOUT,
                leases,
            )
            .await
            .map_err(|failure| match failure {
                // An image that cannot be pulled is an answer about the image,
                // not about the infrastructure: running somewhere else would
                // silently do less than the project asked for.
                RunFailure::Egress(error) => error,
                RunFailure::Pull(error) => SandboxSpawnError::refused(
                    "sandbox_image_unavailable",
                    format!("{} could not be pulled: {error}", image),
                ),
                RunFailure::Start(error) => SandboxSpawnError::fault(
                    "sandbox_container_start_failed",
                    format!("the probe container did not start: {error}"),
                ),
                RunFailure::Timeout => SandboxSpawnError::refused(
                    "sandbox_probe_timeout",
                    format!("probing {} timed out", image),
                ),
            })?;

        let report = interpret_probe(&completed, &image)?;
        if self.multi_tenant() && report.user.as_ref().is_none_or(|user|
            user.uid != CONTAINER_TIER_UID || user.gid != CONTAINER_TIER_UID ||
            user.groups.iter().any(|group| *group != CONTAINER_TIER_UID)) {
            return Err(SandboxSpawnError::refused("sandbox_user_mismatch", "probe cannot attest the fixed non-root identity"));
        }

        // A workspace problem belongs to this workspace, not to the image, so
        // it is never what a later spawn reads back.
        if reusable
            && !report
                .problems
                .iter()
                .any(|problem| problem.code == ProbeCode::WorkspaceNotWritable)
        {
            self.admission.record_probe(
                &image_digest,
                &bundle.digest,
                &cache_entry(user, match_owner, owner, &report),
            );
        }
        refuse_probe_for_mount(&report, matches!(mount, RunnerMount::ReadOnly { .. })).map_or(Ok(report), Err)
    }

    /// Own the entire helper operation. A cancelled receiver stops waiting
    /// immediately, but the worker retains scheduling and volume leases until
    /// an already-submitted create settles and its container is removed.
    async fn run_once(
        &self,
        spec: RunnerSpec,
        auth: Option<RegistryAuth>,
        timeout: Duration,
        leases: OperationLeases,
    ) -> Result<Completed, RunFailure> {
        let backend = self.own.upgrade().expect("backend owned during operation");
        let (mut result_tx, result_rx) = tokio::sync::oneshot::channel();
        let admission = cognia_external_agent::spawn_authority::execution_admission();
        tokio::spawn(async move {
            // Never cancel a daemon create whose outcome is not yet known.
            let running = match cognia_external_agent::spawn_authority::with_execution_admission(
                admission, backend.start_inner(spec, auth, leases.clone())).await {
                Ok(running) => running,
                Err(error) => {
                    let _ = result_tx.send(Err(error));
                    return;
                }
            };
            let mut cleanup = HelperCleanup {
                api: backend.container.clone(),
                container_id: Some(running.container_id.clone()),
                leases,
            };
            let completed = tokio::select! {
                biased;
                _ = result_tx.closed() => None,
                completed = collect(running) => Some(completed),
            };
            cleanup.remove().await;
            if let Some(completed) = completed {
                let _ = result_tx.send(Ok(completed));
            }
        });
        tokio::time::timeout(timeout, result_rx)
            .await
            .map_err(|_| RunFailure::Timeout)?
            .map_err(|error| RunFailure::Start(format!("helper worker failed: {error}")))?
    }

    /// Transfer a final runner only after its receiver acknowledges ownership.
    /// The worker keeps its preparation slot through abandoned create cleanup.
    async fn start(
        &self,
        spec: RunnerSpec,
        auth: Option<RegistryAuth>,
        leases: OperationLeases,
    ) -> Result<RunningRunner, RunFailure> {
        let backend = self.own.upgrade().expect("backend owned during operation");
        let (result_tx, result_rx) = tokio::sync::oneshot::channel();
        let admission = cognia_external_agent::spawn_authority::execution_admission();
        tokio::spawn(async move {
            let running = match cognia_external_agent::spawn_authority::with_execution_admission(
                admission, backend.start_inner(spec, auth, leases.clone())).await {
                Ok(running) => running,
                Err(error) => {
                    let _ = result_tx.send(Err(error));
                    return;
                }
            };
            let mut cleanup = HelperCleanup {
                api: backend.container.clone(),
                container_id: Some(running.container_id.clone()),
                leases,
            };
            let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel();
            let _ = result_tx.send(Ok((running, accepted_tx)));
            if accepted_rx.await.is_ok() {
                cleanup.container_id.take();
            } else {
                cleanup.remove().await;
            }
        });
        let (running, accepted) = result_rx
            .await
            .map_err(|error| RunFailure::Start(format!("sandbox worker failed: {error}")))??;
        let _ = accepted.send(());
        Ok(running)
    }

    /// Pull once for an explicit missing image, keeping each daemon request
    /// alive until it settles. Call only from an operation that owns its leases.
    async fn start_daemon(
        &self,
        spec: RunnerSpec,
        auth: Option<RegistryAuth>,
    ) -> Result<RunningRunner, RunFailure> {
        match self.api.run(spec.clone()).await {
            Ok(running) => Ok(running),
            Err(RunnerRunError::ImageMissing(_)) => {
                let lock = self.stage_lock(&format!("pull:{}", spec.image));
                let _guard = lock.lock().await;
                // Another waiter may have pulled it. A failed create is
                // retried only for an explicit image-missing response.
                match self.api.run(spec.clone()).await {
                    Ok(running) => return Ok(running),
                    Err(RunnerRunError::ImageMissing(_)) => {}
                    Err(error) => return Err(RunFailure::Start(error.into_message())),
                }
                // Pull once, retry once. No loop and no backoff: spawn latency
                // is user-visible and the caller can retry.
                self.api
                    .pull_image(&spec.image, auth)
                    .await
                    .map_err(RunFailure::Pull)?;
                self.api
                    .run(spec)
                    .await
                    .map_err(|error| RunFailure::Start(error.into_message()))
            }
            Err(error) => Err(RunFailure::Start(error.into_message())),
        }
    }

    /// Remove bundle volumes of this deployment for a bundle it no longer
    /// offers. A volume another container still mounts is not an error: the
    /// reference count is saying "not yet", and the next sweep will get it.
    /// Preparation also retains a lease between mounts, before Docker has a
    /// reference to protect. Sweeping never waits on an active preparation.
    async fn sweep_bundle_volumes(&self) -> Vec<String> {
        let offered: BTreeSet<String> = self
            .admission
            .offered_bundle_digests()
            .into_iter()
            .collect();
        let volumes = match self.api.list_owned_volumes().await {
            Ok(volumes) => volumes,
            Err(error) => {
                log::warn!("bundle volume sweep skipped: {error}");
                return Vec::new();
            }
        };
        let mut removed = Vec::new();
        for volume in volumes {
            let Some(digest) = volume.labels.get(BUNDLE_DIGEST_LABEL) else {
                continue;
            };
            if volume.labels.get(DEPLOYMENT_LABEL) != Some(&self.config.deployment_id)
                || offered.contains(digest)
            {
                continue;
            }
            let Ok(lease) = self.bundle_lock(digest).try_write_owned() else {
                continue;
            };
            // Listing volumes yields to concurrent catalog refreshes. Never
            // remove a bundle re-offered since the initial snapshot.
            if self.admission.offered_bundle_digests().contains(digest) {
                continue;
            }
            let backend = self.own.upgrade().expect("backend owned during sweep");
            // A cancelled sweep cannot release the lease while a submitted
            // deletion may still complete and race a newly admitted spawn.
            let removal = tokio::spawn(async move {
                let _lease = lease;
                // An error can mean the DELETE response was lost after the
                // daemon removed the volume. Pessimistically invalidate before
                // submission; install's on-volume marker makes restaging safe
                // when the volume actually survived (for example, InUse).
                backend.staged.lock().remove(&volume.name);
                match backend.api.remove_volume(&volume.name).await {
                    Ok(VolumeRemoval::Removed) => Some(volume.name),
                    Ok(_) => None,
                    Err(error) => {
                        log::warn!("cannot remove bundle volume {}: {error}", volume.name);
                        None
                    }
                }
            })
            .await;
            match removal {
                Ok(Some(name)) => removed.push(name),
                Ok(None) => {}
                Err(error) => log::warn!("bundle volume sweep worker failed: {error}"),
            }
        }
        removed
    }
}

/// Shared leases survive the caller and every cleanup retry. A unique helper
/// name alone would still allow concurrent installers to write one volume.
#[derive(Clone, Default)]
struct OperationLeases {
    _prepare: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    /// The start's capacity lease (ADR-0269): a create that fails keeps it
    /// until the cleanup that owns these leases has removed the container.
    _capacity: Option<Lease>,
    _reservation: Option<Arc<RunnerReservation>>,
    _stage: Option<Arc<tokio::sync::OwnedMutexGuard<()>>>,
    _mount: Option<Arc<tokio::sync::OwnedMutexGuard<()>>>,
    _workspace: Option<Arc<tokio::sync::OwnedRwLockReadGuard<()>>>,
    _bundle: Option<Arc<tokio::sync::OwnedRwLockReadGuard<()>>>,
}

struct CancelSpawnOnDrop {
    reservation: Arc<RunnerReservation>,
    armed: bool,
}

impl Drop for CancelSpawnOnDrop {
    fn drop(&mut self) {
        if self.armed {
            self.reservation.cancel();
        }
    }
}

/// Own a helper until removal completes, including future cancellation.
struct HelperCleanup {
    api: Arc<dyn ContainerApi>,
    container_id: Option<String>,
    leases: OperationLeases,
}

impl HelperCleanup {
    async fn remove(&mut self) {
        let Some(id) = self.container_id.as_ref() else {
            return;
        };
        match tokio::time::timeout(CLEANUP_TIMEOUT, remove_owned(&self.api, id)).await {
            Ok(Ok(_)) => {
                self.container_id.take();
            }
            Ok(Err(error)) => log::warn!("helper removal failed for {id}: {error}"),
            Err(_) => log::warn!("helper removal timed out for {id}"),
        }
    }
}

impl Drop for HelperCleanup {
    fn drop(&mut self) {
        let Some(id) = self.container_id.take() else {
            return;
        };
        let api = self.api.clone();
        let leases = self.leases.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _leases = leases;
                // Removal is forced by the daemon seam; it also stops a
                // helper whose caller disappeared while collecting output.
                match tokio::time::timeout(CLEANUP_TIMEOUT, remove_owned(&api, &id)).await {
                    Ok(Ok(_)) => {}
                    Ok(Err(error)) => {
                        log::warn!("abandoned helper removal failed for {id}: {error}")
                    }
                    Err(_) => log::warn!("abandoned helper removal timed out for {id}"),
                }
            });
        } else {
            log::warn!("helper {id} requires orphan cleanup after runtime shutdown");
        }
    }
}

/// Collect a container's output until it exits.
async fn collect(mut running: RunningRunner) -> Completed {
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut code = None;
    while let Some(event) = running.events.recv().await {
        match event {
            RunnerEvent::Stdout(chunk) => extend_capped(&mut stdout, &chunk),
            RunnerEvent::Stderr(chunk) => extend_capped(&mut stderr, &chunk),
            RunnerEvent::Exited { code: exit } => {
                code = exit;
                break;
            }
        }
    }
    Completed {
        stdout,
        stderr,
        code,
    }
}

fn extend_capped(buffer: &mut Vec<u8>, chunk: &[u8]) {
    let room = MAX_CAPTURED_OUTPUT.saturating_sub(buffer.len());
    if room > 0 {
        buffer.extend_from_slice(&chunk[..chunk.len().min(room)]);
    }
}

/// The first 12 hex characters of a digest, as a name component.
fn digest12(digest: &str) -> String {
    digest
        .rsplit(':')
        .next()
        .unwrap_or(digest)
        .chars()
        .take(12)
        .collect()
}

/// The stable code a probe problem is reported under.
/// Read a probe's output: the report when it is one this driver understands,
/// otherwise the refusal its exit code names. The exit code is the contract
/// even when the report is unreadable (an image whose shell is the wrong
/// architecture cannot run the probe at all, and the runtime reports 126).
fn interpret_probe(completed: &Completed, image: &str) -> Result<ProbeReport, SandboxSpawnError> {
    let report: Option<ProbeReport> = serde_json::from_slice(&completed.stdout).ok();
    match (report, completed.code) {
        (Some(report), code)
            if report.version == PROBE_REPORT_VERSION
                && (code == Some(0) || !report.problems.is_empty()) =>
        {
            Ok(report)
        }
        (_, Some(code)) => {
            let code = ProbeCode::from_exit_code(code as i32);
            Err(SandboxSpawnError::refused(
                code.map(probe_code_name)
                    .unwrap_or("sandbox_probe_failed")
                    .to_string(),
                format!(
                    "{} cannot host the agent: {}",
                    image,
                    completed.stderr_tail()
                ),
            ))
        }
        (_, None) => Err(SandboxSpawnError::refused(
            "sandbox_probe_failed",
            format!("probing {} produced no result", image),
        )),
    }
}

fn probe_code_name(code: ProbeCode) -> &'static str {
    match code {
        ProbeCode::ArchMismatch => "bundle_arch_mismatch",
        ProbeCode::LibcUnsupported => "probe_libc_unsupported",
        ProbeCode::GlibcTooOld => "probe_glibc_too_old",
        ProbeCode::NoShell => "probe_no_shell",
        ProbeCode::UserMissing => "probe_user_missing",
        ProbeCode::WorkspaceNotWritable => "probe_workspace_not_writable",
    }
}

/// The refusal a report carries, if any. A probe problem is never a fault: the
/// image, or this workspace in it, cannot host the agent, and no other
/// execution path would change that.
fn refuse_probe(report: &ProbeReport) -> Option<SandboxSpawnError> {
    refuse_probe_for_mount(report, false)
}

fn refuse_probe_for_mount(report: &ProbeReport, read_only: bool) -> Option<SandboxSpawnError> {
    if let Some(problem) = report.problems.iter().find(|problem| !(read_only && problem.code == ProbeCode::WorkspaceNotWritable)) {
        return Some(SandboxSpawnError::refused(
            probe_code_name(problem.code),
            problem.message.clone(),
        ));
    }
    if report.libc.is_none() {
        return Some(SandboxSpawnError::refused(
            "probe_libc_unsupported",
            "the image's C library could not be identified",
        ));
    }
    None
}

/// What a cached probe entry records beyond the report: the inputs that change
/// it. The workspace owner is in there because a named user is remapped onto
/// it, so a report taken against a differently-owned workspace answers a
/// different question.
fn cache_entry(
    user: &UserSpec,
    match_owner: bool,
    owner: Option<Ownership>,
    report: &ProbeReport,
) -> Value {
    ProbeCacheEntry::new(user, match_owner, owner, report.clone()).to_value()
}

fn cached_report(
    entry: &Value,
    user: &UserSpec,
    match_owner: bool,
    owner: Option<Ownership>,
) -> Option<ProbeReport> {
    ProbeCacheEntry::from_value(entry)?
        .report_for(user, match_owner, owner)
        .cloned()
}

/// The uid observed on the host. On Linux — every deployment that runs this in
/// production — the server and the sandbox see one filesystem through one
/// kernel, so this is the uid the probe will report. A desktop daemon inside a
/// VM may map uids, and the probe cache then simply misses; correctness comes
/// from `init-agent`, which stats the workspace itself.
#[cfg(unix)]
fn host_owner(path: &Path) -> Option<Ownership> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).ok().map(|metadata| Ownership {
        uid: metadata.uid(),
        gid: metadata.gid(),
    })
}

#[cfg(not(unix))]
fn host_owner(_path: &Path) -> Option<Ownership> {
    None
}

fn runtime_for(tier: IsolationTier) -> Option<String> {
    match tier {
        IsolationTier::Gvisor => Some(GVISOR_RUNTIME.to_string()),
        _ => None,
    }
}

/// The identity the agent runs as, and whether a name is remapped onto the
/// workspace owner (ADR-0183 `updateRemoteUserUID`).
fn target_user(user: &SpecUser, tier: IsolationTier) -> (UserSpec, bool) {
    match user.declared.as_ref() {
        // A name is an identity the image defines; its uid may not own the
        // workspace, and that is exactly the case the remap exists for.
        Some(DeclaredUser {
            name: Some(name), ..
        }) => (UserSpec::Name(name.clone()), true),
        // A numeric uid is taken as meant and never remapped.
        Some(DeclaredUser { uid: Some(uid), .. }) => (UserSpec::Uid(*uid), false),
        _ => (UserSpec::Uid(default_uid(tier)), false),
    }
}

fn default_uid(tier: IsolationTier) -> u32 {
    match tier {
        // The isolation boundary contains root on the stronger tiers, and
        // agents routinely install packages mid-task.
        IsolationTier::Gvisor | IsolationTier::Vm => 0,
        IsolationTier::Container => CONTAINER_TIER_UID,
    }
}

/// Allowlist enforcement is evidence from the container's live lease.
fn egress_enforced(tier: EgressTier, established: bool) -> bool {
    matches!(tier, EgressTier::Off) || (tier == EgressTier::Allowlist && established)
}

fn agent_network_ceiling(policy: &ExternalAgentSandboxPolicy) -> NetworkPolicy {
    match policy.network {
        SandboxNetworkMode::Full => NetworkPolicy::On,
        SandboxNetworkMode::Off => NetworkPolicy::Off,
        SandboxNetworkMode::Allowlist => NetworkPolicy::Allowlist {
            hosts: policy.allowed_hosts.clone(),
        },
    }
}

/// The admitted environment's effective egress, including expanded presets,
/// must be no broader than a tool or process is authorized to use.
/// Return true when an admitted domain/pattern is contained within one ceiling
/// pattern (`example.com` or `*.example.com`). An admitted wildcard `*.foo.com`
/// is only covered by an identical wildcard `*.foo.com` (never a narrower exact
/// host), while a concrete host `api.foo.com` is covered by `api.foo.com` or
/// `*.foo.com` (single or multi-label suffix under the wildcard base).
fn domain_allowed_by_ceiling(admitted: &str, ceiling_pattern: &str) -> bool {
    let admitted = admitted.trim().to_ascii_lowercase();
    let pattern = ceiling_pattern.trim().to_ascii_lowercase();
    if admitted.is_empty() || pattern.is_empty() {
        return false;
    }
    if admitted == pattern {
        return true;
    }
    if let Some(base) = pattern.strip_prefix("*.") {
        // An admitted wildcard `*.sub.example.com` is a strict subset of
        // `*.example.com`; a concrete `api.example.com` is also a subset.
        let candidate = admitted.strip_prefix("*.").unwrap_or(&admitted);
        return candidate.len() > base.len() + 1
            && candidate.ends_with(base)
            && candidate.as_bytes()[candidate.len() - base.len() - 1] == b'.';
    }
    false
}

fn require_network_ceiling(
    requested: &NetworkPolicy,
    tier: EgressTier,
    domains: &[String],
    enforced: bool,
) -> Result<(), SandboxSpawnError> {
    let compatible = match requested {
        NetworkPolicy::On => return Ok(()),
        NetworkPolicy::Off => tier == EgressTier::Off,
        NetworkPolicy::Allowlist { hosts } => {
            cognia_exec_sandbox::launcher::validate_network_allowlist(hosts)
                .map_err(|_| {
                    SandboxSpawnError::refused(
                        "sandbox_network_policy_invalid",
                        "the requested network ceiling contains an invalid host pattern",
                    )
                })?;
            tier == EgressTier::Off
                || (tier == EgressTier::Allowlist
                    && !hosts.is_empty()
                    && domains.iter().all(|domain| {
                        hosts
                            .iter()
                            .any(|host| domain_allowed_by_ceiling(domain, host))
                    }))
        }
    };
    if compatible && enforced {
        Ok(())
    } else {
        Err(SandboxSpawnError::refused(
            "sandbox_egress_unenforceable",
            "the admitted environment cannot enforce this request's network ceiling",
        ))
    }
}

/// Keep the image environment intact until sandboxd applies the declared
/// container and remote layers. Flattening at Docker create loses image PATH
/// interpolation and cannot represent remoteEnv null unsets.
fn runtime_config(
    spec: &EnvironmentSpec,
    config: &ExternalAgentSpawnConfig,
) -> Result<RuntimeConfigV1, SandboxSpawnError> {
    runtime_config_with_env(
        spec,
        config
            .env
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    )
}

/// Resolve only from the original host identity, never the container mount.
async fn workspace_port_env(cwd: &str) -> Result<BTreeMap<String, String>, SandboxSpawnError> {
    use cognia_core::workspace_env::{
        resolve_workspace_env_async, WorkspaceEnvQuery, HOST_LOOPBACK_NAMESPACE,
    };
    resolve_workspace_env_async(WorkspaceEnvQuery {
        cwd: cwd.into(),
        workspace_id: None,
        namespace: HOST_LOOPBACK_NAMESPACE.into(),
    })
    .await
    .map(|env| env.unwrap_or_default())
    .map_err(|reason| SandboxSpawnError::refused("sandbox_workspace_port_lease_failed", reason))
}

/// [`runtime_config`] for a command whose environment is `spawn_env`.
fn runtime_config_with_env(
    spec: &EnvironmentSpec,
    spawn_env: BTreeMap<String, String>,
) -> Result<RuntimeConfigV1, SandboxSpawnError> {
    let mut runtime = RuntimeConfigV1 {
        container_env: spec.container_env.clone(),
        remote_env: spec.remote_env.clone(),
        spawn_env,
        lifecycle_commands: serde_json::from_value(
            serde_json::to_value(&spec.lifecycle_commands).expect("lifecycle commands serialize"),
        )
        .expect("environment and supervisor lifecycle schemas agree"),
        lifecycle_phases: vec![
            LifecyclePhase::OnCreate,
            LifecyclePhase::UpdateContent,
            LifecyclePhase::PostCreate,
            LifecyclePhase::PostStart,
            LifecyclePhase::PostAttach,
        ],
        workspace_folder: spec
            .workspace_folder
            .clone()
            .unwrap_or_else(|| WORKSPACE_TARGET.to_string()),
        ..RuntimeConfigV1::default()
    };
    if let Some(timeout) = spec.lifecycle_timeout_ms {
        runtime.lifecycle_timeout_ms = timeout;
    }
    for name in AMBIENT_CREDENTIAL_ENV {
        runtime.container_env.remove(name);
        runtime.remote_env.remove(name);
        runtime.spawn_env.remove(name);
    }
    Ok(runtime)
}

fn container_env(
    spec: &EnvironmentSpec,
    config: &ExternalAgentSpawnConfig,
) -> Result<Vec<String>, SandboxSpawnError> {
    encode_runtime_config_env(&runtime_config(spec, config)?).map_err(|error| {
        SandboxSpawnError::refused("sandbox_runtime_config_invalid", error.to_string())
    })
}

/// Preserve the historical single-user wire label exactly. Multi-tenant
/// admission and reporting share the conservative input classifier.
fn credentials_mode(config: &ExternalAgentSpawnConfig, spec: &EnvironmentSpec, multi_tenant: bool) -> Value {
    if !multi_tenant {
        return json!(if config.env.contains_key("COGNIA_GATEWAY_TASK_CONFIG") || config.env.contains_key("COGNIA_GATEWAY_TOKEN") { "gateway-lease" } else { "none" });
    }
    // Host-generated runtime aliases/config reference the task lease.
    // They are brokered uses, not disclosure of an upstream org credential.
    if config.sandbox.as_ref().and_then(SandboxPlacement::binding)
        .is_some_and(|binding| binding.workspace_id.starts_with("person:pb_"))
        && cognia_external_agent::spawn_authority::gateway().is_some_and(|authority| (authority.authorized)()) {
        return json!(cognia_external_agent::spawn_authority::CredentialDelivery::Brokered);
    }
    let names = config.env.keys().chain(spec.container_env.keys().chain(spec.remote_env.keys()))
        .map(String::as_str).filter(|name| !AMBIENT_CREDENTIAL_ENV.contains(name));
    json!(cognia_external_agent::spawn_authority::CredentialDelivery::for_inputs(
        names, config.args.iter().map(String::as_str), spec.lifecycle_commands != Default::default(),
    ))
}

/// P6d always binds the immutable personal root, even for a subdirectory cwd.
/// A concurrent run may replace a child with a symlink; letting Docker bind
/// that child would resolve the symlink on the Host instead of in the sandbox.
fn person_mount_paths(settings: &cognia_external_agent::container_backend::RunnerHostSettings, cwd: &str,
    binding: Option<&cognia_external_agent::spawn_authority::PlacementBinding>)
    -> Result<Option<(std::path::PathBuf, String)>, SandboxSpawnError> {
    let Some(account) = binding.and_then(|binding| binding.workspace_id.strip_prefix("person:")) else { return Ok(None); };
    let refused = || SandboxSpawnError::refused("workspace_mount_forbidden", "invalid personal workspace mount");
    let policy = cognia_external_agent::presets::SpawnPolicy::new(settings.workspaces_dir.clone(), false);
    let root = cognia_external_agent::person_workspace::person_workspace_path(&policy, account).map_err(|_| refused())?;
    if root.canonicalize().map_err(|_| refused())? != root { return Err(refused()); }
    let cwd = cognia_external_agent::person_workspace::person_workspace_cwd(&root, Some(cwd)).map_err(|_| refused())?;
    let relative = cwd.strip_prefix(&root).map_err(|_| refused())?;
    let container = Path::new(WORKSPACE_TARGET).join(relative).to_string_lossy().into_owned();
    Ok(Some((root, container)))
}

/// The image probe and the final agent start with identical Linux credentials,
/// mounts, resource ceilings and network. Even PID 1 cannot escalate.
fn apply_organization_limits(
    spec: &mut RunnerSpec, binding: &cognia_external_agent::spawn_authority::PlacementBinding,
    size: &cognia_environment::catalog::SizeClass,
) -> Result<(), SandboxSpawnError> {
    use crate::capability_proof::*;
    let denied = |code| SandboxSpawnError::refused(code, code);
    if spec.runtime.as_deref() != Some(GVISOR_RUNTIME) || spec.network_mode != "none"
        || !spec.writable_dirs.is_empty() || spec.extra_mounts.iter().any(|m| !m.read_only)
        || spec.pids_limit <= 0 || spec.memory_bytes <= 0 || spec.nano_cpus <= 0 {
        return Err(denied("execution_isolation_unavailable"));
    }
    // Agent IDs and probe image digests can recur while the previous
    // container is still being reconciled by the daemon.
    spec.name = format!("{}-{}", spec.name, binding.run_scope_digest());
    spec.user = Some(format!("{SANDBOX_NON_ROOT_UID}:{SANDBOX_NON_ROOT_GID}"));
    spec.cap_add.clear();
    spec.cap_drop = vec!["ALL".into()];
    spec.read_only_rootfs = true;
    spec.storage_bytes = None; // No writable overlay. The whole budget goes to bounded tmpfs.
    let budget = u64::from(size.ephemeral_storage_mib) * 1024 * 1024;
    spec.tmpfs = ["/tmp", "/run", &binding.scratch_path()].iter()
        .map(|path| format!("{path}:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size={},nr_inodes=16384", budget / 3))
        .collect();
    spec.labels.insert("cognia.execution-binding".into(), serde_json::to_string(binding).expect("binding serializes"));
    spec.labels.insert("cognia.ephemeral-mib".into(), size.ephemeral_storage_mib.to_string());
    let mut writable_mib = u64::from(size.volume_mib);
    if binding.workspace_id.starts_with("person:") {
        let max = cognia_external_agent::person_workspace::person_workspace_max_bytes()
            .map_err(|_| denied("person_workspace_unavailable"))?;
        writable_mib = writable_mib.min(max.div_ceil(1024 * 1024));
    }
    if matches!(spec.mount, Some(RunnerMount::ReadOnly { .. })) { writable_mib = 0; }
    spec.labels.insert("cognia.writable-mib".into(), writable_mib.to_string());
    let identity = spec.user.as_deref().and_then(|user| user.split_once(':'));
    enforce_non_root_sandbox_spec(&MultiTenantSandboxSpec {
        runtime: spec.runtime.clone().unwrap_or_default(), image_ref: spec.image.clone(),
        uid: identity.and_then(|(uid, _)| uid.parse().ok()), gid: identity.and_then(|(_, gid)| gid.parse().ok()),
        supplementary_groups: vec![], effective_capabilities: spec.cap_add.clone(),
        no_new_privileges: true, seccomp_enabled: spec.seccomp_json.as_deref() != Some("unconfined"),
        read_only_rootfs: spec.read_only_rootfs, privileged: false, egress: EgressPolicy::Off,
        is_personal_run: binding.workspace_id.starts_with("person:"),
    }).map_err(denied)
}

/// A single-user workspace is informational. A multi-tenant workspace has
/// passed the mounted filesystem check, or is read-only with zero write budget.
fn disk_report(
    size_class: &cognia_environment::catalog::SizeClass,
    enforced_mib: Option<u32>,
    bounded_workspace: Option<u32>,
) -> Value {
    json!({
        "ephemeralStorageMib": size_class.ephemeral_storage_mib,
        "enforced": enforced_mib.is_some(),
        "workspaceMib": bounded_workspace.unwrap_or(size_class.volume_mib),
        "workspaceEnforced": bounded_workspace.is_some(),
    })
}

fn sandbox_placement(
    admitted: &AdmittedSandbox,
    report: &ProbeReport,
    libc: Libc,
    invocation: &BundledInvocation,
    config: &ExternalAgentSpawnConfig,
    driver: &str,
    egress_enforced: bool,
    multi_tenant: bool,
) -> Value {
    let spec = &admitted.spec;
    let bundle = &admitted.admission.bundle;
    let mut placement = json!({
        "kind": "sandbox",
        "driver": driver,
        "specDigest": spec.spec_digest,
        "image": spec.image.identity(),
        "sizeClassId": admitted.admission.size_class.id,
        "isolationTier": admitted.admission.actual_tier.as_str(),
        "bundle": {
            "digest": bundle.digest,
            "releaseTag": bundle.release_tag,
            "libc": libc.as_str(),
        },
        "command": invocation.name,
        "user": report.user.as_ref().map(|user| json!({
            "name": user.name,
            "uid": user.uid,
            "gid": user.gid,
            "remappedFrom": report.user_remapped_from.map(|from| json!({
                "uid": from.uid,
                "gid": from.gid,
            })),
        })),
        // Both labeled transitional in Step ①; see the module docs.
        "egress": {
            "tier": spec.egress.tier,
            "enforced": egress_enforced,
        },
        "credentials": { "mode": credentials_mode(config, spec, multi_tenant) },
    });
    if let Some(decision) = cognia_external_agent::spawn_authority::execution_admission()
        .filter(|decision| config.sandbox.as_ref().and_then(SandboxPlacement::binding) == Some(&decision.binding)) {
        placement["binding"] = json!(decision.binding);
        placement["scratchPath"] = json!(decision.binding.scratch_path());
        placement["workspaceReadOnly"] = json!(decision.workspace_read_only().ok());
    }
    placement
}

#[async_trait]
impl SandboxDriverStatus for DockerSandboxBackend {
    fn driver(&self) -> &'static str {
        if let Some(remote) = self.remote.as_ref() {
            return remote.provisioner.kind();
        }
        DRIVER_NAME
    }

    fn deployment_id(&self) -> &str {
        &self.config.deployment_id
    }

    fn instance_id(&self) -> &str {
        &self.config.instance_id
    }

    async fn available_tiers(&self) -> Result<Vec<IsolationTier>, SandboxSpawnError> {
        DockerSandboxBackend::available_tiers(self).await
    }

    fn remote_usage(&self) -> Option<crate::status::RemoteUsage> {
        self.remote.as_ref().map(|remote| {
            let (instances, sessions) = remote.snapshot();
            crate::status::RemoteUsage {
                instances,
                sessions,
            }
        })
    }

    async fn capacity(&self) -> Option<crate::capacity::LedgerView> {
        match self.remote.as_ref() {
            Some(remote) => Some(remote.ledger.view()),
            None => self.local_ledger().await.ok().map(CapacityLedger::view),
        }
    }

    async fn host_ledger(&self) -> Result<Option<CapacityLedger>, SandboxSpawnError> {
        match self.remote.as_ref() {
            Some(_) => Ok(None),
            None => self.local_ledger().await.cloned().map(Some),
        }
    }
}

/// What preparing a local sandbox start yields, before the command is known:
/// the admitted spec, the workspace mount, the staged core bundle's probe of
/// the image, and the leases that keep it all valid.
struct LocalPrepared {
    binding: Option<cognia_external_agent::spawn_authority::PlacementBinding>,
    admitted: AdmittedSandbox,
    egress: Option<egress::FrozenPolicy>,
    mount: RunnerMount,
    report: ProbeReport,
    libc: Libc,
    user: UserSpec,
    match_owner: bool,
    bundle: PinnedImage,
    auth: Option<RegistryAuth>,
    leases: OperationLeases,
    /// The waits its capacity lease had, for the run's receipt.
    waits: leases::WaitLog,
}

impl DockerSandboxBackend {
    /// Admit `placement` for a workspace at `cwd` on this Host's local driver
    /// and probe the image with the core bundle staged. Shared by agent spawns
    /// and task shells (ADR-0224), which differ only in what they run.
    /// `charge` names the agent an ephemeral start reports its capacity wait
    /// to: such a start takes its lease here, once admitted and before any
    /// bundle is staged or the image probed (ADR-0269). A persistent runtime
    /// is charged when it is acquired, a task shell or a snapshot by its
    /// runtime, so they pass `None`.
    async fn prepare_local(
        &self,
        placement: &SandboxPlacement,
        cwd: &str,
        mut leases: OperationLeases,
        network_ceiling: &NetworkPolicy,
        charge: Option<(&str, &Arc<dyn ExternalAgentEventSink>)>,
    ) -> Result<LocalPrepared, SandboxSpawnError> {
        let decision = cognia_external_agent::spawn_authority::execution_admission();
        if self.multi_tenant() && (decision.as_ref().map(|decision| &decision.binding) != placement.binding()
            || decision.is_none()) {
            return Err(SandboxSpawnError::refused("placement_binding_required", "multi-tenant placement requires Host admission"));
        }
        if placement.workspace().is_some() {
            return Err(SandboxSpawnError::refused(
                "sandbox_workspace_source_unsupported",
                "a local sandbox mounts this Host's checkout; a remote workspace needs a remote provider",
            ));
        }
        let read_only = self.multi_tenant() && decision.as_ref().expect("checked admission")
            .workspace_read_only().map_err(|code| SandboxSpawnError::refused(code, code))?;
        let personal = person_mount_paths(&self.config.host, cwd, placement.binding())?;
        let mount_source = personal.as_ref().map(|(root, _)| root.to_string_lossy().into_owned()).unwrap_or_else(|| cwd.into());
        let mut mount = if let Some((root, _)) = &personal {
            let policy = cognia_external_agent::presets::SpawnPolicy::new(self.config.host.workspaces_dir.clone(), false);
            let base = cognia_external_agent::person_workspace::private_volume_root(&policy)
                .map_err(|_| SandboxSpawnError::refused("workspace_mount_forbidden", "private root unavailable"))?;
            let relative = root.strip_prefix(base).ok().and_then(|p| p.to_str()).filter(|s| !s.is_empty())
                .ok_or_else(|| SandboxSpawnError::refused("workspace_mount_forbidden", "invalid private subpath"))?;
            RunnerMount::Volume {
                volume: format!("{}_private_volumes", self.config.deployment_id),
                subpath: Some(relative.to_string()),
            }
        } else if self.multi_tenant() {
            let binding = &decision.as_ref().expect("checked admission").binding;
            let roots = self.workspace_roots.as_deref().ok_or_else(||
                SandboxSpawnError::refused("workspace_mount_forbidden", "workspace roots unavailable"))?;
            let expected = binding.shared_workspace_root(roots)
                .map_err(|code| SandboxSpawnError::refused(code, code))?;
            if expected.as_os_str() != std::ffi::OsStr::new(&mount_source) {
                return Err(SandboxSpawnError::refused("workspace_mount_forbidden",
                    "workspace root does not match the admitted workspace"));
            }
            RunnerMount::Volume {
                volume: format!("{}_workspace_roots", self.config.deployment_id),
                subpath: Some(binding.workspace_subpath()),
            }
        } else {
            self.config.host.resolve_mount(&mount_source).map_err(|error|
                SandboxSpawnError::refused("sandbox_workspace_outside_root", error))?
        };
        if read_only { mount = RunnerMount::ReadOnly { mount: Box::new(mount) }; }

        let tiers = self.available_tiers().await?;
        let admitted = self.admission.admit(placement.spec(), &tiers)?;
        if decision.as_ref().is_some_and(|decision| decision.binding.workspace_id.starts_with("person:pb_"))
            && admitted.admission.actual_tier < IsolationTier::Gvisor {
            return Err(SandboxSpawnError::refused("execution_isolation_unavailable", "person runs require gVisor or stronger isolation"));
        }
        // Lifecycle/env from the caller's environment declaration may
        // not inject credentials alongside the Host's brokered launch.
        if decision.as_ref().is_some_and(|decision| decision.binding.workspace_id.starts_with("person:pb_"))
            && cognia_external_agent::spawn_authority::CredentialDelivery::for_inputs(
                admitted.spec.container_env.keys().chain(admitted.spec.remote_env.keys()).map(String::as_str),
                std::iter::empty(), admitted.spec.lifecycle_commands != Default::default(),
            ) != cognia_external_agent::spawn_authority::CredentialDelivery::None {
            return Err(SandboxSpawnError::refused("credential_delivery_refused", "person runs require brokered credentials only"));
        }
        if self.multi_tenant() {
            decision.as_ref().expect("checked admission").authorize_inputs(
                admitted.spec.container_env.keys().chain(admitted.spec.remote_env.keys()).map(String::as_str),
                std::iter::empty(), admitted.spec.lifecycle_commands != Default::default(),
            ).map_err(|code| SandboxSpawnError::refused(code, code))?;
        }
        if !tiers.contains(&admitted.admission.actual_tier) {
            // Admission picks from what it was handed, so this is unreachable;
            // it is here because silently running a weaker tier than the
            // placement records is the one failure nothing downstream notices.
            return Err(SandboxSpawnError::refused(
                "isolation_tier_unavailable",
                format!(
                    "this daemon cannot attest {}",
                    admitted.admission.actual_tier.as_str()
                ),
            ));
        }
        if self.multi_tenant() {
            if admitted.admission.actual_tier != IsolationTier::Gvisor || admitted.spec.egress.tier != EgressTier::Off
                || admitted.spec.user.declared.as_ref().is_some_and(|u| u.uid != Some(CONTAINER_TIER_UID) || u.name.is_some())
                // The volume survives. A retained runner would outlive its
                // run lease and could no longer be stopped by that run's id.
                || admitted.spec.lifecycle != SandboxLifecycleKind::Ephemeral
                || matches!(mount.source_mount(), RunnerMount::Volume { subpath: None, .. })
                || self.snapshot_fork_image(&mount).is_some() {
                return Err(SandboxSpawnError::refused("execution_isolation_unavailable", "organization execution requires a per-run container, non-root identity, runsc, Off network, and a scoped workspace"));
            }
            self.admission.verify_local_execution(&admitted, Path::new(&mount_source), personal.is_some(),
                !matches!(mount, RunnerMount::ReadOnly { .. }))?;
        }
        let tier = admitted.spec.egress.tier;
        let domains = if tier == EgressTier::Allowlist {
            self.admission.egress_allowlist(&admitted.spec)
        } else {
            Vec::new()
        };
        // local_runner_spec uses a private namespace for off and allowlist,
        // and acquisition requires a live bridge before running an allowlist.
        require_network_ceiling(network_ceiling, tier, &domains, tier != EgressTier::On)?;
        let egress = (tier == EgressTier::Allowlist).then(|| egress::FrozenPolicy::new(domains));
        let waits = leases::WaitLog::default();
        if let Some((agent_id, sink)) =
            charge.filter(|_| admitted.spec.lifecycle != SandboxLifecycleKind::Persistent)
        {
            let ledger = self.local_ledger().await?;
            let ask = leases::LeaseAsk {
                waits: waits.clone(),
                ..leases::LeaseAsk::of(
                    placement,
                    crate::capacity::Resources::instance_of(&admitted.admission.size_class),
                    agent_id.to_string(),
                    Some(Arc::clone(sink)),
                )
            };
            let deadline = tokio::time::Instant::now() + ask.origin.queue_deadline();
            let lease = self
                .take_lease(
                    ledger,
                    leases::LOCAL_PROVIDER,
                    &ask,
                    cognia_external_agent::sandbox_receipt::WaitReason::Ledger,
                    deadline,
                    &mut leases._prepare,
                )
                .await?;
            leases._capacity = Some(lease);
        }
        let bundle = admitted.admission.bundle.image();
        self.check_snapshot_fork_bundle(cwd, &bundle.digest)?;
        let leases = OperationLeases {
            _bundle: Some(Arc::new(
                self.bundle_lock(&bundle.digest).read_owned().await,
            )),
            ..leases
        };
        let (user, match_owner) = if self.multi_tenant() { (UserSpec::Uid(CONTAINER_TIER_UID), false) }
            else { target_user(&admitted.spec.user, admitted.admission.actual_tier) };

        let core_volume = self
            .ensure_staged(&bundle, Stage::Core, leases.clone())
            .await?;
        let report = self
            .probe_image(
                &admitted,
                &core_volume,
                &mount,
                cwd,
                (&user, match_owner),
                leases.clone(),
            )
            .await?;
        let libc = report.libc.expect("a report without a libc is refused");
        let auth = admitted
            .spec
            .image
            .registry_image()
            .map(|image| self.admission.registry_auth(&image.registry))
            .transpose()?
            .flatten();
        Ok(LocalPrepared {
            binding: if self.multi_tenant() { placement.binding().cloned() } else { None },
            admitted,
            egress,
            mount,
            report,
            libc,
            user,
            match_owner,
            bundle,
            auth,
            leases,
            waits,
        })
    }

    /// Stage the libc half of the bundle the probe chose.
    async fn stage_libc(&self, prepared: &LocalPrepared) -> Result<String, SandboxSpawnError> {
        self.ensure_staged(
            &prepared.bundle,
            Stage::Libc(prepared.libc),
            prepared.leases.clone(),
        )
        .await
    }

    /// Reuse the original host lease inside the runtime network namespace.
    /// Lease values still participate in persistent runtime compatibility.
    async fn configure_workspace_ports(
        &self,
        spec: &mut RunnerSpec,
        host_cwd: &str,
    ) -> Result<(), SandboxSpawnError> {
        // P6d never imports operator workspace-port environment into a person.
        let personal = cognia_external_agent::spawn_authority::execution_admission()
            .is_some_and(|decision| decision.binding.workspace_id.starts_with("person:pb_"));
        let workspace_env = if personal { BTreeMap::new() } else { workspace_port_env(host_cwd).await? };
        if self.multi_tenant() {
            let decision = cognia_external_agent::spawn_authority::execution_admission()
                .ok_or_else(|| SandboxSpawnError::refused("placement_binding_required", "Host admission is required"))?;
            decision.authorize_credentials(workspace_env.keys().map(String::as_str))
                .map_err(|code| SandboxSpawnError::refused(code, code))?;
        }
        let entries = spec
            .env
            .iter()
            .filter_map(|entry| entry.split_once('='))
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .collect();
        let mut runtime = cognia_sandboxd::env::decode_runtime_config_env(&entries)
            .map_err(|error| {
                SandboxSpawnError::refused("sandbox_runtime_config_invalid", error.to_string())
            })?
            .ok_or_else(|| {
                SandboxSpawnError::refused(
                    "sandbox_runtime_config_invalid",
                    "missing runtime configuration",
                )
            })?;
        runtime.workspace_env = workspace_env.clone();
        spec.workspace_env = workspace_env;
        spec.env = encode_runtime_config_env(&runtime).map_err(|error| {
            SandboxSpawnError::refused("sandbox_runtime_config_invalid", error.to_string())
        })?;
        Ok(())
    }

    /// The container for a prepared start: `init-agent` switches to the
    /// target user and runs `tail` (everything after `--`).
    /// The root disk cap a container really runs under: its size class's
    /// ephemeral storage, when this daemon enforces `StorageOpt` and the
    /// container carries one. `None` when nothing holds it: the containerd
    /// image store records the option and ignores it, `overlay2` needs xfs
    /// with project quotas, and a runtime retained from before may lack it.
    pub(super) async fn enforced_disk_mib(
        &self,
        container_id: &str,
        size_class: &cognia_environment::catalog::SizeClass,
    ) -> Option<u32> {
        if self.multi_tenant() {
            // A read-only overlay and bounded tmpfs replace StorageOpt.
            return Some(size_class.ephemeral_storage_mib);
        }
        if self.api.storage_quota().await != StorageQuota::Enforced {
            return None;
        }
        match tokio::time::timeout(Duration::from_secs(10), self.api.inspect_runtime(container_id))
            .await
        {
            Ok(Ok(Some(state))) if state.storage_limited => Some(size_class.ephemeral_storage_mib),
            _ => None,
        }
    }

    fn local_runner_spec(
        &self,
        id: &str,
        prepared: &LocalPrepared,
        libc_volume: String,
        mut env: Vec<String>,
        tail: Vec<String>,
    ) -> Result<RunnerSpec, SandboxSpawnError> {
        let admitted = &prepared.admitted;
        if self.snapshot_fork_image(&prepared.mount).is_some() {
            let entries = env
                .iter()
                .filter_map(|entry| entry.split_once('='))
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .collect();
            let mut runtime = cognia_sandboxd::env::decode_runtime_config_env(&entries)
                .map_err(|error| {
                    SandboxSpawnError::fault("snapshot_runtime_failed", error.to_string())
                })?
                .unwrap_or(runtime_config_with_env(&admitted.spec, BTreeMap::new())?);
            runtime.lifecycle_phases = vec![LifecyclePhase::PostStart, LifecyclePhase::PostAttach];
            env = encode_runtime_config_env(&runtime).map_err(|error| {
                SandboxSpawnError::fault("snapshot_runtime_failed", error.to_string())
            })?;
        }

        let mut cmd = vec![
            "init-agent".to_string(),
            "--root".to_string(),
            "/".to_string(),
            "--bundle".to_string(),
            INJECTION_ROOT.to_string(),
            "--user".to_string(),
            prepared.user.to_string(),
        ];
        if prepared.match_owner {
            cmd.push("--match-owner-of".to_string());
            cmd.push(WORKSPACE_TARGET.to_string());
        }
        if let Some(policy) = &prepared.egress {
            cmd.push("--require-egress-v1".into());
            let parent = env
                .iter()
                .filter_map(|entry| entry.split_once('='))
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            let mut runtime = cognia_sandboxd::env::decode_runtime_config_env(&parent)
                .map_err(|error| egress::refused(error.to_string()))?
                .unwrap_or_default();
            runtime.egress = Some(policy.config());
            env = encode_runtime_config_env(&runtime)
                .map_err(|error| egress::refused(error.to_string()))?;
        }
        cmd.push("--".to_string());
        cmd.extend(tail);

        let size_class = &admitted.admission.size_class;
        let mut runner = RunnerSpec {
            workspace_env: BTreeMap::new(),
            name: sanitize_container_name(id),
            image: self
                .snapshot_fork_image(&prepared.mount)
                .unwrap_or(self.admission.runtime_image(&admitted.spec)?),
            entrypoint: Some(vec![format!("{INJECTION_ROOT}/bin/cognia-sandboxd")]),
            cmd,
            env,
            working_dir: WORKSPACE_TARGET.to_string(),
            mount: Some(prepared.mount.clone()),
            seccomp_json: self.config.host.seccomp_json.clone(),
            memory_bytes: i64::from(size_class.memory_mib).saturating_mul(1024 * 1024),
            nano_cpus: i64::from(size_class.cpu_millis).saturating_mul(1_000_000),
            pids_limit: self.config.host.pids_limit,
            // The size class's root disk; the catalog never admits a zero.
            storage_bytes: Some(
                i64::from(size_class.ephemeral_storage_mib).saturating_mul(1024 * 1024),
            ),
            network_mode: match admitted.spec.egress.tier {
                EgressTier::Off | EgressTier::Allowlist => "none".to_string(),
                EgressTier::On => self.config.host.network_mode.clone(),
            },
            labels: {
                let mut labels =
                    ownership_labels(id, &self.config.instance_id, &self.config.deployment_id);
                labels.insert("cognia.project-id".into(), admitted.spec.project_id.clone());
                labels.insert(
                    "cognia.bundle-digest".into(),
                    prepared.bundle.digest.clone(),
                );
                if self.snapshot_fork_image(&prepared.mount).is_some() {
                    labels.insert("cognia.snapshot-fork".into(), "1".into());
                }
                labels.insert(
                    egress::TIER_LABEL.into(),
                    match admitted.spec.egress.tier {
                        EgressTier::Off => "off",
                        EgressTier::Allowlist => "allowlist",
                        EgressTier::On => "on",
                    }
                    .into(),
                );
                if let Some(policy) = &prepared.egress {
                    policy.label(&mut labels);
                }
                labels.insert(
                    "cognia.spec-digest".into(),
                    admitted.spec.spec_digest.clone(),
                );
                if let Some(binding) = &prepared.binding {
                    labels.insert("cognia.execution-binding".into(), serde_json::to_string(binding).expect("identity serializes"));
                }
                labels
            },
            // Root so `init-agent` can switch to the target user; it exits 125
            // rather than running the agent as root by accident.
            user: Some("0".to_string()),
            extra_mounts: vec![VolumeMount {
                volume: libc_volume,
                target: INJECTION_ROOT.to_string(),
                read_only: true,
            }],
            runtime: runtime_for(admitted.admission.actual_tier),
            // The privilege `init-agent` actually uses: the setuid/gid switch
            // to the target user, and the home handover's lchown through a
            // home that may be mode 0700 (CHOWN + DAC_OVERRIDE + FOWNER).
            // Everything else — NET_ADMIN, SYS_ADMIN, the rest — is dropped.
            cap_drop: vec!["ALL".to_string()],
            cap_add: vec![
                "SETUID".to_string(),
                "SETGID".to_string(),
                "CHOWN".to_string(),
                "DAC_OVERRIDE".to_string(),
                "FOWNER".to_string(),
            ],
            // Writable: the image is user-authored, so its own entrypoint
            // conventions and mid-task package installs (apt, npm -g) write
            // where they will. Until the spec can declare writable roots,
            // the confinement here is the capability set, not the rootfs —
            // the helper containers above, which run only our binaries, are
            // the read-only ones.
            read_only_rootfs: false,
            tmpfs: vec!["/tmp".to_string()],
            writable_dirs: Vec::new(),
        };
        if let Some(binding) = &prepared.binding {
            apply_organization_limits(&mut runner, binding, size_class)?;
        }
        Ok(runner)
    }
}

impl DockerSandboxBackend {
    async fn prepare_spawn(
        &self,
        mut config: ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
        leases: OperationLeases,
        requested: receipts::Requested,
    ) -> Result<String, SandboxSpawnError> {
        if self.multi_tenant() {
            let decision = cognia_external_agent::spawn_authority::execution_admission()
                .ok_or_else(|| SandboxSpawnError::refused("placement_binding_required", "Host execution admission is required"))?;
            if config.sandbox.as_ref().and_then(SandboxPlacement::binding) != Some(&decision.binding) {
                return Err(SandboxSpawnError::refused("placement_binding_required", "placement differs from Host admission"));
            }
            if decision.binding.workspace_id.starts_with("person:pb_")
                && (!config.env.contains_key("COGNIA_GATEWAY_TASK_CONFIG") || !config.env.contains_key("COGNIA_GATEWAY_TOKEN")
                    || !cognia_external_agent::spawn_authority::gateway().is_some_and(|authority| (authority.authorized)())) {
                return Err(SandboxSpawnError::refused("credential_delivery_refused", "person runs require a live brokered task lease"));
            }
            decision.authorize_inputs(config.env.keys().map(String::as_str), config.args.iter().map(String::as_str), false)
                .map_err(|code| SandboxSpawnError::refused(code, code))?;
            // Remote provisioners currently expose no mount policy contract.
            // Intentionally inert in multi-tenant mode (Rule 7): a VM alone
            // cannot attest a read-only workspace or private task scratch.
            if self.remote.is_some() {
                return Err(SandboxSpawnError::refused("execution_isolation_unavailable", "remote provider cannot attest tenant mount policy"));
            }
        }
        let id = config.id.clone();
        let refs = config
            .sandbox
            .as_ref()
            .map(|p| p.hosted_tool_host_lease_ids())
            .unwrap_or_default();
        if refs.len() > 16
            || refs.iter().collect::<std::collections::HashSet<_>>().len() != refs.len()
        {
            return Err(SandboxSpawnError::refused(
                "sandbox_tool_host_invalid",
                "Invalid hosted tool lease references",
            ));
        }
        let tool_hosts = refs
            .iter()
            .map(|id| self.pending_service(id, &config.id))
            .collect::<Result<Vec<_>, _>>()?;
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        if !tool_hosts.is_empty() {
            config
                .env
                .insert("COGNIA_GATEWAY_BRIDGE_NONCE".into(), nonce.clone());
        }
        let gateway = if config
            .env
            .contains_key(cognia_sandboxd::gateway_task::PAYLOAD_ENV)
        {
            let authority = cognia_external_agent::spawn_authority::gateway().ok_or_else(|| {
                SandboxSpawnError::refused(
                    "sandbox_gateway_authority_missing",
                    "A sandbox model task needs an authenticated Host gateway lease",
                )
            })?;
            if !(authority.authorized)() {
                return Err(SandboxSpawnError::refused(
                    "sandbox_gateway_authority_revoked",
                    "The model task lease is no longer valid",
                ));
            }
            config
                .env
                .insert("COGNIA_GATEWAY_BRIDGE_NONCE".into(), nonce.clone());
            config.env.insert(
                "COGNIA_GATEWAY_HOST_PORT".into(),
                authority.port.to_string(),
            );
            let managed_env: HashMap<_, _> = [
                "OPENAI_BASE_URL",
                "OPENAI_API_KEY",
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_AUTH_TOKEN",
            ]
            .into_iter()
            .filter_map(|name| config.env.get(name).map(|value| (name, value)))
            .collect();
            config.env.insert(
                "COGNIA_GATEWAY_RUNTIME_ENV".into(),
                serde_json::to_string(&managed_env).expect("gateway environment serializes"),
            );
            Some(authority)
        } else {
            None
        };
        let Some(placement) = config.sandbox.as_ref() else {
            return Err(SandboxSpawnError::refused(
                "sandbox_placement_required",
                "a sandbox spawn must carry its runtime environment placement",
            ));
        };
        let SandboxPlacement::Container { .. } = placement;
        if self.remote.is_some() {
            return self
                .prepare_remote(config, sink, leases, gateway, tool_hosts, nonce, requested)
                .await;
        }
        let cwd = config.cwd.clone().ok_or_else(|| {
            SandboxSpawnError::refused(
                "sandbox_workspace_required",
                "a sandbox runs the agent in its workspace and needs a cwd",
            )
        })?;
        let prepared = self
            .prepare_local(
                placement,
                &cwd,
                leases,
                &agent_network_ceiling(&config.sandbox_policy),
                Some((&id, &sink)),
            )
            .await?;
        let libc = prepared.libc;

        let invocation =
            bundled_invocation(&config.command, &config.args, &prepared.report.commands)
                .ok_or_else(|| {
                    SandboxSpawnError::refused(
                        "sandbox_command_unavailable",
                        format!(
                            "the agent bundle has no {} for {}",
                            config.command,
                            libc.as_str()
                        ),
                    )
                })?;

        let libc_volume = self.stage_libc(&prepared).await?;
        let mut tail = vec![format!(
            "{INJECTION_ROOT}/{}/bin/{}",
            libc.as_str(),
            invocation.name
        )];
        tail.extend(invocation.args.iter().cloned());
        let env = container_env(&prepared.admitted.spec, &config)?;
        let mut spec = self.local_runner_spec(&id, &prepared, libc_volume, env, tail)?;
        if let Some((_, cwd)) = person_mount_paths(&self.config.host, &cwd, prepared.binding.as_ref())? {
            let entries = spec.env.iter().filter_map(|entry| entry.split_once('='))
                .map(|(key, value)| (key.to_owned(), value.to_owned())).collect();
            let mut runtime = cognia_sandboxd::env::decode_runtime_config_env(&entries)
                .map_err(|error| SandboxSpawnError::refused("sandbox_runtime_config_invalid", error.to_string()))?
                .ok_or_else(|| SandboxSpawnError::refused("sandbox_runtime_config_invalid", "missing runtime configuration"))?;
            runtime.workspace_folder = cwd.clone();
            spec.working_dir = cwd;
            spec.env = encode_runtime_config_env(&runtime).map_err(|error| SandboxSpawnError::refused("sandbox_runtime_config_invalid", error.to_string()))?;
        }
        self.configure_workspace_ports(&mut spec, &cwd).await?;
        // P6d image staging may outlive a lease or credential rotation.
        if prepared.binding.as_ref().is_some_and(|binding| binding.workspace_id.starts_with("person:pb_"))
            && gateway.as_ref().is_none_or(|authority| !(authority.authorized)()) {
            return Err(SandboxSpawnError::refused("credential_delivery_refused", "person task lease expired before start"));
        }
        let bounded_workspace = spec.labels.get("cognia.writable-mib").and_then(|v| v.parse::<u32>().ok());
        let auth = prepared.auth.clone();
        let LocalPrepared {
            admitted,
            report,
            leases,
            waits,
            ..
        } = prepared;
        let mut placement = sandbox_placement(
            &admitted,
            &report,
            libc,
            &invocation,
            &config,
            DRIVER_NAME,
            egress_enforced(admitted.spec.egress.tier, false),
            self.multi_tenant(),
        );
        if admitted.spec.lifecycle == SandboxLifecycleKind::Persistent {
            let session = self
                .start_persistent(
                    spec,
                    auth,
                    &admitted.spec,
                    &config,
                    leases,
                    Arc::clone(&sink),
                )
                .await?;
            let running = session.running;
            placement["egress"]["enforced"] = json!(egress_enforced(
                admitted.spec.egress.tier,
                self.egress_live(&running.container_id),
            ));
            let size = &admitted.admission.size_class;
            let disk_mib = self.enforced_disk_mib(&running.container_id, size).await;
            placement["disk"] = disk_report(size, disk_mib, bounded_workspace);
            sink.sandbox_placement(&id, &placement);
            // The session shares its runtime, and its files, with others.
            let receipt = receipts::RunReceipt::start(
                &id,
                &running.container_id,
                receipts::draft(
                    leases::LOCAL_PROVIDER,
                    DRIVER_NAME,
                    requested,
                    receipts::local_limits(size, disk_mib),
                    session.wait,
                    session.start,
                    FilesRecovery::Kept,
                ),
                receipts::Measured::SharedRuntime,
                Arc::clone(&self.api),
                Arc::clone(&sink),
            );
            // The session's slot on its runtime is held until the session's
            // own cleanup is confirmed.
            let id = self.runners.adopt_scoped_holding(
                config,
                running,
                Some(placement),
                sink,
                session.cleanup,
                RunnerAttachments {
                    hold: Some(Box::new(session.slot)),
                    observer: Some(receipt),
                },
            );
            return self
                .finish_gateway_spawn(id, gateway, tool_hosts, nonce)
                .await;
        }
        let snapshot_mount = spec.mount.clone();
        let snapshot_bundle = spec
            .labels
            .get("cognia.bundle-digest")
            .cloned()
            .unwrap_or_default();
        let start_kind = if spec.labels.contains_key("cognia.snapshot-fork") {
            StartKind::RestoredSnapshot
        } else {
            StartKind::New
        };
        let _snapshot_workspace_guard = match &snapshot_mount {
            Some(mount) => Some(Arc::new(
                self.snapshot_workspace_lock(mount).read_owned().await,
            )),
            None => None,
        };
        let leases = OperationLeases {
            _workspace: _snapshot_workspace_guard.clone(),
            ..leases
        };
        let capacity = leases._capacity.clone();
        let running = self
            .start(spec, auth, leases)
            .await
            .map_err(|failure| match failure {
                RunFailure::Egress(error) => error,
                RunFailure::Pull(error) => SandboxSpawnError::refused(
                    "sandbox_image_unavailable",
                    format!("the project image could not be pulled: {error}"),
                ),
                RunFailure::Start(error) => SandboxSpawnError::fault(
                    "sandbox_container_start_failed",
                    format!("the sandbox did not start: {error}"),
                ),
                RunFailure::Timeout => SandboxSpawnError::fault(
                    "sandbox_container_start_failed",
                    "starting the sandbox timed out".to_string(),
                ),
            })?;

        if let Some(mount) = &snapshot_mount {
            if let Err(error) = self.remember_snapshot_runtime(
                &running.container_id,
                &format!("ephemeral:{}", running.container_id),
                &admitted.spec,
                mount,
                &snapshot_bundle,
            ) {
                let _ = self.api.stop_runtime(&running.container_id).await;
                let _ = self.api.remove(&running.container_id).await;
                return Err(error);
            }
        }
        placement["egress"]["enforced"] = json!(egress_enforced(
            admitted.spec.egress.tier,
            self.egress_live(&running.container_id),
        ));
        let size = &admitted.admission.size_class;
        let disk_mib = self.enforced_disk_mib(&running.container_id, size).await;
        placement["disk"] = disk_report(size, disk_mib, bounded_workspace);
        sink.sandbox_placement(&id, &placement);
        // Only the mounted workspace outlives an ephemeral container.
        let receipt = receipts::RunReceipt::start(
            &id,
            &running.container_id,
            receipts::draft(
                leases::LOCAL_PROVIDER,
                DRIVER_NAME,
                requested,
                receipts::local_limits(size, disk_mib),
                waits.summary(),
                start_kind,
                FilesRecovery::WorkspaceOnly,
            ),
            receipts::Measured::Container,
            Arc::clone(&self.api),
            Arc::clone(&sink),
        );
        // The capacity lease rides on the registry entry, which outlives the
        // agent until its container's removal is confirmed.
        let id = self.runners.adopt_holding(
            config,
            running,
            Some(placement),
            sink,
            RunnerAttachments {
                hold: capacity.map(|lease| Box::new(lease) as Box<dyn std::any::Any + Send + Sync>),
                observer: Some(receipt),
            },
        );
        self.finish_gateway_spawn(id, gateway, tool_hosts, nonce)
            .await
    }

    async fn finish_gateway_spawn(
        &self,
        id: String,
        gateway: Option<cognia_external_agent::spawn_authority::GatewayAuthority>,
        tool_hosts: Vec<crate::runtime::ToolHostService>,
        nonce: String,
    ) -> Result<String, SandboxSpawnError> {
        if gateway.is_none() && tool_hosts.is_empty() {
            return Ok(id);
        }
        // Cancellation during bridge startup must retain cleanup, just as
        // cancellation during the Docker create/exec handoff does.
        struct Pending {
            backend: Arc<DockerSandboxBackend>,
            scope: Option<cognia_external_agent::container_backend::AgentServiceScope>,
        }
        impl Drop for Pending {
            fn drop(&mut self) {
                if let Some(scope) = self.scope.take() {
                    let backend = self.backend.clone();
                    tokio::spawn(async move {
                        let _ = backend.runners.kill_service_scope(&scope).await;
                    });
                }
            }
        }
        let mut pending = Pending {
            backend: self.own.upgrade().expect("active backend"),
            scope: Some(
                self.runners
                    .service_scope(
                        &id,
                        cognia_external_agent::spawn_authority::current_origin().as_deref(),
                        "startup",
                    )
                    .map_err(|error| {
                        SandboxSpawnError::fault("sandbox_startup_scope_missing", error)
                    })?,
            ),
        };
        let count = tool_hosts.len();
        for (index, service) in tool_hosts.into_iter().enumerate() {
            let ready = (gateway.is_none() && index + 1 == count).then(|| nonce.clone());
            self.open_pending_bridge(service, ready).await?;
        }
        if let Some(authority) = gateway {
            let lease_id = match authority.device_id.as_deref() {
                Some(device) => format!("remote-tool-host:{device}:gateway:{nonce}"),
                None => format!("local-gateway:{nonce}"),
            };
            self.open_gateway_bridge(
                crate::runtime::ToolHostService {
                    agent_id: id.clone(),
                    owner_session_id: authority.task_id,
                    origin_device_id: authority.device_id.clone(),
                    lease_id,
                    generation: 1,
                    port: authority.port,
                    authorization: Some(authority.authorized),
                },
                nonce,
            )
            .await?;
        }
        pending.scope = None;
        Ok(id)
    }
}

#[async_trait]
impl SandboxExecBackend for DockerSandboxBackend {
    fn fault_allows_fallback(&self, isolation_mandatory: bool) -> bool {
        // Placement retains the brain's combined requireSandbox/minimum
        // decision, not the original explicit minimum. Passing it as the
        // mandatory flag preserves both reasons without inventing a tier.
        cognia_environment::policy::fault_disposition(
            self.multi_tenant(), isolation_mandatory, None,
        ) == cognia_environment::policy::FaultDisposition::FallBack
    }

    async fn spawn_sandboxed(
        &self,
        config: ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
    ) -> Result<String, SandboxSpawnError> {
        let local_allowlist = self.remote.is_none()
            && config.sandbox.as_ref().is_some_and(|placement| {
                placement
                    .spec()
                    .get("egress")
                    .and_then(|egress| egress.get("tier"))
                    .and_then(Value::as_str)
                    == Some("allowlist")
            });
        let requested = receipts::Requested::now();
        let reservation = Arc::new(
            self.runners
                .reserve(&config.id)
                .map_err(|error| SandboxSpawnError::refused("sandbox_agent_exists", error))?,
        );
        let mut cancellation = CancelSpawnOnDrop {
            reservation: reservation.clone(),
            armed: true,
        };
        let result = tokio::select! {
            biased;
            _ = reservation.cancelled() => Err(SandboxSpawnError::refused(
                "sandbox_spawn_cancelled", "the sandbox start was cancelled",
            )),
            result = async {
                let slot = self.preparation_slot().await;
                self.prepare_spawn(config, sink, OperationLeases {
                    _prepare: Some(slot), _reservation: Some(reservation.clone()),
                    ..OperationLeases::default()
                }, requested).await
            } => result,
        };
        cancellation.armed = result.is_err();
        result.map_err(|error| {
            if local_allowlist
                && error.kind
                    == cognia_external_agent::sandbox_routing_backend::SandboxErrorKind::Fault
            {
                egress::refused(error.to_string())
            } else {
                error
            }
        })
    }

    fn multi_tenant(&self) -> bool {
        self.admission.multi_tenant()
    }
}

#[async_trait]
impl ExecBackend for DockerSandboxBackend {
    async fn delete_retained_gateway_task(
        &self,
        task_id: &str,
        device: Option<&str>,
    ) -> Result<(), String> {
        if task_id.is_empty()
            || task_id.len() > 128
            || !task_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            || device.is_some_and(|id| id.is_empty() || id.len() > 256)
        {
            return Err("Invalid gateway task identity".into());
        }
        let prefix = format!("gateway-task-{task_id}");
        if self
            .runners
            .list()
            .iter()
            .any(|id| id == &prefix || id.starts_with(&format!("{prefix}:")))
        {
            return Err("Stop the gateway task before deleting its state".into());
        }
        let locations = self.retained_tasks.lock().locations(task_id, device);
        for location in locations {
            let Some(state) = tokio::time::timeout(
                Duration::from_secs(10),
                self.api.inspect_runtime(&location.container),
            )
            .await
            .map_err(|_| "Runtime inspection timed out")??
            else {
                continue;
            };
            let key = state
                .labels
                .get("cognia.runtime-key")
                .ok_or("Retained runtime has no ownership key")?;
            let lock = self.stage_lock(&format!("runtime:{key}"));
            let guard = lock.lock_owned().await;
            let Some(state) = tokio::time::timeout(
                Duration::from_secs(10),
                self.api.inspect_runtime(&location.container),
            )
            .await
            .map_err(|_| "Runtime inspection timed out")??
            else {
                continue;
            };
            if !cognia_external_agent::container_backend::is_owned(&state.labels)
                || state
                    .labels
                    .get(cognia_external_agent::container_backend::DEPLOYMENT_LABEL)
                    .map(String::as_str)
                    != Some(self.config.deployment_id.as_str())
                || state
                    .labels
                    .get(cognia_external_agent::container_backend::PERSISTENT_RUNTIME_LABEL)
                    .map(String::as_str)
                    != Some("1")
                || state.labels.get("cognia.project-id") != Some(&location.project)
                || state.labels.get("cognia.spec-digest") != Some(&location.digest)
            {
                return Err("Retained task runtime ownership changed".into());
            }
            let body = self
                .admission
                .stored_spec(&location.digest)
                .ok_or("Retained task environment is no longer authorized")?;
            let tiers = self.available_tiers().await.map_err(|e| e.to_string())?;
            let admitted = self
                .admission
                .recheck(&body, &tiers)
                .map_err(|e| e.to_string())?;
            if admitted.spec.spec_digest != location.digest
                || admitted.spec.project_id != location.project
            {
                return Err("Retained task environment changed".into());
            }
            struct Restore {
                api: Arc<dyn SandboxDockerApi>,
                id: Option<String>,
                guard: Option<tokio::sync::OwnedMutexGuard<()>>,
            }
            impl Drop for Restore {
                fn drop(&mut self) {
                    if let Some(id) = self.id.take() {
                        let api = self.api.clone();
                        let guard = self.guard.take();
                        tokio::spawn(async move {
                            let _guard = guard;
                            let _ = tokio::time::timeout(
                                Duration::from_secs(10),
                                api.stop_runtime(&id),
                            )
                            .await;
                        });
                    }
                }
            }
            let mut restore = Restore {
                api: self.api.clone(),
                id: (!state.running).then(|| location.container.clone()),
                guard: Some(guard),
            };
            if !state.running {
                tokio::time::timeout(
                    Duration::from_secs(10),
                    self.api.start_runtime(&location.container),
                )
                .await
                .map_err(|_| "Runtime startup timed out")??;
            }
            if self
                .port_spec(&location.project, &location.container)
                .await
                .map_err(|e| e.to_string())?
                .is_none_or(|spec| spec.spec_digest != location.digest)
            {
                return Err("Retained task runtime admission changed".into());
            }
            let mut command = vec![
                format!("{INJECTION_ROOT}/bin/cognia-sandboxd"),
                "delete-gateway-task".into(),
                "--task-id".into(),
                task_id.into(),
            ];
            if let Some(device) = device {
                command.extend(["--device-id".into(), device.into()]);
            }
            persistent::control(
                &self.api,
                cognia_external_agent::container_backend::RunnerExecSpec {
                    workspace_env: BTreeMap::new(),
                    container_id: location.container.clone(),
                    command,
                    env: vec![],
                    working_dir: WORKSPACE_TARGET.into(),
                },
            )
            .await?;
            if !state.running {
                tokio::time::timeout(
                    Duration::from_secs(10),
                    self.api.stop_runtime(&location.container),
                )
                .await
                .map_err(|_| "Runtime stop timed out")??;
                restore.id = None;
            }
        }
        self.retained_tasks.lock().forget(task_id, device)?;
        Ok(())
    }
    /// Reached only when this backend is used without the router. A spawn with
    /// a placement still works; one without has no environment to run in.
    async fn spawn(
        &self,
        config: ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
    ) -> Result<String, String> {
        self.spawn_sandboxed(config, sink)
            .await
            .map_err(|error| error.to_string())
    }

    async fn send(&self, id: &str, message: &str) -> Result<(), String> {
        self.runners.send(id, message).await
    }

    async fn kill(&self, id: &str) -> Result<(), String> {
        self.runners.kill(id).await
    }

    async fn kill_all(&self) -> Result<(), String> {
        // Earlier sessions can release capacity while a later stop blocks.
        self.cancel_standby_retry();
        let stopped = self.runners.kill_all().await;
        let drained = self.drain_standby().await;
        stopped.and(drained)
    }

    async fn status(&self, id: &str) -> Option<ExternalAgentProcessState> {
        self.runners.status(id)
    }

    async fn list(&self) -> Vec<String> {
        self.runners.list()
    }

    async fn is_running(&self, id: &str) -> Result<bool, String> {
        self.runners.is_running(id)
    }

    async fn get_info(&self, id: &str) -> Result<Value, String> {
        self.runners.get_info(id)
    }

    async fn set_running(&self, id: &str) -> Result<(), String> {
        self.runners
            .set_state(id, ExternalAgentProcessState::Running)
    }

    async fn set_failed(&self, id: &str) -> Result<(), String> {
        self.runners
            .set_state(id, ExternalAgentProcessState::Failed)
    }

    fn kind(&self) -> &'static str {
        "container"
    }

    async fn reap_orphans(&self) -> Result<Vec<String>, String> {
        if self.remote.is_some() {
            return Ok(self.adopt_remote_instances().await);
        }
        let mut reaped = reap_owned_orphans(
            &self.container,
            &self.config.instance_id,
            &self.config.deployment_id,
        )
        .await?;
        reaped.extend(self.sweep_egress_runtimes().await?);
        reaped.extend(self.sweep_bundle_volumes().await);
        reaped.extend(self.adopt_remote_instances().await);
        // What a previous process left running is charged before anything
        // new can start beside it (ADR-0269).
        let adopted = self.adopt_local_runtimes().await;
        if !adopted.is_empty() {
            log::info!(
                "charged {} persistent runtime(s) left by a previous process",
                adopted.len()
            );
        }
        Ok(reaped)
    }

    fn routes_sandboxes(&self) -> bool {
        true
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use cognia_environment::catalog::{OfferedBundle, SizeClass};
    use cognia_environment::policy::Admission;
    use cognia_environment::spec::{
        DeclaredUserSource, EgressSpec, EnvironmentSource, IsolationRequirement, LifecycleCommands,
        SandboxLifecycleKind, SpecBundle, SpecImage,
    };
    use cognia_external_agent::container_backend::test_support::{FakeContainerApi, ScriptedExit};
    use cognia_external_agent::container_backend::AGENT_ID_LABEL;
    use cognia_external_agent::exec_backend::test_support::RecordingAgentEmitter;
    use cognia_external_agent::exec_backend::{
        EmitterEventSink, PLACEMENT_CHANNEL, SANDBOX_RECEIPT_CHANNEL,
    };
    use cognia_external_agent::sandbox_routing_backend::SandboxErrorKind;
    use cognia_sandboxd::layout::Arch;
    use cognia_sandboxd::manifest::{BundleCommand, GlibcVersion};
    use cognia_sandboxd::passwd::ResolvedUser;
    use cognia_sandboxd::probe::ProbeProblem;
    use std::collections::HashMap;
    use std::path::PathBuf;

    const IMAGE_DIGEST: &str =
        "sha256:1111111111111111111111111111111111111111111111111111111111111111";
    const BUNDLE_DIGEST: &str =
        "sha256:2222222222222222222222222222222222222222222222222222222222222222";
    const CWD: &str = "/srv/workspaces/ws-1";

    pub(super) const PORT_CWD: &str = "/srv/workspaces/port-lease-fixture";

    pub(super) fn install_port_provider() {
        static INSTALLED: std::sync::Once = std::sync::Once::new();
        INSTALLED.call_once(|| {
            cognia_core::workspace_env::set_workspace_env_provider(Arc::new(|query| {
                if query
                    .cwd
                    .to_string_lossy()
                    .contains("cognia-real-pool-port-fixture-")
                {
                    return cognia_task_workspace_host::workspace_env::resolve_workspace_env(query);
                }
                if query.cwd == Path::new("/srv/workspaces/port-lease-error") {
                    return Err("port range exhausted".into());
                }
                if query.cwd != Path::new(PORT_CWD) {
                    return Ok(None);
                }
                assert_eq!(
                    query.namespace,
                    cognia_core::workspace_env::HOST_LOOPBACK_NAMESPACE
                );
                Ok(Some(BTreeMap::from([
                    ("COGNIA_PORT".into(), "41000".into()),
                    ("COGNIA_PORT_COUNT".into(), "10".into()),
                    ("PORT".into(), "41000".into()),
                ])))
            }))
            .unwrap();
        });
    }

    pub(crate) fn real_workspace_env_fixture(
        kind: &str,
    ) -> (tempfile::TempDir, BTreeMap<String, String>) {
        static STORE: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();
        STORE.get_or_init(|| {
            let store = tempfile::tempdir().unwrap();
            cognia_task_workspace_host::host_surface::install(store.path().to_path_buf()).unwrap();
            store
        });
        install_port_provider();
        let root = tempfile::Builder::new()
            .prefix("cognia-real-pool-port-fixture-")
            .tempdir()
            .unwrap();
        cognia_task_workspace_host::host_surface::ensure_subject_port_lease_sync(
            serde_json::from_value(serde_json::json!(kind)).unwrap(),
            root.path().to_string_lossy().into_owned(),
            root.path().to_string_lossy().into_owned(),
            None,
        )
        .unwrap();
        let env = cognia_task_workspace_host::workspace_env::resolve_workspace_env(
            cognia_core::workspace_env::WorkspaceEnvQuery {
                cwd: root.path().to_path_buf(),
                workspace_id: None,
                namespace: cognia_core::workspace_env::HOST_LOOPBACK_NAMESPACE.into(),
            },
        )
        .unwrap()
        .unwrap();
        (root, env)
    }

    #[tokio::test]
    async fn real_provider_frontend_leases_reach_pool_boot_and_exec_unchanged() {
        for kind in ["project-root", "desktop-session"] {
            let (cwd, expected) = real_workspace_env_fixture(kind);
            let mut environment = spec(EgressTier::Off, None);
            environment.lifecycle = SandboxLifecycleKind::Persistent;
            let harness = Harness::new(
                admitted(environment.clone(), IsolationTier::Container),
                report(vec![command("kiro-cli", None)], Vec::new()),
                0,
            );
            let mut config = spawn_config("real-port-agent", "kiro-cli", &[], &environment);
            config.cwd = Some(cwd.path().to_string_lossy().into_owned());
            config.env.insert("PORT".into(), "9999".into());
            harness.spawn(config).await.unwrap();
            {
                let specs = harness.specs();
                let boot = specs.iter().find(|spec| spec.cmd[0] == "serve").unwrap();
                assert_eq!(boot.workspace_env, expected);
                assert_eq!(decode_agent_environment(&boot.env).workspace_env, expected);
                let execs = harness.api.runtime_execs.lock();
                let exec = execs
                    .iter()
                    .find(|e| e.command.iter().any(|arg| arg == "connect-agent"))
                    .unwrap();
                assert_eq!(exec.workspace_env, expected);
                assert_eq!(decode_agent_environment(&exec.env).workspace_env, expected);
            }
            harness.backend.kill("real-port-agent").await.unwrap();
        }
    }

    #[tokio::test]
    async fn workspace_ports_reach_persistent_boot_and_exec_as_a_trusted_layer() {
        install_port_provider();
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let harness = Harness::new(
            admitted(environment.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let mut config = spawn_config("trusted-port-agent", "kiro-cli", &[], &environment);
        config.cwd = Some(PORT_CWD.into());
        config.env.insert("PORT".into(), "9999".into());
        harness.spawn(config).await.unwrap();
        let specs = harness.specs();
        let boot_spec = specs.iter().find(|s| s.cmd[0] == "serve").unwrap();
        let boot = decode_agent_environment(&boot_spec.env);
        assert!(boot.spawn_env.is_empty());
        assert_eq!(boot.workspace_env["PORT"], "41000");
        assert_eq!(boot_spec.workspace_env, boot.workspace_env);
        let execs = harness.api.runtime_execs.lock();
        let exec = execs
            .iter()
            .find(|e| e.command.iter().any(|arg| arg == "connect-agent"))
            .unwrap();
        let runtime = decode_agent_environment(&exec.env);
        assert_eq!(runtime.spawn_env["PORT"], "9999");
        assert_eq!(runtime.workspace_env, boot.workspace_env);
        assert_eq!(exec.workspace_env, boot.workspace_env);
        drop(execs);
        harness.backend.kill("trusted-port-agent").await.unwrap();
        let before = harness
            .specs()
            .iter()
            .filter(|s| s.cmd[0] == "serve")
            .count();
        let mut refused = spawn_config("refused-port-agent", "kiro-cli", &[], &environment);
        refused.cwd = Some("/srv/workspaces/port-lease-error".into());
        let error = harness.spawn(refused).await.unwrap_err();
        assert!(format!("{error:?}").contains("port range exhausted"));
        assert_eq!(
            harness
                .specs()
                .iter()
                .filter(|s| s.cmd[0] == "serve")
                .count(),
            before
        );
    }

    #[tokio::test]
    async fn workspace_port_resolution_none_and_error_are_distinct() {
        install_port_provider();
        assert!(workspace_port_env("/srv/workspaces/no-lease")
            .await
            .unwrap()
            .is_empty());
        let err = workspace_port_env("/srv/workspaces/port-lease-error")
            .await
            .unwrap_err();
        assert!(format!("{err:?}").contains("port range exhausted"));
    }

    /// Scripted admission: the driver's tests are about containers, and
    /// admission has its own tests in `cognia-environment`.
    pub(super) struct FakeAdmission {
        pub(super) outcome: Mutex<Result<AdmittedSandbox, SandboxSpawnError>>,
        probes: Mutex<HashMap<(String, String), Value>>,
        offered: Mutex<Vec<String>>,
        pub(super) tiers_seen: Mutex<Vec<Vec<IsolationTier>>>,
        pub(super) multi_tenant: bool,
        /// What `registry_auth` answers for every registry.
        pub(super) auth: Mutex<Option<RegistryAuth>>,
        /// What `size_classes` answers: none keeps no share for a person.
        pub(super) size_classes: Mutex<Vec<SizeClass>>,
    }

    impl FakeAdmission {
        pub(super) fn admitting(admitted: AdmittedSandbox) -> Arc<Self> {
            Arc::new(Self {
                outcome: Mutex::new(Ok(admitted)),
                probes: Mutex::new(HashMap::new()),
                offered: Mutex::new(vec![BUNDLE_DIGEST.to_string()]),
                tiers_seen: Mutex::new(Vec::new()),
                multi_tenant: false,
                auth: Mutex::new(None),
                size_classes: Mutex::new(Vec::new()),
            })
        }
    }

    impl SandboxAdmission for FakeAdmission {
        fn verify_local_execution(&self, _: &AdmittedSandbox, _: &Path, _: bool, _: bool)
            -> Result<(), SandboxSpawnError> { Ok(()) }
        fn size_classes(&self) -> Vec<SizeClass> {
            self.size_classes.lock().clone()
        }

        fn stored_spec(&self, digest: &str) -> Option<Value> {
            self.outcome
                .lock()
                .as_ref()
                .ok()
                .filter(|admitted| admitted.spec.spec_digest == digest)
                .and_then(|admitted| serde_json::to_value(&admitted.spec).ok())
        }

        fn multi_tenant(&self) -> bool {
            self.multi_tenant
        }

        fn admit(
            &self,
            _spec: &Value,
            available_tiers: &[IsolationTier],
        ) -> Result<AdmittedSandbox, SandboxSpawnError> {
            self.tiers_seen.lock().push(available_tiers.to_vec());
            self.outcome.lock().clone()
        }

        fn registry_auth(
            &self,
            _registry: &str,
        ) -> Result<Option<RegistryAuth>, SandboxSpawnError> {
            Ok(self.auth.lock().clone())
        }

        fn cached_probe(&self, user_image_digest: &str, bundle_digest: &str) -> Option<Value> {
            self.probes
                .lock()
                .get(&(user_image_digest.to_string(), bundle_digest.to_string()))
                .cloned()
        }

        fn record_probe(&self, user_image_digest: &str, bundle_digest: &str, entry: &Value) {
            self.probes.lock().insert(
                (user_image_digest.to_string(), bundle_digest.to_string()),
                entry.clone(),
            );
        }

        fn offered_bundle_digests(&self) -> Vec<String> {
            self.offered.lock().clone()
        }
    }

    fn host() -> RunnerHostSettings {
        RunnerHostSettings {
            workspaces_dir: PathBuf::from("/srv/workspaces"),
            workspaces_volume: None,
            seccomp_json: None,
            memory_bytes: 2048 * 1024 * 1024,
            nano_cpus: 2_000_000_000,
            pids_limit: 512,
            network_mode: "bridge".to_string(),
        }
    }

    pub(super) fn config() -> DockerSandboxConfig {
        DockerSandboxConfig {
            deployment_id: "dep1".to_string(),
            instance_id: "inst1".to_string(),
            host: host(),
            capacity: LocalCapacityConfig::default(),
        }
    }

    pub(super) fn decode_agent_environment(env: &[String]) -> RuntimeConfigV1 {
        let entries = env
            .iter()
            .map(|entry| {
                let (key, value) = entry.split_once('=').unwrap();
                (key.to_string(), value.to_string())
            })
            .collect();
        cognia_sandboxd::env::decode_runtime_config_env(&entries)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn runtime_preserves_remote_unsets_interpolation_cwd_and_lifecycle() {
        let mut spec = spec(EgressTier::Off, None);
        spec.container_env
            .insert("PATH".into(), "${containerEnv:PATH}:/project/bin".into());
        spec.remote_env.insert("OLD".into(), None);
        spec.remote_env.insert(
            "PATH".into(),
            Some("${containerEnv:PATH}:/tools/bin".into()),
        );
        spec.workspace_folder = Some("/workspace/app".into());
        spec.lifecycle_timeout_ms = Some(12_000);
        spec.lifecycle_commands.post_create = Some(cognia_environment::spec::CommandSpec::Argv {
            argv: vec!["npm".into(), "ci".into()],
        });
        let spawn = spawn_config("config-test", "node", &[], &spec);
        let encoded = container_env(&spec, &spawn).unwrap();
        assert!(encoded
            .iter()
            .all(|entry| entry.starts_with("COGNIA_SANDBOXD_RUNTIME_CONFIG_")));
        let runtime = decode_agent_environment(&encoded);
        assert_eq!(runtime.remote_env["OLD"], None);
        assert_eq!(runtime.workspace_folder, "/workspace/app");
        assert_eq!(runtime.lifecycle_timeout_ms, 12_000);
        assert_eq!(
            runtime.container_env["PATH"],
            "${containerEnv:PATH}:/project/bin"
        );
        assert!(runtime.lifecycle_commands.post_create.is_some());
    }

    pub(super) fn spec(egress: EgressTier, declared: Option<DeclaredUser>) -> EnvironmentSpec {
        EnvironmentSpec {
            version: 1,
            spec_digest: "sha256:9999999999999999999999999999999999999999999999999999999999999999"
                .to_string(),
            project_id: "proj-1".to_string(),
            source: EnvironmentSource::ProjectSetting {
                catalog_entry_id: "node-22".to_string(),
            },
            image: SpecImage::Registry(cognia_environment::spec::RegistrySpecImage {
                registry: "ghcr.io".to_string(),
                repository: "acme/dev".to_string(),
                digest: IMAGE_DIGEST.to_string(),
                catalog_entry_id: Some("node-22".to_string()),
                build_key: None,
            }),
            bundle: SpecBundle {
                digest: BUNDLE_DIGEST.to_string(),
                release_tag: "v1.2.3".to_string(),
                pinned: false,
            },
            isolation: IsolationRequirement {
                minimum: IsolationTier::Container,
            },
            size_class_id: "small".to_string(),
            lifecycle: SandboxLifecycleKind::Ephemeral,
            user: SpecUser { declared },
            container_env: BTreeMap::from([("PROJECT_FLAG".to_string(), "1".to_string())]),
            remote_env: BTreeMap::new(),
            workspace_folder: None,
            lifecycle_timeout_ms: None,
            lifecycle_commands: LifecycleCommands::default(),
            forward_ports: Vec::new(),
            egress: EgressSpec {
                tier: egress,
                preset_ids: Vec::new(),
                approved_domains: Vec::new(),
            },
            workspace_config_digest: None,
            explain: None,
        }
    }

    pub(super) fn admitted(spec: EnvironmentSpec, tier: IsolationTier) -> AdmittedSandbox {
        AdmittedSandbox {
            admission: Admission {
                spec_digest: spec.spec_digest.clone(),
                actual_tier: tier,
                size_class: SizeClass {
                    id: "small".to_string(),
                    label: "Small".to_string(),
                    cpu_millis: 1500,
                    memory_mib: 4096,
                    ephemeral_storage_mib: 10_240,
                    volume_mib: 20_480,
                    gpu: None,
                },
                bundle: OfferedBundle {
                    registry: "ghcr.io".to_string(),
                    repository: "cognia/agent-bundle".to_string(),
                    digest: BUNDLE_DIGEST.to_string(),
                    release_tag: "v1.2.3".to_string(),
                },
            },
            spec,
        }
    }

    pub(super) fn command(name: &str, package: Option<&str>) -> BundleCommand {
        BundleCommand {
            name: name.to_string(),
            package: package.map(str::to_string),
        }
    }

    pub(super) fn report(commands: Vec<BundleCommand>, problems: Vec<ProbeProblem>) -> ProbeReport {
        ProbeReport {
            version: PROBE_REPORT_VERSION,
            arch: Arch::Amd64,
            libc: Some(Libc::Glibc),
            glibc_version: Some(GlibcVersion {
                major: 2,
                minor: 36,
            }),
            interpreter: Some("/lib64/ld-linux-x86-64.so.2".to_string()),
            shell: Some("/bin/sh".to_string()),
            user: Some(ResolvedUser {
                name: Some("vscode".to_string()),
                uid: 10001,
                gid: 10001,
                groups: vec![10001],
                home: Some("/home/vscode".to_string()),
            }),
            user_remapped_from: Some(Ownership {
                uid: 1000,
                gid: 1000,
            }),
            workspace_owner: Some(Ownership {
                uid: 10001,
                gid: 10001,
            }),
            home_writable: Some(true),
            workspace_writable: true,
            ca_bundle: Some("/etc/ssl/certs/ca-certificates.crt".to_string()),
            runtimes: vec!["codex".to_string()],
            commands,
            problems,
        }
    }

    pub(super) fn spawn_config(
        id: &str,
        command: &str,
        args: &[&str],
        spec: &EnvironmentSpec,
    ) -> ExternalAgentSpawnConfig {
        ExternalAgentSpawnConfig {
            id: id.to_string(),
            command: command.to_string(),
            args: args.iter().map(|arg| arg.to_string()).collect(),
            env: HashMap::from([("ANTHROPIC_API_KEY".to_string(), "sk-test".to_string())]),
            cwd: Some(CWD.to_string()),
            framing: Default::default(),
            sandbox_policy: Default::default(),
            sandbox: Some(SandboxPlacement::Container {
                origin: None,
                owner: None,
                binding: None,
                hosted_tool_host_lease_ids: Vec::new(),
                provider: None,
                workspace: None,
                spec: serde_json::to_value(spec).expect("a spec serializes"),
                isolation_mandatory: false,
            }),
        }
    }

    /// Scripts the fake so `install` and `probe` containers finish by
    /// themselves and the agent container keeps running, as a real one does.
    fn script(api: &Arc<FakeContainerApi>, probe: ProbeReport, probe_code: i64) {
        let json = serde_json::to_vec(&probe).expect("a report serializes");
        api.script_exits(move |spec| match spec.cmd.first().map(String::as_str) {
            Some("install") => Some(ScriptedExit {
                stdout: b"AlreadyCurrent\n".to_vec(),
                stderr: Vec::new(),
                code: 0,
            }),
            Some("probe") => Some(ScriptedExit {
                stdout: json.clone(),
                stderr: Vec::new(),
                code: probe_code,
            }),
            _ => None,
        });
    }

    pub(super) struct Harness {
        pub(super) api: Arc<FakeContainerApi>,
        pub(super) admission: Arc<FakeAdmission>,
        pub(super) backend: Arc<DockerSandboxBackend>,
        emitter: Arc<RecordingAgentEmitter>,
        _workspace_roots: Option<tempfile::TempDir>,
    }

    impl Harness {
        pub(super) fn new(admitted: AdmittedSandbox, probe: ProbeReport, probe_code: i64) -> Self {
            Self::with_mode(admitted, probe, probe_code, false)
        }

        pub(super) fn with_mode(admitted: AdmittedSandbox, probe: ProbeReport, probe_code: i64, multi_tenant: bool) -> Self {
            let api = FakeContainerApi::new();
            if multi_tenant { *api.runtimes.lock() = Ok(vec!["runc".into(), "runsc".into()]); }
            script(&api, probe, probe_code);
            let mut admission = FakeAdmission::admitting(admitted);
            Arc::get_mut(&mut admission).unwrap().multi_tenant = multi_tenant;
            let roots = multi_tenant.then(|| tempfile::tempdir().unwrap());
            let base = roots.as_ref().map(|dir| dir.path().canonicalize().unwrap());
            if let Some(base) = &base {
                std::fs::create_dir_all(base.join(p4_decision(true).binding.workspace_subpath())).unwrap();
            }
            let backend = DockerSandboxBackend::build_with_roots(api.clone(), admission.clone(), config(), None, base);
            Self {
                api,
                admission,
                backend,
                _workspace_roots: roots,
                emitter: RecordingAgentEmitter::new(),
            }
        }

        fn project_root(&self) -> String {
            self.backend.workspace_roots.as_ref().map(|base|
                base.join(p4_decision(true).binding.workspace_subpath()).to_str().unwrap().to_string()
            ).unwrap_or_else(|| "/srv/workspaces/project".into())
        }

        pub(super) async fn spawn(
            &self,
            config: ExternalAgentSpawnConfig,
        ) -> Result<String, SandboxSpawnError> {
            self.backend
                .spawn_sandboxed(config, EmitterEventSink::new(self.emitter.clone()))
                .await
        }

        pub(super) fn specs(&self) -> Vec<RunnerSpec> {
            self.api.specs.lock().clone()
        }

        fn placement(&self) -> Value {
            self.emitter
                .events()
                .into_iter()
                .find(|(channel, _)| channel == PLACEMENT_CHANNEL)
                .map(|(_, payload)| payload["placement"].clone())
                .expect("a sandbox spawn emits its placement")
        }
    }

    fn p4_decision(write: bool) -> cognia_external_agent::spawn_authority::ExecutionAdmission {
        use cognia_external_agent::spawn_authority::{ExecutionAdmission, PlacementBinding};
        ExecutionAdmission {
            binding: PlacementBinding { org_id: "org_a".into(), workspace_id: "workspace".into(), actor_user_id: "usr_a".into(), run_id: "task".into() },
            actions: vec!["execution.request".into(), if write { "workspace.write" } else { "workspace.read" }.into()],
        }
    }

    #[tokio::test]
    async fn p4_review_structured_env_argv_and_lifecycle_config_require_use_and_report_injection() {
        use cognia_external_agent::spawn_authority::with_execution_admission;
        for channel in ["spawn", "container", "remote", "argv", "file"] {
            let mut environment = spec(EgressTier::Off, None);
            let payload = r#"{"provider":{"options":{"apiKey":"fixture"}}}"#;
            if channel == "container" { environment.container_env.insert("OPENCODE_CONFIG_CONTENT".into(), payload.into()); }
            if channel == "remote" { environment.remote_env.insert("OPENCODE_CONFIG_CONTENT".into(), Some(payload.into())); }
            if channel == "file" { environment.lifecycle_commands.on_create = Some(cognia_environment::spec::CommandSpec::Shell { command: "printf '%s' '{\"apiKey\":\"fixture\"}' > /tmp/provider.json".into() }); }
            let harness = Harness::with_mode(admitted(environment.clone(), IsolationTier::Gvisor), report(vec![command("kiro-cli", None)], vec![]), 0, true);
            let mut config = spawn_config("structured", "kiro-cli", &[], &environment);
            config.cwd = Some(harness.project_root());
            config.env.clear(); // Isolate this channel from the helper's ambient API key.
            if channel == "spawn" { config.env.insert("OPENCODE_CONFIG_CONTENT".into(), payload.into()); }
            if channel == "argv" { config.args = vec!["--config".into(), "/workspace/provider.json".into()]; }
            let mut decision = p4_decision(false); config.sandbox.as_mut().unwrap().stamp(decision.clone(), cognia_external_agent::spawn_authority::ExecutionOrigin::Derived).unwrap();
            let error = with_execution_admission(Some(decision.clone()), harness.spawn(config.clone())).await.unwrap_err();
            assert_eq!(error.code, "credential_use_forbidden", "{channel}");
            assert!(harness.specs().is_empty(), "{channel} ran before credential admission");
            decision.actions.push("credential.use".into());
            with_execution_admission(Some(decision), harness.spawn(config)).await.unwrap();
            assert_eq!(harness.placement()["credentials"]["mode"], "injected-env", "{channel}");
            harness.backend.kill("structured").await.unwrap();
        }
    }

    #[tokio::test]
    async fn p4_review_single_user_full_placement_is_byte_identical_to_the_head_shape() {
        // Full object frozen from HEAD's sandbox_placement, including its
        // historical credential label even when explicit plaintext is present.
        for gateway in [false, true] {
            let environment = spec(EgressTier::Off, None);
            let harness = Harness::new(admitted(environment.clone(), IsolationTier::Container), report(vec![command("kiro-cli", None)], vec![]), 0);
            let mut config = spawn_config("legacy", "kiro-cli", &[], &environment);
            config.env.insert("OPENCODE_CONFIG_CONTENT".into(), r#"{"apiKey":"fixture"}"#.into());
            if gateway { config.env.insert("COGNIA_GATEWAY_TOKEN".into(), "fixture-lease".into()); }
            harness.spawn(config).await.unwrap();
            let expected = json!({
                "kind":"sandbox", "driver":"docker", "specDigest":environment.spec_digest,
                "image":format!("ghcr.io/acme/dev@{IMAGE_DIGEST}"), "sizeClassId":"small", "isolationTier":"container",
                "bundle":{"digest":BUNDLE_DIGEST,"releaseTag":"v1.2.3","libc":"glibc"}, "command":"kiro-cli",
                "user":{"name":"vscode","uid":10001,"gid":10001,"remappedFrom":{"uid":1000,"gid":1000}},
                "egress":{"tier":"off","enforced":true},
                "credentials":{"mode":if gateway {"gateway-lease"} else {"none"}},
                "disk":{"ephemeralStorageMib":10_240,"enforced":false,"workspaceMib":20_480,"workspaceEnforced":false}
            });
            assert_eq!(serde_json::to_vec(&harness.placement()).unwrap(), serde_json::to_vec(&expected).unwrap());
            harness.backend.kill("legacy").await.unwrap();
        }
    }

    #[tokio::test]
    async fn p4_review_reused_agent_id_gets_distinct_runtime_and_scratch_per_generation() {
        use cognia_external_agent::spawn_authority::with_execution_admission;
        let environment = spec(EgressTier::Off, None);
        let harness = Harness::with_mode(admitted(environment.clone(), IsolationTier::Gvisor), report(vec![command("kiro-cli", None)], vec![]), 0, true);
        let mut previous: Option<(String, String)> = None;
        for run in ["generation-1", "generation-2"] {
            let mut decision = p4_decision(true); decision.binding.run_id = run.into();
            let mut config = spawn_config("reused", "kiro-cli", &[], &environment); config.env.clear();
            config.cwd = Some(harness.project_root());
            config.sandbox.as_mut().unwrap().stamp(decision.clone(), cognia_external_agent::spawn_authority::ExecutionOrigin::Derived).unwrap();
            with_execution_admission(Some(decision.clone()), harness.spawn(config)).await.unwrap();
            let specs = harness.specs();
            let agent = specs.iter().rev().find(|spec| spec.cmd.first().is_some_and(|arg| arg == "init-agent")).unwrap();
            assert!(specs.iter().all(|spec| spec.cmd.first().is_none_or(|arg| arg != "serve")));
            let scratch = agent.tmpfs.iter().find(|path| path.starts_with("/scratch/")).unwrap().clone();
            assert_eq!(scratch, format!("{}:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size={},nr_inodes=16384", decision.binding.scratch_path(), 10_240_u64*1024*1024/3));
            assert_eq!(agent.name, format!("cognia-agent-reused-{}", decision.binding.run_scope_digest()));
            let current = (agent.name.clone(), scratch);
            if let Some(previous) = previous { assert_ne!(current.0, previous.0); assert_ne!(current.1, previous.1); }
            previous = Some(current);
            harness.backend.kill("reused").await.unwrap();
            tokio::time::timeout(Duration::from_secs(2), async {
                while harness.backend.runners.contains("reused") { tokio::task::yield_now().await; }
            }).await.unwrap();
        }
    }

    #[test]
    fn p6d_person_subdirectory_cwd_still_mounts_only_the_personal_root() {
        let temp = tempfile::tempdir().unwrap(); let mut settings = host(); settings.workspaces_dir = temp.path().into();
        let account = "pb_0123456789abcdef01234567";
        let policy = cognia_external_agent::presets::SpawnPolicy::new(temp.path().into(),false);
        let (root,_) = cognia_external_agent::person_workspace::person_workspace_prepare(&policy,account,None,1024).unwrap();
        let child = root.join("child"); std::fs::create_dir(&child).unwrap();
        let binding = cognia_external_agent::spawn_authority::PlacementBinding { org_id:"org_p6d_mount".into(),actor_user_id:"usr_p6d_mount".into(),
            workspace_id:format!("person:{account}"),run_id:"p6d-run".into() };
        let (mount,cwd) = person_mount_paths(&settings,child.to_str().unwrap(),Some(&binding)).unwrap().unwrap();
        assert_eq!(mount,root); assert_eq!(cwd,format!("{WORKSPACE_TARGET}/child"));
        assert!(person_mount_paths(&settings,temp.path().to_str().unwrap(),Some(&binding)).is_err());
        #[cfg(unix)] {
            std::os::unix::fs::symlink(temp.path(),root.join("escape")).unwrap();
            assert!(person_mount_paths(&settings,root.join("escape").to_str().unwrap(),Some(&binding)).is_err());
        }
    }

    #[tokio::test]
    async fn organization_workspace_cannot_retain_compute_after_the_run_lease() {
        use cognia_external_agent::spawn_authority::{with_execution_admission, ExecutionOrigin};
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let harness = Harness::with_mode(admitted(environment.clone(), IsolationTier::Gvisor),
            report(vec![command("kiro-cli", None)], vec![]), 0, true);
        let mut placement = spawn_config("project", "kiro-cli", &[], &environment).sandbox.unwrap();
        let decision = p4_decision(true);
        placement.stamp(decision.clone(), ExecutionOrigin::Derived).unwrap();
        let root = harness.project_root();
        let refusal = with_execution_admission(Some(decision),
            harness.backend.prepare_local(&placement, &root, OperationLeases::default(), &NetworkPolicy::On, None)
        ).await.err().unwrap();
        assert_eq!(refusal.code, "execution_isolation_unavailable");
        let mut config = spawn_config("project", "kiro-cli", &[], &environment);
        config.cwd = Some(root);
        config.env.clear();
        config.sandbox = Some(placement);
        let error = with_execution_admission(Some(p4_decision(true)), harness.spawn(config)).await.unwrap_err();
        assert_eq!(error.code, "execution_isolation_unavailable");
        assert!(harness.specs().is_empty());
    }

    #[tokio::test]
    async fn p4_local_mounts_and_scratch_follow_host_standing_without_changing_single_user() {
        use cognia_external_agent::spawn_authority::with_execution_admission;
        for multi in [false, true] {
            for write in [false, true] {
                let environment = spec(EgressTier::Off, None);
                let probe = report(vec![command("kiro-cli", None)], if multi && !write {
                    vec![ProbeProblem { code: ProbeCode::WorkspaceNotWritable, message: "read-only workspace".into() }]
                } else { vec![] });
                let tier = if multi { IsolationTier::Gvisor } else { IsolationTier::Container };
                let harness = Harness::with_mode(admitted(environment.clone(), tier), probe, 0, multi);
                let mut placement = spawn_config("agent", "kiro-cli", &[], &environment).sandbox.unwrap();
                let decision = p4_decision(write);
                if multi { placement.stamp(decision.clone(), cognia_external_agent::spawn_authority::ExecutionOrigin::Derived).unwrap(); }
                with_execution_admission(multi.then_some(decision.clone()), async {
                    if multi {
                        let denied = harness.backend.prepare_local(&placement, "/srv/workspaces/project", OperationLeases::default(), &NetworkPolicy::On, None).await.err().unwrap();
                        assert_eq!(denied.code, "workspace_mount_forbidden");
                        assert!(harness.specs().is_empty());
                    }
                    let prepared = harness.backend.prepare_local(&placement, &harness.project_root(), OperationLeases::default(), &NetworkPolicy::On, None).await.unwrap();
                    let runner = harness.backend.local_runner_spec("agent", &prepared, "bundle".into(), vec![], vec![]).unwrap();
                    assert_eq!(matches!(runner.mount, Some(RunnerMount::ReadOnly { .. })), multi && !write);
                    assert_eq!(runner.tmpfs.iter().any(|path| path.starts_with("/scratch/")), multi);
                    assert_eq!(runner.labels.contains_key("cognia.execution-binding"), multi);
                    if multi {
                        assert!(matches!(runner.mount.as_ref().unwrap().source_mount(),
                            RunnerMount::Volume { volume, subpath: Some(path) }
                            if volume == "dep1_workspace_roots" && path == &decision.binding.workspace_subpath()));
                        assert_eq!(runner.user.as_deref(), Some("10001:10001"));
                        assert!(runner.read_only_rootfs && runner.cap_add.is_empty());
                        assert_eq!(runner.cap_drop, ["ALL"]);
                        assert_eq!(runner.network_mode, "none");
                        assert_eq!(runner.runtime.as_deref(), Some("runsc"));
                        assert!(runner.tmpfs.contains(&format!("{}:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size={},nr_inodes=16384", decision.binding.scratch_path(), 10_240_u64*1024*1024/3)));
                    } else {
                        assert_eq!(runner.tmpfs, vec!["/tmp"]);
                        assert!(placement.binding().is_none());
                    }
                }).await;
            }
        }
    }

    #[tokio::test]
    async fn p4_viewer_unbound_and_credential_injection_refuse_before_sandbox_preparation() {
        use cognia_external_agent::spawn_authority::with_execution_admission;
        let environment = spec(EgressTier::Off, None);
        let harness = Harness::with_mode(admitted(environment.clone(), IsolationTier::Container), report(vec![], vec![]), 0, true);
        let mut config = spawn_config("agent", "kiro-cli", &[], &environment);
        assert_eq!(harness.spawn(config.clone()).await.unwrap_err().code, "placement_binding_required");
        let decision = p4_decision(false);
        config.sandbox.as_mut().unwrap().stamp(decision.clone(), cognia_external_agent::spawn_authority::ExecutionOrigin::Derived).unwrap();
        config.env.insert("PROJECT_SECRET".into(), "fixture".into());
        let error = with_execution_admission(Some(decision.clone()), harness.spawn(config.clone())).await.unwrap_err();
        assert_eq!(error.code, "credential_use_forbidden");
        let mut viewer = decision; viewer.actions.retain(|action| action != "execution.request");
        let error = with_execution_admission(Some(viewer), harness.backend.prepare_local(config.sandbox.as_ref().unwrap(), "/srv/workspaces/project", OperationLeases::default(), &NetworkPolicy::On, None)).await.err().unwrap();
        assert_eq!(error.code, "execution_request_forbidden");
        assert!(harness.specs().is_empty());
    }

    #[tokio::test]
    async fn persistent_agents_share_container_and_exit_without_removing_workspace() {
        let mut spec = spec(EgressTier::Off, None);
        spec.lifecycle = SandboxLifecycleKind::Persistent;
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let (a, b) = tokio::join!(
            harness.spawn(spawn_config("persistent-a", "kiro-cli", &[], &spec)),
            harness.spawn(spawn_config("persistent-b", "kiro-cli", &[], &spec)),
        );
        a.unwrap();
        b.unwrap();
        let runtime_specs: Vec<_> = harness
            .specs()
            .into_iter()
            .filter(|s| s.cmd[0] == "serve")
            .collect();
        assert_eq!(runtime_specs.len(), 1);
        let boot = decode_agent_environment(&runtime_specs[0].env);
        assert!(
            boot.spawn_env.is_empty(),
            "retained container must not retain task credentials"
        );
        assert!(!boot.lifecycle_phases.contains(&LifecyclePhase::PostAttach));
        let info_a = harness.backend.get_info("persistent-a").await.unwrap();
        let info_b = harness.backend.get_info("persistent-b").await.unwrap();
        assert_eq!(info_a["containerId"], info_b["containerId"]);
        let container_id = info_a["containerId"].as_str().unwrap();
        harness.backend.kill("persistent-a").await.unwrap();
        for _ in 0..100 {
            if harness.backend.status("persistent-a").await.is_none() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(harness.backend.status("persistent-a").await.is_none());
        assert!(harness.backend.status("persistent-b").await.is_some());
        assert!(!harness
            .api
            .removes
            .lock()
            .iter()
            .any(|id| id == container_id));
        assert!(!harness.api.kills.lock().iter().any(|id| id == container_id));
        // ADR-0269 C8: a session's receipt keeps the runtime's files and
        // reports no usage of its own: the container is everyone's.
        let receipt_a = receipt_of(&harness.emitter, "persistent-a").await;
        assert_eq!(receipt_a["exit"]["reason"], "stopped");
        assert_eq!(receipt_a["recovery"]["files"], "kept");
        assert_eq!(
            receipt_a["usage"]["cpuMs"],
            json!({"source": "unavailable", "reason": "shared_runtime"})
        );
        harness.backend.kill_all().await.unwrap();
        let receipt_b = receipt_of(&harness.emitter, "persistent-b").await;
        let mut kinds = [
            receipt_a["start"]["kind"].as_str().unwrap(),
            receipt_b["start"]["kind"].as_str().unwrap(),
        ];
        kinds.sort_unstable();
        assert_eq!(kinds, ["new", "warm_runtime"], "one created it, one joined it");
    }

    #[tokio::test]
    async fn persistent_runtime_is_recovered_and_resumed_after_host_restart() {
        let mut spec = spec(EgressTier::Off, None);
        spec.lifecycle = SandboxLifecycleKind::Persistent;
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("before-restart", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let id = harness.backend.get_info("before-restart").await.unwrap()["containerId"]
            .as_str()
            .unwrap()
            .to_string();
        harness.backend.kill_all().await.unwrap();
        harness.api.stop_runtime(&id).await.unwrap();
        let mut next_config = config();
        next_config.instance_id = "next-host-process".into();
        let next =
            DockerSandboxBackend::new(harness.api.clone(), harness.admission.clone(), next_config);
        next.reap_orphans().await.unwrap();
        assert!(harness.api.labels_by_container.lock().contains_key(&id));
        next.spawn_sandboxed(
            spawn_config("after-restart", "kiro-cli", &[], &spec),
            EmitterEventSink::new(harness.emitter.clone()),
        )
        .await
        .unwrap();
        assert_eq!(
            next.get_info("after-restart").await.unwrap()["containerId"],
            id
        );
        assert_eq!(*harness.api.restarted_runtimes.lock(), vec![id]);
        assert_eq!(
            harness
                .specs()
                .iter()
                .filter(|s| s.cmd[0] == "serve")
                .count(),
            1
        );
        next.kill_all().await.unwrap();
        // Started again, it kept its files but not its processes.
        let receipt = receipt_of(&harness.emitter, "after-restart").await;
        assert_eq!(receipt["start"]["kind"], "resumed_runtime");
    }

    /// Model a busy daemon accepting one create every 2ms. All work still
    /// goes through spawn_sandboxed, including admission, staging and adopt.
    async fn cold_batch() -> (u128, usize) {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.run_gate.lock() = Some(gate.clone());
        let clock = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(2)).await;
                gate.add_permits(1);
            }
        });
        let started = std::time::Instant::now();
        let mut tasks = tokio::task::JoinSet::new();
        for index in 0..8 {
            let backend = harness.backend.clone();
            let config = spawn_config(&format!("batch-{index}"), "kiro-cli", &[], &spec);
            let sink = EmitterEventSink::new(harness.emitter.clone());
            tasks.spawn(async move { backend.spawn_sandboxed(config, sink).await });
        }
        while let Some(result) = tasks.join_next().await {
            result.unwrap().unwrap();
        }
        let micros = started.elapsed().as_micros();
        clock.abort();
        let _ = clock.await;
        let helpers = harness
            .specs()
            .iter()
            .filter(|s| s.cmd[0] != "init-agent")
            .count();
        harness.backend.kill_all().await.unwrap();
        (micros, helpers)
    }

    #[tokio::test]
    async fn concurrent_cold_spawns_share_one_probe() {
        let (_, helpers) = tokio::time::timeout(Duration::from_secs(5), cold_batch())
            .await
            .unwrap();
        assert_eq!(helpers, 4, "one core install, one probe, two libc installs");
    }

    #[tokio::test]
    async fn tenants_probe_one_image_side_by_side_and_one_workspace_at_a_time() {
        use cognia_external_agent::spawn_authority::{with_execution_admission, ExecutionOrigin};
        let environment = spec(EgressTier::Off, None);
        let probe = report(vec![command("kiro-cli", None)], vec![]);
        let harness = Harness::with_mode(
            admitted(environment.clone(), IsolationTier::Gvisor),
            probe.clone(),
            0,
            true,
        );
        let start = |workspace: &str, run: &str| {
            let mut decision = p4_decision(true);
            decision.binding.workspace_id = workspace.into();
            decision.binding.run_id = run.into();
            let base = harness.backend.workspace_roots.as_ref().unwrap();
            let root = base.join(decision.binding.workspace_subpath());
            std::fs::create_dir_all(&root).unwrap();
            let mut config = spawn_config(run, "kiro-cli", &[], &environment);
            config.env.clear();
            config.cwd = Some(root.to_str().unwrap().into());
            let placement = config.sandbox.as_mut().unwrap();
            placement.stamp(decision.clone(), ExecutionOrigin::Derived).unwrap();
            let backend = harness.backend.clone();
            let sink = EmitterEventSink::new(harness.emitter.clone());
            tokio::spawn(with_execution_admission(Some(decision), async move {
                backend.spawn_sandboxed(config, sink).await
            }))
        };
        // The bundle is staged before the starts that are compared.
        start("warm", "warm").await.unwrap().unwrap();
        harness.api.script_exits(|_| None);
        let probes = |seen: usize| {
            harness
                .specs()
                .iter()
                .enumerate()
                .filter(|(_, spec)| spec.cmd.first().is_some_and(|arg| arg == "probe"))
                .map(|(index, _)| format!("ctr-{}", index + 1))
                .skip(1 + seen)
                .collect::<Vec<_>>()
        };
        let answer = |id: &str| {
            let events = harness.api.handle_events(id);
            let json = serde_json::to_vec(&probe).unwrap();
            events.send(RunnerEvent::Stdout(json)).unwrap();
            events.send(RunnerEvent::Exited { code: Some(0) }).unwrap();
        };
        let settle = || async {
            for _ in 0..500 {
                tokio::task::yield_now().await;
            }
        };

        // Different workspaces: as many probes as there are preparation slots.
        let starts: Vec<_> = (0..MAX_CONCURRENT_PREPARES)
            .map(|n| start(&format!("tenant-{n}"), &format!("run-{n}")))
            .collect();
        settle().await;
        let waiting = probes(0);
        assert_eq!(waiting.len(), MAX_CONCURRENT_PREPARES);
        waiting.iter().for_each(|id| answer(id));
        for start in starts {
            start.await.unwrap().unwrap();
        }

        // Two runs in one workspace: the second probes after the first.
        let seen = waiting.len();
        let starts = [start("shared", "one"), start("shared", "two")];
        settle().await;
        let first = probes(seen);
        assert_eq!(first.len(), 1);
        answer(&first[0]);
        settle().await;
        let second = probes(seen + 1);
        assert_eq!(second.len(), 1);
        answer(&second[0]);
        for start in starts {
            start.await.unwrap().unwrap();
        }
        assert!(harness.admission.probes.lock().is_empty(), "nothing is recorded for reuse");
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    #[ignore = "controlled orchestration benchmark; not a Docker throughput claim"]
    async fn benchmark_cold_batch() {
        cold_batch().await;
        for sample in 0..10 {
            let (micros, helpers) = cold_batch().await;
            println!("cold_batch sample={sample} micros={micros} helpers={helpers}");
        }
    }

    #[tokio::test]
    async fn simultaneous_missing_image_starts_share_one_authenticated_pull() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("pull-fixture", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let fixture = harness.specs()[0].clone();
        let image = fixture.image.clone();
        harness.api.missing_images.lock().insert(image.clone());
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.run_gate.lock() = Some(gate.clone());
        let auth = RegistryAuth {
            server_address: "ghcr.io".into(),
            registry_token: Some("pull-token".into()),
            ..RegistryAuth::default()
        };
        let mut tasks = Vec::new();
        for name in ["pull-first", "pull-second"] {
            let backend = harness.backend.clone();
            let mut fixture = fixture.clone();
            fixture.name = name.into();
            let auth = auth.clone();
            tasks.push(tokio::spawn(async move {
                backend
                    .start(fixture, Some(auth), OperationLeases::default())
                    .await
            }));
            harness.api.run_started.notified().await;
        }
        // Both initial creates report missing. Only the lock holder enters
        // the second presence check; the other caller waits for that pull.
        gate.add_permits(2);
        harness.api.run_started.notified().await;
        assert!(harness.api.auth_pulls.lock().is_empty());
        gate.add_permits(1);
        harness.api.run_started.notified().await;
        assert_eq!(
            harness.api.auth_pulls.lock().as_slice(),
            &[(image.clone(), Some(auth.clone()))]
        );
        gate.add_permits(1);
        harness.api.run_started.notified().await;
        gate.add_permits(1);
        let mut ids = Vec::new();
        for task in tasks {
            let running = task
                .await
                .unwrap()
                .unwrap_or_else(|_| panic!("coalesced start failed"));
            ids.push(running.container_id.clone());
            remove_owned(&harness.backend.container, &running.container_id)
                .await
                .unwrap();
        }
        assert_ne!(ids[0], ids[1]);
        assert_eq!(
            harness.api.auth_pulls.lock().as_slice(),
            &[(image, Some(auth))]
        );
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn cancelled_helper_is_removed() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness.api.script_exits(|_| None);
        let backend = harness.backend.clone();
        let sink = EmitterEventSink::new(harness.emitter.clone());
        let task = tokio::spawn(async move {
            backend
                .spawn_sandboxed(spawn_config("cancelled", "kiro-cli", &[], &spec), sink)
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while harness.api.specs.lock().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        task.abort();
        let _ = task.await;
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            harness.api.removes.lock().len(),
            1,
            "an abandoned staging container must be removed"
        );
    }

    #[tokio::test]
    async fn cancelled_staging_retains_volume_and_identity_until_delayed_removal() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let creates = Arc::new(tokio::sync::Semaphore::new(0));
        let removes = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.run_gate.lock() = Some(creates.clone());
        *harness.api.remove_gate.lock() = Some(removes.clone());
        let task = tokio::spawn({
            let backend = harness.backend.clone();
            let config = spawn_config("abandoned-stage", "kiro-cli", &[], &spec);
            let sink = EmitterEventSink::new(harness.emitter.clone());
            async move { backend.spawn_sandboxed(config, sink).await }
        });
        harness.api.run_started.notified().await;
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(
            harness.backend.status("abandoned-stage").await,
            Some(ExternalAgentProcessState::Stopping)
        );
        assert_eq!(
            harness.backend.prepare_slots.available_permits(),
            MAX_CONCURRENT_PREPARES - 1
        );
        let duplicate = harness
            .spawn(spawn_config("abandoned-stage", "kiro-cli", &[], &spec))
            .await
            .unwrap_err();
        assert_eq!(duplicate.code, "sandbox_agent_exists");

        // A different agent needs the same volume. It must wait through BOTH
        // the abandoned create and forced removal, before using its name or
        // writing into the volume again.
        let retry = tokio::spawn({
            let backend = harness.backend.clone();
            let config = spawn_config("retry-stage", "kiro-cli", &[], &spec);
            let sink = EmitterEventSink::new(harness.emitter.clone());
            async move { backend.spawn_sandboxed(config, sink).await }
        });
        assert!(tokio::time::timeout(
            Duration::from_millis(20),
            harness.api.run_started.notified()
        )
        .await
        .is_err());
        creates.add_permits(1);
        harness.api.remove_started.notified().await;
        assert!(harness.api.removes.lock().is_empty());
        assert!(tokio::time::timeout(
            Duration::from_millis(20),
            harness.api.run_started.notified()
        )
        .await
        .is_err());
        assert_eq!(
            harness.backend.status("abandoned-stage").await,
            Some(ExternalAgentProcessState::Stopping)
        );
        removes.add_permits(1);
        harness.api.run_started.notified().await;
        assert_eq!(
            harness.api.removes.lock().len(),
            1,
            "retry create follows completed removal"
        );
        assert!(harness.backend.status("abandoned-stage").await.is_none());
        creates.add_permits(100);
        removes.add_permits(100);
        retry.await.unwrap().unwrap();
        let staged = harness
            .specs()
            .into_iter()
            .filter(|spec| {
                spec.labels.get(AGENT_ID_LABEL).map(String::as_str) == Some("bundle-stage-core")
            })
            .collect::<Vec<_>>();
        assert_eq!(staged.len(), 2);
        assert_eq!(staged[0].name, staged[1].name);
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn cancelled_final_creates_keep_all_preparation_slots_until_cleanup() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("warm", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        harness.backend.kill_all().await.unwrap();
        let creates = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.run_gate.lock() = Some(creates.clone());
        let mut tasks = Vec::new();
        for index in 0..MAX_CONCURRENT_PREPARES {
            let backend = harness.backend.clone();
            let config = spawn_config(&format!("cancel-final-{index}"), "kiro-cli", &[], &spec);
            let sink = EmitterEventSink::new(harness.emitter.clone());
            tasks.push(tokio::spawn(async move {
                backend.spawn_sandboxed(config, sink).await
            }));
            harness.api.run_started.notified().await;
        }
        for index in 0..MAX_CONCURRENT_PREPARES {
            harness
                .backend
                .kill(&format!("cancel-final-{index}"))
                .await
                .unwrap();
        }
        for task in tasks {
            assert_eq!(
                task.await.unwrap().unwrap_err().code,
                "sandbox_spawn_cancelled"
            );
        }
        assert_eq!(harness.backend.prepare_slots.available_permits(), 0);
        assert_eq!(
            harness.backend.status("cancel-final-0").await,
            Some(ExternalAgentProcessState::Stopping)
        );
        assert_eq!(
            harness
                .spawn(spawn_config("cancel-final-0", "kiro-cli", &[], &spec))
                .await
                .unwrap_err()
                .code,
            "sandbox_agent_exists"
        );

        let waiting = tokio::spawn({
            let backend = harness.backend.clone();
            let config = spawn_config("after-cancel", "kiro-cli", &[], &spec);
            let sink = EmitterEventSink::new(harness.emitter.clone());
            async move { backend.spawn_sandboxed(config, sink).await }
        });
        assert!(tokio::time::timeout(
            Duration::from_millis(20),
            harness.api.run_started.notified()
        )
        .await
        .is_err());
        creates.add_permits(MAX_CONCURRENT_PREPARES);
        harness.api.run_started.notified().await;
        assert!(!harness.api.removes.lock().is_empty());
        creates.add_permits(1);
        waiting.await.unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while harness.backend.prepare_slots.available_permits() != MAX_CONCURRENT_PREPARES {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        for index in 0..MAX_CONCURRENT_PREPARES {
            assert!(harness
                .backend
                .status(&format!("cancel-final-{index}"))
                .await
                .is_none());
        }
        creates.add_permits(1);
        harness
            .spawn(spawn_config("cancel-final-0", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn retiring_bundle_is_not_swept_during_cancelled_final_creation() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("warm", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        harness.backend.kill_all().await.unwrap();
        let creates = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.run_gate.lock() = Some(creates.clone());
        let pending = tokio::spawn({
            let backend = harness.backend.clone();
            let config = spawn_config("retiring", "kiro-cli", &[], &spec);
            let sink = EmitterEventSink::new(harness.emitter.clone());
            async move { backend.spawn_sandboxed(config, sink).await }
        });
        harness.api.run_started.notified().await;
        harness.admission.offered.lock().clear();
        harness.api.volumes.lock().insert(
            "unrelated-retired-bundle".to_string(),
            harness.backend.volume_labels("sha256:3333", Stage::Core),
        );
        assert_eq!(
            harness.backend.sweep_bundle_volumes().await,
            vec!["unrelated-retired-bundle"],
            "sweep skips an admitted spawn's volumes without blocking unrelated retirement"
        );

        harness.backend.kill("retiring").await.unwrap();
        assert_eq!(
            pending.await.unwrap().unwrap_err().code,
            "sandbox_spawn_cancelled"
        );
        assert!(
            harness.backend.sweep_bundle_volumes().await.is_empty(),
            "a cancelled daemon create still owns its bundle until cleanup settles"
        );
        creates.add_permits(1);
        tokio::time::timeout(Duration::from_secs(1), async {
            while harness.backend.status("retiring").await.is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(harness.backend.sweep_bundle_volumes().await.len(), 2);
        assert!(harness.api.volumes.lock().is_empty());
    }

    #[tokio::test]
    async fn cancelled_sweep_retains_deletion_lease_before_reoffered_bundle_starts() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("warm", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        harness.backend.kill_all().await.unwrap();
        harness.admission.offered.lock().clear();
        let removals = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.volume_remove_gate.lock() = Some(removals.clone());
        let sweep = tokio::spawn({
            let backend = harness.backend.clone();
            async move { backend.sweep_bundle_volumes().await }
        });
        harness.api.volume_remove_started.notified().await;
        sweep.abort();
        assert!(sweep.await.unwrap_err().is_cancelled());
        assert!(
            harness
                .backend
                .bundle_lock(BUNDLE_DIGEST)
                .try_read()
                .is_err(),
            "submitted deletion retains ownership after its sweep is cancelled"
        );

        harness
            .admission
            .offered
            .lock()
            .push(BUNDLE_DIGEST.to_string());
        let before = harness.api.specs.lock().len();
        let mut pending = tokio::spawn({
            let backend = harness.backend.clone();
            let config = spawn_config("reoffered", "kiro-cli", &[], &spec);
            let sink = EmitterEventSink::new(harness.emitter.clone());
            async move { backend.spawn_sandboxed(config, sink).await }
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut pending)
                .await
                .is_err()
        );
        assert_eq!(harness.api.specs.lock().len(), before);
        removals.add_permits(1);
        tokio::time::timeout(Duration::from_secs(1), pending)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(harness.api.volumes.lock().len(), 2);
        assert_eq!(
            harness.api.specs.lock().len(),
            before + 2,
            "the deleted core is restaged before starting the agent; libc remains cached"
        );
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn a_lost_volume_removal_response_does_not_leave_a_staging_cache_hit() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("warm", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        harness.backend.kill_all().await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while harness.backend.prepare_slots.available_permits() != MAX_CONCURRENT_PREPARES
                || harness.backend.status("warm").await.is_some()
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        harness.admission.offered.lock().clear();
        *harness.api.fail_volume_remove.lock() = Some("lost DELETE response".to_string());
        assert!(harness.backend.sweep_bundle_volumes().await.is_empty());
        assert!(harness.api.volumes.lock().is_empty());
        assert!(harness.backend.staged.lock().is_empty());

        harness
            .admission
            .offered
            .lock()
            .push(BUNDLE_DIGEST.to_string());
        let before = harness.api.specs.lock().len();
        harness
            .spawn(spawn_config("after-lost-delete", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        assert_eq!(harness.api.volumes.lock().len(), 2);
        assert_eq!(
            harness.api.specs.lock().len(),
            before + 4,
            "both deleted volumes are installed again before agent creation"
        );
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn a_swept_bundle_can_be_staged_again() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let bundle = harness
            .admission
            .outcome
            .lock()
            .as_ref()
            .unwrap()
            .admission
            .bundle
            .image();
        let volume = harness
            .backend
            .ensure_staged(&bundle, Stage::Core, OperationLeases::default())
            .await
            .unwrap();
        harness.admission.offered.lock().clear();
        assert_eq!(
            harness.backend.sweep_bundle_volumes().await,
            vec![volume.clone()]
        );
        harness.admission.offered.lock().push(bundle.digest.clone());
        harness
            .backend
            .ensure_staged(&bundle, Stage::Core, OperationLeases::default())
            .await
            .unwrap();
        assert!(
            harness.api.volumes.lock().contains_key(&volume),
            "the in-memory hit must be invalidated after removal"
        );
    }

    /// A Docker machine with room for one start of the fixture's size class
    /// (1.5 cores, 4 GiB): 3 cores and 8 GiB, less the Host's core and 2 GiB.
    fn room_for_one(api: &FakeContainerApi) {
        *api.host_capacity.lock() = Ok(cognia_external_agent::container_backend::HostCapacity {
            cpus: 3,
            memory_bytes: 8 * 1024 * 1024 * 1024,
        });
    }

    fn waiting_placement_of(emitter: &RecordingAgentEmitter, agent: &str) -> Option<Value> {
        emitter
            .events()
            .into_iter()
            .rev()
            .find(|(channel, payload)| {
                channel == PLACEMENT_CHANNEL
                    && payload["agentId"] == agent
                    && payload["placement"]["kind"] == "waiting"
            })
            .map(|(_, payload)| payload["placement"].clone())
    }

    async fn until_waiting(emitter: &RecordingAgentEmitter, agent: &str) -> Value {
        for _ in 0..500 {
            if let Some(placement) = waiting_placement_of(emitter, agent) {
                return placement;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{agent} never reported a capacity wait");
    }

    // ADR-0269 C2: a local start takes its lease before anything is staged,
    // probed or created, and waits for the container ahead of it to be gone.
    #[tokio::test]
    async fn a_full_host_queues_a_start_until_the_container_ahead_is_removed() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        room_for_one(&harness.api);
        harness
            .spawn(spawn_config("first", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let prepared_before = harness.specs().len();
        let backend = harness.backend.clone();
        let sink = EmitterEventSink::new(harness.emitter.clone());
        let config = spawn_config("second", "kiro-cli", &[], &spec);
        let second = tokio::spawn(async move { backend.spawn_sandboxed(config, sink).await });

        let wait = until_waiting(&harness.emitter, "second").await;
        assert_eq!(wait["provider"], "local");
        assert_eq!(wait["reason"], "ledger");
        assert_eq!(wait["wait"]["position"], 1);
        assert_eq!(wait["wait"]["band"], "derived");
        assert_eq!(
            harness.specs().len(),
            prepared_before,
            "nothing is staged, probed or created before the lease"
        );

        harness.backend.kill("first").await.unwrap();
        second.await.unwrap().unwrap();
        assert!(harness.specs().len() > prepared_before);
        harness.backend.kill_all().await.unwrap();
    }

    /// A start whose placement the Host stamped as a person's.
    fn person_config(id: &str, spec: &EnvironmentSpec) -> ExternalAgentSpawnConfig {
        let mut config = spawn_config(id, "kiro-cli", &[], spec);
        config
            .sandbox
            .as_mut()
            .unwrap()
            .stamp_origin(cognia_external_agent::spawn_authority::ExecutionOrigin::Person)
            .unwrap();
        config
    }

    /// `step` within five seconds, or the test fails naming it.
    async fn within<T>(step: &str, future: impl std::future::Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(5), future)
            .await
            .unwrap_or_else(|_| panic!("{step} did not finish"))
    }

    // ADR-0269 C4 (ADR-0248): a person's start waiting on a full Host goes
    // ahead of derived work that queued before it.
    #[tokio::test]
    async fn a_persons_start_goes_ahead_of_derived_work_waiting_on_a_full_host() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        room_for_one(&harness.api);
        harness
            .spawn(spawn_config("first", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let start = |config: ExternalAgentSpawnConfig| {
            let backend = harness.backend.clone();
            let sink = EmitterEventSink::new(harness.emitter.clone());
            tokio::spawn(async move { backend.spawn_sandboxed(config, sink).await })
        };
        let derived = start(spawn_config("derived", "kiro-cli", &[], &spec));
        assert_eq!(until_waiting(&harness.emitter, "derived").await["wait"]["band"], "derived");
        let person = start(person_config("person", &spec));
        let wait = until_waiting(&harness.emitter, "person").await;
        assert_eq!(wait["wait"]["band"], "person");
        assert_eq!(wait["wait"]["position"], 1, "ahead of the derived start that came first");

        harness.backend.kill("first").await.unwrap();
        within("the person's start", person).await.unwrap().unwrap();
        assert!(!derived.is_finished(), "the derived start still waits");

        harness.backend.kill("person").await.unwrap();
        within("the derived start", derived).await.unwrap().unwrap();
        harness.backend.kill_all().await.unwrap();
    }

    // ADR-0269 C4: derived work stops short of the share kept for one start
    // of the largest admitted class; a person's start can still use it.
    #[tokio::test]
    async fn derived_starts_leave_the_share_kept_for_a_person() {
        let spec = spec(EgressTier::Off, None);
        let admitted = admitted(spec.clone(), IsolationTier::Container);
        let class = admitted.admission.size_class.clone();
        let harness = Harness::new(
            admitted,
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        *harness.admission.size_classes.lock() = vec![class];
        // 6 cores and 16 GiB, less the Host's reserve: 5000 millis, 14 GiB.
        // Three 1500-millis starts fit the budget; derived work may use
        // only what the person's share (1500 millis, 4 GiB) leaves.
        *harness.api.host_capacity.lock() = Ok(cognia_external_agent::container_backend::HostCapacity {
            cpus: 6,
            memory_bytes: 16 * 1024 * 1024 * 1024,
        });
        for id in ["d1", "d2"] {
            within(id, harness.spawn(spawn_config(id, "kiro-cli", &[], &spec))).await.unwrap();
        }
        let backend = harness.backend.clone();
        let sink = EmitterEventSink::new(harness.emitter.clone());
        let config = spawn_config("d3", "kiro-cli", &[], &spec);
        let third = tokio::spawn(async move { backend.spawn_sandboxed(config, sink).await });
        let wait = until_waiting(&harness.emitter, "d3").await;
        assert_eq!(wait["wait"]["band"], "derived");
        assert_eq!(wait["wait"]["dimension"], "cpuMillis");

        within("the person's start", harness.spawn(person_config("person", &spec)))
            .await
            .unwrap();
        assert!(!third.is_finished(), "the person took its share, not the derived queue's");
        // The share stays free for the next person even while one runs:
        // derived work counts everything held against what the share leaves.
        harness.backend.kill("d1").await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!third.is_finished(), "d2 + person + d3 would cut into the share");
        harness.backend.kill("person").await.unwrap();
        within("d3", third).await.unwrap().unwrap();
        harness.backend.kill_all().await.unwrap();
    }

    // The lease outlives a removal the daemon refused: the next start waits
    // until a retried removal is confirmed.
    #[tokio::test]
    async fn a_container_whose_removal_failed_keeps_its_lease_until_it_is_gone() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        room_for_one(&harness.api);
        harness
            .spawn(spawn_config("first", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        *harness.api.fail_remove.lock() = Some("daemon temporarily unavailable".into());
        harness.backend.kill("first").await.unwrap();
        for _ in 0..500 {
            if harness.backend.status("first").await == Some(ExternalAgentProcessState::Stopped) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let backend = harness.backend.clone();
        let sink = EmitterEventSink::new(harness.emitter.clone());
        let config = spawn_config("second", "kiro-cli", &[], &spec);
        let second = tokio::spawn(async move { backend.spawn_sandboxed(config, sink).await });
        until_waiting(&harness.emitter, "second").await;
        assert!(!second.is_finished());

        *harness.api.fail_remove.lock() = None;
        // Retried until the collector has handed the stopped entry over.
        for _ in 0..500 {
            if harness.backend.kill("first").await.is_ok()
                && harness.backend.status("first").await.is_none()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        second.await.unwrap().unwrap();
        harness.backend.kill_all().await.unwrap();
    }

    // A start cancelled while it waits leaves the queue and holds nothing.
    #[tokio::test]
    async fn a_start_cancelled_while_it_waits_holds_nothing() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        room_for_one(&harness.api);
        harness
            .spawn(spawn_config("first", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let backend = harness.backend.clone();
        let sink = EmitterEventSink::new(harness.emitter.clone());
        let config = spawn_config("second", "kiro-cli", &[], &spec);
        let second = tokio::spawn(async move { backend.spawn_sandboxed(config, sink).await });
        until_waiting(&harness.emitter, "second").await;

        harness.backend.kill("second").await.unwrap();
        let error = second.await.unwrap().unwrap_err();
        assert_eq!(error.code, "sandbox_spawn_cancelled");
        let view = harness.backend.local_ledger().await.unwrap().view();
        assert_eq!(view.waiting_derived, 0);
        assert_eq!(
            view.held.cpu_millis, 1500,
            "only the first start is charged"
        );
        harness.backend.kill_all().await.unwrap();
    }

    async fn receipt_of(emitter: &RecordingAgentEmitter, agent: &str) -> Value {
        for _ in 0..500 {
            let found = emitter.events().into_iter().find(|(channel, payload)| {
                channel == SANDBOX_RECEIPT_CHANNEL && payload["agentId"] == agent
            });
            if let Some((_, payload)) = found {
                return payload["receipt"].clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{agent} left no receipt");
    }

    fn container_of(info: Result<Value, String>) -> String {
        info.unwrap()["containerId"].as_str().unwrap().to_string()
    }

    // ADR-0269 C8: a run's receipt says how long it waited, what it was held
    // to, what it used and how it ended, read before its container is gone.
    #[tokio::test]
    async fn an_oom_killed_run_leaves_a_receipt_of_its_wait_limits_and_use() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        room_for_one(&harness.api);
        harness
            .spawn(spawn_config("first", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let backend = harness.backend.clone();
        let sink = EmitterEventSink::new(harness.emitter.clone());
        let config = spawn_config("second", "kiro-cli", &[], &spec);
        let second = tokio::spawn(async move { backend.spawn_sandboxed(config, sink).await });
        until_waiting(&harness.emitter, "second").await;
        tokio::time::sleep(Duration::from_millis(50)).await;

        harness.backend.kill("first").await.unwrap();
        let stopped = receipt_of(&harness.emitter, "first").await;
        assert_eq!(stopped["exit"]["reason"], "stopped");
        assert_eq!(stopped["wait"], Value::Null, "the first start never waited");

        within("the second start", second).await.unwrap().unwrap();
        let container = container_of(harness.backend.get_info("second").await);
        harness.api.usage_samples.lock().insert(
            container.clone(),
            cognia_external_agent::container_backend::UsageSample {
                cpu_total_ns: Some(2_500_000_000),
                memory_used_bytes: Some(3_900 * 1024 * 1024),
                ..Default::default()
            },
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        harness.api.exit_states.lock().insert(
            container.clone(),
            cognia_external_agent::container_backend::ContainerExitState {
                exit_code: Some(137),
                oom_killed: true,
                ended: None,
            },
        );
        harness.api.handles.lock()[&container]
            .events
            .send(RunnerEvent::Exited { code: Some(137) })
            .unwrap();

        let receipt = receipt_of(&harness.emitter, "second").await;
        assert_eq!(receipt["provider"], "local");
        assert_eq!(receipt["driver"], DRIVER_NAME);
        assert_eq!(receipt["exit"]["reason"], "oom_killed");
        assert_eq!(receipt["exit"]["code"], 137);
        assert_eq!(receipt["wait"]["reason"], "ledger");
        assert_eq!(receipt["wait"]["band"], "derived");
        assert!(receipt["wait"]["queuedMs"].as_u64().unwrap() >= 50);
        assert_eq!(receipt["start"]["kind"], "new");
        assert!(
            receipt["start"]["prepareMs"].as_u64() >= receipt["wait"]["queuedMs"].as_u64(),
            "preparation counts the wait"
        );
        let limits = receipt["limits"].as_array().unwrap();
        assert_eq!(limits[0]["dimension"], "cpuMillis");
        assert_eq!(limits[0]["effective"], 1500);
        assert_eq!(limits[1]["dimension"], "memoryMib");
        assert_eq!(limits[1]["enforced"], true);
        assert_eq!(receipt["usage"]["peakMemoryMib"]["source"], "sampled");
        assert_eq!(receipt["usage"]["peakMemoryMib"]["value"], 3_900);
        assert_eq!(receipt["usage"]["cpuMs"]["value"], 2_500);
        assert_eq!(receipt["recovery"]["files"], "workspace_only");
        harness.backend.kill_all().await.unwrap();
    }

    // ADR-0269 C7: the status read a console and `auto` placement use shows
    // the local ledger as it stands, the waiting start included.
    #[tokio::test]
    async fn the_driver_status_shows_the_local_ledger() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        room_for_one(&harness.api);
        harness
            .spawn(spawn_config("first", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let backend = harness.backend.clone();
        let sink = EmitterEventSink::new(harness.emitter.clone());
        let config = spawn_config("second", "kiro-cli", &[], &spec);
        let second = tokio::spawn(async move { backend.spawn_sandboxed(config, sink).await });
        until_waiting(&harness.emitter, "second").await;

        let status: &dyn SandboxDriverStatus = harness.backend.as_ref();
        let view = status.capacity().await.expect("the local driver keeps a ledger");
        assert_eq!(view, harness.backend.local_ledger().await.unwrap().view());
        // What runs beside the tasks is charged to the same ledger.
        let shared = status.host_ledger().await.unwrap().unwrap();
        let size = crate::capacity::Resources {
            cpu_millis: 100,
            ..Default::default()
        };
        let _desktop = shared.charge_existing("desktop", size, "someone");
        let held = harness.backend.local_ledger().await.unwrap().view().held;
        assert_eq!(held.cpu_millis, view.held.cpu_millis + 100);
        assert_eq!(
            (view.held.cpu_millis, view.waiting_derived, view.waiting_person),
            (1500, 1, 0)
        );
        assert_eq!(status.remote_usage(), None);

        harness.backend.kill("second").await.unwrap();
        assert!(second.await.unwrap().is_err());
        harness.backend.kill_all().await.unwrap();
    }

    // A persistent runtime serves at most `maxSessions` sessions; one more
    // waits for a session to end instead of starting a second instance.
    #[tokio::test]
    async fn a_runtime_at_its_session_bound_queues_the_next_session() {
        let mut spec = spec(EgressTier::Off, None);
        spec.lifecycle = SandboxLifecycleKind::Persistent;
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let backend = DockerSandboxBackend::new(
            harness.api.clone(),
            harness.admission.clone(),
            DockerSandboxConfig {
                capacity: LocalCapacityConfig {
                    max_sessions: 1,
                    ..LocalCapacityConfig::default()
                },
                ..config()
            },
        );
        backend
            .spawn_sandboxed(
                spawn_config("session-a", "kiro-cli", &[], &spec),
                EmitterEventSink::new(harness.emitter.clone()),
            )
            .await
            .unwrap();
        let queued = backend.clone();
        let sink = EmitterEventSink::new(harness.emitter.clone());
        let config = spawn_config("session-b", "kiro-cli", &[], &spec);
        let second = tokio::spawn(async move { queued.spawn_sandboxed(config, sink).await });
        let wait = until_waiting(&harness.emitter, "session-b").await;
        assert_eq!(wait["reason"], "sessions");
        assert_eq!(wait["wait"]["dimension"], "instances");

        backend.kill("session-a").await.unwrap();
        second.await.unwrap().unwrap();
        let runtimes = harness
            .specs()
            .into_iter()
            .filter(|spec| spec.cmd[0] == "serve")
            .count();
        assert_eq!(runtimes, 1, "the queued session joined the same runtime");
        backend.kill_all().await.unwrap();
    }

    // After a restart, a runtime left running is charged before anything new
    // can start beside it.
    #[tokio::test]
    async fn a_runtime_left_running_by_a_previous_process_is_charged_at_boot() {
        let mut spec = spec(EgressTier::Off, None);
        spec.lifecycle = SandboxLifecycleKind::Persistent;
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("before-restart", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let restarted =
            DockerSandboxBackend::new(harness.api.clone(), harness.admission.clone(), config());
        restarted.reap_orphans().await.unwrap();
        let view = restarted.local_ledger().await.unwrap().view();
        assert_eq!(view.held.cpu_millis, 1500);
        assert_eq!(view.held.memory_mib, 4096);
        harness.backend.kill_all().await.unwrap();
    }

    // The watcher's view of a runtime: stopped keeps only its disk, gone keeps
    // nothing, and a poll read before a restart cannot release the new lease.
    #[tokio::test]
    async fn a_stopped_runtime_keeps_only_its_disk_and_a_stale_poll_is_ignored() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec, IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let ledger = harness.backend.local_ledger().await.unwrap().clone();
        let size = crate::capacity::Resources {
            cpu_millis: 1500,
            memory_mib: 4096,
            ephemeral_storage_mib: 10_240,
            volume_mib: 0,
            instances: 1,
        };
        let charge =
            |held: &crate::capacity::Resources| (held.cpu_millis, held.ephemeral_storage_mib);
        let lease = ledger.charge_existing("runtime", size, "host");
        harness
            .backend
            .charge_runtime_running("rt", size, Some(lease));
        let generation = |backend: &DockerSandboxBackend| {
            backend
                .runtime_charges
                .lock()
                .get("rt")
                .map(|charge| charge.generation_for_tests())
        };
        let read = generation(&harness.backend).unwrap();
        harness
            .backend
            .settle_runtime_charge("rt", read, Some(false));
        assert_eq!(
            charge(&ledger.view().held),
            (0, 10_240),
            "stopped: its disk only"
        );

        // Restarted after the watcher read its state: that read is stale.
        let stale = generation(&harness.backend).unwrap();
        let lease = ledger.charge_existing("restart", size, "host");
        harness
            .backend
            .charge_runtime_running("rt", size, Some(lease));
        harness
            .backend
            .settle_runtime_charge("rt", stale, Some(false));
        assert_eq!(charge(&ledger.view().held), (1500, 10_240));

        let current = generation(&harness.backend).unwrap();
        harness.backend.settle_runtime_charge("rt", current, None);
        assert_eq!(charge(&ledger.view().held), (0, 0), "gone: nothing");
        assert!(generation(&harness.backend).is_none());
    }

    #[tokio::test]
    async fn preparation_is_bounded_and_queued_agents_can_be_cancelled() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.run_gate.lock() = Some(gate.clone());
        let mut tasks = Vec::new();
        for index in 0..8 {
            let backend = harness.backend.clone();
            let spawn = spawn_config(&format!("bounded-{index}"), "kiro-cli", &[], &spec);
            let sink = EmitterEventSink::new(harness.emitter.clone());
            tasks.push(tokio::spawn(async move {
                backend.spawn_sandboxed(spawn, sink).await
            }));
            for _ in 0..10 {
                tokio::task::yield_now().await;
            }
        }
        assert_eq!(
            harness.admission.tiers_seen.lock().len(),
            MAX_CONCURRENT_PREPARES
        );
        assert_eq!(harness.backend.list().await.len(), 8);
        harness.backend.kill("bounded-7").await.unwrap();
        let error = tasks.pop().unwrap().await.unwrap().unwrap_err();
        assert_eq!(error.code, "sandbox_spawn_cancelled");
        gate.add_permits(100);
        for task in tasks {
            task.await.unwrap().unwrap();
        }
        assert!(!harness
            .specs()
            .iter()
            .any(|s| s.labels.get(AGENT_ID_LABEL).map(String::as_str) == Some("bounded-7")));
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn a_probe_that_prints_success_but_exits_unsuccessfully_is_refused() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            125,
        );
        let error = harness
            .spawn(spawn_config("bad-probe", "kiro-cli", &[], &spec))
            .await
            .unwrap_err();
        assert_eq!(error.code, "sandbox_probe_failed");
        assert!(harness.admission.probes.lock().is_empty());
        assert!(!harness.specs().iter().any(|s| s.cmd[0] == "init-agent"));
    }

    #[tokio::test]
    async fn helper_deadline_also_bounds_container_start() {
        let spec = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("source", "kiro-cli", &[], &spec))
            .await
            .unwrap();
        let helper = harness.specs()[0].clone();
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.run_gate.lock() = Some(gate.clone());
        let removed_before = harness.api.removes.lock().len();
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            harness.backend.run_once(
                helper,
                None,
                Duration::from_millis(5),
                OperationLeases::default(),
            ),
        )
        .await
        .expect("the helper's own deadline must cover start");
        assert!(matches!(result, Err(RunFailure::Timeout)));
        gate.add_permits(1);
        tokio::time::timeout(Duration::from_secs(1), async {
            while harness.api.removes.lock().len() == removed_before {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn a_cold_spawn_stages_the_bundle_probes_the_image_and_runs_the_agent_through_init() {
        let spec = spec(
            EgressTier::Allowlist,
            Some(DeclaredUser {
                name: Some("vscode".to_string()),
                uid: Some(1000),
                from: DeclaredUserSource::RemoteUser,
            }),
        );
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(
                vec![command("codex-acp", Some("@agentclientprotocol/codex-acp"))],
                Vec::new(),
            ),
            0,
        );

        let id = harness
            .spawn(spawn_config(
                "agent-1",
                "npx",
                &["-y", "@agentclientprotocol/codex-acp", "--stdio"],
                &spec,
            ))
            .await
            .expect("the sandbox starts");
        assert_eq!(id, "agent-1");

        let specs = harness.specs();
        let commands: Vec<Vec<String>> = specs.iter().map(|spec| spec.cmd.clone()).collect();
        assert_eq!(
            commands,
            vec![
                // The probe's volume holds only the libc-independent half.
                vec![
                    "install",
                    "--stage",
                    "core",
                    "--from",
                    "/opt/cognia",
                    "--to",
                    "/cognia"
                ],
                vec![
                    "probe",
                    "--root",
                    "/",
                    "--bundle",
                    "/cognia",
                    "--workspace",
                    "/workspace",
                    "--out",
                    "-",
                    "--user",
                    "vscode",
                    "--match-workspace-owner"
                ],
                // The agent's volume is self-contained: core, then its libc.
                vec![
                    "install",
                    "--stage",
                    "core",
                    "--from",
                    "/opt/cognia",
                    "--to",
                    "/cognia"
                ],
                vec![
                    "install",
                    "--stage",
                    "libc",
                    "--libc",
                    "glibc",
                    "--from",
                    "/opt/cognia",
                    "--to",
                    "/cognia"
                ],
                vec![
                    "init-agent",
                    "--root",
                    "/",
                    "--bundle",
                    "/cognia",
                    "--user",
                    "vscode",
                    "--match-owner-of",
                    "/workspace",
                    "--require-egress-v1",
                    "--",
                    "/cognia/glibc/bin/codex-acp",
                    "--stdio"
                ],
            ]
        );

        // The staging containers see the bundle image and no workspace at all,
        // and run fully confined: no capabilities, a read-only rootfs, nothing
        // writable but the volume they fill.
        for staging in [&specs[0], &specs[2], &specs[3]] {
            assert_eq!(
                staging.image,
                "ghcr.io/cognia/agent-bundle@sha256:2222222222222222222222222222222222222222222222222222222222222222"
            );
            assert_eq!(staging.mount, None);
            assert_eq!(staging.network_mode, "none");
            assert!(!staging.extra_mounts[0].read_only);
            assert_eq!(staging.cap_drop, vec!["ALL".to_string()]);
            assert!(staging.cap_add.is_empty());
            assert!(staging.read_only_rootfs);
        }
        assert_eq!(
            specs[0].extra_mounts[0].volume,
            "cognia-dep1-bundle-222222222222-core"
        );
        assert_eq!(
            specs[2].extra_mounts[0].volume,
            "cognia-dep1-bundle-222222222222-glibc"
        );

        // The probe runs in the user's image, with the bundle read-only and
        // the workspace exactly as the agent will have it.
        let probe = &specs[1];
        assert_eq!(probe.image, format!("ghcr.io/acme/dev@{IMAGE_DIGEST}"));
        assert_eq!(
            probe.entrypoint,
            Some(vec!["/cognia/bin/cognia-sandboxd".to_string()])
        );
        assert_eq!(probe.user.as_deref(), Some("0"));
        assert_eq!(
            probe.mount,
            Some(RunnerMount::Bind {
                host_dir: CWD.to_string()
            })
        );
        assert!(probe.extra_mounts[0].read_only);
        // The probe is confined too: read-only rootfs, and of all the dropped
        // capabilities it keeps only DAC_OVERRIDE — writing the writability
        // marker into a workspace owned by the target uid needs it.
        assert_eq!(probe.cap_drop, vec!["ALL".to_string()]);
        assert_eq!(probe.cap_add, vec!["DAC_OVERRIDE".to_string()]);
        assert!(probe.read_only_rootfs);

        let agent = specs.last().expect("an agent container");
        assert_eq!(agent.name, "cognia-agent-agent-1");
        assert_eq!(agent.image, format!("ghcr.io/acme/dev@{IMAGE_DIGEST}"));
        assert_eq!(agent.working_dir, "/workspace");
        assert_eq!(agent.user.as_deref(), Some("0"));
        assert_eq!(
            agent.extra_mounts,
            vec![VolumeMount {
                volume: "cognia-dep1-bundle-222222222222-glibc".to_string(),
                target: "/cognia".to_string(),
                read_only: true,
            }]
        );
        assert_eq!(
            agent.labels.get(AGENT_ID_LABEL).map(String::as_str),
            Some("agent-1")
        );
        // Limits come from the admitted size class, not from the host's
        // legacy runner defaults.
        assert_eq!(agent.memory_bytes, 4096 * 1024 * 1024);
        assert_eq!(agent.nano_cpus, 1_500_000_000);
        assert_eq!(agent.runtime, None);
        let runtime = decode_agent_environment(&agent.env);
        assert_eq!(
            runtime
                .container_env
                .get("PROJECT_FLAG")
                .map(String::as_str),
            Some("1")
        );
        assert!(!runtime.spawn_env.contains_key("ANTHROPIC_API_KEY"));
        assert_eq!(runtime.lifecycle_phases.len(), 5);
        // Capability confinement: `init-agent` keeps only what its setuid
        // switch and the home handover use.
        assert_eq!(agent.cap_drop, vec!["ALL".to_string()]);
        assert_eq!(
            agent.cap_add,
            vec![
                "SETUID".to_string(),
                "SETGID".to_string(),
                "CHOWN".to_string(),
                "DAC_OVERRIDE".to_string(),
                "FOWNER".to_string(),
            ]
        );
        assert_eq!(agent.tmpfs, vec!["/tmp".to_string()]);
        assert_eq!(agent.pids_limit, 512);

        assert_eq!(
            harness.placement(),
            json!({
                "kind": "sandbox",
                "driver": "docker",
                "specDigest": spec.spec_digest,
                "image": format!("ghcr.io/acme/dev@{IMAGE_DIGEST}"),
                "sizeClassId": "small",
                "isolationTier": "container",
                "bundle": {
                    "digest": BUNDLE_DIGEST,
                    "releaseTag": "v1.2.3",
                    "libc": "glibc",
                },
                "command": "codex-acp",
                "user": {
                    "name": "vscode",
                    "uid": 10001,
                    "gid": 10001,
                    "remappedFrom": { "uid": 1000, "gid": 1000 },
                },
                "egress": { "tier": "allowlist", "enforced": true },
                "credentials": { "mode": "none" },
                // The fake daemon's storage driver cannot apply a size.
                "disk": {
                    "ephemeralStorageMib": 10_240,
                    "enforced": false,
                    "workspaceMib": 20_480,
                    "workspaceEnforced": false,
                },
            })
        );
        // get_info repeats it, so a reconnecting UI does not need the event.
        let info = harness.backend.get_info("agent-1").await.expect("info");
        assert_eq!(info["placement"], harness.placement());
    }

    #[tokio::test]
    async fn deletes_retained_task_state_in_owned_runtime_using_fixed_scoped_helper() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let harness = Harness::new(
            admitted(environment.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], vec![]),
            0,
        );
        harness
            .spawn(spawn_config(
                "gateway-task-retained",
                "kiro-cli",
                &[],
                &environment,
            ))
            .await
            .unwrap();
        let runtime = harness
            .backend
            .get_info("gateway-task-retained")
            .await
            .unwrap()["containerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut retained = spawn_config("gateway-task-retained", "kiro-cli", &[], &environment);
        retained.env.insert(
            cognia_sandboxd::gateway_task::PAYLOAD_ENV.into(),
            serde_json::json!({"taskId":"retained","originDeviceId":"device-a"}).to_string(),
        );
        harness
            .backend
            .remember_retained_task(&retained, &runtime, &environment)
            .unwrap();
        assert!(harness
            .backend
            .delete_retained_gateway_task("retained", Some("device-a"))
            .await
            .is_err());
        harness.backend.kill_all().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while harness.backend.runners.contains("gateway-task-retained") {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        harness.api.stop_runtime(&runtime).await.unwrap();
        harness
            .backend
            .delete_retained_gateway_task("unknown", Some("device-a"))
            .await
            .unwrap();
        assert!(
            !harness
                .api
                .inspect_runtime(&runtime)
                .await
                .unwrap()
                .unwrap()
                .running,
            "unknown task must not start any retained image"
        );
        let original = harness.admission.outcome.lock().clone();
        *harness.admission.outcome.lock() =
            Err(SandboxSpawnError::refused("revoked", "test revocation"));
        assert!(harness
            .backend
            .delete_retained_gateway_task("retained", Some("device-a"))
            .await
            .is_err());
        assert!(
            !harness
                .api
                .inspect_runtime(&runtime)
                .await
                .unwrap()
                .unwrap()
                .running,
            "revoked image must not start for cleanup"
        );
        *harness.admission.outcome.lock() = original;
        harness
            .backend
            .delete_retained_gateway_task("retained", Some("device-a"))
            .await
            .unwrap();
        assert!(
            !harness
                .api
                .inspect_runtime(&runtime)
                .await
                .unwrap()
                .unwrap()
                .running,
            "cleanup restores the original stopped state"
        );
        let execs = harness.api.runtime_execs.lock();
        let cleanup = execs
            .iter()
            .find(|exec| {
                exec.command
                    .get(1)
                    .is_some_and(|c| c == "delete-gateway-task")
            })
            .unwrap();
        assert_eq!(
            &cleanup.command[1..],
            &[
                "delete-gateway-task",
                "--task-id",
                "retained",
                "--device-id",
                "device-a"
            ]
        );
        assert!(cleanup.env.is_empty());
        assert!(
            !harness.api.removes.lock().contains(&cleanup.container_id),
            "cleanup preserves unrelated workspace state"
        );
    }

    #[tokio::test]
    async fn ambient_provider_credentials_are_stripped_but_a_gateway_lease_passes() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let mut spawn = spawn_config("agent-1", "kiro-cli", &[], &spec);
        spawn.env.extend([
            ("OPENAI_API_KEY".to_string(), "sk-openai".to_string()),
            (
                "OPENAI_BASE_URL".to_string(),
                "https://api.openai.com".to_string(),
            ),
            ("CLAUDE_CODE_OAUTH_TOKEN".to_string(), "oauth".to_string()),
            ("COGNIA_GATEWAY_KEY".to_string(), "cgx".to_string()),
            // A managed task's lease: not an ambient credential, so it must
            // reach the sandbox for the gateway route to work.
            ("COGNIA_GATEWAY_TASK_CONFIG".to_string(), "{}".to_string()),
            ("COGNIA_GATEWAY_TOKEN".to_string(), "lease".to_string()),
            ("DEEPSEEK_API_KEY".to_string(), "ds".to_string()),
            ("GITHUB_TOKEN".to_string(), "gh".to_string()),
        ]);
        cognia_external_agent::spawn_authority::with_remote_origin(
            "device-a",
            cognia_external_agent::spawn_authority::with_gateway(
                Some(cognia_external_agent::spawn_authority::GatewayAuthority {
                    delivery_source: None,
                    port: 32123,
                    device_id: Some("device-a".into()),
                    task_id: "task".into(),
                    authorized: Arc::new(|| true),
                }),
                harness.spawn(spawn),
            ),
        )
        .await
        .expect("the sandbox starts");

        let agent = harness.specs().last().cloned().expect("an agent container");
        let runtime = decode_agent_environment(&agent.env);
        let mut env = runtime.container_env;
        env.extend(runtime.spawn_env);
        for stripped in AMBIENT_CREDENTIAL_ENV {
            assert!(
                !env.contains_key(stripped),
                "{stripped} reached the runtime"
            );
        }
        for kept in [
            "COGNIA_GATEWAY_TASK_CONFIG",
            "COGNIA_GATEWAY_TOKEN",
            "DEEPSEEK_API_KEY",
            "GITHUB_TOKEN",
            "PROJECT_FLAG",
        ] {
            assert!(env.contains_key(kept), "{kept} was stripped");
        }
        assert_eq!(
            harness.placement()["credentials"]["mode"],
            json!("gateway-lease")
        );
    }

    #[tokio::test]
    async fn no_container_in_a_spawn_mounts_the_docker_socket() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("agent-1", "kiro-cli", &[], &spec))
            .await
            .expect("the sandbox starts");
        // Every container this driver launches — staging, probe, agent — is
        // checked, because a container that can reach the daemon's socket is
        // a container that can escape every bound above.
        for spec in harness.specs() {
            let targets: Vec<String> = spec
                .mount
                .iter()
                .filter_map(|mount| match mount {
                    RunnerMount::Bind { host_dir } => Some(host_dir.clone()),
                    _ => None,
                })
                .chain(spec.extra_mounts.iter().map(|mount| mount.target.clone()))
                .collect();
            assert!(
                targets
                    .iter()
                    .all(|target| !target.contains("docker") && !target.ends_with(".sock")),
                "{} mounts a docker socket: {targets:?}",
                spec.name
            );
        }
    }

    #[tokio::test]
    async fn a_second_spawn_reuses_the_staged_volumes_and_the_cached_probe() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("agent-1", "kiro-cli", &["acp"], &spec))
            .await
            .expect("the first sandbox starts");
        let cold = harness.specs().len();

        harness
            .spawn(spawn_config("agent-2", "kiro-cli", &["acp"], &spec))
            .await
            .expect("the second sandbox starts");
        let specs = harness.specs();
        assert_eq!(specs.len(), cold + 1, "only the agent container is new");
        assert_eq!(specs.last().unwrap().cmd.first().unwrap(), "init-agent");
        // No declared user: the plain-container tier default, never remapped.
        assert!(specs
            .last()
            .unwrap()
            .cmd
            .iter()
            .all(|arg| arg != "--match-owner-of"));
        assert!(specs
            .last()
            .unwrap()
            .cmd
            .windows(2)
            .any(|pair| pair == ["--user", "10001"]));
    }

    #[tokio::test]
    async fn a_command_the_bundle_cannot_run_is_refused_not_fallen_back() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(
                vec![command("codex-acp", Some("@agentclientprotocol/codex-acp"))],
                Vec::new(),
            ),
            0,
        );
        let error = harness
            .spawn(spawn_config(
                "agent-1",
                "gemini",
                &["--experimental-acp"],
                &spec,
            ))
            .await
            .expect_err("the bundle has no gemini for glibc");
        assert_eq!(error.code, "sandbox_command_unavailable");
        assert_eq!(error.kind, SandboxErrorKind::Refused);
        // Nothing started in the user's image.
        assert!(harness
            .specs()
            .iter()
            .all(|spec| spec.cmd.first().map(String::as_str) != Some("init-agent")));
    }

    /// A remote workspace is cloned inside a remote instance; the local
    /// driver mounts this Host's checkout and cannot honour one, so it says
    /// so instead of mounting something else.
    #[tokio::test]
    async fn the_local_driver_refuses_a_remote_workspace() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("codex-acp", None)], Vec::new()),
            0,
        );
        let mut config = spawn_config("agent-1", "codex-acp", &[], &spec);
        if let Some(SandboxPlacement::Container { workspace, .. }) = config.sandbox.as_mut() {
            *workspace = Some(
                serde_json::from_value(serde_json::json!({
                    "remoteUrl": "https://github.com/acme/app.git",
                    "baseRef": "main",
                    "branch": "cognia/task-1"
                }))
                .expect("a workspace source"),
            );
        }
        let error = harness
            .spawn(config)
            .await
            .expect_err("a local driver has no remote workspace");
        assert_eq!(error.code, "sandbox_workspace_source_unsupported");
        assert_eq!(error.kind, SandboxErrorKind::Refused);
        assert!(harness.specs().is_empty(), "nothing was started");
    }

    #[tokio::test]
    async fn an_image_the_probe_rejects_refuses_with_the_probes_own_code() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            ProbeReport {
                libc: None,
                problems: vec![ProbeProblem {
                    code: ProbeCode::LibcUnsupported,
                    message: "the glibc version could not be read".to_string(),
                }],
                ..report(Vec::new(), Vec::new())
            },
            64,
        );
        let error = harness
            .spawn(spawn_config("agent-1", "kiro-cli", &[], &spec))
            .await
            .expect_err("an image with no usable libc cannot host the agent");
        assert_eq!(error.code, "probe_libc_unsupported");
        assert_eq!(error.kind, SandboxErrorKind::Refused);
        // An image-level verdict is cached: the next spawn refuses without
        // starting a container.
        assert!(harness
            .admission
            .cached_probe(IMAGE_DIGEST, BUNDLE_DIGEST)
            .is_some());
    }

    #[tokio::test]
    async fn a_workspace_verdict_is_never_cached_as_an_image_verdict() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            ProbeReport {
                workspace_writable: false,
                problems: vec![ProbeProblem {
                    code: ProbeCode::WorkspaceNotWritable,
                    message: "mode 755 owned by 0:0 does not allow uid 10001".to_string(),
                }],
                ..report(vec![command("kiro-cli", None)], Vec::new())
            },
            68,
        );
        let error = harness
            .spawn(spawn_config("agent-1", "kiro-cli", &[], &spec))
            .await
            .expect_err("an unwritable workspace refuses");
        assert_eq!(error.code, "probe_workspace_not_writable");
        assert_eq!(
            harness.admission.cached_probe(IMAGE_DIGEST, BUNDLE_DIGEST),
            None
        );
    }

    #[tokio::test]
    async fn a_daemon_that_does_not_answer_is_a_fault_the_run_can_fall_back_from() {
        let spec = spec(EgressTier::On, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        *harness.api.runtimes.lock() = Err("connection refused".to_string());
        let error = harness
            .spawn(spawn_config("agent-1", "kiro-cli", &[], &spec))
            .await
            .expect_err("a daemon that cannot be reached has no sandbox");
        assert_eq!(error.kind, SandboxErrorKind::Fault);
        assert_eq!(error.fallback_code(), "sandbox_fallback_daemon_unreachable");
    }

    #[tokio::test]
    async fn egress_tiers_report_only_established_enforcement() {
        for (tier, network, enforced) in [
            (EgressTier::Off, "none", true),
            (EgressTier::Allowlist, "none", true),
            (EgressTier::On, "bridge", false),
        ] {
            let spec = spec(tier, None);
            let harness = Harness::new(
                admitted(spec.clone(), IsolationTier::Container),
                report(vec![command("kiro-cli", None)], Vec::new()),
                0,
            );
            harness
                .spawn(spawn_config("agent-1", "kiro-cli", &[], &spec))
                .await
                .expect("the sandbox starts");
            let agent = harness.specs().last().cloned().expect("an agent container");
            assert_eq!(agent.network_mode, network, "{tier:?}");
            assert_eq!(
                harness.placement()["egress"]["enforced"],
                json!(enforced),
                "{tier:?}"
            );
        }
    }

    #[tokio::test]
    async fn the_root_disk_cap_is_reported_enforced_only_where_the_daemon_applies_it() {
        for quota in [StorageQuota::Unsupported, StorageQuota::Enforced] {
            let spec = spec(EgressTier::Off, None);
            let harness = Harness::new(
                admitted(spec.clone(), IsolationTier::Container),
                report(vec![command("kiro-cli", None)], Vec::new()),
                0,
            );
            *harness.api.storage_quota.lock() = quota;
            harness
                .spawn(spawn_config("agent-1", "kiro-cli", &[], &spec))
                .await
                .expect("the sandbox starts");
            // The container asks for its size class's root disk either way;
            // the daemon client drops it where it would be ignored.
            let agent = harness.specs().last().cloned().expect("an agent container");
            assert_eq!(agent.storage_bytes, Some(10_240 * 1024 * 1024), "{quota:?}");
            assert_eq!(
                harness.placement()["disk"],
                json!({
                    "ephemeralStorageMib": 10_240,
                    "enforced": quota == StorageQuota::Enforced,
                    "workspaceMib": 20_480,
                    "workspaceEnforced": false,
                }),
                "{quota:?}"
            );
        }
    }

    #[tokio::test]
    async fn rejects_agent_network_off_before_starting_an_egress_on_environment() {
        let spec = spec(EgressTier::On, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let mut spawn = spawn_config("agent-1", "kiro-cli", &[], &spec);
        spawn.sandbox_policy.network = SandboxNetworkMode::Off;
        let error = harness.spawn(spawn).await.unwrap_err();
        assert_eq!(error.kind, SandboxErrorKind::Refused);
        assert_eq!(error.code, "sandbox_egress_unenforceable");
        assert!(harness.specs().is_empty());
    }

    #[test]
    fn restricted_egress_requires_effective_domains_and_attestation() {
        let ceiling = NetworkPolicy::Allowlist {
            hosts: vec!["API.example.com".into()],
        };
        let domains = vec!["api.example.com".into()];
        assert!(require_network_ceiling(&ceiling, EgressTier::Allowlist, &domains, true).is_ok());
        assert!(require_network_ceiling(&ceiling, EgressTier::Allowlist, &domains, false).is_err());
        let broader = vec!["api.example.com".into(), "preset.example.com".into()];
        assert!(require_network_ceiling(&ceiling, EgressTier::Allowlist, &broader, true).is_err());
        assert!(require_network_ceiling(&ceiling, EgressTier::Off, &[], true).is_ok());
        assert!(require_network_ceiling(&NetworkPolicy::Off, EgressTier::Allowlist, &[], true).is_err());

        // Wildcard ceiling admits concrete subdomains and narrower wildcards,
        // while exact host ceilings refuse broader wildcards or apex matches.
        let wildcard = NetworkPolicy::Allowlist {
            hosts: vec!["*.github.com".into()],
        };
        assert!(require_network_ceiling(
            &wildcard,
            EgressTier::Allowlist,
            &["api.github.com".into(), "*.actions.github.com".into()],
            true
        )
        .is_ok());
        assert!(require_network_ceiling(
            &wildcard,
            EgressTier::Allowlist,
            &["github.com".into()],
            true
        )
        .is_err());
        assert!(require_network_ceiling(
            &ceiling,
            EgressTier::Allowlist,
            &["*.example.com".into()],
            true
        )
        .is_err());
    }

    #[test]
    fn invalid_ceiling_does_not_echo_the_host_input() {
        let ceiling = NetworkPolicy::Allowlist {
            hosts: vec!["https://audit-marker@example.com".into()],
        };
        let error = require_network_ceiling(&ceiling, EgressTier::Off, &[], true).unwrap_err();
        assert_eq!(error.code, "sandbox_network_policy_invalid");
        assert!(!error.message.contains("audit-marker"));
    }

    #[tokio::test]
    async fn gvisor_is_offered_to_admission_when_the_daemon_registers_runsc() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Gvisor),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        *harness.api.runtimes.lock() = Ok(vec!["runc".to_string(), "runsc".to_string()]);
        harness
            .spawn(spawn_config("agent-1", "kiro-cli", &[], &spec))
            .await
            .expect("the sandbox starts");
        assert_eq!(
            harness.admission.tiers_seen.lock().clone(),
            vec![vec![IsolationTier::Container, IsolationTier::Gvisor]]
        );
        let agent = harness.specs().last().cloned().expect("an agent container");
        assert_eq!(agent.runtime.as_deref(), Some("runsc"));
        // The stronger tier contains root, so an undeclared user is root.
        assert!(agent.cmd.windows(2).any(|pair| pair == ["--user", "0"]));
        assert_eq!(harness.placement()["isolationTier"], json!("gvisor"));
    }

    #[tokio::test]
    async fn a_plain_daemon_offers_only_the_container_tier() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec, IsolationTier::Container),
            report(Vec::new(), Vec::new()),
            0,
        );
        assert_eq!(
            harness.backend.available_tiers().await.unwrap(),
            vec![IsolationTier::Container]
        );
    }

    #[tokio::test]
    async fn bundle_volumes_for_a_bundle_no_longer_offered_are_swept() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("agent-1", "kiro-cli", &[], &spec))
            .await
            .expect("the sandbox starts");
        // A volume from an older release, and one belonging to another
        // deployment that happens to share the daemon.
        harness.api.volumes.lock().insert(
            "cognia-dep1-bundle-333333333333-glibc".to_string(),
            harness
                .backend
                .volume_labels("sha256:3333", Stage::Libc(Libc::Glibc)),
        );
        let mut foreign = harness.backend.volume_labels("sha256:4444", Stage::Core);
        foreign.insert(DEPLOYMENT_LABEL.to_string(), "dep2".to_string());
        harness
            .api
            .volumes
            .lock()
            .insert("cognia-dep2-bundle-444444444444-core".to_string(), foreign);

        let reaped = harness.backend.reap_orphans().await.expect("a sweep runs");
        assert_eq!(reaped, vec!["cognia-dep1-bundle-333333333333-glibc"]);
        // The current bundle's volumes and the other deployment's survive.
        let left: Vec<String> = harness.api.volumes.lock().keys().cloned().collect();
        assert_eq!(
            left,
            vec![
                "cognia-dep1-bundle-222222222222-core",
                "cognia-dep1-bundle-222222222222-glibc",
                "cognia-dep2-bundle-444444444444-core",
            ]
        );
    }

    #[tokio::test]
    async fn a_spawn_without_a_placement_or_a_workspace_is_refused() {
        let spec = spec(EgressTier::Allowlist, None);
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(Vec::new(), Vec::new()),
            0,
        );
        let mut without_placement = spawn_config("agent-1", "kiro-cli", &[], &spec);
        without_placement.sandbox = None;
        assert_eq!(
            harness.spawn(without_placement).await.unwrap_err().code,
            "sandbox_placement_required"
        );

        let mut without_cwd = spawn_config("agent-2", "kiro-cli", &[], &spec);
        without_cwd.cwd = None;
        assert_eq!(
            harness.spawn(without_cwd).await.unwrap_err().code,
            "sandbox_workspace_required"
        );

        let mut outside = spawn_config("agent-3", "kiro-cli", &[], &spec);
        outside.cwd = Some("/tmp/elsewhere".to_string());
        let harness = Harness::new(
            admitted(spec.clone(), IsolationTier::Container),
            report(Vec::new(), Vec::new()),
            0,
        );
        // Bind mode accepts any cwd; volume mode is where the root matters.
        let volume_config = DockerSandboxConfig {
            host: RunnerHostSettings {
                workspaces_volume: Some("cognia-workspaces".to_string()),
                ..host()
            },
            ..config()
        };
        let backend = DockerSandboxBackend::new(
            harness.api.clone(),
            harness.admission.clone(),
            volume_config,
        );
        let error = backend
            .spawn_sandboxed(outside, EmitterEventSink::new(harness.emitter.clone()))
            .await
            .unwrap_err();
        assert_eq!(error.code, "sandbox_workspace_outside_root");
        assert_eq!(error.kind, SandboxErrorKind::Refused);
    }

    #[test]
    fn a_cached_probe_is_only_reused_for_the_same_user_and_workspace_owner() {
        let user = UserSpec::Name("vscode".to_string());
        let owner = Some(Ownership {
            uid: 10001,
            gid: 10001,
        });
        let report = report(vec![command("kiro-cli", None)], Vec::new());
        let entry = cache_entry(&user, true, owner, &report);

        assert_eq!(
            cached_report(&entry, &user, true, owner),
            Some(report.clone())
        );
        // A different target user, a different remap answer, or a workspace
        // that changed hands all ask a different question.
        assert_eq!(
            cached_report(&entry, &UserSpec::Uid(10001), true, owner),
            None
        );
        assert_eq!(cached_report(&entry, &user, false, owner), None);
        assert_eq!(cached_report(&entry, &user, true, None), None);
        assert_eq!(
            cached_report(
                &entry,
                &user,
                true,
                Some(Ownership {
                    uid: 1000,
                    gid: 1000
                })
            ),
            None
        );
        // An entry from a future build is ignored, not misread.
        let mut newer = entry.clone();
        newer["version"] = json!(PROBE_CACHE_VERSION + 1);
        assert_eq!(cached_report(&newer, &user, true, owner), None);
    }

    #[test]
    fn a_volume_name_is_a_legal_docker_name_scoped_to_its_deployment() {
        let harness_config = config();
        let backend = DockerSandboxBackend::new(
            FakeContainerApi::new(),
            FakeAdmission::admitting(admitted(
                spec(EgressTier::Allowlist, None),
                IsolationTier::Container,
            )),
            harness_config,
        );
        assert_eq!(
            backend.volume_name(BUNDLE_DIGEST, Stage::Core),
            "cognia-dep1-bundle-222222222222-core"
        );
        assert_eq!(
            backend.volume_name(BUNDLE_DIGEST, Stage::Libc(Libc::Musl)),
            "cognia-dep1-bundle-222222222222-musl"
        );
        let name = backend.volume_name(BUNDLE_DIGEST, Stage::Core);
        assert!(name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')));
    }
}

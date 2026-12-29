//! The remote preparation branch of the sandbox driver (ADR-0221).
//!
//! A remote provider has no named volumes to stage the bundle into and no Host
//! workspace to mount, so preparation is the one thing that differs from a
//! local Docker spawn. In order:
//!
//! 1. admit the spec against the tiers the provider attests;
//! 2. refuse an egress tier the provider cannot enforce when isolation is
//!    mandatory;
//! 3. take a capacity lease on the provider's ledger (ADR-0269), waiting in
//!    its queue when the provider is full;
//! 4. reuse a retained persistent instance by runtime key, or provision one
//!    with the bundle injected natively and the lifetime written into the
//!    provider's own TTL;
//! 5. probe the image over exec (the probe cache is shared with Docker);
//! 6. clone the workspace as the agent's user through the Host's git proxy,
//!    bridged into the instance at [`GIT_PROXY_SANDBOX_PORT`];
//! 7. release the instance's `sandboxd serve` supervisor and wait for its
//!    lifecycle hooks;
//! 8. start the agent as a `connect-agent` session, adopt it, and open the
//!    gateway and tool-host bridges through the unchanged
//!    `finish_gateway_spawn`.
//!
//! When a session ends, [`RemoteSession`] commits and pushes the workspace to
//! the task's branch, reports it on `external-agent://workspace-publish`, and
//! destroys an ephemeral instance. A persistent instance is kept until it has
//! had no session for [`RemoteLimits::idle_timeout`]; every instance is
//! destroyed at its deadline whatever it is doing.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use super::leases::{adopted_size, size_label, waiting_placement, LeaseAsk, SIZE_LABEL};
use cognia_external_agent::sandbox_receipt::{ReceiptWait, WaitReason};
use super::persistent::{
    exec_spec, runtime_ready, sha256_hex, SessionApi, PROJECT_LABEL, RUNTIME_KEY_LABEL, SOCKET,
};
use super::services::{pump_bridge, BridgeGuard, BridgeTarget};
mod prewarm;

use super::*;
use crate::capacity::{CapacityLedger, Lease, Resources, WaitReport};
use crate::delivery::{CleanupState, DeliveryStore, TaskDeliveryRecord};
use crate::git_proxy::{is_valid_branch, GitProxy, GitProxyConfig};
use crate::remote::{
    instance_name, EgressPlan, ProvisionRequest, RemoteLimits, RemoteProvider, RemoteProvisioner,
    CAPACITY_WAIT, GIT_PROXY_SANDBOX_PORT, IDLE_PAUSE_TIMEOUT,
};
use cognia_external_agent::container_backend::{
    OwnedContainer, RunnerExecSpec, PERSISTENT_RUNTIME_LABEL,
};
use cognia_external_agent::sandbox_routing_backend::RemoteWorkspaceSource;
use cognia_sandboxd::layout::COMMON_DIR;

/// Which provider an instance belongs to, on every instance it creates.
pub const PROVIDER_LABEL: &str = "cognia.provider";
/// Unix seconds after which the instance is destroyed, on every instance, so
/// a Host that restarts still knows the deadline of what it adopts.
pub const EXPIRES_AT_LABEL: &str = "cognia.expires-at";
/// The provider's own answer that it is full (an E2B 429, a Kubernetes quota
/// refusal, a Pod evicted or unschedulable while starting). It is a wait, not
/// a fault (ADR-0269): the start retries until its queue deadline.
const PROVIDER_FULL: &str = "sandbox_provider_capacity";
/// First retry after the provider said it is full; doubles up to
/// [`PROVIDER_FULL_RETRY_MAX`].
const PROVIDER_FULL_RETRY: Duration = Duration::from_secs(30);
const PROVIDER_FULL_RETRY_MAX: Duration = Duration::from_secs(300);

/// The bundled, static git (ADR-0183 `common/`).
fn git_binary() -> String {
    format!("{INJECTION_ROOT}/{COMMON_DIR}/bin/git")
}

/// The workspace URL inside the instance: the git proxy's bridge.
fn proxy_url() -> String {
    format!("http://127.0.0.1:{GIT_PROXY_SANDBOX_PORT}/repo.git")
}

/// Cloning a large repository is the slowest step of a cold remote start.
const CLONE_TIMEOUT: Duration = Duration::from_secs(1800);
/// One git command of a publish.
const GIT_TIMEOUT: Duration = Duration::from_secs(600);
/// How often deadlines and idle instances are checked.
const REAP_INTERVAL: Duration = Duration::from_secs(15);
/// How often a spawn looks whether the sweep's removal of the instance it
/// wanted to reuse has finished.
const RECLAIM_POLL: Duration = Duration::from_millis(100);
/// How long a deadline waits for sessions to exit before destroying anyway.
const DEADLINE_GRACE: Duration = Duration::from_secs(30);
/// The first wait before retrying a destroy the provider refused; it doubles
/// up to [`DESTROY_RETRY_MAX`].
const DESTROY_RETRY_BASE: Duration = Duration::from_secs(15);
const DESTROY_RETRY_MAX: Duration = Duration::from_secs(600);
/// How often a held instance retries delivering its workspace.
const PUBLISH_RETRY_INTERVAL: Duration = Duration::from_secs(60);
/// Exporting a workspace bundle to the Host.
const BUNDLE_TIMEOUT: Duration = Duration::from_secs(1800);
/// The largest bundle the Host keeps for one session.
const MAX_RECOVERY_BUNDLE: u64 = 512 * 1024 * 1024;
/// Where undelivered workspaces are kept, under the Host's data directory.
pub const RECOVERY_DIR: &str = "sandbox-recovery";

fn refused(code: &str, message: impl Into<String>) -> SandboxSpawnError {
    SandboxSpawnError::refused(code, message.into())
}

fn fault(code: &str, message: impl Into<String>) -> SandboxSpawnError {
    SandboxSpawnError::fault(code, message.into())
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

/// The remote half of a driver: which provider, its limits, and the instances
/// this process is responsible for.
pub(crate) struct RemoteParts {
    pub(super) provider_id: String,
    pub(super) provisioner: Arc<dyn RemoteProvisioner>,
    pub(super) limits: RemoteLimits,
    /// Every instance this process tracks holds a lease on it until the
    /// provider confirms the instance is gone.
    pub(super) ledger: CapacityLedger,
    instances: Mutex<HashMap<String, Instance>>,
    standby: prewarm::Pool,
    reaper: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// Where a workspace that could not be pushed is exported to; unset, a
    /// failed publish can only hold its instance until the deadline.
    recovery_dir: std::sync::OnceLock<PathBuf>,
    deliveries: std::sync::OnceLock<DeliveryStore>,
    pending_deliveries: Mutex<HashMap<String, (Value, CleanupState)>>,
}

impl Drop for RemoteParts {
    fn drop(&mut self) {
        if let Some(reaper) = self.reaper.lock().take() {
            reaper.abort();
        }
        self.standby.shutdown(&self.provisioner);
    }
}

/// One instance this process holds a capacity lease for.
struct Instance {
    _lease: Lease,
    persistent: bool,
    deadline: tokio::time::Instant,
    /// Agent ids with a live session in it.
    sessions: BTreeSet<String>,
    /// Agent ids whose spawn chose to reuse it and has not registered its
    /// session yet ([`RemoteClaim`]). The sweep never reclaims a claimed
    /// instance.
    claims: BTreeSet<String>,
    /// The sweep chose to destroy it. No spawn claims it from then on: both
    /// decide under the instances lock, so a reuse and a reclaim never both
    /// take the same instance.
    reclaiming: bool,
    /// Since when it has had no session (persistent instances only).
    idle_since: Option<tokio::time::Instant>,
    /// A verified running runtime in this Host. A cold adoption has no
    /// evidence that the previous Host finished its work.
    idle_snapshot_key: Option<String>,
    /// When the deadline sweep asked its sessions to stop.
    stopping_since: Option<tokio::time::Instant>,
    /// Which workspace bridge is current; a bridge whose guard holds another
    /// generation closes on its next tick.
    link_generation: u64,
    workspace: Option<Arc<WorkspaceLink>>,
    /// What its workspace is, kept apart from the link so a publish can still
    /// commit and export after the link is gone.
    checkout: Option<Checkout>,
    /// The provider refused to delete it. It stays tracked, slot held, since
    /// it may still be running and billed, and the sweep retries.
    destroy_retry: Option<DestroyRetry>,
    /// Its workspace was neither pushed nor exported. It is kept past its
    /// idle limit, the sweep retrying delivery, until the work is delivered
    /// or its deadline passes.
    held: Option<HeldPublish>,
    /// One delivery (commit, push, export) at a time in its workspace: a
    /// session's end, a retry and the deadline's last attempt never run git
    /// side by side.
    delivery: Arc<tokio::sync::Mutex<()>>,
    delivery_sinks: Vec<(String, String, Arc<dyn ExternalAgentEventSink>)>,
}

#[derive(Clone)]
struct Checkout {
    source: RemoteWorkspaceSource,
    user: UserSpec,
    /// The commit the workspace was cloned at; `None` for an instance adopted
    /// after a Host restart, whose clone predates this process.
    base_commit: Option<String>,
}

struct DestroyRetry {
    attempts: u32,
    next_at: tokio::time::Instant,
}

impl DestroyRetry {
    fn after(attempts: u32) -> Self {
        let delay = DESTROY_RETRY_BASE
            .saturating_mul(1u32 << attempts.saturating_sub(1).min(16))
            .min(DESTROY_RETRY_MAX);
        Self {
            attempts,
            next_at: tokio::time::Instant::now() + delay,
        }
    }
}

/// Who to tell when a held workspace is finally delivered.
struct HeldPublish {
    /// Every session whose work is in it, oldest first: a persistent
    /// instance reused while held carries the earlier session's work too.
    agents: Vec<(String, String, Option<Arc<dyn ExternalAgentEventSink>>)>,
    next_at: tokio::time::Instant,
    /// A delivery attempt is running off the sweep; it decides what happens
    /// next, so the sweep leaves the instance alone until it finishes.
    in_flight: bool,
    /// The bundle exceeded [`MAX_RECOVERY_BUNDLE`]; retries only push, so a
    /// too-large export is not rewritten every minute.
    export_too_large: bool,
}

impl HeldPublish {
    fn latest_agent(&self) -> String {
        self.agents
            .last()
            .map(|(_, id, _)| id.clone())
            .unwrap_or_default()
    }
}

impl Instance {
    /// Since when nothing has needed it: no session, no spawn attaching and no
    /// work left to deliver.
    fn reclaimable_since(&self) -> Option<tokio::time::Instant> {
        let unused = self.persistent
            && !self.reclaiming
            && self.destroy_retry.is_none()
            && self.held.is_none()
            && self.sessions.is_empty()
            && self.claims.is_empty();
        self.idle_since.filter(|_| unused)
    }

    fn idle_candidate(&self) -> Option<(tokio::time::Instant, &str)> {
        if !self.persistent
            || self.reclaiming
            || self.destroy_retry.is_some()
            || self.stopping_since.is_some()
            || self.held.is_some()
            || !self.sessions.is_empty()
            || !self.claims.is_empty()
            || self
                .workspace
                .as_ref()
                .is_some_and(|link| Arc::strong_count(link) != 1)
        {
            return None;
        }
        Some((self.idle_since?, self.idle_snapshot_key.as_deref()?))
    }

    fn new(
        lease: Lease,
        persistent: bool,
        deadline: tokio::time::Instant,
        idle_since: Option<tokio::time::Instant>,
    ) -> Self {
        Self {
            _lease: lease,
            persistent,
            deadline,
            sessions: BTreeSet::new(),
            claims: BTreeSet::new(),
            reclaiming: false,
            idle_since,
            idle_snapshot_key: None,
            stopping_since: None,
            link_generation: 0,
            workspace: None,
            checkout: None,
            destroy_retry: None,
            held: None,
            delivery: Arc::new(tokio::sync::Mutex::new(())),
            delivery_sinks: Vec::new(),
        }
    }
}

/// Why a bundle could not be streamed to the Host.
enum ExportError {
    /// Over [`MAX_RECOVERY_BUNDLE`]: retrying cannot help.
    TooLarge(String),
    Failed(String),
}

/// Whether a publish report means the work reached the branch, or there was
/// none to deliver.
fn delivered(publish: &Value) -> bool {
    publish["pushed"] == true || publish["code"] == "nothing_to_publish"
}

/// Whether an undelivered publish was exported to the Host.
fn preserved(publish: &Value) -> bool {
    publish["recovery"]["bundle"].is_string()
}

/// A name component from an agent id: only characters safe in a file name.
fn file_component(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "agent".to_string()
    } else {
        cleaned
    }
}

/// The git proxy for one instance's workspace and the bridge that exposes it
/// inside the instance. Dropping it stops both.
struct WorkspaceLink {
    source: RemoteWorkspaceSource,
    _proxy: GitProxy,
    stop: tokio::sync::watch::Sender<bool>,
    bridge: tokio::task::JoinHandle<()>,
}

impl Drop for WorkspaceLink {
    fn drop(&mut self) {
        self.stop.send_replace(true);
        self.bridge.abort();
    }
}

impl WorkspaceLink {
    fn alive(&self) -> bool {
        !self.bridge.is_finished()
    }
}

/// A completed one-shot exec.
struct ExecOutput {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    code: Option<i64>,
}

impl ExecOutput {
    fn tail(&self) -> String {
        let stderr = String::from_utf8_lossy(&self.stderr);
        let text = if stderr.trim().is_empty() {
            String::from_utf8_lossy(&self.stdout).to_string()
        } else {
            stderr.to_string()
        };
        let trimmed = text.trim();
        let start = trimmed.len().saturating_sub(400);
        let start = (start..=trimmed.len())
            .find(|index| trimmed.is_char_boundary(*index))
            .unwrap_or(trimmed.len());
        trimmed[start..].to_string()
    }

    fn succeeded(&self) -> bool {
        self.code == Some(0)
    }
}

/// Validate what the dispatching client says the workspace is. The URL is the
/// one upstream the git proxy will ever reach; the branch is the only ref the
/// sandbox may push.
fn validate_source(source: &RemoteWorkspaceSource) -> Result<(), SandboxSpawnError> {
    let invalid = |message: &str| refused("sandbox_workspace_remote_invalid", message);
    let url = url::Url::parse(&source.remote_url)
        .map_err(|_| invalid("the workspace remote is not a URL"))?;
    if url.scheme() != "https" {
        return Err(invalid("the workspace remote must be an https:// URL"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid("the workspace remote must not carry credentials"));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(invalid("the workspace remote must not carry a query or fragment"));
    }
    if !is_valid_branch(&source.branch) {
        return Err(invalid("the workspace branch is not a valid branch name"));
    }
    if !is_valid_branch(&source.base_ref) {
        return Err(invalid("the workspace base ref is not a valid branch or tag name"));
    }
    Ok(())
}

/// The identity a remote runtime is reused by. A persistent instance is one
/// workspace: the same spec, provider, repository, branch, base_ref, effective
/// egress policy (expanded domains + enforcement status), and provisioned
/// resources/isolation (`profile`, see [`runtime_profile`]). An ephemeral one
/// is unique to its spawn.
fn remote_runtime_key(
    provider_id: &str,
    spec: &EnvironmentSpec,
    source: &RemoteWorkspaceSource,
    profile: &str,
    egress_domains: &[String],
    egress_enforced: bool,
    ephemeral: Option<&str>,
) -> String {
    let mut normalized_domains: Vec<String> = egress_domains
        .iter()
        .map(|d| d.trim().to_ascii_lowercase())
        .filter(|d| !d.is_empty())
        .collect();
    normalized_domains.sort();
    normalized_domains.dedup();
    let egress_identity = format!(
        "tier={:?};enforced={egress_enforced};domains={}",
        spec.egress.tier,
        normalized_domains.join(",")
    );
    let identity = format!(
        "remote\0{provider_id}\0{}\0{}\0{}\0{}\0{profile}\0{egress_identity}\0{}",
        spec.spec_digest,
        source.remote_url,
        source.branch,
        source.base_ref,
        ephemeral.unwrap_or("persistent"),
    );
    sha256_hex(identity.as_bytes())
}

/// What an instance is provisioned with beyond the spec. The spec names its
/// size class only by id, and the provider maps a tier to its own runtime
/// setting, so an operator resizing a class or remapping a RuntimeClass
/// changes none of the spec: without these values in the identity, a retained
/// instance (even one adopted after a Host restart) would keep running with
/// the resources and isolation it was first created with.
fn runtime_profile(
    size: &cognia_environment::catalog::SizeClass,
    tier: IsolationTier,
    isolation: Option<&str>,
) -> String {
    format!(
        "cpu={}m;memory={}Mi;ephemeral={}Mi;volume={}Mi;tier={};isolation={}",
        size.cpu_millis,
        size.memory_mib,
        size.ephemeral_storage_mib,
        size.volume_mib,
        tier.as_str(),
        isolation.unwrap_or("-"),
    )
}

/// What runs the bundled git as the agent's user, with no inherited config.
fn git_invocation(user: &UserSpec, args: &[&str]) -> Vec<String> {
    let mut command = vec![
        format!("{INJECTION_ROOT}/bin/cognia-sandboxd"),
        "init-agent".into(),
        "--root".into(),
        "/".into(),
        "--bundle".into(),
        INJECTION_ROOT.into(),
        "--user".into(),
        user.to_string(),
        "--cwd".into(),
        "/".into(),
        "--".into(),
        git_binary(),
        "-c".into(),
        "core.hooksPath=/dev/null".into(),
        "-c".into(),
        "credential.helper=".into(),
        "-c".into(),
        "protocol.allow=never".into(),
        "-c".into(),
        "protocol.http.allow=always".into(),
    ];
    command.extend(args.iter().map(|arg| (*arg).to_string()));
    command
}

/// The environment every git command gets: no prompts, no system or global
/// config, and nothing the image may have baked in about credentials.
fn git_runtime_env() -> Result<Vec<String>, SandboxSpawnError> {
    let runtime = RuntimeConfigV1 {
        spawn_env: BTreeMap::from([
            ("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()),
            ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
            ("GIT_CONFIG_GLOBAL".to_string(), "/dev/null".to_string()),
            ("GIT_ASKPASS".to_string(), "/bin/false".to_string()),
        ])
        .into_iter()
        .collect(),
        workspace_folder: WORKSPACE_TARGET.to_string(),
        ..RuntimeConfigV1::default()
    };
    encode_runtime_config_env(&runtime)
        .map_err(|error| refused("sandbox_runtime_config_invalid", error.to_string()))
}

impl RemoteParts {
    pub(crate) fn new(
        provider_id: String,
        provisioner: Arc<dyn RemoteProvisioner>,
        limits: RemoteLimits,
    ) -> Self {
        Self {
            provider_id,
            provisioner,
            limits,
            // A person's start keeps its share; derived work uses the rest.
            ledger: CapacityLedger::new(limits.budget(), limits.reserve),
            instances: Mutex::new(HashMap::new()),
            standby: Default::default(),
            reaper: Mutex::new(None),
            recovery_dir: std::sync::OnceLock::new(),
            deliveries: std::sync::OnceLock::new(),
            pending_deliveries: Mutex::new(HashMap::new()),
        }
    }

    fn workspace(&self, instance: &str) -> Option<Arc<WorkspaceLink>> {
        self.instances
            .lock()
            .get(instance)
            .and_then(|entry| entry.workspace.clone())
    }

    fn checkout(&self, instance: &str) -> Option<Checkout> {
        self.instances
            .lock()
            .get(instance)
            .and_then(|entry| entry.checkout.clone())
    }

    /// Instances this process tracks, and how many sessions each has; for
    /// the console.
    pub(crate) fn snapshot(&self) -> (usize, usize) {
        let instances = self.instances.lock();
        let sessions = instances.values().map(|entry| entry.sessions.len()).sum();
        (instances.len() + self.standby.count(), sessions)
    }
}

/// A bridge to an instance-scoped Host service (the git proxy): alive while
/// this process still tracks the instance and this bridge is its current one.
struct InstanceBridgeGuard {
    backend: Weak<DockerSandboxBackend>,
    instance: String,
    generation: u64,
}

impl InstanceBridgeGuard {
    fn current(&self) -> bool {
        let Some(backend) = self.backend.upgrade() else {
            return false;
        };
        let Some(remote) = backend.remote.as_ref() else {
            return false;
        };
        let current = remote
            .instances
            .lock()
            .get(&self.instance)
            .is_some_and(|entry| entry.link_generation == self.generation);
        current
    }
}

impl BridgeGuard for InstanceBridgeGuard {
    fn tick(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>> {
        Box::pin(async move { self.current() })
    }
    fn admit(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>> {
        Box::pin(async move { self.current() })
    }
}

impl DockerSandboxBackend {
    /// A driver whose container surface is a remote provider (ADR-0221).
    pub fn new_remote(
        provider_id: String,
        provider: Arc<dyn RemoteProvider>,
        limits: RemoteLimits,
        admission: Arc<dyn SandboxAdmission>,
        config: DockerSandboxConfig,
    ) -> Arc<Self> {
        let api: Arc<dyn SandboxDockerApi> = provider.clone();
        let provisioner: Arc<dyn RemoteProvisioner> = provider;
        Self::build(
            api,
            admission,
            config,
            Some(RemoteParts::new(provider_id, provisioner, limits)),
        )
    }

    /// Export a workspace that cannot be pushed to `data_dir`'s
    /// [`RECOVERY_DIR`] before its instance is destroyed. Set once, at boot.
    pub fn configure_publish_recovery(&self, data_dir: &Path) {
        if let Some(remote) = self.remote.as_ref() {
            let _ = remote.recovery_dir.set(data_dir.join(RECOVERY_DIR));
            let _ = remote.deliveries.set(DeliveryStore::new(data_dir));
        }
    }

    /// Start the deadline and idle sweep once, from inside the runtime that
    /// runs the driver (construction may happen before one exists).
    fn ensure_remote_reaper(&self) {
        let Some(remote) = self.remote.as_ref() else {
            return;
        };
        let mut reaper = remote.reaper.lock();
        if reaper.as_ref().is_some_and(|task| !task.is_finished()) {
            return;
        }
        let weak = self.own.clone();
        *reaper = Some(tokio::spawn(async move {
            let mut tick = tokio::time::interval(REAP_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let Some(backend) = weak.upgrade() else {
                    return;
                };
                backend.sweep_remote_instances().await;
            }
        }));
    }

    /// Pull credentials for `registry`, and whether the provider may have
    /// them. A registry that needs none is always fine.
    fn delegated_auth(
        &self,
        remote: &RemoteParts,
        registry: &str,
    ) -> Result<Option<RegistryAuth>, SandboxSpawnError> {
        let auth = self.admission.registry_auth(registry)?;
        if auth.is_some() && !remote.provisioner.may_receive_registry_credentials(registry) {
            return Err(refused(
                "sandbox_registry_not_delegated",
                format!(
                    "{registry} needs credentials, and they are not delegated to the {} provider",
                    remote.provisioner.kind()
                ),
            ));
        }
        Ok(auth)
    }

    /// Run one command in an instance and collect its output.
    async fn exec_collect(
        &self,
        instance: &str,
        command: Vec<String>,
        env: Vec<String>,
        timeout: Duration,
    ) -> Result<ExecOutput, String> {
        tokio::time::timeout(timeout, async {
            let mut running = self
                .api
                .exec_runtime(RunnerExecSpec {
                    workspace_env: BTreeMap::new(),
                    container_id: instance.to_string(),
                    command,
                    env,
                    working_dir: "/".to_string(),
                })
                .await?;
            drop(running.stdin);
            let mut output = ExecOutput {
                stdout: Vec::new(),
                stderr: Vec::new(),
                code: None,
            };
            while let Some(event) = running.events.recv().await {
                match event {
                    RunnerEvent::Stdout(bytes) => extend_capped(&mut output.stdout, &bytes),
                    RunnerEvent::Stderr(bytes) => extend_capped(&mut output.stderr, &bytes),
                    RunnerEvent::Exited { code } => {
                        output.code = code;
                        return Ok(output);
                    }
                }
            }
            Ok(output)
        })
        .await
        .map_err(|_| format!("the command timed out after {}s", timeout.as_secs()))?
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn prepare_remote(
        &self,
        config: ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
        // Held through preparation: the slot, the cancellation reservation.
        mut leases: OperationLeases,
        gateway: Option<cognia_external_agent::spawn_authority::GatewayAuthority>,
        tool_hosts: Vec<crate::runtime::ToolHostService>,
        nonce: String,
        requested: super::receipts::Requested,
    ) -> Result<String, SandboxSpawnError> {
        let remote = self.remote.as_ref().expect("a remote driver");
        self.ensure_remote_reaper();
        let id = config.id.clone();
        let placement = config
            .sandbox
            .as_ref()
            .expect("prepare_spawn checked the placement");
        let source = placement.workspace().cloned().ok_or_else(|| {
            refused(
                "sandbox_workspace_remote_required",
                "a remote sandbox clones its workspace and needs the repository's remote",
            )
        })?;
        validate_source(&source)?;

        let tiers = self.available_tiers().await?;
        let admitted = self.admission.admit(placement.spec(), &tiers)?;
        if !tiers.contains(&admitted.admission.actual_tier) {
            return Err(refused(
                "isolation_tier_unavailable",
                format!(
                    "the {} provider cannot attest {}",
                    remote.provisioner.kind(),
                    admitted.admission.actual_tier.as_str()
                ),
            ));
        }
        let egress_tier = admitted.spec.egress.tier;
        let egress_enforced = remote.provisioner.egress_enforced(egress_tier);
        let domains = if egress_tier == EgressTier::Allowlist {
            self.admission.egress_allowlist(&admitted.spec)
        } else {
            Vec::new()
        };
        let network_ceiling = agent_network_ceiling(&config.sandbox_policy);
        // A provider's general allowlist capability does not attest that all
        // name resolution is also bounded (Cilium permits arbitrary DNS).
        // Strict agent ceilings can use an attested offline remote environment.
        require_network_ceiling(
            &network_ceiling,
            egress_tier,
            &domains,
            egress_enforced && egress_tier != EgressTier::Allowlist,
        )?;
        if !egress_enforced && (placement.isolation_mandatory() || self.admission.multi_tenant()) {
            return Err(refused(
                "sandbox_egress_unenforceable",
                format!(
                    "the {} provider cannot enforce egress {:?}, and this run requires isolation",
                    remote.provisioner.kind(),
                    egress_tier
                ),
            ));
        }
        let image = admitted.spec.image.registry_image().ok_or_else(|| {
            refused(
                "sandbox_image_not_remote",
                "a locally built image exists only on one Host's daemon",
            )
        })?;
        let image = PinnedImage {
            registry: image.registry.clone(),
            repository: image.repository.clone(),
            digest: image.digest.clone(),
        };
        let registry_auth = self.delegated_auth(remote, &image.registry)?;
        let bundle_offer = admitted.admission.bundle.clone();
        let bundle = bundle_offer.image();
        let bundle_registry_auth = self.delegated_auth(remote, &bundle.registry)?;
        let (user, _) = target_user(&admitted.spec.user, admitted.admission.actual_tier);
        let persistent = admitted.spec.lifecycle == SandboxLifecycleKind::Persistent;
        let ask = LeaseAsk::of(
            placement,
            Resources::instance_of(&admitted.admission.size_class),
            id.clone(),
            Some(Arc::clone(&sink)),
        );
        let ephemeral_identity = format!("{id}:{}", uuid::Uuid::new_v4());
        let profile = runtime_profile(
            &admitted.admission.size_class,
            admitted.admission.actual_tier,
            remote
                .provisioner
                .isolation_profile(admitted.admission.actual_tier)
                .as_deref(),
        );
        let mut key = remote_runtime_key(
            &remote.provider_id,
            &admitted.spec,
            &source,
            &profile,
            &domains,
            egress_enforced,
            (!persistent).then_some(ephemeral_identity.as_str()),
        );
        if network_ceiling != NetworkPolicy::On {
            // Do not reuse an optional instance that could have been
            // provisioned without enforcement before this admission.
            key = sha256_hex(format!("{key}\0attested-offline-egress").as_bytes());
        }

        let workspace_env = match config.cwd.as_deref() {
            Some(cwd) => workspace_port_env(cwd).await?,
            None => BTreeMap::new(),
        };
        // Dynamic lease values are runtime compatibility, not approval input.
        if !workspace_env.is_empty() {
            key = sha256_hex(format!("{key}\0{workspace_env:?}").as_bytes());
        }
        let mut boot = runtime_config_with_env(&admitted.spec, BTreeMap::new())?;
        boot.workspace_env = workspace_env.clone();
        // Task leases never reach the supervisor or the boot hooks.
        boot.spawn_env.clear();
        boot.lifecycle_phases
            .retain(|phase| *phase != LifecyclePhase::PostAttach);
        let mut supervisor = vec![
            format!("{INJECTION_ROOT}/bin/cognia-sandboxd"),
            "serve".to_string(),
            "--root".to_string(),
            "/".to_string(),
            "--bundle".to_string(),
            INJECTION_ROOT.to_string(),
            "--user".to_string(),
            user.to_string(),
            "--socket".to_string(),
            SOCKET.to_string(),
            "--runtime-key".to_string(),
            key.clone(),
            "--idle-timeout-secs".to_string(),
            remote
                .limits
                .idle_timeout
                .as_secs()
                .clamp(60, 86_400)
                .to_string(),
        ];
        for port in &admitted.spec.forward_ports {
            supervisor.extend(["--forward-port".to_string(), port.port.to_string()]);
        }
        let expires_at = unix_now() + remote.limits.max_lifetime.as_secs();
        let mut labels = ownership_labels(&key, &self.config.instance_id, &self.config.deployment_id);
        if persistent {
            labels.insert(PERSISTENT_RUNTIME_LABEL.into(), "1".into());
        }
        labels.insert(RUNTIME_KEY_LABEL.into(), key.clone());
        labels.insert(PROJECT_LABEL.into(), admitted.spec.project_id.clone());
        labels.insert("cognia.spec-digest".into(), admitted.spec.spec_digest.clone());
        labels.insert(PROVIDER_LABEL.into(), remote.provider_id.clone());
        labels.insert(EXPIRES_AT_LABEL.into(), expires_at.to_string());
        labels.insert(SIZE_LABEL.into(), size_label(&ask.request));
        let mut request = ProvisionRequest {
            name: instance_name(&self.config.deployment_id, &key),
            labels,
            image,
            registry_auth,
            bundle,
            bundle_registry_auth,
            bundle_release_tag: bundle_offer.release_tag.clone(),
            tier: admitted.admission.actual_tier,
            size: admitted.admission.size_class.clone(),
            egress: EgressPlan {
                tier: egress_tier,
                domains,
            },
            lifetime: remote.limits.max_lifetime,
            supervisor,
            supervisor_env: encode_runtime_config_env(&boot)
                .map_err(|error| refused("sandbox_runtime_config_invalid", error.to_string()))?,
        };

        let lock = self.stage_lock(&format!("remote:{key}"));
        let _guard = self.lock_for_preparation(lock, &mut leases._prepare).await;
        // Never stage dynamic ports or environment overrides speculatively.
        let scope = if workspace_env.is_empty()
            && admitted.spec.container_env.is_empty()
            && admitted.spec.remote_env.is_empty()
        {
            prewarm::scope(remote, &request, &source, &ask, persistent)
        } else {
            None
        };
        let target = scope
            .as_deref()
            .map(|key| remote.standby.observe(key, remote.provisioner.as_ref()));
        let standby = if let Some(scope) = &scope {
            self.claim_standby(scope, &mut request, ask.origin, &mut leases._prepare)
                .await
        } else {
            None
        };
        let prewarmed = standby.is_some();
        let (instance, start_kind, claim) = match persistent {
            true => match self
                .retained_remote_instance(&key, &id, &ask, &mut leases._prepare)
                .await?
            {
                Some((instance, claim, kind)) => (instance, kind, Some(claim)),
                None => (
                    self.provision_instance(&request, persistent, &ask, &mut leases._prepare)
                        .await?,
                    StartKind::New,
                    None,
                ),
            },
            false => {
                let instance = match standby {
                    Some(ready) => {
                        key = request.labels[RUNTIME_KEY_LABEL].clone();
                        ready
                    }
                    None => {
                        self.provision_instance(&request, false, &ask, &mut leases._prepare)
                            .await?
                    }
                };
                (instance, StartKind::New, None)
            }
        };
        let fresh = start_kind == StartKind::New;
        // Until the session owns it, a failure destroys what was created.
        let mut teardown = InstanceTeardown {
            backend: self.own.clone(),
            instance: instance.clone(),
            armed: fresh,
        };

        let report = self.probe_remote(&admitted, &instance, &user).await?;
        let libc = report.libc.expect("a report without a libc is refused");
        let invocation = bundled_invocation(&config.command, &config.args, &report.commands)
            .ok_or_else(|| {
                refused(
                    "sandbox_command_unavailable",
                    format!(
                        "the agent bundle has no {} for {}",
                        config.command,
                        libc.as_str()
                    ),
                )
            })?;

        let health = if fresh {
            self.clone_workspace(&instance, &source, &user).await?;
            remote
                .provisioner
                .release_and_probe(&instance, &request)
                .await?
        } else {
            self.ensure_workspace_link(&instance, &source, &user)
                .await?;
            None
        };
        if !health
            .as_ref()
            .is_some_and(|state| runtime_ready(state, &key))
        {
            self.await_supervisor(&instance, &key, boot.lifecycle_timeout_ms)
                .await?;
        }
        if persistent {
            self.remember_retained_task(&config, &instance, &admitted.spec)?;
        }

        let session = sha256_hex(format!("{}:{}", config.id, default_instance_id()).as_bytes());
        let mut connect = exec_spec(
            &instance,
            &[
                "connect-agent",
                "--socket",
                SOCKET,
                "--session",
                &session,
                "--lease-seconds",
                "60",
                "--",
            ],
        );
        connect.command.push(format!(
            "{INJECTION_ROOT}/{}/bin/{}",
            libc.as_str(),
            invocation.name
        ));
        connect.command.extend(invocation.args.iter().cloned());
        let mut runtime =
            runtime_config_with_env(&admitted.spec, config.env.clone().into_iter().collect())?;
        runtime.workspace_env = workspace_env.clone();
        connect.workspace_env = workspace_env;
        runtime.lifecycle_phases = vec![LifecyclePhase::PostAttach];
        connect.env = encode_runtime_config_env(&runtime)
            .map_err(|error| refused("sandbox_runtime_config_invalid", error.to_string()))?;

        if let Some(store) = remote.deliveries.get() {
            let mut delivery = TaskDeliveryRecord::running(
                session.clone(), id.clone(),
                gateway.as_ref().map(|authority| authority.task_id.clone()),
                remote.provider_id.clone(), instance.clone(), source.branch.clone(),
            );
            if let Some(provenance) = gateway.as_ref().and_then(|authority| authority.delivery_source.as_ref()) {
                if provenance.repository_url != crate::provenance::normalize_repository(&source.remote_url)
                    .map_err(|error| refused("sandbox_delivery_source_invalid", error))?
                    || provenance.branch != source.branch || provenance.base_ref != source.base_ref {
                    return Err(refused("sandbox_delivery_source_mismatch", "Source changed after authenticated admission"));
                }
                delivery.source_id = Some(provenance.id.clone());
            }
            store
                .create(delivery)
                .map_err(|error| fault("sandbox_delivery_store_failed", error))?;
        }
        let cleanup = Arc::new(RemoteSession {
            delivery_id: session.clone(),
            session: SessionApi::new(self.api.clone(), instance.clone(), session.clone()),
            backend: self.own.clone(),
            instance: instance.clone(),
            agent_id: id.clone(),
            sink: Arc::clone(&sink),
            finished: AtomicBool::new(false),
        });
        let running = match self.api.exec_runtime(connect).await {
            Ok(running) => running,
            Err(error) => {
                // A failed start may still have reached the supervisor.
                let _ = cleanup.session.kill(&instance).await;
                self.record_publish(
                    &session,
                    &id,
                    Some(&sink),
                    &json!({"pushed":false,"code":"sandbox_persistent_runtime_failed"}),
                    CleanupState::Pending,
                );
                return Err(fault("sandbox_persistent_runtime_failed", error));
            }
        };
        if let Some(entry) = remote.instances.lock().get_mut(&instance) {
            entry
                .delivery_sinks
                .push((session.clone(), id.clone(), Arc::clone(&sink)));
            entry.sessions.insert(id.clone());
            entry.claims.remove(&id);
            entry.idle_since = None;
            if persistent && remote.provisioner.snapshot_capabilities().memory_resume {
                entry.idle_snapshot_key = Some(key.clone());
            }
        }
        if let Some(claim) = claim {
            claim.settle();
        }
        teardown.armed = false;

        let mut placement = remote_placement(
            &admitted,
            &report,
            libc,
            &invocation,
            &config,
            remote,
            egress_enforced,
            &source,
        );
        placement["deliveryRecordId"] = json!(session);
        if let Some(target) = target {
            placement["prewarmed"] = json!(prewarmed);
            placement["prewarmTarget"] = json!(target);
        }
        sink.sandbox_placement(&id, &placement);
        // ADR-0269 C8: a persistent instance outlives the session and serves
        // others; an ephemeral one is released once its work is published,
        // and what was written in it goes with it.
        let receipt = super::receipts::RunReceipt::start(
            &id,
            &instance,
            super::receipts::draft(
                &remote.provider_id,
                remote.provisioner.kind(),
                requested,
                super::receipts::remote_limits(&request.size, request.lifetime),
                ask.waits.summary(),
                start_kind,
                if persistent {
                    FilesRecovery::Kept
                } else {
                    FilesRecovery::Lost
                },
            ),
            if persistent {
                super::receipts::Measured::SharedRuntime
            } else {
                super::receipts::Measured::Container
            },
            Arc::clone(&self.api),
            Arc::clone(&sink),
        );
        let cleanup: Arc<dyn ContainerApi> = cleanup;
        let id = self.runners.adopt_scoped_holding(
            config,
            running,
            Some(placement),
            sink,
            cleanup,
            RunnerAttachments {
                hold: None,
                observer: Some(receipt),
            },
        );
        let started = self.finish_gateway_spawn(id, gateway, tool_hosts, nonce).await?;
        if let Some(scope) = scope {
            self.refill_standby(scope, &request, &ask);
        }
        Ok(started)
    }

    /// A retained persistent instance for `key`, running again if the
    /// provider can restart it, and claimed for `agent_id` ([`RemoteClaim`])
    /// so the idle sweep cannot destroy it before the session registers.
    /// Only disposable stopped runtimes may be replaced on restart failure.
    /// A memory snapshot stays charged and available for retry.
    async fn retained_remote_instance(
        &self,
        key: &str,
        agent_id: &str,
        ask: &LeaseAsk,
        prepare: &mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<Option<(String, RemoteClaim, StartKind)>, SandboxSpawnError> {
        let remote = self.remote.as_ref().expect("a remote driver");
        let owned = self
            .api
            .list_owned()
            .await
            .map_err(|error| fault("sandbox_provider_unreachable", error))?;
        let matching: Vec<_> = owned
            .into_iter()
            .filter(|item| {
                item.deployment() == Some(self.config.deployment_id.as_str())
                    && item.labels.get(PROVIDER_LABEL) == Some(&remote.provider_id)
                    && item.labels.get(RUNTIME_KEY_LABEL).map(String::as_str) == Some(key)
                    && item.labels.get(PERSISTENT_RUNTIME_LABEL).map(String::as_str) == Some("1")
            })
            .collect();
        if matching.len() > 1 {
            return Err(fault(
                "sandbox_persistent_runtime_failed",
                "multiple persistent instances claim the same workspace",
            ));
        }
        let Some(existing) = matching.into_iter().next() else {
            return Ok(None);
        };
        let still_removing = || {
            fault(
                "sandbox_persistent_runtime_failed",
                "the previous instance for this workspace is still being removed",
            )
        };
        if self.wait_out_reclaim(&existing.id).await {
            // The sweep destroyed it: provision a fresh one in its place.
            return Ok(None);
        }
        // An instance this process does not track yet (the sweep after a
        // restart has not reached it) takes a capacity lease before anything
        // restarts it: at capacity it stays as it is, instead of running
        // untracked.
        let mut removing = false;
        if !remote.instances.lock().contains_key(&existing.id) {
            let history = self
                .delivery_history()
                .map_err(|error| fault("sandbox_delivery_store_failed", error))?;
            let queue = tokio::time::Instant::now() + ask.origin.queue_deadline();
            let slot = self.remote_lease(ask, queue, prepare).await?;
            removing = adopt_instance(remote, &existing, &history, slot) == Some(true);
        }
        removing |= remote
            .instances
            .lock()
            .get(&existing.id)
            .is_some_and(|entry| entry.destroy_retry.is_some());
        if removing {
            return if self.destroy_instance(&existing.id).await {
                Ok(None)
            } else {
                Err(still_removing())
            };
        }
        let memory_resume = remote.provisioner.snapshot_capabilities().memory_resume;
        let claim = {
            let mut instances = remote.instances.lock();
            let Some(entry) = instances.get_mut(&existing.id) else {
                // Removed while the slot was being taken.
                return Ok(None);
            };
            if entry.reclaiming || entry.destroy_retry.is_some() {
                return Err(still_removing());
            }
            if let Some(held) = entry.held.as_mut() {
                if held.in_flight {
                    return Err(fault(
                        "sandbox_persistent_runtime_failed",
                        "the previous session's work in this workspace is still being delivered",
                    ));
                }
                // The new session's own end delivers this work with
                // its own; no retry may commit under a running agent.
                held.next_at = entry.deadline;
            }
            entry.claims.insert(agent_id.to_string());
            // An interrupted memory resume must not extend the retention
            // window. The claim already excludes the idle sweep.
            if !memory_resume {
                entry.idle_since = None;
            }
            RemoteClaim {
                backend: self.own.clone(),
                instance: existing.id.clone(),
                agent_id: agent_id.to_string(),
                armed: true,
            }
        };
        let state = self
            .api
            .inspect_runtime(&existing.id)
            .await
            .map_err(|error| {
                if memory_resume {
                    refused("sandbox_provider_unreachable", error)
                } else {
                    fault("sandbox_provider_unreachable", error)
                }
            })?;
        let Some(state) = state else {
            // It ended after the provider listed it. Tell whose work went
            // with it and give its capacity back: its replacement needs it.
            self.last_delivery(&existing.id).await;
            return if self.destroy_instance(&existing.id).await {
                Ok(None)
            } else {
                Err(still_removing())
            };
        };
        if state.labels != existing.labels
            || !cognia_external_agent::container_backend::is_owned(&state.labels)
        {
            return Err(refused(
                "sandbox_persistent_runtime_failed",
                "the retained runtime's identity changed during attachment",
            ));
        }
        let kind = if state.running {
            StartKind::WarmRuntime
        } else {
            StartKind::ResumedRuntime
        };
        if !state.running {
            if let Err(error) = self.api.start_runtime(&existing.id).await {
                if memory_resume {
                    // Automatic fallback could run against a different
                    // workspace while the user's snapshot is still intact.
                    return Err(refused("sandbox_persistent_runtime_failed", error));
                }
                log::info!(
                    "persistent {} instance {} cannot restart ({error}); replacing it",
                    remote.provisioner.kind(),
                    existing.id
                );
                drop(claim);
                return if self.destroy_instance(&existing.id).await {
                    Ok(None)
                } else {
                    Err(still_removing())
                };
            }
        }
        Ok(Some((existing.id, claim, kind)))
    }

    /// When the sweep is reclaiming `instance`, wait (up to
    /// [`CAPACITY_WAIT`]) for that removal to finish. `true` once it is gone;
    /// `false` when it was not being reclaimed (or is not tracked here at
    /// all), or its removal failed and is now a retried one
    /// (`destroy_retry`), which the caller handles.
    async fn wait_out_reclaim(&self, instance: &str) -> bool {
        let Some(remote) = self.remote.as_ref() else {
            return false;
        };
        let deadline = tokio::time::Instant::now() + CAPACITY_WAIT;
        let mut reclaiming = false;
        loop {
            match remote.instances.lock().get(instance) {
                None => return reclaiming,
                Some(entry) if !entry.reclaiming || entry.destroy_retry.is_some() => {
                    return false
                }
                Some(_) => reclaiming = true,
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(RECLAIM_POLL).await;
        }
    }

    /// A lease for one new instance on the provider's ledger (ADR-0269).
    ///
    /// A full ledger queues the start: each change of its place is reported
    /// as a `waiting` placement, and while it waits it gives its preparation
    /// slot back, so a long wait never holds up preparations elsewhere. At the
    /// queue deadline it is refused, never a fault, so a busy provider cannot
    /// send the agent to the unsandboxed path.
    async fn remote_lease(
        &self,
        ask: &LeaseAsk,
        deadline: tokio::time::Instant,
        prepare: &mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<Lease, SandboxSpawnError> {
        let remote = self.remote.as_ref().expect("a remote driver");
        if remote.provisioner.prewarm_secs().is_some() {
            self.reap_standby(Some(ask));
        }
        self.take_lease(
            &remote.ledger,
            &remote.provider_id,
            ask,
            WaitReason::Ledger,
            deadline,
            prepare,
        )
        .await
    }

    async fn provision_instance(
        &self,
        request: &ProvisionRequest,
        persistent: bool,
        ask: &LeaseAsk,
        prepare: &mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<String, SandboxSpawnError> {
        let remote = self.remote.as_ref().expect("a remote driver");
        let queue = tokio::time::Instant::now() + ask.origin.queue_deadline();
        let mut retry = PROVIDER_FULL_RETRY;
        // When the provider first said it was full, for the run's receipt.
        let mut full_since: Option<std::time::Instant> = None;
        let (slot, instance) = loop {
            let slot = self.remote_lease(ask, queue, prepare).await?;
            remote.standby.before_create(remote).await;
            let started = tokio::time::Instant::now();
            match remote.provisioner.provision(request).await {
                Ok(instance) => {
                    remote.standby.record_ready(started.elapsed());
                    if let Some(since) = full_since {
                        ask.waits.record(ReceiptWait {
                            queued_ms: super::receipts::elapsed_ms(since),
                            reason: WaitReason::ProviderFull,
                            band: ask.origin.into(),
                            dimension: None,
                        });
                    }
                    break (slot, instance);
                }
                Err(error) if error.code == PROVIDER_FULL => {
                    self.provider_pressure();
                    full_since.get_or_insert_with(std::time::Instant::now);
                    // Whatever the refused attempt left keeps its lease.
                    self.track_provision_leftovers(request, slot).await;
                    if tokio::time::Instant::now() + retry > queue {
                        return Err(refused(
                            "sandbox_capacity_timeout",
                            format!(
                                "the {} provider stayed full: {}",
                                remote.provider_id, error.message
                            ),
                        ));
                    }
                    if let Some(sink) = ask.sink.as_ref() {
                        sink.sandbox_placement(
                            &ask.agent_id,
                            &waiting_placement(
                                &remote.provider_id,
                                &WaitReport {
                                    position: 1,
                                    dimension: None,
                                    band: ask.origin,
                                },
                                super::receipts::reason_name(WaitReason::ProviderFull),
                                Some(&error.message),
                            ),
                        );
                    }
                    let gave_back = prepare.take().is_some();
                    tokio::time::sleep(retry).await;
                    retry = (retry * 2).min(PROVIDER_FULL_RETRY_MAX);
                    if gave_back {
                        *prepare = Some(self.preparation_slot().await);
                    }
                }
                Err(error) => {
                    self.track_provision_leftovers(request, slot).await;
                    return Err(error);
                }
            }
        };
        remote.instances.lock().insert(
            instance.clone(),
            Instance::new(
                slot,
                persistent,
                tokio::time::Instant::now() + request.lifetime,
                None,
            ),
        );
        Ok(instance)
    }

    /// A failed provisioning may leave an instance the provider could not
    /// confirm removed: a Kubernetes Pod still terminating on an unreachable
    /// node, or a create that landed after its answer timed out. Track each
    /// one carrying this request's runtime key as a removal to retry, holding
    /// a lease, so the capacity is not handed out again until the provider
    /// confirms the instance is gone.
    async fn track_provision_leftovers(&self, request: &ProvisionRequest, slot: Lease) {
        let Some(remote) = self.remote.as_ref() else {
            return;
        };
        let Some(key) = request.labels.get(RUNTIME_KEY_LABEL) else {
            return;
        };
        let owned = match self.api.list_owned().await {
            Ok(owned) => owned,
            Err(error) => {
                log::warn!(
                    "listing {} instances after a failed provisioning failed: {error}",
                    remote.provisioner.kind()
                );
                return;
            }
        };
        let mut slot = Some(slot);
        for item in owned {
            if item.deployment() != Some(self.config.deployment_id.as_str())
                || item.labels.get(RUNTIME_KEY_LABEL) != Some(key)
            {
                continue;
            }
            let mut instances = remote.instances.lock();
            if instances.contains_key(&item.id) {
                continue;
            }
            // The first leftover keeps the failed start's lease; any other
            // one is there all the same, so it is charged as it stands.
            let permit = slot.take().unwrap_or_else(|| {
                remote.ledger.charge_existing(
                    &format!("leftover:{}", item.id),
                    adopted_size(&item.labels),
                    "host",
                )
            });
            let mut entry = Instance::new(
                permit,
                false,
                deadline_from_labels(&item.labels, remote.limits.max_lifetime),
                None,
            );
            entry.destroy_retry = Some(DestroyRetry::after(1));
            log::warn!(
                "a failed provisioning left {} instance {} behind; removing it until the provider confirms",
                remote.provisioner.kind(),
                item.id
            );
            instances.insert(item.id, entry);
        }
    }

    fn delivery_cleanup(&self, instance: &str, safe: bool) -> CleanupState {
        let persistent = self.remote.as_ref().is_some_and(|remote| {
            remote
                .instances
                .lock()
                .get(instance)
                .is_some_and(|entry| entry.persistent)
        });
        if persistent || !safe {
            CleanupState::Retained
        } else {
            CleanupState::Pending
        }
    }

    fn record_publish(
        &self,
        record_id: &str,
        agent_id: &str,
        sink: Option<&Arc<dyn ExternalAgentEventSink>>,
        publish: &Value,
        cleanup: CleanupState,
    ) {
        let mut event = publish.clone();
        event["deliveryRecordId"] = json!(record_id);
        if let Some((remote, store)) = self
            .remote
            .as_ref()
            .and_then(|remote| remote.deliveries.get().map(|store| (remote, store)))
        {
            // Same lock order as retry: a queued older outcome must never
            // overwrite a newer successfully persisted delivery.
            let mut pending = remote.pending_deliveries.lock();
            match store.publish(record_id, publish, cleanup) {
                Ok(record) => {
                    pending.remove(record_id);
                    event["deliveryRecord"] = json!(record);
                }
                Err(error) => {
                    pending.insert(record_id.into(), (publish.clone(), cleanup));
                    log::error!("persisting sandbox delivery {record_id} failed: {error}");
                    event["deliveryRecordError"] =
                        json!({"code":"sandbox_delivery_store_failed","message":error});
                }
            }
        }
        if let Some(sink) = sink {
            sink.workspace_published(agent_id, &event);
        }
    }

    /// A journal failure must not erase a known push/bundle outcome. Keep the
    /// exact report and retry it before deletion; retries also run for held
    /// instances. Provider TTL remains the external lifetime bound.
    fn flush_pending_deliveries(&self) -> bool {
        let Some(remote) = self.remote.as_ref() else {
            return true;
        };
        let Some(store) = remote.deliveries.get() else {
            return true;
        };
        let mut pending = remote.pending_deliveries.lock();
        let mut written = Vec::new();
        pending.retain(
            |id, (publish, cleanup)| match store.publish(id, publish, *cleanup) {
                Ok(record) => {
                    written.push(record);
                    false
                }
                Err(error) => {
                    log::error!("retrying sandbox delivery {id} failed: {error}");
                    true
                }
            },
        );
        let complete = pending.is_empty();
        drop(pending);
        let sinks: Vec<_> = remote
            .instances
            .lock()
            .values()
            .flat_map(|entry| entry.delivery_sinks.clone())
            .collect();
        for record in written {
            if let Some((_, agent, sink)) = sinks.iter().find(|(id, _, _)| id == &record.id) {
                let mut publish = record.publish.clone();
                publish["deliveryRecord"] = json!(record);
                sink.workspace_published(agent, &publish);
            }
        }
        complete
    }

    fn notify_held(&self, instance: &str, held: &HeldPublish, publish: &Value) {
        for (record_id, agent_id, sink) in &held.agents {
            self.record_publish(
                record_id,
                agent_id,
                sink.as_ref(),
                publish,
                self.delivery_cleanup(instance, !publish["held"].as_bool().unwrap_or(false)),
            );
        }
    }

    fn record_cleanup(&self, instance: &str, state: CleanupState, lost: bool) -> bool {
        let Some(remote) = self.remote.as_ref() else {
            return true;
        };
        let Some(store) = remote.deliveries.get() else {
            return true;
        };
        let sinks = remote
            .instances
            .lock()
            .get(instance)
            .map(|entry| entry.delivery_sinks.clone())
            .unwrap_or_default();
        match store.cleanup(&remote.provider_id, instance, state, lost) {
            Ok(records) => {
                for record in records {
                    if let Some((_, agent_id, sink)) =
                        sinks.iter().find(|(id, _, _)| id == &record.id)
                    {
                        let mut publish = record.publish.clone();
                        publish["deliveryRecord"] = json!(record);
                        sink.workspace_published(agent_id, &publish);
                    }
                }
                true
            }
            Err(error) => {
                log::error!("persisting cleanup of sandbox {instance} failed: {error}");
                for (record_id, agent_id, sink) in sinks {
                    sink.workspace_published(&agent_id, &json!({"pushed":false,"code":"sandbox_delivery_store_failed","deliveryRecordId":record_id,"deliveryRecordError":{"code":"sandbox_delivery_store_failed","message":error}}));
                }
                false
            }
        }
    }

    /// Destroy an instance and forget it, releasing its slot, proxy and
    /// bridge. Idempotent. When the provider refuses, the instance stays
    /// tracked with its slot held (it may still be running and billed) and
    /// the sweep retries with backoff; the provider's own TTL is the last
    /// bound. Returns whether it is gone.
    async fn destroy_instance(&self, instance: &str) -> bool {
        if !self.flush_pending_deliveries() {
            if let Some(remote) = self.remote.as_ref() {
                if let Some(entry) = remote.instances.lock().get_mut(instance) {
                    entry.destroy_retry = Some(DestroyRetry::after(1));
                }
            }
            return false;
        }
        let Err(error) = remove_owned(&self.container, instance).await else {
            if !self.record_cleanup(instance, CleanupState::Destroyed, true) {
                if let Some(remote) = self.remote.as_ref() {
                    if let Some(entry) = remote.instances.lock().get_mut(instance) {
                        entry.destroy_retry = Some(DestroyRetry::after(1));
                        entry.workspace = None;
                        entry.held = None;
                    }
                }
                return false;
            }
            if let Some(remote) = self.remote.as_ref() {
                if remote.provisioner.prewarm_secs().is_some() {
                    remote.standby.refresh_pressure(remote).await;
                }
                let released = remote.instances.lock().remove(instance).is_some();
                if released && remote.provisioner.prewarm_secs().is_some() {
                    remote.standby.capacity_released();
                }
            }
            return true;
        };
        let Some(remote) = self.remote.as_ref() else {
            log::warn!("remote instance {instance} could not be destroyed: {error}");
            return false;
        };
        self.record_cleanup(instance, CleanupState::DestroyRetrying, false);
        let mut instances = remote.instances.lock();
        match instances.get_mut(instance) {
            Some(entry) => {
                let attempts = entry.destroy_retry.as_ref().map_or(0, |retry| retry.attempts) + 1;
                let retry = DestroyRetry::after(attempts);
                log::warn!(
                    "remote instance {instance} could not be destroyed (attempt {attempts}): {error}; retrying in {}s",
                    retry.next_at.saturating_duration_since(tokio::time::Instant::now()).as_secs()
                );
                entry.destroy_retry = Some(retry);
                // Nothing may use an instance that is being removed.
                entry.workspace = None;
                entry.held = None;
            }
            None => {
                log::warn!(
                    "remote instance {instance} could not be destroyed: {error}; left to its TTL and the next reap"
                );
            }
        }
        false
    }

    async fn probe_remote(
        &self,
        admitted: &AdmittedSandbox,
        instance: &str,
        user: &UserSpec,
    ) -> Result<ProbeReport, SandboxSpawnError> {
        let image_digest = admitted
            .spec
            .image
            .registry_image()
            .map(|image| image.digest)
            .expect("a remote spawn runs a registry image");
        let bundle = admitted.admission.bundle.image();
        if let Some(entry) = self.admission.cached_probe(&image_digest, &bundle.digest) {
            if let Some(report) = cached_report(&entry, user, false, None) {
                return refuse_probe(&report).map_or(Ok(report), Err);
            }
        }
        let command = vec![
            format!("{INJECTION_ROOT}/bin/cognia-sandboxd"),
            "probe".to_string(),
            "--root".to_string(),
            "/".to_string(),
            "--bundle".to_string(),
            INJECTION_ROOT.to_string(),
            "--workspace".to_string(),
            WORKSPACE_TARGET.to_string(),
            "--out".to_string(),
            "-".to_string(),
            "--user".to_string(),
            user.to_string(),
        ];
        let output = self
            .exec_collect(instance, command, Vec::new(), PROBE_TIMEOUT)
            .await
            .map_err(|error| fault("sandbox_container_start_failed", error))?;
        let label = admitted.spec.image.identity();
        let report = interpret_probe(
            &Completed {
                stdout: output.stdout,
                stderr: output.stderr,
                code: output.code,
            },
            &label,
        )?;
        if !report
            .problems
            .iter()
            .any(|problem| problem.code == ProbeCode::WorkspaceNotWritable)
        {
            self.admission.record_probe(
                &image_digest,
                &bundle.digest,
                &cache_entry(user, false, None, &report),
            );
        }
        refuse_probe(&report).map_or(Ok(report), Err)
    }

    /// Start the git proxy and its bridge for an instance, unless a live one
    /// is already there. Returns the link.
    async fn ensure_workspace_link(
        &self,
        instance: &str,
        source: &RemoteWorkspaceSource,
        user: &UserSpec,
    ) -> Result<Arc<WorkspaceLink>, SandboxSpawnError> {
        let remote = self.remote.as_ref().expect("a remote driver");
        if let Some(link) = remote.workspace(instance) {
            if link.alive() && link.source == *source {
                return Ok(link);
            }
        }
        let upstream = url::Url::parse(&source.remote_url)
            .map_err(|_| refused("sandbox_workspace_remote_invalid", "the workspace remote is not a URL"))?;
        // The brain's token when it sent one, else the Host's own helpers.
        let credential = match source.credential.clone() {
            Some(credential) => Some(credential),
            None => crate::git_proxy::host_credential(&upstream).await,
        };
        let proxy = GitProxy::start(GitProxyConfig {
            upstream,
            credential,
            branch: source.branch.clone(),
        })
        .await
        .map_err(|error| refused("sandbox_workspace_remote_invalid", error))?;
        let permit = self
            .port_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| fault("sandbox_service_unavailable", "Sandbox bridge limit reached"))?;
        let running = tokio::time::timeout(
            Duration::from_secs(10),
            self.api.exec_runtime(RunnerExecSpec {
                workspace_env: BTreeMap::new(),
                container_id: instance.to_string(),
                command: vec![
                    format!("{INJECTION_ROOT}/bin/cognia-sandboxd"),
                    "bridge-service".into(),
                    "--listen-port".into(),
                    GIT_PROXY_SANDBOX_PORT.to_string(),
                ],
                env: Vec::new(),
                working_dir: "/".into(),
            }),
        )
        .await
        .map_err(|_| fault("sandbox_service_unavailable", "the workspace bridge did not start"))?
        .map_err(|error| fault("sandbox_service_unavailable", error))?;
        // Claim the generation before the pump can tick, so the guard of
        // this bridge is current from its first check and every older one
        // is not.
        let generation = {
            let mut instances = remote.instances.lock();
            let Some(entry) = instances.get_mut(instance) else {
                return Err(fault(
                    "sandbox_persistent_runtime_failed",
                    "the instance was released while its workspace was being linked",
                ));
            };
            entry.link_generation += 1;
            entry.workspace = None;
            // The same workspace keeps the commit it was cloned at.
            let base_commit = entry
                .checkout
                .take()
                .filter(|checkout| checkout.source == *source)
                .and_then(|checkout| checkout.base_commit);
            entry.checkout = Some(Checkout {
                source: source.clone(),
                user: user.clone(),
                base_commit,
            });
            entry.link_generation
        };
        let (stop, stopped) = tokio::sync::watch::channel(false);
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let guard: Arc<dyn BridgeGuard> = Arc::new(InstanceBridgeGuard {
            backend: self.own.clone(),
            instance: instance.to_string(),
            generation,
        });
        let bridge = tokio::spawn(pump_bridge(
            running,
            BridgeTarget {
                port: proxy.port(),
                listen_port: Some(GIT_PROXY_SANDBOX_PORT),
            },
            stopped,
            ready_tx,
            guard,
            permit,
        ));
        let link = Arc::new(WorkspaceLink {
            source: source.clone(),
            _proxy: proxy,
            stop,
            bridge,
        });
        if let Some(entry) = remote.instances.lock().get_mut(instance) {
            if entry.link_generation == generation {
                entry.workspace = Some(Arc::clone(&link));
            }
        }
        match tokio::time::timeout(Duration::from_secs(8), ready_rx).await {
            Ok(Ok(_)) => Ok(link),
            _ => {
                if let Some(entry) = remote.instances.lock().get_mut(instance) {
                    if entry.link_generation == generation {
                        entry.workspace = None;
                    }
                }
                Err(fault(
                    "sandbox_service_unavailable",
                    "the workspace bridge did not become ready",
                ))
            }
        }
    }

    /// Clone the workspace into `/workspace` as the agent's user and put it on
    /// the task's branch.
    async fn clone_workspace(
        &self,
        instance: &str,
        source: &RemoteWorkspaceSource,
        user: &UserSpec,
    ) -> Result<(), SandboxSpawnError> {
        // Held so the proxy stays up for the clone.
        let _link = self
            .ensure_workspace_link(instance, source, user)
            .await?;
        let env = git_runtime_env()?;
        // Only the clone itself: the branch and HEAD reads after it are local
        // and fast. A clone that outlives `CLONE_TIMEOUT` is not left running:
        // the error drops the caller's armed `InstanceTeardown`, and destroying
        // the fresh instance stops everything in it.
        let mut perf = cognia_instrument::guard("sandbox.clone");
        let clone = self
            .exec_collect(
                instance,
                git_invocation(
                    user,
                    &[
                        "clone",
                        "--filter=blob:none",
                        "--origin",
                        "origin",
                        "--branch",
                        &source.base_ref,
                        &proxy_url(),
                        WORKSPACE_TARGET,
                    ],
                ),
                env.clone(),
                CLONE_TIMEOUT,
            )
            .await
            .map_err(|error| {
                perf.fail();
                fault("sandbox_workspace_clone_failed", error)
            })?;
        if !clone.succeeded() {
            perf.fail();
            return Err(refused(
                "sandbox_workspace_clone_failed",
                format!("cloning {} failed: {}", source.remote_url, clone.tail()),
            ));
        }
        drop(perf);
        let checkout = self
            .exec_collect(
                instance,
                git_invocation(
                    user,
                    &["-C", WORKSPACE_TARGET, "checkout", "-B", &source.branch],
                ),
                env.clone(),
                GIT_TIMEOUT,
            )
            .await
            .map_err(|error| fault("sandbox_workspace_clone_failed", error))?;
        if !checkout.succeeded() {
            return Err(refused(
                "sandbox_workspace_clone_failed",
                format!("creating branch {} failed: {}", source.branch, checkout.tail()),
            ));
        }
        let head = self
            .exec_collect(
                instance,
                git_invocation(user, &["-C", WORKSPACE_TARGET, "rev-parse", "HEAD"]),
                env,
                GIT_TIMEOUT,
            )
            .await
            .map_err(|error| fault("sandbox_workspace_clone_failed", error))?;
        let base = String::from_utf8_lossy(&head.stdout).trim().to_string();
        if !head.succeeded() || base.is_empty() {
            return Err(refused(
                "sandbox_workspace_clone_failed",
                format!("reading the cloned commit failed: {}", head.tail()),
            ));
        }
        if let Some(remote) = self.remote.as_ref() {
            if let Some(checkout) = remote
                .instances
                .lock()
                .get_mut(instance)
                .and_then(|entry| entry.checkout.as_mut())
            {
                checkout.base_commit = Some(base);
            }
        }
        Ok(())
    }

    /// Wait until the instance's supervisor has run its lifecycle hooks.
    async fn await_supervisor(
        &self,
        instance: &str,
        key: &str,
        lifecycle_timeout_ms: u64,
    ) -> Result<(), SandboxSpawnError> {
        let deadline = tokio::time::Instant::now()
            + Duration::from_millis(
                lifecycle_timeout_ms
                    .saturating_mul(4)
                    .saturating_add(30_000),
            );
        // Most supervisors need only the socket bind. Add one early check
        // while keeping the half-second cadence for long lifecycle hooks.
        let mut early = [100, 400].into_iter();
        let ready = async {
            loop {
                if let Ok(body) = super::persistent::control(
                    &self.api,
                    exec_spec(instance, &["health", "--socket", SOCKET]),
                )
                .await
                {
                    if serde_json::from_slice::<Value>(&body)
                        .ok()
                        .is_some_and(|state| runtime_ready(&state, key))
                    {
                        return Ok(());
                    }
                }
                match self.api.inspect_runtime(instance).await {
                    Ok(Some(state)) if state.running => {}
                    Ok(_) => return Err(fault(
                        "sandbox_persistent_runtime_failed",
                        "the remote instance stopped before its lifecycle preparation completed",
                    )),
                    Err(error) => return Err(fault("sandbox_provider_unreachable", error)),
                }
                tokio::time::sleep(Duration::from_millis(early.next().unwrap_or(500))).await;
            }
        };
        tokio::time::timeout_at(deadline, ready)
            .await
            .map_err(|_| {
                fault(
                    "sandbox_persistent_runtime_failed",
                    "the remote instance's supervisor did not become ready",
                )
            })?
    }

    /// Commit the workspace, then push it to the task's branch through the
    /// proxy. The commit comes before the link is re-established so a link
    /// that cannot come back still leaves the work committed for
    /// [`Self::preserve_workspace`] to export.
    async fn publish_workspace(&self, instance: &str) -> Value {
        let Some(remote) = self.remote.as_ref() else {
            return json!({ "pushed": false, "code": "sandbox_workspace_unavailable" });
        };
        let Some(checkout) = remote.checkout(instance) else {
            return json!({ "pushed": false, "code": "sandbox_workspace_unavailable" });
        };
        let branch = checkout.source.branch.clone();
        let env = match git_runtime_env() {
            Ok(env) => env,
            Err(error) => {
                return json!({ "branch": branch, "pushed": false, "code": error.code, "message": error.message })
            }
        };
        let git = |args: Vec<String>| {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            git_invocation(&checkout.user, &args)
        };
        let run = |command: Vec<String>| self.exec_collect(instance, command, env.clone(), GIT_TIMEOUT);
        let failed = |code: &str, detail: String| {
            json!({ "branch": branch, "pushed": false, "code": code, "message": detail })
        };

        let status = match run(git(vec![
            "-C".into(),
            WORKSPACE_TARGET.into(),
            "status".into(),
            "--porcelain".into(),
        ]))
        .await
        {
            Ok(output) if output.succeeded() => output,
            Ok(output) => return failed("sandbox_workspace_publish_failed", output.tail()),
            Err(error) => return failed("sandbox_workspace_publish_failed", error),
        };
        if !status.stdout.iter().all(u8::is_ascii_whitespace) {
            for args in [
                vec!["-C".to_string(), WORKSPACE_TARGET.into(), "add".into(), "-A".into()],
                vec![
                    "-C".to_string(),
                    WORKSPACE_TARGET.into(),
                    "-c".into(),
                    "user.name=Cognia Agent".into(),
                    "-c".into(),
                    "user.email=agent@cognia.invalid".into(),
                    "commit".into(),
                    "--no-verify".into(),
                    "-m".into(),
                    "Cognia agent changes".into(),
                ],
            ] {
                match run(git(args)).await {
                    Ok(output) if output.succeeded() => {}
                    Ok(output) => return failed("sandbox_workspace_publish_failed", output.tail()),
                    Err(error) => return failed("sandbox_workspace_publish_failed", error),
                }
            }
        }
        let head = match run(git(vec![
            "-C".into(),
            WORKSPACE_TARGET.into(),
            "rev-parse".into(),
            "HEAD".into(),
        ]))
        .await
        {
            Ok(output) if output.succeeded() => String::from_utf8_lossy(&output.stdout).trim().to_string(),
            Ok(output) => return failed("sandbox_workspace_publish_failed", output.tail()),
            Err(error) => return failed("sandbox_workspace_publish_failed", error),
        };
        if checkout.base_commit.as_deref() == Some(head.as_str()) {
            return json!({ "branch": branch, "pushed": false, "code": "nothing_to_publish", "commit": head });
        }
        if let Err(error) = self
            .ensure_workspace_link(instance, &checkout.source, &checkout.user)
            .await
        {
            return json!({ "branch": branch, "pushed": false, "commit": head, "code": error.code, "message": error.message });
        }
        let refspec = format!("HEAD:refs/heads/{branch}");
        match run(git(vec![
            "-C".into(),
            WORKSPACE_TARGET.into(),
            "push".into(),
            "--no-verify".into(),
            proxy_url(),
            refspec,
        ]))
        .await
        {
            Ok(output) if output.succeeded() => {
                json!({ "branch": branch, "pushed": true, "commit": head })
            }
            Ok(output) => {
                json!({ "branch": branch, "pushed": false, "commit": head, "code": "sandbox_workspace_push_refused", "message": output.tail() })
            }
            Err(error) => {
                json!({ "branch": branch, "pushed": false, "commit": head, "code": "sandbox_workspace_publish_failed", "message": error })
            }
        }
    }

    /// Keep an undelivered workspace on the Host: a git bundle of every
    /// commit not on the remote, in [`RECOVERY_DIR`], beside a manifest of
    /// where it came from. Returns `publish` with a `recovery` object: its
    /// `bundle` path when exported, `code: "nothing_to_preserve"` when every
    /// commit is already on the remote, else the failure.
    async fn preserve_workspace(&self, instance: &str, agent_id: &str, mut publish: Value) -> Value {
        let recovery = self.export_workspace(instance, agent_id, &publish).await;
        publish["recovery"] = match recovery {
            Ok(recovery) => recovery,
            Err((code, message)) => json!({ "code": code, "message": message }),
        };
        publish
    }

    async fn export_workspace(
        &self,
        instance: &str,
        agent_id: &str,
        publish: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let failed = |message: String| ("sandbox_workspace_recovery_failed", message);
        let remote = self.remote.as_ref().ok_or_else(|| failed("not a remote driver".into()))?;
        let Some(dir) = remote.recovery_dir.get() else {
            return Err((
                "sandbox_workspace_recovery_unavailable",
                "this Host keeps no recovery directory".into(),
            ));
        };
        let checkout = remote
            .checkout(instance)
            .ok_or_else(|| failed("the workspace is no longer known".into()))?;
        let env = git_runtime_env().map_err(|error| failed(error.message))?;
        let git = |args: &[&str]| git_invocation(&checkout.user, args);

        // A bundle holds commits only: changes the publish could not commit
        // are not preserved by one, so they are not "nothing to preserve".
        let status = self
            .exec_collect(
                instance,
                git(&["-C", WORKSPACE_TARGET, "status", "--porcelain"]),
                env.clone(),
                GIT_TIMEOUT,
            )
            .await
            .map_err(failed)?;
        if !status.succeeded() {
            return Err(failed(status.tail()));
        }
        if !status.stdout.iter().all(u8::is_ascii_whitespace) {
            return Err(failed("the workspace has changes that could not be committed".into()));
        }

        // Everything not on a remote-tracking ref of the clone: the agent's
        // own commits, whether or not this process saw the clone.
        let count = self
            .exec_collect(
                instance,
                git(&["-C", WORKSPACE_TARGET, "rev-list", "--count", "HEAD", "--not", "--remotes"]),
                env.clone(),
                GIT_TIMEOUT,
            )
            .await
            .map_err(failed)?;
        if !count.succeeded() {
            return Err(failed(count.tail()));
        }
        let commits: u64 = String::from_utf8_lossy(&count.stdout)
            .trim()
            .parse()
            .map_err(|_| failed("git did not report a commit count".into()))?;
        if commits == 0 {
            return Ok(json!({ "code": "nothing_to_preserve" }));
        }
        let head = self
            .exec_collect(
                instance,
                git(&["-C", WORKSPACE_TARGET, "rev-parse", "HEAD"]),
                env.clone(),
                GIT_TIMEOUT,
            )
            .await
            .map_err(failed)?;
        if !head.succeeded() {
            return Err(failed("git could not resolve the workspace commit".into()));
        }
        let head = String::from_utf8_lossy(&head.stdout).trim().to_string();
        if !matches!(head.len(), 40 | 64) || !head.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(failed("git did not report the workspace commit".into()));
        }

        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|error| failed(error.to_string()))?;
        let stem = format!(
            "{}-{}-{}",
            file_component(agent_id),
            &head[..12],
            unix_now()
        );
        let bundle = dir.join(format!("{stem}.bundle"));
        let partial = dir.join(format!("{stem}.bundle.partial"));
        let bytes = self
            .exec_to_file(
                instance,
                git(&["-C", WORKSPACE_TARGET, "bundle", "create", "-", "HEAD", "--not", "--remotes"]),
                env,
                &partial,
            )
            .await;
        let bytes = match bytes {
            Ok(bytes) => bytes,
            Err(error) => {
                let _ = tokio::fs::remove_file(&partial).await;
                return Err(match error {
                    ExportError::TooLarge(message) => ("sandbox_workspace_recovery_too_large", message),
                    ExportError::Failed(message) => failed(message),
                });
            }
        };
        if let Err(error) = tokio::fs::rename(&partial, &bundle).await {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(failed(error.to_string()));
        }
        let branch = checkout.source.branch.as_str();
        let manifest = json!({
            "agentId": agent_id,
            "provider": remote.provider_id,
            "instance": instance,
            "remoteUrl": checkout.source.remote_url,
            "baseRef": checkout.source.base_ref,
            "branch": branch,
            "baseCommit": checkout.base_commit,
            "commit": head,
            "commits": commits,
            "bytes": bytes,
            "publish": { "code": publish["code"], "message": publish["message"] },
            "createdAt": unix_now(),
            "restore": format!("git fetch {} HEAD:{branch}", bundle.display()),
        });
        let manifest_path = dir.join(format!("{stem}.json"));
        let written = match serde_json::to_vec_pretty(&manifest) {
            Ok(body) => tokio::fs::write(&manifest_path, body)
                .await
                .map_err(|error| error.to_string()),
            Err(error) => Err(error.to_string()),
        };
        if let Err(error) = written {
            // The bundle is the work; a missing manifest only loses context.
            log::warn!("writing {} failed: {error}", manifest_path.display());
        }
        log::warn!(
            "the workspace of {agent_id} could not be pushed; {commits} commit(s) kept in {}",
            bundle.display()
        );
        Ok(json!({
            "bundle": bundle.to_string_lossy(),
            "commit": head,
            "commits": commits,
            "bytes": bytes,
        }))
    }

    /// Run one command in an instance and stream its stdout into `path`, at
    /// most [`MAX_RECOVERY_BUNDLE`] bytes. Returns how many were written.
    async fn exec_to_file(
        &self,
        instance: &str,
        command: Vec<String>,
        env: Vec<String>,
        path: &Path,
    ) -> Result<u64, ExportError> {
        use tokio::io::AsyncWriteExt;
        let io = |error: std::io::Error| ExportError::Failed(error.to_string());
        tokio::time::timeout(BUNDLE_TIMEOUT, async {
            let mut file = tokio::fs::File::create(path).await.map_err(io)?;
            let mut running = self
                .api
                .exec_runtime(RunnerExecSpec {
                    workspace_env: BTreeMap::new(),
                    container_id: instance.to_string(),
                    command,
                    env,
                    working_dir: "/".to_string(),
                })
                .await
                .map_err(ExportError::Failed)?;
            drop(running.stdin);
            let mut written: u64 = 0;
            let mut stderr = Vec::new();
            while let Some(event) = running.events.recv().await {
                match event {
                    RunnerEvent::Stdout(bytes) => {
                        written += bytes.len() as u64;
                        if written > MAX_RECOVERY_BUNDLE {
                            return Err(ExportError::TooLarge(format!(
                                "the bundle is larger than {} MiB",
                                MAX_RECOVERY_BUNDLE / (1024 * 1024)
                            )));
                        }
                        file.write_all(&bytes).await.map_err(io)?;
                    }
                    RunnerEvent::Stderr(bytes) => extend_capped(&mut stderr, &bytes),
                    RunnerEvent::Exited { code: Some(0) } => {
                        file.sync_all().await.map_err(io)?;
                        return if written == 0 {
                            Err(ExportError::Failed("git wrote an empty bundle".to_string()))
                        } else {
                            Ok(written)
                        };
                    }
                    RunnerEvent::Exited { code } => {
                        let output = ExecOutput { stdout: Vec::new(), stderr, code };
                        return Err(ExportError::Failed(format!(
                            "git bundle exited with {code:?}: {}",
                            output.tail()
                        )));
                    }
                }
            }
            Err(ExportError::Failed(
                "the bundle stream ended without an exit".to_string(),
            ))
        })
        .await
        .map_err(|_| ExportError::Failed("exporting the bundle timed out".to_string()))?
    }

    /// Publish, and when that does not deliver, preserve. Returns the report
    /// and whether the work is safe: delivered, exported, or nothing new.
    /// Deliveries into one workspace run one at a time.
    async fn deliver_workspace(&self, instance: &str, agent_id: &str, export: bool) -> (Value, bool) {
        let delivery = self.remote.as_ref().and_then(|remote| {
            remote
                .instances
                .lock()
                .get(instance)
                .map(|entry| Arc::clone(&entry.delivery))
        });
        let _turn = match delivery.as_ref() {
            Some(delivery) => Some(delivery.lock().await),
            None => None,
        };
        let publish = self.publish_workspace(instance).await;
        if delivered(&publish) {
            return (publish, true);
        }
        if !export {
            let mut publish = publish;
            publish["recovery"] = json!({
                "code": "sandbox_workspace_recovery_too_large",
                "message": "an earlier export was over the size limit",
            });
            return (publish, false);
        }
        let publish = self.preserve_workspace(instance, agent_id, publish).await;
        let safe = preserved(&publish) || publish["recovery"]["code"] == "nothing_to_preserve";
        (publish, safe)
    }

    /// A session ended: publish, then destroy an ephemeral instance or mark a
    /// persistent one idle. Work that was neither pushed nor exported holds
    /// the instance, past its idle limit, while the sweep retries.
    async fn finish_remote_session(
        &self,
        instance: &str,
        delivery_id: &str,
        agent_id: &str,
        sink: &Arc<dyn ExternalAgentEventSink>,
    ) {
        let Some(remote) = self.remote.as_ref() else {
            return;
        };
        let tracked = remote.instances.lock().contains_key(instance);
        let mut outcome = None;
        if tracked {
            let (mut publish, safe) = self.deliver_workspace(instance, agent_id, true).await;
            if !safe {
                // Kept on the instance until it is delivered or the deadline
                // passes; the UI says so.
                publish["held"] = json!(true);
            }
            self.record_publish(
                delivery_id,
                agent_id,
                Some(sink),
                &publish,
                self.delivery_cleanup(instance, safe),
            );
            outcome = Some((publish, safe));
        } else {
            self.record_publish(
                delivery_id,
                agent_id,
                Some(sink),
                &json!({"pushed":false,"discarded":true,"code":"sandbox_workspace_instance_lost"}),
                CleanupState::Destroyed,
            );
        }
        let (destroy, earlier) = {
            let mut instances = remote.instances.lock();
            match instances.get_mut(instance) {
                Some(entry) => {
                    entry.sessions.remove(agent_id);
                    if entry.sessions.is_empty() {
                        entry.idle_since = Some(tokio::time::Instant::now());
                    }
                    // Earlier sessions whose work was held here: this
                    // delivery carried it too.
                    let mut agents = match outcome {
                        Some(_) => entry.held.take().map(|held| held.agents).unwrap_or_default(),
                        None => Vec::new(),
                    };
                    agents.retain(|(id, _, _)| id != delivery_id);
                    let mut earlier = None;
                    match outcome.as_ref() {
                        Some((publish, false)) => {
                            agents.push((
                                delivery_id.to_string(),
                                agent_id.to_string(),
                                Some(Arc::clone(sink)),
                            ));
                            entry.held = Some(HeldPublish {
                                agents,
                                next_at: tokio::time::Instant::now() + PUBLISH_RETRY_INTERVAL,
                                in_flight: false,
                                export_too_large: publish["recovery"]["code"]
                                    == "sandbox_workspace_recovery_too_large",
                            });
                        }
                        Some((_, true)) => earlier = Some(agents),
                        None => {}
                    }
                    (!entry.persistent && entry.held.is_none(), earlier)
                }
                None => (false, None),
            }
        };
        if let (Some(agents), Some((publish, _))) = (earlier, outcome.as_ref()) {
            for (record_id, id, sink) in agents {
                self.record_publish(
                    &record_id,
                    &id,
                    sink.as_ref(),
                    publish,
                    self.delivery_cleanup(instance, true),
                );
            }
        }
        if destroy {
            self.destroy_instance(instance).await;
        }
    }

    /// Retry delivering a held instance's workspace. Once it is safe, an
    /// ephemeral instance is destroyed and a persistent one goes back to its
    /// idle limit.
    async fn retry_held_publish(&self, instance: &str) {
        let Some(remote) = self.remote.as_ref() else {
            return;
        };
        let Some((agent_id, export)) = remote
            .instances
            .lock()
            .get(instance)
            .and_then(|entry| entry.held.as_ref())
            .map(|held| (held.latest_agent(), !held.export_too_large))
        else {
            return;
        };
        let (publish, safe) = self.deliver_workspace(instance, &agent_id, export).await;
        let (destroy, delivered_to) = {
            let mut instances = remote.instances.lock();
            let Some(entry) = instances.get_mut(instance) else {
                return;
            };
            let mut delivered_to = None;
            if safe {
                delivered_to = entry.held.take();
                entry.idle_since = entry
                    .sessions
                    .is_empty()
                    .then(tokio::time::Instant::now);
            } else if let Some(held) = entry.held.as_mut() {
                held.next_at = tokio::time::Instant::now() + PUBLISH_RETRY_INTERVAL;
                held.in_flight = false;
                held.export_too_large |=
                    publish["recovery"]["code"] == "sandbox_workspace_recovery_too_large";
            }
            (safe && !entry.persistent && entry.sessions.is_empty(), delivered_to)
        };
        if let Some(held) = delivered_to {
            self.notify_held(instance, &held, &publish);
            if destroy {
                self.destroy_instance(instance).await;
            }
        } else {
            log::warn!(
                "the workspace of {agent_id} is still undelivered ({}); retrying",
                publish["code"]
            );
        }
    }

    /// Destroy instances past their deadline and persistent ones idle too
    /// long, retry destroys the provider refused, and retry delivering held
    /// workspaces. Deliveries run off the sweep: a push or an export can take
    /// minutes, and the other instances' deadlines must not wait for it.
    pub(super) async fn sweep_remote_instances(&self) {
        let Some(remote) = self.remote.as_ref() else {
            return;
        };
        let deliveries_flushed = self.flush_pending_deliveries();
        self.reap_standby(None);
        let now = tokio::time::Instant::now();
        let mut stop_sessions = Vec::new();
        let mut destroy = Vec::new();
        let mut retry_publish = Vec::new();
        let mut held_at_deadline = Vec::new();
        let mut overrun = Vec::new();
        // A person's queue ends no later than an idle limit does, so the
        // workspaces idle the longest make room for the people waiting.
        let waiting = remote.ledger.view().waiting_person;
        {
            let mut instances = remote.instances.lock();
            let mut idle: Vec<_> = instances
                .iter()
                .filter_map(|(id, entry)| Some((entry.reclaimable_since()?, id.clone())))
                .collect();
            idle.sort_unstable();
            idle.truncate(waiting);
            for (id, entry) in instances.iter_mut() {
                if let Some(retry) = entry.destroy_retry.as_ref() {
                    if now >= retry.next_at {
                        destroy.push(id.clone());
                    }
                    continue;
                }
                if entry.held.as_ref().is_some_and(|held| held.in_flight) {
                    if now < entry.deadline + DEADLINE_GRACE {
                        continue;
                    }
                    // A delivery still running past the deadline's grace: the
                    // provider's TTL has ended the instance or is about to.
                    if let Some(held) = entry.held.take() {
                        overrun.push((id.clone(), held));
                    }
                    entry.reclaiming = true;
                    destroy.push(id.clone());
                    continue;
                }
                if now >= entry.deadline {
                    match entry.stopping_since {
                        None if !entry.sessions.is_empty() => {
                            entry.stopping_since = Some(now);
                            stop_sessions.extend(entry.sessions.iter().cloned());
                        }
                        Some(since) if now < since + DEADLINE_GRACE => {}
                        // A spawn is still attaching: its session is stopped
                        // on a later sweep, or its failure drops the claim.
                        _ if !entry.claims.is_empty() => {}
                        _ => match entry.held.as_mut() {
                            Some(held) => {
                                held.in_flight = true;
                                held_at_deadline.push(id.clone());
                            }
                            None => {
                                entry.reclaiming = true;
                                destroy.push(id.clone());
                            }
                        },
                    }
                } else if let Some(held) = entry.held.as_mut() {
                    if entry.sessions.is_empty() && now >= held.next_at {
                        held.in_flight = true;
                        retry_publish.push(id.clone());
                    }
                } else if entry.reclaimable_since().is_some_and(|since| {
                    now >= since + remote.limits.idle_timeout
                        || idle.iter().any(|(_, yielding)| yielding == id)
                }) {
                    entry.reclaiming = true;
                    destroy.push(id.clone());
                }
            }
        }
        for agent in stop_sessions {
            if let Err(error) = self.runners.kill(&agent).await {
                log::warn!("stopping agent {agent} at its sandbox deadline failed: {error}");
            }
        }
        for (instance, held) in overrun {
            log::warn!("a delivery from instance {instance} outran its deadline; discarding it");
            self.notify_held(&instance, &held, &json!({
                "pushed": false,
                "code": "sandbox_workspace_deadline",
                "message": "the sandbox reached its deadline while its work was being delivered",
                "discarded": true,
            }));
        }
        for instance in retry_publish {
            let backend = self.own.clone();
            tokio::spawn(async move {
                if let Some(backend) = backend.upgrade() {
                    backend.retry_held_publish(&instance).await;
                }
            });
        }
        for instance in held_at_deadline {
            let backend = self.own.clone();
            tokio::spawn(async move {
                if let Some(backend) = backend.upgrade() {
                    backend.last_delivery(&instance).await;
                    log::info!("destroying held instance {instance} at its deadline");
                    backend.destroy_instance(&instance).await;
                }
            });
        }
        for instance in destroy {
            log::info!(
                "destroying {} instance {instance} (deadline, idle limit or a retried removal)",
                remote.provisioner.kind()
            );
            self.destroy_instance(&instance).await;
        }
        if let Some(cap) = remote.provisioner.max_hot_idle() {
            let caps = remote.provisioner.snapshot_capabilities();
            if deliveries_flushed && caps.pause_resume && caps.memory_resume {
                self.pause_idle_overflow(remote, cap as usize).await;
            }
        }
    }

    /// One bounded batch per sweep. Keep the original idle clock, deadline
    /// and capacity lease until removal is confirmed. The preparation lock
    /// serializes the provider call with every attachment of the same key.
    async fn pause_idle_overflow(&self, remote: &RemoteParts, cap: usize) {
        let mut idle = remote
            .instances
            .lock()
            .iter()
            .filter_map(|(id, entry)| {
                let (since, key) = entry.idle_candidate()?;
                Some((since, id.clone(), key.to_string()))
            })
            .collect::<Vec<_>>();
        let overflow = idle.len().saturating_sub(cap);
        if overflow == 0 {
            return;
        }
        idle.sort_unstable();
        let budget = tokio::time::Instant::now() + Duration::from_secs(2);
        for (since, id, key) in idle.into_iter().take(overflow) {
            if tokio::time::Instant::now() >= budget {
                break;
            }
            let Ok(batch) = self.stage_lock("idle-memory-pause").try_lock_owned() else {
                break;
            };
            let Ok(guard) = self.stage_lock(&format!("remote:{key}")).try_lock_owned() else {
                continue;
            };
            let Some(backend) = self.own.upgrade() else {
                break;
            };
            // Cancellation of a sweep must not let a spawn run alongside
            // an already submitted pause. The task owns the lock and budget.
            let task = tokio::spawn(async move {
                let _guards = (batch, guard);
                let pause = backend.pause_idle_instance(&id, &key, since);
                match tokio::time::timeout(IDLE_PAUSE_TIMEOUT, pause).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => log::warn!("idle pause of {id} failed: {error}"),
                    Err(_) => log::warn!("idle pause of {id} exceeded the provider timeout"),
                }
            });
            // Slow snapshots finish in the background. Subsequent sweeps
            // can still enforce deadlines, without starting another pause.
            match tokio::time::timeout_at(budget, task).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => log::warn!("idle pause task failed: {error}"),
                Err(_) => break,
            }
        }
    }

    async fn pause_idle_instance(
        &self,
        id: &str,
        key: &str,
        since: tokio::time::Instant,
    ) -> Result<(), String> {
        let remote = self.remote.as_ref().expect("a remote driver");
        let idle_deadline = since + remote.limits.idle_timeout;
        let (_delivery, deadline) = {
            let instances = remote.instances.lock();
            let Some(entry) = instances.get(id) else {
                return Ok(());
            };
            let Ok(delivery) = entry.delivery.clone().try_lock_owned() else {
                return Ok(());
            };
            if entry.idle_candidate() != Some((since, key))
                || entry.deadline.min(idle_deadline)
                    <= tokio::time::Instant::now() + IDLE_PAUSE_TIMEOUT
            {
                return Ok(());
            }
            (delivery, entry.deadline)
        };
        let Some(state) = self.api.inspect_runtime(id).await? else {
            return Ok(());
        };
        if !state.running
            || !cognia_external_agent::container_backend::is_owned(&state.labels)
            || state.labels.get(DEPLOYMENT_LABEL) != Some(&self.config.deployment_id)
            || state.labels.get(PROVIDER_LABEL) != Some(&remote.provider_id)
            || state.labels.get(RUNTIME_KEY_LABEL).map(String::as_str) != Some(key)
            || state
                .labels
                .get(PERSISTENT_RUNTIME_LABEL)
                .map(String::as_str)
                != Some("1")
        {
            return Ok(());
        }
        let body =
            super::persistent::control(&self.api, exec_spec(id, &["health", "--socket", SOCKET]))
                .await?;
        let health: Value = serde_json::from_slice(&body).map_err(|error| error.to_string())?;
        if !runtime_ready(&health, key) || health["activeConnections"].as_u64() != Some(0) {
            return Ok(());
        }
        // Drain the credential bridge before capturing memory. Resume
        // creates a new proxy and a new bridge for this workspace.
        let link = {
            let mut instances = remote.instances.lock();
            let Some(entry) = instances.get_mut(id) else {
                return Ok(());
            };
            if entry.idle_candidate() != Some((since, key)) {
                return Ok(());
            }
            entry.link_generation += 1;
            entry.workspace.take().and_then(Arc::into_inner)
        };
        if let Some(mut link) = link {
            link.stop.send_replace(true);
            (&mut link.bridge)
                .await
                .map_err(|error| error.to_string())?;
        }
        let now = tokio::time::Instant::now();
        let paused = remote
            .provisioner
            .pause_idle(
                id,
                &state.labels,
                deadline.saturating_duration_since(now),
                idle_deadline.saturating_duration_since(now),
            )
            .await?;
        if let Some(entry) = remote.instances.lock().get_mut(id) {
            // A definitive refusal (e.g. missing bounded retention) is not
            // retried on every sweep. A transient error above stays eligible.
            entry.idle_snapshot_key = None;
        }
        if paused {
            log::info!("paused idle {} instance {id}", remote.provisioner.kind());
        }
        Ok(())
    }

    /// Before a held instance is destroyed at its deadline: one more attempt,
    /// and if the work is still undelivered, say it is being discarded. The
    /// hold stays (in flight) until the attempt returns, so no sweep destroys
    /// the instance under it.
    async fn last_delivery(&self, instance: &str) {
        let Some(remote) = self.remote.as_ref() else {
            return;
        };
        let Some((agent_id, export)) = remote
            .instances
            .lock()
            .get(instance)
            .and_then(|entry| entry.held.as_ref())
            .map(|held| (held.latest_agent(), !held.export_too_large))
        else {
            return;
        };
        let (mut publish, safe) = self.deliver_workspace(instance, &agent_id, export).await;
        let Some(held) = remote
            .instances
            .lock()
            .get_mut(instance)
            .and_then(|entry| entry.held.take())
        else {
            return;
        };
        if !safe {
            publish["discarded"] = json!(true);
            log::warn!(
                "the workspace of {agent_id} was never delivered; its instance {instance} reached its deadline"
            );
        }
        self.notify_held(instance, &held, &publish);
    }

    /// Every delivery this Host recorded, or none without a journal.
    fn delivery_history(&self) -> Result<Vec<TaskDeliveryRecord>, String> {
        self.remote
            .as_ref()
            .and_then(|remote| remote.deliveries.get())
            .map_or_else(|| Ok(Vec::new()), |store| store.list(None, None))
    }

    /// After a restart: track this deployment's persistent instances so their
    /// deadline and idle limits apply, destroying any the limits no longer
    /// leave room for.
    pub(super) async fn adopt_remote_instances(&self) -> Vec<String> {
        let Some(remote) = self.remote.as_ref() else {
            return Vec::new();
        };
        self.ensure_remote_reaper();
        // Desktop admits starts while this provider answers. Take the journal
        // snapshot first so an older listing cannot retire a newer delivery.
        let history = match self.delivery_history() {
            Ok(records) => records,
            Err(error) => {
                log::error!("reading sandbox history during reconciliation failed: {error}");
                return Vec::new();
            }
        };
        let owned = match self.api.list_owned().await {
            Ok(owned) => owned,
            Err(error) => {
                log::warn!("listing {} instances failed: {error}", remote.provisioner.kind());
                return Vec::new();
            }
        };
        // A provider list that succeeded is authoritative for instances already
        // deleted by its TTL (or by a previous Host after the last journal write).
        for record in &history {
            if record.provider_id == remote.provider_id
                && record.cleanup_state != CleanupState::Destroyed
                && !remote.instances.lock().contains_key(&record.instance_id)
                && !owned.iter().any(|item| item.id == record.instance_id)
            {
                self.record_cleanup(&record.instance_id, CleanupState::Destroyed, true);
            }
        }
        let mut destroyed = Vec::new();
        for item in owned {
            if item.deployment() != Some(self.config.deployment_id.as_str())
                || item.labels.get(PROVIDER_LABEL) != Some(&remote.provider_id)
                // The provider can list a new instance before provision()
                // returns its id for registration in this process.
                || item.instance() == Some(self.config.instance_id.as_str())
                || remote.instances.lock().contains_key(&item.id)
            {
                continue;
            }
            let persistent = is_persistent(&item);
            // It runs and may be billed, so it is charged even past the
            // budget; new starts wait until enough of it is released.
            let slot = remote.ledger.charge_existing(
                &format!("adopted:{}", item.id),
                adopted_size(&item.labels),
                "host",
            );
            let Some(removing) = adopt_instance(remote, &item, &history, slot) else {
                continue;
            };
            if !persistent
                || removing
                || remote.instances.lock().len() > remote.limits.max_concurrent as usize
            {
                if self.destroy_instance(&item.id).await {
                    destroyed.push(item.id);
                }
            }
        }
        destroyed
    }
}

fn is_persistent(item: &OwnedContainer) -> bool {
    item.labels.get(PERSISTENT_RUNTIME_LABEL).map(String::as_str) == Some("1")
}

/// Track an instance an earlier process left, charged with `lease`, together
/// with the work its sessions never delivered. `Some(true)` when its removal
/// had already begun: the caller finishes it. Such an instance is tracked too,
/// so a removal that fails is retried. `None`, and no charge, when it is
/// tracked by now.
fn adopt_instance(
    remote: &RemoteParts,
    item: &OwnedContainer,
    history: &[TaskDeliveryRecord],
    lease: Lease,
) -> Option<bool> {
    let recorded = || {
        history.iter().filter(|record| {
            record.provider_id == remote.provider_id && record.instance_id == item.id
        })
    };
    let removing = recorded().any(|record| {
        matches!(
            record.cleanup_state,
            CleanupState::Pending | CleanupState::DestroyRetrying
        )
    });
    let persistent = is_persistent(item);
    let mut instances = remote.instances.lock();
    let std::collections::hash_map::Entry::Vacant(vacant) = instances.entry(item.id.clone()) else {
        return None;
    };
    let now = tokio::time::Instant::now();
    let adopted = vacant.insert(Instance::new(
        lease,
        persistent,
        deadline_from_labels(&item.labels, remote.limits.max_lifetime),
        Some(now),
    ));
    let unresolved: Vec<_> = recorded()
        .filter(|record| {
            matches!(
                record.publish_state,
                crate::delivery::PublishState::Held | crate::delivery::PublishState::Running
            )
        })
        .collect();
    if persistent && !removing && !unresolved.is_empty() {
        adopted.held = Some(HeldPublish {
            agents: unresolved
                .iter()
                .map(|record| (record.id.clone(), record.agent_id.clone(), None))
                .collect(),
            next_at: now + PUBLISH_RETRY_INTERVAL,
            in_flight: false,
            export_too_large: unresolved.iter().any(|record| {
                record.publish["recovery"]["code"] == "sandbox_workspace_recovery_too_large"
            }),
        });
    }
    Some(removing)
}

/// The deadline an adopted instance carries in its labels, capped at the
/// configured lifetime from now.
fn deadline_from_labels(labels: &BTreeMap<String, String>, max: Duration) -> tokio::time::Instant {
    let now = tokio::time::Instant::now();
    let remaining = labels
        .get(EXPIRES_AT_LABEL)
        .and_then(|value| value.parse::<u64>().ok())
        .map(|expires| Duration::from_secs(expires.saturating_sub(unix_now())))
        .unwrap_or(max);
    now + remaining.min(max)
}

/// Destroys a freshly provisioned instance if preparation fails before the
/// session owns it.
/// A spawn reusing a persistent instance, from the moment it chose the
/// instance until its session is registered (`settle`). Dropped unsettled
/// (the spawn failed or was cancelled), the claim is released and an instance
/// left without sessions restarts its idle clock unless it supports memory
/// resume, in which case the original snapshot deadline still applies.
struct RemoteClaim {
    backend: Weak<DockerSandboxBackend>,
    instance: String,
    agent_id: String,
    armed: bool,
}

impl RemoteClaim {
    fn settle(mut self) {
        self.armed = false;
    }
}

impl Drop for RemoteClaim {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(backend) = self.backend.upgrade() else {
            return;
        };
        let Some(remote) = backend.remote.as_ref() else {
            return;
        };
        let mut instances = remote.instances.lock();
        if let Some(entry) = instances.get_mut(&self.instance) {
            entry.claims.remove(&self.agent_id);
            if entry.sessions.is_empty() && entry.claims.is_empty() && entry.idle_since.is_none() {
                entry.idle_since = Some(tokio::time::Instant::now());
            }
        }
    }
}

struct InstanceTeardown {
    backend: Weak<DockerSandboxBackend>,
    instance: String,
    armed: bool,
}

impl Drop for InstanceTeardown {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let backend = self.backend.clone();
        let instance = std::mem::take(&mut self.instance);
        // Dropped outside a runtime (a process shutting down) there is no
        // way to call the provider; the instance's own TTL and the next
        // boot's reap destroy it.
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            log::warn!(
                "remote instance {instance} dropped outside a runtime; left to its TTL and the next reap"
            );
            return;
        };
        runtime.spawn(async move {
            if let Some(backend) = backend.upgrade() {
                backend.destroy_instance(&instance).await;
            }
        });
    }
}

/// The registry's cleanup capability for one remote session: it signals the
/// session like a local persistent one, and on removal publishes the
/// workspace and releases the instance.
struct RemoteSession {
    delivery_id: String,
    session: SessionApi,
    backend: Weak<DockerSandboxBackend>,
    instance: String,
    agent_id: String,
    sink: Arc<dyn ExternalAgentEventSink>,
    finished: AtomicBool,
}

#[async_trait]
impl ContainerApi for RemoteSession {
    async fn run(&self, _: RunnerSpec) -> Result<RunningRunner, RunnerRunError> {
        Err(RunnerRunError::Other(
            "session handle cannot create containers".into(),
        ))
    }
    async fn pull_image(&self, _: &str, _: Option<RegistryAuth>) -> Result<(), String> {
        Err("session handle cannot pull images".into())
    }
    async fn kill(&self, id: &str) -> Result<(), String> {
        self.session.kill(id).await
    }
    async fn remove(&self, id: &str) -> Result<(), String> {
        if id != self.instance {
            return Err("session instance mismatch".into());
        }
        // The supervisor may already be gone with its instance (a deadline);
        // that must not keep the session from being finished.
        if let Err(error) = self.session.kill(id).await {
            log::debug!("remote session signal on removal: {error}");
        }
        if !self.finished.swap(true, Ordering::AcqRel) {
            if let Some(backend) = self.backend.upgrade() {
                backend
                    .finish_remote_session(
                        &self.instance,
                        &self.delivery_id,
                        &self.agent_id,
                        &self.sink,
                    )
                    .await;
            }
        }
        Ok(())
    }
    async fn labels(&self, id: &str) -> Result<Option<BTreeMap<String, String>>, String> {
        self.session.labels(id).await
    }
    async fn list_owned(&self) -> Result<Vec<OwnedContainer>, String> {
        Ok(Vec::new())
    }
}

/// What the UI shows for an agent in a remote sandbox.
#[allow(clippy::too_many_arguments)]
fn remote_placement(
    admitted: &AdmittedSandbox,
    report: &ProbeReport,
    libc: Libc,
    invocation: &BundledInvocation,
    config: &ExternalAgentSpawnConfig,
    remote: &RemoteParts,
    egress_enforced: bool,
    source: &RemoteWorkspaceSource,
) -> Value {
    let mut placement = sandbox_placement(
        admitted,
        report,
        libc,
        invocation,
        config,
        remote.provisioner.kind(),
        egress_enforced,
        false, // Remote multi-tenant placement is refused before provisioning.
    );
    placement["provider"] = json!(remote.provider_id);
    placement["workspace"] = json!({
        "remoteUrl": source.remote_url,
        "baseRef": source.base_ref,
        "branch": source.branch,
    });
    placement
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::tests::{admitted, command, config as driver_config, report, spawn_config, spec, FakeAdmission};
    use crate::remote::fake::{FakeRemote, GitAnswer};
    use cognia_external_agent::exec_backend::test_support::RecordingAgentEmitter;
    use cognia_external_agent::container_backend::{ContainerExitState, ProviderEnd, UsageSample};
    use cognia_external_agent::exec_backend::{
        EmitterEventSink, PLACEMENT_CHANNEL, SANDBOX_RECEIPT_CHANNEL, WORKSPACE_PUBLISH_CHANNEL,
    };
    use cognia_external_agent::sandbox_receipt::ExitReason;
    use cognia_external_agent::sandbox_routing_backend::SandboxErrorKind;

    const TOKEN: &str = "ghs_never_in_the_sandbox";

    #[tokio::test(start_paused = true)]
    async fn remote_start_rechecks_a_new_supervisor_before_half_a_second() {
        let fake = FakeRemote::new("fake");
        let remote = Remote::new(fake.clone(), spec(EgressTier::Off, None), 1);
        let labels =
            std::collections::BTreeMap::from([("cognia.runtime-key".into(), "expected".into())]);
        fake.instances.lock().insert("vm".into(), (labels, true));
        let start = tokio::time::Instant::now();
        let (ready, ()) = tokio::join!(
            remote.backend.await_supervisor("vm", "expected", 1),
            async {
                tokio::time::sleep(Duration::from_millis(40)).await;
                fake.released.lock().push("vm".into());
            }
        );
        ready.unwrap();
        assert_eq!(fake.actions(), ["health", "health"]);
        assert!(
            start.elapsed() <= Duration::from_millis(150),
            "{:?}",
            start.elapsed()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn remote_start_never_accepts_another_runtime_and_bounds_slow_probes() {
        let fake = FakeRemote::new("fake");
        let remote = Remote::new(fake.clone(), spec(EgressTier::Off, None), 1);
        let labels =
            std::collections::BTreeMap::from([("cognia.runtime-key".into(), "other".into())]);
        fake.instances.lock().insert("vm".into(), (labels, true));
        fake.released.lock().push("vm".into());
        let start = tokio::time::Instant::now();
        let error = remote
            .backend
            .await_supervisor("vm", "expected", 1)
            .await
            .unwrap_err();
        assert_eq!(error.code, "sandbox_persistent_runtime_failed");
        assert_eq!(start.elapsed(), Duration::from_millis(30_004));
        assert!(fake.actions().len() <= 62);
    }

    #[tokio::test]
    async fn p4_remote_mount_policy_is_explicitly_unavailable_before_provisioning() {
        use cognia_external_agent::spawn_authority::{ExecutionAdmission, PlacementBinding, with_execution_admission};
        let environment = spec(EgressTier::Off, None);
        let mut admission = FakeAdmission::admitting(admitted(environment.clone(), IsolationTier::Vm));
        Arc::get_mut(&mut admission).unwrap().multi_tenant = true;
        let fake = FakeRemote::new("fake");
        let backend = DockerSandboxBackend::new_remote("cloud".into(), fake.clone(), limits(1), admission, driver_config());
        let decision = ExecutionAdmission { binding: PlacementBinding { org_id: "org_a".into(), workspace_id: "w".into(), actor_user_id: "usr_a".into(), run_id: "run".into() }, actions: vec!["execution.request".into(), "workspace.read".into(), "credential.use".into()] };
        let mut config = remote_config("agent", &environment);
        config.sandbox.as_mut().unwrap().stamp(decision.clone(), cognia_external_agent::spawn_authority::ExecutionOrigin::Derived).unwrap();
        let error = with_execution_admission(Some(decision), backend.spawn_sandboxed(config, EmitterEventSink::new(RecordingAgentEmitter::new()))).await.unwrap_err();
        assert_eq!(error.code, "execution_isolation_unavailable");
        assert!(fake.provisions.lock().is_empty());
    }

    fn limits(max_concurrent: u32) -> RemoteLimits {
        RemoteLimits {
            max_concurrent,
            max_lifetime: Duration::from_secs(3600),
            idle_timeout: Duration::from_secs(600),
            totals: Default::default(),
            reserve: Default::default(),
        }
    }

    fn source() -> RemoteWorkspaceSource {
        RemoteWorkspaceSource {
            remote_url: "https://github.com/acme/app.git".into(),
            base_ref: "main".into(),
            branch: "cognia/task-1".into(),
            credential: Some(TOKEN.into()),
        }
    }

    struct Remote {
        fake: Arc<FakeRemote>,
        admission: Arc<FakeAdmission>,
        backend: Arc<DockerSandboxBackend>,
        emitter: Arc<RecordingAgentEmitter>,
    }

    impl Remote {
        fn new(fake: Arc<FakeRemote>, environment: EnvironmentSpec, max_concurrent: u32) -> Self {
            // A simulated restart must carry a fresh process label, as on a real Host.
            let config = DockerSandboxConfig {
                instance_id: default_instance_id(),
                ..driver_config()
            };
            Self::on_host(fake, environment, max_concurrent, config)
        }

        /// A Host of its own on `fake`: two Hosts sharing a provider differ
        /// in deployment, so neither sweeps the other's instances.
        fn on_host(
            fake: Arc<FakeRemote>,
            environment: EnvironmentSpec,
            max_concurrent: u32,
            config: DockerSandboxConfig,
        ) -> Self {
            // The workspace's git proxy builds its upstream client under the
            // Host's network policy, as a running Host has it.
            cognia_net::proxy_config::apply_current(
                cognia_net::proxy_config::ProxyConfig::default(),
            )
            .expect("the default policy is valid");
            *fake.probe.lock() = (
                serde_json::to_vec(&report(vec![command("codex-acp", None)], Vec::new())).unwrap(),
                0,
            );
            let admission = FakeAdmission::admitting(admitted(environment, IsolationTier::Vm));
            let backend = DockerSandboxBackend::new_remote(
                "cloud".into(),
                fake.clone(),
                limits(max_concurrent),
                admission.clone(),
                config,
            );
            Self {
                fake,
                admission,
                backend,
                emitter: RecordingAgentEmitter::new(),
            }
        }

        async fn spawn(&self, config: ExternalAgentSpawnConfig) -> Result<String, SandboxSpawnError> {
            self.backend
                .spawn_sandboxed(config, EmitterEventSink::new(self.emitter.clone()))
                .await
        }

        fn events(&self, channel: &str) -> Vec<Value> {
            self.emitter
                .events()
                .into_iter()
                .filter(|(name, _)| name == channel)
                .map(|(_, payload)| payload)
                .collect()
        }

        /// Make one agent's session exit: the session its placement named.
        fn exit_session_of(&self, agent_id: &str) {
            let session = self
                .events(PLACEMENT_CHANNEL)
                .into_iter()
                .rev()
                .find(|event| event["agentId"] == agent_id)
                .and_then(|event| {
                    event["placement"]["deliveryRecordId"]
                        .as_str()
                        .map(str::to_string)
                })
                .unwrap_or_else(|| panic!("{agent_id} has no session"));
            let _ = self.fake.sessions.lock()[&session]
                .events
                .send(RunnerEvent::Exited { code: Some(0) });
        }

        /// The last placement `agent_id` reported.
        fn placement_of(&self, agent_id: &str) -> Option<Value> {
            self.events(PLACEMENT_CHANNEL)
                .into_iter()
                .rev()
                .find(|event| event["agentId"] == agent_id)
                .map(|event| event["placement"].clone())
        }

        /// Make the agent's session exit, as the agent process would.
        fn exit_session(&self) {
            let sessions = self.fake.sessions.lock();
            for session in sessions.values() {
                let _ = session.events.send(RunnerEvent::Exited { code: Some(0) });
            }
        }

        async fn until(&self, what: &str, condition: impl Fn(&Self) -> bool) {
            for _ in 0..400 {
                if condition(self) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("timed out waiting for {what}");
        }
    }

    /// What a test spawn asks the ledger for: one instance, as derived work.
    fn ask(remote: &Remote, agent_id: &str) -> LeaseAsk {
        LeaseAsk {
            request: Resources {
                instances: 1,
                ..Resources::default()
            },
            origin: crate::capacity::Origin::Derived,
            owner: "host".into(),
            agent_id: agent_id.into(),
            sink: Some(
                EmitterEventSink::new(remote.emitter.clone()) as Arc<dyn ExternalAgentEventSink>
            ),
            waits: Default::default(),
        }
    }

    fn remote_config(id: &str, environment: &EnvironmentSpec) -> ExternalAgentSpawnConfig {
        let mut config = spawn_config(id, "codex-acp", &[], environment);
        if let Some(SandboxPlacement::Container {
            provider,
            workspace,
            ..
        }) = config.sandbox.as_mut()
        {
            *provider = Some("cloud".into());
            *workspace = Some(source());
        }
        config
    }

    fn mandatory(mut config: ExternalAgentSpawnConfig) -> ExternalAgentSpawnConfig {
        if let Some(SandboxPlacement::Container {
            isolation_mandatory,
            ..
        }) = config.sandbox.as_mut()
        {
            *isolation_mandatory = true;
        }
        config
    }

    #[cfg(feature = "kubernetes")]
    #[tokio::test]
    async fn preparation_limit_is_local_to_the_kubernetes_driver() {
        use crate::remote::kubernetes::{KubernetesProvider, KubernetesSettings};
        for cap in [None, Some(3), Some(8)] {
            let mut value = json!({"namespace": "sbx", "connection": "inCluster"});
            if let Some(limit) = cap {
                value["maxConcurrentPrepares"] = json!(limit);
            }
            let settings: KubernetesSettings = serde_json::from_value(value).unwrap();
            let config = driver_config();
            let provider = KubernetesProvider::new(settings, None, &config.deployment_id).unwrap();
            let driver = DockerSandboxBackend::new_remote(
                "cloud".into(),
                provider,
                limits(17),
                FakeAdmission::admitting(admitted(
                    spec(EgressTier::Off, None),
                    IsolationTier::Container,
                )),
                config,
            );
            let permits = cap.unwrap_or(4);
            let all = driver.prepare_slots.try_acquire_many(permits).unwrap();
            assert!(driver.prepare_slots.try_acquire().is_err());
            drop(all);
            assert_eq!(driver.prepare_slots.available_permits(), permits as usize);
        }
    }

    #[cfg(feature = "kubernetes")]
    #[tokio::test(start_paused = true)]
    async fn high_prepare_limit_yields_to_headroom_and_recovers_on_demand() {
        use crate::remote::kubernetes::{KubernetesProvider, KubernetesSettings};
        let settings: KubernetesSettings = serde_json::from_value(json!({
            "namespace":"sbx", "connection":"inCluster", "prewarmSecs":120,
            "prewarmMaxPods":4, "maxConcurrentPrepares":8
        }))
        .unwrap();
        let config = driver_config();
        let provider = KubernetesProvider::new(settings, None, &config.deployment_id).unwrap();
        let driver = DockerSandboxBackend::new_remote(
            "cloud".into(),
            provider,
            limits(9),
            FakeAdmission::admitting(admitted(
                spec(EgressTier::Off, None),
                IsolationTier::Container,
            )),
            config,
        );
        let ledger = &driver.remote.as_ref().unwrap().ledger;
        let occupied = ledger.charge_existing(
            "occupied",
            Resources {
                instances: 8,
                ..Default::default()
            },
            "elsewhere",
        );
        let mut permits = Vec::new();
        for _ in 0..4 {
            permits.push(driver.preparation_slot().await);
        }
        let timeout = Duration::from_millis(10);
        assert!(tokio::time::timeout(timeout, driver.preparation_slot())
            .await
            .is_err());
        drop(occupied);
        let partial = ledger.charge_existing(
            "partial",
            Resources {
                instances: 7,
                ..Default::default()
            },
            "elsewhere",
        );
        permits.push(
            tokio::time::timeout(timeout, driver.preparation_slot())
                .await
                .unwrap(),
        );
        assert!(tokio::time::timeout(timeout, driver.preparation_slot())
            .await
            .is_err());
        drop(partial);
        permits.pop();
        let mut charged = vec![ledger.charge_existing(
            "base",
            Resources {
                instances: 4,
                ..Default::default()
            },
            "elsewhere",
        )];
        // Each admitted loan already appears in the next ledger snapshot.
        // Six starts plus two in-flight fills can then share an eight-slot window.
        for index in 4..8 {
            permits.push(
                tokio::time::timeout(timeout, driver.preparation_slot())
                    .await
                    .unwrap(),
            );
            charged.push(ledger.charge_existing(
                &format!("loan-{index}"),
                Resources {
                    instances: 1,
                    ..Default::default()
                },
                "elsewhere",
            ));
        }
        drop(charged);
        permits.truncate(4);
        for _ in 4..8 {
            permits.push(
                tokio::time::timeout(timeout, driver.preparation_slot())
                    .await
                    .unwrap(),
            );
        }
        assert!(tokio::time::timeout(timeout, driver.preparation_slot())
            .await
            .is_err());
        driver.provider_pressure();
        permits.pop();
        permits.pop();
        // The controller can only take permits that have actually returned.
        assert!(tokio::time::timeout(timeout, driver.preparation_slot())
            .await
            .is_err());
        drop(permits);
        let slot = driver.preparation_slot().await;
        assert_eq!(driver.prepare_slots.available_permits(), 3);
        drop(slot);
        assert_eq!(ledger.view().held.instances, 0);
    }

    /// Disposable namespace, loopback registry, real sandboxd bundle. No git
    /// checkout or model call. Time the gate separately from kubectl startup.
    /// In burst mode, COGNIA_LIVE_HEALTH=separate or inline boots the real
    /// supervisor and independently checks its identity after Host verification.
    #[cfg(feature = "kubernetes")]
    #[tokio::test]
    #[ignore = "creates and removes Pods on an isolated K3s node"]
    async fn live_single_use_standby() {
        use crate::remote::kubernetes::{KubernetesProvider, KubernetesSettings};
        use cognia_environment::image::PinnedImage;
        use std::time::Instant;

        let var = |name: &str| std::env::var(name).unwrap();
        let count = var("COGNIA_LIVE_PAIRS").parse::<usize>().unwrap();
        assert!((1..=50).contains(&count));
        let burst = std::env::var("COGNIA_LIVE_WIDTH")
            .ok()
            .map(|v| v.parse::<usize>().unwrap());
        let cap = std::env::var("COGNIA_LIVE_CAP")
            .ok()
            .map(|v| v.parse::<usize>().unwrap());
        let settings: KubernetesSettings = serde_json::from_value(json!({
            "namespace":"sandbox-bench","connection":"kubeconfig",
            "prewarmSecs":120,"prewarmMaxPods":cap,"podReadyTimeoutSecs":60,
            "maxConcurrentPrepares":std::env::var("COGNIA_LIVE_PREPARES").ok().map(|v| v.parse::<u8>().unwrap()),
            "singleInitBundleDigest":std::env::var_os("COGNIA_LIVE_SINGLE_INIT").map(|_|var("COGNIA_LIVE_BUNDLE")),
            "imageVolumeBundleDigest":std::env::var_os("COGNIA_LIVE_IMAGE_VOLUME").map(|_|var("COGNIA_LIVE_BUNDLE"))
        }))
        .unwrap();
        let config = driver_config();
        let deployment = config.deployment_id.clone();
        let kubeconfig = std::fs::read_to_string(var("KUBECONFIG")).unwrap();
        assert!(kubeconfig.contains("https://127.0.0.1:"));
        let provider = KubernetesProvider::connect(settings, Some(kubeconfig), &deployment)
            .await
            .unwrap();
        let fixture = admitted(spec(EgressTier::Off, None), IsolationTier::Container);
        let mut size = fixture.admission.size_class.clone();
        size.cpu_millis = 150;
        size.memory_mib = 128;
        size.ephemeral_storage_mib = 128;
        size.volume_mib = 64;
        let ask = LeaseAsk {
            request: Resources::instance_of(&size),
            origin: Origin::Derived,
            owner: "bench".into(),
            agent_id: "test".into(),
            sink: None,
            waits: Default::default(),
        };
        let budget = match burst {
            Some(1..=4) => 9,
            Some(5..=8) => 17,
            Some(_) => panic!("live burst width must be in 1..=8"),
            None => 4,
        };
        // The live driver can bind on CPU or memory before it runs out of
        // instance slots. Reject impossible pairs instead of waiting for TTL.
        let budget = std::env::var("COGNIA_LIVE_INSTANCES")
            .map(|s| s.parse::<u32>().unwrap())
            .unwrap_or(budget);
        let mut live_limits = limits(budget);
        let quota = |name| std::env::var(name).ok().map(|s| s.parse::<u64>().unwrap());
        live_limits.totals.cpu_millis = quota("COGNIA_LIVE_CPU_MILLIS");
        live_limits.totals.memory_mib = quota("COGNIA_LIVE_MEMORY_MIB");
        let required = 2 * burst.unwrap_or(1) as u64;
        assert!(u64::from(budget) >= required);
        assert!(live_limits
            .totals
            .cpu_millis
            .is_none_or(|n| n >= required * ask.request.cpu_millis));
        assert!(live_limits
            .totals
            .memory_mib
            .is_none_or(|n| n >= required * ask.request.memory_mib));
        let driver = DockerSandboxBackend::new_remote(
            "cloud".into(),
            provider.clone(),
            live_limits,
            FakeAdmission::admitting(fixture),
            config,
        );
        let remote = driver.remote.as_ref().unwrap();
        let image = |repo: &str, digest: &str| PinnedImage {
            registry: "localhost:5000".into(),
            repository: repo.into(),
            digest: var(digest),
        };
        let exec = |id: &str, script: &str| {
            let out = std::process::Command::new("kubectl")
                .args([
                    "-n",
                    "sandbox-bench",
                    "--request-timeout=10s",
                    "exec",
                    id,
                    "-c",
                    "sandbox",
                    "--",
                    "/bin/sh",
                    "-ec",
                    script,
                ])
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap()
        };
        let mut seen = BTreeSet::new();
        let health_mode =
            std::env::var("COGNIA_LIVE_HEALTH")
                .ok()
                .map(|mode| match mode.as_str() {
                    "separate" => false,
                    "inline" => true,
                    _ => panic!("expected separate or inline health checks"),
                });
        let make_request = || {
            let key = sha256_hex(uuid::Uuid::new_v4().as_bytes());
            let mut labels = ownership_labels(&key, &driver.config.instance_id, &deployment);
            labels.insert(RUNTIME_KEY_LABEL.into(), key.clone());
            labels.insert(PROJECT_LABEL.into(), "bench".into());
            labels.insert(PROVIDER_LABEL.into(), "cloud".into());
            labels.insert(SIZE_LABEL.into(), size_label(&ask.request));
            labels.insert(EXPIRES_AT_LABEL.into(), (unix_now() + 3600).to_string());
            let supervisor = concat!(
                "test -z \"$(ls -A /workspace)\"; ",
                "test ! -e /var/run/secrets/kubernetes.io/serviceaccount/token; ",
                "echo \"$1\" > /workspace/started; exec sleep 300"
            );
            ProvisionRequest {
                name: instance_name(&deployment, &key),
                labels,
                image: image("sandbox", "COGNIA_LIVE_IMAGE"),
                registry_auth: None,
                bundle: image("bundle", "COGNIA_LIVE_BUNDLE"),
                bundle_registry_auth: None,
                bundle_release_tag: "sandbox-bench".into(),
                tier: IsolationTier::Container,
                size: size.clone(),
                egress: EgressPlan {
                    tier: EgressTier::Off,
                    domains: vec![],
                },
                lifetime: Duration::from_secs(3600),
                supervisor: vec![
                    "/bin/sh".into(),
                    "-ec".into(),
                    supervisor.into(),
                    "--runtime-key".into(),
                    key,
                ],
                supervisor_env: vec![],
            }
        };
        if let Some(width) = burst {
            use futures_util::future::join_all;
            let gap_ms = std::env::var("COGNIA_LIVE_GAP_MS")
                .map(|text| text.parse::<u64>().unwrap())
                .unwrap_or(0);
            assert!(gap_ms <= 30_000);
            // In paired mode keep the first burst alive and immediately
            // request the next. This exercises foreground queueing during
            // refill, including real cancellation and UID-guarded disposal.
            let paired = std::env::var_os("COGNIA_LIVE_BACK_TO_BACK").is_some();
            let scopes = std::env::var("COGNIA_LIVE_SCOPES")
                .map(|s| s.parse::<usize>().unwrap())
                .unwrap_or(1);
            assert!((1..=width).contains(&scopes) && (paired || scopes == 1));
            let mut previous = Vec::new();
            assert!(driver.api.list_owned().await.unwrap().is_empty());
            for round in 0..count {
                let started = Instant::now();
                let before = remote.ledger.view().held.instances;
                let run = async |index: usize| {
                    let owner = index % scopes;
                    let ask = LeaseAsk {
                        request: ask.request,
                        origin: ask.origin,
                        owner: format!("bench-{owner}"),
                        agent_id: ask.agent_id.clone(),
                        sink: None,
                        waits: Default::default(),
                    };
                    let mut permit = Some(driver.preparation_slot().await);
                    let admitted_ms = started.elapsed().as_millis();
                    let mut request = make_request();
                    if health_mode.is_some() {
                        request.supervisor = vec![
                            format!("{INJECTION_ROOT}/bin/cognia-sandboxd"),
                            "serve".into(),
                            "--runtime-key".into(),
                            request.labels[RUNTIME_KEY_LABEL].clone(),
                        ];
                        request.supervisor_env = encode_runtime_config_env(&RuntimeConfigV1 {
                            workspace_folder: WORKSPACE_TARGET.into(),
                            ..Default::default()
                        })
                        .unwrap();
                    }
                    let scope = prewarm::scope(remote, &request, &source(), &ask, false).unwrap();
                    remote.standby.observe(&scope, remote.provisioner.as_ref());
                    let queued = std::cell::Cell::new(None);
                    let (ready, requeue) = prewarm::REQUEUE_WAIT
                        .scope(queued, async {
                            let ready = driver
                                .claim_standby(&scope, &mut request, ask.origin, &mut permit)
                                .await;
                            (ready, prewarm::REQUEUE_WAIT.with(std::cell::Cell::get))
                        })
                        .await;
                    let hit = ready.is_some();
                    let id = match ready {
                        Some(id) => id,
                        None => driver
                            .provision_instance(&request, false, &ask, &mut permit)
                            .await
                            .unwrap(),
                    };
                    let ready_ms = started.elapsed().as_millis();
                    if hit {
                        let instances = remote.instances.lock();
                        assert_eq!(instances[&id]._lease.owner(), ask.owner);
                    }
                    let key = &request.labels[RUNTIME_KEY_LABEL];
                    let health = if health_mode == Some(true) {
                        provider.release_and_probe(&id, &request).await.unwrap()
                    } else {
                        provider.release_supervisor(&id, &request).await.unwrap();
                        None
                    };
                    let release_ms = started.elapsed().as_millis();
                    let pod = id.clone();
                    if health_mode.is_some() {
                        let inline = health
                            .as_ref()
                            .is_some_and(|state| runtime_ready(state, key));
                        if !inline {
                            driver.await_supervisor(&id, key, 1).await.unwrap();
                        }
                        let checked = started.elapsed().as_millis();
                        let result = tokio::task::spawn_blocking(move || {
                            exec(&pod, "/cognia/bin/cognia-sandboxd health")
                        })
                        .await
                        .unwrap();
                        assert!(runtime_ready(&serde_json::from_str(&result).unwrap(), key));
                        eprintln!(
                            "health {}",
                            json!({"pod":id,"inline":inline,"checked":checked})
                        );
                    } else {
                        let result = tokio::task::spawn_blocking(move || {
                            exec(&pod, "for i in $(seq 1 100); do test ! -s /workspace/started || break; sleep 0.02; done; cat /workspace/started")
                        }).await.unwrap();
                        assert_eq!(result.trim(), key);
                    }
                    eprintln!(
                        "burst {}",
                        json!({"width":width,"round":round,"owner":owner,"admitted":admitted_ms,"requeue":requeue.map(|d| d.as_millis()),"capacityWait":ask.waits.summary().map_or(0, |w| w.queued_ms),"hit":hit,"ready":ready_ms,"release":release_ms,"verified":started.elapsed().as_millis(),"pod":id})
                    );
                    if round + 1 < count {
                        driver.refill_standby(scope, &request, &ask);
                    }
                    drop(permit);
                    id
                };
                let ids = join_all((0..width).map(|index| run(index))).await;
                for id in &ids {
                    assert!(seen.insert(id.clone()));
                }
                let elapsed = started.elapsed().as_millis();
                let held = remote.ledger.view().held;
                assert!(
                    held.instances >= width as u64
                        && held.instances
                            <= if paired {
                                budget as u64
                            } else {
                                width.max(4) as u64 + 4
                            }
                );
                if paired && round % 2 == 0 && round + 1 < count {
                    previous = ids;
                    continue;
                }
                let destroy = join_all(
                    ids.iter()
                        .chain(&previous)
                        .map(|id| driver.destroy_instance(id)),
                );
                let settle = async {
                    if round + 1 < count {
                        let ready = remote.standby.ready().await;
                        assert!(paired || ready);
                    }
                    started.elapsed().as_millis() - elapsed
                };
                let (removed, refill) = tokio::join!(destroy, settle);
                assert!(removed.into_iter().all(|ok| ok));
                previous.clear();
                let cleanup_ms = started.elapsed().as_millis();
                if paired && round + 1 < count && gap_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(gap_ms)).await;
                }
                // A fill charges before its Pod exists and can start during
                // LIST. Require exact agreement across a stable snapshot.
                let reconcile = Instant::now() + Duration::from_secs(2);
                let idle = loop {
                    let before_list = remote.ledger.view().held;
                    let pods = driver.api.list_owned().await.unwrap().len() as u64;
                    let after_list = remote.ledger.view().held;
                    if before_list == after_list && after_list.instances == pods {
                        break before_list;
                    }
                    assert!(
                        Instant::now() < reconcile,
                        "ledger {before_list:?} -> {after_list:?}, observed {pods} Pods"
                    );
                    tokio::time::sleep(Duration::from_millis(20)).await;
                };
                if !paired {
                    let expected = if round + 1 == count {
                        0
                    } else {
                        width.min(cap.unwrap_or(1))
                    };
                    assert_eq!(idle.instances, expected as u64);
                }
                let mut mismatch = make_request();
                assert!(driver
                    .claim_standby("other", &mut mismatch, ask.origin, &mut None)
                    .await
                    .is_none());
                eprintln!(
                    "window {}",
                    json!({"width":width,"round":round,"before":before,"held":held,"idle":idle,"refill":refill,"cleanup":cleanup_ms,"total":started.elapsed().as_millis()})
                );
            }
            let (delayed, limited) = remote.standby.decisions();
            eprintln!("creation feedback: delayed={delayed} limited={limited}");
            driver.drain_standby().await.unwrap();
            assert_eq!(remote.ledger.view().held.instances, 0);
            assert!(driver.api.list_owned().await.unwrap().is_empty());
            return;
        }
        for pair in 0..count {
            for warm in [pair % 2 != 0, pair % 2 == 0] {
                let mut request = make_request();
                let scope = prewarm::scope(remote, &request, &source(), &ask, false).unwrap();
                if pair == 0 && !warm {
                    // Introduce real pressure after creation, while the bundle
                    // is still being installed. Admission must wait for cleanup.
                    assert!(driver.api.list_owned().await.unwrap().is_empty());
                    driver.refill_standby(scope.clone(), &request, &ask);
                    tokio::time::timeout(Duration::from_secs(20), async {
                        while driver.api.list_owned().await.unwrap().is_empty() {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    })
                    .await
                    .expect("standby Pod was never created");
                    assert_eq!(remote.ledger.view().held.instances, 1);
                    let mut large = LeaseAsk {
                        request: ask.request,
                        origin: ask.origin,
                        owner: ask.owner.clone(),
                        agent_id: "foreground".into(),
                        sink: None,
                        waits: Default::default(),
                    };
                    large.request.instances = 4;
                    let pressure = Instant::now();
                    let lease = driver
                        .remote_lease(
                            &large,
                            tokio::time::Instant::now() + Duration::from_secs(45),
                            &mut None,
                        )
                        .await
                        .unwrap();
                    assert_eq!(remote.ledger.view().held.instances, 4);
                    assert!(driver.api.list_owned().await.unwrap().is_empty());
                    assert!(!remote.standby.ready().await);
                    eprintln!(
                        "foreground_after_cleanup_ms={}",
                        pressure.elapsed().as_millis()
                    );
                    drop(lease);
                    if std::env::var_os("COGNIA_LIVE_PRESSURE_ONLY").is_some() {
                        assert_eq!(remote.ledger.view().held.instances, 0);
                        return;
                    }
                }
                let prior = Instant::now();
                if warm {
                    driver.refill_standby(scope.clone(), &request, &ask);
                    assert!(remote.standby.ready().await);
                    assert!(driver
                        .claim_standby("other", &mut request, ask.origin, &mut None)
                        .await
                        .is_none());
                }
                let prep_ms = prior.elapsed().as_millis();
                let start = Instant::now();
                let id = if warm {
                    driver
                        .claim_standby(&scope, &mut request, ask.origin, &mut None)
                        .await
                        .unwrap()
                } else {
                    driver
                        .provision_instance(&request, false, &ask, &mut None)
                        .await
                        .unwrap()
                };
                let ready_ms = start.elapsed().as_millis();
                assert!(seen.insert(id.clone()));
                assert_eq!(remote.ledger.view().held.instances, 1);
                assert!(driver
                    .claim_standby(&scope, &mut request, ask.origin, &mut None)
                    .await
                    .is_none());
                let check = Instant::now();
                if pair == 0 {
                    eprintln!("idle warm={warm} {}",exec(&id,"test -z \"$(ls -A /workspace)\"; cd /sys/fs/cgroup; cat memory.current cpu.stat; sleep 1; cat memory.current cpu.stat"));
                }
                let pause = check.elapsed();
                provider.release_supervisor(&id, &request).await.unwrap();
                let release_ms = (start.elapsed() - pause).as_millis();
                let result = exec(&id,"for i in $(seq 1 50); do test ! -s /workspace/started || break; sleep 0.02; done; cat /workspace/started");
                assert_eq!(result.trim(), request.labels[RUNTIME_KEY_LABEL]);
                eprintln!(
                    "sample {}",
                    json!({"pair":pair,"warm":warm,"prep":prep_ms,"ready":ready_ms,"release":release_ms,"verified":(start.elapsed()-pause).as_millis(),"pod":id})
                );
                assert!(driver.destroy_instance(&id).await);
                assert_eq!(remote.ledger.view().held.instances, 0);
            }
        }
    }

    async fn standby_fixture(max: u32) -> (Remote, EnvironmentSpec) {
        let fake = FakeRemote::new("fake");
        *fake.prewarm_secs.lock() = Some(30);
        let mut environment = spec(EgressTier::Off, None);
        environment.container_env.clear();
        let remote = Remote::new(fake, environment.clone(), max);
        remote
            .spawn(remote_config("first", &environment))
            .await
            .unwrap();
        (remote, environment)
    }

    #[tokio::test]
    async fn minimum_preparation_limit_leaves_room_for_a_standby_after_success() {
        let fake = FakeRemote::new("fake");
        *fake.prewarm_secs.lock() = Some(30);
        let mut env = spec(EgressTier::Off, None);
        env.container_env.clear();
        let remote = Remote::new(fake, env.clone(), 4);
        let slots = &remote.backend.prepare_slots;
        let held = slots.acquire().await.unwrap();
        assert_eq!(slots.available_permits(), 3);
        remote.spawn(remote_config("first", &env)).await.unwrap();
        let pool = &remote.backend.remote.as_ref().unwrap().standby;
        assert_eq!(pool.count(), 1);
        assert!(pool.ready().await);
        assert_eq!(slots.available_permits(), 3);
        drop(held);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn standby_release_retry_yields_to_demand_pressure_drain_and_expiry() {
        for reason in [
            "arrival", "pressure", "shutdown", "drain", "expired", "busy",
        ] {
            let remote = saturated_standby().await;
            let parts = remote.backend.remote.as_ref().unwrap();
            if reason == "expired" {
                tokio::time::advance(Duration::from_secs(16)).await;
            }
            assert!(remote.backend.destroy_instance("instance-1").await);
            tokio::task::yield_now().await;
            let mut permits = None;
            match reason {
                "arrival" => {
                    parts.standby.observe("other", remote.fake.as_ref());
                }
                "pressure" => remote.backend.provider_pressure(),
                "shutdown" => remote.backend.cancel_standby_retry(),
                "drain" => remote.backend.drain_standby().await.unwrap(),
                "busy" => {
                    permits = Some(remote.backend.prepare_slots.acquire_many(3).await.unwrap());
                }
                _ => {}
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
            drop(permits);
            assert!(remote.backend.destroy_instance("instance-2").await);
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(remote.fake.provisions.lock().len(), 2, "{reason}");
            assert_eq!(parts.ledger.view().held.instances, 0, "{reason}");
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn standby_interrupted_before_creation_never_contacts_the_provider() {
        let (remote, _) = standby_fixture(4).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        *remote.fake.prewarm_max_pods.lock() = 2;
        let (request, owner, scope) = standby_request(&remote, "second");
        remote.backend.refill_standby(scope, &request, &owner);
        assert_eq!(parts.ledger.view().held.instances, 3);
        let mut demand = ask(&remote, "large");
        demand.request.instances = 3;
        remote.backend.reap_standby(Some(&demand));
        assert!(!parts.standby.ready().await);
        assert_eq!(remote.fake.provisions.lock().len(), 2);
        assert_eq!(parts.ledger.view().held.instances, 1);
        remote.backend.kill_all().await.unwrap();
    }

    fn standby_request(remote: &Remote, owner: &str) -> (ProvisionRequest, LeaseAsk, String) {
        let parts = remote.backend.remote.as_ref().unwrap();
        let request = remote.fake.provisions.lock()[0].clone();
        let mut next = ask(remote, "next");
        next.owner = owner.to_owned();
        let scope = prewarm::scope(parts, &request, &source(), &next, false).unwrap();
        (request, next, scope)
    }

    async fn capped_refill(latency: Duration, count: usize) -> Remote {
        capped_refill_with_budget(latency, count, 9).await
    }

    async fn elastic_fixture(latency: Duration, count: usize, budget: u32) -> Remote {
        let fake = FakeRemote::with("fake", |fake| {
            fake.max_concurrent_prepares = Some(8);
            fake.standby_latency = latency;
        });
        let mut env = spec(EgressTier::Off, None);
        env.container_env.clear();
        let remote = Remote::new(fake, env.clone(), budget);
        for index in 0..count {
            remote
                .spawn(remote_config(&format!("run-{index}"), &env))
                .await
                .unwrap();
        }
        *remote.fake.prewarm_secs.lock() = Some(30);
        *remote.fake.prewarm_max_pods.lock() = 4;
        remote
    }

    async fn capped_refill_with_budget(latency: Duration, count: usize, budget: u32) -> Remote {
        let remote = elastic_fixture(latency, count, budget).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        let (request, owner, scope) = standby_request(&remote, "host");
        for _ in 0..4 {
            parts.standby.observe(&scope, remote.fake.as_ref());
        }
        remote.backend.refill_standby(scope, &request, &owner);
        assert_eq!(parts.standby.count(), (budget as usize - 1 - count).min(2));
        remote
    }

    #[tokio::test(start_paused = true)]
    async fn a_success_can_start_refill_before_the_base_window_returns() {
        for (budget, fills) in [(3, 0), (9, 1)] {
            let fake = FakeRemote::with("fake", |fake| {
                fake.max_concurrent_prepares = Some(8);
                fake.standby_latency = Duration::from_secs(1);
            });
            *fake.prewarm_secs.lock() = Some(30);
            *fake.prewarm_max_pods.lock() = 4;
            let mut env = spec(EgressTier::Off, None);
            env.container_env.clear();
            let remote = Remote::new(fake, env.clone(), budget);
            let driver = &remote.backend;
            let parts = driver.remote.as_ref().unwrap();
            let mut busy = Vec::new();
            for _ in 0..3 {
                busy.push(driver.preparation_slot().await);
            }
            remote.spawn(remote_config("first", &env)).await.unwrap();
            let foreground =
                tokio::time::timeout(Duration::from_millis(5), driver.preparation_slot())
                    .await
                    .unwrap();
            assert_eq!(parts.standby.count(), fills);
            assert_eq!(parts.ledger.view().held.instances, 1 + fills as u64);
            drop(foreground);
            drop(busy);
            assert_eq!(parts.standby.ready().await, fills != 0);
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn saturated_bursts_leave_only_one_slow_fill_ahead_of_the_next_wave() {
        let remote = capped_refill_with_budget(Duration::from_secs(2), 8, 17).await;
        let driver = &remote.backend;
        let parts = driver.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        let (request, owner, scope) = standby_request(&remote, "host");
        for _ in 0..2 {
            assert!(driver
                .claim_standby(&scope, &mut request.clone(), Origin::Derived, &mut None)
                .await
                .is_some());
        }
        let busy = driver.preparation_slot().await;
        driver.refill_standby(scope, &request, &owner);
        assert_eq!(parts.standby.count(), 1);
        drop(busy);
        assert!(driver.destroy_instance("instance-1").await);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(parts.standby.count(), 2, "keep the base window free");
        assert!(driver.destroy_instance("instance-2").await);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(parts.standby.count(), 4);
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_counts_parked_permits_while_two_creates_are_busy() {
        let remote = capped_refill_with_budget(Duration::from_secs(2), 8, 17).await;
        let driver = &remote.backend;
        let parts = driver.remote.as_ref().unwrap();
        driver.adjust_preparations();
        assert_eq!(driver.prepare_slots.available_permits(), 2);
        assert!(driver.destroy_instance("instance-1").await);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(parts.standby.count(), 4);
        assert_eq!(parts.ledger.view().held.instances, 11);
        assert!(parts.standby.ready().await);
        assert!(!parts.standby.retry_pending());
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn foreign_blanks_are_charged_but_never_counted_as_foreground_or_claimed() {
        let remote = elastic_fixture(Duration::from_secs(1), 7, 17).await;
        let driver = &remote.backend;
        let parts = driver.remote.as_ref().unwrap();
        let (request, other, foreign) = standby_request(&remote, "other");
        driver.refill_standby(foreign.clone(), &request, &other);
        assert!(parts.standby.ready().await);
        let (_, owner, scope) = standby_request(&remote, "host");
        assert!(driver
            .claim_standby(&scope, &mut request.clone(), Origin::Derived, &mut None)
            .await
            .is_none());
        for _ in 0..4 {
            parts.standby.observe(&scope, remote.fake.as_ref());
        }
        let busy = driver.preparation_slot().await;
        driver.refill_standby(scope, &request, &owner);
        assert_eq!(parts.standby.count(), 3);
        assert_eq!(parts.ledger.view().held.instances, 10);
        assert!(driver
            .claim_standby(&foreign, &mut request.clone(), Origin::Derived, &mut None)
            .await
            .is_some());
        drop(busy);
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn saturated_refill_limits_unfinished_creates_instead_of_ready_inventory() {
        let remote = elastic_fixture(Duration::from_secs(1), 8, 17).await;
        let driver = &remote.backend;
        let parts = driver.remote.as_ref().unwrap();
        let (request, owner, scope) = standby_request(&remote, "host");
        for _ in 0..4 {
            parts.standby.observe(&scope, remote.fake.as_ref());
        }
        let busy = driver.preparation_slot().await;
        driver.refill_standby(scope, &request, &owner);
        assert_eq!(parts.standby.count(), 1);
        tokio::time::sleep(Duration::from_millis(1100)).await;
        assert_eq!(parts.standby.count(), 2);
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 2);
        drop(busy);
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn slow_inflight_creates_do_not_double_on_a_capacity_release() {
        let remote = capped_refill_with_budget(Duration::from_secs(3), 8, 17).await;
        let driver = &remote.backend;
        let pool = &driver.remote.as_ref().unwrap().standby;
        tokio::time::sleep(Duration::from_millis(2600)).await;
        assert!(driver.destroy_instance("instance-1").await);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(pool.count(), 2);
        // Recovery must still converge after the original workers report ready.
        tokio::time::sleep(Duration::from_secs(8)).await;
        assert_eq!(pool.count(), 4);
        assert!(pool.ready().await);
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_recovery_batch_overlaps_slow_fills_only_with_a_free_foreground_window() {
        for busy in [false, true] {
            let remote = capped_refill_with_budget(Duration::from_secs(2), 8, 17).await;
            let driver = &remote.backend;
            let parts = driver.remote.as_ref().unwrap();
            let held = if busy {
                Some(driver.preparation_slot().await)
            } else {
                None
            };
            assert!(driver.destroy_instance("instance-1").await);
            tokio::time::sleep(Duration::from_millis(if busy { 300 } else { 50 })).await;
            let expected = if busy { 2 } else { 4 };
            assert_eq!(parts.standby.count(), expected);
            assert_eq!(parts.ledger.view().held.instances, 7 + expected as u64);
            if !busy {
                let mut permits = Vec::new();
                for _ in 0..4 {
                    permits.push(
                        tokio::time::timeout(Duration::from_millis(10), driver.preparation_slot())
                            .await
                            .unwrap(),
                    );
                }
                assert!(
                    tokio::time::timeout(Duration::from_millis(10), driver.preparation_slot())
                        .await
                        .is_err()
                );
            }
            drop(held);
            if busy {
                assert!(driver.destroy_instance("instance-2").await);
                tokio::time::sleep(Duration::from_millis(300)).await;
                assert_eq!(parts.standby.count(), 4);
                assert_eq!(parts.ledger.view().held.instances, 10);
            }
            driver.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn confirmed_release_restores_the_burst_before_the_last_foreground_exit() {
        let remote = capped_refill_with_budget(Duration::ZERO, 8, 17).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 2);
        assert!(remote.backend.destroy_instance("instance-1").await);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 4);
        assert_eq!(parts.ledger.view().held.instances, 11);
        assert!(!parts.standby.retry_pending());
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn verifying_one_fill_does_not_reserve_the_next() {
        let remote = capped_refill(Duration::from_millis(60), 6).await;
        let (mut first, _, scope) = standby_request(&remote, "host");
        let mut second = first.clone();
        *remote.fake.delay_verification.lock() = true;
        {
            let mut permit = None;
            let slow =
                remote
                    .backend
                    .claim_standby(&scope, &mut first, Origin::Derived, &mut permit);
            tokio::pin!(slow);
            tokio::select! {
                _ = &mut slow => panic!("expected delayed verification"),
                _ = tokio::time::sleep(Duration::from_millis(120)) => {},
            }
            *remote.fake.delay_verification.lock() = false;
            assert!(remote
                .backend
                .claim_standby(&scope, &mut second, Origin::Derived, &mut None)
                .await
                .is_some());
        }
        // Cancellation releases the unconsumed entry for a fresh check.
        assert!(remote
            .backend
            .claim_standby(&scope, &mut first, Origin::Derived, &mut None)
            .await
            .is_some());
        assert_ne!(first.name, second.name);
        assert!(remote
            .backend
            .claim_standby(&scope, &mut first, Origin::Derived, &mut None)
            .await
            .is_none());
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn tight_capacity_can_claim_a_matching_fill_before_starting_another_pod() {
        let remote = capped_refill(Duration::from_millis(60), 7).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        let (mut request, _, scope) = standby_request(&remote, "host");
        let start = tokio::time::Instant::now();
        assert!(remote
            .backend
            .claim_standby("different", &mut request, Origin::Derived, &mut None)
            .await
            .is_none());
        assert_eq!(start.elapsed(), Duration::ZERO);
        assert!(remote
            .backend
            .claim_standby(&scope, &mut request, Origin::Derived, &mut None)
            .await
            .is_some());
        assert_eq!(parts.ledger.view().held.instances, 8);
        assert_eq!(remote.fake.provisions.lock().len(), 8);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_mature_matching_fill_has_at_most_one_second_to_finish() {
        for (age, latency, expected_wait, should_claim) in [
            (1_200, 2_000, 600, false),
            (2_100, 2_800, 700, true),
            (2_100, 4_000, 1_000, false),
        ] {
            let remote = capped_refill(Duration::from_millis(latency), 7).await;
            let parts = remote.backend.remote.as_ref().unwrap();
            let (mut request, _, scope) = standby_request(&remote, "host");
            tokio::time::sleep(Duration::from_millis(age)).await;
            let start = tokio::time::Instant::now();
            let claimed = remote
                .backend
                .claim_standby(&scope, &mut request, Origin::Derived, &mut None)
                .await;
            assert_eq!(claimed.is_some(), should_claim);
            assert!(start.elapsed().as_millis().abs_diff(expected_wait) <= 5);
            assert_eq!(parts.ledger.view().held.instances, 8);
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn last_slot_under_permit_pressure_preserves_a_matching_fill_for_the_burst() {
        let remote = capped_refill(Duration::from_millis(1_300), 7).await;
        let driver = &remote.backend;
        let (mut request, _, scope) = standby_request(&remote, "host");
        let mut busy = Vec::new();
        for _ in 1..MAX_CONCURRENT_PREPARES {
            busy.push(driver.preparation_slot().await);
        }
        assert_eq!(driver.prepare_slots.available_permits(), 0);
        tokio::time::sleep(Duration::from_millis(800)).await;
        let start = tokio::time::Instant::now();
        assert!(driver
            .claim_standby(&scope, &mut request, Origin::Derived, &mut None)
            .await
            .is_some());
        assert!(start.elapsed().as_millis().abs_diff(500) <= 5);
        assert_eq!(
            driver.remote.as_ref().unwrap().ledger.view().held.instances,
            8
        );
        drop(busy);
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn full_quota_prefers_a_matching_fill_to_discard_and_recreate() {
        for (latency, claimed) in [(700, true), (1_500, false)] {
            let remote = capped_refill(Duration::from_millis(latency), 7).await;
            let parts = remote.backend.remote.as_ref().unwrap();
            let (mut request, owner, scope) = standby_request(&remote, "host");
            let last = parts.ledger.charge_existing("last", owner.request, "other");
            assert_eq!(parts.ledger.view().held.instances, 9);
            let start = tokio::time::Instant::now();
            let result = remote
                .backend
                .claim_standby(&scope, &mut request, Origin::Derived, &mut None)
                .await;
            assert_eq!(result.is_some(), claimed);
            assert!(
                start
                    .elapsed()
                    .as_millis()
                    .abs_diff(latency.min(1_000) as u128)
                    <= 5
            );
            assert_eq!(parts.ledger.view().held.instances, 9);
            drop(last);
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn fill_grace_is_bounded_and_never_delays_a_roomy_start() {
        for count in [2, 7] {
            let remote = capped_refill(Duration::from_secs(2), count).await;
            let parts = remote.backend.remote.as_ref().unwrap();
            let (mut request, _, scope) = standby_request(&remote, "host");
            let start = tokio::time::Instant::now();
            assert!(remote
                .backend
                .claim_standby(&scope, &mut request, Origin::Derived, &mut None)
                .await
                .is_none());
            if count == 2 {
                assert_eq!(start.elapsed(), Duration::ZERO);
            } else {
                assert!(start.elapsed() >= Duration::from_millis(300));
                assert!(start.elapsed() < Duration::from_millis(310));
            }
            assert!(parts.standby.ready().await);
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn high_prepare_limit_restores_idle_target_after_staggered_removal() {
        for cancel in [false, true] {
            let remote = capped_refill(Duration::ZERO, 2).await;
            let parts = remote.backend.remote.as_ref().unwrap();
            assert!(parts.standby.ready().await);
            assert!(remote.backend.destroy_instance("instance-1").await);
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(parts.standby.count(), 2);
            if cancel {
                parts.standby.observe("new", remote.fake.as_ref());
            }
            assert!(remote.backend.destroy_instance("instance-2").await);
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert!(parts.standby.ready().await);
            assert_eq!(parts.standby.count(), if cancel { 2 } else { 4 });
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn elastic_recovery_can_overlap_cleanup_once_a_full_batch_fits() {
        let remote = capped_refill(Duration::ZERO, 7).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        assert!(remote.backend.destroy_instance("instance-1").await);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(parts.standby.count(), 1, "partial capacity still coalesces");
        for i in 2..=6 {
            assert!(
                remote
                    .backend
                    .destroy_instance(&format!("instance-{i}"))
                    .await
            );
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(parts.standby.count(), 2, "retain four foreground slots");
        assert_eq!(parts.ledger.view().held.instances, 3);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn high_prepare_limit_partial_release_does_not_consume_full_recovery() {
        let remote = capped_refill(Duration::ZERO, 7).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        assert!(remote.backend.destroy_instance("instance-1").await);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(parts.standby.count(), 2);
        for i in 2..=7 {
            assert!(
                remote
                    .backend
                    .destroy_instance(&format!("instance-{i}"))
                    .await
            );
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 4);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_preserves_the_base_window_until_the_full_batch_fits() {
        let remote = capped_refill_with_budget(Duration::from_secs(2), 6, 7).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        for i in 1..=6 {
            assert!(
                remote
                    .backend
                    .destroy_instance(&format!("instance-{i}"))
                    .await
            );
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(parts.standby.count(), 2);
        assert!(parts.standby.retry_pending());
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 4);
        assert!(!parts.standby.retry_pending());
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn high_prepare_limit_recovers_if_initial_creates_outlive_release() {
        for busy in [false, true] {
            let remote = capped_refill(Duration::from_secs(2), 2).await;
            let parts = remote.backend.remote.as_ref().unwrap();
            let permit = if busy {
                Some(remote.backend.preparation_slot().await)
            } else {
                None
            };
            assert!(remote.backend.destroy_instance("instance-1").await);
            assert!(remote.backend.destroy_instance("instance-2").await);
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(permit);
            tokio::time::sleep(Duration::from_secs(5)).await;
            assert!(parts.standby.ready().await);
            assert_eq!(parts.standby.count(), 4);
            assert!(!parts.standby.retry_pending());
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_pool_full_of_other_scopes_does_not_unpark_permits() {
        let remote = capped_refill_with_budget(Duration::ZERO, 1, 17).await;
        let driver = &remote.backend;
        let parts = driver.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 4);
        let mut permits = Vec::new();
        for _ in 0..3 {
            permits.push(driver.preparation_slot().await);
        }
        let (request, owner, scope) = standby_request(&remote, "other");
        assert_eq!(driver.prepare_slots.available_permits(), 1);
        driver.refill_standby(scope, &request, &owner);
        assert_eq!(driver.prepare_slots.available_permits(), 1);
        assert_eq!(parts.ledger.view().held.instances, 5);
        drop(permits);
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_yielded_claim_can_finish_under_memory_pressure_within_its_budget() {
        for (latency, claimed) in [(1470, true), (1900, false)] {
            let remote = capped_refill(Duration::from_millis(latency), 7).await;
            let driver = &remote.backend;
            let parts = driver.remote.as_ref().unwrap();
            let (mut request, owner, scope) = standby_request(&remote, "host");
            parts.standby.simulate_memory_pressure();
            let mut busy = Vec::new();
            for _ in 2..MAX_CONCURRENT_PREPARES {
                busy.push(driver.preparation_slot().await);
            }
            let mut permit = Some(driver.preparation_slot().await);
            assert_eq!(driver.prepare_slots.available_permits(), 0);
            let start = tokio::time::Instant::now();
            let id = driver
                .claim_standby(&scope, &mut request, owner.origin, &mut permit)
                .await;
            assert_eq!(id.is_some(), claimed);
            assert!(
                start
                    .elapsed()
                    .as_millis()
                    .abs_diff(latency.min(1750) as u128)
                    <= 10
            );
            assert!(permit.is_some());
            drop((permit, busy));
            driver.kill_all().await.unwrap();
        }
    }

    #[tokio::test]
    async fn an_all_hit_wave_refreshes_pressure_before_refilling() {
        // Leave the full foreground reserve even after four claims, so
        // only the changing memory signal can constrain the second refill.
        let remote = capped_refill_with_budget(Duration::from_millis(40), 1, 32).await;
        let driver = &remote.backend;
        let parts = driver.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        let file = tempfile::NamedTempFile::new().unwrap();
        parts.standby.pressure_from(file.path().into());
        let (request, owner, scope) = standby_request(&remote, "host");
        for high in [1, 0] {
            std::fs::write(
                file.path(),
                json!({
                    "providerId":"cloud","sampledAt":unix_now(),"periods":10,
                    "throttled":0,"memoryHigh":high,"memoryStallPct":0
                })
                .to_string(),
            )
            .unwrap();
            let mut permit = Some(driver.preparation_slot().await);
            assert_eq!(parts.standby.count(), 4);
            for _ in 0..2 {
                assert!(driver
                    .claim_standby(&scope, &mut request.clone(), owner.origin, &mut permit)
                    .await
                    .is_some());
            }
            driver.refill_standby(scope.clone(), &request, &owner);
            assert_eq!(parts.standby.count(), if high == 1 { 3 } else { 4 });
            drop(permit);
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(parts.standby.ready().await);
        }
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn reduced_recovery_window_wakes_other_scopes_after_the_last_release() {
        for names in [["a", "b", "c", "d"], ["d", "c", "b", "a"]] {
            let remote = elastic_fixture(Duration::from_secs(1), 8, 9).await;
            let driver = &remote.backend;
            let parts = driver.remote.as_ref().unwrap();
            parts.standby.record_ready(Duration::from_secs(12));
            let starts = names.map(|owner| standby_request(&remote, owner));
            for (_, _, scope) in &starts {
                parts.standby.observe(scope, remote.fake.as_ref());
            }
            for (request, owner, scope) in &starts {
                driver.refill_standby(scope.clone(), request, owner);
            }
            for i in 1..=8 {
                assert!(driver.destroy_instance(&format!("instance-{i}")).await);
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert_eq!(parts.standby.count(), 2);
            tokio::time::sleep(Duration::from_secs(3)).await;
            assert_eq!(parts.standby.count(), 4);
            assert!(!parts.standby.retry_pending());
            for (mut request, owner, scope) in starts {
                let id = driver
                    .claim_standby(&scope, &mut request, owner.origin, &mut None)
                    .await
                    .expect("a free worker serves another waiting scope");
                assert_eq!(parts.instances.lock()[&id]._lease.owner(), owner.owner);
            }
            driver.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_scope_retries_share_released_slots_in_either_completion_order() {
        for names in [["a", "b"], ["b", "a"]] {
            let remote = elastic_fixture(Duration::from_millis(10), 8, 9).await;
            let driver = &remote.backend;
            let parts = driver.remote.as_ref().unwrap();
            let starts = names.map(|owner| standby_request(&remote, owner));
            for (_, _, scope) in &starts {
                for _ in 0..4 {
                    parts.standby.observe(scope, remote.fake.as_ref());
                }
            }
            for (request, owner, scope) in &starts {
                driver.refill_standby(scope.clone(), request, owner);
            }
            assert_eq!(parts.standby.count(), 0);
            for i in 1..=8 {
                assert!(driver.destroy_instance(&format!("instance-{i}")).await);
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(parts.standby.count(), 4);
            assert!(!parts.standby.retry_pending());
            for (request, owner, scope) in &starts {
                for _ in 0..2 {
                    let id = driver
                        .claim_standby(scope, &mut request.clone(), owner.origin, &mut None)
                        .await
                        .expect("each busy scope gets its share");
                    assert_eq!(parts.instances.lock()[&id]._lease.owner(), owner.owner);
                }
            }
            driver.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_matching_fill_does_not_occupy_two_saturated_preparation_slots() {
        let remote = capped_refill(Duration::from_millis(600), 7).await;
        let driver = &remote.backend;
        let (mut request, owner, scope) = standby_request(&remote, "host");
        let mut busy = Vec::new();
        for _ in 2..MAX_CONCURRENT_PREPARES {
            busy.push(driver.preparation_slot().await);
        }
        let mut permit = Some(driver.preparation_slot().await);
        assert_eq!(driver.prepare_slots.available_permits(), 0);
        let next = {
            let claim = driver.claim_standby(&scope, &mut request, owner.origin, &mut permit);
            tokio::pin!(claim);
            assert!(futures_util::poll!(&mut claim).is_pending());
            let next = tokio::time::timeout(Duration::from_millis(10), driver.preparation_slot())
                .await
                .expect("the next start need not wait for the shared fill");
            assert_eq!(driver.prepare_slots.available_permits(), 0);
            assert!(claim.await.is_some());
            next
        };
        assert!(permit.is_some());
        assert_eq!(driver.prepare_slots.available_permits(), 0);
        drop((next, permit, busy));
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn parked_permits_do_not_delay_a_roomy_start() {
        let remote = capped_refill(Duration::from_secs(2), 2).await;
        let driver = &remote.backend;
        let (mut request, owner, scope) = standby_request(&remote, "host");
        let _busy = driver.preparation_slot().await;
        let mut permit = Some(driver.preparation_slot().await);
        assert_eq!(driver.prepare_slots.available_permits(), 0);
        let start = tokio::time::Instant::now();
        assert!(driver
            .claim_standby(&scope, &mut request, owner.origin, &mut permit)
            .await
            .is_none());
        assert_eq!(start.elapsed(), Duration::ZERO);
        assert!(permit.is_some());
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_first_start_does_not_hide_the_second_arrival_during_refill() {
        let remote = elastic_fixture(Duration::from_millis(500), 1, 9).await;
        let driver = &remote.backend;
        let pool = &driver.remote.as_ref().unwrap().standby;
        let (request, owner, scope) = standby_request(&remote, "host");
        assert_eq!(pool.observe(&scope, remote.fake.as_ref()), 1);
        tokio::time::advance(Duration::from_millis(1200)).await;
        driver.refill_standby(scope.clone(), &request, &owner);
        assert_eq!(pool.count(), 1);
        assert_eq!(pool.observe("other", remote.fake.as_ref()), 1);
        assert_eq!(pool.observe(&scope, remote.fake.as_ref()), 2);
        assert!(pool.ready().await);
        driver.refill_standby(scope, &request, &owner);
        assert!(pool.ready().await);
        assert_eq!(pool.count(), 2);
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_late_fifo_resume_does_not_expire_the_next_callers_blank() {
        let remote = capped_refill(Duration::from_millis(600), 7).await;
        let driver = &remote.backend;
        let (mut request, owner, scope) = standby_request(&remote, "host");
        let mut busy = Vec::new();
        for _ in 2..MAX_CONCURRENT_PREPARES {
            busy.push(driver.preparation_slot().await);
        }
        let mut permit = Some(driver.preparation_slot().await);
        {
            let claim = driver.claim_standby(&scope, &mut request, owner.origin, &mut permit);
            tokio::pin!(claim);
            assert!(futures_util::poll!(&mut claim).is_pending());
            busy.push(driver.preparation_slot().await);
            busy.push(driver.preparation_slot().await);
            assert!(futures_util::poll!(&mut claim).is_pending());
            tokio::time::sleep(Duration::from_secs(2)).await;
            *remote.fake.delay_verification.lock() = true;
            busy.pop();
            assert!(claim.await.is_none());
        }
        assert!(permit.is_some());
        drop(busy);
        *remote.fake.delay_verification.lock() = false;
        assert!(driver
            .claim_standby(&scope, &mut request, owner.origin, &mut permit)
            .await
            .is_some());
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_or_expired_fill_wait_never_frees_the_worker_permit() {
        for cancel in [true, false] {
            let remote = capped_refill(Duration::from_secs(2), 7).await;
            let driver = &remote.backend;
            let (mut request, owner, scope) = standby_request(&remote, "host");
            let mut busy = Vec::new();
            for _ in 2..MAX_CONCURRENT_PREPARES {
                busy.push(driver.preparation_slot().await);
            }
            let mut permit = Some(driver.preparation_slot().await);
            let next = {
                let claim = driver.claim_standby(&scope, &mut request, owner.origin, &mut permit);
                tokio::pin!(claim);
                assert!(futures_util::poll!(&mut claim).is_pending());
                let next = driver.preparation_slot().await;
                if !cancel {
                    tokio::time::sleep(Duration::from_millis(1050)).await;
                    assert!(futures_util::poll!(&mut claim).is_pending());
                    busy.pop();
                    assert!(claim.await.is_none());
                }
                next
            };
            if cancel {
                drop(permit.take());
            } else {
                assert!(permit.is_some());
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(10), driver.preparation_slot())
                    .await
                    .is_err()
            );
            assert_eq!(
                driver.remote.as_ref().unwrap().ledger.view().held.instances,
                8
            );
            drop((busy, next, permit));
            driver.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn saturated_owners_share_the_two_workers_without_duplicating_a_create() {
        let remote = elastic_fixture(Duration::from_secs(2), 8, 17).await;
        let driver = &remote.backend;
        let parts = driver.remote.as_ref().unwrap();
        let permit = driver.preparation_slot().await;
        for (name, expected) in [("first", 1), ("first", 1), ("second", 2), ("third", 2)] {
            let (request, owner, scope) = standby_request(&remote, name);
            parts.standby.observe(&scope, remote.fake.as_ref());
            driver.refill_standby(scope, &request, &owner);
            assert_eq!(parts.standby.count(), expected);
        }
        assert_eq!(parts.ledger.view().held.instances, 10);
        drop(permit);
        driver.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn standby_one_deadline_across_stale_pods() {
        let (remote, _) = standby_fixture(9).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        *remote.fake.prewarm_max_pods.lock() = 4;
        let (mut request, owner, scope) = standby_request(&remote, "host");
        for _ in 0..4 {
            parts.standby.observe(&scope, remote.fake.as_ref());
        }
        remote
            .backend
            .refill_standby(scope.clone(), &request, &owner);
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 4);
        *remote.fake.delay_verification.lock() = true;
        let start = tokio::time::Instant::now();
        assert!(remote
            .backend
            .claim_standby(&scope, &mut request, Origin::Derived, &mut None)
            .await
            .is_none());
        assert!(start.elapsed() <= Duration::from_secs(2));
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn standby_distinct_scopes_can_fill_together() {
        let (remote, _) = standby_fixture(9).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        *remote.fake.prewarm_max_pods.lock() = 4;
        *remote.fake.delay_standby.lock() = true;
        for name in ["second", "third", "fourth"] {
            let (request, owner, scope) = standby_request(&remote, name);
            remote.backend.refill_standby(scope, &request, &owner);
        }
        // One ready, two in flight. Never use the last two permits for a third fill.
        assert_eq!(parts.standby.count(), 3);
        assert_eq!(parts.ledger.view().held.instances, 4);
        remote.backend.drain_standby().await.unwrap();
        assert_eq!(parts.ledger.view().held.instances, 1);
        remote.backend.kill_all().await.unwrap();
    }

    async fn saturated_standby() -> Remote {
        let fake = FakeRemote::new("fake");
        *fake.prewarm_secs.lock() = Some(30);
        *fake.prewarm_max_pods.lock() = 2;
        let mut env = spec(EgressTier::Off, None);
        env.container_env.clear();
        let remote = Remote::new(fake, env.clone(), 3);
        let parts = remote.backend.remote.as_ref().unwrap();
        remote.spawn(remote_config("one", &env)).await.unwrap();
        assert!(parts.standby.ready().await);
        remote.spawn(remote_config("two", &env)).await.unwrap();
        assert_eq!(remote.placement_of("two").unwrap()["prewarmTarget"], 2);
        assert_eq!(parts.ledger.view().held.instances, 2);
        assert_eq!(parts.standby.count(), 0);
        remote
    }

    #[tokio::test(start_paused = true)]
    async fn standby_recovers_a_skipped_refill_after_confirmed_cleanup() {
        let remote = saturated_standby().await;
        let parts = remote.backend.remote.as_ref().unwrap();
        *remote.fake.remove_failures.lock() = 1;
        assert!(!remote.backend.destroy_instance("instance-1").await);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(parts.standby.count(), 0);
        assert_eq!(parts.ledger.view().held.instances, 2);

        assert!(remote.backend.destroy_instance("instance-1").await);
        assert!(remote.backend.destroy_instance("instance-2").await);
        assert_eq!(parts.standby.count(), 0);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 2);
        assert_eq!(parts.ledger.view().held.instances, 2);
        assert_eq!(remote.fake.released.lock().len(), 2);
        let mut request = remote.fake.provisions.lock()[0].clone();
        let owner = ask(&remote, "three");
        let scope = prewarm::scope(parts, &request, &source(), &owner, false).unwrap();
        let recovered = remote
            .backend
            .claim_standby(&scope, &mut request, Origin::Derived, &mut None)
            .await
            .unwrap();
        assert!(remote.backend.destroy_instance(&recovered).await);
        remote.backend.drain_standby().await.unwrap();
        assert_eq!(parts.ledger.view().held.instances, 0);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn adaptive_standby_follows_bursts_and_releases_only_the_deficit() {
        let fake = FakeRemote::new("fake");
        *fake.prewarm_secs.lock() = Some(30);
        *fake.prewarm_max_pods.lock() = 4;
        let mut env = spec(EgressTier::Off, None);
        env.container_env.clear();
        let remote = Remote::new(fake, env.clone(), 9);
        let parts = remote.backend.remote.as_ref().unwrap();
        for id in ["b1", "b2", "b3", "b4"] {
            remote.spawn(remote_config(id, &env)).await.unwrap();
            assert!(parts.standby.ready().await);
        }
        assert_eq!(parts.standby.count(), 4);
        assert_eq!(remote.placement_of("b4").unwrap()["prewarmTarget"], 4);
        assert_eq!(parts.ledger.view().held.instances, 8);
        let mut large = ask(&remote, "large");
        large.request.instances = 3;
        remote.backend.reap_standby(Some(&large));
        assert!(parts.standby.ready().await);
        assert_eq!(parts.standby.count(), 2);
        assert_eq!(parts.ledger.view().held.instances, 6);
        tokio::time::advance(Duration::from_secs(31)).await;
        remote.backend.reap_standby(None);
        assert!(!parts.standby.ready().await);
        assert_eq!(parts.ledger.view().held.instances, 4);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn standby_rejects_mismatches_and_cannot_be_claimed_twice() {
        let (remote, _) = standby_fixture(4).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        let (mut request, mut owner, scope) = standby_request(&remote, "host");
        assert!(prewarm::scope(parts, &request, &source(), &owner, true).is_none());
        owner.owner = "other".into();
        let other = prewarm::scope(parts, &request, &source(), &owner, false).unwrap();
        assert_ne!(scope, other);
        assert!(remote
            .backend
            .claim_standby(&other, &mut request, Origin::Derived, &mut None)
            .await
            .is_none());
        let mut changed = request.clone();
        changed.size.memory_mib += 128;
        assert!(remote
            .backend
            .claim_standby(&scope, &mut changed, Origin::Derived, &mut None)
            .await
            .is_none());
        let mut second = request.clone();
        let (mut first_permit, mut second_permit) = (None, None);
        let (a, b) = tokio::join!(
            remote
                .backend
                .claim_standby(&scope, &mut request, Origin::Derived, &mut first_permit),
            remote
                .backend
                .claim_standby(&scope, &mut second, Origin::Derived, &mut second_permit)
        );
        assert_ne!(a.is_some(), b.is_some());
        assert_eq!(parts.ledger.view().held.instances, 2);
        assert!(remote.backend.destroy_instance(&a.or(b).unwrap()).await);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn standby_expiry_holds_capacity_until_removal_is_confirmed() {
        let (remote, _) = standby_fixture(4).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        *remote.fake.remove_failures.lock() = 10;
        tokio::time::advance(Duration::from_secs(31)).await;
        remote.backend.sweep_remote_instances().await;
        assert!(parts.standby.ready().await);
        assert_eq!(parts.ledger.view().held.instances, 2);
        let (mut request, _, scope) = standby_request(&remote, "host");
        assert!(remote
            .backend
            .claim_standby(&scope, &mut request, Origin::Derived, &mut None)
            .await
            .is_none());
        assert!(remote.backend.drain_standby().await.is_err());
        *remote.fake.remove_failures.lock() = 0;
        remote.backend.sweep_remote_instances().await;
        assert!(!parts.standby.ready().await);
        assert_eq!(parts.ledger.view().held.instances, 1);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn standby_skips_capacity_pressure_and_dynamic_environment() {
        let (remote, _) = standby_fixture(2).await;
        assert!(
            !remote
                .backend
                .remote
                .as_ref()
                .unwrap()
                .standby
                .ready()
                .await
        );
        remote.backend.kill_all().await.unwrap();

        let fake = FakeRemote::new("fake");
        *fake.prewarm_secs.lock() = Some(30);
        let env = spec(EgressTier::Off, None);
        assert!(!env.container_env.is_empty());
        let remote = Remote::new(fake, env.clone(), 5);
        remote.spawn(remote_config("first", &env)).await.unwrap();
        assert!(
            !remote
                .backend
                .remote
                .as_ref()
                .unwrap()
                .standby
                .ready()
                .await
        );
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn standby_yields_while_the_pod_is_still_starting() {
        let fake = FakeRemote::new("fake");
        *fake.prewarm_secs.lock() = Some(30);
        *fake.delay_standby.lock() = true;
        let mut env = spec(EgressTier::Off, None);
        env.container_env.clear();
        let remote = Remote::new(fake, env.clone(), 3);
        remote.spawn(remote_config("first", &env)).await.unwrap();
        remote
            .until("in-flight fill", |r| r.fake.provisions.lock().len() == 2)
            .await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert_eq!(parts.ledger.view().held.instances, 2);
        let mut demand = ask(&remote, "large");
        demand.request.instances = 2;
        let lease = remote
            .backend
            .remote_lease(
                &demand,
                tokio::time::Instant::now() + Duration::from_secs(10),
                &mut None,
            )
            .await
            .expect("the larger request should preempt standby readiness");
        assert_eq!(parts.ledger.view().held.instances, 3);
        assert!(!parts.standby.ready().await);
        assert!(remote.fake.removed.lock().contains(&"instance-2".into()));
        drop(lease);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn standby_yields_to_a_larger_foreground_start() {
        let (remote, _) = standby_fixture(3).await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.standby.ready().await);
        let mut demand = ask(&remote, "large");
        demand.request.instances = 2;
        remote.backend.reap_standby(Some(&demand));
        assert!(!parts.standby.ready().await);
        assert_eq!(parts.ledger.view().held.instances, 1);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn speculative_pool_only_hands_out_a_pristine_pod_once() {
        let fake = FakeRemote::new("fake");
        *fake.prewarm_secs.lock() = Some(30);
        let mut env = spec(EgressTier::Off, None);
        env.container_env.clear();
        let remote = Remote::new(fake.clone(), env.clone(), 4);
        remote.spawn(remote_config("first", &env)).await.unwrap();
        assert!(
            remote
                .backend
                .remote
                .as_ref()
                .unwrap()
                .standby
                .ready()
                .await
        );
        assert_eq!(fake.provisions.lock().len(), 2);
        assert_eq!(
            fake.released.lock().len(),
            1,
            "standby never starts the supervisor"
        );
        assert_eq!(
            remote
                .backend
                .remote
                .as_ref()
                .unwrap()
                .ledger
                .view()
                .held
                .instances,
            2
        );
        remote.spawn(remote_config("second", &env)).await.unwrap();
        assert_eq!(fake.released.lock()[1], "instance-2");
        assert_eq!(remote.placement_of("second").unwrap()["prewarmed"], true);
        let mut next = remote_config("different", &env);
        if let Some(SandboxPlacement::Container {
            workspace: Some(source),
            ..
        }) = next.sandbox.as_mut()
        {
            source.branch = "cognia/other".into();
        }
        remote.spawn(next).await.unwrap();
        assert_ne!(remote.placement_of("different").unwrap()["prewarmed"], true);
        assert_eq!(
            fake.released.lock().iter().collect::<BTreeSet<_>>().len(),
            3
        );
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn trusted_workspace_ports_survive_remote_boot_scrubbing_and_exec() {
        super::super::tests::install_port_provider();
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 2);
        let mut config = remote_config("port-agent", &environment);
        config.cwd = Some(super::super::tests::PORT_CWD.into());
        config.env.insert("PORT".into(), "9999".into());
        remote.spawn(config).await.unwrap();
        let request = remote.fake.provisions.lock()[0].clone();
        let boot = super::super::tests::decode_agent_environment(&request.supervisor_env);
        assert!(boot.spawn_env.is_empty());
        assert_eq!(boot.workspace_env["PORT"], "41000");
        let exec = remote
            .fake
            .execs
            .lock()
            .iter()
            .find(|exec| exec.command.iter().any(|arg| arg == "connect-agent"))
            .unwrap()
            .clone();
        let runtime = super::super::tests::decode_agent_environment(&exec.env);
        assert_eq!(runtime.spawn_env["PORT"], "9999");
        assert_eq!(runtime.workspace_env, boot.workspace_env);
        assert_eq!(exec.workspace_env, boot.workspace_env);
        remote.exit_session();
    }

    #[tokio::test]
    async fn real_provider_frontend_leases_reach_remote_boot_and_exec_unchanged() {
        for kind in ["project-root", "desktop-session"] {
            let (cwd, expected) = super::super::tests::real_workspace_env_fixture(kind);
            let environment = spec(EgressTier::Off, None);
            let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 2);
            let mut config = remote_config("real-port-agent", &environment);
            config.cwd = Some(cwd.path().to_string_lossy().into_owned());
            config.env.insert("PORT".into(), "9999".into());
            remote.spawn(config).await.unwrap();
            let request = remote.fake.provisions.lock()[0].clone();
            let boot = super::super::tests::decode_agent_environment(&request.supervisor_env);
            assert!(boot.spawn_env.is_empty());
            assert_eq!(boot.workspace_env, expected);
            let exec = remote.fake.execs.lock().iter()
                .find(|exec| exec.command.iter().any(|arg| arg == "connect-agent"))
                .unwrap().clone();
            let runtime = super::super::tests::decode_agent_environment(&exec.env);
            assert_eq!(runtime.workspace_env, expected);
            assert_eq!(exec.workspace_env, expected);
            remote.exit_session();
        }
    }

    #[tokio::test]
    async fn only_ready_release_health_for_this_runtime_skips_the_probe() {
        for reply in [
            None,
            Some((true, false)),
            Some((false, true)),
            Some((true, true)),
        ] {
            let fake = FakeRemote::with("fake", |fake| fake.release_health = reply);
            let env = spec(EgressTier::Off, None);
            let remote = Remote::new(fake, env.clone(), 2);
            remote.spawn(remote_config("agent-1", &env)).await.unwrap();
            assert_eq!(remote.fake.released.lock().len(), 1);
            let actions = remote.fake.actions();
            assert_eq!(actions.last().unwrap(), "connect-agent");
            assert_eq!(
                actions.iter().any(|a| a == "health"),
                reply != Some((true, true))
            );
            remote.exit_session();
        }
    }

    #[tokio::test]
    async fn a_cold_remote_spawn_provisions_probes_clones_releases_and_connects() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 2);
        let id = remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        assert_eq!(id, "agent-1");

        let provisions = remote.fake.provisions.lock().clone();
        assert_eq!(provisions.len(), 1);
        let request = &provisions[0];
        assert_eq!(request.image.digest, environment.image.registry_image().unwrap().digest);
        assert_eq!(request.bundle.repository, "cognia/agent-bundle");
        assert_eq!(request.tier, IsolationTier::Vm);
        assert_eq!(request.egress.tier, EgressTier::Off);
        assert!(request.egress.domains.is_empty());
        assert_eq!(request.lifetime, Duration::from_secs(3600));
        assert_eq!(request.supervisor[1], "serve");
        assert!(request.supervisor.windows(2).any(|pair| pair[0] == "--runtime-key"));
        assert_eq!(request.labels[PROVIDER_LABEL], "cloud");
        assert!(request.labels.contains_key(EXPIRES_AT_LABEL));
        assert!(!request.labels.contains_key(PERSISTENT_RUNTIME_LABEL));
        assert!(request.name.starts_with("cognia-dep1-"));
        // The boot environment carries no task credential.
        assert!(!request.supervisor_env.join("\n").contains("sk-test"));

        assert_eq!(
            remote.fake.actions(),
            vec!["probe", "bridge-service", "git", "git", "git", "health", "connect-agent"]
        );
        let git = remote.fake.git_calls();
        assert!(git[0].contains(&"clone".to_string()));
        assert!(git[0].contains(&format!("http://127.0.0.1:{GIT_PROXY_SANDBOX_PORT}/repo.git")));
        assert!(git[0].windows(2).any(|pair| pair == ["--branch", "main"]));
        assert!(git[1].windows(2).any(|pair| pair == ["-B", "cognia/task-1"]));
        assert_eq!(remote.fake.released.lock().clone(), vec!["instance-1".to_string()]);

        // Nothing the sandbox is handed carries the upstream credential.
        for exec in remote.fake.execs.lock().iter() {
            assert!(!exec.command.join(" ").contains(TOKEN));
            assert!(!exec.env.join(" ").contains(TOKEN));
        }

        let placement = &remote.events(PLACEMENT_CHANNEL)[0]["placement"];
        assert_eq!(placement["driver"], "fake");
        assert_eq!(placement["provider"], "cloud");
        assert_eq!(placement["isolationTier"], "vm");
        assert_eq!(placement["egress"]["enforced"], true);
        assert_eq!(placement["workspace"]["branch"], "cognia/task-1");
        assert!(!placement.to_string().contains(TOKEN));
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn an_ended_session_publishes_its_branch_and_releases_an_ephemeral_instance() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        remote.fake.answer_git(
            "rev-parse",
            vec![
                GitAnswer { stdout: format!("{}\n", "a".repeat(40)), code: 0 },
                GitAnswer { stdout: format!("{}\n", "b".repeat(40)), code: 0 },
            ],
        );
        remote.fake.answer_git(
            "status",
            vec![GitAnswer { stdout: " M src/main.rs\n".into(), code: 0 }],
        );
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the instance to be released", |remote| {
                remote.fake.removed.lock().contains(&"instance-1".to_string())
            })
            .await;

        let calls = remote.fake.git_calls();
        let subcommands: Vec<String> = calls
            .iter()
            .map(|call| {
                call.iter()
                    .skip(1)
                    .scan(false, |skip, arg| {
                        let current = *skip;
                        *skip = arg == "-c" || arg == "-C";
                        Some((current, arg.clone()))
                    })
                    .find(|(skipped, arg)| !skipped && arg != "-c" && arg != "-C")
                    .map(|(_, arg)| arg)
                    .unwrap_or_default()
            })
            .collect();
        assert_eq!(
            subcommands,
            vec!["clone", "checkout", "rev-parse", "status", "add", "commit", "rev-parse", "push"]
        );
        let push = calls.last().unwrap();
        assert!(push.contains(&"HEAD:refs/heads/cognia/task-1".to_string()));
        let publish = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[0];
        assert_eq!(publish["agentId"], "agent-1");
        assert_eq!(publish["publish"]["pushed"], true);
        assert_eq!(publish["publish"]["commit"], "b".repeat(40));
        assert_eq!(publish["publish"]["branch"], "cognia/task-1");
        // The slot came back: a second spawn provisions without waiting.
        remote.spawn(remote_config("agent-2", &environment)).await.unwrap();
        assert_eq!(remote.fake.provisions.lock().len(), 2);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn an_unchanged_workspace_is_not_pushed() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the publish report", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        let publish = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"];
        assert_eq!(publish["pushed"], false);
        assert_eq!(publish["code"], "nothing_to_publish");
        assert!(!remote
            .fake
            .git_calls()
            .iter()
            .any(|call| call.contains(&"push".to_string())));
    }

    fn answer(stdout: &str, code: i64) -> GitAnswer {
        GitAnswer { stdout: stdout.into(), code }
    }

    /// A workspace the agent changed: cloned at `a…`, committed as `b…`,
    /// clean once the publish has committed it.
    fn changed_workspace(fake: &FakeRemote) {
        fake.answer_git(
            "rev-parse",
            vec![answer(&format!("{}\n", "a".repeat(40)), 0), answer(&format!("{}\n", "b".repeat(40)), 0)],
        );
        fake.answer_git("status", vec![answer(" M src/main.rs\n", 0), answer("", 0)]);
    }

    fn recovery_files(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir.join(RECOVERY_DIR))
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.file_name().to_string_lossy().to_string())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[tokio::test]
    async fn a_refused_push_keeps_the_work_in_a_host_bundle_before_the_instance_goes() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        changed_workspace(&remote.fake);
        remote.fake.answer_git("push", vec![answer("! [rejected] (non-fast-forward)", 1)]);
        remote.fake.answer_git("rev-list", vec![answer("2\n", 0)]);
        remote.fake.answer_git("bundle", vec![answer("# v2 git bundle\n", 0)]);
        remote.spawn(remote_config("agent/1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the instance to be released", |remote| {
                remote.fake.removed.lock().contains(&"instance-1".to_string())
            })
            .await;

        let publish = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"];
        assert_eq!(publish["pushed"], false);
        assert_eq!(publish["code"], "sandbox_workspace_push_refused");
        assert!(publish.get("held").is_none(), "kept work does not hold the instance");
        let record = DeliveryStore::new(data.path()).list(Some("agent/1"), None).unwrap().remove(0);
        assert_eq!(record.publish_state, crate::delivery::PublishState::SavedBundle);
        assert_eq!(record.cleanup_state, CleanupState::Destroyed);
        let recovery = &publish["recovery"];
        assert_eq!(record.publish["recovery"]["bundle"], recovery["bundle"]);
        assert_eq!(recovery["commit"], "b".repeat(40));
        assert_eq!(recovery["commits"], 2);
        let bundle = PathBuf::from(recovery["bundle"].as_str().unwrap());
        assert!(bundle.starts_with(data.path().join(RECOVERY_DIR)));
        assert_eq!(std::fs::read(&bundle).unwrap(), b"# v2 git bundle\n");

        let manifest: Value =
            serde_json::from_slice(&std::fs::read(bundle.with_extension("json")).unwrap()).unwrap();
        assert_eq!(manifest["agentId"], "agent/1");
        assert_eq!(manifest["branch"], "cognia/task-1");
        assert_eq!(manifest["remoteUrl"], "https://github.com/acme/app.git");
        assert_eq!(manifest["baseCommit"], "a".repeat(40));
        assert_eq!(manifest["publish"]["code"], "sandbox_workspace_push_refused");
        assert!(manifest["restore"].as_str().unwrap().ends_with("HEAD:cognia/task-1"));
        assert!(!manifest.to_string().contains(TOKEN), "the upstream credential stays out");
        // Exactly the bundle and its manifest, named from a sanitized id.
        let files = recovery_files(data.path());
        assert_eq!(files.len(), 2, "{files:?}");
        assert!(files.iter().all(|name| name.starts_with("agent_1-bbbbbbbbbbbb-")));

        let bundle_call = remote
            .fake
            .git_calls()
            .into_iter()
            .find(|call| call.contains(&"bundle".to_string()))
            .unwrap();
        assert!(bundle_call
            .windows(6)
            .any(|args| args == ["bundle", "create", "-", "HEAD", "--not", "--remotes"]));
    }

    #[tokio::test(start_paused = true)]
    async fn delivery_history_survives_reused_agent_ids_and_tracks_idle_cleanup() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        for count in 1..=2 {
            changed_workspace(&remote.fake);
            if count == 2 {
                remote
                    .fake
                    .answer_git("rev-parse", vec![answer(&"b".repeat(40), 0)]);
            }
            remote
                .spawn(remote_config("reused-agent", &environment))
                .await
                .unwrap();
            remote.exit_session();
            remote
                .until("a durable completed session", |_| {
                    let records = DeliveryStore::new(data.path())
                        .list(Some("reused-agent"), None)
                        .unwrap();
                    records.len() == count
                        && records.iter().all(|record| {
                            record.publish_state == crate::delivery::PublishState::Pushed
                        })
                })
                .await;
        }
        let records = DeliveryStore::new(data.path()).list(None, None).unwrap();
        assert_ne!(records[0].id, records[1].id);
        let placements = remote.events(PLACEMENT_CHANNEL);
        assert_ne!(
            placements[0]["placement"]["deliveryRecordId"],
            placements[1]["placement"]["deliveryRecordId"]
        );
        assert!(placements.iter().all(|event| records
            .iter()
            .any(|record| event["placement"]["deliveryRecordId"] == record.id)));
        assert!(records.iter().all(|r| r.commit.as_deref()
            == Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
            && r.cleanup_state == CleanupState::Retained));
        let journal = data.path().join(crate::delivery::DELIVERY_DIR);
        std::fs::rename(&journal, data.path().join("saved-journal")).unwrap();
        std::fs::write(&journal, "cleanup journal unavailable").unwrap();
        tokio::time::advance(Duration::from_secs(601)).await;
        remote.backend.sweep_remote_instances().await;
        assert!(remote
            .fake
            .removed
            .lock()
            .contains(&"instance-1".to_string()));
        assert_eq!(
            remote.backend.remote.as_ref().unwrap().snapshot(),
            (1, 0),
            "cleanup journal failure stays tracked for retry"
        );
        std::fs::remove_file(&journal).unwrap();
        std::fs::rename(data.path().join("saved-journal"), &journal).unwrap();
        tokio::time::advance(DESTROY_RETRY_BASE + Duration::from_secs(1)).await;
        remote.backend.sweep_remote_instances().await;
        let records = DeliveryStore::new(data.path()).list(None, None).unwrap();
        assert!(records
            .iter()
            .all(|r| r.cleanup_state == CleanupState::Destroyed && r.revision >= 2));
        assert!(remote
            .events(WORKSPACE_PUBLISH_CHANNEL)
            .iter()
            .filter(|e| e["publish"].get("deliveryRecordError").is_none())
            .all(|e| e["publish"]["deliveryRecord"].is_object()));
    }

    #[tokio::test(start_paused = true)]
    async fn durable_held_deadline_and_destroy_retries_are_recorded() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        std::fs::write(data.path().join(RECOVERY_DIR), "cannot export").unwrap();
        changed_workspace(&remote.fake);
        remote.fake.answer_git("push", vec![answer("refused", 128)]);
        *remote.fake.remove_failures.lock() = 1;
        remote
            .spawn(remote_config("agent-1", &environment))
            .await
            .unwrap();
        remote.exit_session();
        remote
            .until("a durable held delivery", |_| {
                DeliveryStore::new(data.path()).list(None, None).unwrap()[0].publish_state
                    == crate::delivery::PublishState::Held
            })
            .await;
        tokio::time::advance(Duration::from_secs(3601)).await;
        remote.backend.sweep_remote_instances().await;
        remote
            .until("a durable destroy retry", |_| {
                DeliveryStore::new(data.path()).list(None, None).unwrap()[0].cleanup_state
                    == CleanupState::DestroyRetrying
            })
            .await;
        let record = DeliveryStore::new(data.path())
            .list(None, None)
            .unwrap()
            .remove(0);
        assert_eq!(
            record.publish_state,
            crate::delivery::PublishState::Discarded
        );
        tokio::time::advance(DESTROY_RETRY_BASE + Duration::from_secs(1)).await;
        remote.backend.sweep_remote_instances().await;
        assert_eq!(
            DeliveryStore::new(data.path()).list(None, None).unwrap()[0].cleanup_state,
            CleanupState::Destroyed
        );
    }

    #[tokio::test(start_paused = true)]
    async fn startup_sweep_ignores_this_process_during_provisioning() {
        let remote = Remote::new(FakeRemote::new("fake"), spec(EgressTier::Off, None), 1);
        let config = &remote.backend.config;
        let mut labels = ownership_labels("new", &config.instance_id, &config.deployment_id);
        labels.insert(PROVIDER_LABEL.into(), "cloud".into());
        remote.fake.instances.lock().insert("new".into(), (labels, true));
        assert!(remote.backend.reap_orphans().await.unwrap().is_empty());
        assert!(remote.fake.instances.lock().contains_key("new"));
        assert_eq!(remote.backend.remote.as_ref().unwrap().snapshot(), (0, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn startup_listing_cannot_mark_a_concurrent_delivery_destroyed() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        let listing = Arc::new(tokio::sync::Notify::new());
        *remote.fake.list_gate.lock() = Some(listing.clone());
        let sweep = remote.backend.reap_orphans();
        tokio::pin!(sweep);
        tokio::select! {
            biased;
            _ = &mut sweep => panic!("expected the startup sweep to wait for its provider"),
            _ = std::future::ready(()) => {}
        }
        assert!(remote.fake.list_gate.lock().is_none());
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        let before = DeliveryStore::new(data.path()).list(None, None).unwrap().remove(0);
        assert_ne!(before.cleanup_state, CleanupState::Destroyed);
        listing.notify_one();
        assert!(sweep.await.unwrap().is_empty());
        let after = DeliveryStore::new(data.path()).list(None, None).unwrap().remove(0);
        assert_eq!(after.cleanup_state, before.cleanup_state);
        assert_eq!(after.publish_state, before.publish_state);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn restart_reconciles_orphan_delivery_and_retries_refused_cleanup() {
        let environment = spec(EgressTier::Off, None);
        let fake = FakeRemote::new("fake");
        let remote = Remote::new(fake.clone(), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        std::fs::write(data.path().join(RECOVERY_DIR), "cannot export").unwrap();
        changed_workspace(&fake);
        fake.answer_git("push", vec![answer("refused", 128)]);
        remote
            .spawn(remote_config("agent-1", &environment))
            .await
            .unwrap();
        remote.exit_session();
        remote
            .until("a held delivery", |_| {
                DeliveryStore::new(data.path()).list(None, None).unwrap()[0].publish_state
                    == crate::delivery::PublishState::Held
            })
            .await;
        drop(remote);
        *fake.remove_failures.lock() = 1;
        let restarted = Remote::new(fake, environment, 1);
        restarted.backend.configure_publish_recovery(data.path());
        let record = DeliveryStore::new(data.path())
            .list(None, None)
            .unwrap()
            .remove(0);
        let path = data
            .path()
            .join(crate::delivery::DELIVERY_DIR)
            .join(format!("{}.json", record.id));
        let original = std::fs::read(&path).unwrap();
        std::fs::write(&path, "corrupt").unwrap();
        restarted.backend.reap_orphans().await.unwrap();
        assert!(
            restarted.fake.removed.lock().is_empty(),
            "unreadable history does not authorize destructive reconciliation"
        );
        assert_eq!(*restarted.fake.remove_failures.lock(), 1);
        std::fs::write(&path, original).unwrap();
        restarted.backend.reap_orphans().await.unwrap();
        assert_eq!(
            DeliveryStore::new(data.path()).list(None, None).unwrap()[0].cleanup_state,
            CleanupState::DestroyRetrying
        );
        tokio::time::advance(DESTROY_RETRY_BASE + Duration::from_secs(1)).await;
        restarted.backend.sweep_remote_instances().await;
        let record = DeliveryStore::new(data.path())
            .list(None, None)
            .unwrap()
            .remove(0);
        assert_eq!(record.cleanup_state, CleanupState::Destroyed);
        assert_eq!(
            record.publish_state,
            crate::delivery::PublishState::Discarded
        );
    }

    #[tokio::test(start_paused = true)]
    async fn recovered_persistent_hold_is_kept_past_idle_and_delivered_by_next_session() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let fake = FakeRemote::new("fake");
        let remote = Remote::new(fake.clone(), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        std::fs::write(data.path().join(RECOVERY_DIR), "cannot export").unwrap();
        changed_workspace(&fake);
        fake.answer_git("push", vec![answer("refused", 128)]);
        remote
            .spawn(remote_config("old-agent", &environment))
            .await
            .unwrap();
        remote.exit_session();
        remote
            .until("a durable hold", |_| {
                DeliveryStore::new(data.path()).list(None, None).unwrap()[0].publish_state
                    == crate::delivery::PublishState::Held
            })
            .await;
        drop(remote);
        let restarted = Remote::new(fake.clone(), environment.clone(), 1);
        restarted.backend.configure_publish_recovery(data.path());
        restarted.backend.reap_orphans().await.unwrap();
        tokio::time::advance(Duration::from_secs(601)).await;
        restarted.backend.sweep_remote_instances().await;
        restarted
            .until("the failed retry to settle", |remote| {
                !remote.backend.remote.as_ref().unwrap().instances.lock()["instance-1"]
                    .held
                    .as_ref()
                    .unwrap()
                    .in_flight
            })
            .await;
        assert!(
            fake.removed.lock().is_empty(),
            "recovered hold outlives the idle limit"
        );
        fake.answer_git("push", vec![answer("", 0)]);
        fake.answer_git("rev-parse", vec![answer(&"b".repeat(40), 0)]);
        restarted
            .spawn(remote_config("new-agent", &environment))
            .await
            .unwrap();
        restarted.exit_session();
        restarted
            .until("both historical sessions to be delivered", |_| {
                let records = DeliveryStore::new(data.path()).list(None, None).unwrap();
                records.len() == 2
                    && records
                        .iter()
                        .all(|record| record.publish_state == crate::delivery::PublishState::Pushed)
            })
            .await;
    }

    #[tokio::test(start_paused = true)]
    async fn work_an_earlier_process_left_is_delivered_by_a_session_that_precedes_the_sweep() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let fake = FakeRemote::new("fake");
        let remote = Remote::new(fake.clone(), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        std::fs::write(data.path().join(RECOVERY_DIR), "cannot export").unwrap();
        changed_workspace(&fake);
        fake.answer_git("push", vec![answer("refused", 128)]);
        remote.spawn(remote_config("old-agent", &environment)).await.unwrap();
        remote.exit_session();
        let records = || DeliveryStore::new(data.path()).list(None, None).unwrap();
        remote
            .until("a durable hold", |_| {
                records()[0].publish_state == crate::delivery::PublishState::Held
            })
            .await;
        drop(remote);

        let restarted = Remote::new(fake.clone(), environment.clone(), 1);
        restarted.backend.configure_publish_recovery(data.path());
        fake.answer_git("push", vec![answer("", 0)]);
        fake.answer_git("rev-parse", vec![answer(&"b".repeat(40), 0)]);
        restarted.spawn(remote_config("new-agent", &environment)).await.unwrap();
        assert_eq!(fake.provisions.lock().len(), 1);
        restarted.exit_session();
        restarted
            .until("the work of both sessions to be delivered", |_| {
                records().len() == 2
                    && records()
                        .iter()
                        .all(|record| record.publish_state == crate::delivery::PublishState::Pushed)
            })
            .await;
    }

    #[tokio::test(start_paused = true)]
    async fn journal_write_failure_is_reported_instead_of_claiming_durability() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        changed_workspace(&remote.fake);
        remote
            .spawn(remote_config("agent-1", &environment))
            .await
            .unwrap();
        let journal = data.path().join(crate::delivery::DELIVERY_DIR);
        std::fs::rename(&journal, data.path().join("old-journal")).unwrap();
        std::fs::write(&journal, "disk unavailable").unwrap();
        remote.exit_session();
        remote
            .until("the journal failure report", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        let event = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"];
        assert_eq!(
            event["deliveryRecordError"]["code"],
            "sandbox_delivery_store_failed"
        );
        assert!(event.get("deliveryRecord").is_none());
        assert_eq!(
            event["deliveryRecordId"],
            remote.events(PLACEMENT_CHANNEL)[0]["placement"]["deliveryRecordId"]
        );
        assert_eq!(event["pushed"], true);
        assert!(
            remote.fake.removed.lock().is_empty(),
            "known outcome is journaled before cleanup"
        );
        std::fs::remove_file(&journal).unwrap();
        std::fs::rename(data.path().join("old-journal"), &journal).unwrap();
        tokio::time::advance(DESTROY_RETRY_BASE + Duration::from_secs(1)).await;
        remote.backend.sweep_remote_instances().await;
        let record = DeliveryStore::new(data.path())
            .list(None, None)
            .unwrap()
            .remove(0);
        assert_eq!(record.publish_state, crate::delivery::PublishState::Pushed);
        assert_eq!(record.cleanup_state, CleanupState::Destroyed);
    }

    #[tokio::test]
    async fn a_failed_bundle_leaves_no_partial_file_and_holds_the_instance() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        changed_workspace(&remote.fake);
        remote.fake.answer_git("push", vec![answer("", 1)]);
        remote.fake.answer_git("rev-list", vec![answer("1\n", 0)]);
        remote.fake.answer_git("bundle", vec![answer("partial", 128)]);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the publish report", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        let publish = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"];
        assert_eq!(publish["held"], true);
        assert_eq!(publish["recovery"]["code"], "sandbox_workspace_recovery_failed");
        assert!(recovery_files(data.path()).is_empty(), "no partial bundle is left behind");
        assert!(remote.fake.removed.lock().is_empty());
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn changes_that_could_not_be_committed_are_not_nothing_to_preserve() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        // The commit fails, so the tree stays dirty and nothing is ahead of
        // the remote: a bundle would hold none of the agent's work.
        remote.fake.answer_git("status", vec![answer(" M src/main.rs\n", 0)]);
        remote.fake.answer_git("commit", vec![answer("fatal: unable to write index", 128)]);
        remote.fake.answer_git("rev-list", vec![answer("0\n", 0)]);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the publish report", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        let publish = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"];
        assert_eq!(publish["code"], "sandbox_workspace_publish_failed");
        assert_eq!(publish["recovery"]["code"], "sandbox_workspace_recovery_failed");
        assert_eq!(publish["held"], true);
        assert!(remote.fake.removed.lock().is_empty(), "uncommitted work is not destroyed");
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_that_reuses_a_held_workspace_delivers_the_earlier_work_too() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 2);
        changed_workspace(&remote.fake);
        remote
            .fake
            .answer_git("push", vec![answer("unable to access", 128), answer("", 0)]);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the first publish report", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        assert_eq!(remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"]["held"], true);

        remote.spawn(remote_config("agent-2", &environment)).await.unwrap();
        assert_eq!(remote.fake.provisions.lock().len(), 1, "the held workspace is reused");
        // No retry runs under the new session, even past the retry interval.
        tokio::time::advance(PUBLISH_RETRY_INTERVAL * 2).await;
        remote.backend.sweep_remote_instances().await;
        let pushes = || {
            remote
                .fake
                .git_calls()
                .iter()
                .filter(|call| call.contains(&"push".to_string()))
                .count()
        };
        assert_eq!(pushes(), 1);

        remote.exit_session();
        remote
            .until("both sessions to hear of the push", |remote| {
                remote.events(WORKSPACE_PUBLISH_CHANNEL).len() == 3
            })
            .await;
        let events = remote.events(WORKSPACE_PUBLISH_CHANNEL);
        let mut delivered: Vec<&str> = events[1..]
            .iter()
            .map(|event| {
                assert_eq!(event["publish"]["pushed"], true);
                event["agentId"].as_str().unwrap()
            })
            .collect();
        delivered.sort();
        assert_eq!(delivered, vec!["agent-1", "agent-2"]);
        assert!(remote.backend.remote.as_ref().unwrap().instances.lock()["instance-1"]
            .held
            .is_none());
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn work_already_on_the_remote_needs_no_bundle() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let data = tempfile::tempdir().unwrap();
        remote.backend.configure_publish_recovery(data.path());
        changed_workspace(&remote.fake);
        remote.fake.answer_git("push", vec![answer("", 1)]);
        remote.fake.answer_git("rev-list", vec![answer("0\n", 0)]);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the instance to be released", |remote| {
                remote.fake.removed.lock().contains(&"instance-1".to_string())
            })
            .await;
        let publish = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"];
        assert_eq!(publish["recovery"]["code"], "nothing_to_preserve");
        assert!(recovery_files(data.path()).is_empty());
        assert!(!remote
            .fake
            .git_calls()
            .iter()
            .any(|call| call.contains(&"bundle".to_string())));
    }

    #[tokio::test(start_paused = true)]
    async fn undelivered_work_holds_the_instance_until_a_retry_pushes_it() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        changed_workspace(&remote.fake);
        // No recovery directory: the work exists only on the instance.
        remote
            .fake
            .answer_git("push", vec![answer("unable to access", 128), answer("", 0)]);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the first publish report", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        let first = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"];
        assert_eq!(first["pushed"], false);
        assert_eq!(first["held"], true);
        assert_eq!(first["recovery"]["code"], "sandbox_workspace_recovery_unavailable");
        assert!(remote.fake.removed.lock().is_empty(), "the only copy is not destroyed");

        tokio::time::advance(PUBLISH_RETRY_INTERVAL + Duration::from_secs(1)).await;
        remote.backend.sweep_remote_instances().await;
        remote
            .until("the retried push and the release", |remote| {
                remote.events(WORKSPACE_PUBLISH_CHANNEL).len() == 2
                    && remote.fake.removed.lock().contains(&"instance-1".to_string())
            })
            .await;
        let second = &remote.events(WORKSPACE_PUBLISH_CHANNEL)[1]["publish"];
        assert_eq!(second["pushed"], true);
        assert_eq!(second["commit"], "b".repeat(40));
        assert_eq!(remote.backend.remote.as_ref().unwrap().snapshot(), (0, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn held_work_still_undelivered_at_the_deadline_is_reported_discarded() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        changed_workspace(&remote.fake);
        remote.fake.answer_git("push", vec![answer("unable to access", 128)]);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the first publish report", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        tokio::time::advance(Duration::from_secs(3601)).await;
        remote.backend.sweep_remote_instances().await;
        remote
            .until("the instance to be destroyed", |remote| {
                remote.fake.removed.lock().contains(&"instance-1".to_string())
            })
            .await;
        let events = remote.events(WORKSPACE_PUBLISH_CHANNEL);
        assert_eq!(events.len(), 2, "a failed retry is silent; the discard is not");
        assert_eq!(events[1]["publish"]["discarded"], true);
        assert_eq!(events[1]["publish"]["pushed"], false);
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_destroy_keeps_the_slot_and_is_retried() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        *remote.fake.remove_failures.lock() = 2;
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the first destroy attempt", |remote| *remote.fake.remove_failures.lock() == 1)
            .await;
        let parts = remote.backend.remote.as_ref().unwrap();
        assert_eq!(parts.snapshot(), (1, 0), "still tracked: it may still be billed");
        assert_eq!(
            parts.ledger.view().held.instances,
            1,
            "its lease stays taken"
        );
        assert!(remote.fake.instances.lock().contains_key("instance-1"));

        tokio::time::advance(DESTROY_RETRY_BASE + Duration::from_secs(1)).await;
        remote.backend.sweep_remote_instances().await;
        remote
            .until("the second attempt", |remote| *remote.fake.remove_failures.lock() == 0)
            .await;
        assert_eq!(parts.snapshot(), (1, 0));
        let retry = parts.instances.lock()["instance-1"]
            .destroy_retry
            .as_ref()
            .map(|retry| retry.attempts);
        assert_eq!(retry, Some(2));

        tokio::time::advance(DESTROY_RETRY_BASE * 2 + Duration::from_secs(1)).await;
        remote.backend.sweep_remote_instances().await;
        remote
            .until("the instance to be destroyed", |remote| {
                remote.fake.removed.lock().contains(&"instance-1".to_string())
            })
            .await;
        assert_eq!(parts.snapshot(), (0, 0));
        assert_eq!(parts.ledger.view().held, Resources::default());
    }

    #[tokio::test(start_paused = true)]
    async fn a_workspace_whose_instance_is_still_being_removed_is_not_reused() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 2);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the first session to finish", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        *remote.fake.remove_failures.lock() = 2;
        tokio::time::advance(Duration::from_secs(601)).await;
        remote.backend.sweep_remote_instances().await;
        remote
            .until("the idle destroy to be refused", |remote| {
                *remote.fake.remove_failures.lock() == 1
            })
            .await;

        let error = remote
            .spawn(remote_config("agent-2", &environment))
            .await
            .expect_err("an instance being removed is not handed out");
        assert_eq!(error.code, "sandbox_persistent_runtime_failed");
        assert_eq!(remote.fake.provisions.lock().len(), 1, "nor duplicated");

        remote.spawn(remote_config("agent-3", &environment)).await.unwrap();
        assert!(remote.fake.removed.lock().contains(&"instance-1".to_string()));
        assert_eq!(remote.fake.provisions.lock().len(), 2);
        remote.backend.kill_all().await.unwrap();
    }

    #[test]
    fn destroy_retries_back_off_to_a_ceiling() {
        let delay = |attempts| {
            DestroyRetry::after(attempts)
                .next_at
                .saturating_duration_since(tokio::time::Instant::now())
                .as_secs()
        };
        assert!((14..=15).contains(&delay(1)));
        assert!((29..=30).contains(&delay(2)));
        assert!((59..=60).contains(&delay(3)));
        assert!((599..=600).contains(&delay(40)));
    }

    #[test]
    fn recovery_file_names_keep_only_safe_characters() {
        assert_eq!(file_component("agent/../1"), "agent____1");
        assert_eq!(file_component(""), "agent");
        assert_eq!(file_component(&"x".repeat(100)).len(), 64);
    }

    #[tokio::test(start_paused = true)]
    async fn a_persistent_instance_is_reused_then_released_when_idle() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 2);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the first session to finish", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        assert!(remote.fake.removed.lock().is_empty(), "persistent instances outlive sessions");

        remote.spawn(remote_config("agent-2", &environment)).await.unwrap();
        assert_eq!(remote.fake.provisions.lock().len(), 1, "reused, not provisioned");
        assert_eq!(
            remote.fake.git_calls().iter().filter(|call| call.contains(&"clone".to_string())).count(),
            1,
            "the workspace is cloned once"
        );
        let provisioned = remote.fake.provisions.lock()[0].clone();
        assert_eq!(provisioned.labels[PERSISTENT_RUNTIME_LABEL], "1");

        remote.exit_session();
        remote
            .until("the second session to finish", |remote| {
                remote.events(WORKSPACE_PUBLISH_CHANNEL).len() == 2
            })
            .await;
        tokio::time::advance(Duration::from_secs(601)).await;
        remote.backend.sweep_remote_instances().await;
        assert_eq!(remote.fake.removed.lock().clone(), vec!["instance-1".to_string()]);
    }

    /// The persistent workspace key the first spawn provisioned under.
    fn provisioned_key(remote: &Remote) -> String {
        remote.fake.provisions.lock()[0].labels[RUNTIME_KEY_LABEL].clone()
    }

    fn receipts(remote: &Remote) -> Vec<Value> {
        remote.events(SANDBOX_RECEIPT_CHANNEL)
    }

    fn limit(receipt: &Value, dimension: &str) -> Value {
        receipt["limits"]
            .as_array()
            .expect("limits")
            .iter()
            .find(|limit| limit["dimension"] == dimension)
            .cloned()
            .unwrap_or_else(|| panic!("no {dimension} limit"))
    }

    #[tokio::test]
    async fn an_ephemeral_remote_run_leaves_a_receipt_held_to_its_size_class() {
        let environment = spec(EgressTier::Off, None);
        let fake = FakeRemote::new("fake");
        // The provider reports a rate, as the Kubernetes metrics API does.
        fake.usage.lock().insert(
            "instance-1".into(),
            UsageSample {
                memory_used_bytes: Some(512 * 1024 * 1024),
                cpu_millicores: Some(500),
                ..UsageSample::default()
            },
        );
        let remote = Remote::new(fake, environment.clone(), 2);
        let id = remote
            .spawn(remote_config("agent-1", &environment))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;
        remote.exit_session();
        remote
            .until("the receipt", |remote| !receipts(remote).is_empty())
            .await;

        let payload = receipts(&remote).remove(0);
        assert_eq!(payload["agentId"], id.as_str());
        let receipt = &payload["receipt"];
        assert_eq!(receipt["provider"], "cloud");
        assert_eq!(receipt["driver"], "fake");
        assert_eq!(receipt["start"]["kind"], "new");
        assert_eq!(receipt["recovery"]["files"], "lost");
        assert_eq!(receipt["exit"], json!({"reason": "completed", "code": 0}));
        for (dimension, value) in [
            ("cpuMillis", 1500),
            ("memoryMib", 4096),
            ("diskMib", 10_240),
            ("lifetimeSecs", 3600),
        ] {
            assert_eq!(
                limit(receipt, dimension),
                json!({"dimension": dimension, "requested": value, "effective": value, "enforced": true}),
            );
        }
        assert_eq!(receipt["usage"]["peakMemoryMib"]["source"], "sampled");
        assert_eq!(receipt["usage"]["peakMemoryMib"]["value"], 512);
        assert_eq!(receipt["usage"]["cpuMs"]["source"], "sampled");
    }

    #[tokio::test]
    async fn a_session_in_a_kept_instance_says_how_it_started_and_what_the_provider_ended() {
        let (remote, environment) = persistent_idle_instance(2).await;
        remote
            .until("the first receipt", |remote| !receipts(remote).is_empty())
            .await;
        let first = receipts(&remote).remove(0);
        assert_eq!(first["receipt"]["start"]["kind"], "new");
        assert_eq!(first["receipt"]["recovery"]["files"], "kept");
        // The instance serves every session; none has its usage to itself.
        assert_eq!(
            first["receipt"]["usage"]["cpuMs"],
            json!({"source": "unavailable", "reason": "shared_runtime"}),
        );

        let id = remote
            .spawn(remote_config("agent-2", &environment))
            .await
            .unwrap();
        remote.fake.exit_states.lock().insert(
            "instance-1".into(),
            ContainerExitState {
                ended: Some(ProviderEnd {
                    reason: ExitReason::Evicted,
                    detail: Some("The node was low on resource: memory.".into()),
                }),
                ..ContainerExitState::default()
            },
        );
        remote.exit_session();
        remote
            .until("the second receipt", |remote| receipts(remote).len() == 2)
            .await;
        let second = receipts(&remote).remove(1);
        assert_eq!(second["agentId"], id.as_str());
        assert_eq!(second["receipt"]["start"]["kind"], "warm_runtime");
        assert_eq!(
            second["receipt"]["exit"],
            json!({"reason": "evicted", "code": 0, "detail": "The node was low on resource: memory."}),
        );
    }

    #[tokio::test(start_paused = true)]
    async fn idle_memory_limit_keeps_the_newest_and_resumes_without_reprovisioning() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(FakeRemote::new("e2b"), environment.clone(), 3);
        for i in 1..=3 {
            let mut config = remote_config(&format!("agent-{i}"), &environment);
            if let Some(SandboxPlacement::Container {
                workspace: Some(source),
                ..
            }) = config.sandbox.as_mut()
            {
                source.branch = format!("cognia/task-{i}");
            }
            remote.spawn(config).await.unwrap();
            remote.exit_session_of(&format!("agent-{i}"));
            remote
                .until("a delivery", |r| {
                    r.events(WORKSPACE_PUBLISH_CHANNEL).len() == i
                })
                .await;
            tokio::time::advance(Duration::from_secs(1)).await;
        }
        let running = || {
            let instances = remote.fake.instances.lock();
            [1, 2, 3].map(|i| instances[&format!("instance-{i}")].1)
        };
        let parts = remote.backend.remote.as_ref().unwrap();
        remote.backend.sweep_remote_instances().await;
        assert_eq!(running(), [true, true, true]);
        let held = parts.ledger.view().held;
        assert_eq!(held.instances, 3);
        *remote.fake.max_hot_idle.lock() = Some(1);
        remote.backend.sweep_remote_instances().await;
        assert_eq!(running(), [false, false, true]);
        assert_eq!(parts.snapshot(), (3, 0));
        assert_eq!(parts.ledger.view().held, held);
        assert!(parts.workspace("instance-1").is_none());
        assert!(parts.workspace("instance-3").is_some());
        eprintln!("idle memory cohort: hot 3 -> 1, paused 0 -> 2, reservations {held:?} unchanged");
        remote
            .spawn(remote_config("agent-4", &environment))
            .await
            .unwrap();
        assert_eq!(running(), [true, false, true]);
        assert!(parts.workspace("instance-1").unwrap().alive());
        assert_eq!(remote.fake.provisions.lock().len(), 3);
        *remote.fake.max_hot_idle.lock() = Some(0);
        remote.backend.sweep_remote_instances().await;
        assert_eq!(running(), [true, false, false]);
        tokio::time::advance(Duration::from_secs(601)).await;
        remote.backend.sweep_remote_instances().await;
        assert_eq!(remote.fake.instances.lock().len(), 1);
        assert_eq!(parts.snapshot(), (1, 1));
        assert_eq!(parts.ledger.view().held.instances, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn idle_memory_resume_failure_does_not_discard_the_paused_workspace() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let mut fake = FakeRemote::new("e2b");
        Arc::get_mut(&mut fake).unwrap().restartable = false;
        let remote = Remote::new(fake, environment.clone(), 2);
        remote
            .spawn(remote_config("agent-1", &environment))
            .await
            .unwrap();
        remote.exit_session();
        remote
            .until("a delivery", |r| {
                !r.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        remote
            .fake
            .instances
            .lock()
            .get_mut("instance-1")
            .unwrap()
            .1 = false;
        tokio::time::advance(Duration::from_secs(590)).await;
        let result = remote.spawn(remote_config("agent-2", &environment)).await;
        assert_eq!(result.unwrap_err().kind, SandboxErrorKind::Refused);
        assert!(remote.fake.removed.lock().is_empty());
        assert_eq!(remote.fake.provisions.lock().len(), 1);
        let parts = remote.backend.remote.as_ref().unwrap();
        assert_eq!(parts.snapshot(), (1, 0));
        tokio::time::advance(Duration::from_secs(11)).await;
        remote.backend.sweep_remote_instances().await;
        assert_eq!(parts.ledger.view().held.instances, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn idle_memory_unsettled_claim_cannot_extend_the_idle_window() {
        let (remote, _) = persistent_idle_with(FakeRemote::new("e2b"), 2).await;
        *remote.fake.max_hot_idle.lock() = Some(0);
        remote.backend.sweep_remote_instances().await;
        tokio::time::advance(Duration::from_secs(590)).await;
        let (_, claim, kind) = remote
            .backend
            .retained_remote_instance(
                &provisioned_key(&remote),
                "cancelled",
                &ask(&remote, "cancelled"),
                &mut None,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(kind, StartKind::ResumedRuntime);
        tokio::time::advance(Duration::from_secs(11)).await;
        remote.backend.sweep_remote_instances().await;
        assert!(remote.fake.removed.lock().is_empty());
        drop(claim);
        remote.backend.sweep_remote_instances().await;
        assert_eq!(remote.fake.removed.lock().as_slice(), ["instance-1"]);
    }

    #[tokio::test(start_paused = true)]
    async fn idle_memory_unconfirmed_identity_refuses_host_fallback() {
        let (remote, environment) = persistent_idle_with(FakeRemote::new("e2b"), 2).await;
        *remote.fake.inspect_error.lock() = Some("temporary provider outage".into());
        let result = remote.spawn(remote_config("agent-2", &environment)).await;
        assert_eq!(result.unwrap_err().kind, SandboxErrorKind::Refused);
        assert!(remote.fake.removed.lock().is_empty());
        assert_eq!(remote.fake.provisions.lock().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn idle_memory_skips_busy_unverified_and_foreign_workspaces() {
        let (remote, _) = persistent_idle_with(FakeRemote::new("e2b"), 2).await;
        let id = "instance-1";
        let parts = remote.backend.remote.as_ref().unwrap();
        *remote.fake.max_hot_idle.lock() = Some(0);
        let running = || remote.fake.instances.lock()[id].1;
        let link = parts.workspace(id).unwrap();
        remote.backend.sweep_remote_instances().await;
        assert!(running(), "another caller holds the workspace link");
        drop(link);
        let delivery = parts.instances.lock()[id].delivery.clone();
        let guard = delivery.lock_owned().await;
        remote.backend.sweep_remote_instances().await;
        assert!(running(), "delivery lock is held");
        drop(guard);
        *remote.fake.active_connections.lock() = 1;
        remote.backend.sweep_remote_instances().await;
        assert!(running(), "supervisor reports an open connection");
        *remote.fake.active_connections.lock() = 0;
        remote.fake.snapshot.lock().memory_resume = false;
        remote.backend.sweep_remote_instances().await;
        assert!(running(), "no verified memory resume capability");
        remote.fake.snapshot.lock().memory_resume = true;
        for key in [
            DEPLOYMENT_LABEL,
            PROVIDER_LABEL,
            RUNTIME_KEY_LABEL,
            PERSISTENT_RUNTIME_LABEL,
        ] {
            let mutate = |value| {
                remote
                    .fake
                    .instances
                    .lock()
                    .get_mut(id)
                    .unwrap()
                    .0
                    .insert(key.to_string(), value)
                    .unwrap()
            };
            let old = mutate("other".to_string());
            remote.backend.sweep_remote_instances().await;
            assert!(running(), "mismatched {key}");
            mutate(old);
        }
        let (_, claim, _) = remote
            .backend
            .retained_remote_instance(
                &provisioned_key(&remote),
                "agent-2",
                &ask(&remote, "agent-2"),
                &mut None,
            )
            .await
            .unwrap()
            .unwrap();
        remote.backend.sweep_remote_instances().await;
        assert!(running(), "attachment is in flight");
        drop(claim);
        remote.backend.sweep_remote_instances().await;
        assert!(!running());
    }

    #[tokio::test(start_paused = true)]
    async fn idle_memory_serializes_an_interrupted_sweep_with_reattachment() {
        let (remote, environment) = persistent_idle_with(FakeRemote::new("e2b"), 2).await;
        *remote.fake.max_hot_idle.lock() = Some(0);
        let gate = Arc::new(tokio::sync::Notify::new());
        *remote.fake.pause_gate.lock() = Some(gate.clone());
        let backend = remote.backend.clone();
        let sweep = tokio::spawn(async move { backend.sweep_remote_instances().await });
        remote
            .until("the pending pause", |r| r.fake.pause_gate.lock().is_none())
            .await;
        sweep.abort();
        assert!(sweep.await.unwrap_err().is_cancelled());
        tokio::time::advance(REAP_INTERVAL).await;
        remote.backend.sweep_remote_instances().await;
        let mut start = Box::pin(remote.spawn(remote_config("agent-2", &environment)));
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut start)
            .await
            .is_err());
        gate.notify_one();
        start.await.unwrap();
        assert!(remote.fake.instances.lock()["instance-1"].1);
        assert_eq!(remote.fake.provisions.lock().len(), 1);
        assert!(remote.fake.removed.lock().is_empty());
        remote.exit_session_of("agent-2");
        remote
            .until("both receipts", |r| receipts(r).len() == 2)
            .await;
        assert_eq!(
            receipts(&remote)[1]["receipt"]["start"]["kind"],
            "resumed_runtime"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn idle_memory_does_not_pause_an_unpublished_workspace() {
        let fake = FakeRemote::new("e2b");
        changed_workspace(&fake);
        fake.answer_git("push", vec![answer("unable to access", 128)]);
        let (remote, _) = persistent_idle_with(fake, 2).await;
        assert_eq!(
            remote.events(WORKSPACE_PUBLISH_CHANNEL)[0]["publish"]["held"],
            true
        );
        *remote.fake.max_hot_idle.lock() = Some(0);
        remote.backend.sweep_remote_instances().await;
        assert!(remote.fake.instances.lock()["instance-1"].1);
        assert!(remote
            .backend
            .remote
            .as_ref()
            .unwrap()
            .workspace("instance-1")
            .is_some());
    }

    async fn persistent_idle_instance(limit: u32) -> (Remote, EnvironmentSpec) {
        persistent_idle_with(FakeRemote::new("fake"), limit).await
    }

    async fn persistent_idle_with(fake: Arc<FakeRemote>, limit: u32) -> (Remote, EnvironmentSpec) {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(fake, environment.clone(), limit);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the first session to finish", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        (remote, environment)
    }

    #[tokio::test(start_paused = true)]
    async fn the_idle_sweep_never_reclaims_an_instance_a_spawn_is_attaching_to() {
        let (remote, _environment) = persistent_idle_instance(2).await;
        tokio::time::advance(Duration::from_secs(601)).await;
        // A spawn has chosen the idle instance and is still attaching.
        let (instance, claim, kind) = remote
            .backend
            .retained_remote_instance(
                &provisioned_key(&remote),
                "agent-2",
                &ask(&remote, "agent-2"),
                &mut None,
            )
            .await
            .unwrap()
            .expect("the retained instance");
        assert_eq!(instance, "instance-1");
        assert_eq!(kind, StartKind::WarmRuntime, "it was still running");

        remote.backend.sweep_remote_instances().await;
        assert!(remote.fake.removed.lock().is_empty(), "claimed, so not reclaimed");

        // The spawn failed: the claim goes, and the idle clock starts over.
        drop(claim);
        remote.backend.sweep_remote_instances().await;
        assert!(remote.fake.removed.lock().is_empty());
        tokio::time::advance(Duration::from_secs(601)).await;
        remote.backend.sweep_remote_instances().await;
        assert_eq!(remote.fake.removed.lock().clone(), vec!["instance-1".to_string()]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_spawn_never_reuses_an_instance_the_sweep_is_reclaiming() {
        let (remote, _environment) = persistent_idle_instance(2).await;
        let remote_parts = remote.backend.remote.as_ref().unwrap();
        // The sweep chose it and its removal is in flight.
        remote_parts
            .instances
            .lock()
            .get_mut("instance-1")
            .unwrap()
            .reclaiming = true;
        let backend = Arc::clone(&remote.backend);
        let removal = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            backend.destroy_instance("instance-1").await
        });

        let reused = remote
            .backend
            .retained_remote_instance(
                &provisioned_key(&remote),
                "agent-2",
                &ask(&remote, "agent-2"),
                &mut None,
            )
            .await
            .unwrap();

        assert!(reused.is_none(), "it waits the removal out and provisions afresh");
        assert!(removal.await.unwrap());
        assert_eq!(remote.fake.removed.lock().clone(), vec!["instance-1".to_string()]);
    }

    /// `instance-1` as a restarted Host finds it: known to the provider only.
    fn forget_instance(remote: &Remote) {
        let parts = remote.backend.remote.as_ref().unwrap();
        assert!(parts.instances.lock().remove("instance-1").is_some());
        remote
            .fake
            .instances
            .lock()
            .get_mut("instance-1")
            .unwrap()
            .0
            .insert(
                cognia_external_agent::container_backend::INSTANCE_LABEL.into(),
                "an-earlier-process".into(),
            );
    }

    #[tokio::test(start_paused = true)]
    async fn an_instance_an_earlier_process_left_is_claimed_once_before_the_first_sweep_ends() {
        let (remote, environment) = persistent_idle_instance(2).await;
        forget_instance(&remote);
        let listing = Arc::new(tokio::sync::Notify::new());
        *remote.fake.list_gate.lock() = Some(listing.clone());
        let sweep = remote.backend.reap_orphans();
        tokio::pin!(sweep);
        tokio::select! {
            biased;
            _ = &mut sweep => panic!("expected the sweep to wait for its provider"),
            _ = std::future::ready(()) => {}
        }

        remote.spawn(remote_config("agent-2", &environment)).await.unwrap();
        listing.notify_one();
        assert!(sweep.await.unwrap().is_empty());

        assert_eq!(remote.fake.provisions.lock().len(), 1, "no second instance");
        assert!(remote.fake.removed.lock().is_empty());
        let parts = remote.backend.remote.as_ref().unwrap();
        assert_eq!(parts.ledger.view().held.instances, 1);
        assert!(parts.instances.lock()["instance-1"].sessions.contains("agent-2"));
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn an_instance_that_ended_since_it_was_listed_gives_its_capacity_to_its_replacement() {
        for tracked in [true, false] {
            let (remote, environment) = persistent_idle_instance(1).await;
            if !tracked {
                forget_instance(&remote);
            }
            let listing = Arc::new(tokio::sync::Notify::new());
            *remote.fake.list_gate.lock() = Some(listing.clone());
            let spawn = remote.spawn(remote_config("agent-2", &environment));
            tokio::pin!(spawn);
            while remote.fake.list_gate.lock().is_some() {
                tokio::select! {
                    biased;
                    _ = &mut spawn => panic!("expected the start to wait for its provider"),
                    _ = tokio::task::yield_now() => {}
                }
            }
            remote.fake.instances.lock().remove("instance-1");
            listing.notify_one();
            spawn.await.unwrap();

            let parts = remote.backend.remote.as_ref().unwrap();
            assert_eq!(remote.fake.provisions.lock().len(), 2, "tracked: {tracked}");
            assert_eq!(parts.ledger.view().held.instances, 1);
            assert!(!parts.instances.lock().contains_key("instance-1"));
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_idle_workspace_makes_room_for_a_waiting_person_only() {
        use cognia_external_agent::spawn_authority::ExecutionOrigin;
        for origin in [ExecutionOrigin::Person, ExecutionOrigin::Derived] {
            let (remote, environment) = persistent_idle_instance(1).await;
            // Another branch is another workspace, so nothing can be reused.
            let mut config = remote_config("agent-2", &environment);
            let placement = config.sandbox.as_mut().unwrap();
            placement.stamp_origin(origin).unwrap();
            let SandboxPlacement::Container { workspace, .. } = placement;
            workspace.as_mut().unwrap().branch = "cognia/another".into();
            let started = tokio::time::Instant::now();
            remote.spawn(config).await.unwrap();

            let waited = started.elapsed();
            assert_eq!(
                waited < Duration::from_secs(60),
                origin == ExecutionOrigin::Person,
                "{origin:?} waited {waited:?}"
            );
            assert_eq!(remote.fake.removed.lock().clone(), ["instance-1"]);
            remote.backend.kill_all().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_untracked_instance_is_not_restarted_without_a_capacity_slot() {
        let (remote, environment) = persistent_idle_instance(1).await;
        let remote_parts = remote.backend.remote.as_ref().unwrap();
        // After a restart this process no longer tracks it, it has stopped,
        // and other work holds the only instance.
        remote_parts.instances.lock().remove("instance-1");
        remote.fake.stop_runtime("instance-1").await.unwrap();
        let other = remote_parts.ledger.charge_existing(
            "other",
            Resources {
                instances: 1,
                ..Resources::default()
            },
            "host",
        );
        remote_parts.instances.lock().insert(
            "other".into(),
            Instance::new(
                other,
                false,
                tokio::time::Instant::now() + Duration::from_secs(36_000),
                None,
            ),
        );

        // It waits for capacity, then is refused at the queue deadline: a
        // refusal, so a busy provider never sends it to the unsandboxed path.
        let error = remote
            .spawn(remote_config("agent-2", &environment))
            .await
            .unwrap_err();

        assert_eq!(error.code, "sandbox_capacity_timeout");
        assert_eq!(error.kind, SandboxErrorKind::Refused);
        let waited = remote.events(PLACEMENT_CHANNEL);
        assert_eq!(waited.last().unwrap()["placement"]["kind"], "waiting");
        assert!(!remote.fake.instances.lock()["instance-1"].1, "never restarted");
        assert!(!remote_parts.instances.lock().contains_key("instance-1"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_provisioning_holds_its_slot_until_the_leftover_is_removed() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        *remote.fake.provision_error.lock() = Some(SandboxSpawnError::fault(
            "sandbox_provider_unreachable",
            "the pod never became ready",
        ));
        *remote.fake.provision_leaves_instance.lock() = true;
        *remote.fake.remove_failures.lock() = 1;

        let error = remote.spawn(remote_config("a", &environment)).await.unwrap_err();
        assert_eq!(error.code, "sandbox_provider_unreachable");
        let remote_parts = remote.backend.remote.as_ref().unwrap();
        assert!(remote_parts
            .instances
            .lock()
            .get("instance-1")
            .is_some_and(|entry| entry.destroy_retry.is_some()));

        // Its lease is not handed out while the provider has not confirmed:
        // the next start waits for it.
        *remote.fake.provision_error.lock() = None;
        let waiting = {
            let backend = remote.backend.clone();
            let emitter = remote.emitter.clone();
            let config = remote_config("b", &environment);
            tokio::spawn(async move {
                backend
                    .spawn_sandboxed(config, EmitterEventSink::new(emitter))
                    .await
            })
        };
        remote
            .until("the start to wait", |remote| {
                remote
                    .events(PLACEMENT_CHANNEL)
                    .iter()
                    .any(|event| event["placement"]["kind"] == "waiting")
            })
            .await;
        let wait = remote.events(PLACEMENT_CHANNEL)[0]["placement"].clone();
        assert_eq!(wait["provider"], "cloud");
        assert_eq!(wait["wait"]["position"], 1);
        assert_eq!(wait["wait"]["dimension"], "instances");
        assert_eq!(wait["wait"]["band"], "derived");
        assert_eq!(
            remote.backend.prepare_slots.available_permits(),
            MAX_CONCURRENT_PREPARES,
            "a waiting start gives its preparation slot back"
        );

        // The first retried removal is refused; the next one confirms, and
        // the waiting start goes ahead.
        tokio::time::advance(Duration::from_secs(16)).await;
        remote.backend.sweep_remote_instances().await;
        assert!(remote.fake.removed.lock().is_empty());
        assert!(!waiting.is_finished());
        tokio::time::advance(Duration::from_secs(31)).await;
        remote.backend.sweep_remote_instances().await;
        assert_eq!(remote.fake.removed.lock().clone(), vec!["instance-1".to_string()]);
        waiting.await.unwrap().unwrap();
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn the_deadline_stops_sessions_and_destroys_the_instance() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        tokio::time::advance(Duration::from_secs(3601)).await;
        remote.backend.sweep_remote_instances().await;
        remote
            .until("the instance to be destroyed", |remote| {
                remote.fake.removed.lock().contains(&"instance-1".to_string())
            })
            .await;
        assert!(remote.backend.runners.list().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_provider_at_its_limit_queues_the_start_until_an_instance_is_gone() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        let waiting = {
            let backend = remote.backend.clone();
            let emitter = remote.emitter.clone();
            let config = remote_config("agent-2", &environment);
            tokio::spawn(async move {
                backend
                    .spawn_sandboxed(config, EmitterEventSink::new(emitter))
                    .await
            })
        };
        remote
            .until("agent-2 to wait", |remote| {
                remote.events(PLACEMENT_CHANNEL).iter().any(|event| {
                    event["agentId"] == "agent-2" && event["placement"]["kind"] == "waiting"
                })
            })
            .await;
        assert_eq!(
            remote.fake.provisions.lock().len(),
            1,
            "nothing provisioned while it waits"
        );

        // agent-1's ephemeral instance is destroyed when its session ends,
        // which releases its lease.
        remote.exit_session();
        waiting.await.unwrap().unwrap();
        assert_eq!(remote.fake.provisions.lock().len(), 2);
        let last = remote.events(PLACEMENT_CHANNEL).last().unwrap().clone();
        assert_eq!(last["agentId"], "agent-2");
        assert_eq!(
            last["placement"]["kind"], "sandbox",
            "the final placement replaces the wait"
        );
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_provider_that_says_it_is_full_is_waited_out_not_fallen_back_from() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 4);
        *remote.fake.provision_error.lock() = Some(SandboxSpawnError::fault(
            "sandbox_provider_capacity",
            "429: concurrency limit",
        ));
        let waiting = {
            let backend = remote.backend.clone();
            let emitter = remote.emitter.clone();
            let config = remote_config("agent-1", &environment);
            tokio::spawn(async move {
                backend
                    .spawn_sandboxed(config, EmitterEventSink::new(emitter))
                    .await
            })
        };
        remote
            .until("the provider-full wait", |remote| {
                remote
                    .events(PLACEMENT_CHANNEL)
                    .iter()
                    .any(|event| event["placement"]["reason"] == "provider_full")
            })
            .await;
        let wait = remote.events(PLACEMENT_CHANNEL)[0]["placement"].clone();
        assert_eq!(wait["kind"], "waiting");
        assert_eq!(wait["detail"], "429: concurrency limit");
        assert_eq!(
            remote.backend.remote.as_ref().unwrap().ledger.view().held,
            Resources::default(),
            "a refused attempt leaves no lease behind"
        );

        *remote.fake.provision_error.lock() = None;
        waiting.await.unwrap().unwrap();
        assert_eq!(
            remote.fake.provisions.lock().len(),
            2,
            "one refused, one retried"
        );
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn same_workspace_waiters_allow_the_remote_provider_retry_to_resume() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        *remote.fake.provision_error.lock() = Some(SandboxSpawnError::fault(
            "sandbox_provider_capacity",
            "429: concurrency limit",
        ));
        let mut starts = Vec::new();
        for i in 0..=MAX_CONCURRENT_PREPARES {
            let backend = remote.backend.clone();
            let sink = EmitterEventSink::new(remote.emitter.clone());
            let config = remote_config(&format!("agent-{i}"), &environment);
            starts.push(tokio::spawn(async move {
                backend.spawn_sandboxed(config, sink).await
            }));
        }
        remote
            .until("all starts queued on one workspace", |remote| {
                remote.backend.stage_locks.lock().iter().any(|(key, lock)| {
                    key.starts_with("remote:") && lock.strong_count() > MAX_CONCURRENT_PREPARES
                })
            })
            .await;
        assert_eq!(remote.fake.provisions.lock().len(), 1);
        *remote.fake.provision_error.lock() = None;
        tokio::time::timeout(PROVIDER_FULL_RETRY + Duration::from_secs(5), async {
            for start in starts {
                start.await.unwrap().unwrap();
            }
        })
        .await
        .expect("followers waiting for the same key must leave a slot for the retry");
        assert_eq!(
            remote.fake.provisions.lock().len(),
            2,
            "one refusal and one creation"
        );
        assert_eq!(
            remote.backend.prepare_slots.available_permits(),
            MAX_CONCURRENT_PREPARES
        );
        remote.backend.kill_all().await.unwrap();
    }

    /// A start charged to `owner`, as a multi-user Host's admission stamps it.
    fn owned(id: &str, owner: &str, environment: &EnvironmentSpec) -> ExternalAgentSpawnConfig {
        use cognia_external_agent::spawn_authority::{
            ExecutionAdmission, ExecutionOrigin, PlacementBinding,
        };
        let mut config = remote_config(id, environment);
        config
            .sandbox
            .as_mut()
            .unwrap()
            .stamp(
                ExecutionAdmission {
                    binding: PlacementBinding {
                        org_id: "org".into(),
                        workspace_id: "w".into(),
                        actor_user_id: owner.into(),
                        run_id: id.into(),
                    },
                    actions: vec![
                        "execution.request".into(),
                        "workspace.write".into(),
                        "credential.use".into(),
                    ],
                },
                ExecutionOrigin::Derived,
            )
            .unwrap();
        config
    }

    fn background(
        remote: &Remote,
        config: ExternalAgentSpawnConfig,
    ) -> tokio::task::JoinHandle<Result<String, SandboxSpawnError>> {
        let backend = remote.backend.clone();
        let emitter = remote.emitter.clone();
        tokio::spawn(async move {
            backend
                .spawn_sandboxed(config, EmitterEventSink::new(emitter))
                .await
        })
    }

    /// ADR-0269 C9: two Hosts share one provider whose quota (two instances)
    /// is less than their shares (two each) add up to, and one of them
    /// serves two owners.
    #[tokio::test(start_paused = true)]
    async fn two_hosts_and_two_owners_share_one_provider_by_share_then_quota() {
        let environment = spec(EgressTier::Off, None);
        let fake = FakeRemote::new("fake");
        *fake.quota.lock() = Some(2);
        let host_a = Remote::new(fake.clone(), environment.clone(), 2);
        let host_b = Remote::on_host(
            fake.clone(),
            environment.clone(),
            2,
            DockerSandboxConfig {
                deployment_id: "dep2".into(),
                instance_id: "inst2".into(),
                ..driver_config()
            },
        );
        let waiting = |remote: &Remote, agent: &str| {
            remote
                .placement_of(agent)
                .is_some_and(|placement| placement["kind"] == "waiting")
        };

        // Owner X fills Host A's share, and with it the provider.
        host_a
            .spawn(owned("x-1", "usr_x", &environment))
            .await
            .unwrap();
        host_a
            .spawn(owned("x-2", "usr_x", &environment))
            .await
            .unwrap();

        // Host A queues further starts on its own share, never on Host B's:
        // X's third, then Y's first, which goes ahead because Y holds none.
        let x3 = background(&host_a, owned("x-3", "usr_x", &environment));
        host_a
            .until("x-3 to wait", |host| waiting(host, "x-3"))
            .await;
        let y1 = background(&host_a, owned("y-1", "usr_y", &environment));
        host_a
            .until("y-1 to go ahead of x-3", |host| {
                host.placement_of("y-1")
                    .is_some_and(|placement| placement["wait"]["position"] == 1)
                    && host
                        .placement_of("x-3")
                        .is_some_and(|placement| placement["wait"]["position"] == 2)
            })
            .await;
        for agent in ["x-3", "y-1"] {
            assert_ne!(
                host_a.placement_of(agent).unwrap()["reason"],
                "provider_full",
                "{agent} waits on Host A's own share"
            );
        }
        assert_eq!(
            fake.provisions.lock().len(),
            2,
            "Host A asked the provider for no more than its share"
        );

        // Host B's share is free but the provider is not: its start waits
        // the quota out instead of failing.
        let b1 = background(&host_b, remote_config("b-1", &environment));
        host_b
            .until("b-1 to wait on the provider", |host| {
                host.placement_of("b-1")
                    .is_some_and(|placement| placement["reason"] == "provider_full")
            })
            .await;

        // X's first session ends and its instance goes: Y's start takes the
        // share, and the room at the provider, before X's earlier one.
        host_a.exit_session_of("x-1");
        y1.await.unwrap().unwrap();
        assert_eq!(host_a.placement_of("y-1").unwrap()["kind"], "sandbox");
        assert!(waiting(&host_a, "x-3"), "X still holds Host A's other slot");

        // As Host A's sessions end, X's last start and Host B's both run.
        host_a.exit_session_of("x-2");
        x3.await.unwrap().unwrap();
        host_a.exit_session_of("y-1");
        b1.await.unwrap().unwrap();
        assert_eq!(host_b.placement_of("b-1").unwrap()["kind"], "sandbox");
        assert!(
            fake.instances.lock().len() <= 2,
            "the provider never held more than its quota"
        );
        host_a.backend.kill_all().await.unwrap();
        host_b.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_provider_that_stays_full_is_refused_at_the_queue_deadline() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 4);
        *remote.fake.provision_error.lock() = Some(SandboxSpawnError::fault(
            "sandbox_provider_capacity",
            "exceeded quota",
        ));
        let error = remote
            .spawn(remote_config("agent-1", &environment))
            .await
            .unwrap_err();
        assert_eq!(error.kind, SandboxErrorKind::Refused);
        assert_eq!(error.code, "sandbox_capacity_timeout");
        assert!(error.message.contains("exceeded quota"));
        assert!(
            remote.fake.provisions.lock().len() > 2,
            "it retried before giving up"
        );
    }

    #[tokio::test]
    async fn requests_a_remote_provider_cannot_honour_are_refused() {
        let environment = spec(EgressTier::Off, None);

        // No workspace source.
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let mut config = remote_config("a", &environment);
        if let Some(SandboxPlacement::Container { workspace, .. }) = config.sandbox.as_mut() {
            *workspace = None;
        }
        let error = remote.spawn(config).await.unwrap_err();
        assert_eq!(error.code, "sandbox_workspace_remote_required");

        // A plain-http remote, or one carrying credentials.
        for url in ["http://github.com/acme/app.git", "https://user:pw@github.com/acme/app.git"] {
            let mut config = remote_config("b", &environment);
            if let Some(SandboxPlacement::Container { workspace: Some(workspace), .. }) =
                config.sandbox.as_mut()
            {
                workspace.remote_url = url.into();
            }
            let error = remote.spawn(config).await.unwrap_err();
            assert_eq!(error.code, "sandbox_workspace_remote_invalid", "{url}");
        }

        // An allowlist the provider cannot enforce, when isolation is mandatory.
        let allowlisted = spec(EgressTier::Allowlist, None);
        let unenforcing = Remote::new(
            FakeRemote::with("fake", |fake| fake.enforces_allowlist = false),
            allowlisted.clone(),
            1,
        );
        let error = unenforcing
            .spawn(mandatory(remote_config("c", &allowlisted)))
            .await
            .unwrap_err();
        assert_eq!(error.code, "sandbox_egress_unenforceable");
        assert!(unenforcing.fake.provisions.lock().is_empty());

        // Credentials for a registry the provider was not trusted with.
        let private = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        *private.admission.auth.lock() = Some(RegistryAuth {
            server_address: "ghcr.io".into(),
            username: Some("bot".into()),
            password: Some("pw".into()),
            ..RegistryAuth::default()
        });
        let error = private.spawn(remote_config("d", &environment)).await.unwrap_err();
        assert_eq!(error.code, "sandbox_registry_not_delegated");
        assert!(private.fake.provisions.lock().is_empty());
    }

    #[test]
    fn remote_allowlist_runtime_config_defaults_to_no_local_bridge() {
        let mut environment = spec(EgressTier::Allowlist, None);
        environment.egress.approved_domains = vec!["registry.npmjs.org".into()];
        for spawn in [BTreeMap::new(), BTreeMap::from([("TASK_FLAG".into(), "1".into())])] {
            let runtime = runtime_config_with_env(&environment, spawn).unwrap();
            assert!(runtime.egress.is_none());
            let encoded = encode_runtime_config_env(&runtime).unwrap();
            assert!(super::super::tests::decode_agent_environment(&encoded).egress.is_none());
        }
        assert!(super::super::tests::decode_agent_environment(&git_runtime_env().unwrap()).egress.is_none());
        let provider = FakeRemote::new("fake");
        assert!(provider.egress_enforced(EgressTier::Allowlist));
    }

    #[tokio::test]
    async fn provider_allowlist_never_waits_for_a_local_egress_bridge() {
        let mut environment = spec(EgressTier::Allowlist, None);
        environment.egress.approved_domains = vec!["registry.npmjs.org".into()];
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        remote.spawn(mandatory(remote_config("provider-allowlist", &environment))).await.unwrap();
        let request = remote.fake.provisions.lock()[0].clone();
        assert_eq!(request.egress.tier, EgressTier::Allowlist);
        assert_eq!(request.egress.domains, vec!["registry.npmjs.org"]);
        assert!(super::super::tests::decode_agent_environment(&request.supervisor_env).egress.is_none());
        for exec in remote.fake.execs.lock().iter() {
            assert!(!exec.command.iter().any(|arg| arg == "bridge-egress" || arg == "--require-egress-v1"));
            if exec.env.iter().any(|entry| entry.starts_with("COGNIA_SANDBOXD_RUNTIME_CONFIG_")) {
                assert!(super::super::tests::decode_agent_environment(&exec.env).egress.is_none());
            }
        }
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn an_unenforced_allowlist_runs_labelled_when_isolation_is_optional() {
        let mut allowlisted = spec(EgressTier::Allowlist, None);
        allowlisted.egress.approved_domains = vec!["registry.npmjs.org".into()];
        let remote = Remote::new(
            FakeRemote::with("fake", |fake| fake.enforces_allowlist = false),
            allowlisted.clone(),
            1,
        );
        remote.spawn(remote_config("a", &allowlisted)).await.unwrap();
        let request = remote.fake.provisions.lock()[0].clone();
        assert_eq!(request.egress.domains, vec!["registry.npmjs.org".to_string()]);
        let placement = &remote.events(PLACEMENT_CHANNEL)[0]["placement"];
        assert_eq!(placement["egress"]["enforced"], false);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn a_strict_agent_requires_more_than_the_remote_allowlist_capability() {
        let mut environment = spec(EgressTier::Allowlist, None);
        environment.egress.approved_domains = vec!["registry.npmjs.org".into()];
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        let mut config = remote_config("strict", &environment);
        config.sandbox_policy.network = SandboxNetworkMode::Allowlist;
        config.sandbox_policy.allowed_hosts = environment.egress.approved_domains.clone();
        let error = remote.spawn(config).await.unwrap_err();
        assert_eq!(error.kind, SandboxErrorKind::Refused);
        assert_eq!(error.code, "sandbox_egress_unenforceable");
        assert!(remote.fake.provisions.lock().is_empty());
    }

    #[tokio::test]
    async fn an_attested_offline_spawn_does_not_reuse_an_optional_remote_instance() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 2);
        remote.spawn(remote_config("optional", &environment)).await.unwrap();
        let mut strict = remote_config("offline", &environment);
        strict.sandbox_policy.network = SandboxNetworkMode::Off;
        remote.spawn(strict).await.unwrap();
        assert_eq!(remote.fake.provisions.lock().len(), 2);
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn a_failed_preparation_destroys_the_fresh_instance() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        remote
            .fake
            .answer_git("clone", vec![GitAnswer { stdout: "fatal: repository not found".into(), code: 128 }]);
        let error = remote.spawn(remote_config("a", &environment)).await.unwrap_err();
        assert_eq!(error.code, "sandbox_workspace_clone_failed");
        remote
            .until("the instance to be destroyed", |remote| {
                remote.fake.removed.lock().contains(&"instance-1".to_string())
            })
            .await;
        assert!(remote.fake.released.lock().is_empty(), "never released a broken workspace");
        // The slot is free again.
        remote.fake.answer_git("clone", vec![GitAnswer { stdout: String::new(), code: 0 }]);
        remote.spawn(remote_config("b", &environment)).await.unwrap();
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn a_provision_failure_keeps_its_kind_and_frees_the_slot() {
        let environment = spec(EgressTier::Off, None);
        let remote = Remote::new(FakeRemote::new("fake"), environment.clone(), 1);
        *remote.fake.provision_error.lock() = Some(SandboxSpawnError::fault(
            "sandbox_provider_unreachable",
            "the provider did not answer",
        ));
        let error = remote.spawn(remote_config("a", &environment)).await.unwrap_err();
        assert_eq!(error.kind, SandboxErrorKind::Fault);
        assert_eq!(error.code, "sandbox_provider_unreachable");
        *remote.fake.provision_error.lock() = None;
        remote.spawn(remote_config("b", &environment)).await.unwrap();
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn a_persistent_instance_that_cannot_restart_is_replaced() {
        let mut environment = spec(EgressTier::Off, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        let remote = Remote::new(
            FakeRemote::with("fake", |fake| fake.restartable = false),
            environment.clone(),
            2,
        );
        remote.spawn(remote_config("agent-1", &environment)).await.unwrap();
        remote.exit_session();
        remote
            .until("the first session to finish", |remote| {
                !remote.events(WORKSPACE_PUBLISH_CHANNEL).is_empty()
            })
            .await;
        // The instance stops (a pod that completed); it cannot be restarted.
        remote.fake.stop_runtime("instance-1").await.unwrap();
        remote.spawn(remote_config("agent-2", &environment)).await.unwrap();
        assert_eq!(remote.fake.provisions.lock().len(), 2);
        assert!(remote.fake.removed.lock().contains(&"instance-1".to_string()));
        remote.backend.kill_all().await.unwrap();
    }

    #[tokio::test]
    async fn an_adopted_persistent_instance_is_tracked_for_its_limits() {
        let environment = spec(EgressTier::Off, None);
        let fake = FakeRemote::new("fake");
        let labels = BTreeMap::from([
            (cognia_external_agent::container_backend::OWNER_LABEL.to_string(),
             cognia_external_agent::container_backend::OWNER_VALUE.to_string()),
            (cognia_external_agent::container_backend::DEPLOYMENT_LABEL.to_string(), "dep1".to_string()),
            (cognia_external_agent::container_backend::INSTANCE_LABEL.to_string(), "an-earlier-process".to_string()),
            (PERSISTENT_RUNTIME_LABEL.to_string(), "1".to_string()),
            (PROVIDER_LABEL.to_string(), "cloud".to_string()),
            (EXPIRES_AT_LABEL.to_string(), (unix_now() + 120).to_string()),
        ]);
        fake.instances.lock().insert("old-1".into(), (labels, true));
        let remote = Remote::new(fake, environment, 1);
        remote.backend.reap_orphans().await.unwrap();
        let remote_parts = remote.backend.remote.as_ref().unwrap();
        assert_eq!(remote_parts.snapshot(), (1, 0));
        let deadline = remote_parts.instances.lock()["old-1"].deadline;
        assert!(deadline <= tokio::time::Instant::now() + Duration::from_secs(121));
    }

    #[test]
    fn runtime_keys_separate_workspaces_and_ephemeral_spawns() {
        let environment = spec(EgressTier::Off, None);
        let base = remote_runtime_key("cloud", &environment, &source(), PROFILE, &[], true, None);
        let mut other_branch = source();
        other_branch.branch = "cognia/task-2".into();
        assert_ne!(base, remote_runtime_key("cloud", &environment, &other_branch, PROFILE, &[], true, None));
        let mut other_base_ref = source();
        other_base_ref.base_ref = "release/v2".into();
        assert_ne!(base, remote_runtime_key("cloud", &environment, &other_base_ref, PROFILE, &[], true, None));
        assert_ne!(base, remote_runtime_key("k8s", &environment, &source(), PROFILE, &[], true, None));
        assert_ne!(base, remote_runtime_key("cloud", &environment, &source(), PROFILE, &[], true, Some("agent:1")));
        // Expanded egress domains and enforcement mode partition retained instances.
        let allow_env = spec(EgressTier::Allowlist, None);
        let allow_a = remote_runtime_key(
            "cloud",
            &allow_env,
            &source(),
            PROFILE,
            &["api.github.com".into()],
            true,
            None,
        );
        let allow_b = remote_runtime_key(
            "cloud",
            &allow_env,
            &source(),
            PROFILE,
            &["api.github.com".into(), "registry.npmjs.org".into()],
            true,
            None,
        );
        let allow_unenforced = remote_runtime_key(
            "cloud",
            &allow_env,
            &source(),
            PROFILE,
            &["api.github.com".into()],
            false,
            None,
        );
        assert_ne!(allow_a, allow_b);
        assert_ne!(allow_a, allow_unenforced);
        // The credential is never part of an identity.
        let mut rotated = source();
        rotated.credential = Some("another".into());
        assert_eq!(base, remote_runtime_key("cloud", &environment, &rotated, PROFILE, &[], true, None));
    }

    const PROFILE: &str = "cpu=2000m;memory=4096Mi;ephemeral=10240Mi;volume=20480Mi;tier=vm;isolation=-";

    #[test]
    fn a_persistent_identity_follows_the_effective_resources_and_isolation() {
        let environment = spec(EgressTier::Off, None);
        let size = cognia_environment::catalog::SizeClass {
            id: "medium".into(),
            label: "Medium".into(),
            cpu_millis: 2000,
            memory_mib: 4096,
            ephemeral_storage_mib: 10_240,
            volume_mib: 20_480,
            gpu: None,
        };
        let profile = |size: &cognia_environment::catalog::SizeClass, tier, isolation| {
            remote_runtime_key(
                "k8s",
                &environment,
                &source(),
                &runtime_profile(size, tier, isolation),
                &[],
                true,
                None,
            )
        };
        let base = profile(&size, IsolationTier::Gvisor, Some("runtimeClassName=gvisor"));
        assert_eq!(
            base,
            profile(&size, IsolationTier::Gvisor, Some("runtimeClassName=gvisor"))
        );
        // The operator resizes the class under the same id: the spec digest
        // does not change, the identity does.
        for resize in [
            |s: &mut cognia_environment::catalog::SizeClass| s.cpu_millis = 4000,
            |s: &mut cognia_environment::catalog::SizeClass| s.memory_mib = 8192,
            |s: &mut cognia_environment::catalog::SizeClass| s.ephemeral_storage_mib = 1,
            |s: &mut cognia_environment::catalog::SizeClass| s.volume_mib = 1,
        ] {
            let mut resized = size.clone();
            resize(&mut resized);
            assert_ne!(
                base,
                profile(&resized, IsolationTier::Gvisor, Some("runtimeClassName=gvisor"))
            );
        }
        assert_ne!(base, profile(&size, IsolationTier::Vm, Some("runtimeClassName=gvisor")));
        assert_ne!(
            base,
            profile(&size, IsolationTier::Gvisor, Some("runtimeClassName=gvisor-v2"))
        );
    }

    #[test]
    fn git_runs_as_the_agent_user_with_no_inherited_configuration() {
        let invocation = git_invocation(&UserSpec::Uid(10001), &["status"]);
        assert_eq!(invocation[1], "init-agent");
        assert!(invocation.windows(2).any(|pair| pair == ["--user", "10001"]));
        assert!(invocation.contains(&"core.hooksPath=/dev/null".to_string()));
        assert!(invocation.contains(&"credential.helper=".to_string()));
        assert_eq!(invocation.last().unwrap(), "status");
        let env = git_runtime_env().unwrap();
        let entries = env
            .iter()
            .map(|entry| {
                let (key, value) = entry.split_once('=').unwrap();
                (key.to_string(), value.to_string())
            })
            .collect();
        let runtime = cognia_sandboxd::env::decode_runtime_config_env(&entries).unwrap().unwrap();
        assert_eq!(runtime.spawn_env["GIT_TERMINAL_PROMPT"], "0");
        assert_eq!(runtime.spawn_env["GIT_CONFIG_GLOBAL"], "/dev/null");
        assert!(runtime.lifecycle_phases.is_empty());
    }
}

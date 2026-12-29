//! The host updater: check, wait for idle, swap, restart, then prove it.
//!
//! One instance per `cognia-server` process (the desktop app updates through
//! its own Update Center and has none). The flow:
//!
//! 1. **Check** the signed catalog for the host's channel and platform
//!    (`cognia-update-catalog`), then ask the update Worker whether that
//!    release is rolling for this host's bucket. Only a release the catalog
//!    signs *and* the Worker names, by version and digest, is available.
//! 2. **Wait for idle.** Automatic updates (on by default) and a requested
//!    one both wait until nothing would be cut off ([`super::idle`]).
//! 3. **Swap.** Download the archive, stage it beside the running version
//!    (checked against the catalog's sha256, version, platform and contract),
//!    pause writes, mark the update pending, and restart. `current` keeps
//!    naming the proven version, which starts the new one.
//! 4. **Prove it.** The new process boots as a trial and commits once its
//!    brain is accepted and stays so, which moves `current` to it; a refused
//!    brain, a missed deadline or repeated crashes end the trial
//!    ([`HostUpdater::supervise_trial`], `InstallHome::launch`).
//!
//! A Compose host runs no swap of its own. Its deploy agent
//! (`cognia-deploy-agent host-updates`) checks the catalog again and pulls the
//! image while this host keeps taking writes (`prepare`); only then does the
//! updater hold writes, check idle once more and ask the agent to switch to
//! that attempt (`activate`), which recreates this container and proves the
//! new version ([`InstallKind::Compose`]). A lost `activate` answer is settled
//! by reading the attempt back from the agent's status, never by resuming
//! writes while a switch may be under way. Without an agent it reports why it
//! cannot update.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cognia_host_service::install_home::{
    ExpectedRelease, HostManifest, InstallHome, PendingUpdate, UpdateOutcome,
};
use cognia_host_service::server::HostLayout;
use cognia_host_service::update_agent::{
    self as agent_wire, AcceptedUpdate, AgentPhase, AgentRequest, AgentResponse, AgentStatus,
    AttemptRef, UpdateRequest, CANDIDATE_CHANGED, REFUSAL_CODES,
};
use cognia_update_catalog::client::{check_host_release, HostCheck};
use cognia_update_catalog::{HostArtifact, HostRelease, RootPayload, VulnerabilityScan};
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::Notify;

use super::idle::{IdleProbe, IdleReport};
use super::network::{UpdateNetwork, MAX_ARCHIVE_BYTES};
use super::settings::{normalize_channel, HostUpdateSettings, SettingsStore};

/// How long a new version has to prove itself before it is rolled back.
pub const TRIAL_WINDOW: Duration = Duration::from_secs(10 * 60);
/// How long its brain must stay accepted before the trial commits.
pub const TRIAL_SETTLE: Duration = Duration::from_secs(30);
/// Between automatic checks (plus up to half an hour of jitter).
pub const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// The first automatic check, after the host has settled.
pub const FIRST_CHECK_DELAY: Duration = Duration::from_secs(2 * 60);
/// The longest wait before a due check is looked at again: a timer stands
/// still while the machine sleeps, the clock a check is due by does not.
const CHECK_WAKE: Duration = Duration::from_secs(15 * 60);
/// Between idle checks while an update waits.
pub const IDLE_POLL: Duration = Duration::from_secs(60);
/// A status question to the deploy agent.
pub const AGENT_STATUS_TIMEOUT: Duration = Duration::from_secs(3);
/// A `prepare`: the agent checks the catalog and pulls the image (writes keep
/// flowing meanwhile).
pub const AGENT_PREPARE_TIMEOUT: Duration = Duration::from_secs(35 * 60);
/// An `activate` or `cancel`: the agent only checks its record and answers.
pub const AGENT_ACTIVATE_TIMEOUT: Duration = Duration::from_secs(30);
/// After the agent accepts, how long until it must have restarted this host;
/// past it, writes resume and the update is reported as stuck.
pub const ACTIVATION_GRACE: Duration = Duration::from_secs(10 * 60);

/// Why a host cannot install updates itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UnmanagedReason {
    /// The desktop app is serving: it updates through its own Update Center.
    DesktopApp,
    /// It runs from an unpacked archive rather than an install home; running
    /// `cognia-server service install` again moves it into one.
    NotInstalled,
    /// It runs from an install home but not as the OS service, so nothing
    /// would start it again after the swap.
    NotAService,
    /// A Compose host with no deploy agent to activate a new image.
    NoDeployAgent,
}

/// A Compose host's deploy agent, as the updater asks it.
#[async_trait]
pub trait UpdateAgent: Send + Sync {
    async fn ask(&self, request: AgentRequest) -> Result<AgentResponse, String>;
}

/// The agent listening at `COGNIA_HOST_UPDATE_SOCKET`.
pub struct SocketAgent {
    path: PathBuf,
}

impl SocketAgent {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
}

#[async_trait]
impl UpdateAgent for SocketAgent {
    async fn ask(&self, request: AgentRequest) -> Result<AgentResponse, String> {
        let timeout = match request {
            AgentRequest::Status => AGENT_STATUS_TIMEOUT,
            AgentRequest::Prepare(_) => AGENT_PREPARE_TIMEOUT,
            AgentRequest::Activate(_) | AgentRequest::Cancel(_) => AGENT_ACTIVATE_TIMEOUT,
        };
        agent_wire::call(&self.path, &request, timeout).await
    }
}

/// The deploy agent a Compose host updates through.
#[derive(Clone)]
pub struct ComposeAgent(pub Arc<dyn UpdateAgent>);

impl PartialEq for ComposeAgent {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for ComposeAgent {}

impl std::fmt::Debug for ComposeAgent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ComposeAgent")
    }
}

/// How this host is installed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallKind {
    /// A macOS archive in an install home, run as the OS service.
    Native(InstallHome),
    /// The server image under Compose, with a deploy agent beside it.
    Compose(ComposeAgent),
    Unmanaged(UnmanagedReason),
}

/// What this host runs, and from where.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostInstall {
    pub kind: InstallKind,
    /// The installed release.
    pub version: String,
    /// `darwin-arm64`, `oci-full-amd64`, …; `None` when unknown.
    pub target: Option<String>,
}

/// What [`HostInstall::detect`] looks at.
#[derive(Debug, Clone, Copy)]
pub struct DetectInput<'a> {
    pub current_exe: Option<&'a Path>,
    /// `COGNIA_SERVICE_MANAGED` is set: the OS service started this process.
    pub service_managed: bool,
    /// `COGNIA_HOST_TARGET`, set by the server image (`oci-<variant>-<arch>`).
    pub image_target: Option<&'a str>,
    /// `COGNIA_HOST_UPDATE_SOCKET`: the deploy agent beside a Compose host.
    pub update_agent_socket: Option<&'a Path>,
    /// This build's own version, for a host with no install manifest.
    pub compiled_version: &'a str,
}

impl HostInstall {
    pub fn detect(input: &DetectInput<'_>) -> Self {
        if let Some(exe) = input.current_exe {
            let manifest = HostLayout::from_server_binary(exe)
                .and_then(|layout| HostManifest::read(&layout.root).ok());
            if let Some(manifest) = manifest {
                let kind = match InstallHome::of_server_binary(exe) {
                    Some(home) if input.service_managed => InstallKind::Native(home),
                    Some(_) => InstallKind::Unmanaged(UnmanagedReason::NotAService),
                    None => InstallKind::Unmanaged(UnmanagedReason::NotInstalled),
                };
                return Self {
                    kind,
                    version: manifest.version,
                    target: Some(manifest.target),
                };
            }
        }
        let target = input
            .image_target
            .filter(|target| target.starts_with("oci-"));
        let kind = match (target, input.update_agent_socket) {
            (Some(_), Some(socket)) => {
                InstallKind::Compose(ComposeAgent(Arc::new(SocketAgent::new(socket))))
            }
            (Some(_), None) => InstallKind::Unmanaged(UnmanagedReason::NoDeployAgent),
            (None, _) => InstallKind::Unmanaged(UnmanagedReason::NotInstalled),
        };
        Self {
            kind,
            version: input.compiled_version.to_owned(),
            target: target.map(str::to_owned),
        }
    }

    /// The desktop app's own companion server.
    pub fn desktop_app(version: &str) -> Self {
        Self {
            kind: InstallKind::Unmanaged(UnmanagedReason::DesktopApp),
            version: version.to_owned(),
            target: None,
        }
    }
}

/// Where the updater is in its flow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    Available,
    WaitingForIdle,
    Downloading,
    Installing,
    Restarting,
    Trial,
    /// Going back to the version it came from (a Compose host's agent).
    RollingBack,
}

/// A release this host may install now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableRelease {
    pub version: String,
    pub criticality: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub released_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    /// Artifact identity pinned by the signed catalog (archive sha256 or image digest).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    /// An image release: the vulnerability scan its signer admitted it with
    /// (ADR-0265 §3). A host never scans; its owner sees what was signed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vulnerability_scan: Option<VulnerabilityScan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrialInfo {
    pub from: String,
    pub to: String,
    pub deadline_ms: i64,
}

/// `host_update_status`: everything the host panel shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostUpdateStatus {
    /// `native`, `compose` or `unmanaged`.
    pub install: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unmanaged_reason: Option<UnmanagedReason>,
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub channel: String,
    pub auto_update: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_set_by: Option<String>,
    pub phase: UpdatePhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available: Option<AvailableRelease>,
    /// Someone asked for the available release, or auto-update chose it.
    pub install_requested: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_for: Option<IdleReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// The stable code of `last_error` when it is a refusal the device
    /// explains in its own words (`update_agent::REFUSAL_CODES`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<UpdateOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trial: Option<TrialInfo>,
}

/// Holding writes off across the swap.
#[async_trait]
pub trait WriteGate: Send + Sync {
    /// Stop new writes and wait for the running ones; the returned guard
    /// keeps them stopped.
    async fn pause(&self) -> Result<Box<dyn std::any::Any + Send>, String>;
}

/// The companion API's own write pause (the one coordinated backup uses).
pub struct LiveWriteGate;

#[async_trait]
impl WriteGate for LiveWriteGate {
    async fn pause(&self) -> Result<Box<dyn std::any::Any + Send>, String> {
        crate::server::pause_writes()
            .await
            .map(|guard| Box::new(guard) as Box<dyn std::any::Any + Send>)
    }
}

/// What a trial reads about its own health.
#[async_trait]
pub trait TrialHealth: Send + Sync {
    async fn signal(&self, baseline_failed_required: &[String]) -> TrialSignal;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrialSignal {
    /// The brain and critical Host services are connected and ready.
    Healthy,
    /// The server refused its brain: the swap left them from different builds.
    Refused(String),
    Waiting,
}

/// The bridge + critical Host readiness view (`/readyz` parity for H05).
pub struct LiveTrialHealth;

async fn headless_services_ready() -> bool {
    if crate::command_manifest::headless_contract().is_err() {
        return false;
    }
    let person_fleet_ready = crate::deployment::deployment_mode()
        != crate::deployment::DeploymentMode::MultiTenant
        || crate::person_partition::fleet().is_some();
    if !person_fleet_ready {
        return false;
    }
    if let Some(services) = crate::runtime::headless() {
        let storage_ready = crate::security_store::security_store().is_some();
        let sidecar_ready = services.sidecar_ready().await;
        let gateway_required = services.gateway_enabled()
            || std::env::var("COGNIA_GATEWAY")
                .is_ok_and(|value| value == "1" || value == "true");
        let gateway_ready = !gateway_required || services.gateway_running();
        if !(storage_ready && sidecar_ready && gateway_ready) {
            return false;
        }
    }
    true
}

#[async_trait]
impl TrialHealth for LiveTrialHealth {
    async fn signal(&self, baseline_failed_required: &[String]) -> TrialSignal {
        if let Some(refusal) = crate::ws_bridge::brain_refusal() {
            return TrialSignal::Refused(refusal.reason);
        }
        if !headless_services_ready().await {
            return TrialSignal::Waiting;
        }
        if crate::ws_bridge::bridge_ready()
            && trial_runtimes_ready(
                &crate::ws_bridge::brain_runtime_health(),
                baseline_failed_required,
            )
        {
            TrialSignal::Healthy
        } else {
            TrialSignal::Waiting
        }
    }
}

/// Existing external outages must not be attributed to the new build. A
/// bootstrap or restart still needs to finish before any trial can settle.
fn trial_runtimes_ready(
    health: &crate::ws_bridge::BrainRuntimeHealth,
    baseline_failed_required: &[String],
) -> bool {
    health.bootstrapped != Some(false)
        && health.restarting_required.is_empty()
        && health
            .failed_required
            .iter()
            .all(|name| baseline_failed_required.contains(name))
}

pub struct HostUpdaterDeps {
    pub network: Arc<dyn UpdateNetwork>,
    pub idle: Arc<dyn IdleProbe>,
    pub writes: Arc<dyn WriteGate>,
    /// Exit so the service manager starts `current` again.
    pub restart: Arc<dyn Fn() + Send + Sync>,
    /// Epoch ms.
    pub clock: Arc<dyn Fn() -> i64 + Send + Sync>,
}

/// Writes held off while the deploy agent recreates this container.
struct HeldWrites(#[allow(dead_code)] Box<dyn std::any::Any + Send>);

impl std::fmt::Debug for HeldWrites {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HeldWrites")
    }
}

#[derive(Debug, Default)]
struct Inner {
    phase: Option<UpdatePhase>,
    available: Option<HostRelease>,
    /// `Some(manual)` once an install of `available` is wanted.
    install_requested: Option<bool>,
    /// User-confirmed `(expected_version, expected_artifact)` from `request_install_checked` (HU-04).
    expected_install: Option<(String, Option<String>)>,
    /// A trial's rollback failed: the install needs repair (HU-15).
    rollback_failed: bool,
    waiting_for: Option<IdleReport>,
    /// A version already staged on disk, so waiting does not re-download.
    staged: Option<(String, String)>,
    last_checked_at: Option<i64>,
    last_error: Option<String>,
    /// The deploy agent's coded refusal, with the exact error it became: the
    /// code is reported only while that error is the one shown.
    refusal: Option<(String, String)>,
    next_check_at: i64,
    trial: Option<PendingUpdate>,
    busy: bool,
    /// The deploy agent's last answer (Compose).
    agent: Option<AgentStatus>,
    agent_error: Option<String>,
    /// The agent accepted an update: writes stay held until this deadline,
    /// by which it must have restarted this host.
    activation_deadline: Option<i64>,
    held_writes: Option<HeldWrites>,
}

pub struct HostUpdater {
    install: HostInstall,
    trust_root: Option<RootPayload>,
    store: SettingsStore,
    deps: HostUpdaterDeps,
    inner: Mutex<Inner>,
    wake: Notify,
}

/// Released when an operation ends, however it ends.
struct BusyGuard<'a>(&'a Mutex<Inner>);

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.lock().busy = false;
    }
}

impl HostUpdater {
    pub fn new(
        data_dir: &Path,
        install: HostInstall,
        trust_root: Option<RootPayload>,
        deps: HostUpdaterDeps,
    ) -> Arc<Self> {
        let now = (deps.clock)();
        let updater = Self {
            install,
            trust_root,
            store: SettingsStore::new(data_dir),
            deps,
            inner: Mutex::new(Inner {
                next_check_at: now + FIRST_CHECK_DELAY.as_millis() as i64,
                ..Inner::default()
            }),
            wake: Notify::new(),
        };
        Arc::new(updater)
    }

    fn now(&self) -> i64 {
        (self.deps.clock)()
    }

    fn home(&self) -> Option<&InstallHome> {
        match &self.install.kind {
            InstallKind::Native(home) => Some(home),
            InstallKind::Compose(_) | InstallKind::Unmanaged(_) => None,
        }
    }

    pub fn settings(&self) -> Result<HostUpdateSettings, String> {
        self.store.load()
    }

    fn auto_update(&self) -> bool {
        self.store.load().is_ok_and(|settings| settings.auto_update)
    }

    /// Whether the owner moved the host off `channel` since an operation read
    /// it; what that operation found is then not this host's any more. Asked
    /// with `inner` locked: [`Self::configure`] saves before it takes the lock.
    fn left_channel(&self, channel: &str) -> bool {
        self.store
            .load()
            .is_ok_and(|settings| settings.channel != channel)
    }

    pub fn status(&self) -> HostUpdateStatus {
        let (settings, settings_error) = match self.store.load() {
            Ok(settings) => (Some(settings), None),
            Err(error) => (None, Some(error)),
        };
        let inner = self.inner.lock();
        let (install, unmanaged_reason) = match &self.install.kind {
            InstallKind::Native(_) => ("native", None),
            InstallKind::Compose(_) => ("compose", None),
            InstallKind::Unmanaged(reason) => ("unmanaged", Some(*reason)),
        };
        let agent = inner.agent.as_ref();
        let agent_phase = agent.map_or(AgentPhase::Idle, |agent| agent.phase);
        let phase = if inner.rollback_failed {
            UpdatePhase::RollingBack
        } else {
            inner.phase.unwrap_or(
                if inner.trial.is_some() || agent_phase == AgentPhase::Trial {
                UpdatePhase::Trial
            } else if agent_phase == AgentPhase::RollingBack {
                UpdatePhase::RollingBack
            } else if agent_phase == AgentPhase::Pulling {
                UpdatePhase::Downloading
            } else if matches!(agent_phase, AgentPhase::Prepared | AgentPhase::Activating) {
                UpdatePhase::Installing
            } else if inner.available.is_some() {
                UpdatePhase::Available
                } else {
                    UpdatePhase::Idle
                },
            )
        };
        // A prepared attempt is not a trial yet; one being switched, proved
        // or rolled back is.
        let agent_switching = matches!(
            agent_phase,
            AgentPhase::Activating | AgentPhase::Trial | AgentPhase::RollingBack
        );
        HostUpdateStatus {
            install,
            unmanaged_reason,
            current_version: self.install.version.clone(),
            target: self.install.target.clone(),
            channel: settings
                .as_ref()
                .map_or_else(|| "stable".to_owned(), |settings| settings.channel.clone()),
            auto_update: settings
                .as_ref()
                .is_some_and(|settings| settings.auto_update),
            channel_set_by: settings.and_then(|settings| settings.channel_set_by),
            phase,
            available: inner.available.as_ref().map(|release| AvailableRelease {
                version: release.version.clone(),
                criticality: release.criticality.clone(),
                released_at: release.released_at.clone(),
                release_notes: release.release_notes.clone(),
                artifact_id: Some(release_artifact_id(release)),
                vulnerability_scan: match &release.artifact {
                    HostArtifact::Image {
                        vulnerability_scan, ..
                    } => Some(vulnerability_scan.clone()),
                    HostArtifact::Archive { .. } => None,
                },
            }),
            install_requested: inner.install_requested.is_some(),
            waiting_for: inner.waiting_for.clone(),
            last_checked_at: inner.last_checked_at,
            last_error_code: inner
                .refusal
                .as_ref()
                .filter(|(_, message)| inner.last_error.as_ref() == Some(message))
                .map(|(code, _)| code.clone()),
            last_error: inner
                .last_error
                .clone()
                .or(settings_error)
                .or_else(|| inner.agent_error.clone())
                .or_else(|| agent.and_then(|agent| agent.last_error.clone())),
            last_outcome: self
                .home()
                .and_then(InstallHome::last_outcome)
                .or_else(|| agent.and_then(|agent| agent.last_outcome.clone())),
            trial: inner
                .trial
                .as_ref()
                .map(|pending| TrialInfo {
                    from: pending.from.clone(),
                    to: pending.to.clone(),
                    deadline_ms: pending.deadline_ms,
                })
                .or_else(|| {
                    agent
                        .filter(|_| agent_switching)
                        .and_then(|agent| agent.trial.as_ref())
                        .map(|trial| TrialInfo {
                            from: trial.from.clone(),
                            to: trial.to.clone(),
                            deadline_ms: trial.deadline_ms,
                        })
                }),
        }
    }

    /// Ask a Compose host's deploy agent where it is (nothing elsewhere).
    pub async fn refresh_agent(&self) {
        let InstallKind::Compose(agent) = &self.install.kind else {
            return;
        };
        let answer = agent.0.ask(AgentRequest::Status).await;
        let mut inner = self.inner.lock();
        match answer {
            Ok(AgentResponse::Status(status)) => {
                inner.agent = Some(status);
                inner.agent_error = None;
            }
            Ok(other) => {
                inner.agent = None;
                inner.agent_error = Some(format!(
                    "the deploy agent answered a status question with {other:?}"
                ));
            }
            Err(error) => {
                inner.agent = None;
                inner.agent_error = Some(error);
            }
        }
    }

    /// Change the channel or auto-update. A new channel drops what the old
    /// one offered and checks again soon.
    pub fn configure(
        &self,
        channel: Option<&str>,
        auto_update: Option<bool>,
        set_by: Option<&str>,
    ) -> Result<HostUpdateStatus, String> {
        let mut settings = self.store.load()?;
        let mut channel_changed = false;
        if let Some(raw) = channel {
            let channel = normalize_channel(raw)
                .ok_or_else(|| format!("{raw:?} is not a release channel (stable or beta)"))?;
            channel_changed = channel != settings.channel;
            settings.channel = channel.to_owned();
            settings.channel_set_by = set_by.map(str::to_owned);
            settings.channel_set_at_ms = Some(self.now());
        }
        if let Some(auto_update) = auto_update {
            settings.auto_update = auto_update;
        }
        self.store.save(&settings)?;
        if auto_update == Some(false) {
            // An install automatic updates queued is withdrawn with them; one
            // its owner asked for stays.
            let mut inner = self.inner.lock();
            if inner.install_requested == Some(false) {
                inner.install_requested = None;
                inner.expected_install = None;
                inner.waiting_for = None;
                if inner.phase == Some(UpdatePhase::WaitingForIdle) {
                    inner.phase = None;
                }
            }
        }
        if channel_changed {
            let mut inner = self.inner.lock();
            inner.available = None;
            inner.install_requested = None;
            inner.expected_install = None;
            inner.waiting_for = None;
            if inner.phase == Some(UpdatePhase::WaitingForIdle) {
                inner.phase = None;
            }
            inner.next_check_at = self.now();
        }
        self.wake.notify_one();
        Ok(self.status())
    }

    fn begin(&self, phase: UpdatePhase) -> Result<BusyGuard<'_>, String> {
        let mut inner = self.inner.lock();
        if inner.rollback_failed {
            return Err(
                "previous update rollback did not finish; repair the host install before updating"
                    .into(),
            );
        }
        if inner.trial.is_some() {
            return Err("an update is being verified; try again once it settles".into());
        }
        if inner.busy {
            return Err("an update operation is already running".into());
        }
        if inner.activation_deadline.is_some() {
            return Err("the deploy agent is switching this host to its update".into());
        }
        if inner
            .agent
            .as_ref()
            .is_some_and(|agent| agent.phase != AgentPhase::Idle)
        {
            return Err("the deploy agent is busy with an update".into());
        }
        inner.busy = true;
        inner.phase = Some(phase);
        Ok(BusyGuard(&self.inner))
    }

    /// Whether the install under way is still wanted: an owner's request
    /// always is; an automatic one only while it is queued and automatic
    /// updates stay on. Asked again right before anything switches.
    fn still_wanted(&self, manual: bool) -> bool {
        self.inner.lock().install_requested.is_some() && (manual || self.auto_update())
    }

    /// Stop an install that is no longer wanted before it switches.
    fn withdrawn(&self) -> Result<(), String> {
        let mut inner = self.inner.lock();
        inner.phase = None;
        inner.waiting_for = None;
        log::info!("host update: the queued install is no longer wanted; it is withdrawn");
        Ok(())
    }

    /// Look for a release this host may install now.
    pub async fn check(&self, manual: bool) -> Result<HostUpdateStatus, String> {
        self.refresh_agent().await;
        let settings = self.store.load()?;
        let guard = self.begin(UpdatePhase::Checking)?;
        let result = self.look_up(&settings, manual).await;
        {
            let mut inner = self.inner.lock();
            inner.phase = None;
            if self.left_channel(&settings.channel) {
                drop(inner);
                drop(guard);
                return Ok(self.status());
            }
            inner.last_checked_at = Some(self.now());
            match &result {
                Ok(available) => {
                    let prev_id = inner
                        .available
                        .as_ref()
                        .map(|r| (r.version.as_str(), release_artifact_id(r)));
                    let next_id = available
                        .as_ref()
                        .map(|r| (r.version.as_str(), release_artifact_id(r)));
                    if prev_id != next_id {
                        inner.install_requested = None;
                        inner.expected_install = None;
                        inner.waiting_for = None;
                    }
                    inner.available = available.clone();
                    inner.last_error = None;
                }
                Err(error) => inner.last_error = Some(error.clone()),
            }
        }
        drop(guard);
        result.map(|_| self.status())
    }

    /// What the catalog signs and the Worker rolls for `settings` now.
    async fn look_up(
        &self,
        settings: &HostUpdateSettings,
        manual: bool,
    ) -> Result<Option<HostRelease>, String> {
        let target = self
            .install
            .target
            .clone()
            .ok_or("this host does not know which platform it runs on")?;
        let root = self
            .trust_root
            .as_ref()
            .ok_or("this build ships no update trust root")?;
        check_host_release(
            self.deps.network.as_ref(),
            root,
            &self.store.trust(),
            &HostCheck {
                channel: settings.channel.clone(),
                target,
                current_version: self.install.version.clone(),
                bucket: settings.rollout_bucket,
                manual,
                now_ms: self.now(),
            },
        )
        .await
    }

    /// Ask once more, right before a switch: the release may have waited hours
    /// for idle, and its rollout may have been paused or replaced meanwhile.
    /// `false` ends this attempt with the updater already saying where it is.
    async fn still_offered(&self, release: &HostRelease, manual: bool) -> Result<bool, String> {
        let settings = self.store.load()?;
        let offered = self.look_up(&settings, manual).await?;
        let mut inner = self.inner.lock();
        if self.left_channel(&settings.channel) {
            inner.phase = None;
            return Ok(false);
        }
        if offered.as_ref().is_some_and(|offered| {
            offered.version == release.version
                && release_artifact_id(offered) == release_artifact_id(release)
        }) {
            return Ok(true);
        }
        log::info!(
            "host update: {} is no longer offered to this host; not installing it",
            release.version
        );
        inner.phase = None;
        // An automatic install goes on with what replaced it, on a later tick.
        if offered.is_none() {
            inner.install_requested = None;
        }
        inner.available = offered;
        if manual {
            return Err(format!(
                "candidate_changed: {} is no longer offered to this host",
                release.version
            ));
        }
        Ok(false)
    }

    /// Install a specific user-confirmed version (and optional artifact digest)
    /// as soon as the host is idle, refusing candidate drift (HU-04).
    pub async fn request_install_checked(
        &self,
        expected_version: &str,
        expected_artifact: Option<&str>,
    ) -> Result<HostUpdateStatus, String> {
        self.request_install_inner(Some((expected_version, expected_artifact)))
            .await
    }

    /// Install the available release as soon as the host is idle.
    pub async fn request_install(&self) -> Result<HostUpdateStatus, String> {
        self.request_install_inner(None).await
    }

    async fn request_install_inner(
        &self,
        expected: Option<(&str, Option<&str>)>,
    ) -> Result<HostUpdateStatus, String> {
        if self.inner.lock().rollback_failed {
            return Err(
                "previous update rollback did not finish; repair the host install before updating"
                    .into(),
            );
        }
        if let InstallKind::Unmanaged(reason) = self.install.kind {
            return Err(match reason {
                UnmanagedReason::DesktopApp => {
                    "this host is the desktop app; it updates from its own Update Center".into()
                }
                UnmanagedReason::NotInstalled => {
                    "this host does not run from an install home; run `cognia-server service install` again".into()
                }
                UnmanagedReason::NotAService => {
                    "this host is not running as its OS service, so nothing would restart it".into()
                }
                UnmanagedReason::NoDeployAgent => {
                    "this Compose host has no deploy agent to activate a new image".into()
                }
            });
        }
        if self.inner.lock().available.is_none() {
            self.check(true).await?;
        }
        {
            let mut inner = self.inner.lock();
            let Some(release) = inner.available.as_ref() else {
                return Err("this host is up to date".into());
            };
            if let Some((expected_version, expected_artifact)) = expected {
                if release.version != expected_version {
                    return Err(format!(
                        "candidate_changed: available release is {}, not {}",
                        release.version, expected_version
                    ));
                }
                if let Some(expected_art) = expected_artifact {
                    let actual_art = release_artifact_id(release);
                    if actual_art != expected_art {
                        return Err(format!(
                            "candidate_changed: available artifact for {} changed",
                            release.version
                        ));
                    }
                }
            }
            inner.install_requested = Some(true);
            inner.expected_install =
                expected.map(|(v, a)| (v.to_owned(), a.map(str::to_owned)));
        }
        self.wake.notify_one();
        Ok(self.status())
    }

    /// One step of the background flow: install a wanted release once idle.
    pub async fn tick(&self) {
        if self.activation_overdue() {
            return;
        }
        let (release, manual) = {
            let mut inner = self.inner.lock();
            if inner.busy || inner.trial.is_some() || inner.rollback_failed {
                return;
            }
            let (release, manual) = match (&inner.available, inner.install_requested) {
                (Some(release), Some(manual)) => (release.clone(), manual),
                _ => return,
            };
            if let Some((expected_version, expected_artifact)) = &inner.expected_install {
                let version_mismatch = release.version != *expected_version;
                let artifact_mismatch = expected_artifact
                    .as_deref()
                    .is_some_and(|exp| release_artifact_id(&release) != exp);
                if version_mismatch || artifact_mismatch {
                    inner.last_error = Some(if version_mismatch {
                        format!(
                            "candidate_changed: available release is {}, not {}",
                            release.version, expected_version
                        )
                    } else {
                        format!(
                            "candidate_changed: available artifact for {} changed",
                            release.version
                        )
                    });
                    inner.install_requested = None;
                    inner.expected_install = None;
                    inner.waiting_for = None;
                    inner.phase = None;
                    return;
                }
            }
            (release, manual)
        };
        if !self.still_wanted(manual) {
            let mut inner = self.inner.lock();
            inner.install_requested = None;
            inner.expected_install = None;
            inner.waiting_for = None;
            inner.phase = None;
            return;
        }
        let report = self.deps.idle.report(self.now());
        // A host whose brain is gone has nothing running, but nothing to
        // prove its new version against either: only its owner's own request
        // goes ahead, with a stricter trial (see [`Self::install`]).
        if !report.is_idle() || (report.brain_unavailable && !manual) {
            let mut inner = self.inner.lock();
            inner.waiting_for = Some(report);
            inner.phase = Some(UpdatePhase::WaitingForIdle);
            return;
        }
        if let Err(error) = self.install(&release, manual).await {
            log::warn!(
                "host update: installing {} failed: {error}",
                release.version
            );
            let mut inner = self.inner.lock();
            inner.last_error = Some(error);
            inner.install_requested = None;
            inner.expected_install = None;
            inner.phase = None;
        }
    }

    /// Past the grace an accepted Compose update had to restart this host:
    /// resume writes and say so. `true` while an activation is pending.
    fn activation_overdue(&self) -> bool {
        let now = self.now();
        let released = {
            let mut inner = self.inner.lock();
            match inner.activation_deadline {
                None => return false,
                Some(deadline) if now <= deadline => return true,
                Some(_) => {
                    inner.activation_deadline = None;
                    inner.phase = None;
                    inner.last_error = Some(
                        "the deploy agent accepted the update but did not restart this host".into(),
                    );
                    inner.held_writes.take()
                }
            }
        };
        drop(released);
        log::warn!("host update: the deploy agent did not restart this host; writes resume");
        true
    }

    /// A Compose host: the deploy agent checks the catalog itself and pulls
    /// while writes keep flowing; then writes are held, idle is checked once
    /// more, and the agent is asked to switch to that very attempt.
    async fn install_through_agent(
        &self,
        agent: &ComposeAgent,
        release: &HostRelease,
        manual: bool,
    ) -> Result<(), String> {
        if !matches!(release.artifact, HostArtifact::Image { .. }) {
            return Err("a Compose host installs images, not archives".into());
        }
        let guard = self.begin(UpdatePhase::Downloading)?;
        self.inner.lock().waiting_for = None;
        let settings = self.store.load()?;
        let prepared = match agent
            .0
            .ask(AgentRequest::Prepare(UpdateRequest {
                channel: settings.channel,
                bucket: settings.rollout_bucket,
                manual,
                current_version: self.install.version.clone(),
                expect_version: release.version.clone(),
                expect_artifact: Some(release_artifact_id(release)),
            }))
            .await
        {
            Ok(AgentResponse::Prepared(prepared)) => prepared,
            Ok(AgentResponse::Refused { error, code }) => {
                let message = format!("the deploy agent refused: {error}");
                if code.as_deref() == Some(CANDIDATE_CHANGED) {
                    // What this host found is out of date: the next request
                    // looks again, and its owner confirms what that finds.
                    self.inner.lock().available = None;
                    return Err(format!("candidate_changed: {message}"));
                }
                // Only a code the device knows is kept: the status it
                // reports is a closed contract.
                self.inner.lock().refusal = code
                    .filter(|code| REFUSAL_CODES.contains(&code.as_str()))
                    .map(|code| (code, message.clone()));
                return Err(message);
            }
            Ok(other) => {
                return Err(format!(
                    "the deploy agent answered a prepare with {other:?}"
                ))
            }
            // Nothing switches without an `activate`, so a lost answer costs
            // only a pulled image; the agent drops the attempt on the next
            // prepare.
            Err(error) => return Err(error),
        };
        if !self.still_wanted(manual) {
            cancel_attempt(agent, &prepared.attempt_id).await;
            return self.withdrawn();
        }
        // The pull may have taken half an hour since the agent checked.
        match self.still_offered(release, manual).await {
            Ok(true) => {}
            Ok(false) => {
                cancel_attempt(agent, &prepared.attempt_id).await;
                return Ok(());
            }
            Err(error) => {
                cancel_attempt(agent, &prepared.attempt_id).await;
                return Err(error);
            }
        }
        self.inner.lock().phase = Some(UpdatePhase::Installing);
        let writes = match self.deps.writes.pause().await {
            Ok(writes) => writes,
            Err(error) => {
                cancel_attempt(agent, &prepared.attempt_id).await;
                return Err(error);
            }
        };
        // Solicit a fresh brain activity report after writes are
        // paused, and re-enforce the automatic-update `brain_unavailable`
        // refusal before activating so a brain that disconnected or started a
        // run during image pull cannot be cut off or bypassed.
        let refreshed = self.deps.idle.refresh_before_switch().await;
        let report = self.deps.idle.report(self.now());
        if !refreshed
            || !report.is_idle()
            || (report.brain_unavailable && !manual)
            || !self.still_wanted(manual)
        {
            drop(writes);
            cancel_attempt(agent, &prepared.attempt_id).await;
            if !self.still_wanted(manual) {
                return self.withdrawn();
            }
            let mut inner = self.inner.lock();
            inner.waiting_for = Some(if !refreshed {
                IdleReport {
                    active_runs: None,
                    ..report
                }
            } else {
                report
            });
            inner.phase = Some(UpdatePhase::WaitingForIdle);
            return Ok(());
        }
        let attempt = AttemptRef {
            attempt_id: prepared.attempt_id.clone(),
        };
        let switching = match agent.0.ask(AgentRequest::Activate(attempt.clone())).await {
            Ok(AgentResponse::Activating(answered)) if answered == attempt => Ok(true),
            Ok(AgentResponse::Refused { error, .. }) => {
                Err(format!("the deploy agent refused: {error}"))
            }
            Ok(other) => {
                self.reconcile_activation(
                    agent,
                    &prepared,
                    format!("the deploy agent answered an activate with {other:?}"),
                )
                .await
            }
            Err(error) => self.reconcile_activation(agent, &prepared, error).await,
        };
        match switching {
            Ok(true) => {
                log::info!(
                    "host update: the deploy agent is switching {} → {}",
                    prepared.from,
                    prepared.to
                );
                let mut inner = self.inner.lock();
                inner.phase = Some(UpdatePhase::Restarting);
                inner.install_requested = None;
                inner.expected_install = None;
                inner.available = None;
                inner.activation_deadline = Some(self.now() + ACTIVATION_GRACE.as_millis() as i64);
                inner.held_writes = Some(HeldWrites(writes));
                drop(inner);
                drop(guard);
                Ok(())
            }
            Ok(false) => unreachable!("reconcile_activation never answers Ok(false)"),
            Err(error) => {
                drop(writes);
                Err(error)
            }
        }
    }

    /// The `activate` answer was lost or unexpected: read the attempt back.
    /// `Ok(true)` keeps writes held for a switch that is (or may be) under
    /// way; `Err` means the attempt did not switch and writes may resume.
    async fn reconcile_activation(
        &self,
        agent: &ComposeAgent,
        prepared: &AcceptedUpdate,
        cause: String,
    ) -> Result<bool, String> {
        let status = match agent.0.ask(AgentRequest::Status).await {
            Ok(AgentResponse::Status(status)) => status,
            _ => {
                // Cannot tell whether it switches: hold writes until the
                // activation grace says it did not.
                log::warn!(
                    "host update: could not confirm attempt {} ({cause}); holding writes",
                    prepared.attempt_id
                );
                self.inner.lock().last_error = Some(format!(
                    "could not confirm the deploy agent's switch ({cause}); writes stay held until it restarts this host or the grace period ends"
                ));
                return Ok(true);
            }
        };
        let ours = status
            .trial
            .as_ref()
            .is_some_and(|trial| trial.attempt_id == prepared.attempt_id);
        match (ours, status.phase) {
            (true, AgentPhase::Activating | AgentPhase::Trial | AgentPhase::RollingBack) => {
                Ok(true)
            }
            (true, AgentPhase::Prepared) => {
                cancel_attempt(agent, &prepared.attempt_id).await;
                Err(format!("the deploy agent did not switch: {cause}"))
            }
            _ => Err(format!("the deploy agent did not switch: {cause}")),
        }
    }

    async fn install(&self, release: &HostRelease, manual: bool) -> Result<(), String> {
        if let InstallKind::Compose(agent) = &self.install.kind {
            return self.install_through_agent(agent, release, manual).await;
        }
        let home = self
            .home()
            .ok_or("this host cannot install updates itself")?
            .clone();
        let HostArtifact::Archive {
            url,
            sha256,
            size_bytes,
        } = &release.artifact
        else {
            return Err("a native host installs archives, not images".into());
        };
        let guard = self.begin(UpdatePhase::Downloading)?;
        self.inner.lock().waiting_for = None;
        let staged = self.inner.lock().staged.clone();
        let expected_staged = (release.version.clone(), sha256.clone());
        if staged.as_ref() != Some(&expected_staged)
            || !home.version_dir(&release.version).is_dir()
        {
            let downloads = home.root().join("downloads");
            let file = downloads.join(format!(
                "cognia-host-{}-{}.tar.gz",
                release.version, release.target
            ));
            let partial = file.with_extension("partial");
            std::fs::create_dir_all(&downloads).map_err(|error| error.to_string())?;
            let result = self
                .deps
                .network
                .download(url, &partial, size_bytes.unwrap_or(MAX_ARCHIVE_BYTES))
                .await
                .and_then(|()| std::fs::rename(&partial, &file).map_err(|e| e.to_string()));
            if let Err(error) = result {
                let _ = std::fs::remove_file(&partial);
                return Err(error);
            }
            self.inner.lock().phase = Some(UpdatePhase::Installing);
            let expected = ExpectedRelease {
                version: release.version.clone(),
                target: release.target.clone(),
                sha256: sha256.clone(),
                contract_version: release.contract_version,
                catalog_hash: release.catalog_hash.clone(),
            };
            let stage_home = home.clone();
            let stage_file = file.clone();
            let staged = tokio::task::spawn_blocking(move || {
                stage_home.stage_archive(&stage_file, &expected)
            })
            .await
            .map_err(|error| error.to_string())?;
            let _ = std::fs::remove_file(&file);
            staged.map_err(|error| error.to_string())?;
            self.inner.lock().staged = Some((release.version.clone(), sha256.clone()));
        }

        // The last gate: still wanted, still idle, writes held off, then switch.
        if !self.still_wanted(manual) {
            return self.withdrawn();
        }
        self.inner.lock().phase = Some(UpdatePhase::Installing);
        let report = self.deps.idle.report(self.now());
        if !report.is_idle() || (report.brain_unavailable && !manual) {
            let mut inner = self.inner.lock();
            inner.waiting_for = Some(report);
            inner.phase = Some(UpdatePhase::WaitingForIdle);
            return Ok(());
        }
        if !self.still_offered(release, manual).await? {
            return Ok(());
        }
        let writes = self.deps.writes.pause().await?;
        let refreshed = self.deps.idle.refresh_before_switch().await;
        let report = self.deps.idle.report(self.now());
        if !refreshed
            || !report.is_idle()
            || (report.brain_unavailable && !manual)
            || !self.still_wanted(manual)
        {
            drop(writes);
            if !self.still_wanted(manual) {
                return self.withdrawn();
            }
            let mut inner = self.inner.lock();
            inner.waiting_for = Some(if !refreshed {
                IdleReport {
                    active_runs: None,
                    ..report
                }
            } else {
                report
            });
            inner.phase = Some(UpdatePhase::WaitingForIdle);
            return Ok(());
        }
        let now = self.now();
        let to = release.version.clone();
        let switch_home = home.clone();
        let baseline = match self.deps.idle.runtime_baseline() {
            Ok(baseline) => baseline,
            // A host whose brain is gone (refused, parked, crashed) has no
            // failures to record. Its owner's request installs anyway, and the
            // trial then exempts nothing: every required runtime must come up.
            Err(_) if manual && report.brain_unavailable => Vec::new(),
            Err(error) => return Err(error),
        };
        let pending = tokio::task::spawn_blocking(move || {
            switch_home.begin_switch(&to, now, TRIAL_WINDOW.as_millis() as i64, baseline)
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        log::info!(
            "host update: switched {} → {}; restarting to prove it",
            pending.from,
            pending.to
        );
        self.inner.lock().phase = Some(UpdatePhase::Restarting);
        // Writes stay paused until the process is gone.
        std::mem::forget(writes);
        drop(guard);
        (self.deps.restart)();
        Ok(())
    }

    /// The background loop: automatic checks, and installs once idle.
    pub async fn run(self: Arc<Self>) {
        loop {
            self.refresh_agent().await;
            let now = self.now();
            let due = {
                let mut inner = self.inner.lock();
                let due = self.checks_itself(&inner) && now >= inner.next_check_at;
                if due {
                    // Before the check: a channel changed while it runs asks
                    // for another one right after it.
                    let jitter = rand::random::<u64>() % (30 * 60 * 1000);
                    inner.next_check_at = now + CHECK_INTERVAL.as_millis() as i64 + jitter as i64;
                }
                due
            };
            if due {
                match self.check(false).await {
                    Ok(_) => {
                        let mut inner = self.inner.lock();
                        if inner.available.is_some() {
                            inner.install_requested.get_or_insert(false);
                        }
                    }
                    Err(error) => log::info!("host update: check failed: {error}"),
                }
            }
            self.tick().await;
            match self.next_wake() {
                Some(wait) => tokio::select! {
                    () = tokio::time::sleep(wait) => {}
                    () = self.wake.notified() => {}
                },
                None => self.wake.notified().await,
            }
        }
    }

    /// Whether this host looks for updates on its own now.
    fn checks_itself(&self, inner: &Inner) -> bool {
        self.auto_update() && inner.trial.is_none() && !inner.rollback_failed
    }

    /// How long until the background loop has something to do, or `None` when
    /// only a request, a settings change or the end of a trial gives it work
    /// (each wakes it).
    fn next_wake(&self) -> Option<Duration> {
        let inner = self.inner.lock();
        if inner.install_requested.is_some()
            || inner.activation_deadline.is_some()
            || self.store.load().is_err()
        {
            return Some(IDLE_POLL);
        }
        self.checks_itself(&inner).then(|| {
            let until = u64::try_from(inner.next_check_at - self.now()).unwrap_or(0);
            Duration::from_millis(until).min(CHECK_WAKE)
        })
    }

    /// Prove a new version (this process): commit once its brain has stayed
    /// accepted for [`TRIAL_SETTLE`], roll back on a refused brain or at the
    /// deadline. Rolling back restarts into the version it came from.
    pub async fn supervise_trial(
        self: Arc<Self>,
        home: InstallHome,
        pending: PendingUpdate,
        health: Arc<dyn TrialHealth>,
        poll: Duration,
        settle: Duration,
    ) -> UpdateOutcome {
        self.inner.lock().trial = Some(pending.clone());
        let mut healthy_since: Option<i64> = None;
        let outcome = loop {
            let signal = health
                .signal(&pending.baseline_failed_required_runtimes)
                .await;
            let now = self.now();
            match signal {
                TrialSignal::Refused(reason) => {
                    break self.finish_trial(
                        &home,
                        Err(format!("its server refused its brain ({reason})")),
                    );
                }
                // The deadline is hard: health that settles after it is too
                // late to commit.
                _ if now > pending.deadline_ms => {
                    break self
                        .finish_trial(&home, Err("it did not become healthy in time".into()));
                }
                TrialSignal::Healthy => {
                    let since = *healthy_since.get_or_insert(now);
                    if now - since >= settle.as_millis() as i64 {
                        break self.finish_trial(&home, Ok(()));
                    }
                }
                TrialSignal::Waiting => healthy_since = None,
            }
            tokio::time::sleep(poll).await;
        };
        outcome
    }

    fn finish_trial(&self, home: &InstallHome, result: Result<(), String>) -> UpdateOutcome {
        let now = self.now();
        let outcome = match &result {
            Ok(()) => home.commit(now),
            Err(reason) => home.roll_back(reason, now),
        };
        match outcome {
            Ok(Some(outcome)) => {
                self.inner.lock().trial = None;
                self.wake.notify_one();
                if result.is_err() {
                    log::error!(
                        "host update: {} rolled back to {}: {}",
                        outcome.to,
                        outcome.from,
                        outcome.reason.as_deref().unwrap_or("")
                    );
                    (self.deps.restart)();
                } else {
                    log::info!("host update: {} is installed", outcome.to);
                }
                outcome
            }
            other => {
                let error = match other {
                    Err(error) => error.to_string(),
                    _ => "the pending update marker is gone".to_owned(),
                };
                log::error!("host update: could not finish the trial: {error}");
                let remaining_pending = home.pending();
                let attempt_id = remaining_pending
                    .as_ref()
                    .map(|p| p.attempt_id.clone())
                    .unwrap_or_default();
                let from = remaining_pending
                    .as_ref()
                    .map(|p| p.from.clone())
                    .unwrap_or_default();
                let enter_rollback_failed = result.is_err() || remaining_pending.is_some();
                {
                    let mut inner = self.inner.lock();
                    if enter_rollback_failed {
                        inner.rollback_failed = true;
                        inner.trial = remaining_pending;
                        inner.phase = Some(UpdatePhase::RollingBack);
                        inner.last_error = Some(error.clone());
                    } else {
                        inner.trial = None;
                        self.wake.notify_one();
                    }
                }
                // Only restart when `current` clearly resolved to another version;
                // a missing/broken symlink (`None`) stays in maintenance rather than
                // crash-looping (HU-15).
                if home
                    .current_version()
                    .as_deref()
                    .is_some_and(|v| v != self.install.version.as_str())
                {
                    (self.deps.restart)();
                }
                UpdateOutcome {
                    attempt_id,
                    from,
                    to: self.install.version.clone(),
                    result: if enter_rollback_failed {
                        cognia_host_service::install_home::UpdateResult::RollbackFailed
                    } else {
                        cognia_host_service::install_home::UpdateResult::Installed
                    },
                    reason: Some(error),
                    at_ms: now,
                }
            }
        }
    }
}

fn release_artifact_id(release: &HostRelease) -> String {
    match &release.artifact {
        HostArtifact::Archive { sha256, .. } => sha256.clone(),
        HostArtifact::Image { digest, .. } => digest.clone(),
    }
}

/// Drop a prepared attempt the host will not activate. Best effort: the
/// agent also drops it on the next prepare or when it restarts.
async fn cancel_attempt(agent: &ComposeAgent, attempt_id: &str) {
    let answer = agent
        .0
        .ask(AgentRequest::Cancel(AttemptRef {
            attempt_id: attempt_id.to_owned(),
        }))
        .await;
    if !matches!(answer, Ok(AgentResponse::Cancelled(_))) {
        log::warn!("host update: could not cancel attempt {attempt_id}: {answer:?}");
    }
}

#[cfg(test)]
mod tests {
    //! The host updater against a fake Worker, a real install home and signed
    //! catalogs built with the conformance fixture's keys.

    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use async_trait::async_trait;
    use cognia_host_service::install_home::{InstallHome, UpdateOutcome, UpdateResult};
    use cognia_host_service::test_support::{write_archive, write_install};
    use cognia_host_service::update_agent::{
        AcceptedUpdate, AgentPhase, AgentRequest, AgentResponse, AgentStatus, AgentTrial,
        AttemptRef,
    };
    use cognia_update_catalog::test_support::{host_release_entries, root, sign_bundle};
    use parking_lot::Mutex;
    use serde_json::{json, Value};

    use super::{
        trial_runtimes_ready, ComposeAgent, DetectInput, HostInstall, HostUpdater, HostUpdaterDeps,
        InstallKind, TrialHealth, TrialSignal, UnmanagedReason, UpdateAgent, UpdatePhase,
        WriteGate, ACTIVATION_GRACE,
    };
    use crate::host_update::idle::{IdleProbe, IdleReport};
    use crate::host_update::network::{RolloutAnswer, RolloutQuery, UpdateNetwork};

    const TARGET: &str = "darwin-arm64";
    const BASE_MS: i64 = 1_760_000_000_000;

    #[derive(Default)]
    struct FakeNetwork {
        catalog: Mutex<Option<Value>>,
        rollout: Mutex<Option<RolloutAnswer>>,
        archive: Mutex<Option<PathBuf>>,
        rollout_queries: Mutex<Vec<RolloutQuery>>,
        downloads: AtomicUsize,
        /// Runs while a catalog answer is on its way.
        on_catalog: Mutex<Option<Hook>>,
        /// Runs once an archive has arrived.
        on_download: Mutex<Option<Hook>>,
    }

    type Hook = Box<dyn Fn() + Send + Sync>;

    #[async_trait]
    impl UpdateNetwork for FakeNetwork {
        async fn catalog(&self, _channel: &str) -> Result<Option<Value>, String> {
            if let Some(hook) = self.on_catalog.lock().as_ref() {
                hook();
            }
            Ok(self.catalog.lock().clone())
        }

        async fn rollout(&self, query: &RolloutQuery) -> Result<Option<RolloutAnswer>, String> {
            self.rollout_queries.lock().push(query.clone());
            Ok(self.rollout.lock().clone())
        }

        async fn download(&self, _url: &str, destination: &Path, _max: u64) -> Result<(), String> {
            self.downloads.fetch_add(1, Ordering::SeqCst);
            let source = self.archive.lock().clone().ok_or("no archive")?;
            std::fs::copy(source, destination).map_err(|error| error.to_string())?;
            if let Some(hook) = self.on_download.lock().as_ref() {
                hook();
            }
            Ok(())
        }
    }

    /// Reports in order, repeating the last one.
    struct FakeIdle(Mutex<Vec<IdleReport>>, Mutex<Result<Vec<String>, String>>);

    impl FakeIdle {
        fn set(&self, reports: Vec<IdleReport>) {
            *self.0.lock() = reports;
        }
    }

    impl IdleProbe for FakeIdle {
        fn runtime_baseline(&self) -> Result<Vec<String>, String> {
            self.1.lock().clone()
        }
        fn report(&self, _now_ms: i64) -> IdleReport {
            let mut reports = self.0.lock();
            if reports.len() > 1 {
                reports.remove(0)
            } else {
                reports[0].clone()
            }
        }
    }

    /// Counts pauses, and how many pause guards are still held.
    #[derive(Default)]
    struct FakeWrites(AtomicUsize, Arc<AtomicUsize>);

    struct PauseGuard(Arc<AtomicUsize>);

    impl Drop for PauseGuard {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    impl FakeWrites {
        fn held(&self) -> usize {
            self.1.load(Ordering::SeqCst)
        }
    }

    #[async_trait]
    impl WriteGate for FakeWrites {
        async fn pause(&self) -> Result<Box<dyn std::any::Any + Send>, String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            self.1.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(PauseGuard(Arc::clone(&self.1))))
        }
    }

    struct FixedHealth(TrialSignal);

    #[async_trait]
    impl TrialHealth for FixedHealth {
        async fn signal(&self, _: &[String]) -> TrialSignal {
            self.0.clone()
        }
    }

    fn quiet() -> IdleReport {
        IdleReport {
            active_runs: Some(0),
            ..IdleReport::default()
        }
    }

    struct Harness {
        _tmp: tempfile::TempDir,
        home: InstallHome,
        network: Arc<FakeNetwork>,
        idle: Arc<FakeIdle>,
        writes: Arc<FakeWrites>,
        restarts: Arc<AtomicUsize>,
        updater: Arc<HostUpdater>,
        archive_sha: String,
    }

    /// A native host on 1.4.0, a signed 1.5.0 release, and a Worker rolling it.
    fn harness() -> Harness {
        harness_with(|home| InstallKind::Native(home.clone()), true)
    }

    fn harness_with(kind: impl FnOnce(&InstallHome) -> InstallKind, trust: bool) -> Harness {
        let tmp = tempfile::tempdir().unwrap();
        let unpacked = tmp.path().join("unpacked");
        write_install(&unpacked, "1.4.0", TARGET);
        let data = tmp.path().join("data");
        let home = InstallHome::in_data_dir(&data);
        home.adopt(&unpacked).unwrap();
        let (archive, archive_sha) = write_archive(tmp.path(), "1.5.0", TARGET, |_| {});

        let network = Arc::new(FakeNetwork::default());
        *network.catalog.lock() = Some(sign_bundle(
            host_release_entries(
                "1.5.0",
                "stable",
                TARGET,
                json!({ "url": "https://example.test/host.tar.gz", "sha256": archive_sha }),
            ),
            1,
            chrono::DateTime::from_timestamp_millis(BASE_MS).unwrap(),
        ));
        *network.rollout.lock() = Some(RolloutAnswer {
            version: "1.5.0".into(),
            digest: Some(archive_sha.clone()),
        });
        *network.archive.lock() = Some(archive);
        let idle = Arc::new(FakeIdle(
            Mutex::new(vec![quiet()]),
            Mutex::new(Ok(Vec::new())),
        ));
        let writes = Arc::new(FakeWrites::default());
        let restarts = Arc::new(AtomicUsize::new(0));
        let start = tokio::time::Instant::now();
        let restart_count = Arc::clone(&restarts);
        let updater = HostUpdater::new(
            &data,
            HostInstall {
                kind: kind(&home),
                version: "1.4.0".into(),
                target: Some(TARGET.into()),
            },
            trust.then(root),
            HostUpdaterDeps {
                network: network.clone(),
                idle: idle.clone(),
                writes: writes.clone(),
                restart: Arc::new(move || {
                    restart_count.fetch_add(1, Ordering::SeqCst);
                }),
                clock: Arc::new(move || BASE_MS + start.elapsed().as_millis() as i64),
            },
        );
        Harness {
            _tmp: tmp,
            home,
            network,
            idle,
            writes,
            restarts,
            updater,
            archive_sha,
        }
    }

    #[tokio::test]
    async fn offers_a_release_the_catalog_signs_and_the_worker_rolls() {
        let h = harness();
        let status = h.updater.check(false).await.unwrap();
        assert_eq!(status.available.unwrap().version, "1.5.0");
        assert_eq!(status.phase, UpdatePhase::Available);
        assert_eq!(status.install, "native");
        assert!(status.last_checked_at.is_some());
        let query = h.network.rollout_queries.lock()[0].clone();
        assert_eq!(
            (
                query.target.as_str(),
                query.current_version.as_str(),
                query.manual
            ),
            (TARGET, "1.4.0", false)
        );
    }

    #[tokio::test]
    async fn the_worker_can_hold_a_release_back_but_never_substitute_one() {
        let h = harness();
        for answer in [
            None,
            Some(RolloutAnswer {
                version: "1.5.0".into(),
                digest: Some("0".repeat(64)),
            }),
            Some(RolloutAnswer {
                version: "1.6.0".into(),
                digest: Some(h.archive_sha.clone()),
            }),
        ] {
            *h.network.rollout.lock() = answer;
            let status = h.updater.check(false).await.unwrap();
            assert!(status.available.is_none());
            assert_eq!(status.phase, UpdatePhase::Idle);
        }
    }

    #[tokio::test]
    async fn an_unverifiable_catalog_is_an_error_never_an_update() {
        let h = harness();
        h.network.catalog.lock().as_mut().unwrap()["targets"]["signed"]["entries"][0]["url"] =
            json!("https://elsewhere.test/host.tar.gz");
        let error = h.updater.check(false).await.unwrap_err();
        assert!(error.contains("targets"), "{error}");
        let status = h.updater.status();
        assert!(status.available.is_none());
        assert_eq!(status.last_error.as_deref(), Some(error.as_str()));

        let untrusting = harness_with(|home| InstallKind::Native(home.clone()), false);
        assert!(untrusting
            .updater
            .check(false)
            .await
            .unwrap_err()
            .contains("trust root"));
    }

    #[tokio::test]
    async fn a_new_channel_drops_what_the_old_one_offered() {
        let h = harness();
        h.updater.check(false).await.unwrap();
        assert!(h
            .updater
            .configure(Some("nightly"), None, None)
            .unwrap_err()
            .contains("not a release channel"));
        let status = h
            .updater
            .configure(Some("beta"), Some(false), Some("owner-phone"))
            .unwrap();
        assert_eq!(status.channel, "beta");
        assert!(!status.auto_update);
        assert_eq!(status.channel_set_by.as_deref(), Some("owner-phone"));
        assert!(status.available.is_none());
        // Settings outlive the process.
        assert_eq!(h.updater.settings().unwrap().channel, "beta");
    }

    fn publish(network: &FakeNetwork, channel: &str, artifact_sha: &str, version: u64) {
        *network.catalog.lock() = Some(sign_bundle(
            host_release_entries(
                "1.5.0",
                channel,
                TARGET,
                json!({ "url": "https://example.test/host.tar.gz", "sha256": artifact_sha }),
            ),
            version,
            chrono::DateTime::from_timestamp_millis(BASE_MS).unwrap(),
        ));
    }

    /// H07: a beta answer that arrives after the owner moved the host to
    /// stable is neither offered nor queued, and stable is asked right away.
    #[tokio::test(start_paused = true)]
    async fn an_answer_for_a_channel_the_host_left_is_dropped() {
        let h = harness();
        h.updater.configure(Some("beta"), None, None).unwrap();
        publish(&h.network, "beta", &h.archive_sha, 1);
        let updater = Arc::downgrade(&h.updater);
        *h.network.on_catalog.lock() = Some(Box::new(move || {
            if let Some(updater) = updater.upgrade() {
                updater.configure(Some("stable"), None, None).unwrap();
            }
        }));
        let status = h.updater.check(true).await.unwrap();
        assert_eq!(status.channel, "stable");
        assert!(status.available.is_none(), "beta is not offered on stable");
        assert_eq!(status.last_checked_at, None, "stable was never asked");

        // The background loop asks the new channel at once, not in six hours.
        h.updater.configure(Some("beta"), None, None).unwrap();
        let updater = Arc::downgrade(&h.updater);
        let moved = AtomicUsize::new(0);
        *h.network.on_catalog.lock() = Some(Box::new(move || {
            if moved.fetch_add(1, Ordering::SeqCst) == 0 {
                if let Some(updater) = updater.upgrade() {
                    updater.configure(Some("stable"), None, None).unwrap();
                }
            }
        }));
        h.network.rollout_queries.lock().clear();
        let task = tokio::spawn(Arc::clone(&h.updater).run());
        tokio::time::sleep(Duration::from_secs(5)).await;
        task.abort();
        assert!(!h.updater.status().install_requested);
        assert_eq!(h.home.pending(), None);
        assert!(h.updater.status().last_checked_at.is_some());
    }

    /// H04: with automatic updates off nothing is due, so the loop sleeps
    /// until something changes; turning them on checks at once.
    #[tokio::test(start_paused = true)]
    async fn a_host_with_updates_off_sleeps_until_they_are_turned_on() {
        let h = compose_harness();
        h.updater.configure(None, Some(false), None).unwrap();
        let task = tokio::spawn(Arc::clone(&h.updater).run());
        tokio::time::sleep(Duration::from_secs(24 * 60 * 60)).await;
        let asked = h.agent.asked.lock().len();
        assert!(asked <= 2, "the agent was asked {asked} times in a day");
        assert!(h.network.rollout_queries.lock().is_empty());

        h.idle.set(vec![IdleReport { jobs: 1, ..quiet() }]);
        h.updater.configure(None, Some(true), None).unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(h.network.rollout_queries.lock().len(), 1);
        assert!(h.updater.status().install_requested);
        task.abort();
    }

    /// H04: a host whose version is on trial has no check to wait for either,
    /// and resumes checking once the trial commits.
    #[tokio::test(start_paused = true)]
    async fn the_end_of_a_trial_wakes_the_background_loop() {
        let h = harness();
        let pending = switched(&h);
        h.updater.inner.lock().trial = Some(pending.clone());
        assert_eq!(h.updater.next_wake(), None);
        let task = tokio::spawn(Arc::clone(&h.updater).run());
        tokio::time::sleep(super::FIRST_CHECK_DELAY).await;
        assert!(h.network.rollout_queries.lock().is_empty());
        Arc::clone(&h.updater)
            .supervise_trial(
                h.home.clone(),
                pending,
                Arc::new(FixedHealth(TrialSignal::Healthy)),
                Duration::from_secs(1),
                Duration::from_secs(5),
            )
            .await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!h.network.rollout_queries.lock().is_empty());
        task.abort();
    }

    /// H06: a release that waited for idle is asked about again before it is
    /// switched to: its rollout may have been paused meanwhile.
    #[tokio::test(start_paused = true)]
    async fn a_queued_release_whose_rollout_paused_is_not_installed() {
        for manual in [false, true] {
            let h = harness();
            h.idle.set(vec![IdleReport { jobs: 1, ..quiet() }]);
            h.updater.check(manual).await.unwrap();
            h.updater.inner.lock().install_requested = Some(manual);
            h.updater.tick().await;
            assert_eq!(h.updater.status().phase, UpdatePhase::WaitingForIdle);

            *h.network.rollout.lock() = None;
            h.idle.set(vec![quiet()]);
            h.updater.tick().await;
            assert_eq!(h.home.pending(), None);
            assert_eq!(h.restarts.load(Ordering::SeqCst), 0);
            assert_eq!(h.writes.0.load(Ordering::SeqCst), 0, "writes never paused");
            let status = h.updater.status();
            assert!(!status.install_requested);
            assert!(status.available.is_none());
            assert_eq!(status.phase, UpdatePhase::Idle);
            assert_eq!(
                status
                    .last_error
                    .is_some_and(|error| error.contains("candidate_changed")),
                manual,
                "only the owner who asked is told"
            );
        }
    }

    /// H06: the same for a pause that lands while the archive downloads.
    #[tokio::test(start_paused = true)]
    async fn a_rollout_paused_during_the_download_is_not_installed() {
        let h = harness();
        h.updater.request_install().await.unwrap();
        let network = Arc::downgrade(&h.network);
        *h.network.on_download.lock() = Some(Box::new(move || {
            if let Some(network) = network.upgrade() {
                *network.rollout.lock() = None;
            }
        }));
        h.updater.tick().await;
        assert_eq!(h.network.downloads.load(Ordering::SeqCst), 1);
        assert_eq!(h.home.pending(), None);
        assert_eq!(h.restarts.load(Ordering::SeqCst), 0);
    }

    /// H06 on Compose: the pull can take as long as any wait for idle.
    #[tokio::test(start_paused = true)]
    async fn a_rollout_paused_during_the_pull_is_not_activated() {
        let h = compose_harness();
        h.updater.request_install().await.unwrap();
        let network = Arc::downgrade(&h.network);
        *h.agent.on_prepare.lock() = Some(Box::new(move || {
            if let Some(network) = network.upgrade() {
                *network.rollout.lock() = None;
            }
        }));
        h.updater.tick().await;
        assert!(h.agent.activates().is_empty());
        assert_eq!(h.agent.cancels().len(), 1);
        assert_eq!(h.writes.held(), 0);
        assert!(h
            .updater
            .status()
            .last_error
            .unwrap()
            .contains("candidate_changed"));
    }

    /// H08: an agent that finds another image than the one confirmed makes the
    /// host forget what it found, so the owner is asked about the new one.
    #[tokio::test(start_paused = true)]
    async fn an_image_the_agent_no_longer_finds_must_be_confirmed_again() {
        let h = compose_harness();
        h.updater.check(true).await.unwrap();
        let confirmed = format!("sha256:{}", "b".repeat(64));
        h.updater
            .request_install_checked("1.5.0", Some(&confirmed))
            .await
            .unwrap();
        *h.agent.prepare_answer.lock() = Ok(AgentResponse::Refused {
            error: "another image".into(),
            code: Some(super::CANDIDATE_CHANGED.into()),
        });
        h.updater.tick().await;
        let status = h.updater.status();
        assert!(status.available.is_none());
        assert!(!status.install_requested);
        assert!(status.last_error.unwrap().contains("candidate_changed"));
        assert_eq!(status.last_error_code, None);

        let replaced = format!("sha256:{}", "c".repeat(64));
        *h.network.catalog.lock() = Some(sign_bundle(
            host_release_entries(
                "1.5.0",
                "stable",
                IMAGE_TARGET,
                json!({ "image": "ghcr.io/x/cognia-server", "digest": replaced }),
            ),
            2,
            chrono::DateTime::from_timestamp_millis(BASE_MS).unwrap(),
        ));
        h.network.rollout.lock().as_mut().unwrap().digest = Some(replaced.clone());
        assert!(h
            .updater
            .request_install_checked("1.5.0", Some(&confirmed))
            .await
            .unwrap_err()
            .contains("candidate_changed"));
        let offered = h.updater.status().available.unwrap();
        assert_eq!(offered.artifact_id, Some(replaced));
    }

    /// H12: unreadable settings are reported and turn nothing on.
    #[tokio::test]
    async fn unreadable_settings_hold_automatic_updates_and_say_why() {
        let h = harness();
        let file = h
            ._tmp
            .path()
            .join("data")
            .join("updates")
            .join("host-update.json");
        std::fs::create_dir_all(&file).unwrap();
        let status = h.updater.status();
        assert!(!status.auto_update);
        assert!(status.last_error.unwrap().contains("could not be read"));
        assert!(h.updater.configure(None, Some(true), None).is_err());
        assert!(h.updater.check(true).await.is_err());
        // Nothing announces that the disk recovered, so it is looked at again.
        assert_eq!(h.updater.next_wake(), Some(super::IDLE_POLL));
        std::fs::remove_dir(&file).unwrap();
        assert!(h.updater.status().auto_update);
    }

    #[tokio::test(start_paused = true)]
    async fn an_update_waits_for_idle_then_swaps_and_restarts() {
        let h = harness();
        h.idle.set(vec![IdleReport {
            active_runs: Some(2),
            jobs: 1,
            ..IdleReport::default()
        }]);
        let status = h.updater.request_install().await.unwrap();
        assert!(status.install_requested);
        h.updater.tick().await;
        let status = h.updater.status();
        assert_eq!(status.phase, UpdatePhase::WaitingForIdle);
        assert_eq!(status.waiting_for.unwrap().active_runs, Some(2));
        assert_eq!(h.restarts.load(Ordering::SeqCst), 0);
        assert_eq!(h.home.current_version().as_deref(), Some("1.4.0"));

        h.idle.set(vec![quiet()]);
        h.updater.tick().await;
        assert_eq!(h.updater.status().last_error, None);
        assert_eq!(h.network.downloads.load(Ordering::SeqCst), 1);
        assert_eq!(h.writes.0.load(Ordering::SeqCst), 1);
        // The version it runs now stays `current` until the new one is proven.
        assert_eq!(h.home.current_version().as_deref(), Some("1.4.0"));
        let pending = h.home.pending().unwrap();
        assert_eq!(
            (pending.from.as_str(), pending.to.as_str()),
            ("1.4.0", "1.5.0")
        );
        assert_eq!(h.restarts.load(Ordering::SeqCst), 1);
        assert_eq!(h.updater.status().phase, UpdatePhase::Restarting);
        // The download does not linger.
        assert!(!h
            .home
            .root()
            .join("downloads")
            .join("cognia-host-1.5.0-darwin-arm64.tar.gz")
            .exists());
    }

    #[tokio::test(start_paused = true)]
    async fn a_switch_persists_the_pre_update_required_failure_baseline() {
        let h = harness();
        *h.idle.1.lock() = Ok(vec!["connector-runtime".into()]);
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(
            h.home.pending().unwrap().baseline_failed_required_runtimes,
            vec!["connector-runtime"]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn an_unavailable_runtime_baseline_does_not_switch_or_hold_writes() {
        let h = harness();
        *h.idle.1.lock() = Err("runtime baseline unavailable".into());
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(h.home.current_version().as_deref(), Some("1.4.0"));
        assert!(h.home.pending().is_none());
        assert_eq!(h.restarts.load(Ordering::SeqCst), 0);
        assert_eq!(h.writes.held(), 0);
        assert_eq!(
            h.updater.status().last_error.as_deref(),
            Some("runtime baseline unavailable")
        );
    }

    /// F17: a host whose brain is gone records no baseline. Its owner's
    /// request installs with a trial that exempts nothing; an automatic one
    /// waits, saying why.
    #[tokio::test(start_paused = true)]
    async fn a_host_without_its_brain_updates_only_by_hand_and_strictly() {
        let no_brain = IdleReport {
            brain_unavailable: true,
            ..quiet()
        };
        let automatic = harness();
        *automatic.idle.1.lock() =
            Err("cannot record runtime failures while the brain is disconnected".into());
        automatic.idle.set(vec![no_brain.clone()]);
        automatic.updater.check(false).await.unwrap();
        automatic.updater.inner.lock().install_requested = Some(false);
        automatic.updater.tick().await;
        assert_eq!(automatic.home.current_version().as_deref(), Some("1.4.0"));
        let status = automatic.updater.status();
        assert_eq!(status.phase, UpdatePhase::WaitingForIdle);
        assert!(status.waiting_for.unwrap().brain_unavailable);
        assert_eq!(automatic.network.downloads.load(Ordering::SeqCst), 0);

        let manual = harness();
        *manual.idle.1.lock() =
            Err("cannot record runtime failures while the brain is disconnected".into());
        manual.idle.set(vec![no_brain]);
        manual.updater.request_install().await.unwrap();
        manual.updater.tick().await;
        assert!(manual
            .home
            .pending()
            .unwrap()
            .baseline_failed_required_runtimes
            .is_empty());
        assert_eq!(manual.restarts.load(Ordering::SeqCst), 1);
    }

    /// F15: an automatic install queued before automatic updates were turned
    /// off never switches.
    #[tokio::test(start_paused = true)]
    async fn a_native_host_drops_its_automatic_install_when_auto_update_turns_off() {
        let h = harness();
        h.idle.set(vec![IdleReport {
            active_runs: Some(1),
            ..quiet()
        }]);
        h.updater.check(false).await.unwrap();
        h.updater.inner.lock().install_requested = Some(false);
        h.updater.tick().await;
        h.updater.configure(None, Some(false), None).unwrap();
        h.idle.set(vec![quiet()]);
        h.updater.tick().await;
        assert_eq!(h.home.current_version().as_deref(), Some("1.4.0"));
        assert_eq!(h.restarts.load(Ordering::SeqCst), 0);
        assert!(!h.updater.status().install_requested);
    }

    #[tokio::test(start_paused = true)]
    async fn a_host_that_turns_busy_at_the_last_gate_keeps_the_staged_version() {
        let h = harness();
        h.updater.request_install().await.unwrap();
        let busy = IdleReport {
            active_runs: Some(1),
            ..IdleReport::default()
        };
        // Idle when the tick looks, busy by the time it would switch.
        h.idle.set(vec![quiet(), busy]);
        h.updater.tick().await;
        assert!(h.home.version_dir("1.5.0").is_dir(), "staged");
        assert_eq!(h.home.current_version().as_deref(), Some("1.4.0"));
        assert_eq!(h.updater.status().phase, UpdatePhase::WaitingForIdle);
        assert_eq!(h.restarts.load(Ordering::SeqCst), 0);

        // Once idle again it switches without downloading twice.
        h.idle.set(vec![quiet()]);
        h.updater.tick().await;
        assert_eq!(h.network.downloads.load(Ordering::SeqCst), 1);
        assert_eq!(h.home.pending().unwrap().to, "1.5.0");
        assert_eq!(h.restarts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_host_that_cannot_install_says_why() {
        for (reason, phrase) in [
            (UnmanagedReason::NotInstalled, "service install"),
            (UnmanagedReason::NotAService, "OS service"),
            (UnmanagedReason::NoDeployAgent, "deploy agent"),
            (UnmanagedReason::DesktopApp, "Update Center"),
        ] {
            let h = harness_with(|_| InstallKind::Unmanaged(reason), true);
            let error = h.updater.request_install().await.unwrap_err();
            assert!(error.contains(phrase), "{reason:?}: {error}");
            // It can still say what is available.
            assert!(h.updater.check(false).await.unwrap().available.is_some());
            assert_eq!(h.updater.status().install, "unmanaged");
        }
    }

    /// Stage 1.5.0 and switch to it, as the previous process did.
    fn switched(h: &Harness) -> cognia_host_service::install_home::PendingUpdate {
        let archive = h.network.archive.lock().clone().unwrap();
        h.home
            .stage_archive(
                &archive,
                &cognia_host_service::install_home::ExpectedRelease {
                    version: "1.5.0".into(),
                    target: TARGET.into(),
                    sha256: h.archive_sha.clone(),
                    contract_version: 3,
                    catalog_hash: cognia_host_service::test_support::TEST_CATALOG_HASH.into(),
                },
            )
            .unwrap();
        h.home
            .begin_switch("1.5.0", BASE_MS, 10 * 60 * 1000, Vec::new())
            .unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn a_trial_commits_once_its_brain_stays_accepted() {
        let h = harness();
        let pending = switched(&h);
        let outcome = Arc::clone(&h.updater)
            .supervise_trial(
                h.home.clone(),
                pending,
                Arc::new(FixedHealth(TrialSignal::Healthy)),
                Duration::from_secs(1),
                Duration::from_secs(30),
            )
            .await;
        assert_eq!(outcome.result, UpdateResult::Installed);
        assert_eq!(h.home.current_version().as_deref(), Some("1.5.0"));
        assert_eq!(h.home.pending(), None);
        assert_eq!(h.restarts.load(Ordering::SeqCst), 0);
        assert_eq!(h.updater.status().last_outcome.unwrap().to, "1.5.0");
    }

    /// Healthy from a given clock reading on.
    struct HealthyFrom {
        at_ms: i64,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    }

    #[async_trait]
    impl TrialHealth for HealthyFrom {
        async fn signal(&self, _: &[String]) -> TrialSignal {
            if (self.clock)() >= self.at_ms {
                TrialSignal::Healthy
            } else {
                TrialSignal::Waiting
            }
        }
    }

    /// F16: health first seen at 575 s of a 600 s window settles at 605 s,
    /// past the deadline: that is a rollback.
    #[tokio::test(start_paused = true)]
    async fn a_trial_that_settles_after_its_deadline_rolls_back() {
        let h = harness();
        let pending = switched(&h);
        let start = tokio::time::Instant::now();
        let outcome = Arc::clone(&h.updater)
            .supervise_trial(
                h.home.clone(),
                pending,
                Arc::new(HealthyFrom {
                    at_ms: BASE_MS + 575_000,
                    clock: Arc::new(move || BASE_MS + start.elapsed().as_millis() as i64),
                }),
                Duration::from_secs(5),
                Duration::from_secs(30),
            )
            .await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("in time"));
        assert_eq!(h.home.current_version().as_deref(), Some("1.4.0"));
    }

    /// F02 (native): a rollback that cannot point back at the old version is
    /// not reported as rolled back.
    #[tokio::test(start_paused = true)]
    async fn a_native_rollback_that_fails_is_not_reported_as_rolled_back() {
        let h = harness();
        let pending = switched(&h);
        // A commit cut short left `current` on the new version, and the old one
        // is gone.
        h.home.point_current_at("1.5.0").unwrap();
        std::fs::remove_dir_all(h.home.version_dir("1.4.0")).unwrap();
        let outcome = Arc::clone(&h.updater)
            .supervise_trial(
                h.home.clone(),
                pending,
                Arc::new(FixedHealth(TrialSignal::Refused(
                    "contract_mismatch".into(),
                ))),
                Duration::from_secs(1),
                Duration::from_secs(30),
            )
            .await;
        assert_eq!(outcome.result, UpdateResult::RollbackFailed);
        assert!(
            h.home.pending().is_some(),
            "the marker stays for the next boot"
        );
        // Neither a check nor a request starts anything over it.
        assert_eq!(h.updater.status().phase, UpdatePhase::RollingBack);
        for refused in [
            h.updater.check(true).await,
            h.updater.request_install().await,
        ] {
            assert!(refused.unwrap_err().contains("rollback did not finish"));
        }
        assert_eq!(h.updater.status().phase, UpdatePhase::RollingBack);
    }

    fn runtime_health(failed: &[&str]) -> crate::ws_bridge::BrainRuntimeHealth {
        crate::ws_bridge::BrainRuntimeHealth {
            bootstrapped: Some(true),
            failed: failed.iter().map(|name| (*name).to_owned()).collect(),
            failed_required: failed.iter().map(|name| (*name).to_owned()).collect(),
            restarting_required: Vec::new(),
        }
    }

    #[test]
    fn native_trial_requires_bootstrap_and_restart_completion_but_exempts_old_failures() {
        let baseline = vec!["connector-runtime".into()];
        let mut health = runtime_health(&["connector-runtime"]);
        assert!(trial_runtimes_ready(&health, &baseline));
        assert!(!trial_runtimes_ready(&health, &[]));
        health.failed_required.push("scheduler".into());
        assert!(!trial_runtimes_ready(&health, &baseline));
        health.failed_required.pop();
        health.bootstrapped = Some(false);
        assert!(!trial_runtimes_ready(&health, &baseline));
        health.bootstrapped = Some(true);
        health.restarting_required.push("connector-runtime".into());
        assert!(!trial_runtimes_ready(&health, &baseline));
        let mut legacy = runtime_health(&[]);
        legacy.bootstrapped = None;
        legacy.failed = vec!["scheduler".into()];
        assert!(trial_runtimes_ready(&legacy, &[]));
        let mut optional = runtime_health(&[]);
        optional.failed = vec!["backup-scheduler".into()];
        assert!(trial_runtimes_ready(&optional, &[]));
    }

    struct RuntimeHealthSequence(Mutex<Vec<crate::ws_bridge::BrainRuntimeHealth>>);

    #[async_trait]
    impl TrialHealth for RuntimeHealthSequence {
        async fn signal(&self, baseline: &[String]) -> TrialSignal {
            let mut remaining = self.0.lock();
            let health = if remaining.len() > 1 {
                remaining.remove(0)
            } else {
                remaining[0].clone()
            };
            if trial_runtimes_ready(&health, baseline) {
                TrialSignal::Healthy
            } else {
                TrialSignal::Waiting
            }
        }
    }

    #[tokio::test]
    async fn live_trial_health_waits_when_headless_sidecar_or_storage_is_not_ready() {
        let _guard = crate::ws_bridge::test_support::lock_slot();
        struct RestoreHeadless(Option<Arc<dyn crate::runtime::HeadlessRuntime>>);
        impl Drop for RestoreHeadless {
            fn drop(&mut self) {
                if let Some(prev) = self.0.take() {
                    let _ = crate::runtime::HEADLESS.set(prev);
                } else {
                    let _ = crate::runtime::HEADLESS.clear();
                }
            }
        }
        // FakeHeadless reports `sidecar_ready() == false` (and no security store is installed),
        // so `headless_services_ready()` must return false instead of letting a trial commit (H05).
        let _restore = RestoreHeadless(crate::runtime::HEADLESS.try_get());
        let fake = Arc::new(crate::runtime::test_support::FakeHeadless::default());
        let _ = crate::runtime::HEADLESS.set(fake as Arc<dyn crate::runtime::HeadlessRuntime>);
        assert!(!super::headless_services_ready().await);
        assert_eq!(super::LiveTrialHealth.signal(&[]).await, TrialSignal::Waiting);
    }

    #[tokio::test(start_paused = true)]
    async fn native_trial_ignores_only_failures_recorded_before_the_switch() {
        for (failed, expected) in [
            (vec!["connector-runtime"], UpdateResult::Installed),
            (
                vec!["connector-runtime", "scheduler"],
                UpdateResult::RolledBack,
            ),
        ] {
            let h = harness();
            let mut pending = switched(&h);
            pending.baseline_failed_required_runtimes = vec!["connector-runtime".into()];
            let outcome = Arc::clone(&h.updater)
                .supervise_trial(
                    h.home.clone(),
                    pending,
                    Arc::new(RuntimeHealthSequence(Mutex::new(vec![runtime_health(
                        &failed,
                    )]))),
                    Duration::from_secs(5),
                    Duration::from_secs(30),
                )
                .await;
            assert_eq!(outcome.result, expected);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn native_trial_waits_for_recovery_and_a_new_settle_period() {
        let h = harness();
        let pending = switched(&h);
        let mut starting = runtime_health(&[]);
        starting.bootstrapped = Some(false);
        let before = h.updater.now();
        let outcome = Arc::clone(&h.updater)
            .supervise_trial(
                h.home.clone(),
                pending,
                Arc::new(RuntimeHealthSequence(Mutex::new(vec![
                    starting,
                    runtime_health(&[]),
                    runtime_health(&[]),
                    runtime_health(&["scheduler"]),
                    runtime_health(&[]),
                ]))),
                Duration::from_secs(5),
                Duration::from_secs(30),
            )
            .await;
        assert_eq!(outcome.result, UpdateResult::Installed);
        assert!(h.updater.now() - before >= 50_000);
    }

    #[tokio::test(start_paused = true)]
    async fn a_trial_rolls_back_when_its_brain_is_refused() {
        let h = harness();
        let pending = switched(&h);
        let outcome = Arc::clone(&h.updater)
            .supervise_trial(
                h.home.clone(),
                pending,
                Arc::new(FixedHealth(TrialSignal::Refused(
                    "contract_mismatch".into(),
                ))),
                Duration::from_secs(1),
                Duration::from_secs(30),
            )
            .await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("contract_mismatch"));
        assert_eq!(h.home.current_version().as_deref(), Some("1.4.0"));
        assert_eq!(h.restarts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_trial_that_never_gets_healthy_rolls_back_at_its_deadline() {
        let h = harness();
        let pending = switched(&h);
        let outcome = Arc::clone(&h.updater)
            .supervise_trial(
                h.home.clone(),
                pending,
                Arc::new(FixedHealth(TrialSignal::Waiting)),
                Duration::from_secs(5),
                Duration::from_secs(30),
            )
            .await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("in time"));
        assert_eq!(h.home.current_version().as_deref(), Some("1.4.0"));
    }

    #[test]
    fn detects_how_the_host_is_installed() {
        let tmp = tempfile::tempdir().unwrap();
        let unpacked = tmp.path().join("unpacked");
        write_install(&unpacked, "1.4.0", TARGET);
        let home = InstallHome::in_data_dir(&tmp.path().join("data"));
        home.adopt(&unpacked).unwrap();
        let in_home = home.current_layout().server_binary();
        let detect = |exe: Option<&Path>, service_managed: bool, image_target: Option<&str>| {
            HostInstall::detect(&DetectInput {
                current_exe: exe,
                service_managed,
                image_target,
                update_agent_socket: None,
                compiled_version: "9.9.9",
            })
        };

        let native = detect(Some(&in_home), true, None);
        assert_eq!(native.kind, InstallKind::Native(home.clone()));
        assert_eq!(
            (native.version.as_str(), native.target.as_deref()),
            ("1.4.0", Some(TARGET))
        );
        assert_eq!(
            detect(Some(&in_home), false, None).kind,
            InstallKind::Unmanaged(UnmanagedReason::NotAService)
        );
        assert_eq!(
            detect(Some(&unpacked.join("bin/cognia-server")), true, None).kind,
            InstallKind::Unmanaged(UnmanagedReason::NotInstalled)
        );
        let image = detect(None, false, Some("oci-full-amd64"));
        assert_eq!(
            image.kind,
            InstallKind::Unmanaged(UnmanagedReason::NoDeployAgent)
        );
        assert_eq!(
            (image.version.as_str(), image.target.as_deref()),
            ("9.9.9", Some("oci-full-amd64"))
        );
        assert_eq!(
            detect(None, false, None).kind,
            InstallKind::Unmanaged(UnmanagedReason::NotInstalled)
        );
        // An image with its deploy agent's socket is a Compose host.
        let socket = tmp.path().join("agent.sock");
        let compose = HostInstall::detect(&DetectInput {
            current_exe: None,
            service_managed: false,
            image_target: Some("oci-full-amd64"),
            update_agent_socket: Some(&socket),
            compiled_version: "9.9.9",
        });
        assert!(matches!(compose.kind, InstallKind::Compose(_)));
        // A socket alone does not make a desktop build a Compose host.
        let stray = HostInstall::detect(&DetectInput {
            current_exe: None,
            service_managed: false,
            image_target: None,
            update_agent_socket: Some(&socket),
            compiled_version: "9.9.9",
        });
        assert_eq!(
            stray.kind,
            InstallKind::Unmanaged(UnmanagedReason::NotInstalled)
        );
    }

    const IMAGE_TARGET: &str = "oci-full-amd64";

    /// A deploy agent in memory: a status, and answers to prepare and
    /// activate. Records how many write pauses were held when each request
    /// arrived.
    struct FakeAgent {
        status: Mutex<AgentStatus>,
        prepare_answer: Mutex<Result<AgentResponse, String>>,
        activate_answer: Mutex<Result<AgentResponse, String>>,
        status_reachable: Mutex<bool>,
        asked: Mutex<Vec<AgentRequest>>,
        writes: Mutex<Option<Arc<FakeWrites>>>,
        held_at: Mutex<Vec<usize>>,
        on_prepare: Mutex<Option<Hook>>,
        /// Where the agent is once an `activate` reached it, answered or not.
        phase_after_activate: Mutex<Option<AgentPhase>>,
    }

    impl FakeAgent {
        fn idle() -> Self {
            Self {
                status: Mutex::new(AgentStatus {
                    phase: AgentPhase::Idle,
                    image: None,
                    trial: None,
                    last_outcome: None,
                    last_error: None,
                }),
                prepare_answer: Mutex::new(Ok(AgentResponse::Prepared(AcceptedUpdate {
                    attempt_id: "a1".into(),
                    from: "1.4.0".into(),
                    to: "1.5.0".into(),
                    image: format!("ghcr.io/x/cognia-server@sha256:{}", "b".repeat(64)),
                }))),
                activate_answer: Mutex::new(Ok(AgentResponse::Activating(AttemptRef {
                    attempt_id: "a1".into(),
                }))),
                status_reachable: Mutex::new(true),
                asked: Mutex::new(Vec::new()),
                writes: Mutex::new(None),
                held_at: Mutex::new(Vec::new()),
                on_prepare: Mutex::new(None),
                phase_after_activate: Mutex::new(None),
            }
        }

        fn asked(&self, op: fn(&AgentRequest) -> bool) -> Vec<AgentRequest> {
            self.asked
                .lock()
                .iter()
                .filter(|request| op(request))
                .cloned()
                .collect()
        }

        fn prepares(&self) -> Vec<AgentRequest> {
            self.asked(|request| matches!(request, AgentRequest::Prepare(_)))
        }

        fn activates(&self) -> Vec<AgentRequest> {
            self.asked(|request| matches!(request, AgentRequest::Activate(_)))
        }

        fn cancels(&self) -> Vec<AgentRequest> {
            self.asked(|request| matches!(request, AgentRequest::Cancel(_)))
        }

        /// The agent's view once it holds attempt `a1` in `phase`.
        fn holding(&self, phase: AgentPhase) {
            let mut status = self.status.lock();
            status.phase = phase;
            status.trial = Some(AgentTrial {
                attempt_id: "a1".into(),
                from: "1.4.0".into(),
                to: "1.5.0".into(),
                deadline_ms: BASE_MS,
            });
        }
    }

    #[async_trait]
    impl UpdateAgent for FakeAgent {
        async fn ask(&self, request: AgentRequest) -> Result<AgentResponse, String> {
            self.asked.lock().push(request.clone());
            if let Some(writes) = self.writes.lock().as_ref() {
                self.held_at.lock().push(writes.held());
            }
            match request {
                AgentRequest::Status => {
                    if *self.status_reachable.lock() {
                        Ok(AgentResponse::Status(self.status.lock().clone()))
                    } else {
                        Err("the deploy agent did not answer in time".into())
                    }
                }
                AgentRequest::Prepare(_) => {
                    if let Some(hook) = self.on_prepare.lock().as_ref() {
                        hook();
                    }
                    self.prepare_answer.lock().clone()
                }
                AgentRequest::Activate(_) => {
                    if let Some(phase) = *self.phase_after_activate.lock() {
                        self.holding(phase);
                    }
                    self.activate_answer.lock().clone()
                }
                AgentRequest::Cancel(attempt) => Ok(AgentResponse::Cancelled(attempt)),
            }
        }
    }

    struct ComposeHarness {
        _tmp: tempfile::TempDir,
        agent: Arc<FakeAgent>,
        idle: Arc<FakeIdle>,
        network: Arc<FakeNetwork>,
        writes: Arc<FakeWrites>,
        restarts: Arc<AtomicUsize>,
        updater: Arc<HostUpdater>,
    }

    /// A Compose host on 1.4.0 with its agent, and a signed 1.5.0 image rolling.
    fn compose_harness() -> ComposeHarness {
        let tmp = tempfile::tempdir().unwrap();
        let digest = format!("sha256:{}", "b".repeat(64));
        let network = Arc::new(FakeNetwork::default());
        *network.catalog.lock() = Some(sign_bundle(
            host_release_entries(
                "1.5.0",
                "stable",
                IMAGE_TARGET,
                json!({ "image": "ghcr.io/x/cognia-server", "digest": digest }),
            ),
            1,
            chrono::DateTime::from_timestamp_millis(BASE_MS).unwrap(),
        ));
        *network.rollout.lock() = Some(RolloutAnswer {
            version: "1.5.0".into(),
            digest: Some(digest),
        });
        let agent = Arc::new(FakeAgent::idle());
        let idle = Arc::new(FakeIdle(
            Mutex::new(vec![quiet()]),
            Mutex::new(Ok(Vec::new())),
        ));
        let writes = Arc::new(FakeWrites::default());
        *agent.writes.lock() = Some(Arc::clone(&writes));
        let restarts = Arc::new(AtomicUsize::new(0));
        let restart_count = Arc::clone(&restarts);
        let start = tokio::time::Instant::now();
        let updater = HostUpdater::new(
            tmp.path(),
            HostInstall {
                kind: InstallKind::Compose(ComposeAgent(agent.clone())),
                version: "1.4.0".into(),
                target: Some(IMAGE_TARGET.into()),
            },
            Some(root()),
            HostUpdaterDeps {
                network: network.clone(),
                idle: idle.clone(),
                writes: writes.clone(),
                restart: Arc::new(move || {
                    restart_count.fetch_add(1, Ordering::SeqCst);
                }),
                clock: Arc::new(move || BASE_MS + start.elapsed().as_millis() as i64),
            },
        );
        ComposeHarness {
            _tmp: tmp,
            agent,
            idle,
            network,
            writes,
            restarts,
            updater,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_compose_host_holds_writes_and_hands_the_swap_to_its_agent() {
        let h = compose_harness();
        let status = h.updater.request_install().await.unwrap();
        assert_eq!(status.install, "compose");
        assert_eq!(status.unmanaged_reason, None);
        h.updater.tick().await;

        let prepares = h.agent.prepares();
        assert_eq!(prepares.len(), 1);
        let AgentRequest::Prepare(request) = &prepares[0] else {
            unreachable!()
        };
        assert_eq!(
            (
                request.current_version.as_str(),
                request.expect_version.as_str(),
                request.channel.as_str(),
                request.manual
            ),
            ("1.4.0", "1.5.0", "stable", true)
        );
        assert_eq!(request.bucket, h.updater.settings().unwrap().rollout_bucket);
        assert_eq!(
            request.expect_artifact.as_deref(),
            Some(format!("sha256:{}", "b".repeat(64)).as_str())
        );
        assert_eq!(
            h.agent.activates(),
            vec![AgentRequest::Activate(AttemptRef {
                attempt_id: "a1".into()
            })]
        );
        // The image is pulled while writes flow; only the switch holds
        // them (asked: prepare with 0 held, activate with 1).
        let asked: Vec<(bool, usize)> = h
            .agent
            .asked
            .lock()
            .iter()
            .zip(h.agent.held_at.lock().iter())
            .filter(|(request, _)| !matches!(request, AgentRequest::Status))
            .map(|(request, held)| (matches!(request, AgentRequest::Prepare(_)), *held))
            .collect();
        assert_eq!(asked, vec![(true, 0), (false, 1)]);
        let status = h.updater.status();
        assert_eq!(status.phase, UpdatePhase::Restarting);
        assert_eq!(status.last_error, None);
        // The agent recreates this container; the host does not restart itself,
        // and its writes stay held until it is gone.
        assert_eq!(h.restarts.load(Ordering::SeqCst), 0);
        assert_eq!(h.writes.held(), 1);
        assert!(
            h.updater.check(true).await.is_err(),
            "nothing else starts meanwhile"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_compose_host_waits_for_idle_before_asking() {
        let h = compose_harness();
        h.idle.set(vec![IdleReport { jobs: 2, ..quiet() }]);
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert!(h.agent.prepares().is_empty());
        assert_eq!(h.updater.status().phase, UpdatePhase::WaitingForIdle);
        assert_eq!(h.writes.held(), 0);
    }

    /// A host that turns busy while the image downloads drops the prepared
    /// attempt instead of switching.
    #[tokio::test(start_paused = true)]
    async fn a_compose_host_that_turns_busy_while_pulling_cancels_the_attempt() {
        let h = compose_harness();
        h.idle.set(vec![quiet(), IdleReport { jobs: 1, ..quiet() }]);
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(h.agent.prepares().len(), 1);
        assert!(h.agent.activates().is_empty());
        assert_eq!(h.agent.cancels().len(), 1);
        assert_eq!(h.writes.held(), 0);
        assert_eq!(h.updater.status().phase, UpdatePhase::WaitingForIdle);
    }

    /// F13: an `activate` whose answer is lost is read back from the
    /// agent's status: a switch under way keeps writes held, a still
    /// prepared attempt is cancelled and writes resume, and a host that
    /// cannot tell keeps writes held until the grace period ends.
    #[tokio::test(start_paused = true)]
    async fn a_lost_activate_answer_is_reconciled_by_attempt_id() {
        let switching = compose_harness();
        *switching.agent.activate_answer.lock() = Err("the deploy agent hung up".into());
        *switching.agent.phase_after_activate.lock() = Some(AgentPhase::Activating);
        switching.updater.request_install().await.unwrap();
        switching.updater.tick().await;
        assert_eq!(
            switching.writes.held(),
            1,
            "a switch under way keeps writes held"
        );
        assert_eq!(switching.updater.status().phase, UpdatePhase::Restarting);
        assert!(switching.agent.cancels().is_empty());

        let prepared = compose_harness();
        *prepared.agent.activate_answer.lock() = Err("the deploy agent hung up".into());
        *prepared.agent.phase_after_activate.lock() = Some(AgentPhase::Prepared);
        prepared.updater.request_install().await.unwrap();
        prepared.updater.tick().await;
        assert_eq!(prepared.writes.held(), 0);
        assert_eq!(
            prepared.agent.cancels(),
            vec![AgentRequest::Cancel(AttemptRef {
                attempt_id: "a1".into()
            })]
        );
        assert!(prepared
            .updater
            .status()
            .last_error
            .unwrap()
            .contains("did not switch"));

        let unknown = compose_harness();
        *unknown.agent.activate_answer.lock() = Err("the deploy agent hung up".into());
        *unknown.agent.status_reachable.lock() = false;
        unknown.updater.request_install().await.unwrap();
        unknown.updater.tick().await;
        assert_eq!(
            unknown.writes.held(),
            1,
            "never resume writes over a possible switch"
        );
        tokio::time::advance(ACTIVATION_GRACE + Duration::from_secs(1)).await;
        unknown.updater.tick().await;
        assert_eq!(unknown.writes.held(), 0);
    }

    /// F13: an agent that refuses the activation switched nothing.
    #[tokio::test(start_paused = true)]
    async fn a_refused_activation_releases_writes() {
        let h = compose_harness();
        *h.agent.activate_answer.lock() = Ok(AgentResponse::Refused {
            error: "a1 is not the update prepared".into(),
            code: None,
        });
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(h.writes.held(), 0);
        assert!(h
            .updater
            .status()
            .last_error
            .unwrap()
            .contains("not the update prepared"));
    }

    /// F15: turning automatic updates off withdraws the install they queued,
    /// even one whose image is being pulled; an owner's own request stays.
    #[tokio::test(start_paused = true)]
    async fn turning_auto_update_off_withdraws_its_queued_install() {
        let h = compose_harness();
        h.idle.set(vec![IdleReport { jobs: 1, ..quiet() }]);
        h.updater.check(false).await.unwrap();
        h.updater.inner.lock().install_requested = Some(false);
        h.updater.tick().await;
        assert_eq!(h.updater.status().phase, UpdatePhase::WaitingForIdle);
        h.updater.configure(None, Some(false), None).unwrap();
        assert!(!h.updater.status().install_requested);
        h.idle.set(vec![quiet()]);
        h.updater.tick().await;
        assert!(h.agent.prepares().is_empty());

        // Turned off while the image downloads: cancelled, never activated.
        let pulling = compose_harness();
        pulling.updater.configure(None, Some(true), None).unwrap();
        pulling.updater.check(false).await.unwrap();
        pulling.updater.inner.lock().install_requested = Some(false);
        let updater = Arc::downgrade(&pulling.updater);
        *pulling.agent.on_prepare.lock() = Some(Box::new(move || {
            if let Some(updater) = updater.upgrade() {
                updater.configure(None, Some(false), None).unwrap();
            }
        }));
        pulling.updater.tick().await;
        assert_eq!(pulling.agent.prepares().len(), 1);
        assert!(pulling.agent.activates().is_empty());
        assert_eq!(pulling.agent.cancels().len(), 1);
        assert_eq!(pulling.writes.held(), 0);

        // An owner's request survives the same switch.
        let manual = compose_harness();
        manual.updater.request_install().await.unwrap();
        manual.updater.configure(None, Some(false), None).unwrap();
        manual.updater.tick().await;
        assert_eq!(manual.agent.activates().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_refusing_agent_releases_writes_and_says_why() {
        let h = compose_harness();
        *h.agent.prepare_answer.lock() = Ok(AgentResponse::Refused {
            error: "the deploy agent finds 1.4.1 rolling, not 1.5.0".into(),
            code: None,
        });
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(h.writes.held(), 0);
        assert_eq!(
            h.writes.0.load(Ordering::SeqCst),
            0,
            "writes were never held"
        );
        let status = h.updater.status();
        assert!(status.last_error.unwrap().contains("refused"));
        assert_eq!(status.last_error_code, None);
        assert!(!status.install_requested);
    }

    /// ADR-0265: an image without the release workflow's provenance is
    /// refused with a code the owner's device explains, and the release on
    /// offer carries the scan its signer admitted it with.
    #[tokio::test(start_paused = true)]
    async fn a_provenance_refusal_reaches_the_owner_with_its_code() {
        let h = compose_harness();
        h.updater.check(false).await.unwrap();
        let scan = h
            .updater
            .status()
            .available
            .and_then(|release| release.vulnerability_scan)
            .expect("an image release carries its scan");
        assert_eq!(scan.fail_on, "high");
        assert_eq!(scan.scanner, "grype 0.87.0");

        *h.agent.prepare_answer.lock() = Ok(AgentResponse::Refused {
            error: "provenance_mismatch: builder \"https://ci.example/1\" is not a GitHub Actions run of cognia-labs/cognia-next".into(),
            code: Some("provenance_mismatch".into()),
        });
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(h.writes.held(), 0, "writes were never held");
        let status = h.updater.status();
        assert_eq!(
            status.last_error_code.as_deref(),
            Some("provenance_mismatch")
        );
        assert!(status.last_error.unwrap().contains("provenance_mismatch"));
        let json = serde_json::to_value(h.updater.status()).unwrap();
        assert_eq!(json["lastErrorCode"], "provenance_mismatch");
        assert_eq!(json["available"]["vulnerabilityScan"]["failOn"], "high");

        // A code the device does not know is never reported.
        *h.agent.prepare_answer.lock() = Ok(AgentResponse::Refused {
            error: "something new".into(),
            code: Some("from_the_future".into()),
        });
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(h.updater.status().last_error_code, None);

        // A later error of another kind does not keep the old explanation.
        *h.agent.prepare_answer.lock() = Ok(AgentResponse::Refused {
            error: "provenance_missing: nothing attached".into(),
            code: Some("provenance_missing".into()),
        });
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(
            h.updater.status().last_error_code.as_deref(),
            Some("provenance_missing")
        );
        h.updater.inner.lock().last_error = Some("the catalog could not be read".into());
        assert_eq!(h.updater.status().last_error_code, None);
    }

    #[tokio::test(start_paused = true)]
    async fn an_agent_that_never_restarts_the_host_lets_writes_resume() {
        let h = compose_harness();
        h.updater.request_install().await.unwrap();
        h.updater.tick().await;
        assert_eq!(h.writes.held(), 1);
        tokio::time::advance(ACTIVATION_GRACE + Duration::from_secs(1)).await;
        h.updater.tick().await;
        assert_eq!(h.writes.held(), 0);
        let status = h.updater.status();
        assert!(status.last_error.unwrap().contains("did not restart"));
        assert_ne!(status.phase, UpdatePhase::Restarting);
    }

    #[tokio::test]
    async fn a_compose_host_shows_its_agents_trial_and_last_outcome() {
        let h = compose_harness();
        *h.agent.status.lock() = AgentStatus {
            phase: AgentPhase::Trial,
            image: None,
            trial: Some(AgentTrial {
                attempt_id: "a2".into(),
                from: "1.3.0".into(),
                to: "1.4.0".into(),
                deadline_ms: BASE_MS + 600_000,
            }),
            last_outcome: Some(UpdateOutcome {
                attempt_id: "a1".into(),
                from: "1.2.0".into(),
                to: "1.3.0".into(),
                result: UpdateResult::RolledBack,
                reason: Some("its server refused its brain (contract_mismatch)".into()),
                at_ms: BASE_MS,
            }),
            last_error: None,
        };
        h.updater.refresh_agent().await;
        let status = h.updater.status();
        assert_eq!(status.phase, UpdatePhase::Trial);
        assert_eq!(status.trial.unwrap().to, "1.4.0");
        assert_eq!(
            status.last_outcome.unwrap().result,
            UpdateResult::RolledBack
        );
        // A trial in progress blocks another update.
        assert!(h.updater.check(true).await.unwrap_err().contains("busy"));
    }

    #[tokio::test]
    async fn an_unreachable_agent_is_reported() {
        let h = compose_harness();
        let unreachable = HostUpdater::new(
            h._tmp.path(),
            HostInstall {
                kind: InstallKind::Compose(ComposeAgent(Arc::new(super::SocketAgent::new(
                    h._tmp.path().join("missing.sock"),
                )))),
                version: "1.4.0".into(),
                target: Some(IMAGE_TARGET.into()),
            },
            Some(root()),
            HostUpdaterDeps {
                network: Arc::new(FakeNetwork::default()),
                idle: h.idle.clone(),
                writes: h.writes.clone(),
                restart: Arc::new(|| {}),
                clock: Arc::new(|| BASE_MS),
            },
        );
        unreachable.refresh_agent().await;
        assert!(unreachable
            .status()
            .last_error
            .unwrap()
            .contains("deploy agent"));
    }

    #[tokio::test]
    async fn request_install_checked_refuses_drifted_version_and_accepts_confirmed_version() {
        let h = harness();
        h.updater.check(true).await.unwrap();

        // Client confirmed 1.4.5, but host has 1.5.0 available (HU-04).
        let err = h
            .updater
            .request_install_checked("1.4.5", None)
            .await
            .unwrap_err();
        assert!(err.contains("candidate_changed"), "{err}");
        assert!(!h.updater.status().install_requested);

        // Matching version + artifact digest succeeds.
        let artifact = h
            .updater
            .status()
            .available
            .and_then(|a| a.artifact_id)
            .expect("artifact id");
        assert_eq!(artifact, h.archive_sha);
        let status = h
            .updater
            .request_install_checked("1.5.0", Some(&artifact))
            .await
            .unwrap();
        assert!(status.install_requested);

        // Wrong artifact digest for the same version is also refused.
        let wrong_art = h
            .updater
            .request_install_checked("1.5.0", Some("0000"))
            .await
            .unwrap_err();
        assert!(wrong_art.contains("candidate_changed"), "{wrong_art}");
    }

    #[tokio::test]
    async fn waiting_for_idle_refuses_to_install_if_available_drifts_past_confirmed_version() {
        let h = harness();
        h.idle.set(vec![IdleReport {
            jobs: 1,
            ..quiet()
        }]);
        h.updater.check(true).await.unwrap();
        let artifact = h
            .updater
            .status()
            .available
            .and_then(|a| a.artifact_id)
            .expect("artifact id");
        h.updater
            .request_install_checked("1.5.0", Some(&artifact))
            .await
            .unwrap();
        h.updater.tick().await;
        assert_eq!(h.updater.status().phase, UpdatePhase::WaitingForIdle);

        // Simulate candidate drift before idle arrives (HU-04).
        {
            let mut inner = h.updater.inner.lock();
            if let Some(release) = inner.available.as_mut() {
                release.version = "1.6.0".into();
            }
        }
        h.idle.set(vec![quiet()]);
        h.updater.tick().await;
        assert_eq!(h.home.pending(), None);
        assert!(!h.updater.status().install_requested);
        assert!(h
            .updater
            .status()
            .last_error
            .as_deref()
            .unwrap_or("")
            .contains("candidate_changed"));
    }

    #[tokio::test]
    async fn compose_auto_update_aborts_activation_if_brain_disconnects_during_prepare() {
        // Early idle check sees connected & idle brain, then brain drops
        // while the deploy agent pulls the image (`Prepare`). Final gate must
        // refuse automatic activation, cancel the prepared attempt, release
        // writes, and park in `WaitingForIdle`.
        let h = compose_harness();
        h.updater.configure(None, Some(true), None).unwrap();
        h.updater.check(false).await.unwrap();
        h.updater.inner.lock().install_requested = Some(false);
        h.idle.set(vec![
            quiet(),
            IdleReport {
                brain_unavailable: true,
                ..quiet()
            },
        ]);
        h.updater.tick().await;

        assert!(
            h.agent.activates().is_empty(),
            "automatic Compose update must not activate when brain became unavailable"
        );
        assert!(
            h.agent
                .asked
                .lock()
                .iter()
                .any(|req| matches!(req, AgentRequest::Cancel(_))),
            "prepared attempt must be cancelled when final gate refuses activation"
        );
        assert_eq!(h.writes.held(), 0, "writes must be released");
        assert_eq!(h.updater.status().phase, UpdatePhase::WaitingForIdle);
    }

    #[tokio::test]
    async fn compose_update_refuses_activation_when_fresh_brain_refresh_times_out() {
        // If the pre-switch fresh activity ping fails to elicit a fresh
        // pong from a connected brain, the updater must not trust a cached zero.
        struct StaleRefreshIdle;
        impl IdleProbe for StaleRefreshIdle {
            fn report(&self, _now_ms: i64) -> IdleReport {
                quiet()
            }
            fn runtime_baseline(&self) -> Result<Vec<String>, String> {
                Ok(Vec::new())
            }
            fn refresh_before_switch(
                &self,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>> {
                Box::pin(async { false })
            }
        }

        let h = compose_harness();
        let updater = HostUpdater::new(
            h._tmp.path(),
            HostInstall {
                kind: InstallKind::Compose(ComposeAgent(h.agent.clone())),
                version: "1.4.0".into(),
                target: Some(IMAGE_TARGET.into()),
            },
            Some(root()),
            HostUpdaterDeps {
                network: Arc::clone(&h.updater.deps.network),
                idle: Arc::new(StaleRefreshIdle),
                writes: h.writes.clone(),
                clock: Arc::new(|| BASE_MS),
                restart: Arc::new(|| {}),
            },
        );
        updater.request_install().await.unwrap();
        updater.tick().await;

        assert!(
            h.agent.activates().is_empty(),
            "must not activate when fresh activity refresh failed"
        );
        assert_eq!(h.writes.held(), 0);
        assert_eq!(updater.status().phase, UpdatePhase::WaitingForIdle);
    }
}

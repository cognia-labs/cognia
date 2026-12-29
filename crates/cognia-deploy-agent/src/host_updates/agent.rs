//! The agent's side of a Compose host's update (ADR-0224).
//!
//! 1. **Prepare**, while the host keeps taking writes: check the signed
//!    catalog for the host's channel and platform, then the Worker's rollout
//!    gate ([`check_host_release`]). The host only says which version and
//!    digest it expects; a different answer is a refusal. Confirm the operator's Compose
//!    files take the server image from `COGNIA_SERVER_IMAGE` and would
//!    recreate the server with the ports, mounts and environment it runs with
//!    now, check that the image's build provenance names the release workflow
//!    and the release's commit (ADR-0265 §2, [`super::provenance`]), pull
//!    `repository@digest`, and record the swap under an attempt id.
//! 2. **Activate**, only when the host asks for that attempt after stopping
//!    writes, and only once the answer saying so is written: pin the digest in
//!    the project's env file and recreate only the server (`up --no-deps`).
//!    The swap is marked switching before anything is touched, so an agent
//!    that restarts mid-switch finishes it.
//! 3. **Prove it** like a native host proves a new version: commit once the
//!    container that runs the new digest stays ready, excluding pre-existing
//!    required failures, for the settle period, all before the deadline; roll
//!    back on a refused brain or at the deadline.
//! 4. **Roll back** by pinning the old build again and recreating, and prove
//!    that too: the old digest runs and is ready. Until it is, the swap stays
//!    on record as a failed rollback and is retried.

use std::sync::Arc;
use std::time::Duration;

use cognia_host_service::install_home::{UpdateOutcome, UpdateResult};
use cognia_host_service::update_agent::{
    AcceptedUpdate, AgentPhase, AgentRequest, AgentResponse, AgentStatus, AgentTrial,
    UpdateRequest, CANDIDATE_CHANGED,
};
use cognia_update_catalog::client::{
    check_host_release, digest_matches, HostCheck, TrustFile, UpdateNetwork,
};
use cognia_update_catalog::RootPayload;
use parking_lot::Mutex;
use serde::Serialize;

use super::docker::{ComposeHost, Readiness, ServerContainer};
use super::env_file::{read_var, set_var, write_preserving, SERVER_IMAGE_VAR};
use super::provenance::{ProvenanceCheck, Refusal};
use super::state::{AgentState, PendingSwap, StateFile};

/// How long a new version has to prove itself (as on a native host), and how
/// long the old one has to come back after a rollback.
pub const TRIAL_WINDOW: Duration = Duration::from_secs(10 * 60);
/// How long `/readyz` must stay ready before the swap commits.
pub const TRIAL_SETTLE: Duration = Duration::from_secs(30);
/// Between readiness probes during a trial.
pub const TRIAL_POLL: Duration = Duration::from_secs(5);
/// Between retries of a rollback that could not be proved.
pub const ROLLBACK_RETRY: Duration = Duration::from_secs(5 * 60);

/// Channels a host may follow (`normalize_channel` on the host).
const CHANNELS: [&str; 2] = ["stable", "beta"];

/// Env var raising the oldest version automatic rollback may return to (ADR-0272 §4.1).
pub const MIN_ISOLATION_VERSION_ENV: &str = "COGNIA_HOST_UPDATES_MIN_ISOLATION_VERSION";
/// The first stable release that keeps tenants apart: a multi-tenant Host never
/// rolls back below it on its own. Written nowhere else (ADR-0284). Until that
/// release has a number, this is the version the app carries.
pub const MULTI_TENANT_ISOLATION_FLOOR: &str = "0.1.0";
/// Opt-in flag required before enabling host-updates on a multi-tenant org Host.
pub const ALLOW_MULTI_TENANT_UPDATES_ENV: &str = "COGNIA_HOST_UPDATES_ALLOW_MULTI_TENANT";

/// Whether `candidate` is `floor` or a later version, in SemVer order: a
/// prerelease comes before its release. A version that cannot be read is an error.
pub fn version_meets_floor(candidate: &str, floor: &str) -> Result<bool, String> {
    let read = |raw: &str| {
        let version = raw.trim();
        semver::Version::parse(version.strip_prefix('v').unwrap_or(version))
            .map_err(|error| format!("invalid version {raw:?}: {error}"))
    };
    Ok(read(candidate)?.cmp_precedence(&read(floor)?).is_ge())
}

fn is_multi_tenant() -> bool {
    std::env::var("COGNIA_DEPLOYMENT_MODE").is_ok_and(|mode| {
        matches!(
            mode.trim().to_ascii_lowercase().as_str(),
            "multi-tenant" | "multi_tenant" | "multitenant" | "cloud"
        )
    })
}

/// The oldest version a rollback may return to, or `None` for no limit.
/// `requested` can raise the multi-tenant floor and not lower it. One that
/// cannot be read is kept, so every rollback is refused until it is corrected.
fn rollback_floor(multi_tenant: bool, requested: Option<&str>) -> Option<String> {
    let requested = requested.map(str::trim).filter(|floor| !floor.is_empty());
    match requested {
        Some(floor)
            if multi_tenant
                && version_meets_floor(floor, MULTI_TENANT_ISOLATION_FLOOR) == Ok(false) =>
        {
            tracing::warn!(
                requested = %floor,
                floor = %MULTI_TENANT_ISOLATION_FLOOR,
                "{MIN_ISOLATION_VERSION_ENV} is below the isolation floor and is ignored"
            );
            Some(MULTI_TENANT_ISOLATION_FLOOR.to_owned())
        }
        Some(floor) => Some(floor.to_owned()),
        None => multi_tenant.then(|| MULTI_TENANT_ISOLATION_FLOOR.to_owned()),
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Timing {
    pub trial_window: Duration,
    pub settle: Duration,
    pub poll: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            trial_window: TRIAL_WINDOW,
            settle: TRIAL_SETTLE,
            poll: TRIAL_POLL,
        }
    }
}

/// What `host-updates adopt` found and pinned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptReport {
    pub project: String,
    pub service: String,
    pub image: String,
    pub env_file: String,
    pub target: Option<String>,
}

pub struct HostUpdateAgent {
    compose: Arc<dyn ComposeHost>,
    network: Arc<dyn UpdateNetwork>,
    provenance: Arc<dyn ProvenanceCheck>,
    root: Option<RootPayload>,
    trust: TrustFile,
    state: StateFile,
    timing: Timing,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    min_rollback_version: Option<String>,
    block_multi_tenant: bool,
    inner: Mutex<Inner>,
}

#[derive(Debug)]
struct Inner {
    phase: AgentPhase,
    last_error: Option<String>,
}

/// How a readiness wait ended.
enum Proof {
    Ready,
    Refused(String),
    TimedOut(String),
}

impl HostUpdateAgent {
    pub fn new(
        compose: Arc<dyn ComposeHost>,
        network: Arc<dyn UpdateNetwork>,
        provenance: Arc<dyn ProvenanceCheck>,
        root: Option<RootPayload>,
        state: StateFile,
        timing: Timing,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Arc<Self> {
        let multi_tenant = is_multi_tenant();
        let requested_floor = std::env::var(MIN_ISOLATION_VERSION_ENV).ok();
        let allow_multi_tenant = std::env::var(ALLOW_MULTI_TENANT_UPDATES_ENV)
            .ok()
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
        Arc::new(Self {
            compose,
            network,
            provenance,
            root,
            trust: TrustFile::new(state.trust_path()),
            state,
            timing,
            clock,
            min_rollback_version: rollback_floor(multi_tenant, requested_floor.as_deref()),
            block_multi_tenant: multi_tenant && !allow_multi_tenant,
            inner: Mutex::new(Inner {
                phase: AgentPhase::Idle,
                last_error: None,
            }),
        })
    }

    /// Construct an agent with explicit multi-tenant isolation policy (ADR-0272 §4.1).
    pub fn with_isolation_policy(
        compose: Arc<dyn ComposeHost>,
        network: Arc<dyn UpdateNetwork>,
        provenance: Arc<dyn ProvenanceCheck>,
        root: Option<RootPayload>,
        state: StateFile,
        timing: Timing,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
        min_rollback_version: Option<String>,
        block_multi_tenant: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            compose,
            network,
            provenance,
            root,
            trust: TrustFile::new(state.trust_path()),
            state,
            timing,
            clock,
            min_rollback_version,
            block_multi_tenant,
            inner: Mutex::new(Inner {
                phase: AgentPhase::Idle,
                last_error: None,
            }),
        })
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn set_phase(&self, phase: AgentPhase) {
        self.inner.lock().phase = phase;
    }

    pub fn status(&self) -> AgentStatus {
        let (state, load_error) = match self.state.load() {
            Ok(state) => (state, None),
            Err(error) => (AgentState::default(), Some(error)),
        };
        let inner = self.inner.lock();
        AgentStatus {
            phase: inner.phase,
            image: state.image,
            trial: state.pending.map(|pending| AgentTrial {
                attempt_id: pending.attempt_id,
                from: pending.from,
                to: pending.to,
                deadline_ms: pending.deadline_ms,
            }),
            last_outcome: state.last_outcome,
            last_error: load_error.or_else(|| inner.last_error.clone()),
        }
    }

    /// Answer one socket request. `Some(attempt)` asks the caller to
    /// [`Self::activate`] once the answer is written, or to
    /// [`Self::release_activation`] if it could not be.
    pub async fn answer(&self, request: AgentRequest) -> (AgentResponse, Option<String>) {
        match request {
            AgentRequest::Status => (AgentResponse::Status(self.status()), None),
            AgentRequest::Prepare(request) => match self.prepare_coded(&request).await {
                Ok(prepared) => (AgentResponse::Prepared(prepared), None),
                Err(refusal) => (
                    AgentResponse::Refused {
                        error: refusal.error,
                        code: refusal.code.map(str::to_owned),
                    },
                    None,
                ),
            },
            AgentRequest::Activate(attempt) => match self.claim_activation(&attempt.attempt_id) {
                Ok(()) => {
                    let id = attempt.attempt_id.clone();
                    (AgentResponse::Activating(attempt), Some(id))
                }
                Err(error) => (AgentResponse::Refused { error, code: None }, None),
            },
            AgentRequest::Cancel(attempt) => match self.cancel(&attempt.attempt_id) {
                Ok(()) => (AgentResponse::Cancelled(attempt), None),
                Err(error) => (AgentResponse::Refused { error, code: None }, None),
            },
        }
    }

    /// Check, pull and record a swap; the server is untouched until the host
    /// asks to [`Self::activate`] it. A swap prepared earlier and never
    /// activated is dropped: a new `prepare` means the host gave up on it.
    pub async fn prepare_update(&self, request: &UpdateRequest) -> Result<AcceptedUpdate, String> {
        self.prepare_coded(request)
            .await
            .map_err(|refusal| refusal.error)
    }

    /// [`Self::prepare_update`], keeping a refusal's stable code for the
    /// owner's device.
    pub async fn prepare_coded(&self, request: &UpdateRequest) -> Result<AcceptedUpdate, Refusal> {
        {
            let mut inner = self.inner.lock();
            if !matches!(inner.phase, AgentPhase::Idle | AgentPhase::Prepared) {
                return Err("an update is already in progress".into());
            }
            inner.phase = AgentPhase::Pulling;
        }
        let result = self.prepare(request).await;
        let mut inner = self.inner.lock();
        match &result {
            Ok(_) => {
                inner.phase = AgentPhase::Prepared;
                inner.last_error = None;
            }
            Err(refusal) => {
                inner.phase = AgentPhase::Idle;
                inner.last_error = Some(refusal.error.clone());
            }
        }
        result
    }

    async fn prepare(&self, request: &UpdateRequest) -> Result<AcceptedUpdate, Refusal> {
        if self.block_multi_tenant {
            return Err(Refusal {
                error: "host-updates overlay is disabled by default on multi-tenant organization Hosts (ADR-0272 §4.1)".into(),
                code: Some("host_updates_disabled_in_multi_tenant"),
            });
        }
        let mut state = self.state.load()?;
        match &state.pending {
            Some(pending) if pending.rolling_back.is_some() => {
                return Err(format!(
                    "going back from {} to {} has not finished; it is retried until it does",
                    pending.to, pending.from
                )
                .into())
            }
            Some(pending) if pending.activated => {
                return Err("an update is already in progress".into())
            }
            Some(pending) => {
                tracing::info!(attempt = %pending.attempt_id, "dropping a prepared update the host never activated");
                state.pending = None;
                self.state.save(&state)?;
            }
            None => {}
        }
        if !CHANNELS.contains(&request.channel.as_str()) {
            return Err(format!("{:?} is not a release channel", request.channel).into());
        }
        let root = self
            .root
            .as_ref()
            .ok_or("this deploy agent ships no update trust root")?;
        let at = self.located().await?;
        let target = at
            .target
            .clone()
            .filter(|target| target.starts_with("oci-"))
            .ok_or("the server image does not name its platform (COGNIA_HOST_TARGET)")?;
        let release = check_host_release(
            self.network.as_ref(),
            root,
            &self.trust,
            &HostCheck {
                channel: request.channel.clone(),
                target,
                current_version: request.current_version.clone(),
                bucket: request.bucket.min(9_999),
                manual: request.manual,
                now_ms: self.now(),
            },
        )
        .await?
        .ok_or("no release is rolling for this host")?;
        if release.version != request.expect_version {
            return Err(Refusal {
                error: format!(
                    "the deploy agent finds {} rolling, not {}",
                    release.version, request.expect_version
                ),
                code: Some(CANDIDATE_CHANGED),
            });
        }
        let image = release
            .artifact
            .image_reference()
            .ok_or("the release is not a server image")?;
        if request
            .expect_artifact
            .as_deref()
            .is_some_and(|expected| !digest_matches(Some(expected), &release.artifact))
        {
            return Err(Refusal {
                error: format!(
                    "the deploy agent finds another image for {} than the one confirmed",
                    release.version
                ),
                code: Some(CANDIDATE_CHANGED),
            });
        }
        if at.runs(&image) {
            return Err(format!("this host already runs {}", release.version).into());
        }
        // Before anything is pulled: the image the catalog pins must be the
        // release workflow's build of the commit the catalog names.
        self.provenance.admit(&release).await?;
        self.confirm_pinnable(&at, &image).await?;
        let drift = self.compose.drift(&at, &image).await?;
        let env_file = visible_env_file(&at)?;
        if !drift.is_empty() {
            return Err(format!(
                "recreating the server from its Compose files would not keep how it runs now: {}. \
                 The deploy agent runs Compose without the shell variables the stack was started with; \
                 put those settings in {} and start the stack again before updating",
                drift.join("; "),
                env_file.display()
            ).into());
        }
        let baseline_failed_required_runtimes = self
            .compose
            .readiness(&at)
            .await
            .trial_baseline(request.manual)?;
        self.compose.pull(&at, &image).await?;

        let previous_env = std::fs::read_to_string(&env_file)
            .ok()
            .and_then(|content| read_var(&content, SERVER_IMAGE_VAR));
        let now = self.now();
        let pending = PendingSwap {
            attempt_id: attempt_id(now),
            from: request.current_version.clone(),
            to: release.version.clone(),
            image: image.clone(),
            env_file,
            previous_env,
            rollback_image: at.pinned_reference(),
            started_at_ms: now,
            deadline_ms: now,
            activated: false,
            baseline_failed_required_runtimes,
            rolling_back: None,
            rollback_error: None,
        };
        state.pending = Some(pending.clone());
        self.state.save(&state)?;
        tracing::info!(
            attempt = %pending.attempt_id,
            from = %pending.from,
            to = %pending.to,
            image = %pending.image,
            "host update prepared"
        );
        Ok(AcceptedUpdate {
            attempt_id: pending.attempt_id,
            from: pending.from,
            to: pending.to,
            image,
        })
    }

    /// The host asks to switch to `attempt_id`. Claimed here, before the
    /// answer is written; the switch itself starts only once it is.
    pub fn claim_activation(&self, attempt_id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock();
        if inner.phase != AgentPhase::Prepared {
            return Err(format!(
                "nothing is prepared to switch to (the deploy agent is {})",
                phase_name(inner.phase)
            ));
        }
        let state = self.state.load()?;
        match state.pending {
            Some(pending) if pending.attempt_id == attempt_id && !pending.activated => {
                inner.phase = AgentPhase::Activating;
                Ok(())
            }
            _ => Err(format!("{attempt_id} is not the update prepared")),
        }
    }

    /// The `activating` answer could not be written: the host never heard it,
    /// so nothing switches and the attempt stays prepared.
    pub fn release_activation(&self, attempt_id: &str) {
        let mut inner = self.inner.lock();
        let prepared = self
            .state
            .load()
            .ok()
            .and_then(|state| state.pending)
            .is_some_and(|pending| pending.attempt_id == attempt_id && !pending.activated);
        if inner.phase == AgentPhase::Activating && prepared {
            inner.phase = AgentPhase::Prepared;
        }
    }

    /// Drop a prepared attempt the host no longer wants. Cancelling one that
    /// is gone already is not an error; one that is switching cannot be.
    pub fn cancel(&self, attempt_id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock();
        let mut state = self.state.load()?;
        match &state.pending {
            Some(pending) if pending.attempt_id == attempt_id => {
                if pending.activated || inner.phase != AgentPhase::Prepared {
                    return Err(format!("{attempt_id} is already switching"));
                }
                state.pending = None;
                self.state.save(&state)?;
                inner.phase = AgentPhase::Idle;
                tracing::info!(attempt = %attempt_id, "host update cancelled before it switched");
                Ok(())
            }
            _ => Ok(()),
        }
    }

    async fn located(&self) -> Result<ServerContainer, String> {
        let at = self.compose.locate().await?;
        if !at.working_dir.is_dir() {
            return Err(format!(
                "{} is not visible to the deploy agent; mount the Compose directory at the same path",
                at.working_dir.display()
            ));
        }
        Ok(at)
    }

    /// Whether pinning `COGNIA_SERVER_IMAGE` actually changes what runs.
    async fn confirm_pinnable(&self, at: &ServerContainer, image: &str) -> Result<(), String> {
        let resolved = self.compose.resolved_image(at, image).await?;
        if resolved != image {
            return Err(format!(
                "the Compose files do not take the {} image from {SERVER_IMAGE_VAR}, so the agent cannot pin it",
                at.service
            ));
        }
        Ok(())
    }

    /// Switch the server to the claimed swap and prove it. Returns how it
    /// ended, or `None` when no swap was claimed.
    pub async fn activate(&self) -> Option<UpdateOutcome> {
        let mut pending = match self.state.load() {
            Ok(state) => state.pending?,
            Err(error) => {
                let mut inner = self.inner.lock();
                inner.last_error = Some(error);
                inner.phase = AgentPhase::Prepared;
                return None;
            }
        };
        self.set_phase(AgentPhase::Activating);
        // Marked before anything is touched: a restart from here on finishes
        // the switch instead of trusting whatever the server runs.
        pending.activated = true;
        pending.deadline_ms = self.now() + self.timing.trial_window.as_millis() as i64;
        if let Err(error) = self.save_pending(&pending) {
            pending.activated = false;
            return Some(
                self.roll_back(pending, format!("could not record the switch: {error}"))
                    .await,
            );
        }
        if let Err(error) = self.switch(&pending).await {
            return Some(self.roll_back(pending, error).await);
        }
        Some(self.supervise(pending).await)
    }

    /// Pin the new image and recreate the server unless it already runs it.
    async fn switch(&self, pending: &PendingSwap) -> Result<(), String> {
        pin(&pending.env_file, Some(&pending.image))
            .map_err(|error| format!("could not pin the new image: {error}"))?;
        let at = self.compose.locate().await?;
        if !at.runs(&pending.image) {
            self.compose
                .recreate(&at, Some(&pending.image))
                .await
                .map_err(|error| format!("the new server did not start: {error}"))?;
        }
        if !self.compose.locate().await?.runs(&pending.image) {
            return Err("Compose did not run the new image".to_owned());
        }
        Ok(())
    }

    /// Finish a swap the agent was in when it stopped: continue a rollback,
    /// finish and prove a switch, or drop an attempt the host never activated
    /// (nothing was touched for it).
    pub async fn resume(&self) -> Option<UpdateOutcome> {
        let mut state = self.state.load().ok()?;
        let pending = state.pending.clone()?;
        if let Some(reason) = pending.rolling_back.clone() {
            tracing::info!(to = %pending.from, "resuming a host update rollback");
            return Some(self.roll_back(pending, reason).await);
        }
        if !pending.activated {
            tracing::info!(attempt = %pending.attempt_id, "dropping a prepared update the host never activated");
            state.pending = None;
            let saved = self.state.save(&state);
            let mut inner = self.inner.lock();
            inner.phase = AgentPhase::Idle;
            if let Err(error) = saved {
                inner.last_error = Some(error);
            }
            return None;
        }
        tracing::info!(to = %pending.to, "resuming a host update switch");
        self.set_phase(AgentPhase::Activating);
        if let Err(error) = self.switch(&pending).await {
            return Some(self.roll_back(pending, error).await);
        }
        Some(self.supervise(pending).await)
    }

    /// Retry a rollback that could not be proved (the background loop calls
    /// this every [`ROLLBACK_RETRY`]).
    pub async fn retry_rollback(&self) -> Option<UpdateOutcome> {
        if self.inner.lock().phase != AgentPhase::Idle {
            return None;
        }
        let pending = self.state.load().ok()?.pending?;
        let reason = pending.rolling_back.clone()?;
        Some(self.roll_back(pending, reason).await)
    }

    /// Wait until the server runs `image` (when known) and stays ready for
    /// the settle period, by `deadline_ms`. The clock is read after each
    /// probe, so nothing that answers past the deadline counts.
    async fn prove(&self, image: Option<&str>, baseline: &[String], deadline_ms: i64) -> Proof {
        let settle = self.timing.settle.as_millis() as i64;
        let mut ready_since: Option<(i64, String)> = None;
        loop {
            let (readiness, container) = match self.compose.locate().await {
                Ok(at) if !at.running => (
                    Readiness::NotReady("the server is not running".into()),
                    None,
                ),
                Ok(at) if image.is_some_and(|image| !at.runs(image)) => (
                    Readiness::NotReady("the server does not run the expected image".into()),
                    None,
                ),
                Ok(at) => {
                    let readiness = self.compose.readiness(&at).await;
                    (readiness, Some(at.id))
                }
                Err(error) => (Readiness::NotReady(error), None),
            };
            let now = self.now();
            match readiness.for_trial(baseline) {
                Readiness::Refused(reason) => return Proof::Refused(reason),
                _ if now > deadline_ms => {
                    return Proof::TimedOut("it did not become ready in time".into())
                }
                Readiness::Ready => {
                    let container = container.unwrap_or_default();
                    let since = match &ready_since {
                        Some((since, id)) if *id == container => *since,
                        _ => {
                            ready_since = Some((now, container));
                            now
                        }
                    };
                    if now - since >= settle {
                        return Proof::Ready;
                    }
                }
                Readiness::NotReady(_)
                | Readiness::Unavailable(_)
                | Readiness::RuntimeHealth { .. } => ready_since = None,
            }
            tokio::time::sleep(self.timing.poll).await;
        }
    }

    async fn supervise(&self, pending: PendingSwap) -> UpdateOutcome {
        self.set_phase(AgentPhase::Trial);
        match self
            .prove(
                Some(&pending.image),
                &pending.baseline_failed_required_runtimes,
                pending.deadline_ms,
            )
            .await
        {
            Proof::Ready => self.commit(pending),
            Proof::Refused(reason) => {
                self.roll_back(pending, format!("its server refused its brain ({reason})"))
                    .await
            }
            Proof::TimedOut(reason) => self.roll_back(pending, reason).await,
        }
    }

    fn save_pending(&self, pending: &PendingSwap) -> Result<(), String> {
        let mut state = self.state.load()?;
        state.pending = Some(pending.clone());
        self.state.save(&state)
    }

    fn finish(&self, outcome: UpdateOutcome, image: Option<String>) -> UpdateOutcome {
        let result = self.state.load().and_then(|mut state| {
            state.pending = None;
            if image.is_some() {
                state.image = image;
            }
            state.last_outcome = Some(outcome.clone());
            self.state.save(&state)
        });
        let mut inner = self.inner.lock();
        inner.phase = AgentPhase::Idle;
        inner.last_error = result.err();
        outcome
    }

    fn commit(&self, pending: PendingSwap) -> UpdateOutcome {
        tracing::info!(to = %pending.to, "host update installed");
        let outcome = UpdateOutcome {
            attempt_id: pending.attempt_id,
            from: pending.from,
            to: pending.to,
            result: UpdateResult::Installed,
            reason: None,
            at_ms: self.now(),
        };
        self.finish(outcome, Some(pending.image))
    }

    /// Go back to the build the server ran before, and prove it runs again.
    /// Only a proved rollback ends as `RolledBack`; otherwise the swap stays
    /// on record (`rolling_back`), the outcome says `RollbackFailed`, and the
    /// rollback is retried.
    async fn roll_back(&self, mut pending: PendingSwap, reason: String) -> UpdateOutcome {
        self.set_phase(AgentPhase::RollingBack);
        let reason = pending.rolling_back.get_or_insert(reason).clone();
        if !pending.activated {
            // Nothing was pinned or recreated: the old server never stopped.
            tracing::warn!(from = %pending.from, to = %pending.to, %reason, "host update not switched");
            return self.finish(
                self.outcome(&pending, UpdateResult::RolledBack, reason),
                None,
            );
        }
        if let Err(error) = self.save_pending(&pending) {
            tracing::warn!(%error, "could not record the rollback before starting it");
        }
        if let Some(floor) = self.min_rollback_version.as_deref() {
            let refusal = match version_meets_floor(&pending.from, floor) {
                Ok(true) => None,
                Ok(false) => Some(format!(
                    "refusing downgrade to {} below minimum isolation version {floor} (halt writes and perform forward repair)",
                    pending.from
                )),
                Err(unreadable) => Some(format!(
                    "cannot verify version {} against floor {floor}: {unreadable}",
                    pending.from
                )),
            };
            if let Some(refusal) = refusal {
                let error = format!("rollback_below_isolation_floor: {refusal}");
                tracing::error!(from = %pending.from, floor = %floor, %reason, %error, "host update rollback refused by isolation floor");
                pending.rollback_error = Some(error.clone());
                let outcome = self.outcome(
                    &pending,
                    UpdateResult::RollbackFailed,
                    format!("{reason}; {error}"),
                );
                let _ = self.state.load().and_then(|mut state| {
                    state.pending = Some(pending.clone());
                    state.last_outcome = Some(outcome.clone());
                    self.state.save(&state)
                });
                let mut inner = self.inner.lock();
                inner.phase = AgentPhase::Idle;
                inner.last_error = Some(error);
                return outcome;
            }
        }
        let restore = pending.restore_value().map(str::to_owned);
        let deadline = self.now() + self.timing.trial_window.as_millis() as i64;
        let attempt = async {
            pin(&pending.env_file, restore.as_deref())
                .map_err(|error| format!("could not restore the env file: {error}"))?;
            let at = self.compose.locate().await?;
            let back = pending
                .rollback_image
                .as_deref()
                .is_some_and(|image| at.runs(image));
            if !back {
                self.compose
                    .recreate(&at, restore.as_deref())
                    .await
                    .map_err(|error| format!("restarting the previous version failed: {error}"))?;
            }
            match self
                .prove(
                    pending.rollback_image.as_deref(),
                    &pending.baseline_failed_required_runtimes,
                    deadline,
                )
                .await
            {
                Proof::Ready => Ok(()),
                Proof::Refused(refusal) => Err(format!(
                    "the previous version's server refused its brain ({refusal})"
                )),
                Proof::TimedOut(_) => {
                    Err("the previous version did not become ready in time".into())
                }
            }
        }
        .await;
        match attempt {
            Ok(()) => {
                tracing::error!(from = %pending.from, to = %pending.to, %reason, "host update rolled back");
                let outcome = self.outcome(&pending, UpdateResult::RolledBack, reason);
                let pinned = pending.rollback_image.clone();
                self.finish(outcome, pinned)
            }
            Err(error) => {
                tracing::error!(from = %pending.from, to = %pending.to, %reason, %error, "host update rollback failed");
                pending.rollback_error = Some(error.clone());
                let outcome = self.outcome(
                    &pending,
                    UpdateResult::RollbackFailed,
                    format!("{reason}; {error}"),
                );
                let saved = self.state.load().and_then(|mut state| {
                    state.pending = Some(pending.clone());
                    state.last_outcome = Some(outcome.clone());
                    self.state.save(&state)
                });
                let mut inner = self.inner.lock();
                inner.phase = AgentPhase::Idle;
                inner.last_error = Some(match saved {
                    Ok(()) => error,
                    Err(save) => {
                        format!("{error}; and the failed rollback could not be recorded: {save}")
                    }
                });
                outcome
            }
        }
    }

    fn outcome(
        &self,
        pending: &PendingSwap,
        result: UpdateResult,
        reason: String,
    ) -> UpdateOutcome {
        UpdateOutcome {
            attempt_id: pending.attempt_id.clone(),
            from: pending.from.clone(),
            to: pending.to.clone(),
            result,
            reason: Some(reason),
            at_ms: self.now(),
        }
    }

    /// Pin the image the server runs now, so later updates and rollbacks
    /// have an exact build to return to.
    pub async fn adopt(&self) -> Result<AdoptReport, String> {
        let at = self.located().await?;
        let image = at.pinned_reference().ok_or(
            "the server image has no registry digest; pull it from a registry instead of building it locally",
        )?;
        self.confirm_pinnable(&at, &image).await?;
        let env_file = visible_env_file(&at)?;
        pin(&env_file, Some(&image))?;
        let mut state = self.state.load()?;
        state.image = Some(image.clone());
        self.state.save(&state)?;
        Ok(AdoptReport {
            project: at.project,
            service: at.service,
            image,
            env_file: env_file.display().to_string(),
            target: at.target,
        })
    }
}

/// Unique per prepared swap: the host names the attempt back by it.
fn attempt_id(now_ms: i64) -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let sequence = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.subsec_nanos())
        .unwrap_or_default();
    format!("{now_ms:x}-{:x}-{nanos:x}-{sequence:x}", std::process::id())
}

fn phase_name(phase: AgentPhase) -> &'static str {
    match phase {
        AgentPhase::Idle => "idle",
        AgentPhase::Pulling => "pulling an image",
        AgentPhase::Prepared => "holding a prepared update",
        AgentPhase::Activating => "switching the server",
        AgentPhase::Trial => "proving a new version",
        AgentPhase::RollingBack => "rolling back",
    }
}

/// The env file the image is pinned in, if the agent can reach it.
fn visible_env_file(at: &ServerContainer) -> Result<std::path::PathBuf, String> {
    let env_file = at.image_env_file();
    if !env_file.parent().is_some_and(std::path::Path::is_dir) {
        return Err(format!(
            "{} is not visible to the deploy agent; keep the env file in the Compose directory",
            env_file.display()
        ));
    }
    Ok(env_file)
}

fn pin(env_file: &std::path::Path, image: Option<&str>) -> Result<(), String> {
    let content = match std::fs::read_to_string(env_file) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(format!("{}: {error}", env_file.display())),
    };
    let updated = set_var(&content, SERVER_IMAGE_VAR, image);
    if updated == content {
        return Ok(());
    }
    write_preserving(env_file, &updated)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use cognia_host_service::update_agent::AttemptRef;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};

    use async_trait::async_trait;
    use cognia_update_catalog::client::{RolloutAnswer, RolloutQuery};
    use cognia_update_catalog::test_support;
    use serde_json::{json, Value};

    pub const REPO: &str = "ghcr.io/x/cognia-server";
    pub const BASE_MS: i64 = 1_790_000_000_000;

    pub fn digest_ref(fill: char) -> String {
        format!("{REPO}@sha256:{}", fill.to_string().repeat(64))
    }

    /// A Compose stack in memory: one server container whose image follows
    /// what `recreate` pins, readiness answers in order (the last repeats).
    /// `old_readiness`, when set, answers instead while the old build
    /// (`digest_ref('a')`) runs, so a rollback can be proved apart from the
    /// trial.
    pub struct FakeCompose {
        pub working_dir: PathBuf,
        pub running: Mutex<String>,
        pub container: Mutex<u32>,
        pub resolves_to: Mutex<Option<String>>,
        pub pull_error: Mutex<Option<String>>,
        /// `recreate` with this image fails with this error, until removed.
        pub recreate_fails: Mutex<BTreeMap<String, String>>,
        pub readiness: Mutex<Vec<Readiness>>,
        pub old_readiness: Mutex<Option<Readiness>>,
        pub drift: Mutex<Vec<String>>,
        pub pulls: Mutex<Vec<String>>,
        pub recreates: Mutex<Vec<Option<String>>>,
    }

    impl FakeCompose {
        pub fn new(working_dir: &Path) -> Self {
            Self {
                working_dir: working_dir.to_path_buf(),
                running: Mutex::new(digest_ref('a')),
                container: Mutex::new(1),
                resolves_to: Mutex::new(None),
                pull_error: Mutex::new(None),
                recreate_fails: Mutex::new(BTreeMap::new()),
                readiness: Mutex::new(vec![Readiness::Ready]),
                old_readiness: Mutex::new(None),
                drift: Mutex::new(Vec::new()),
                pulls: Mutex::new(Vec::new()),
                recreates: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl ComposeHost for FakeCompose {
        async fn locate(&self) -> Result<ServerContainer, String> {
            let running = self.running.lock().clone();
            Ok(ServerContainer {
                id: format!("c{}", self.container.lock()),
                running: true,
                project: "cognia".into(),
                service: "cognia-server".into(),
                working_dir: self.working_dir.clone(),
                config_files: vec![self.working_dir.join("docker-compose.yml")],
                env_files: Vec::new(),
                configured_image: format!("{REPO}:latest-full"),
                image_id: "sha256:local".into(),
                repo_digests: vec![running],
                target: Some("oci-full-amd64".into()),
            })
        }
        async fn resolved_image(&self, _: &ServerContainer, image: &str) -> Result<String, String> {
            Ok(self
                .resolves_to
                .lock()
                .clone()
                .unwrap_or_else(|| image.to_owned()))
        }
        async fn pull(&self, _: &ServerContainer, image: &str) -> Result<(), String> {
            self.pulls.lock().push(image.to_owned());
            self.pull_error.lock().clone().map_or(Ok(()), Err)
        }
        async fn drift(&self, _: &ServerContainer, _: &str) -> Result<Vec<String>, String> {
            Ok(self.drift.lock().clone())
        }
        async fn recreate(&self, _: &ServerContainer, image: Option<&str>) -> Result<(), String> {
            self.recreates.lock().push(image.map(str::to_owned));
            if let Some(error) =
                image.and_then(|image| self.recreate_fails.lock().get(image).cloned())
            {
                return Err(error);
            }
            if let Some(image) = image {
                *self.running.lock() = image.to_owned();
            }
            *self.container.lock() += 1;
            Ok(())
        }
        async fn readiness(&self, _: &ServerContainer) -> Readiness {
            if *self.running.lock() == digest_ref('a') {
                if let Some(old) = self.old_readiness.lock().clone() {
                    return old;
                }
            }
            let mut answers = self.readiness.lock();
            if answers.len() > 1 {
                answers.remove(0)
            } else {
                answers[0].clone()
            }
        }
    }

    pub struct FakeWorker {
        pub bundle: Mutex<Option<Value>>,
        pub answer: Mutex<Option<RolloutAnswer>>,
    }

    #[async_trait]
    impl UpdateNetwork for FakeWorker {
        async fn catalog(&self, _: &str) -> Result<Option<Value>, String> {
            Ok(self.bundle.lock().clone())
        }
        async fn rollout(&self, _: &RolloutQuery) -> Result<Option<RolloutAnswer>, String> {
            Ok(self.answer.lock().clone())
        }
        async fn download(&self, _: &str, _: &Path, _: u64) -> Result<(), String> {
            Err("a Compose host downloads no archives".into())
        }
    }

    /// A signed 1.5.0 image release rolling for everyone.
    pub fn worker() -> FakeWorker {
        let digest = digest_ref('b');
        let (repository, digest) = digest.split_once('@').unwrap();
        FakeWorker {
            bundle: Mutex::new(Some(test_support::sign_bundle(
                test_support::host_release_entries(
                    "1.5.0",
                    "stable",
                    "oci-full-amd64",
                    json!({ "image": repository, "digest": digest }),
                ),
                1,
                chrono::DateTime::from_timestamp_millis(BASE_MS).unwrap(),
            ))),
            answer: Mutex::new(Some(RolloutAnswer {
                version: "1.5.0".into(),
                digest: Some(digest.to_owned()),
            })),
        }
    }

    /// The provenance check, answering as told and recording what it was asked.
    #[derive(Default)]
    pub struct FakeProvenance {
        pub refusal: Mutex<Option<Refusal>>,
        pub asked: Mutex<Vec<(String, String)>>,
    }

    #[async_trait]
    impl ProvenanceCheck for FakeProvenance {
        async fn admit(&self, release: &cognia_update_catalog::HostRelease) -> Result<(), Refusal> {
            self.asked.lock().push((
                release.artifact.image_reference().unwrap_or_default(),
                release.source_revision.clone(),
            ));
            match self.refusal.lock().clone() {
                Some(refusal) => Err(refusal),
                None => Ok(()),
            }
        }
    }

    pub struct Harness {
        pub tmp: tempfile::TempDir,
        pub compose: Arc<FakeCompose>,
        pub worker: Arc<FakeWorker>,
        pub provenance: Arc<FakeProvenance>,
        pub agent: Arc<HostUpdateAgent>,
    }

    impl Harness {
        pub fn env(&self) -> String {
            std::fs::read_to_string(self.tmp.path().join(".env")).unwrap_or_default()
        }

        /// What the host does once writes are held: claim, then switch.
        pub async fn activate(&self, attempt_id: &str) -> UpdateOutcome {
            self.agent.claim_activation(attempt_id).unwrap();
            self.agent.activate().await.unwrap()
        }
    }

    pub fn harness() -> Harness {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(".env"),
            "COGNIA_INSTANCE=cognia\nCOGNIA_SERVER_IMAGE=ghcr.io/x/cognia-server:latest-full\n",
        )
        .unwrap();
        let compose = Arc::new(FakeCompose::new(tmp.path()));
        let worker = Arc::new(worker());
        let provenance = Arc::new(FakeProvenance::default());
        let start = tokio::time::Instant::now();
        let agent = HostUpdateAgent::new(
            compose.clone(),
            worker.clone(),
            provenance.clone(),
            Some(test_support::root()),
            StateFile::new(tmp.path().join("state")),
            Timing {
                trial_window: Duration::from_secs(600),
                settle: Duration::from_secs(30),
                poll: Duration::from_secs(5),
            },
            Arc::new(move || BASE_MS + start.elapsed().as_millis() as i64),
        );
        Harness {
            tmp,
            compose,
            worker,
            provenance,
            agent,
        }
    }

    pub fn request(expect: &str) -> UpdateRequest {
        UpdateRequest {
            channel: "stable".into(),
            bucket: 10,
            manual: true,
            current_version: "1.4.0".into(),
            expect_version: expect.into(),
            expect_artifact: None,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_update_pulls_pins_recreates_and_commits_once_ready() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        assert_eq!(
            (prepared.from.as_str(), prepared.to.as_str()),
            ("1.4.0", "1.5.0")
        );
        assert_eq!(prepared.image, digest_ref('b'));
        assert_eq!(*h.compose.pulls.lock(), vec![digest_ref('b')]);
        // Nothing switched before the host asks for it.
        assert!(h.compose.recreates.lock().is_empty());
        assert!(h
            .env()
            .contains("COGNIA_SERVER_IMAGE=ghcr.io/x/cognia-server:latest-full"));
        assert_eq!(h.agent.status().phase, AgentPhase::Prepared);
        assert_eq!(
            h.agent.status().trial.unwrap().attempt_id,
            prepared.attempt_id
        );

        *h.compose.readiness.lock() =
            vec![Readiness::NotReady("starting".into()), Readiness::Ready];
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::Installed);
        assert_eq!(outcome.to, "1.5.0");
        assert_eq!(*h.compose.recreates.lock(), vec![Some(digest_ref('b'))]);
        assert!(h
            .env()
            .contains(&format!("COGNIA_SERVER_IMAGE={}", digest_ref('b'))));
        assert!(
            h.env().starts_with("COGNIA_INSTANCE=cognia\n"),
            "the rest is kept"
        );
        let status = h.agent.status();
        assert_eq!(status.phase, AgentPhase::Idle);
        assert_eq!(status.image.as_deref(), Some(digest_ref('b').as_str()));
        assert!(status.trial.is_none());
        assert_eq!(status.last_outcome.unwrap().result, UpdateResult::Installed);
    }

    /// H08: the digest the owner confirmed is part of what the agent agrees
    /// to; the same version under another digest needs a new confirmation.
    #[tokio::test(start_paused = true)]
    async fn an_image_other_than_the_one_confirmed_is_refused_before_it_is_pulled() {
        let h = harness();
        let mut asked = request("1.5.0");
        asked.expect_artifact = Some(format!("sha256:{}", "c".repeat(64)));
        let refusal = h.agent.prepare_coded(&asked).await.unwrap_err();
        assert_eq!(refusal.code, Some(CANDIDATE_CHANGED));
        assert!(h.compose.pulls.lock().is_empty());

        asked.expect_artifact = Some(format!("sha256:{}", "b".repeat(64)));
        let prepared = h.agent.prepare_update(&asked).await.unwrap();
        assert_eq!(prepared.image, digest_ref('b'));

        let refusal = h.agent.prepare_coded(&request("1.6.0")).await.unwrap_err();
        assert_eq!(refusal.code, Some(CANDIDATE_CHANGED));
    }

    fn runtime_failures(names: &[&str], otherwise_ready: bool) -> Readiness {
        Readiness::RuntimeHealth {
            baseline_ready: true,
            brain_connected: true,
            failed_required: names.iter().map(|name| (*name).to_owned()).collect(),
            otherwise_ready,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn existing_required_failures_are_persisted_before_replacement_and_do_not_roll_back() {
        let h = harness();
        *h.compose.readiness.lock() = vec![runtime_failures(&["connector-runtime"], true)];
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        assert!(h.compose.recreates.lock().is_empty());
        let pending = h.agent.state.load().unwrap().pending.unwrap();
        assert_eq!(
            pending.baseline_failed_required_runtimes,
            vec!["connector-runtime"]
        );
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::Installed);
    }

    #[tokio::test(start_paused = true)]
    async fn an_unavailable_baseline_does_not_replace_the_server() {
        let h = harness();
        *h.compose.readiness.lock() = vec![Readiness::Unavailable("connection refused".into())];
        let error = h.agent.prepare_update(&request("1.5.0")).await.unwrap_err();
        assert!(error.contains("could not record required runtime failures"));
        assert!(h.agent.state.load().unwrap().pending.is_none());
        assert!(h.compose.recreates.lock().is_empty());
        assert!(h.compose.pulls.lock().is_empty(), "nothing is pulled first");
        assert_eq!(*h.compose.running.lock(), digest_ref('a'));
    }

    /// F17: a host whose brain is gone updates only when its owner asks, and
    /// the new version then has to bring every required runtime up.
    #[tokio::test(start_paused = true)]
    async fn a_host_without_its_brain_updates_only_by_hand_and_strictly() {
        let h = harness();
        let no_brain = Readiness::RuntimeHealth {
            baseline_ready: false,
            brain_connected: false,
            failed_required: vec!["connector-runtime".into()],
            otherwise_ready: false,
        };
        *h.compose.readiness.lock() = vec![no_brain];
        let mut automatic = request("1.5.0");
        automatic.manual = false;
        assert!(h.agent.prepare_update(&automatic).await.is_err());
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        let pending = h.agent.state.load().unwrap().pending.unwrap();
        assert!(pending.baseline_failed_required_runtimes.is_empty());
        // A connector failure the brainless host could not report is not
        // exempted: the new version does not settle with it.
        *h.compose.readiness.lock() = vec![runtime_failures(&["connector-runtime"], true)];
        *h.compose.old_readiness.lock() = Some(Readiness::Ready);
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
    }

    #[tokio::test(start_paused = true)]
    async fn newly_failed_required_runtimes_roll_back_at_the_deadline() {
        let h = harness();
        *h.compose.readiness.lock() = vec![runtime_failures(&["connector-runtime"], true)];
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        *h.compose.readiness.lock() =
            vec![runtime_failures(&["connector-runtime", "scheduler"], true)];
        *h.compose.old_readiness.lock() = Some(runtime_failures(&["connector-runtime"], true));
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("in time"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_recovered_required_failure_restarts_the_settle_period() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        // A new failure interrupts a partially elapsed settle period. It
        // recovers after 15 seconds, and must then settle for a fresh 30.
        *h.compose.readiness.lock() = vec![
            Readiness::Ready,
            Readiness::Ready,
            runtime_failures(&["scheduler"], true),
            Readiness::Ready,
        ];
        let before = h.agent.now();
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::Installed);
        assert!(h.agent.now() - before >= 45_000);
    }

    #[tokio::test(start_paused = true)]
    async fn baseline_failures_do_not_allow_other_unhealthy_checks_to_commit() {
        let h = harness();
        *h.compose.readiness.lock() = vec![runtime_failures(&["connector-runtime"], true)];
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        *h.compose.readiness.lock() = vec![runtime_failures(&["connector-runtime"], false)];
        *h.compose.old_readiness.lock() = Some(runtime_failures(&["connector-runtime"], true));
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_brain_rolls_back_to_the_old_build() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        *h.compose.readiness.lock() = vec![Readiness::Refused("contract_mismatch".into())];
        *h.compose.old_readiness.lock() = Some(Readiness::Ready);
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("contract_mismatch"));
        // Back on the exact build it ran, by digest.
        assert_eq!(
            *h.compose.recreates.lock(),
            vec![Some(digest_ref('b')), Some(digest_ref('a'))]
        );
        assert!(h
            .env()
            .contains(&format!("COGNIA_SERVER_IMAGE={}", digest_ref('a'))));
        assert_eq!(*h.compose.running.lock(), digest_ref('a'));
        let status = h.agent.status();
        assert_eq!(status.phase, AgentPhase::Idle);
        assert_eq!(status.image.as_deref(), Some(digest_ref('a').as_str()));
        assert!(status.trial.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn a_server_that_never_gets_ready_rolls_back_at_the_deadline() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        *h.compose.readiness.lock() = vec![Readiness::NotReady("starting".into())];
        *h.compose.old_readiness.lock() = Some(Readiness::Ready);
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("in time"));
    }

    /// F16: readiness first seen at 575 s of a 600 s window would settle at
    /// 605 s, past the deadline: that is a rollback, not an install.
    #[tokio::test(start_paused = true)]
    async fn a_trial_that_settles_after_its_deadline_rolls_back() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        let mut answers = vec![Readiness::NotReady("starting".into()); 115];
        answers.push(Readiness::Ready);
        *h.compose.readiness.lock() = answers;
        *h.compose.old_readiness.lock() = Some(Readiness::Ready);
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("in time"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_recreate_rolls_back() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        h.compose
            .recreate_fails
            .lock()
            .insert(digest_ref('b'), "unhealthy".into());
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("did not start"));
        // The old build never stopped, so it is proved, not recreated.
        assert_eq!(*h.compose.recreates.lock(), vec![Some(digest_ref('b'))]);
        assert_eq!(*h.compose.running.lock(), digest_ref('a'));
        assert!(h
            .env()
            .contains(&format!("COGNIA_SERVER_IMAGE={}", digest_ref('a'))));
    }

    /// F02: a rollback whose old build does not start is not reported as
    /// rolled back. The swap stays on record and the retry finishes it.
    #[tokio::test(start_paused = true)]
    async fn a_rollback_that_cannot_restart_the_old_build_is_kept_and_retried() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        *h.compose.readiness.lock() = vec![Readiness::Refused("contract_mismatch".into())];
        // The new build starts; going back to the old one then fails.
        h.compose
            .recreate_fails
            .lock()
            .insert(digest_ref('a'), "image not found".into());
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RollbackFailed);
        assert!(outcome
            .reason
            .as_deref()
            .unwrap()
            .contains("image not found"));
        assert_eq!(
            *h.compose.running.lock(),
            digest_ref('b'),
            "the new build still runs"
        );
        let status = h.agent.status();
        assert_eq!(status.phase, AgentPhase::Idle);
        assert_ne!(status.image.as_deref(), Some(digest_ref('a').as_str()));
        assert_eq!(
            status.last_outcome.unwrap().result,
            UpdateResult::RollbackFailed
        );
        let pending = h.agent.state.load().unwrap().pending.unwrap();
        assert!(pending.rolling_back.unwrap().contains("contract_mismatch"));
        // Nothing new starts while the rollback is unfinished.
        assert!(h
            .agent
            .prepare_update(&request("1.5.0"))
            .await
            .unwrap_err()
            .contains("has not finished"));

        h.compose.recreate_fails.lock().clear();
        *h.compose.old_readiness.lock() = Some(Readiness::Ready);
        let retried = h.agent.retry_rollback().await.unwrap();
        assert_eq!(retried.result, UpdateResult::RolledBack);
        assert!(retried.reason.unwrap().contains("contract_mismatch"));
        assert_eq!(*h.compose.running.lock(), digest_ref('a'));
        assert!(h.agent.state.load().unwrap().pending.is_none());
        assert_eq!(h.agent.status().image, Some(digest_ref('a')));
        assert_eq!(h.agent.retry_rollback().await, None);
    }

    /// F02: an old build that comes back but never gets ready is a failed
    /// rollback too, and so is one Compose did not actually start.
    #[tokio::test(start_paused = true)]
    async fn a_rollback_is_proved_by_the_old_digest_running_ready() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        *h.compose.readiness.lock() = vec![Readiness::Refused("contract_mismatch".into())];
        *h.compose.old_readiness.lock() = Some(Readiness::NotReady("starting".into()));
        let outcome = h.activate(&prepared.attempt_id).await;
        assert_eq!(outcome.result, UpdateResult::RollbackFailed);
        assert!(outcome
            .reason
            .unwrap()
            .contains("previous version did not become ready"));
        assert!(h.agent.state.load().unwrap().pending.is_some());
    }

    /// F01: a swap marked as switching when the agent stopped is finished
    /// on restart: the agent recreates the server on the new digest rather
    /// than proving the old container that still runs.
    #[tokio::test(start_paused = true)]
    async fn a_restarted_agent_finishes_the_switch_it_was_in() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        // Restarted before the host activated: the prepared swap is dropped.
        assert_eq!(h.agent.resume().await, None);
        assert!(h.agent.state.load().unwrap().pending.is_none());
        assert!(h.compose.recreates.lock().is_empty());
        assert!(h.agent.claim_activation(&prepared.attempt_id).is_err());

        // Restarted after the switch was marked but before the server was
        // recreated: the old build still runs and is healthy.
        let restarted = HostUpdateAgent::new(
            h.compose.clone(),
            h.worker.clone(),
            h.provenance.clone(),
            Some(test_support::root()),
            StateFile::new(h.tmp.path().join("state")),
            Timing {
                trial_window: Duration::from_secs(600),
                settle: Duration::from_secs(30),
                poll: Duration::from_secs(5),
            },
            {
                let start = tokio::time::Instant::now();
                Arc::new(move || BASE_MS + start.elapsed().as_millis() as i64)
            },
        );
        h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        let mut state = h.agent.state.load().unwrap();
        let pending = state.pending.as_mut().unwrap();
        pending.activated = true;
        pending.deadline_ms = BASE_MS + 600_000;
        h.agent.state.save(&state).unwrap();
        let outcome = restarted.resume().await.unwrap();
        assert_eq!(outcome.result, UpdateResult::Installed);
        assert_eq!(*h.compose.recreates.lock(), vec![Some(digest_ref('b'))]);
        assert_eq!(*h.compose.running.lock(), digest_ref('b'));
        assert_eq!(restarted.status().image, Some(digest_ref('b')));
        assert_eq!(restarted.resume().await, None, "nothing left to finish");
    }

    /// F01: a trial never counts a container that does not run the new
    /// digest, however ready it is.
    #[tokio::test(start_paused = true)]
    async fn a_trial_only_counts_the_new_digest() {
        let h = harness();
        let prepared = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        h.agent.claim_activation(&prepared.attempt_id).unwrap();
        let mut state = h.agent.state.load().unwrap();
        let mut pending = state.pending.take().unwrap();
        pending.activated = true;
        pending.deadline_ms = h.agent.now() + 600_000;
        state.pending = Some(pending.clone());
        h.agent.state.save(&state).unwrap();
        // The old build is ready; the trial is not fooled by it.
        *h.compose.old_readiness.lock() = Some(Readiness::Ready);
        let outcome = h.agent.supervise(pending).await;
        assert_eq!(outcome.result, UpdateResult::RolledBack);
        assert!(outcome.reason.unwrap().contains("in time"));
    }

    /// F13: the host names the attempt it activates or cancels, and only a
    /// prepared, unswitched one qualifies.
    #[tokio::test(start_paused = true)]
    async fn activation_and_cancellation_follow_the_attempt_id() {
        let h = harness();
        assert!(
            h.agent.claim_activation("nope").is_err(),
            "nothing is prepared"
        );
        let first = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        assert!(h.agent.claim_activation("nope").is_err());
        // A new prepare replaces one the host never activated.
        let second = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        assert_ne!(first.attempt_id, second.attempt_id);
        assert!(h.agent.claim_activation(&first.attempt_id).is_err());
        // Cancelling drops it; cancelling again is not an error.
        h.agent.cancel(&second.attempt_id).unwrap();
        h.agent.cancel(&second.attempt_id).unwrap();
        assert_eq!(h.agent.status().phase, AgentPhase::Idle);
        assert!(h.agent.status().trial.is_none());
        assert!(h.compose.recreates.lock().is_empty());

        let third = h.agent.prepare_update(&request("1.5.0")).await.unwrap();
        h.agent.claim_activation(&third.attempt_id).unwrap();
        assert!(h
            .agent
            .cancel(&third.attempt_id)
            .unwrap_err()
            .contains("switching"));
        // An answer that was never written gives the attempt back.
        h.agent.release_activation(&third.attempt_id);
        assert_eq!(h.agent.status().phase, AgentPhase::Prepared);
        h.agent.cancel(&third.attempt_id).unwrap();
    }

    /// F14: a recreate that would not keep the server's ports, mounts or
    /// environment is refused before anything is pulled or pinned.
    #[tokio::test]
    async fn a_recreate_that_would_drift_is_refused_before_pulling() {
        let h = harness();
        *h.compose.drift.lock() = vec!["published ports would change".into()];
        let error = h.agent.prepare_update(&request("1.5.0")).await.unwrap_err();
        assert!(error.contains("published ports would change"), "{error}");
        assert!(error.contains(".env"), "{error}");
        assert!(h.compose.pulls.lock().is_empty());
        assert!(h.agent.state.load().unwrap().pending.is_none());
    }

    #[tokio::test]
    async fn the_agent_picks_the_release_itself_and_refuses_what_it_cannot_verify() {
        let h = harness();
        let refused = h.agent.prepare_update(&request("1.6.0")).await.unwrap_err();
        assert!(refused.contains("1.5.0 rolling, not 1.6.0"), "{refused}");
        assert_eq!(
            h.agent.status().last_error.as_deref(),
            Some(refused.as_str())
        );

        *h.worker.answer.lock() = None;
        assert!(h
            .agent
            .prepare_update(&request("1.5.0"))
            .await
            .unwrap_err()
            .contains("no release is rolling"));

        *h.worker.answer.lock() = Some(RolloutAnswer {
            version: "1.5.0".into(),
            digest: Some(format!("sha256:{}", "e".repeat(64))),
        });
        assert!(h.agent.prepare_update(&request("1.5.0")).await.is_err());

        let mut channel = request("1.5.0");
        channel.channel = "canary".into();
        assert!(h
            .agent
            .prepare_update(&channel)
            .await
            .unwrap_err()
            .contains("channel"));
        assert!(h.compose.pulls.lock().is_empty(), "nothing was pulled");
    }

    #[tokio::test]
    async fn compose_files_that_ignore_the_pin_are_refused_before_pulling() {
        let h = harness();
        *h.compose.resolves_to.lock() = Some(format!("{REPO}:pinned-by-hand"));
        let error = h.agent.prepare_update(&request("1.5.0")).await.unwrap_err();
        assert!(error.contains("COGNIA_SERVER_IMAGE"), "{error}");
        assert!(h.compose.pulls.lock().is_empty());
        assert_eq!(h.agent.status().phase, AgentPhase::Idle);
    }

    #[tokio::test]
    async fn a_failed_pull_leaves_nothing_behind() {
        let h = harness();
        *h.compose.pull_error.lock() = Some("manifest unknown".into());
        assert!(h.agent.prepare_update(&request("1.5.0")).await.is_err());
        assert!(h.agent.status().trial.is_none());
        // And a second request may try again.
        *h.compose.pull_error.lock() = None;
        assert!(h.agent.prepare_update(&request("1.5.0")).await.is_ok());
    }

    #[tokio::test]
    async fn without_a_trust_root_nothing_is_installed() {
        let h = harness();
        let agent = HostUpdateAgent::new(
            h.compose.clone(),
            h.worker.clone(),
            h.provenance.clone(),
            None,
            StateFile::new(h.tmp.path().join("state")),
            Timing::default(),
            Arc::new(|| BASE_MS),
        );
        assert!(agent
            .prepare_update(&request("1.5.0"))
            .await
            .unwrap_err()
            .contains("trust root"));
    }

    #[tokio::test]
    async fn adopt_pins_what_runs_now() {
        let h = harness();
        let report = h.agent.adopt().await.unwrap();
        assert_eq!(report.image, digest_ref('a'));
        assert_eq!(report.target.as_deref(), Some("oci-full-amd64"));
        assert!(h
            .env()
            .contains(&format!("COGNIA_SERVER_IMAGE={}", digest_ref('a'))));
        assert_eq!(h.agent.status().image, Some(digest_ref('a')));
    }

    #[tokio::test]
    async fn an_image_without_the_release_workflows_provenance_is_never_pulled() {
        let h = harness();
        *h.provenance.refusal.lock() = Some(Refusal::from(
            cognia_update_catalog::provenance::ProvenanceRefusal::Mismatch(
                "it was built from 0000, not the release's 0123".into(),
            ),
        ));
        let (response, activate) = h
            .agent
            .answer(AgentRequest::Prepare(request("1.5.0")))
            .await;
        assert!(activate.is_none());
        let AgentResponse::Refused { error, code } = response else {
            panic!("{response:?}");
        };
        assert_eq!(code.as_deref(), Some("provenance_mismatch"));
        assert!(error.starts_with("provenance_mismatch: "), "{error}");
        // Asked about the release the catalog signed, with its commit.
        assert_eq!(
            *h.provenance.asked.lock(),
            vec![(digest_ref('b'), test_support::SOURCE_REVISION.to_string())]
        );
        assert!(h.compose.pulls.lock().is_empty(), "nothing was pulled");
        assert!(h.agent.state.load().unwrap().pending.is_none());
        let status = h.agent.status();
        assert_eq!(status.phase, AgentPhase::Idle);
        assert!(status.last_error.unwrap().contains("provenance_mismatch"));

        // Once the registry holds the release workflow's build, it goes ahead.
        *h.provenance.refusal.lock() = None;
        let (response, _) = h
            .agent
            .answer(AgentRequest::Prepare(request("1.5.0")))
            .await;
        assert!(
            matches!(response, AgentResponse::Prepared(_)),
            "{response:?}"
        );
        assert_eq!(*h.compose.pulls.lock(), vec![digest_ref('b')]);
    }

    #[tokio::test]
    async fn every_request_answers_over_the_same_entry_point() {
        let h = harness();
        let (response, activate) = h.agent.answer(AgentRequest::Status).await;
        assert!(activate.is_none());
        assert!(
            matches!(response, AgentResponse::Status(ref status) if status.phase == AgentPhase::Idle)
        );
        let (response, activate) = h
            .agent
            .answer(AgentRequest::Prepare(request("1.5.0")))
            .await;
        assert!(activate.is_none(), "prepare never switches");
        let AgentResponse::Prepared(prepared) = response else {
            panic!("{response:?}");
        };
        let attempt = AttemptRef {
            attempt_id: prepared.attempt_id.clone(),
        };
        let (response, activate) = h
            .agent
            .answer(AgentRequest::Activate(attempt.clone()))
            .await;
        assert_eq!(response, AgentResponse::Activating(attempt.clone()));
        assert_eq!(activate.as_deref(), Some(prepared.attempt_id.as_str()));
        let (response, _) = h.agent.answer(AgentRequest::Cancel(attempt)).await;
        assert!(matches!(response, AgentResponse::Refused { .. }));
    }

    #[tokio::test(start_paused = true)]
    async fn multi_tenant_blocks_host_updates_by_default() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(".env"),
            "COGNIA_INSTANCE=acme-bj-01\nCOGNIA_SERVER_IMAGE=ghcr.io/x/cognia-server:latest-full\n",
        )
        .unwrap();
        let compose = Arc::new(FakeCompose::new(tmp.path()));
        let agent = HostUpdateAgent::with_isolation_policy(
            compose.clone(),
            Arc::new(worker()),
            Arc::new(FakeProvenance::default()),
            Some(test_support::root()),
            StateFile::new(tmp.path().join("state")),
            Timing::default(),
            Arc::new(|| BASE_MS),
            Some(MULTI_TENANT_ISOLATION_FLOOR.into()),
            true,
        );
        let err = agent.prepare_coded(&request("1.5.0")).await.unwrap_err();
        assert_eq!(err.code, Some("host_updates_disabled_in_multi_tenant"));
        assert!(compose.pulls.lock().is_empty());
    }

    /// Updates from `from`, has the new version refused, and answers how the
    /// rollback under `floor` ended.
    async fn roll_back_from(from: &str, floor: Option<&str>) -> (Harness, UpdateOutcome) {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(".env"),
            "COGNIA_INSTANCE=acme-bj-01\nCOGNIA_SERVER_IMAGE=ghcr.io/x/cognia-server:latest-full\n",
        )
        .unwrap();
        let compose = Arc::new(FakeCompose::new(tmp.path()));
        let worker = Arc::new(worker());
        let provenance = Arc::new(FakeProvenance::default());
        let start = tokio::time::Instant::now();
        let agent = HostUpdateAgent::with_isolation_policy(
            compose.clone(),
            worker.clone(),
            provenance.clone(),
            Some(test_support::root()),
            StateFile::new(tmp.path().join("state")),
            Timing {
                trial_window: Duration::from_secs(600),
                settle: Duration::from_secs(30),
                poll: Duration::from_secs(5),
            },
            Arc::new(move || BASE_MS + start.elapsed().as_millis() as i64),
            floor.map(str::to_owned),
            false,
        );
        let mut req = request("1.5.0");
        req.current_version = from.into();
        let prepared = agent.prepare_update(&req).await.unwrap();
        *compose.readiness.lock() = vec![Readiness::Refused("brain_refused".into())];
        *compose.old_readiness.lock() = Some(Readiness::Ready);
        agent.claim_activation(&prepared.attempt_id).unwrap();
        let outcome = agent.activate().await.unwrap();
        let harness = Harness {
            tmp,
            compose,
            worker,
            provenance,
            agent,
        };
        (harness, outcome)
    }

    #[tokio::test(start_paused = true)]
    async fn a_rollback_at_or_above_the_isolation_floor_goes_ahead() {
        for (from, floor) in [
            ("1.4.0", Some(MULTI_TENANT_ISOLATION_FLOOR)),
            ("0.1.0", Some(MULTI_TENANT_ISOLATION_FLOOR)),
            ("1.4.0", Some("v1.4.0")),
            ("dev-build", None),
        ] {
            let (h, outcome) = roll_back_from(from, floor).await;
            assert_eq!(outcome.result, UpdateResult::RolledBack, "{from} {floor:?}");
            assert_eq!(*h.compose.running.lock(), digest_ref('a'));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_rollback_below_the_isolation_floor_or_to_an_unreadable_version_is_refused() {
        for (from, floor, why) in [
            ("1.4.0", "1.4.5", "below minimum isolation version 1.4.5"),
            (
                "0.1.0-beta.1",
                MULTI_TENANT_ISOLATION_FLOOR,
                "below minimum",
            ),
            (
                "dev-build",
                MULTI_TENANT_ISOLATION_FLOOR,
                "cannot verify version",
            ),
            ("1.4.0", "newest", "cannot verify version"),
        ] {
            let (h, outcome) = roll_back_from(from, Some(floor)).await;
            assert_eq!(outcome.result, UpdateResult::RollbackFailed, "{from}");
            let reason = outcome.reason.as_deref().unwrap();
            assert!(
                reason.contains("rollback_below_isolation_floor"),
                "{reason}"
            );
            assert!(reason.contains(why), "{reason}");
            // The old image was not started again, and the refusal is on record.
            assert_eq!(*h.compose.recreates.lock(), vec![Some(digest_ref('b'))]);
            let state = h.agent.state.load().unwrap();
            assert_eq!(
                state.last_outcome.unwrap().result,
                UpdateResult::RollbackFailed
            );
            assert!(state.pending.unwrap().rollback_error.is_some());
        }
    }

    #[test]
    fn versions_are_compared_in_semver_order() {
        for (candidate, floor, meets) in [
            ("0.1.0", "0.1.0", true),
            ("v0.1.0", " 0.1.0 ", true),
            ("0.1.0+build.7", "0.1.0", true),
            ("0.1.0", "0.1.0+build.7", true),
            ("0.10.0", "0.9.9", true),
            ("0.1.0-beta.10", "0.1.0-beta.2", true),
            ("0.2.0-beta.1", "0.1.0", true),
            ("0.1.0-beta.1", "0.1.0", false),
            ("0.0.9", "0.1.0", false),
        ] {
            assert_eq!(
                version_meets_floor(candidate, floor),
                Ok(meets),
                "{candidate} against {floor}"
            );
        }
        for unreadable in ["", "0.1", "0.1.0.1", "0.1.0-", "latest", "not-a-version"] {
            assert!(version_meets_floor(unreadable, "0.1.0").is_err());
            assert!(version_meets_floor("0.1.0", unreadable).is_err());
        }
    }

    #[test]
    fn the_setting_can_raise_the_multi_tenant_floor_and_not_lower_it() {
        let built_in = Some(MULTI_TENANT_ISOLATION_FLOOR.to_owned());
        assert_eq!(rollback_floor(true, None), built_in);
        assert_eq!(rollback_floor(true, Some("  ")), built_in);
        assert_eq!(rollback_floor(true, Some("0.0.1")), built_in);
        assert_eq!(rollback_floor(true, Some("0.1.0-beta.1")), built_in);
        assert_eq!(
            rollback_floor(true, Some(" 0.4.0 ")).as_deref(),
            Some("0.4.0")
        );
        // Kept, so that every rollback is refused rather than let through.
        assert_eq!(
            rollback_floor(true, Some("newest")).as_deref(),
            Some("newest")
        );
        // A single-user Host has a limit only when its operator sets one.
        assert_eq!(rollback_floor(false, None), None);
        assert_eq!(
            rollback_floor(false, Some("0.0.1")).as_deref(),
            Some("0.0.1")
        );
    }
}

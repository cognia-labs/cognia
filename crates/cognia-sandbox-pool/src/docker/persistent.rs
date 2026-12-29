//! Retained workspace runtimes. Docker labels survive Host restarts; an exec
//! session owns only its process, never the shared workspace container.

use super::leases::{size_label, spec_request, LeaseAsk, WaitLog, LOCAL_PROVIDER, SIZE_LABEL};
use super::*;
use crate::capacity::Resources;
use cognia_external_agent::sandbox_receipt::{ReceiptWait, StartKind, WaitReason};
use cognia_external_agent::container_backend::{
    is_owned, OwnedContainer, RunnerExecSpec, PERSISTENT_RUNTIME_LABEL, TASK_SHELL_RUNTIME_LABEL,
};
use cognia_sandboxd::egress::{EgressConfig, VERSION as EGRESS_VERSION};
use sha2::{Digest, Sha256};

pub(super) const SOCKET: &str = "/tmp/cognia-sandboxd/control.sock";
pub(super) const RUNTIME_KEY_LABEL: &str = "cognia.runtime-key";
pub(super) const PROJECT_LABEL: &str = "cognia.project-id";

fn fault(message: impl Into<String>) -> SandboxSpawnError {
    SandboxSpawnError::fault("sandbox_persistent_runtime_failed", message.into())
}

pub(super) async fn runtime_operation<T>(
    allowlist: bool,
    timeout: Duration,
    operation: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    if allowlist {
        tokio::time::timeout(timeout, operation)
            .await
            .map_err(|_| "persistent runtime Docker operation timed out".to_string())?
    } else {
        operation.await
    }
}

/// Use a fresh all-states query under the runtime lock. Only the warm path
/// can use its running bit: a restart or egress readmission must inspect the
/// current state before deciding which capacity lease to take.
async fn discover_runtime(
    api: &dyn SandboxDockerApi,
    deployment: &str,
    key: &str,
    allowlist: bool,
) -> Result<Option<(OwnedContainer, bool)>, String> {
    let required = [
        (DEPLOYMENT_LABEL, deployment),
        (RUNTIME_KEY_LABEL, key),
        (PERSISTENT_RUNTIME_LABEL, "1"),
    ];
    let candidates = runtime_operation(
        allowlist,
        Duration::from_secs(10),
        api.list_runtime_candidates(&required),
    )
    .await?;
    let mut matching = candidates.into_iter().filter(|candidate| {
        let labels = &candidate.container.labels;
        is_owned(labels)
            && required
                .iter()
                .all(|(name, value)| labels.get(*name).map(String::as_str) == Some(*value))
    });
    let Some(candidate) = matching.next() else {
        return Ok(None);
    };
    if matching.next().is_some() {
        return Err("multiple persistent runtimes claim the same workspace configuration".into());
    }
    let running = if candidate.reported_running && !allowlist {
        true
    } else {
        runtime_operation(
            allowlist,
            Duration::from_secs(10),
            api.inspect_runtime(&candidate.container.id),
        )
        .await?
        .ok_or("runtime disappeared during acquisition")?
        .running
    };
    Ok(Some((candidate.container, running)))
}

/// What a retained runtime is for. A task shell's runtime is never an
/// agent's: releasing it removes the container, which would take an agent's
/// installed packages and running services with it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RuntimePurpose {
    Agent,
    TaskShell,
}

/// Who a runtime acquisition charges and where its capacity wait is
/// reported (ADR-0269). `prepare` is the caller's preparation slot, given
/// back while the acquisition waits.
pub(super) struct RuntimeWait<'a> {
    /// The ADR-0253 partition the runtime is charged to.
    pub owner: String,
    /// The band its wait queues in: the stamped origin of the placement
    /// that asked (ADR-0269 §4).
    pub origin: Origin,
    /// The agent whose placement reports the wait, when there is one.
    pub agent: Option<(String, Arc<dyn ExternalAgentEventSink>)>,
    pub prepare: &'a mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    /// Where its waits are recorded, for the run's receipt (ADR-0269 C8).
    pub waits: WaitLog,
    /// Ends the acquisition while nothing has been submitted for it yet.
    pub given_up: GivenUp,
}

/// Whether the caller of a start still wants it: gone once the sender says
/// `true` or is dropped. `None` is a caller that never gives up.
#[derive(Clone)]
pub(super) struct GivenUp(pub Option<tokio::sync::watch::Receiver<bool>>);

impl GivenUp {
    pub(super) async fn wait(&mut self) {
        match self.0.as_mut() {
            Some(signal) => {
                let _ = signal.wait_for(|gone| *gone).await;
            }
            None => std::future::pending().await,
        }
    }

    /// `step`, unless the caller gives up first. The step is dropped then, so
    /// it must not have submitted anything to the daemon.
    async fn or<T>(
        &mut self,
        step: impl std::future::Future<Output = T>,
    ) -> Result<T, SandboxSpawnError> {
        tokio::select! {
            biased;
            () = self.wait() => Err(SandboxSpawnError::refused(
                "sandbox_start_cancelled",
                "the start was cancelled before its runtime was created",
            )),
            done = step => Ok(done),
        }
    }
}

impl<'a> RuntimeWait<'a> {
    /// A runtime the Host acquires for itself (a snapshot fork), charged to
    /// the Host with no agent to report its wait to.
    pub(super) fn unreported(
        prepare: &'a mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Self {
        Self {
            owner: super::leases::HOST_OWNER.into(),
            origin: Origin::Derived,
            agent: None,
            prepare,
            waits: WaitLog::default(),
            given_up: GivenUp(None),
        }
    }

    fn ask(&self, request: Resources, key: &str) -> LeaseAsk {
        LeaseAsk {
            request,
            origin: self.origin,
            owner: self.owner.clone(),
            agent_id: self
                .agent
                .as_ref()
                .map_or_else(|| format!("runtime:{key}"), |(id, _)| id.clone()),
            sink: self.agent.as_ref().map(|(_, sink)| Arc::clone(sink)),
            waits: self.waits.clone(),
        }
    }
}

/// Where commands start: the folder in the admitted configuration `spec`
/// carries. `RunnerSpec::working_dir` is where the container itself starts,
/// the mount, unless a personal workspace starts deeper in it.
fn command_folder(spec: &RunnerSpec) -> Result<String, SandboxSpawnError> {
    let entries = spec
        .env
        .iter()
        .filter_map(|entry| entry.split_once('='))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    let runtime = cognia_sandboxd::env::decode_runtime_config_env(&entries).map_err(|error| {
        SandboxSpawnError::refused("sandbox_runtime_config_invalid", error.to_string())
    })?;
    Ok(runtime.map_or_else(|| spec.working_dir.clone(), |runtime| runtime.workspace_folder))
}

pub(super) fn runtime_key(
    spec: &RunnerSpec,
    environment: &EnvironmentSpec,
    purpose: RuntimePurpose,
) -> Result<String, SandboxSpawnError> {
    // Mount identity is part of compatibility: project ids alone do not
    // distinguish two checkouts, volume subpaths, or another deployment.
    // Keep every container-level setting, including injected bundle mounts,
    // in compatibility. Only per-session inputs and ownership bookkeeping are
    // excluded; adding a RunnerSpec bound must not accidentally allow reuse.
    let mut stable = spec.clone();
    // The container is booted with this folder and refuses a session that
    // names another one.
    stable.working_dir = command_folder(spec)?;
    stable.name.clear();
    stable.cmd.clear();
    stable.env.clear();
    // workspace_env remains: a lease change requires a different running instance.
    stable
        .labels
        .retain(|key, _| key == egress::POLICY_DIGEST_LABEL || key == "cognia.execution-binding");
    let identity = match purpose {
        // Unchanged since agent runtimes were introduced: a new spelling
        // would orphan every existing one.
        RuntimePurpose::Agent => format!("{}\0{stable:?}", environment.spec_digest),
        RuntimePurpose::TaskShell => {
            format!("{}\0{stable:?}\0task-shell", environment.spec_digest)
        }
    };
    Ok(sha256_hex(identity.as_bytes()))
}

/// Lowercase hex SHA-256. Persistent runtimes are matched by the keys this
/// produces, so the format must never drift: a changed spelling would orphan
/// every runtime created under the old one.
pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(super) fn exec_spec(container_id: &str, args: &[&str]) -> RunnerExecSpec {
    RunnerExecSpec {
        workspace_env: BTreeMap::new(),
        container_id: container_id.into(),
        command: std::iter::once(format!("{INJECTION_ROOT}/bin/cognia-sandboxd"))
            .chain(args.iter().map(|arg| (*arg).to_string()))
            .collect(),
        env: Vec::new(),
        working_dir: WORKSPACE_TARGET.into(),
    }
}

pub(super) async fn control(
    api: &Arc<dyn SandboxDockerApi>,
    spec: RunnerExecSpec,
) -> Result<Vec<u8>, String> {
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut running = api.exec_runtime(spec).await?;
        drop(running.stdin);
        let mut output = Vec::new();
        while let Some(event) = running.events.recv().await {
            match event {
                RunnerEvent::Stdout(bytes) if output.len() + bytes.len() <= MAX_CAPTURED_OUTPUT => {
                    output.extend(bytes)
                }
                RunnerEvent::Stdout(_) => {
                    return Err("runtime control response exceeds limit".into())
                }
                RunnerEvent::Stderr(_) => {}
                RunnerEvent::Exited { code: Some(0) } => return Ok(output),
                RunnerEvent::Exited { .. } => return Err("runtime control command failed".into()),
            }
        }
        Err("runtime control stream ended without status".into())
    })
    .await
    .map_err(|_| "runtime control timed out".to_string())?
}

/// The registry's cleanup capability is scoped to an unguessable session id.
/// An old collector cannot kill a later session or delete its shared rootfs.
pub(super) struct SessionApi {
    daemon: Arc<dyn SandboxDockerApi>,
    container_id: String,
    session: String,
    renewal: tokio::task::JoinHandle<()>,
}

impl SessionApi {
    pub(super) fn new(
        daemon: Arc<dyn SandboxDockerApi>,
        container_id: String,
        session: String,
    ) -> Self {
        let lease_daemon = daemon.clone();
        let lease_container = container_id.clone();
        let lease_session = session.clone();
        let renewal = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(20)).await;
                if let Err(error) = control(
                    &lease_daemon,
                    exec_spec(
                        &lease_container,
                        &[
                            "renew-agent",
                            "--socket",
                            SOCKET,
                            "--session",
                            &lease_session,
                        ],
                    ),
                )
                .await
                {
                    // A transient daemon failure may recover before the
                    // supervisor's 60-second lease expires. It is the server,
                    // not a surviving Docker exec pipe, that owns expiry.
                    log::warn!("persistent agent lease renewal failed: {error}");
                }
            }
        });
        Self {
            daemon,
            container_id,
            session,
            renewal,
        }
    }
}

impl Drop for SessionApi {
    fn drop(&mut self) {
        self.renewal.abort();
    }
}

#[async_trait]
impl ContainerApi for SessionApi {
    async fn run(&self, _: RunnerSpec) -> Result<RunningRunner, RunnerRunError> {
        Err(RunnerRunError::Other(
            "session handle cannot create containers".into(),
        ))
    }
    async fn pull_image(&self, _: &str, _: Option<RegistryAuth>) -> Result<(), String> {
        Err("session handle cannot pull images".into())
    }
    async fn kill(&self, id: &str) -> Result<(), String> {
        if id != self.container_id {
            return Err("session container mismatch".into());
        }
        self.renewal.abort();
        if self
            .daemon
            .inspect_runtime(id)
            .await?
            .is_none_or(|state| !state.running)
        {
            return Ok(());
        }
        control(
            &self.daemon,
            exec_spec(
                id,
                &[
                    "signal-agent",
                    "--socket",
                    SOCKET,
                    "--session",
                    &self.session,
                    "--signal",
                    "TERM",
                ],
            ),
        )
        .await
        .map(|_| ())
    }
    async fn remove(&self, id: &str) -> Result<(), String> {
        self.kill(id).await
    }
    async fn labels(&self, id: &str) -> Result<Option<BTreeMap<String, String>>, String> {
        if id != self.container_id {
            return Err("session container mismatch".into());
        }
        self.daemon.labels(id).await
    }
    async fn list_owned(&self) -> Result<Vec<OwnedContainer>, String> {
        Ok(Vec::new())
    }
}

impl DockerSandboxBackend {
    /// Start a session on the persistent runtime `spec` names. Returns the
    /// session, its cleanup and its slot on the runtime (ADR-0269), which
    /// the caller holds until the session's cleanup is confirmed, and how it
    /// started, for its receipt.
    pub(super) async fn start_persistent(
        &self,
        spec: RunnerSpec,
        auth: Option<RegistryAuth>,
        environment: &EnvironmentSpec,
        config: &ExternalAgentSpawnConfig,
        leases: OperationLeases,
        sink: Arc<dyn ExternalAgentEventSink>,
    ) -> Result<PersistentSession, SandboxSpawnError> {
        let backend = self.own.upgrade().expect("backend retained through spawn");
        let environment = environment.clone();
        let config = config.clone();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        // Dropped with this future, which ends a start that is still waiting.
        let (_wanted, given_up) = tokio::sync::watch::channel(false);
        let admission = cognia_external_agent::spawn_authority::execution_admission();
        tokio::spawn(cognia_external_agent::spawn_authority::with_execution_admission(admission, async move {
            // The owned task retains preparation and identity leases until a
            // cancelled Docker exec has settled and its session is terminated.
            let mut leases = leases;
            match backend
                .persistent_inner(
                    spec,
                    auth,
                    &environment,
                    &config,
                    sink,
                    &mut leases._prepare,
                    GivenUp(Some(given_up)),
                )
                .await
            {
                Ok(session) => {
                    let id = session.running.container_id.clone();
                    let cleanup = session.cleanup.clone();
                    let (accepted, acknowledgement) = tokio::sync::oneshot::channel();
                    let _ = sender.send(Ok((session, accepted)));
                    if acknowledgement.await.is_err() {
                        if let Err(error) = cleanup.remove(&id).await {
                            log::warn!("cancelled persistent session cleanup failed: {error}");
                        }
                    }
                }
                Err(error) => {
                    let _ = sender.send(Err(error));
                }
            }
        }));
        let (session, accepted) = receiver
            .await
            .map_err(|_| fault("runtime worker stopped"))??;
        let _ = accepted.send(());
        Ok(session)
    }

    async fn persistent_inner(
        &self,
        spec: RunnerSpec,
        auth: Option<RegistryAuth>,
        environment: &EnvironmentSpec,
        config: &ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
        prepare: &mut Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
        given_up: GivenUp,
    ) -> Result<PersistentSession, SandboxSpawnError> {
        let command_start = spec
            .cmd
            .iter()
            .position(|arg| arg == "--")
            .ok_or_else(|| fault("missing agent invocation"))?;
        let invocation = spec.cmd[command_start + 1..].to_vec();
        let workspace_env = spec.workspace_env.clone();
        let placement = config
            .sandbox
            .as_ref()
            .ok_or_else(|| fault("a persistent runtime needs its placement"))?;
        let waits = WaitLog::default();
        let mut wait = RuntimeWait {
            owner: super::leases::charge_owner(placement),
            origin: placement.origin().into(),
            agent: Some((config.id.clone(), sink)),
            prepare,
            waits: waits.clone(),
            given_up,
        };
        // A runtime serves a bounded number of sessions; one beyond it waits
        // for a session to end rather than starting a second instance. The
        // slot is keyed by runtime, so it is taken before the runtime's lock.
        let key = runtime_key(&spec, environment, RuntimePurpose::Agent)?;
        let session_ask = LeaseAsk {
            request: Resources {
                instances: 1,
                ..Resources::default()
            },
            ..wait.ask(Resources::default(), &key)
        };
        let deadline = tokio::time::Instant::now() + session_ask.origin.queue_deadline();
        let session_slot = wait
            .given_up
            .or(self.take_lease(
                &self.runtime_sessions(&key),
                LOCAL_PROVIDER,
                &session_ask,
                WaitReason::Sessions,
                deadline,
                &mut *wait.prepare,
            ))
            .await??;
        let working_dir = spec.working_dir.clone();
        let workspace_folder = command_folder(&spec)?;
        let acquired = self
            .acquire_runtime(spec, auth, environment, RuntimePurpose::Agent, wait)
            .await?;
        let container_id = acquired.container_id.clone();
        self.remember_retained_task(config, &container_id, environment)?;
        let session = sha256_hex(format!("{}:{}", config.id, default_instance_id()).as_bytes());
        let mut request = exec_spec(
            &container_id,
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
        request.working_dir = working_dir;
        request.command.extend(invocation);
        let mut runtime =
            runtime_config_with_env(environment, config.env.clone().into_iter().collect())?;
        runtime.workspace_folder = workspace_folder;
        runtime.egress = acquired.egress.clone();
        runtime.workspace_env = workspace_env.clone();
        request.workspace_env = workspace_env;
        runtime.lifecycle_phases = vec![LifecyclePhase::PostAttach];
        request.env =
            encode_runtime_config_env(&runtime).map_err(|error| fault(error.to_string()))?;
        let cleanup: Arc<dyn ContainerApi> = Arc::new(SessionApi::new(
            self.api.clone(),
            container_id.clone(),
            session,
        ));
        // A failed start may still have reached the server; signal the unique
        // session before releasing the reservation, never retry that exec.
        if acquired.egress.is_some() && !self.egress_live(&container_id) {
            return Err(SandboxSpawnError::refused(
                "sandbox_egress_unenforceable",
                "runtime egress lease ended before session start",
            ));
        }
        match runtime_operation(
            acquired.egress.is_some(),
            Duration::from_secs(10),
            self.api.exec_runtime(request),
        )
        .await
        {
            Ok(running) => Ok(PersistentSession {
                running,
                cleanup,
                slot: session_slot,
                start: acquired.start,
                wait: waits.summary(),
            }),
            Err(error) => {
                let _ = cleanup.remove(&container_id).await;
                Err(if acquired.egress.is_some() {
                    SandboxSpawnError::refused("sandbox_egress_unenforceable", error)
                } else {
                    fault(error)
                })
            }
        }
    }

    /// Find or start the retained runtime for `spec` (an `init-agent` spec
    /// whose command after `--` is dropped) and wait for its lifecycle
    /// preparation. The returned guard is the runtime's lock: a session
    /// connected while it is held cannot race a release of the container.
    ///
    /// The runtime is charged its size class while it runs (ADR-0269): one
    /// that has to be created or started again takes its lease first, waiting
    /// as `wait` says; one already running that this process does not charge
    /// (left by a previous process) is charged as it is.
    ///
    /// A caller that gives up ends the acquisition in any of its waits. Once a
    /// create or start is submitted it runs to its end: the caller answers for
    /// a runtime nobody wants any more.
    pub(super) async fn acquire_runtime(
        &self,
        mut spec: RunnerSpec,
        auth: Option<RegistryAuth>,
        environment: &EnvironmentSpec,
        purpose: RuntimePurpose,
        wait: RuntimeWait<'_>,
    ) -> Result<AcquiredRuntime, SandboxSpawnError> {
        if self.multi_tenant() {
            return Err(SandboxSpawnError::refused("execution_runtime_reuse_forbidden",
                "organization compute must end with the run lease"));
        }
        let key = runtime_key(&spec, environment, purpose)?;
        let request = spec_request(&spec);
        let ask = wait.ask(request, &key);
        let prepare = wait.prepare;
        let mut given_up = wait.given_up;
        let snapshot_mount = spec.mount.clone();
        let workspace_guard = match &snapshot_mount {
            Some(mount) => Some(Arc::new(
                given_up
                    .or(self.snapshot_workspace_lock(mount).read_owned())
                    .await?,
            )),
            None => None,
        };
        let snapshot_bundle = spec.labels.get("cognia.bundle-digest").cloned();
        let egress = spec
            .labels
            .get(egress::POLICY_DIGEST_LABEL)
            .map(|digest| EgressConfig {
                version: EGRESS_VERSION,
                policy_digest: digest.clone(),
            });
        let runtime_error = |message: String| match &egress {
            Some(_) => SandboxSpawnError::refused("sandbox_egress_unenforceable", message),
            None => fault(message),
        };
        let lock = self.stage_lock(&format!("runtime:{key}"));
        let guard = Arc::new(given_up.or(self.lock_for_preparation(lock, prepare)).await?);
        let command_start = spec
            .cmd
            .iter()
            .position(|arg| arg == "--")
            .ok_or_else(|| fault("missing agent invocation"))?;
        let mut boot = runtime_config_with_env(environment, BTreeMap::new())?;
        boot.workspace_folder = command_folder(&spec)?;
        // Created from a snapshot's image, a new runtime is a restored one.
        let restored = spec.labels.get("cognia.snapshot-fork").map(String::as_str) == Some("1");
        if restored {
            boot.lifecycle_phases = vec![LifecyclePhase::PostStart];
        }
        boot.egress = egress.clone();
        boot.workspace_env = spec.workspace_env.clone();
        // Task leases are never baked into a retained container or replayed on
        // restart. Lifecycle preparation uses only the approved project env.
        boot.lifecycle_phases
            .retain(|phase| *phase != LifecyclePhase::PostAttach);
        spec.env = encode_runtime_config_env(&boot).map_err(|error| fault(error.to_string()))?;
        spec.cmd.truncate(command_start);
        spec.cmd[0] = "serve".into();
        spec.cmd.extend([
            "--socket".into(),
            SOCKET.into(),
            "--runtime-key".into(),
            key.clone(),
            "--idle-timeout-secs".into(),
            "300".into(),
        ]);
        for port in &environment.forward_ports {
            spec.cmd
                .extend(["--forward-port".into(), port.port.to_string()]);
        }
        spec.name = format!(
            "cognia-runtime-{}-{}",
            sanitize_container_name(&self.config.deployment_id),
            &key[..32]
        );
        spec.labels.retain(|key, _| {
            key == egress::POLICY_DIGEST_LABEL
                || key == egress::POLICY_DOMAINS_LABEL
                || key == egress::TIER_LABEL
                || matches!(key.as_str(), "cognia.execution-binding" | "cognia.ephemeral-mib" | "cognia.writable-mib")
        });
        spec.labels.extend(ownership_labels(
            &key,
            &self.config.instance_id,
            &self.config.deployment_id,
        ));
        spec.labels
            .insert(PERSISTENT_RUNTIME_LABEL.into(), "1".into());
        if purpose == RuntimePurpose::TaskShell {
            spec.labels
                .insert(TASK_SHELL_RUNTIME_LABEL.into(), "1".into());
        }
        spec.labels.insert(RUNTIME_KEY_LABEL.into(), key.clone());
        spec.labels.insert(SIZE_LABEL.into(), size_label(&request));
        spec.labels
            .insert(PROJECT_LABEL.into(), environment.project_id.clone());
        spec.labels
            .insert("cognia.spec-digest".into(), environment.spec_digest.clone());
        let existing = cognia_instrument::timed(
            "sandbox.runtime.discovery",
            discover_runtime(
                self.api.as_ref(),
                &self.config.deployment_id,
                &key,
                egress.is_some(),
            ),
        )
        .await
        .map_err(&runtime_error)?;
        let (container_id, start) = if let Some((existing, running)) = existing {
            let readmit = egress.is_some() && (!running || !self.egress_live(&existing.id));
            // A stopped runtime takes its lease before it is started again. A
            // running one already uses what it would be charged, so a
            // readmission (stop, start) never waits for it.
            let lease = if !running {
                let ledger = self.local_ledger().await?;
                let deadline = tokio::time::Instant::now() + ask.origin.queue_deadline();
                Some(
                    given_up
                        .or(self.take_lease(
                            ledger,
                            LOCAL_PROVIDER,
                            &ask,
                            WaitReason::Ledger,
                            deadline,
                            prepare,
                        ))
                        .await??,
                )
            } else {
                None
            };
            if readmit {
                self.drain_egress(&existing.id).await?;
                if running {
                    runtime_operation(true, CLEANUP_TIMEOUT, self.api.stop_runtime(&existing.id))
                        .await
                        .map_err(&runtime_error)?;
                }
            }
            if !running || readmit {
                runtime_operation(
                    egress.is_some(),
                    CLEANUP_TIMEOUT,
                    self.api.start_runtime(&existing.id),
                )
                .await
                .map_err(&runtime_error)?;
            }
            // Running now: charged with the lease it took, or — left running by
            // a previous process, or seen stopped by the watcher while it was
            // being readmitted — charged as it is.
            if lease.is_some() || self.local_ledger().await.is_ok() {
                self.charge_runtime_running(&existing.id, request, lease);
            }
            self.ensure_egress(&existing.id, &spec).await?;
            // A runtime that was started (again) kept its files, not its
            // processes.
            let start = if running && !readmit {
                StartKind::WarmRuntime
            } else {
                StartKind::ResumedRuntime
            };
            (existing.id, start)
        } else {
            let ledger = self.local_ledger().await?;
            let deadline = tokio::time::Instant::now() + ask.origin.queue_deadline();
            let lease = given_up
                .or(self.take_lease(
                    ledger,
                    LOCAL_PROVIDER,
                    &ask,
                    WaitReason::Ledger,
                    deadline,
                    prepare,
                ))
                .await??;
            let mut running = self
                .start_inner(
                    spec,
                    auth,
                    OperationLeases {
                        _stage: Some(guard.clone()),
                        _workspace: workspace_guard.clone(),
                        // A create that fails keeps the lease until its
                        // cleanup has removed what it left.
                        _capacity: Some(lease.clone()),
                        ..OperationLeases::default()
                    },
                )
                .await
                .map_err(|failure| match failure {
                    RunFailure::Pull(error) | RunFailure::Start(error) => fault(error),
                    RunFailure::Timeout => fault("runtime start timed out"),
                    RunFailure::Egress(error) => error,
                })?;
            let container_id = running.container_id.clone();
            self.charge_runtime_running(&container_id, request, Some(lease));
            // Docker retains the rootfs after serve exits on idle. Only its
            // attach stream is drained here; no agent collector owns deletion.
            tokio::spawn(async move {
                while let Some(event) = running.events.recv().await {
                    if matches!(event, RunnerEvent::Exited { .. }) {
                        break;
                    }
                }
            });
            let start = if restored {
                StartKind::RestoredSnapshot
            } else {
                StartKind::New
            };
            (container_id, start)
        };
        let mut readiness = cognia_instrument::guard("sandbox.runtime.ready");
        readiness.fail();
        let deadline = tokio::time::Instant::now()
            + Duration::from_millis(boot.lifecycle_timeout_ms.saturating_mul(4) + 30_000);
        loop {
            if egress.is_some() && !self.egress_live(&container_id) {
                return Err(runtime_error(
                    "runtime egress lease ended before readiness".into(),
                ));
            }
            if let Ok(body) = control(
                &self.api,
                exec_spec(&container_id, &["health", "--socket", SOCKET]),
            )
            .await
            {
                if serde_json::from_slice::<Value>(&body)
                    .ok()
                    .is_some_and(|state| runtime_ready(&state, &key))
                {
                    break;
                }
            }
            if runtime_operation(
                egress.is_some(),
                Duration::from_secs(10),
                self.api.inspect_runtime(&container_id),
            )
            .await
            .map_err(&runtime_error)?
            .is_none_or(|state| !state.running)
            {
                let _ = self.drain_egress(&container_id).await;
                return Err(runtime_error(
                    "persistent runtime exited before lifecycle preparation completed".into(),
                ));
            }
            if tokio::time::Instant::now() >= deadline {
                let _ = self.drain_egress(&container_id).await;
                if egress.is_some() {
                    let _ = runtime_operation(
                        true,
                        CLEANUP_TIMEOUT,
                        self.api.stop_runtime(&container_id),
                    )
                    .await;
                }
                return Err(runtime_error(
                    "persistent runtime readiness timed out".into(),
                ));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        readiness.set_ok(true);
        drop(readiness);
        if let Some(mount) = &snapshot_mount {
            self.remember_snapshot_runtime(
                &container_id,
                &key,
                environment,
                mount,
                snapshot_bundle.as_deref().unwrap_or(""),
            )?;
        }
        Ok(AcquiredRuntime {
            container_id,
            egress,
            start,
            _guard: guard,
            _workspace_guard: workspace_guard,
        })
    }
}

/// A session started on a retained runtime: its process, the cleanup that
/// ends the session (never the runtime), the runtime's session slot it holds,
/// and what its receipt says of how it started.
pub(super) struct PersistentSession {
    pub running: RunningRunner,
    pub cleanup: Arc<dyn ContainerApi>,
    pub slot: Lease,
    pub start: StartKind,
    pub wait: Option<ReceiptWait>,
}

/// A retained runtime that is up and prepared, held under its lock.
pub(super) struct AcquiredRuntime {
    pub container_id: String,
    pub egress: Option<EgressConfig>,
    /// How the acquisition found it: running already, stopped and started
    /// again, or created.
    pub start: StartKind,
    pub _guard: Arc<tokio::sync::OwnedMutexGuard<()>>,
    pub _workspace_guard: Option<Arc<tokio::sync::OwnedRwLockReadGuard<()>>>,
}

pub(super) fn runtime_ready(state: &Value, expected_key: &str) -> bool {
    state["ready"] == true && state["runtimeKey"].as_str() == Some(expected_key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn discovery_checks_scope_stopped_claims_and_allowlist_state() {
        use cognia_external_agent::container_backend::test_support::FakeContainerApi;
        let api = FakeContainerApi::new();
        let mut labels = ownership_labels("agent", "instance", "deployment");
        labels.insert(RUNTIME_KEY_LABEL.into(), "key".into());
        labels.insert(PERSISTENT_RUNTIME_LABEL.into(), "1".into());
        // The fake returns every owned container even with filter hints.
        for (label, other) in [
            (DEPLOYMENT_LABEL, "another"),
            (RUNTIME_KEY_LABEL, "another"),
            (PERSISTENT_RUNTIME_LABEL, "0"),
        ] {
            let mut other_labels = labels.clone();
            other_labels.insert(label.into(), other.into());
            api.labels_by_container
                .lock()
                .insert(label.into(), other_labels);
        }
        let discover = |allowlist| discover_runtime(api.as_ref(), "deployment", "key", allowlist);
        assert!(discover(false).await.unwrap().is_none());
        api.labels_by_container
            .lock()
            .insert("first".into(), labels.clone());
        let (found, running) = discover(true).await.unwrap().unwrap();
        assert_eq!(found.id, "first");
        assert!(running);
        assert_eq!(*api.runtime_inspections.lock(), ["first"]);
        api.stopped_runtimes.lock().insert("first".into());
        assert!(!discover(false).await.unwrap().unwrap().1);
        assert_eq!(*api.runtime_inspections.lock(), ["first", "first"]);
        api.labels_by_container
            .lock()
            .insert("second".into(), labels);
        assert!(discover(false)
            .await
            .unwrap_err()
            .contains("multiple persistent"));
    }

    /// A running persistent fixture with the given deployment and key. Read
    /// only unless its exact id is supplied for the two-exec latency proxy.
    /// The proxy measures Docker transport, not sandboxd or agent startup.
    #[cfg(feature = "docker")]
    #[tokio::test]
    #[ignore = "requires an isolated Docker runtime fixture and DOCKER_HOST"]
    async fn real_engine_filtered_runtime_discovery() {
        use cognia_external_agent::container_backend::bollard_api::BollardContainerApi;
        let api: Arc<dyn SandboxDockerApi> = BollardContainerApi::connect().unwrap();
        let deployment = std::env::var("COGNIA_TEST_RUNTIME_DEPLOYMENT").unwrap();
        let key = std::env::var("COGNIA_TEST_RUNTIME_KEY").unwrap();
        let exec_id = std::env::var("COGNIA_TEST_RUNTIME_EXEC_CONTAINER").ok();
        let required = [
            (DEPLOYMENT_LABEL, deployment.as_str()),
            (RUNTIME_KEY_LABEL, key.as_str()),
            (PERSISTENT_RUNTIME_LABEL, "1"),
        ];
        let candidates = api.list_runtime_candidates(&required).await.unwrap();
        assert_eq!(candidates.len(), 1, "daemon filter must narrow the query");
        let expected = &candidates[0];
        assert!(expected.reported_running);
        if let Ok(other_key) = std::env::var("COGNIA_TEST_RUNTIME_DUPLICATE_KEY") {
            // A second key shared by a running container and a stopped one.
            assert!(
                discover_runtime(api.as_ref(), &deployment, &other_key, false)
                    .await
                    .unwrap_err()
                    .contains("multiple persistent")
            );
        }
        let owned = api.list_owned().await.unwrap().len();
        println!("discovery owned={owned} warmup_pairs=4 measured_pairs=40");
        println!("two_exec_proxy={}", exec_id.is_some());
        // Alternate which path runs first and keep the same pooled connection.
        for pair in 0..44 {
            let mut elapsed = [0; 2];
            for method in [pair % 2, 1 - pair % 2] {
                let start = std::time::Instant::now();
                let (container, running) = if method == 0 {
                    let mut matches = api.list_owned().await.unwrap().into_iter().filter(|item| {
                        required.iter().all(|(label, value)| {
                            item.labels.get(*label).map(String::as_str) == Some(*value)
                        })
                    });
                    let item = matches.next().unwrap();
                    assert!(matches.next().is_none());
                    let state = api.inspect_runtime(&item.id).await.unwrap().unwrap();
                    (item, state.running)
                } else {
                    discover_runtime(api.as_ref(), &deployment, &key, false)
                        .await
                        .unwrap()
                        .unwrap()
                };
                elapsed[method] = start.elapsed().as_nanos();
                assert_eq!(container, expected.container);
                assert!(running);
                if let Some(id) = &exec_id {
                    assert_eq!(id, &container.id);
                    let mut probe = exec_spec(id, &[]);
                    probe.working_dir = "/".into();
                    probe.command = vec![
                        "/bin/sh".into(),
                        "-c".into(),
                        "kill -0 1 && printf '%s' \"$COGNIA_TEST_RUNTIME_KEY\"".into(),
                    ];
                    assert_eq!(control(&api, probe).await.unwrap(), key.as_bytes());
                    let mut echo = exec_spec(id, &[]);
                    echo.working_dir = "/".into();
                    echo.command = vec!["/bin/echo".into(), "ok".into()];
                    assert_eq!(control(&api, echo).await.unwrap(), b"ok\n");
                    elapsed[method] = start.elapsed().as_nanos();
                }
            }
            println!(
                "discovery pair={pair} before_ns={} after_ns={}",
                elapsed[0], elapsed[1]
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn allowlist_runtime_operations_have_a_setup_deadline() {
        let result = runtime_operation(
            true,
            Duration::from_secs(10),
            std::future::pending::<Result<(), String>>(),
        )
        .await;
        assert_eq!(
            result.unwrap_err(),
            "persistent runtime Docker operation timed out"
        );
        let ordinary = runtime_operation(false, Duration::from_secs(1), async {
            tokio::time::sleep(Duration::from_secs(2)).await;
            Ok(())
        })
        .await;
        assert!(ordinary.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn session_lease_renewal_stops_when_its_owner_is_dropped() {
        use cognia_external_agent::container_backend::test_support::FakeContainerApi;
        let api = FakeContainerApi::new();
        let owner = SessionApi::new(api.clone(), "container".into(), "unique-session".into());
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(20)).await;
        tokio::task::yield_now().await;
        assert_eq!(api.runtime_execs.lock().len(), 1);
        assert!(api.runtime_execs.lock()[0]
            .command
            .windows(2)
            .any(|args| args == ["--session", "unique-session"]));
        drop(owner);
        tokio::time::advance(Duration::from_secs(120)).await;
        tokio::task::yield_now().await;
        assert_eq!(api.runtime_execs.lock().len(), 1);
    }

    #[tokio::test]
    async fn p4_compatibility_includes_binding_and_container_bounds_but_not_agent_credentials() {
        use crate::docker::tests::{admitted, command, report, spawn_config, spec, Harness};
        let environment = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(environment.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("compatibility", "kiro-cli", &[], &environment))
            .await
            .unwrap();
        let original = harness
            .api
            .specs
            .lock()
            .iter()
            .find(|spec| spec.cmd.first().is_some_and(|arg| arg == "init-agent"))
            .unwrap()
            .clone();
        let expected = runtime_key(&original, &environment, RuntimePurpose::Agent).unwrap();
        let mut tenant = original.clone();
        tenant.labels.insert("cognia.execution-binding".into(), "actor-a/task".into());
        let actor_a = runtime_key(&tenant, &environment, RuntimePurpose::Agent).unwrap();
        tenant.labels.insert("cognia.execution-binding".into(), "actor-b/task".into());
        assert_ne!(runtime_key(&tenant, &environment, RuntimePurpose::Agent).unwrap(), actor_a);
        assert_ne!(expected, actor_a);
        let mut changed = original.clone();
        changed.extra_mounts[0].volume.push_str("-new-bundle");
        assert_ne!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            expected
        );
        changed = original.clone();
        changed.read_only_rootfs = !changed.read_only_rootfs;
        assert_ne!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            expected
        );
        changed = original.clone();
        changed.tmpfs.push("/new:rw".into());
        assert_ne!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            expected
        );
        changed = original.clone();
        changed.user = Some("1234".into());
        assert_ne!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            expected
        );
        changed = original;
        changed.name = "different-agent".into();
        changed.env.push("TOKEN=fresh".into());
        changed.cmd.push("another-agent-option".into());
        changed.labels.clear();
        assert_eq!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            expected
        );
        changed
            .labels
            .insert(egress::POLICY_DIGEST_LABEL.into(), "policy-one".into());
        let policy_one = runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap();
        assert_ne!(policy_one, expected);
        changed
            .labels
            .insert(egress::POLICY_DIGEST_LABEL.into(), "policy-two".into());
        assert_ne!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            policy_one
        );
        changed
            .labels
            .insert(egress::POLICY_DIGEST_LABEL.into(), "policy-one".into());
        changed
            .labels
            .insert("cognia.egress-generation".into(), "another-boot".into());
        changed.env.push("HTTP_PROXY=http://127.0.0.1:45678".into());
        assert_eq!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            policy_one
        );
        changed.labels.clear();
        let without_lease = changed.clone();
        changed.workspace_env.insert("PORT".into(), "41000".into());
        assert_ne!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            expected
        );
        let lease_key = runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap();
        changed.workspace_env.insert("PORT".into(), "42000".into());
        assert_ne!(
            runtime_key(&changed, &environment, RuntimePurpose::Agent).unwrap(),
            lease_key
        );
        let first = tokio::time::timeout(
            Duration::from_secs(5),
            harness.backend.acquire_runtime(
                changed.clone(),
                None,
                &environment,
                RuntimePurpose::Agent,
                RuntimeWait::unreported(&mut None),
            ),
        )
        .await
        .expect("first runtime acquisition must complete")
        .unwrap();
        let first_id = first.container_id.clone();
        drop(first);
        let reused = tokio::time::timeout(
            Duration::from_secs(5),
            harness.backend.acquire_runtime(
                changed.clone(),
                None,
                &environment,
                RuntimePurpose::Agent,
                RuntimeWait::unreported(&mut None),
            ),
        )
        .await
        .expect("matching runtime acquisition must complete")
        .unwrap();
        assert_eq!(first_id, reused.container_id);
        drop(reused);
        changed.workspace_env.insert("PORT".into(), "43000".into());
        let replaced = tokio::time::timeout(
            Duration::from_secs(5),
            harness.backend.acquire_runtime(
                changed.clone(),
                None,
                &environment,
                RuntimePurpose::Agent,
                RuntimeWait::unreported(&mut None),
            ),
        )
        .await
        .expect("changed-lease runtime acquisition must complete")
        .unwrap();
        assert_ne!(
            first_id, replaced.container_id,
            "a runtime booted with different ports cannot be reused"
        );
        drop(replaced);
        changed = without_lease;
        // A task shell never resolves to an agent's runtime for the same spec.
        assert_ne!(
            runtime_key(&changed, &environment, RuntimePurpose::TaskShell).unwrap(),
            expected
        );
        harness.backend.kill_all().await.unwrap();
    }

    /// The spelling persistent runtimes are matched by (see `sha256_hex`).
    #[test]
    fn runtime_keys_are_lowercase_sha256_hex() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[tokio::test]
    async fn a_persistent_environment_starts_every_command_in_its_declared_folder() {
        use crate::docker::tests::{
            admitted, command, decode_agent_environment, report, spawn_config, spec, Harness,
        };
        let mut keys = Vec::new();
        for folder in [None, Some("/workspace/app")] {
            let mut environment = spec(EgressTier::Off, None);
            environment.lifecycle = SandboxLifecycleKind::Persistent;
            environment.workspace_folder = folder.map(str::to_string);
            let harness = Harness::new(
                admitted(environment.clone(), IsolationTier::Container),
                report(vec![command("kiro-cli", None)], Vec::new()),
                0,
            );
            for agent in ["first", "second"] {
                harness
                    .spawn(spawn_config(agent, "kiro-cli", &[], &environment))
                    .await
                    .unwrap();
            }
            let boots: Vec<_> = harness
                .specs()
                .into_iter()
                .filter(|spec| spec.cmd.first().is_some_and(|arg| arg == "serve"))
                .collect();
            assert_eq!(boots.len(), 1, "the second agent reuses the runtime");
            // The supervisor refuses a session whose folder is not the one it
            // was booted with, and starts in the mount, which always exists.
            assert_eq!(boots[0].working_dir, WORKSPACE_TARGET);
            let expected = folder.unwrap_or(WORKSPACE_TARGET);
            assert_eq!(
                decode_agent_environment(&boots[0].env).workspace_folder,
                expected
            );
            let attached: Vec<_> = harness
                .api
                .runtime_execs
                .lock()
                .iter()
                .filter(|exec| exec.command.get(1).is_some_and(|arg| arg == "connect-agent"))
                .map(|exec| decode_agent_environment(&exec.env).workspace_folder)
                .collect();
            assert_eq!(attached, [expected, expected]);
            keys.push(boots[0].labels[RUNTIME_KEY_LABEL].clone());
            harness.backend.kill_all().await.unwrap();
        }
        assert_ne!(keys[0], keys[1], "one folder never reuses the other's runtime");
    }

    #[test]
    fn readiness_is_bound_to_the_expected_runtime_configuration() {
        assert!(runtime_ready(
            &serde_json::json!({"ready":true,"runtimeKey":"expected"}),
            "expected"
        ));
        assert!(!runtime_ready(
            &serde_json::json!({"ready":true,"runtimeKey":"stale"}),
            "expected"
        ));
        assert!(!runtime_ready(
            &serde_json::json!({"ready":true}),
            "expected"
        ));
    }

    #[tokio::test]
    async fn allowlist_context_survives_persistent_sessions_and_host_restart() {
        use crate::docker::tests::{
            admitted, command, config, decode_agent_environment, report, spawn_config, spec,
            Harness,
        };
        use cognia_external_agent::exec_backend::EmitterEventSink;
        let mut environment = spec(EgressTier::Allowlist, None);
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        environment.egress.approved_domains = vec!["registry.npmjs.org".into()];
        let harness = Harness::new(
            admitted(environment.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        harness
            .spawn(spawn_config("before", "kiro-cli", &[], &environment))
            .await
            .unwrap();
        let id = harness.backend.get_info("before").await.unwrap()["containerId"]
            .as_str()
            .unwrap()
            .to_string();
        let boot = harness
            .api
            .specs
            .lock()
            .iter()
            .find(|s| s.cmd[0] == "serve")
            .unwrap()
            .clone();
        assert_eq!(boot.network_mode, "none");
        assert!(boot.cmd.iter().any(|arg| arg == "--require-egress-v1"));
        let expected = decode_agent_environment(&boot.env).egress.unwrap();
        assert_eq!(
            expected.policy_digest,
            boot.labels[egress::POLICY_DIGEST_LABEL]
        );
        let connect = harness
            .api
            .runtime_execs
            .lock()
            .iter()
            .find(|s| s.command.get(1).map(String::as_str) == Some("connect-agent"))
            .unwrap()
            .clone();
        assert_eq!(
            decode_agent_environment(&connect.env).egress,
            Some(expected.clone())
        );
        let generation = |exec: &RunnerExecSpec| {
            exec.command
                .windows(2)
                .find(|pair| pair[0] == "--generation")
                .unwrap()[1]
                .clone()
        };
        let first = generation(
            harness
                .api
                .runtime_execs
                .lock()
                .iter()
                .find(|s| s.command.get(1).map(String::as_str) == Some("bridge-egress"))
                .unwrap(),
        );
        harness.backend.kill_all().await.unwrap();
        harness.backend.drain_egress(&id).await.unwrap();
        let mut next_config = config();
        next_config.instance_id = "next-egress-host".into();
        let next =
            DockerSandboxBackend::new(harness.api.clone(), harness.admission.clone(), next_config);
        next.reap_orphans().await.unwrap();
        next.spawn_sandboxed(
            spawn_config("after", "kiro-cli", &[], &environment),
            EmitterEventSink::new(
                cognia_external_agent::exec_backend::test_support::RecordingAgentEmitter::new(),
            ),
        )
        .await
        .unwrap();
        assert_eq!(next.get_info("after").await.unwrap()["containerId"], id);
        let execs = harness.api.runtime_execs.lock().clone();
        let bridges: Vec<_> = execs
            .iter()
            .filter(|s| s.command.get(1).map(String::as_str) == Some("bridge-egress"))
            .collect();
        assert_eq!(bridges.len(), 2);
        assert_ne!(generation(bridges[1]), first);
        let connect = execs
            .iter()
            .rev()
            .find(|s| s.command.get(1).map(String::as_str) == Some("connect-agent"))
            .unwrap();
        assert_eq!(
            decode_agent_environment(&connect.env).egress,
            Some(expected)
        );
        next.kill_all().await.unwrap();
        next.drain_egress(&id).await.unwrap();
    }

    #[test]
    fn control_commands_use_fixed_socket_and_no_shell() {
        let request = exec_spec(
            "container",
            &[
                "signal-agent",
                "--socket",
                SOCKET,
                "--session",
                "session",
                "--signal",
                "TERM",
            ],
        );
        assert_eq!(request.command[0], "/cognia/bin/cognia-sandboxd");
        assert!(request.env.is_empty());
        assert_eq!(request.working_dir, "/workspace");
    }
}

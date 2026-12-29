//! Host task shells (ADR-0224). On an always-on Host nothing a task runs
//! may run on the Host itself, so a built-in turn's `sandbox_bash`, `edit`
//! and `write` commands each run in a retained runtime of the task's
//! environment: as the environment's user, under its isolation tier, in the
//! task workspace, which the runtime reaches by the same path the Host uses.
//!
//! The runtime is keyed apart from any agent's ([`RuntimePurpose::TaskShell`])
//! because a released task removes it, and an orphan sweep removes one a
//! previous process left behind.

use super::persistent::{
    exec_spec, sha256_hex, AcquiredRuntime, GivenUp, RuntimePurpose, RuntimeWait, SessionApi,
    SOCKET,
};
use super::*;
use crate::runtime::{TaskShellRequest, TaskShellResult, TASK_SHELL_OUTPUT_LIMIT};
use cognia_external_agent::container_backend::{
    is_owned, PERSISTENT_RUNTIME_LABEL, TASK_SHELL_RUNTIME_LABEL,
};
use std::path::Component;

/// The longest a single tool command may run.
pub(super) const MAX_TIMEOUT_MS: u64 = 60 * 60 * 1000;
/// Bytes a command's stdin may carry (a `write` of a large file).
pub(super) const MAX_STDIN_BYTES: usize = 32 * 1024 * 1024;
/// How long a command signalled on timeout gets to report its status.
const KILL_GRACE: Duration = Duration::from_secs(5);
/// Runtimes one release may name.
pub(super) const MAX_RELEASE: usize = 64;

fn refused(code: &'static str, message: impl Into<String>) -> SandboxSpawnError {
    SandboxSpawnError::refused(code, message.into())
}

fn fault(message: impl Into<String>) -> SandboxSpawnError {
    SandboxSpawnError::fault("sandbox_task_shell_failed", message.into())
}

/// An absolute path of plain components, short enough for the supervisor.
fn plain_absolute(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 4096
        && !path.contains('\0')
        && Path::new(path)
            .components()
            .all(|part| matches!(part, Component::RootDir | Component::Normal(_)))
}

fn env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|first| first == b'_' || first.is_ascii_alphabetic())
        && bytes.all(|byte| byte == b'_' || byte.is_ascii_alphanumeric())
}

/// Refuse a request the supervisor would refuse, before preparing anything.
/// The wall-clock deadline that keeps a command within `max_cpu_ms` of CPU
/// time. The runtime's CPU quota is `cpu_millis` millicores, so in `wall` ms
/// it burns at most `wall × cpu_millis / 1000` ms of CPU: a budget is
/// enforced as `max_cpu_ms × 1000 / cpu_millis` of wall-clock time, or the
/// request's own timeout when that is shorter. A runtime without a CPU quota
/// cannot bound CPU time, so a command with a budget is refused.
fn cpu_bounded_timeout(
    timeout_ms: u64,
    max_cpu_ms: Option<u64>,
    cpu_millis: u32,
) -> Result<u64, SandboxSpawnError> {
    let Some(budget) = max_cpu_ms.filter(|budget| *budget > 0) else {
        return Ok(timeout_ms);
    };
    if cpu_millis == 0 {
        return Err(refused(
            "sandbox_task_shell_cpu_unattested",
            "the runtime environment's size class sets no CPU quota, so a CPU-time budget cannot be enforced",
        ));
    }
    let wall = budget.saturating_mul(1000) / u64::from(cpu_millis);
    Ok(timeout_ms.min(wall.max(1)))
}

pub(super) fn validate(request: &TaskShellRequest) -> Result<(), SandboxSpawnError> {
    let invalid = |message: &str| refused("sandbox_task_shell_invalid", message);
    if request.owner.is_empty()
        || request.owner.len() > 256
        || request.owner.chars().any(char::is_control)
    {
        return Err(invalid("a task shell needs its owner"));
    }
    for root in [&request.workspace_root, &request.workspace_path] {
        if !plain_absolute(root) || root == "/" {
            return Err(invalid("the workspace must be an absolute path"));
        }
    }
    if !plain_absolute(&request.cwd)
        || !Path::new(&request.cwd).starts_with(Path::new(&request.workspace_path))
    {
        return Err(invalid("the command must start inside its workspace"));
    }
    if request.argv.is_empty()
        || request.argv.len() > 256
        || request.argv[0].is_empty()
        || request
            .argv
            .iter()
            .any(|arg| arg.contains('\0') || arg.len() > 32 * 1024)
    {
        return Err(invalid("invalid command"));
    }
    if request.env.len() > 256
        || request
            .env
            .iter()
            .any(|(name, value)| !env_name(name) || value.contains('\0'))
    {
        return Err(invalid("invalid command environment"));
    }
    if !(1..=MAX_TIMEOUT_MS).contains(&request.timeout_ms) {
        return Err(invalid("the timeout must be between 1 ms and one hour"));
    }
    if request
        .stdin
        .as_ref()
        .is_some_and(|stdin| stdin.len() > MAX_STDIN_BYTES)
    {
        return Err(invalid("the command input is too large"));
    }
    Ok(())
}

/// One output stream, kept up to [`TASK_SHELL_OUTPUT_LIMIT`] bytes.
#[derive(Default)]
struct Capture {
    bytes: Vec<u8>,
    truncated: bool,
}

impl Capture {
    fn push(&mut self, chunk: Vec<u8>) {
        let room = TASK_SHELL_OUTPUT_LIMIT.saturating_sub(self.bytes.len());
        if chunk.len() > room {
            self.truncated = true;
        }
        self.bytes
            .extend_from_slice(&chunk[..chunk.len().min(room)]);
    }

    fn text(self) -> (String, bool) {
        (
            String::from_utf8_lossy(&self.bytes).into_owned(),
            self.truncated,
        )
    }
}

/// A runtime's `health` says no session or port connection is live.
fn idle(health: &Value) -> bool {
    health["activeConnections"].as_u64() == Some(0)
}

fn cancelled() -> SandboxSpawnError {
    refused("sandbox_task_shell_cancelled", "task shell was cancelled")
}

/// A runtime created for a command that has not reported it yet. No release
/// can name one its caller never learned of, so it is released here unless the
/// command keeps it.
struct UnreportedRuntime {
    backend: Arc<DockerSandboxBackend>,
    container_id: Option<String>,
}

impl UnreportedRuntime {
    fn new(backend: Arc<DockerSandboxBackend>, acquired: &AcquiredRuntime) -> Self {
        let created = matches!(acquired.start, StartKind::New | StartKind::RestoredSnapshot);
        Self {
            backend,
            container_id: created.then(|| acquired.container_id.clone()),
        }
    }

    fn keep(mut self) {
        self.container_id = None;
    }
}

impl Drop for UnreportedRuntime {
    fn drop(&mut self) {
        let Some(id) = self.container_id.take() else {
            return;
        };
        let backend = Arc::clone(&self.backend);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                if let Err(error) = backend.release_task_shell(&[id]).await {
                    log::warn!("unused task shell runtime not released: {}", error.message);
                }
            });
        }
    }
}

/// What a command runs in, and the limits it was admitted with.
struct CommandRuntime {
    acquired: AcquiredRuntime,
    unreported: UnreportedRuntime,
    environment: EnvironmentSpec,
    workspace_env: BTreeMap<String, String>,
    tier: String,
    size_class: cognia_environment::catalog::SizeClass,
    timeout_ms: u64,
}

/// Cleans up an operation's cancel entry and kills the remote supervisor
/// session if the `exec_task_shell_inner` future is dropped mid-flight (X8).
struct TaskShellCancelGuard {
    backend: Arc<DockerSandboxBackend>,
    operation_id: Option<(String, u64)>,
    /// Kept for the length of the command, so the channel closes only when the
    /// caller is gone.
    _cancel: tokio::sync::watch::Sender<bool>,
    active_session: Option<(Arc<SessionApi>, String)>,
}

impl TaskShellCancelGuard {
    fn arm_session(&mut self, api: Arc<SessionApi>, container_id: String) {
        self.active_session = Some((api, container_id));
    }

    fn disarm_session(&mut self) {
        self.active_session = None;
    }
}

impl Drop for TaskShellCancelGuard {
    fn drop(&mut self) {
        if let Some((op_id, token)) = self.operation_id.take() {
            let mut cancels = self.backend.task_shell_cancels.lock();
            if let Some(entries) = cancels.get_mut(&op_id) {
                entries.retain(|(existing_token, _)| *existing_token != token);
                if entries.is_empty() {
                    cancels.remove(&op_id);
                }
            }
        }
        if let Some((api, container_id)) = self.active_session.take() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = api.kill(&container_id).await;
                });
            }
        }
    }
}

impl DockerSandboxBackend {
    pub(super) fn cancel_task_shell(&self, operation_id: &str) -> bool {
        let trimmed = operation_id.trim();
        if trimmed.is_empty() {
            return false;
        }
        let guard = self.task_shell_cancels.lock();
        if let Some(entries) = guard.get(trimmed) {
            if entries.is_empty() {
                return false;
            }
            for (_, tx) in entries {
                let _ = tx.send(true);
            }
            true
        } else {
            false
        }
    }

    pub(super) async fn exec_task_shell(
        &self,
        request: TaskShellRequest,
    ) -> Result<TaskShellResult, SandboxSpawnError> {
        let SandboxPlacement::Container { spec, .. } = &request.placement;
        let allowlist = self.remote.is_none() && spec["egress"]["tier"] == "allowlist";
        let result =
            cognia_instrument::timed("sandbox.task.total", self.exec_task_shell_inner(request))
                .await;
        result.map_err(|error| {
            if allowlist
                && error.kind
                    == cognia_external_agent::sandbox_routing_backend::SandboxErrorKind::Fault
            {
                refused("sandbox_egress_unenforceable", error.message)
            } else {
                error
            }
        })
    }

    /// Prepare `request`'s environment and acquire the runtime it runs in.
    /// Dropping this ends a preparation or a queued acquisition; a create that
    /// is already submitted finishes and its runtime is released.
    async fn command_runtime(
        &self,
        request: &TaskShellRequest,
        given_up: GivenUp,
    ) -> Result<CommandRuntime, SandboxSpawnError> {
        let slot = cognia_instrument::timed(
            "sandbox.task.slot_wait",
            self.prepare_slots.clone().acquire_owned(),
        )
        .await
        .expect("preparation semaphore stays open");
        let prepared = self
            .prepare_local(
                &request.placement,
                &request.workspace_root,
                OperationLeases {
                    _prepare: Some(Arc::new(slot)),
                    ..OperationLeases::default()
                },
                &request.network,
                None,
            )
            .await?;
        let size_class = prepared.admitted.admission.size_class.clone();
        // The runtime's memory ceiling is its admitted size class's, as this
        // Host's catalog defines it now; a command allowed less is refused
        // before any runtime is acquired.
        let memory_mib = size_class.memory_mib;
        if let Some(max) = request.max_memory_mib.filter(|max| *max > 0) {
            if memory_mib > max {
                return Err(refused(
                    "sandbox_task_shell_memory_unattested",
                    format!(
                        "the runtime environment's size class allows {memory_mib} MiB, more than the command's {max} MiB ceiling"
                    ),
                ));
            }
        }
        // Its CPU quota is the same size class's: a CPU-time budget becomes
        // the wall-clock deadline in which that quota cannot exceed it.
        let timeout_ms =
            cpu_bounded_timeout(request.timeout_ms, request.max_cpu_ms, size_class.cpu_millis)?;
        let libc_volume = self.stage_libc(&prepared).await?;
        let boot = runtime_config_with_env(&prepared.admitted.spec, BTreeMap::new())?;
        let boot_env = encode_runtime_config_env(&boot)
            .map_err(|error| refused("sandbox_runtime_config_invalid", error.to_string()))?;
        let name = format!(
            "task-shell-{}",
            &sha256_hex(request.owner.as_bytes())[..16]
        );
        let mut spec =
            self.local_runner_spec(&name, &prepared, libc_volume, boot_env, Vec::new())?;
        let environment = prepared.admitted.spec.clone();
        self.configure_workspace_ports(&mut spec, &request.workspace_root)
            .await?;
        let workspace_env = spec.workspace_env.clone();
        let tier = prepared.admitted.admission.actual_tier.as_str().to_string();
        let backend = self
            .own
            .upgrade()
            .expect("backend retained during task shell");
        let boot_environment = environment.clone();
        let (acquired_tx, acquired_rx) = tokio::sync::oneshot::channel();
        let owner_partition = super::leases::charge_owner(&request.placement);
        let origin = request.placement.origin().into();
        let admission = cognia_external_agent::spawn_authority::execution_admission();
        tokio::spawn(cognia_external_agent::spawn_authority::with_execution_admission(admission, async move {
            // Cancellation cannot abandon a submitted create or its bridge
            // setup. An acquired runtime owns its egress until release/idle.
            let mut prepared = prepared;
            let auth = prepared.auth.clone();
            let result = backend
                .acquire_runtime(
                    spec,
                    auth,
                    &boot_environment,
                    RuntimePurpose::TaskShell,
                    RuntimeWait {
                        owner: owner_partition,
                        origin,
                        agent: None,
                        prepare: &mut prepared.leases._prepare,
                        waits: Default::default(),
                        given_up,
                    },
                )
                .await;
            drop(prepared);
            let _ = acquired_tx.send(result.map(|acquired| {
                let unreported = UnreportedRuntime::new(backend, &acquired);
                (acquired, unreported)
            }));
        }));
        let (acquired, unreported) = acquired_rx
            .await
            .map_err(|_| fault("task shell acquisition worker stopped"))??;
        Ok(CommandRuntime {
            acquired,
            unreported,
            environment,
            workspace_env,
            tier,
            size_class,
            timeout_ms,
        })
    }

    async fn exec_task_shell_inner(
        &self,
        request: TaskShellRequest,
    ) -> Result<TaskShellResult, SandboxSpawnError> {
        // Keep failed and cancelled preparation visible even on early returns.
        let mut preparation = cognia_instrument::guard("sandbox.task.prepare");
        preparation.fail();
        validate(&request)?;
        if self.remote.is_some() {
            return Err(refused(
                "sandbox_task_shell_remote_unsupported",
                "task shells run on this Host's local sandbox driver",
            ));
        }
        let operation_id = request
            .operation_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        let mut given_up = GivenUp(Some(cancel_rx));
        let cancel_entry = operation_id.map(|op_id| {
            let token = self
                .next_task_shell_cancel_token
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.task_shell_cancels
                .lock()
                .entry(op_id.to_string())
                .or_default()
                .push((token, cancel_tx.clone()));
            (op_id.to_string(), token)
        });
        let mut cancel_guard = TaskShellCancelGuard {
            backend: self
                .own
                .upgrade()
                .expect("backend retained during task shell"),
            operation_id: cancel_entry,
            _cancel: cancel_tx,
            active_session: None,
        };
        let acquisition = given_up.clone();
        let CommandRuntime {
            acquired,
            unreported,
            environment,
            workspace_env,
            tier,
            size_class,
            timeout_ms,
        } = tokio::select! {
            biased;
            () = given_up.wait() => return Err(cancelled()),
            runtime = self.command_runtime(&request, acquisition) => runtime?,
        };
        let TaskShellRequest {
            placement,
            owner,
            workspace_path,
            cwd,
            argv,
            env,
            stdin,
            ..
        } = request;
        let container_id = acquired.container_id.clone();
        let disk_mib = self.enforced_disk_mib(&container_id, &size_class).await;

        let session = sha256_hex(format!("{owner}:{}", uuid::Uuid::new_v4()).as_bytes());
        let mut exec = exec_spec(
            &container_id,
            &[
                "connect-agent",
                "--socket",
                SOCKET,
                "--session",
                &session,
                "--lease-seconds",
                "60",
                "--task-cwd",
                &cwd,
                "--workspace-alias",
                &workspace_path,
                "--",
            ],
        );
        exec.command.extend(argv);
        let mut runtime = runtime_config_with_env(&environment, env.into_iter().collect())?;
        runtime.egress = acquired.egress.clone();
        runtime.workspace_env = workspace_env.clone();
        exec.workspace_env = workspace_env;
        // The supervisor runs no lifecycle for a task command.
        runtime.lifecycle_phases.clear();
        exec.env = encode_runtime_config_env(&runtime)
            .map_err(|error| refused("sandbox_runtime_config_invalid", error.to_string()))?;
        let session_api = Arc::new(SessionApi::new(
            self.api.clone(),
            container_id.clone(),
            session,
        ));
        if acquired.egress.is_some() && !self.egress_live(&container_id) {
            return Err(refused(
                "sandbox_egress_unenforceable",
                "runtime egress lease ended before task start",
            ));
        }
        let running = match persistent::runtime_operation(
            acquired.egress.is_some(),
            Duration::from_secs(10),
            self.api.exec_runtime(exec),
        )
        .await
        {
            Ok(running) => running,
            Err(error) => {
                // The start may still have reached the supervisor.
                let _ = session_api.kill(&container_id).await;
                return Err(if acquired.egress.is_some() {
                    refused("sandbox_egress_unenforceable", error)
                } else {
                    fault(error)
                });
            }
        };
        cancel_guard.arm_session(session_api.clone(), container_id.clone());
        // Released only once the session exists, so a release that takes the
        // lock next sees it in `health`.
        drop(acquired);
        preparation.set_ok(true);
        drop(preparation);
        // The timeout is the command's: preparing the runtime (a first image
        // pull, lifecycle hooks) is not charged to a tool's budget.
        let started = tokio::time::Instant::now();
        let mut command = cognia_instrument::guard("sandbox.task.command");
        command.fail();

        let RunningRunner {
            mut events,
            stdin: input,
            ..
        } = running;
        let feeder = tokio::spawn(async move {
            if let Some(text) = stdin {
                for chunk in text.into_bytes().chunks(64 * 1024) {
                    if input.send(chunk.to_vec()).await.is_err() {
                        return;
                    }
                }
            }
            // Dropping the sender is the command's end of input.
        });
        let mut stdout = Capture::default();
        let mut stderr = Capture::default();
        let deadline = started + Duration::from_millis(timeout_ms);
        let mut grace_until: Option<tokio::time::Instant> = None;
        let mut cancelled = false;
        let mut exit_code = None;
        loop {
            tokio::select! {
                event = events.recv() => match event {
                    Some(RunnerEvent::Stdout(bytes)) => stdout.push(bytes),
                    Some(RunnerEvent::Stderr(bytes)) => stderr.push(bytes),
                    Some(RunnerEvent::Exited { code }) => {
                        exit_code = code;
                        break;
                    }
                    None => break,
                },
                () = given_up.wait(), if grace_until.is_none() => {
                    cancelled = true;
                    if let Err(error) = session_api.kill(&container_id).await {
                        log::warn!("task shell cancel signal failed: {error}");
                    }
                    grace_until = Some(tokio::time::Instant::now() + KILL_GRACE);
                }
                _ = tokio::time::sleep_until(deadline), if grace_until.is_none() => {
                    if let Err(error) = session_api.kill(&container_id).await {
                        log::warn!("task shell timeout signal failed: {error}");
                    }
                    grace_until = Some(tokio::time::Instant::now() + KILL_GRACE);
                }
                _ = tokio::time::sleep_until(grace_until.unwrap_or(deadline)), if grace_until.is_some() => break,
            }
        }
        feeder.abort();
        let timed_out = grace_until.is_some() && !cancelled;
        if (timed_out || cancelled) && exit_code.is_none() {
            // Nothing reported a status: make sure the session is gone.
            let _ = session_api.kill(&container_id).await;
        }
        cancel_guard.disarm_session();
        unreported.keep();
        drop(session_api);
        let (stdout, stdout_truncated) = stdout.text();
        let (stderr, stderr_truncated) = stderr.text();
        command.set_ok(!timed_out && !cancelled && exit_code == Some(0));
        // The session has ended, but its retained container is still charged.
        // The daemon settles only on confirmed removal (including release).
        Ok(TaskShellResult {
            exit_code,
            stdout,
            stderr,
            stdout_truncated,
            stderr_truncated,
            timed_out,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            provider: placement.provider().to_string(),
            container_id,
            tier,
            memory_mib: size_class.memory_mib,
            cpu_millis: size_class.cpu_millis,
            timeout_ms,
            disk_mib,
        })
    }

    /// Remove each named task shell runtime no session or port uses. A
    /// container that is not this deployment's task shell runtime refuses the
    /// whole release: an agent's runtime is never the caller's to remove.
    pub(super) async fn release_task_shell(
        &self,
        container_ids: &[String],
    ) -> Result<Vec<String>, SandboxSpawnError> {
        if container_ids.len() > MAX_RELEASE {
            return Err(refused(
                "sandbox_task_shell_invalid",
                "too many runtimes in one release",
            ));
        }
        let mut removed = Vec::new();
        for id in container_ids {
            let Some(state) = self.api.inspect_runtime(id).await.map_err(fault)? else {
                self.drain_egress(id).await?;
                continue;
            };
            let label = |key: &str| state.labels.get(key).map(String::as_str);
            if !is_owned(&state.labels)
                || label(DEPLOYMENT_LABEL) != Some(self.config.deployment_id.as_str())
                || label(PERSISTENT_RUNTIME_LABEL) != Some("1")
                || label(TASK_SHELL_RUNTIME_LABEL) != Some("1")
            {
                return Err(refused(
                    "sandbox_task_shell_not_owned",
                    format!("{id} is not a task shell runtime of this Host"),
                ));
            }
            let key = label(persistent::RUNTIME_KEY_LABEL)
                .ok_or_else(|| fault("task shell runtime has no runtime key"))?
                .to_string();
            let lock = self.stage_lock(&format!("runtime:{key}"));
            let _guard = lock.lock_owned().await;
            // Re-read under the lock: an acquisition may have started it.
            let Some(state) = self.api.inspect_runtime(id).await.map_err(fault)? else {
                self.drain_egress(id).await?;
                continue;
            };
            if state.running {
                let health =
                    persistent::control(&self.api, exec_spec(id, &["health", "--socket", SOCKET]))
                        .await
                        .ok()
                        .and_then(|body| serde_json::from_slice::<Value>(&body).ok());
                // An unreadable health is not proof the runtime is idle.
                if !health.as_ref().is_some_and(idle) {
                    continue;
                }
            }
            let backend = self.own.upgrade().expect("backend retained during release");
            let container_id = id.clone();
            tokio::spawn(async move {
                // Keep the lock through a submitted delete even if the caller
                // cancels, so another acquisition cannot reuse its dying lease.
                let _guard = _guard;
                backend
                    .drain_egress(&container_id)
                    .await
                    .map_err(|error| error.to_string())?;
                backend.api.remove(&container_id).await
            })
            .await
            .map_err(|error| fault(error.to_string()))?
            .map_err(fault)?;
            removed.push(id.clone());
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::tests::{
        admitted, command, decode_agent_environment, report, spawn_config, spec, Harness,
    };
    use cognia_environment::spec::IsolationTier;

    const ROOT: &str = "/srv/workspaces/ws-1";
    /// How the task's tools name it (here through a symlinked parent).
    const PATH: &str = "/data/workspaces/ws-1";

    fn request(environment: &EnvironmentSpec) -> TaskShellRequest {
        TaskShellRequest {
            placement: spawn_config("unused", "unused", &[], environment)
                .sandbox
                .expect("a placement"),
            owner: "session:s1".into(),
            workspace_root: ROOT.into(),
            workspace_path: PATH.into(),
            cwd: format!("{PATH}/src"),
            argv: vec!["/bin/sh".into(), "-c".into(), "cat > note".into()],
            env: BTreeMap::from([("TASK_FLAG".to_string(), "1".to_string())]),
            stdin: Some("hello".into()),
            network: NetworkPolicy::On,
            timeout_ms: 30_000,
            operation_id: None,
            max_memory_mib: None,
            max_cpu_ms: None,
        }
    }

    fn harness() -> (Harness, EnvironmentSpec) {
        let environment = spec(EgressTier::Off, None);
        let harness = Harness::new(
            admitted(environment.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        (harness, environment)
    }

    #[tokio::test]
    async fn the_host_attests_a_memory_ceiling_from_the_admitted_size_class() {
        let (harness, environment) = harness();
        // The admitted size class allows 4096 MiB: a 2048 MiB ceiling is
        // refused before any runtime is acquired.
        let mut tight = request(&environment);
        tight.max_memory_mib = Some(2048);
        let error = harness.backend.exec_task_shell(tight).await.unwrap_err();
        assert_eq!(error.code, "sandbox_task_shell_memory_unattested");
        assert!(
            harness
                .specs()
                .iter()
                .all(|spec| spec.cmd.first().map(String::as_str) != Some("serve")),
            "no runtime was booted"
        );

        // A ceiling at or above it runs, and the answer names the ceiling.
        let mut roomy = request(&environment);
        roomy.max_memory_mib = Some(4096);
        let backend = harness.backend.clone();
        let running = tokio::spawn(async move { backend.exec_task_shell(roomy).await });
        let exec = next_connect(&harness, 0).await;
        let session = format!("session:{}", flag(&exec, "--session"));
        let _stdin = harness.api.take_stdin(&session);
        let events = harness.api.handle_events(&session);
        events.send(RunnerEvent::Exited { code: Some(0) }).unwrap();
        let result = running.await.unwrap().unwrap();
        assert_eq!(result.memory_mib, 4096);
    }

    #[tokio::test]
    async fn the_answer_names_the_root_disk_cap_only_when_the_daemon_enforces_it() {
        for (quota, expected) in [
            (StorageQuota::Unsupported, None),
            (StorageQuota::Enforced, Some(10_240)),
        ] {
            let (harness, environment) = harness();
            *harness.api.storage_quota.lock() = quota;
            let backend = harness.backend.clone();
            let mut req = request(&environment);
            req.stdin = None;
            let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
            let exec = next_connect(&harness, 0).await;
            let session = format!("session:{}", flag(&exec, "--session"));
            harness
                .api
                .handle_events(&session)
                .send(RunnerEvent::Exited { code: Some(0) })
                .unwrap();
            let result = running.await.unwrap().unwrap();
            assert_eq!(result.disk_mib, expected, "{quota:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_cpu_time_budget_becomes_the_wall_deadline_of_the_admitted_cpu_quota() {
        let (harness, environment) = harness();
        let backend = harness.backend.clone();
        let mut req = request(&environment);
        req.stdin = None;
        // The admitted size class grants 1500 millicores: 1.5 s of CPU fits
        // in 1 s of wall-clock time, far below the request's own 30 s.
        req.max_cpu_ms = Some(1_500);
        let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
        let exec = next_connect(&harness, 0).await;
        let session = flag(&exec, "--session").to_string();
        let _events = harness.api.handle_events(&format!("session:{session}"));
        // The fake answers `signal-agent` by exiting the session with 143.
        let result = running.await.unwrap().unwrap();
        assert!(result.timed_out);
        assert_eq!(result.cpu_millis, 1500);
        assert_eq!(result.timeout_ms, 1_000);
        assert!(
            (1_000..30_000).contains(&result.duration_ms),
            "signalled at the CPU-derived deadline, not the request's timeout: {}",
            result.duration_ms
        );
    }

    #[test]
    fn a_cpu_budget_never_lengthens_the_deadline_and_needs_a_quota() {
        assert_eq!(super::cpu_bounded_timeout(30_000, None, 2000).unwrap(), 30_000);
        assert_eq!(super::cpu_bounded_timeout(30_000, Some(0), 2000).unwrap(), 30_000);
        // 4 cores: 8 s of CPU in 2 s.
        assert_eq!(super::cpu_bounded_timeout(30_000, Some(8_000), 4000).unwrap(), 2_000);
        // Half a core: 1 s of CPU takes 2 s; the request's 1.5 s still wins.
        assert_eq!(super::cpu_bounded_timeout(1_500, Some(1_000), 500).unwrap(), 1_500);
        // A budget too small to round to a millisecond still runs for one.
        assert_eq!(super::cpu_bounded_timeout(30_000, Some(1), 4000).unwrap(), 1);
        assert_eq!(
            super::cpu_bounded_timeout(30_000, Some(1_000), 0).unwrap_err().code,
            "sandbox_task_shell_cpu_unattested"
        );
    }

    #[tokio::test]
    async fn rejects_an_offline_task_before_starting_an_egress_on_environment() {
        let environment = spec(EgressTier::On, None);
        let harness = Harness::new(
            admitted(environment.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let mut command = request(&environment);
        command.network = NetworkPolicy::Off;
        let error = harness.backend.exec_task_shell(command).await.unwrap_err();
        assert_eq!(error.code, "sandbox_egress_unenforceable");
        assert!(harness.specs().is_empty());
    }

    /// The `connect-agent` exec of the next task command, once it exists.
    async fn next_connect(harness: &Harness, seen: usize) -> RunnerExecSpec {
        for _ in 0..10_000 {
            let found = harness
                .api
                .runtime_execs
                .lock()
                .iter()
                .filter(|exec| exec.command.get(1).map(String::as_str) == Some("connect-agent"))
                .nth(seen)
                .cloned();
            if let Some(exec) = found {
                return exec;
            }
            tokio::task::yield_now().await;
        }
        panic!("no task command reached the runtime");
    }

    fn flag<'a>(exec: &'a RunnerExecSpec, name: &str) -> &'a str {
        exec.command
            .windows(2)
            .find(|pair| pair[0] == name)
            .map(|pair| pair[1].as_str())
            .unwrap_or_else(|| panic!("{name} missing"))
    }

    use cognia_external_agent::container_backend::RunnerExecSpec;

    #[test]
    fn requests_are_refused_before_anything_is_prepared() {
        let environment = spec(EgressTier::Off, None);
        assert!(validate(&request(&environment)).is_ok());
        let cases: Vec<(&str, Box<dyn Fn(&mut TaskShellRequest)>)> = vec![
            ("no owner", Box::new(|r| r.owner.clear())),
            ("control owner", Box::new(|r| r.owner = "a\nb".into())),
            (
                "relative root",
                Box::new(|r| r.workspace_root = "srv/w".into()),
            ),
            (
                "relative path",
                Box::new(|r| r.workspace_path = "data/w".into()),
            ),
            (
                "root of the filesystem",
                Box::new(|r| {
                    r.workspace_path = "/".into();
                    r.cwd = "/".into();
                }),
            ),
            (
                "dot-dot root",
                Box::new(|r| r.workspace_root = "/srv/../etc".into()),
            ),
            (
                "cwd outside",
                Box::new(|r| r.cwd = "/data/workspaces/ws-10".into()),
            ),
            (
                "cwd under the mount source only",
                Box::new(|r| r.cwd = ROOT.into()),
            ),
            (
                "cwd escapes",
                Box::new(|r| r.cwd = format!("{PATH}/../ws-2")),
            ),
            ("empty argv", Box::new(|r| r.argv.clear())),
            ("empty program", Box::new(|r| r.argv[0].clear())),
            ("nul in argv", Box::new(|r| r.argv.push("a\0b".into()))),
            (
                "bad env name",
                Box::new(|r| {
                    r.env.insert("1BAD".into(), "x".into());
                }),
            ),
            (
                "nul in env",
                Box::new(|r| {
                    r.env.insert("OK".into(), "a\0".into());
                }),
            ),
            ("no timeout", Box::new(|r| r.timeout_ms = 0)),
            (
                "long timeout",
                Box::new(|r| r.timeout_ms = MAX_TIMEOUT_MS + 1),
            ),
            (
                "huge stdin",
                Box::new(|r| r.stdin = Some("x".repeat(MAX_STDIN_BYTES + 1))),
            ),
        ];
        for (name, mutate) in cases {
            let mut case = request(&environment);
            mutate(&mut case);
            let error = validate(&case).expect_err(name);
            assert_eq!(error.code, "sandbox_task_shell_invalid", "{name}");
        }
        // The workspace root itself is a valid place to start.
        let mut at_root = request(&environment);
        at_root.cwd = PATH.into();
        assert!(validate(&at_root).is_ok());
    }

    #[test]
    fn output_is_capped_per_stream_and_flagged() {
        let mut capture = Capture::default();
        capture.push(vec![b'a'; TASK_SHELL_OUTPUT_LIMIT - 1]);
        capture.push(b"bc".to_vec());
        capture.push(b"d".to_vec());
        let (text, truncated) = capture.text();
        assert_eq!(text.len(), TASK_SHELL_OUTPUT_LIMIT);
        assert!(text.ends_with('b'));
        assert!(truncated);
        let mut small = Capture::default();
        small.push(vec![0xff, b'o', b'k']);
        assert_eq!(small.text(), ("\u{fffd}ok".to_string(), false));
    }

    #[tokio::test]
    async fn workspace_ports_reach_task_shell_boot_and_each_exec() {
        super::super::tests::install_port_provider();
        let (harness, environment) = harness();
        let backend = harness.backend.clone();
        let mut req = request(&environment);
        req.workspace_root = super::super::tests::PORT_CWD.into();
        req.env.insert("PORT".into(), "9999".into());
        let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
        let exec = next_connect(&harness, 0).await;
        let runtime = decode_agent_environment(&exec.env);
        assert_eq!(runtime.spawn_env["PORT"], "9999");
        assert_eq!(runtime.workspace_env["PORT"], "41000");
        assert_eq!(exec.workspace_env, runtime.workspace_env);
        let boot = harness
            .api
            .specs
            .lock()
            .iter()
            .find(|s| s.cmd[0] == "serve")
            .unwrap()
            .clone();
        let boot_runtime = decode_agent_environment(&boot.env);
        assert!(boot_runtime.spawn_env.is_empty());
        assert_eq!(boot_runtime.workspace_env, runtime.workspace_env);
        let session = format!("session:{}", flag(&exec, "--session"));
        harness
            .api
            .handle_events(&session)
            .send(RunnerEvent::Exited { code: Some(0) })
            .unwrap();
        running.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn a_command_runs_in_its_own_runtime_with_the_hosts_paths() {
        let (harness, environment) = harness();
        let spans = [
            "sandbox.task.total",
            "sandbox.task.prepare",
            "sandbox.task.slot_wait",
            "sandbox.runtime.discovery",
            "sandbox.runtime.ready",
            "sandbox.task.command",
        ];
        let count = |name: &str| {
            cognia_instrument::registry::REGISTRY
                .snapshot()
                .iter()
                .find(|span| span.name == name)
                .map_or(0, |span| span.count)
        };
        let before = spans.map(count);
        let backend = harness.backend.clone();
        let req = request(&environment);
        let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
        let exec = next_connect(&harness, 0).await;

        assert_eq!(flag(&exec, "--task-cwd"), format!("{PATH}/src"));
        assert_eq!(flag(&exec, "--workspace-alias"), PATH);
        assert_eq!(flag(&exec, "--lease-seconds"), "60");
        let separator = exec.command.iter().position(|arg| arg == "--").unwrap();
        assert_eq!(
            exec.command[separator + 1..],
            ["/bin/sh", "-c", "cat > note"]
        );
        let runtime = decode_agent_environment(&exec.env);
        assert_eq!(
            runtime.spawn_env.get("TASK_FLAG").map(String::as_str),
            Some("1")
        );
        assert!(runtime.lifecycle_phases.is_empty());

        let session = format!("session:{}", flag(&exec, "--session"));
        let mut stdin = harness.api.take_stdin(&session);
        assert_eq!(stdin.recv().await.unwrap(), b"hello");
        assert!(stdin.recv().await.is_none(), "input ends after the payload");
        let events = harness.api.handle_events(&session);
        events.send(RunnerEvent::Stdout(b"done".to_vec())).unwrap();
        events.send(RunnerEvent::Stderr(b"warn".to_vec())).unwrap();
        events.send(RunnerEvent::Exited { code: Some(0) }).unwrap();
        let result = running.await.unwrap().unwrap();

        assert_eq!(result.exit_code, Some(0));
        assert_eq!(result.stdout, "done");
        assert_eq!(result.stderr, "warn");
        assert!(!result.timed_out && !result.stdout_truncated && !result.stderr_truncated);
        assert_eq!(result.provider, "local");
        assert_eq!(result.tier, IsolationTier::Container.as_str());
        assert_eq!(result.container_id, exec.container_id);
        for (name, previous) in spans.into_iter().zip(before) {
            assert!(count(name) > previous, "missing phase {name}");
        }

        // The runtime is a task shell's: labelled, keyed apart from an agent's,
        // and booted without the task's environment.
        let specs = harness.api.specs.lock().clone();
        let boot = specs.iter().find(|s| s.cmd[0] == "serve").unwrap();
        assert_eq!(boot.labels[TASK_SHELL_RUNTIME_LABEL], "1");
        assert_eq!(boot.labels[PERSISTENT_RUNTIME_LABEL], "1");
        assert!(decode_agent_environment(&boot.env).spawn_env.is_empty());
        assert_eq!(boot.user.as_deref(), Some("0"));
        assert!(boot.cmd.iter().any(|arg| arg == "--runtime-key"));

        // A second command reuses the runtime.
        harness.api.runtime_inspections.lock().clear();
        let exec_count = harness.api.runtime_execs.lock().len();
        let backend = harness.backend.clone();
        let mut again = request(&environment);
        again.stdin = None;
        let running = tokio::spawn(async move { backend.exec_task_shell(again).await });
        let second = next_connect(&harness, 1).await;
        assert_eq!(second.container_id, exec.container_id);
        assert!(
            harness.api.runtime_execs.lock()[exec_count..]
                .iter()
                .any(|spec| spec.command[1] == "health" && spec.container_id == exec.container_id),
            "a running summary must still be verified by the supervisor"
        );
        assert!(
            harness.api.runtime_inspections.lock().is_empty(),
            "healthy warm reuse should not require a full Docker inspection"
        );
        assert_ne!(flag(&second, "--session"), flag(&exec, "--session"));
        let session = format!("session:{}", flag(&second, "--session"));
        let mut stdin = harness.api.take_stdin(&session);
        assert!(
            stdin.recv().await.is_none(),
            "no input closes stdin at once"
        );
        harness
            .api
            .handle_events(&session)
            .send(RunnerEvent::Exited { code: Some(3) })
            .unwrap();
        assert_eq!(running.await.unwrap().unwrap().exit_code, Some(3));
        assert_eq!(
            harness
                .api
                .specs
                .lock()
                .iter()
                .filter(|s| s.cmd[0] == "serve")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn a_warm_runtime_that_exits_before_health_cannot_start_a_command() {
        let (harness, environment) = harness();
        let backend = harness.backend.clone();
        let first = request(&environment);
        let running = tokio::spawn(async move { backend.exec_task_shell(first).await });
        let exec = next_connect(&harness, 0).await;
        harness
            .api
            .handle_events(&format!("session:{}", flag(&exec, "--session")))
            .send(RunnerEvent::Exited { code: Some(0) })
            .unwrap();
        let id = running.await.unwrap().unwrap().container_id;
        let api = Arc::downgrade(&harness.api);
        harness.api.script_exec(move |spec| {
            if spec.command[1] == "health" {
                api.upgrade()
                    .unwrap()
                    .stopped_runtimes
                    .lock()
                    .insert(spec.container_id.clone());
                return Some(Err("runtime stopped".into()));
            }
            None
        });
        harness.api.runtime_inspections.lock().clear();
        let error = harness
            .backend
            .exec_task_shell(request(&environment))
            .await
            .unwrap_err();
        assert!(error.message.contains("exited before lifecycle"));
        assert!(harness.api.runtime_inspections.lock().contains(&id));
        assert!(harness.api.restarted_runtimes.lock().is_empty());
        assert_eq!(
            harness
                .api
                .runtime_execs
                .lock()
                .iter()
                .filter(|spec| spec.command[1] == "connect-agent")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn task_shells_never_share_an_agents_runtime() {
        let (harness, mut environment) = harness();
        environment.lifecycle = SandboxLifecycleKind::Persistent;
        harness
            .admission
            .outcome
            .lock()
            .clone_from(&Ok(admitted(environment.clone(), IsolationTier::Container)));
        let mut agent = spawn_config("agent", "kiro-cli", &[], &environment);
        agent.cwd = Some(ROOT.into());
        harness.spawn(agent).await.unwrap();
        let backend = harness.backend.clone();
        let mut req = request(&environment);
        req.cwd = PATH.into();
        let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
        let exec = next_connect(&harness, 1).await;
        let agent_runtime = harness.backend.get_info("agent").await.unwrap()["containerId"]
            .as_str()
            .unwrap()
            .to_string();
        assert_ne!(exec.container_id, agent_runtime);
        harness
            .api
            .handle_events(&format!("session:{}", flag(&exec, "--session")))
            .send(RunnerEvent::Exited { code: Some(0) })
            .unwrap();
        running.await.unwrap().unwrap();

        // Releasing the agent's runtime is refused outright.
        let error = harness
            .backend
            .release_task_shell(&[agent_runtime.clone()])
            .await
            .unwrap_err();
        assert_eq!(error.code, "sandbox_task_shell_not_owned");
        assert!(!harness.api.removes.lock().contains(&agent_runtime));
        harness.backend.kill_all().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_past_its_timeout_is_signalled_and_reported() {
        let (harness, environment) = harness();
        let backend = harness.backend.clone();
        let mut req = request(&environment);
        req.stdin = None;
        req.timeout_ms = 1_000;
        let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
        let exec = next_connect(&harness, 0).await;
        let session = flag(&exec, "--session").to_string();
        harness
            .api
            .handle_events(&format!("session:{session}"))
            .send(RunnerEvent::Stdout(b"partial".to_vec()))
            .unwrap();
        // The fake answers `signal-agent` by exiting the session with 143.
        let result = running.await.unwrap().unwrap();
        assert!(result.timed_out);
        assert_eq!(result.exit_code, Some(143));
        assert_eq!(result.stdout, "partial");
        assert!(harness.api.runtime_execs.lock().iter().any(|exec| {
            exec.command.get(1).map(String::as_str) == Some("signal-agent")
                && exec.command.iter().any(|arg| arg == &session)
        }));
    }

    #[tokio::test]
    async fn a_command_shares_the_folder_its_runtime_was_booted_with() {
        let (harness, mut environment) = harness();
        environment.workspace_folder = Some("/workspace/app".into());
        *harness.admission.outcome.lock() =
            Ok(admitted(environment.clone(), IsolationTier::Container));
        let backend = harness.backend.clone();
        let req = request(&environment);
        let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
        let exec = next_connect(&harness, 0).await;
        let boot = boots(&harness).remove(0);
        for env in [&boot.env, &exec.env] {
            assert_eq!(
                decode_agent_environment(env).workspace_folder,
                "/workspace/app"
            );
        }
        harness
            .api
            .handle_events(&format!("session:{}", flag(&exec, "--session")))
            .send(RunnerEvent::Exited { code: Some(0) })
            .unwrap();
        running.await.unwrap().unwrap();
    }

    fn boots(harness: &Harness) -> Vec<RunnerSpec> {
        let mut specs = harness.specs();
        specs.retain(|spec| spec.cmd.first().map(String::as_str) == Some("serve"));
        specs
    }

    /// The container of the last runtime this Host booted.
    fn created_runtime(harness: &Harness) -> String {
        let last = harness
            .api
            .runtime_execs
            .lock()
            .last()
            .map(|exec| exec.container_id.clone());
        last.expect("a runtime is asked for its health")
    }

    async fn until(what: &str, condition: impl Fn() -> bool) {
        for _ in 0..5_000 {
            if condition() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        panic!("timed out waiting for {what}");
    }

    /// End a command that nobody waits for any more: a cancel that names it,
    /// or its caller gone with the connection it came by.
    async fn give_up(
        harness: &Harness,
        running: tokio::task::JoinHandle<Result<TaskShellResult, SandboxSpawnError>>,
        by_name: bool,
    ) {
        if by_name {
            assert!(harness.backend.cancel_task_shell("op-1"));
            let error = running.await.unwrap().unwrap_err();
            assert_eq!(error.code, "sandbox_task_shell_cancelled");
        } else {
            running.abort();
            assert!(running.await.unwrap_err().is_cancelled());
        }
        assert!(harness.backend.task_shell_cancels.lock().is_empty());
    }

    #[tokio::test]
    async fn a_command_given_up_while_it_waits_for_capacity_creates_nothing() {
        use crate::capacity::Resources;
        for by_name in [true, false] {
            let (harness, environment) = harness();
            let ledger = harness.backend.local_ledger().await.unwrap().clone();
            let busy = ledger.charge_existing(
                "busy",
                Resources {
                    memory_mib: u64::from(u32::MAX),
                    ..Resources::default()
                },
                "host",
            );
            let backend = harness.backend.clone();
            let mut req = request(&environment);
            req.operation_id = by_name.then(|| "op-1".into());
            let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
            until("the command to queue", || ledger.view().waiting_derived == 1).await;

            give_up(&harness, running, by_name).await;
            until("the queue to empty", || ledger.view().waiting_derived == 0).await;
            drop(busy);
            for _ in 0..100 {
                tokio::task::yield_now().await;
            }
            assert!(boots(&harness).is_empty(), "by name: {by_name}");
            assert_eq!(ledger.view().held, Resources::default());
            assert_eq!(
                harness.backend.prepare_slots.available_permits(),
                MAX_CONCURRENT_PREPARES
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_command_given_up_during_its_create_leaves_no_runtime_behind() {
        for by_name in [true, false] {
            let (harness, environment) = harness();
            // The bundle and the image are proven, so the next container this
            // Host creates is the command's runtime.
            let backend = harness.backend.clone();
            let req = request(&environment);
            let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
            let exec = next_connect(&harness, 0).await;
            harness
                .api
                .handle_events(&format!("session:{}", flag(&exec, "--session")))
                .send(RunnerEvent::Exited { code: Some(0) })
                .unwrap();
            let first = running.await.unwrap().unwrap().container_id;
            harness
                .backend
                .release_task_shell(&[first.clone()])
                .await
                .unwrap();
            let gate = Arc::new(tokio::sync::Semaphore::new(0));
            *harness.api.run_gate.lock() = Some(gate.clone());
            let created = harness.api.run_started.notified();
            tokio::pin!(created);
            created.as_mut().enable();

            let backend = harness.backend.clone();
            let mut req = request(&environment);
            req.operation_id = by_name.then(|| "op-1".into());
            let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
            created.await;
            give_up(&harness, running, by_name).await;
            gate.add_permits(1);
            until("the create to finish", || boots(&harness).len() == 2).await;

            until("the unused runtime to be removed", || {
                let runtime = created_runtime(&harness);
                runtime != first && harness.api.removes.lock().contains(&runtime)
            })
            .await;
            // The charge follows the container: the watcher sees it gone.
            tokio::time::sleep(crate::docker::leases::RUNTIME_POLL * 2).await;
            let ledger = harness.backend.local_ledger().await.unwrap();
            assert_eq!(ledger.view().held.instances, 0);
            assert_eq!(boots(&harness).len(), 2);
            assert_eq!(
                harness
                    .api
                    .runtime_execs
                    .lock()
                    .iter()
                    .filter(|exec| exec.command[1] == "connect-agent")
                    .count(),
                1,
                "the command itself never started"
            );
        }
    }

    #[tokio::test]
    async fn allowlist_preparation_fault_refuses_task_shell() {
        use cognia_external_agent::sandbox_routing_backend::SandboxErrorKind;
        for tier in [EgressTier::Allowlist, EgressTier::Off, EgressTier::On] {
            let environment = spec(tier, None);
            let harness = Harness::new(
                admitted(environment.clone(), IsolationTier::Container),
                report(vec![command("kiro-cli", None)], Vec::new()),
                0,
            );
            *harness.api.runtimes.lock() = Err("daemon unavailable".into());
            let error = harness
                .backend
                .exec_task_shell(request(&environment))
                .await
                .unwrap_err();
            if tier == EgressTier::Allowlist {
                assert_eq!(error.kind, SandboxErrorKind::Refused);
                assert_eq!(error.code, "sandbox_egress_unenforceable");
            } else {
                assert_eq!(error.kind, SandboxErrorKind::Fault);
            }
            assert!(harness.api.specs.lock().is_empty());
        }
    }

    #[tokio::test]
    async fn allowlist_context_reaches_task_shell_boot_and_session() {
        let mut environment = spec(EgressTier::Allowlist, None);
        environment.egress.approved_domains = vec!["registry.npmjs.org".into()];
        let harness = Harness::new(
            admitted(environment.clone(), IsolationTier::Container),
            report(vec![command("kiro-cli", None)], Vec::new()),
            0,
        );
        let backend = harness.backend.clone();
        let req = request(&environment);
        let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
        let exec = next_connect(&harness, 0).await;
        let boot = harness
            .api
            .specs
            .lock()
            .iter()
            .find(|s| s.cmd[0] == "serve")
            .unwrap()
            .clone();
        let expected = decode_agent_environment(&boot.env).egress.unwrap();
        assert_eq!(boot.network_mode, "none");
        assert!(boot.cmd.iter().any(|arg| arg == "--require-egress-v1"));
        assert_eq!(decode_agent_environment(&exec.env).egress, Some(expected));
        harness
            .api
            .handle_events(&format!("session:{}", flag(&exec, "--session")))
            .send(RunnerEvent::Exited { code: Some(0) })
            .unwrap();
        let id = running.await.unwrap().unwrap().container_id;
        assert!(harness.backend.egress_live(&id));
        assert_eq!(
            harness
                .backend
                .release_task_shell(&[id.clone()])
                .await
                .unwrap(),
            vec![id.clone()]
        );
        assert!(!harness.backend.egress_live(&id));
    }

    #[tokio::test]
    async fn cancelled_release_keeps_the_runtime_lock_until_delete_settles() {
        let (harness, _) = harness();
        let mut labels = ownership_labels("key", "inst0", "dep1");
        labels.insert(PERSISTENT_RUNTIME_LABEL.into(), "1".into());
        labels.insert(TASK_SHELL_RUNTIME_LABEL.into(), "1".into());
        labels.insert(persistent::RUNTIME_KEY_LABEL.into(), "cancel-key".into());
        harness
            .api
            .labels_by_container
            .lock()
            .insert("cancelled".into(), labels);
        harness
            .api
            .stopped_runtimes
            .lock()
            .insert("cancelled".into());
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.api.remove_gate.lock() = Some(gate.clone());
        let backend = harness.backend.clone();
        let release =
            tokio::spawn(async move { backend.release_task_shell(&["cancelled".into()]).await });
        harness.api.remove_started.notified().await;
        release.abort();
        let _ = release.await;
        let lock = harness.backend.stage_lock("runtime:cancel-key");
        assert!(lock.try_lock().is_err());
        gate.add_permits(1);
        let _guard = tokio::time::timeout(Duration::from_secs(1), lock.lock())
            .await
            .expect("delete must complete after its caller is cancelled");
        assert!(harness.api.removes.lock().contains(&"cancelled".into()));
    }

    #[tokio::test]
    async fn release_removes_only_idle_task_runtimes() {
        let (harness, environment) = harness();
        let backend = harness.backend.clone();
        let req = request(&environment);
        let running = tokio::spawn(async move { backend.exec_task_shell(req).await });
        let exec = next_connect(&harness, 0).await;
        let session = format!("session:{}", flag(&exec, "--session"));
        drop(harness.api.take_stdin(&session));
        harness
            .api
            .handle_events(&session)
            .send(RunnerEvent::Exited { code: Some(0) })
            .unwrap();
        let container = running.await.unwrap().unwrap().container_id;

        // A live session keeps it.
        harness.api.busy_runtimes.lock().insert(container.clone());
        let kept = harness
            .backend
            .release_task_shell(&[container.clone()])
            .await
            .unwrap();
        assert!(kept.is_empty());
        assert!(!harness.api.removes.lock().contains(&container));

        // Idle, it goes; a second release of it is a no-op.
        harness.api.busy_runtimes.lock().clear();
        let removed = harness
            .backend
            .release_task_shell(&[container.clone()])
            .await
            .unwrap();
        assert_eq!(removed, vec![container.clone()]);
        assert!(harness
            .backend
            .release_task_shell(&[container])
            .await
            .unwrap()
            .is_empty());

        // A stopped runtime needs no health check.
        let mut labels = ownership_labels("key", "inst0", "dep1");
        labels.insert(PERSISTENT_RUNTIME_LABEL.into(), "1".into());
        labels.insert(TASK_SHELL_RUNTIME_LABEL.into(), "1".into());
        labels.insert(persistent::RUNTIME_KEY_LABEL.into(), "k".into());
        harness
            .api
            .labels_by_container
            .lock()
            .insert("stopped".into(), labels.clone());
        harness.api.stopped_runtimes.lock().insert("stopped".into());
        harness.api.busy_runtimes.lock().insert("stopped".into());
        assert_eq!(
            harness
                .backend
                .release_task_shell(&["stopped".into()])
                .await
                .unwrap(),
            vec!["stopped".to_string()]
        );

        // Another deployment's task shell is not this Host's to remove.
        labels.insert(DEPLOYMENT_LABEL.into(), "other".into());
        harness
            .api
            .labels_by_container
            .lock()
            .insert("foreign".into(), labels);
        assert_eq!(
            harness
                .backend
                .release_task_shell(&["foreign".into()])
                .await
                .unwrap_err()
                .code,
            "sandbox_task_shell_not_owned"
        );
        let too_many = vec!["x".to_string(); MAX_RELEASE + 1];
        assert_eq!(
            harness
                .backend
                .release_task_shell(&too_many)
                .await
                .unwrap_err()
                .code,
            "sandbox_task_shell_invalid"
        );
    }

    #[cfg(feature = "docker")]
    async fn real_egress_fixture(script: &str) -> TaskShellResult {
        use crate::docker::tests::{config, FakeAdmission};
        use cognia_environment::image::ImageReference;
        use cognia_external_agent::container_backend::bollard_api::BollardContainerApi;
        let fixture = std::env::var("COGNIA_TEST_EGRESS_ENVIRONMENT")
            .expect("set COGNIA_TEST_EGRESS_ENVIRONMENT to a pinned EnvironmentSpec JSON file");
        let mut environment: EnvironmentSpec = serde_json::from_slice(
            &std::fs::read(fixture).expect("read pinned EnvironmentSpec fixture"),
        )
        .expect("decode pinned EnvironmentSpec fixture");
        let allowed =
            std::env::var("COGNIA_TEST_EGRESS_ALLOWED_URL").expect("set allowed HTTP fixture URL");
        let denied =
            std::env::var("COGNIA_TEST_EGRESS_DENIED_URL").expect("set denied HTTP fixture URL");
        let allowed_url = url::Url::parse(&allowed).unwrap();
        let denied_url = url::Url::parse(&denied).unwrap();
        assert_eq!(allowed_url.scheme(), "http");
        assert_eq!(denied_url.scheme(), "http");
        assert_ne!(allowed_url.host_str(), denied_url.host_str());
        environment.egress.tier = EgressTier::Allowlist;
        environment.egress.preset_ids.clear();
        environment.egress.approved_domains = vec![allowed_url.host_str().unwrap().into()];
        let bundle = ImageReference::parse(
            &std::env::var("COGNIA_TEST_EGRESS_BUNDLE")
                .expect("set registry/repository@sha256 bundle fixture"),
        )
        .unwrap();
        let bundle =
            PinnedImage::from_reference(&bundle).expect("bundle fixture must be digest-pinned");
        assert_eq!(bundle.digest, environment.bundle.digest);
        let mut approved = admitted(environment.clone(), IsolationTier::Container);
        approved.admission.bundle.registry = bundle.registry;
        approved.admission.bundle.repository = bundle.repository;
        approved.admission.bundle.digest = bundle.digest;
        approved.admission.bundle.release_tag = environment.bundle.release_tag.clone();
        let workspace = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // The fixture image's declared uid differs from the test Host.
            std::fs::set_permissions(workspace.path(), std::fs::Permissions::from_mode(0o777))
                .unwrap();
        }
        let path = workspace.path().canonicalize().unwrap();
        let path = path.to_str().unwrap().to_string();
        let mut driver = config();
        driver.deployment_id = format!("egress-fixture-{}", uuid::Uuid::new_v4().simple());
        driver.instance_id = driver.deployment_id.clone();
        driver.host.workspaces_dir = workspace.path().canonicalize().unwrap();
        let api = BollardContainerApi::connect().unwrap();
        let backend = DockerSandboxBackend::new(
            api.clone(),
            FakeAdmission::admitting(approved),
            driver.clone(),
        );
        let mut req = request(&environment);
        req.workspace_root = path.clone();
        req.workspace_path = path.clone();
        req.cwd = path;
        req.argv = vec!["python3".into(), "-c".into(), script.into()];
        req.stdin = None;
        req.env = BTreeMap::from([
            ("ALLOWED_URL".into(), allowed),
            ("DENIED_URL".into(), denied),
            (
                "FIXTURE_IP".into(),
                std::env::var("COGNIA_TEST_EGRESS_DIRECT_IP")
                    .expect("set scoped direct TCP fixture IP"),
            ),
            (
                "DNS_IP".into(),
                std::env::var("COGNIA_TEST_EGRESS_DNS_IP").expect("set scoped UDP DNS fixture IP"),
            ),
            ("NO_PROXY".into(), "*".into()),
            ("http_proxy".into(), "http://127.0.0.1:1".into()),
        ]);
        let result = backend.exec_task_shell(req).await;
        let mut cleanup_errors = Vec::new();
        for item in api.list_owned().await.unwrap() {
            if item.deployment() == Some(driver.deployment_id.as_str()) {
                if let Err(error) = backend.drain_egress(&item.id).await {
                    cleanup_errors.push(error.to_string());
                }
                if let Err(error) = api.remove(&item.id).await {
                    cleanup_errors.push(error);
                }
            }
        }
        for volume in api.list_owned_volumes().await.unwrap() {
            if volume.labels.get(DEPLOYMENT_LABEL) == Some(&driver.deployment_id) {
                if let Err(error) = api.remove_volume(&volume.name).await {
                    cleanup_errors.push(error);
                }
            }
        }
        assert!(
            cleanup_errors.is_empty(),
            "fixture cleanup: {cleanup_errors:?}"
        );
        result.expect("production task-shell startup and egress handshake")
    }

    /// Load the pinned bundle and Python-equipped runtime image named by the
    /// EnvironmentSpec fixture into a scoped Docker daemon first. Set
    /// COGNIA_TEST_EGRESS_ENVIRONMENT (JSON path), COGNIA_TEST_EGRESS_BUNDLE
    /// (registry/repository@sha256), COGNIA_TEST_EGRESS_ALLOWED_URL (HTTP 200),
    /// COGNIA_TEST_EGRESS_DENIED_URL (another HTTP host),
    /// COGNIA_TEST_EGRESS_DIRECT_IP and COGNIA_TEST_EGRESS_DNS_IP (scoped peers).
    /// Run: `cargo test --offline -p cognia-sandbox-pool --features docker real_docker_egress_ -- --ignored --test-threads=1`.
    #[cfg(feature = "docker")]
    #[tokio::test]
    #[ignore = "requires scoped real Docker and pinned bundle fixtures"]
    async fn real_docker_egress_allowed_200_and_denied_blocked() {
        let result = real_egress_fixture(
            r#"
import os, urllib.request, urllib.error
assert os.environ['NO_PROXY'] == 'localhost,127.0.0.1,::1'
assert os.environ['HTTP_PROXY'] == os.environ['http_proxy']
with urllib.request.urlopen(os.environ['ALLOWED_URL'], timeout=10) as response:
    assert response.status == 200
try:
    urllib.request.urlopen(os.environ['DENIED_URL'], timeout=10)
except urllib.error.HTTPError as error:
    assert error.code == 403, error
else:
    raise AssertionError('denied host passed the filtering proxy')
print('allowed=200 denied=403')
"#,
        )
        .await;
        assert_eq!(result.exit_code, Some(0), "{}", result.stderr);
        assert!(result.stdout.contains("allowed=200 denied=403"));
    }

    /// Uses the scoped pinned fixtures and run command documented on
    /// `real_docker_egress_allowed_200_and_denied_blocked`.
    /// Run: `cargo test --offline -p cognia-sandbox-pool --features docker real_docker_egress_ -- --ignored --test-threads=1`.
    #[cfg(feature = "docker")]
    #[tokio::test]
    #[ignore = "requires scoped real Docker and pinned bundle fixtures"]
    async fn real_docker_egress_direct_tcp_udp_dns_and_cleared_proxy_cannot_bypass() {
        let result = real_egress_fixture(r#"
import os, socket, urllib.request, urllib.error
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as stream:
    stream.settimeout(2)
    assert stream.connect_ex((os.environ['FIXTURE_IP'], 80)) != 0
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as dns:
    dns.settimeout(2)
    packet = bytes.fromhex('123401000001000000000000076578616d706c6503636f6d0000010001')
    try:
        dns.sendto(packet, (os.environ['DNS_IP'], 53))
        dns.recvfrom(512)
    except OSError:
        pass
    else:
        raise AssertionError('direct UDP DNS escaped network=none')
for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'):
    os.environ.pop(name, None)
try:
    urllib.request.build_opener(urllib.request.ProxyHandler({})).open(os.environ['ALLOWED_URL'], timeout=2)
except (urllib.error.URLError, OSError):
    pass
else:
    raise AssertionError('cleared proxy variables bypassed network=none')
print('tcp=blocked udp-dns=blocked cleared-proxy=blocked')
"#).await;
        assert_eq!(result.exit_code, Some(0), "{}", result.stderr);
        assert!(result
            .stdout
            .contains("tcp=blocked udp-dns=blocked cleared-proxy=blocked"));
    }
}

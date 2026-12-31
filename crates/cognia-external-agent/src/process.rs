//! External Agent Process Management
//!
//! Handles spawning and managing external agent processes.
//! Based on patterns from skill_seekers/service.rs and mcp/transport/stdio.rs
//!
//! Stdout/stderr are forwarded **event-driven**: each reader task pushes lines
//! straight to an [`ExternalAgentEventSink`] (the Tauri command layer emits the
//! `external-agent://*` events), and a per-process supervisor task awaits the
//! child and pushes the exit event. There is no polling loop and no per-tick
//! lock on the manager — this mirrors the native Claude sidecar reader in
//! `claude/sidecar.rs` instead of the old 50ms drain loop.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use std::collections::HashMap;
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, watch, RwLock};
use tokio::task::JoinHandle;
use tokio::time::Instant;

/// Messages queued for a child that is slow to read its stdin. A sender past
/// this bound waits; a stop or a status query never does.
const STDIN_QUEUE: usize = 16;

/// How long the exit event waits for output that is still in the pipes. Only a
/// descendant that kept them open past the process uses all of it.
const OUTPUT_DRAIN: Duration = Duration::from_secs(1);

/// Sink for process lifecycle events. The Tauri command layer implements this
/// to emit `external-agent://*` events; unit tests pass a collector.
///
/// Methods are synchronous and must not block — they are invoked from the
/// stdout/stderr reader tasks and the supervisor task on the hot path.
pub trait ExternalAgentEventSink: Send + Sync + 'static {
    /// A single line arrived on the process's stdout.
    fn stdout_line(&self, agent_id: &str, line: &str);
    /// A raw stdout chunk, base64-encoded, for agents spawned with
    /// [`ExternalAgentStdoutFraming::Raw`].
    ///
    /// Defaulted to a no-op so a sink that only cares about line framing — every
    /// test collector, and every agent other than `pi-rpc` — is unaffected.
    fn stdout_raw(&self, _agent_id: &str, _base64: &str) {}
    /// A single line arrived on the process's stderr.
    fn stderr_line(&self, agent_id: &str, line: &str);
    /// The process exited (naturally or via kill). `code`/`signal` mirror the
    /// previous poll-loop payload semantics.
    fn exited(&self, agent_id: &str, code: Option<i32>, signal: Option<String>);
    /// Where a spawn that asked for a runtime environment actually runs: the
    /// sandbox it got, or the fallback and why (ADR-0182). Emitted before the
    /// spawn returns, and only for spawns that carried a placement.
    ///
    /// Defaulted to a no-op for the same reason as [`Self::stdout_raw`].
    fn sandbox_placement(&self, _agent_id: &str, _placement: &serde_json::Value) {}
    /// What a remote sandbox pushed back when the agent's session ended
    /// (ADR-0221). Only spawns with a remote workspace emit it.
    ///
    /// Defaulted to a no-op for the same reason as [`Self::stdout_raw`].
    fn workspace_published(&self, _agent_id: &str, _publish: &serde_json::Value) {}
    /// What a sandboxed run got and did, once its process exited (ADR-0269
    /// C8). Only spawns that ran in a sandbox emit it, after their exit.
    ///
    /// Defaulted to a no-op for the same reason as [`Self::stdout_raw`]; a
    /// sink that wraps another must forward it.
    fn sandbox_receipt(
        &self,
        _agent_id: &str,
        _receipt: &crate::sandbox_receipt::SandboxRunReceipt,
    ) {
    }
}

/// Whether a forwarded external-agent stderr line is a known-transient,
/// self-healing diagnostic that must not surface as a host-level WARN.
///
/// codex-cli forwards its own `tracing` output to stderr, and the stderr
/// reader would otherwise log *every* line at WARN. Its models-manager cache
/// (`models_cache.json`) is refetched whenever the cache TTL expires or the
/// codex `client_version` changes (openai/codex Models Manager), so a
/// stale-schema cache — e.g. one written by a previous codex version that
/// predates a now-required field like `supports_reasoning_summaries` — logs an
/// ERROR and then heals itself on the very next refetch. That is a
/// codex-internal transient, not an external-agent failure, so it is demoted to
/// DEBUG; every other stderr line stays at WARN. The line is still forwarded to
/// the sink verbatim, so UI events are unaffected.
/// How an agent's stdout is delivered to the renderer.
///
/// Mirrors `ExternalAgentStdoutFraming` in
/// `cli/src/runtime/external/node-backend.ts` — the two hosts must offer the
/// same choice or an adapter works on one and hangs on the other.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExternalAgentStdoutFraming {
    /// `\n`-delimited lines on `external-agent://stdout`. What ACP, Codex and
    /// OpenCode have always used.
    #[default]
    Line,
    /// Undecoded bytes, base64-encoded, on `external-agent://stdout-raw`.
    ///
    /// Only `pi-rpc` opts in. Pi's JSONL frames are delimited by the `\n` BYTE
    /// alone, and its adapter owns a strict LF codec with frame/buffer ceilings;
    /// handing it pre-split lines would move those limits somewhere they cannot
    /// be enforced.
    Raw,
}

/// OS sandbox policy. Windows external agents have no OS sandbox; these fields
/// are inert there and do not claim network or filesystem enforcement.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExternalAgentSandboxPolicy {
    #[serde(default)]
    pub network: SandboxNetworkMode,
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
    #[serde(default)]
    pub readable_scope: SandboxReadableScope,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxNetworkMode {
    #[default]
    Full,
    Allowlist,
    Off,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxReadableScope {
    #[default]
    Home,
    Workspace,
}

impl ExternalAgentSandboxPolicy {
    pub fn validate(&self) -> Result<(), String> {
        cognia_exec_sandbox::launcher::validate_network_allowlist(&self.allowed_hosts)
    }
}

/// Configuration for spawning an external agent
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct ExternalAgentSpawnConfig {
    /// Unique identifier for this agent
    pub id: String,
    /// Command to execute
    pub command: String,
    /// Command arguments
    #[serde(default)]
    pub args: Vec<String>,
    /// Environment variables
    #[serde(default)]
    pub env: HashMap<String, String>,
    /// Working directory
    pub cwd: Option<String>,
    /// Stdout delivery mode; defaults to [`ExternalAgentStdoutFraming::Line`]
    /// so every existing caller and persisted payload keeps its behaviour.
    #[serde(default)]
    pub framing: ExternalAgentStdoutFraming,
    /// Run in the project's runtime environment instead of this host's
    /// execution path (ADR-0182/0183). Absent — every caller before runtime
    /// environments, and every project that selected none — takes today's
    /// path unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<crate::sandbox_routing_backend::SandboxPlacement>,
    #[serde(default, rename = "sandboxPolicy")]
    pub sandbox_policy: ExternalAgentSandboxPolicy,
}

/// State of an external agent process
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub enum ExternalAgentProcessState {
    Starting,
    Running,
    Stopping,
    Stopped,
    Failed,
}

/// Mutable runtime status shared between the process handle and its supervisor
/// task. Kept behind a short-lived `std::sync::Mutex` (never held across an
/// `.await`).
#[derive(Debug)]
struct RuntimeStatus {
    state: ExternalAgentProcessState,
    last_exit_code: Option<i32>,
    last_exit_signal: Option<String>,
}

/// One framed message on its way to the child's stdin.
struct StdinWrite {
    frame: Vec<u8>,
    written: oneshot::Sender<Result<(), String>>,
}

/// Information about a running external agent process.
///
/// Every method takes `&self` and none holds a lock across an `.await`: the
/// pipe belongs to a writer task, so a child that stops reading holds up its
/// senders and nothing else.
#[derive(Debug)]
pub struct ExternalAgentProcess {
    protected_siwc: bool,
    /// Process ID
    pub pid: Option<u32>,
    /// Configuration used to spawn
    config: ExternalAgentSpawnConfig,
    remote_origin: Option<String>,
    /// Queue of the task that owns the child's stdin.
    stdin: mpsc::Sender<StdinWrite>,
    /// One-shot kill request channel consumed by the supervisor task. Taken on
    /// `kill()`; dropping it (e.g. the manager is dropped) also triggers the
    /// supervisor's kill path.
    kill_tx: StdMutex<Option<oneshot::Sender<()>>>,
    /// Completion barrier published by the supervisor after it has removed the
    /// process registration and emitted the exit event.
    exit_rx: watch::Receiver<bool>,
    /// Shared runtime status, updated by the supervisor task on exit.
    runtime: Arc<StdMutex<RuntimeStatus>>,
}

impl ExternalAgentProcess {
    fn with_runtime<R>(&self, f: impl FnOnce(&mut RuntimeStatus) -> R) -> R {
        let mut guard = self.runtime.lock().expect("runtime status poisoned");
        f(&mut guard)
    }

    /// Get the process ID
    pub fn get_pid(&self) -> Option<u32> {
        self.pid
    }

    /// Get the spawn configuration
    pub fn get_config(&self) -> &ExternalAgentSpawnConfig {
        &self.config
    }

    /// Get the current state
    pub fn get_state(&self) -> ExternalAgentProcessState {
        self.with_runtime(|rt| rt.state.clone())
    }

    /// Record a caller's view of the process, unless it is already ending: the
    /// supervisor alone reports that, and the entry outlives the process until
    /// its output is drained.
    fn set_state(&self, state: ExternalAgentProcessState) {
        self.with_runtime(|rt| {
            if !matches!(
                rt.state,
                ExternalAgentProcessState::Stopping | ExternalAgentProcessState::Stopped
            ) {
                rt.state = state;
            }
        });
    }

    /// Transition to Running state
    pub fn set_running(&self) {
        self.set_state(ExternalAgentProcessState::Running);
    }

    /// Transition to Failed state with error message
    pub fn set_failed(&self) {
        self.set_state(ExternalAgentProcessState::Failed);
    }

    /// Send one message line to the process via stdin, and wait until the pipe
    /// took all of it.
    ///
    /// Once queued, the line is written whole even if this future is dropped,
    /// so a caller that gives up cannot leave half a frame in the stream. The
    /// process ending first fails the send.
    pub async fn send(&self, message: &str) -> Result<(), String> {
        let ended = || {
            format!(
                "Agent {} ended before it read the whole message",
                self.config.id
            )
        };
        let mut frame = Vec::with_capacity(message.len() + 1);
        frame.extend_from_slice(message.as_bytes());
        frame.push(b'\n');
        let (written, result) = oneshot::channel();
        self.stdin
            .send(StdinWrite { frame, written })
            .await
            .map_err(|_| ended())?;
        result.await.map_err(|_| ended())?
    }

    /// Whether the process is still considered live. The supervisor flips this
    /// to `Stopped` when the child exits, so no `try_wait` syscall is needed.
    pub fn is_running(&self) -> bool {
        self.with_runtime(|rt| {
            matches!(
                rt.state,
                ExternalAgentProcessState::Starting | ExternalAgentProcessState::Running
            )
        })
    }

    /// Request a kill and return a receiver for supervisor completion.
    ///
    /// Idempotent: every caller receives the same completion state, while only
    /// the first caller sends the kill request.
    pub fn kill(&self) -> watch::Receiver<bool> {
        self.set_state(ExternalAgentProcessState::Stopping);
        let request = self.kill_tx.lock().expect("kill request poisoned").take();
        if let Some(request) = request {
            let _ = request.send(());
        }
        self.exit_rx.clone()
    }

    /// Get process info as JSON-serializable value
    pub fn get_info(&self) -> serde_json::Value {
        let (state, exit_code, exit_signal) = self.with_runtime(|rt| {
            (
                rt.state.clone(),
                rt.last_exit_code,
                rt.last_exit_signal.clone(),
            )
        });
        let config = self.get_config();
        // Keep the launch environment private: process inspection is not a
        // credential transport, including structured per-session MCP configs.
        let public_env: HashMap<_, _> = config
            .env
            .iter()
            .filter(|(key, _)| {
                let name = key.to_ascii_uppercase();
                !crate::spawn_authority::credential_env_name(&name)
                    && !crate::launch_descriptor::is_secret_env(&name)
                    && !matches!(
                        name.as_str(),
                        "COGNIA_TOOLHOST_PI_MCP_SERVERS"
                            | "COGNIA_DSH_MCP_SERVERS"
                            | "COGNIA_DSH_MCP_CONFIGS"
                            | "COGNIA_GATEWAY_TASK_CONFIG"
                    )
            })
            .collect();
        serde_json::json!({
            "id": config.id,
            "originDeviceId": self.remote_origin,
            "pid": self.get_pid(),
            "state": state,
            "command": config.command,
            "args": config.args,
            "cwd": config.cwd,
            "env": public_env,
            "exitCode": exit_code,
            "exitSignal": exit_signal
        })
    }
}

/// Resolve the exit code + signal from a finished child status.
fn exit_info_from_status(status: std::process::ExitStatus) -> (Option<i32>, Option<String>) {
    let code = status.code();
    #[cfg(unix)]
    let signal = status.signal().map(|s| s.to_string());
    #[cfg(not(unix))]
    let signal = None;
    (code, signal)
}

/// Let a reader finish the output that was already written, then end it. After
/// this returns the task delivers nothing more.
async fn retire_reader(task: &mut JoinHandle<()>, deadline: Instant) {
    if tokio::time::timeout_at(deadline, &mut *task).await.is_err() {
        task.abort();
        let _ = task.await;
    }
}

/// Starts that have no process yet, by id, each with the signal cancelling it.
pub(crate) type PendingStarts = Arc<parking_lot::Mutex<HashMap<String, watch::Sender<bool>>>>;

/// Holds an id while its start is prepared, and frees it when dropped.
pub(crate) struct StartReservation {
    id: String,
    pending: PendingStarts,
    /// Cleared by an owner that removed the entry itself.
    pub(crate) armed: bool,
    /// Turns true when a stop cancels the start. A field, so it closes only
    /// after `drop` freed the id: a stop that waits for that can reuse the id.
    pub(crate) cancelled: watch::Receiver<bool>,
}

impl StartReservation {
    /// Reserve `id`, or `None` while another start holds it.
    pub(crate) fn take(pending: &PendingStarts, id: &str) -> Option<Self> {
        let mut starts = pending.lock();
        if starts.contains_key(id) {
            return None;
        }
        let (cancel, cancelled) = watch::channel(false);
        starts.insert(id.to_string(), cancel);
        Some(Self {
            id: id.to_string(),
            pending: Arc::clone(pending),
            armed: true,
            cancelled,
        })
    }
}

impl Drop for StartReservation {
    fn drop(&mut self) {
        if self.armed {
            self.pending.lock().remove(&self.id);
        }
    }
}

/// Manager for external agent processes
pub struct ExternalAgentProcessManager {
    processes: Arc<RwLock<HashMap<String, Arc<ExternalAgentProcess>>>>,
    starting: PendingStarts,
}

impl Default for ExternalAgentProcessManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ExternalAgentProcessManager {
    /// Create a new process manager
    pub fn new() -> Self {
        Self {
            processes: Arc::new(RwLock::new(HashMap::new())),
            starting: PendingStarts::default(),
        }
    }

    /// Spawn a new external agent process.
    ///
    /// `sink` receives stdout/stderr lines and the exit event as they happen.
    ///
    /// Preparing the launch can wait on other services, so [`Self::kill`]
    /// cancels a start that has no process yet: nothing runs after a stop.
    pub async fn spawn(
        &self,
        config: ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
    ) -> Result<String, String> {
        let id = config.id.clone();
        let Some(mut reservation) = StartReservation::take(&self.starting, &id) else {
            return Err(format!("Agent {id} is already running"));
        };
        tokio::select! {
            biased;
            _ = reservation.cancelled.wait_for(|cancelled| *cancelled) => {
                Err(format!("Agent {id} was stopped before it started"))
            }
            result = self.launch(config, sink) => result,
        }
    }

    async fn launch(
        &self,
        mut config: ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
    ) -> Result<String, String> {
        if host_process_refused(
            crate::spawn_authority::execution_admission().is_some(),
            cognia_core::deployment::deployment_mode(),
        ) {
            return Err(
                "execution_isolation_unavailable: multi-tenant execution cannot use a Host process"
                    .into(),
            );
        }
        crate::dsh_runtime::normalize_managed_launch(&mut config)?;
        let id = config.id.clone();
        // Register pending authority before the first await. Both desktop and
        // unwrapped headless local spawns pass this ownership boundary.
        let mut dsh_lease = config
            .env
            .get("COGNIA_DSH_RUNTIME_HOME")
            .map(|home| {
                let home = Path::new(home);
                if !home.is_absolute() {
                    return Err("DSH runtime home must be absolute".to_string());
                }
                let cwd = if let Some(cwd) = &config.cwd {
                    std::path::PathBuf::from(cwd)
                } else {
                    std::env::current_dir()
                        .map_err(|error| format!("cannot resolve DSH process cwd: {error}"))?
                };
                crate::dsh_runtime::assert_writable_scope(home, &cwd)?;
                if let Some(workspace) = config.env.get("COGNIA_DSH_WORKSPACE") {
                    crate::dsh_runtime::assert_writable_scope(home, Path::new(workspace))?;
                }
                let data_root = home
                    .parent()
                    .ok_or("DSH runtime home has no owning data root")?;
                crate::dsh_runtime::DshProcessLease::acquire(data_root, Some(&id))
            })
            .transpose()?;
        config.env.remove("COGNIA_DSH_PROCESS_LEASE");
        config.env.remove("COGNIA_DSH_PROCESS_LEASE_NONCE");

        // Check if already running
        {
            let processes = self.processes.read().await;
            if processes.contains_key(&id) {
                return Err(format!("Agent {} is already running", id));
            }
        }

        config = crate::native_bridge::harden_process_launch(config)?;
        let isolated = crate::launch_profile::LaunchProfile::of(&config.env)?.is_isolated();
        {
            let (engine, engine_args) =
                crate::launch_descriptor::unwrapped(&config.command, &config.args);
            crate::launch_descriptor::check_private_launch(engine, engine_args, isolated)?;
            // An isolated launch is confined by this host's sandbox launcher,
            // which hides the home and holds its private state root; a launch
            // that reaches this process table unwrapped has neither.
            if isolated && engine == config.command {
                return Err(
                    "engine_isolation_unsupported: an isolated launch needs this host's sandbox"
                        .into(),
                );
            }
        }
        blank_private_credentials(&mut config);
        crate::launch_descriptor::apply_platform_args(
            &config.command,
            &mut config.args,
            std::env::consts::OS,
        );

        // A private state root (ADR-0216) is honoured by every route that
        // reaches this process table. The desktop sandbox wrapper normally
        // resolves it first (and removes the key); an unwrapped local spawn —
        // the headless host's local-process backend — resolves it here, so the
        // env mapping holds even without the sandbox. Applying is idempotent:
        // a resolved config no longer carries the key.
        if config
            .env
            .contains_key(crate::state_isolation::AGENT_STATE_KEY_ENV)
        {
            let home = crate::state_isolation::host_home()
                .ok_or("State isolation requires a host home directory")?;
            crate::state_isolation::apply_state_isolation(
                &mut config,
                crate::state_isolation::host_agent_state_data_dir().as_deref(),
                &home,
            )
            .map_err(|error| {
                log::error!("Refusing external agent {id}: {error}");
                error
            })?;
        }

        log::info!(
            "Spawning external agent: id={}, command={}, args={:?}",
            id,
            config.command,
            config.args
        );

        // Preflight before the spawn: a bare `ENOENT` from `Command::spawn` is
        // ambiguous — it means *either* the program was not found *or* `cwd`
        // does not exist — and surfaces to the UI as the useless
        // "No such file or directory (os error 2)". Both causes are
        // user-fixable, so resolve them into distinct, actionable errors here.
        let program = match super::command_resolver::resolve_command_path(&config.command) {
            Some(path) => path.to_string_lossy().into_owned(),
            None => {
                let error = format!(
                    "Command not found: \"{}\". Install it, or set an absolute path as the agent's command. Searched PATH and the standard install locations (Homebrew, ~/.local/bin, npm/pnpm/bun/cargo global bins).",
                    config.command
                );
                log::error!("Failed to spawn external agent {}: {}", id, error);
                return Err(error);
            }
        };
        if let Some(cwd) = &config.cwd {
            if !std::path::Path::new(cwd).is_dir() {
                let error = format!(
                    "Working directory does not exist: \"{}\". Pick an existing folder for this agent.",
                    cwd
                );
                log::error!("Failed to spawn external agent {}: {}", id, error);
                return Err(error);
            }
        }

        // Launch the resolved absolute path (× PATHEXT on Windows), so bare
        // preset commands like `npx` / `opencode` that live as `.cmd` shims —
        // or a CLI in an install root the app's own PATH omits — actually
        // launch instead of failing with "program not found".
        let managed_gateway = config.env.contains_key(crate::gateway_task::PAYLOAD_ENV);
        let task_files = if managed_gateway {
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .ok_or("Gateway task requires a host home directory")?;
            crate::gateway_task::prepare(&mut config.env, std::path::Path::new(&home))?
        } else {
            None
        };
        let mcp_config = if config.env.contains_key(crate::mcp_config_file::PAYLOAD_ENV) {
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .ok_or("An engine MCP configuration requires a host home directory")?;
            crate::mcp_config_file::prepare(
                &mut config,
                std::path::Path::new(&home),
                &std::env::temp_dir(),
                |key| std::env::var_os(key).map(std::path::PathBuf::from),
            )?
        } else {
            None
        };
        let companion = crate::launch_descriptor::companion_for(Path::new(&program))?;
        let program = if companion.is_some() {
            Path::new(&program)
                .canonicalize()
                .map_err(|error| error.to_string())?
                .to_string_lossy()
                .into_owned()
        } else {
            program
        };
        let mut cmd = Command::new(&program);
        if let Some(companion) = companion {
            config.env.insert(
                companion.env.into(),
                companion.helper.to_string_lossy().into_owned(),
            );
        }
        // The child starts from what its launch inherits, never from the
        // Host's whole environment (ADR-0243 3C). A SIWC launch and a managed
        // gateway task get their credentials from the Host, so inherited
        // OPENAI/CODEX credentials, shell startup hooks and proxy destinations
        // cannot compete with them; the managed DSH launcher validates its
        // runtime home before importing plugins and inherits nothing. Any
        // other isolated launch keeps no credential, helper socket or owner root.
        let protected_siwc = config.env.contains_key("COGNIA_AGENT_SIWC_CAPABILITY");
        let dsh_runtime_home = config.env.get("COGNIA_DSH_RUNTIME_HOME").cloned();
        let inheritance = if dsh_runtime_home.is_some() {
            crate::launch_environment::Inheritance::None
        } else if managed_gateway || protected_siwc {
            crate::launch_environment::Inheritance::Essential
        } else if isolated {
            crate::launch_environment::Inheritance::Isolated
        } else {
            crate::launch_environment::Inheritance::Owner
        };
        let mut ambient = crate::launch_environment::inherited(inheritance, std::env::vars_os());
        review_engine_environment(&mut config, &mut ambient, isolated);
        config.env.remove(crate::launch_profile::ENGINE_PROFILE_ENV);
        cmd.env_clear().envs(ambient);
        if let Some(runtime_home) = dsh_runtime_home {
            config.env.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "PATH"
                        | "LANG"
                        | "LC_ALL"
                        | "LC_CTYPE"
                        | "TERM"
                        | "NO_COLOR"
                        | "FORCE_COLOR"
                        | "TZ"
                        | "TMPDIR"
                        | "DSH_HOME"
                        | "DEEPSEEK_API_KEY"
                        | "DEEPSEEK_BASE_URL"
                        | "COGNIA_GATEWAY_TASK_CONFIG"
                        | "COGNIA_GATEWAY_TOKEN"
                        | "COGNIA_PORT"
                        | "COGNIA_PORT_COUNT"
                        | "PORT"
                ) || key.starts_with("COGNIA_DSH_")
            });
            config.env.insert("HOME".to_string(), runtime_home);
        }
        cmd.args(&config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        // Hand the child the same directories the resolver searched, unless the
        // caller pinned its own PATH. Resolving the program to an absolute path
        // only fixes *our* lookup — the agent CLI then shells out to `node`,
        // `rg`, `git`, … through its own PATH, which under a Finder-launched
        // bundle is just the bare launchd set.
        if !config.env.contains_key("PATH") {
            if let Ok(path) = std::env::join_paths(super::command_resolver::search_dirs()) {
                cmd.env("PATH", path);
            }
        }

        // Set environment variables
        for (key, value) in &config.env {
            cmd.env(key, value);
        }
        if isolated {
            cmd.envs(crate::launch_environment::isolated_set());
        }
        // Resolve after all request filtering, including the env_clear gateway
        // and DSH paths. Allocation failure refuses the process creation.
        apply_workspace_command_env(&mut cmd, config.cwd.as_deref()).await?;
        // This authority is minted by the process owner after every other env overlay.
        cmd.env_remove("COGNIA_DSH_PROCESS_LEASE");
        cmd.env_remove("COGNIA_DSH_PROCESS_LEASE_NONCE");
        cmd.env(
            crate::left_running::PROCESS_ENV,
            crate::left_running::process_mark(&id),
        );
        if let Some(lease) = &dsh_lease {
            cmd.env("COGNIA_DSH_PROCESS_LEASE", lease.lease_id());
            cmd.env("COGNIA_DSH_PROCESS_LEASE_NONCE", lease.nonce());
        }
        if config.env.contains_key("COGNIA_DSH_RUNTIME_HOME") {
            // The child gets the key; retained process metadata must not.
            config.env.remove("DEEPSEEK_API_KEY");
            config.env.remove("DEEPSEEK_BASE_URL");
            config.env.remove("COGNIA_DSH_GATEWAY_TOKEN");
            config.env.remove("COGNIA_DSH_MCP_SERVERS");
            config.env.remove("COGNIA_DSH_MCP_CONFIGS");
        }
        if managed_gateway {
            // get_external_agent_info and retained process config are metadata,
            // never another retrieval API for the one-time gateway lease.
            config.env.remove("COGNIA_GATEWAY_TOKEN");
            config.env.remove("ANTHROPIC_AUTH_TOKEN");
            config.env.remove("OPENAI_API_KEY");
        }

        // Set working directory
        config.env.remove("COGNIA_AGENT_SIWC_CAPABILITY");
        if let Some(cwd) = &config.cwd {
            cmd.current_dir(cwd);
        }

        // On Windows, prevent window from showing
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

        // Put the child in its own process group (Unix) so killing it later
        // signals the whole tree — `npx` / `opencode serve` fork grandchildren
        // that would otherwise orphan. No-op on Windows.
        super::proc_group::apply_process_group(&mut cmd);

        // Spawn the process
        crate::native_bridge::validate_final_process_launch(&program, &config.args)?;
        // Reserve registration before spawning: cancellation must not land
        // between child creation and publication of its supervisor/lease.
        let mut registered_processes = self.processes.write().await;
        if registered_processes.contains_key(&id) {
            return Err(format!("Agent {} is already running", id));
        }
        let started = cognia_core::process_starts::check().and_then(|()| cmd.spawn());
        let mut child = started.map_err(|e| {
            log::error!("Failed to spawn external agent {}: {}", id, e);
            format!("Failed to spawn process: {}", e)
        })?;

        let pid = child.id();
        if let (Some(lease), Some(pid)) = (dsh_lease.as_mut(), pid) {
            if let Err(error) = lease.update_child_pid(pid) {
                super::proc_group::kill_process_group(Some(pid));
                let _ = child.kill().await;
                if child.wait().await.is_ok() {
                    if let Some(lease) = dsh_lease.take() {
                        lease.release_after_exit();
                    }
                }
                return Err(error);
            }
        }
        log::info!("External agent {} spawned with PID: {:?}", id, pid);

        // Get stdio handles
        let mut stdin = child.stdin.take().ok_or("Failed to capture stdin")?;
        let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
        let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

        // Spawn stdout reader task. Line framing pushes each line to the sink as
        // it arrives; raw framing forwards undecoded chunks so the adapter's own
        // codec decides where frames begin and end.
        let stdout_id = id.clone();
        let stdout_sink = sink.clone();
        let stdout_framing = config.framing;
        let mut stdout_task = tokio::spawn(async move {
            match stdout_framing {
                ExternalAgentStdoutFraming::Line => {
                    let mut reader = BufReader::new(stdout).lines();
                    while let Ok(Some(line)) = reader.next_line().await {
                        log::trace!("External agent {} stdout: {}", stdout_id, line);
                        stdout_sink.stdout_line(&stdout_id, &line);
                    }
                }
                ExternalAgentStdoutFraming::Raw => {
                    let mut reader = BufReader::new(stdout);
                    // Read whatever is available rather than filling the buffer:
                    // a request/response protocol must not wait for 8 KiB of
                    // traffic before the first frame is delivered.
                    let mut buffer = vec![0u8; 8192];
                    loop {
                        match reader.read(&mut buffer).await {
                            Ok(0) | Err(_) => break,
                            Ok(read) => {
                                log::trace!(
                                    "External agent {} stdout: {} raw bytes",
                                    stdout_id,
                                    read
                                );
                                stdout_sink.stdout_raw(&stdout_id, &BASE64.encode(&buffer[..read]));
                            }
                        }
                    }
                }
            }
        });

        // Spawn stderr reader task
        let stderr_id = id.clone();
        let stderr_sink = sink.clone();
        let mut stderr_task = tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if crate::launch_descriptor::is_stderr_noise(&line) {
                    log::debug!("External agent {} stderr (transient): {}", stderr_id, line);
                } else {
                    log::warn!("External agent {} stderr: {}", stderr_id, line);
                }
                stderr_sink.stderr_line(&stderr_id, &line);
            }
        });

        // Writer task: the only owner of the pipe. It ends with the last
        // sender, or when the supervisor aborts a write nobody will read.
        let (stdin_tx, mut stdin_rx) = mpsc::channel::<StdinWrite>(STDIN_QUEUE);
        let stdin_task = tokio::spawn(async move {
            while let Some(StdinWrite { frame, written }) = stdin_rx.recv().await {
                let result = async {
                    stdin.write_all(&frame).await?;
                    stdin.flush().await
                }
                .await
                .map_err(|error: std::io::Error| format!("Failed to write to stdin: {error}"));
                let _ = written.send(result);
            }
        });

        let runtime = Arc::new(StdMutex::new(RuntimeStatus {
            state: ExternalAgentProcessState::Starting,
            last_exit_code: None,
            last_exit_signal: None,
        }));

        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
        let (exit_tx, exit_rx) = watch::channel(false);

        // Register the process before starting the supervisor. A child that
        // exits immediately is then still removed through the same supervised
        // lifecycle as a long-running child.
        let process = Arc::new(ExternalAgentProcess {
            protected_siwc,
            remote_origin: crate::spawn_authority::current_origin(),
            pid,
            config,
            stdin: stdin_tx,
            kill_tx: StdMutex::new(Some(kill_tx)),
            exit_rx,
            runtime: runtime.clone(),
        });
        registered_processes.insert(id.clone(), process);
        drop(registered_processes);

        // Supervisor task: owns the child, awaits its exit (or a kill request),
        // records the final status, retires the reader tasks, then frees the id
        // and pushes the exit event. This is the single source of exit truth —
        // there is no separate poll loop.
        let supervisor_id = id.clone();
        let supervisor_runtime = runtime.clone();
        let supervisor_sink = sink.clone();
        let supervisor_pid = pid;
        // Weak, so dropping the manager still drops the kill senders.
        let supervisor_processes = Arc::downgrade(&self.processes);
        tokio::spawn(async move {
            let (code, signal, stop_requested) = tokio::select! {
                status = child.wait() => match status {
                    Ok(status) => {
                        let (c, s) = exit_info_from_status(status);
                        (c, s, false)
                    }
                    Err(_) => (None, None, false),
                },
                // `kill_rx` resolves on an explicit kill request *or* when the
                // sender is dropped (the manager is gone).
                _ = &mut kill_rx => {
                    // Signal the whole process group first (Unix) so forked
                    // grandchildren die too, then reap the leader. No-op on
                    // Windows, where `child.kill()` handles the leader.
                    super::proc_group::kill_process_group(supervisor_pid);
                    let _ = child.kill().await;
                    let resolved = child.wait().await.ok();
                    (resolved.and_then(|s| s.code()), Some("killed".to_string()), true)
                }
            };

            if let Ok(mut rt) = supervisor_runtime.lock() {
                rt.state = ExternalAgentProcessState::Stopped;
                rt.last_exit_code = code;
                rt.last_exit_signal = signal.clone();
            }

            stdin_task.abort();

            // MCP children can outlive an ACP process that exits or crashes.
            // Reap this launch's group before deleting its private config.
            if mcp_config.is_some() {
                super::proc_group::kill_process_group(supervisor_pid);
            }
            // The id stays registered until both readers have ended, so output
            // that is still on its way cannot reach a replacement under it.
            let retired = async {
                let deadline = Instant::now() + OUTPUT_DRAIN;
                retire_reader(&mut stdout_task, deadline).await;
                retire_reader(&mut stderr_task, deadline).await;
            };
            tokio::pin!(retired);
            tokio::select! {
                _ = &mut retired => {}
                // A stop that arrives now is for what the process left behind.
                _ = &mut kill_rx, if !stop_requested => {
                    super::proc_group::kill_process_group(supervisor_pid);
                    retired.await;
                }
            }
            drop(mcp_config);
            // Exit observers may immediately restart this task. Release its
            // private files and lock before publishing that lifecycle barrier.
            drop(task_files);
            if let Some(lease) = dsh_lease {
                // child.wait() is the exit authority. An unknown wait failure
                // retains the record conservatively while a PID is still live.
                if !supervisor_pid.is_some_and(crate::dsh_runtime::pid_is_live) {
                    lease.release_after_exit();
                }
            }
            // Published under the registry lock: an observer that respawns finds
            // the id free, and no replacement starts before this exit is out.
            let processes = supervisor_processes.upgrade();
            let mut registered = match processes.as_ref() {
                Some(processes) => Some(processes.write().await),
                None => None,
            };
            if let Some(registered) = registered.as_mut() {
                registered.remove(&supervisor_id);
            }
            supervisor_sink.exited(&supervisor_id, code, signal);
            drop(registered);
            let _ = exit_tx.send(true);
        });

        Ok(id)
    }

    /// Get a process by ID
    pub async fn get(&self, id: &str) -> Option<Arc<ExternalAgentProcess>> {
        let processes = self.processes.read().await;
        processes.get(id).cloned()
    }

    /// Send a message to a process
    pub async fn send(&self, id: &str, message: &str) -> Result<(), String> {
        let process = self
            .get(id)
            .await
            .ok_or(format!("Agent {} not found", id))?;
        if process.protected_siwc {
            return Err("SIWC processes require the account-bound SIWC command".into());
        }
        process.send(message).await
    }

    /// Native SIWC boundary has already checked owner and immutable routing.
    /// The generic process plane cannot invoke this credential-bearing child.
    pub async fn send_siwc(&self, id: &str, message: &str) -> Result<(), String> {
        let process = self.get(id).await.ok_or("siwc_process_missing")?;
        if !process.protected_siwc {
            return Err("siwc_process_mismatch".into());
        }
        process.send(message).await
    }

    /// Cancel a start that has no process yet and wait until it let go of the
    /// id. False when nothing was starting under it.
    async fn cancel_start(&self, id: &str) -> bool {
        let Some(cancel) = self.starting.lock().get(id).cloned() else {
            return false;
        };
        cancel.send_replace(true);
        cancel.closed().await;
        true
    }

    /// Kill a process, or cancel the start that would have created it
    pub async fn kill(&self, id: &str) -> Result<(), String> {
        let cancelled = self.cancel_start(id).await;
        // The start may have crossed into a process before it saw the signal,
        // or been a duplicate of one that already runs.
        let Some(process) = self.get(id).await else {
            return if cancelled {
                Ok(())
            } else {
                Err(format!("Agent {id} not found"))
            };
        };
        let mut exit_rx = process.kill();
        while !*exit_rx.borrow() {
            exit_rx
                .changed()
                .await
                .map_err(|_| format!("Agent {} supervisor stopped before exit cleanup", id))?;
        }

        log::info!("External agent {} killed", id);
        Ok(())
    }

    /// Kill all processes
    pub async fn kill_all(&self) -> Result<(), String> {
        let ids = self.list().await;
        // Together, so one process that is slow to end does not hold up the rest.
        futures_util::future::join_all(ids.iter().map(|id| async move {
            if let Err(e) = self.kill(id).await {
                log::error!("Failed to kill agent {}: {}", id, e);
            }
        }))
        .await;

        Ok(())
    }

    /// Get list of all process IDs, starts that have no process yet included
    pub async fn list(&self) -> Vec<String> {
        // Starts first: one keeps its reservation until its process is
        // registered, so in this order it is seen in at least one of the two.
        let mut ids: Vec<String> = self.starting.lock().keys().cloned().collect();
        ids.extend(self.processes.read().await.keys().cloned());
        ids.sort();
        ids.dedup();
        ids
    }

    /// What an agent has running besides its own processes, see [`crate::left_running`].
    pub async fn left_running(
        &self,
        query: crate::left_running::AgentProcessQuery,
    ) -> Option<Vec<String>> {
        let leaders: Vec<u32> = self
            .processes
            .read()
            .await
            .iter()
            .filter(|(id, process)| {
                crate::left_running::belongs_to(id, &query.agent_id)
                    && process.get_state() != ExternalAgentProcessState::Stopped
            })
            .filter_map(|(_, process)| process.pid)
            .collect();
        tokio::task::spawn_blocking(move || crate::left_running::list(&query, &leaders))
            .await
            .ok()
    }

    /// Get status of a process
    pub async fn status(&self, id: &str) -> Option<ExternalAgentProcessState> {
        let starting = self.starting.lock().contains_key(id);
        match self.get(id).await {
            Some(process) => Some(process.get_state()),
            None => starting.then_some(ExternalAgentProcessState::Starting),
        }
    }

    /// Check if a process is still running
    pub async fn is_running(&self, id: &str) -> Result<bool, String> {
        let process = self
            .get(id)
            .await
            .ok_or(format!("Agent {} not found", id))?;
        Ok(process.is_running())
    }

    /// Get detailed info about a process
    pub async fn get_info(&self, id: &str) -> Result<serde_json::Value, String> {
        let process = self
            .get(id)
            .await
            .ok_or(format!("Agent {} not found", id))?;
        Ok(process.get_info())
    }

    /// Transition a process to Running state
    pub async fn set_running(&self, id: &str) -> Result<(), String> {
        let process = self
            .get(id)
            .await
            .ok_or(format!("Agent {} not found", id))?;
        process.set_running();
        Ok(())
    }

    /// Transition a process to Failed state
    pub async fn set_failed(&self, id: &str) -> Result<(), String> {
        let process = self
            .get(id)
            .await
            .ok_or(format!("Agent {} not found", id))?;
        process.set_failed();
        Ok(())
    }
}

fn private_launch(config: &ExternalAgentSpawnConfig) -> bool {
    config
        .env
        .contains_key(crate::state_isolation::AGENT_STATE_KEY_ENV)
        || crate::launch_profile::isolated(&config.env)
}

/// A private launch starts without the host's credentials for its engine
/// unless the configuration supplies them; an explicit empty value opts out
/// too. Called before the sandbox and state-root wrappers consume the
/// isolation request.
pub(crate) fn blank_private_credentials(config: &mut ExternalAgentSpawnConfig) {
    let private = private_launch(config);
    let (command, args) = (config.command.clone(), config.args.clone());
    crate::launch_descriptor::blank_private_credentials(&command, &args, &mut config.env, private);
}

/// Keep each engine's reviewed env families to their reviewed keys: from the
/// request always, and from the host outside a private launch.
fn review_engine_environment(
    config: &mut ExternalAgentSpawnConfig,
    inherited: &mut Vec<(String, std::ffi::OsString)>,
    private: bool,
) {
    let (engine, engine_args) = crate::launch_descriptor::unwrapped(&config.command, &config.args);
    let (engine, engine_args) = (engine.to_string(), engine_args.to_vec());
    inherited.retain(|(key, _)| {
        !crate::launch_descriptor::reviewed_env_refused(&engine, &engine_args, key, true, private)
    });
    config.env.retain(|key, _| {
        !crate::launch_descriptor::reviewed_env_refused(&engine, &engine_args, key, false, private)
    });
}

/// A tenant's execution, or any execution on a multi-tenant Host, never runs
/// as a Host process. The mode is read through the shared parser, so an alias
/// or an invalid value refuses here exactly as it does everywhere else.
fn host_process_refused(
    admitted_tenant_execution: bool,
    mode: cognia_core::deployment::DeploymentMode,
) -> bool {
    admitted_tenant_execution || mode == cognia_core::deployment::DeploymentMode::MultiTenant
}

#[cfg(test)]
mod tests {
    #[test]
    fn bridge_hardening_preserves_ordinary_process_config() {
        let config: crate::process::ExternalAgentSpawnConfig = serde_json::from_value(serde_json::json!({
            "id":"ordinary-codex", "command":"codex", "args":["app-server"], "env":{"CODEX_HOME":"/owned/codex"}
        })).unwrap();
        let hardened = crate::native_bridge::harden_process_launch(config).unwrap();
        assert_eq!(hardened.command, "codex");
        assert_eq!(hardened.args, ["app-server"]);
        assert_eq!(hardened.env["CODEX_HOME"], "/owned/codex");
        assert!(crate::native_bridge::validate_final_process_launch(
            &hardened.command,
            &hardened.args
        )
        .is_ok());
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_spawn_uses_the_release_companion_instead_of_a_caller_override() {
        use std::os::unix::fs::PermissionsExt;
        let cwd = crate::workspace_env_fixture("none");
        let server = cwd.path().join("agy_acp_server.par");
        let helper = cwd.path().join("localharness_external");
        std::fs::write(
            &server,
            "#!/bin/sh\nprintf '%s\\n' \"$ANTIGRAVITY_HARNESS_PATH\"\ncat\n",
        )
        .unwrap();
        std::fs::write(&helper, "#!/bin/sh\n").unwrap();
        for path in [&server, &helper] {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut request = echo_config("antigravity-helper");
        request.command = server.to_string_lossy().into_owned();
        request.cwd = Some(cwd.path().to_string_lossy().into_owned());
        request.env.insert(
            "ANTIGRAVITY_HARNESS_PATH".into(),
            "/untrusted/helper".into(),
        );
        let manager = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        manager.spawn(request, sink.clone()).await.unwrap();
        for _ in 0..200 {
            if !sink.stdout.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            manager.kill("antigravity-helper"),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            sink.stdout.lock().unwrap().first().map(String::as_str),
            Some(helper.canonicalize().unwrap().to_str().unwrap())
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_isolated_antigravity_launch_refuses_before_spawning_or_reading_keychain() {
        let manager = ExternalAgentProcessManager::new();
        let mut request = echo_config("antigravity-bot");
        request.command = crate::sandbox::launcher_file_name(std::env::consts::OS).into();
        request.args = vec!["--".into(), "agy_acp_server.par".into()];
        request.env.insert(
            crate::launch_profile::ENGINE_PROFILE_ENV.into(),
            PROFILE.into(),
        );
        let error = manager
            .spawn(request, Arc::new(CollectorSink::default()))
            .await
            .unwrap_err();
        assert!(
            error.contains("native keychain accounts are shared"),
            "{error}"
        );
        assert!(manager.list().await.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_isolated_launch_outside_the_sandbox_refuses_and_a_malformed_profile_too() {
        let manager = ExternalAgentProcessManager::new();
        let mut request = echo_config("isolated-unwrapped");
        request.env.insert(
            crate::launch_profile::ENGINE_PROFILE_ENV.into(),
            PROFILE.into(),
        );
        let error = manager
            .spawn(request.clone(), Arc::new(CollectorSink::default()))
            .await
            .unwrap_err();
        assert!(
            error.starts_with("engine_isolation_unsupported:"),
            "{error}"
        );
        request.env.insert(
            crate::launch_profile::ENGINE_PROFILE_ENV.into(),
            "{}".into(),
        );
        let error = manager
            .spawn(request, Arc::new(CollectorSink::default()))
            .await
            .unwrap_err();
        assert!(error.contains("invalid COGNIA_ENGINE_PROFILE"), "{error}");
        assert!(manager.list().await.is_empty());
    }

    #[tokio::test]
    async fn p4_admitted_tenant_execution_refuses_the_host_process_path() {
        use crate::spawn_authority::{
            with_execution_admission, ExecutionAdmission, PlacementBinding,
        };
        let decision = ExecutionAdmission {
            binding: PlacementBinding {
                org_id: "org_a".into(),
                workspace_id: "w".into(),
                actor_user_id: "usr_a".into(),
                run_id: "run".into(),
            },
            actions: vec!["execution.request".into(), "workspace.write".into()],
        };
        let manager = ExternalAgentProcessManager::new();
        let error = with_execution_admission(
            Some(decision),
            manager.spawn(echo_config("tenant"), Arc::new(CollectorSink::default())),
        )
        .await
        .unwrap_err();
        assert!(error.starts_with("execution_isolation_unavailable:"));
        assert!(manager.list().await.is_empty());
    }
    #[test]
    fn host_process_refusal_reads_the_shared_mode() {
        use cognia_core::deployment::{mode_from, DeploymentMode};
        assert!(super::host_process_refused(
            true,
            DeploymentMode::SingleUser
        ));
        assert!(!super::host_process_refused(false, mode_from(None)));
        // The aliases and the fail-closed default the old exact match missed.
        for value in [
            "multi-tenant",
            "cloud",
            "Multi-Tenant",
            "multi_tenant",
            "typo",
        ] {
            assert!(
                super::host_process_refused(false, mode_from(Some(value))),
                "{value}"
            );
        }
        assert!(!super::host_process_refused(
            false,
            mode_from(Some("single-user"))
        ));
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn siwc_child_has_no_generic_send_or_retained_capability() {
        let cwd = crate::workspace_env_fixture("none");
        let manager = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let mut config = echo_config("siwc-owned-fixture");
        config.cwd = Some(cwd.path().to_string_lossy().into_owned());
        config.env.insert(
            "COGNIA_AGENT_SIWC_CAPABILITY".into(),
            "synthetic-local-capability".into(),
        );
        manager.spawn(config, sink.clone()).await.unwrap();
        assert!(manager
            .send("siwc-owned-fixture", "forbidden")
            .await
            .unwrap_err()
            .contains("account-bound"));
        let info = manager.get_info("siwc-owned-fixture").await.unwrap();
        assert!(!info.to_string().contains("synthetic-local-capability"));
        manager
            .send_siwc("siwc-owned-fixture", "native-owner")
            .await
            .unwrap();
        for _ in 0..100 {
            if sink
                .stdout
                .lock()
                .unwrap()
                .iter()
                .any(|line| line == "native-owner")
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let observed = sink
            .stdout
            .lock()
            .unwrap()
            .iter()
            .any(|line| line == "native-owner");
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            manager.kill("siwc-owned-fixture"),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(observed);
    }
    #[test]
    fn siwc_environment_clears_inherited_credentials_and_keeps_runtime_only() {
        let ambient = [
            ("OPENAI_API_KEY", "synthetic"),
            ("CODEX_AUTH_TOKEN", "synthetic"),
            ("NODE_OPTIONS", "synthetic"),
            ("PATH", "/usr/bin"),
        ]
        .map(|(key, value)| {
            (
                std::ffi::OsString::from(key),
                std::ffi::OsString::from(value),
            )
        });
        let kept = crate::launch_environment::inherited(
            crate::launch_environment::Inheritance::Essential,
            ambient,
        );
        assert_eq!(
            kept.iter().map(|(key, _)| key.as_str()).collect::<Vec<_>>(),
            ["PATH"]
        );
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn workspace_env_is_last_in_inherited_and_dsh_processes() {
        for isolated in [false, true] {
            for kind in ["some", "none", "error"] {
                let cwd = crate::workspace_env_fixture(kind);
                let runtime_data = tempfile::tempdir().unwrap();
                let manager = ExternalAgentProcessManager::new();
                let sink = Arc::new(CollectorSink::default());
                let mut config = if isolated {
                    dsh_fixture_config(
                        runtime_data.path(),
                        "port-env",
                        "for (const [k,v] of Object.entries(process.env)) console.log(k+'='+v)",
                    )
                } else {
                    let mut config = echo_config("port-env");
                    config.command = "/usr/bin/env".into();
                    config.args.clear();
                    config
                };
                config.cwd = Some(cwd.path().to_string_lossy().into_owned());
                config.env.insert("PORT".into(), "user-port".into());
                if isolated {
                    config.env.insert(
                        "COGNIA_DSH_RUNTIME_HOME".into(),
                        runtime_data
                            .path()
                            .join("deepseek-harness")
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
                let result = manager.spawn(config, sink.clone()).await;
                if kind == "error" {
                    assert!(result.unwrap_err().contains("fixture port range exhausted"));
                    assert!(manager.list().await.is_empty());
                    continue;
                }
                result.unwrap();
                for _ in 0..200 {
                    if sink.exited.lock().unwrap().is_some() {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                }
                let output = sink.stdout.lock().unwrap();
                if kind == "some" {
                    for line in ["PORT=41000", "COGNIA_PORT=41000", "COGNIA_PORT_COUNT=10"] {
                        assert!(
                            output.iter().any(|actual| actual == line),
                            "missing trusted port entry {line}"
                        );
                    }
                    assert!(!output.iter().any(|line| line == "PORT=user-port"));
                } else {
                    assert!(output.iter().any(|line| line == "PORT=user-port"));
                    assert!(!output.iter().any(|line| line.starts_with("COGNIA_PORT=")));
                }
            }
        }
    }

    #[test]
    fn sandbox_policy_wire_defaults_and_camel_case() {
        let mut value = serde_json::json!({"id":"agent", "command":"codex"});
        let legacy: ExternalAgentSpawnConfig = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(legacy.sandbox_policy, ExternalAgentSandboxPolicy::default());
        value["sandboxPolicy"] = serde_json::json!({"network":"allowlist", "allowedHosts":["api.example.com"], "readableScope":"workspace"});
        let config: ExternalAgentSpawnConfig = serde_json::from_value(value).unwrap();
        assert_eq!(config.sandbox_policy.network, SandboxNetworkMode::Allowlist);
        assert_eq!(
            config.sandbox_policy.readable_scope,
            SandboxReadableScope::Workspace
        );
        assert_eq!(
            serde_json::to_value(config).unwrap()["sandboxPolicy"]["allowedHosts"],
            serde_json::json!(["api.example.com"])
        );
        assert!(serde_json::from_value::<ExternalAgentSandboxPolicy>(
            serde_json::json!({"network":"bogus"})
        )
        .is_err());
    }

    #[test]
    fn workspace_env_applies_after_cleared_gateway_environment() {
        let mut command = Command::new("fixture");
        command.env_clear().env("PORT", "user-port");
        apply_resolved_workspace_command_env(
            &mut command,
            Ok(Some(std::collections::BTreeMap::from([
                ("PORT".into(), "41000".into()),
                ("COGNIA_PORT".into(), "41000".into()),
                ("COGNIA_PORT_COUNT".into(), "10".into()),
            ]))),
        )
        .unwrap();
        let env: std::collections::BTreeMap<_, _> = command.as_std().get_envs().collect();
        assert_eq!(
            env[std::ffi::OsStr::new("PORT")],
            Some(std::ffi::OsStr::new("41000"))
        );
        assert_eq!(env.len(), 3);
    }

    #[test]
    fn grok_private_credentials_mask_ambient_keys_but_preserve_explicit_values() {
        for isolation in [
            None,
            Some((crate::state_isolation::AGENT_STATE_KEY_ENV, "cfg")),
            Some((crate::launch_profile::ENGINE_PROFILE_ENV, PROFILE)),
        ] {
            for explicit in [None, Some("explicit-fixture"), Some("")] {
                let mut config = echo_config("grok-env");
                config.command = "grok".into();
                if let Some((key, value)) = isolation {
                    config.env.insert(key.into(), value.into());
                }
                if let Some(value) = explicit {
                    config.env.insert("XAI_API_KEY".into(), value.into());
                }
                blank_private_credentials(&mut config);
                let mut command = Command::new("fixture");
                command.env("XAI_API_KEY", "ambient-fixture");
                command.envs(&config.env);
                let env: std::collections::BTreeMap<_, _> = command.as_std().get_envs().collect();
                let expected = explicit.unwrap_or(if isolation.is_some() {
                    ""
                } else {
                    "ambient-fixture"
                });
                assert_eq!(
                    env[std::ffi::OsStr::new("XAI_API_KEY")],
                    Some(std::ffi::OsStr::new(expected))
                );
            }
        }
    }

    fn inherited(keys: &[&str]) -> Vec<(String, std::ffi::OsString)> {
        keys.iter()
            .map(|key| (key.to_string(), "ambient".into()))
            .collect()
    }

    fn names(inherited: &[(String, std::ffi::OsString)]) -> Vec<&str> {
        inherited.iter().map(|(key, _)| key.as_str()).collect()
    }

    #[test]
    fn kimi_environment_filters_ambient_identity_hooks_and_bot_credentials() {
        for bot in [false, true] {
            let mut config = echo_config("kimi-env");
            config.command = crate::sandbox::launcher_file_name(std::env::consts::OS).into();
            config.args = vec!["--".into(), "kimi".into(), "acp".into()];
            config.env.extend([
                ("KIMI_CODE_HOME".into(), "/owned/kimi".into()),
                ("KIMI_MODEL_API_KEY".into(), "explicit-fixture".into()),
                ("KIMI_OAUTH_HOST".into(), "unreviewed".into()),
            ]);
            let mut ambient = inherited(&[
                "KIMI_CODE_HOME",
                "KIMI_MODEL_API_KEY",
                "KIMI_OAUTH_HOST",
                "KIMI_CODE_USER_AGENT",
                "KIMI_BIN_PATH",
            ]);
            review_engine_environment(&mut config, &mut ambient, bot);
            let kept = names(&ambient);
            for key in ["KIMI_OAUTH_HOST", "KIMI_CODE_USER_AGENT", "KIMI_BIN_PATH"] {
                assert!(!kept.contains(&key));
            }
            assert_eq!(kept.contains(&"KIMI_MODEL_API_KEY"), !bot);
            assert_eq!(config.env["KIMI_CODE_HOME"], "/owned/kimi");
            assert_eq!(config.env["KIMI_MODEL_API_KEY"], "explicit-fixture");
            assert!(!config.env.contains_key("KIMI_OAUTH_HOST"));
        }
    }

    #[test]
    fn aider_takes_reviewed_settings_from_the_request_only() {
        let mut config = echo_config("aider-env");
        config.command = "aider".into();
        config.env.extend([
            ("AIDER_MODEL".into(), "deepseek/test".into()),
            ("AIDER_LOAD".into(), "commands".into()),
        ]);
        let mut ambient = inherited(&["AIDER_MODEL", "AIDER_LOAD"]);
        review_engine_environment(&mut config, &mut ambient, false);
        assert!(ambient.is_empty());
        assert_eq!(config.env["AIDER_MODEL"], "deepseek/test");
        assert!(!config.env.contains_key("AIDER_LOAD"));
    }

    #[test]
    fn other_engines_keep_their_environment_unreviewed() {
        let mut config = echo_config("codex-env");
        config.command = "codex".into();
        config
            .env
            .insert("KIMI_OAUTH_HOST".into(), "unrelated".into());
        let mut ambient = inherited(&["AIDER_MODEL"]);
        review_engine_environment(&mut config, &mut ambient, false);
        assert_eq!(names(&ambient), ["AIDER_MODEL"]);
        assert!(config.env.contains_key("KIMI_OAUTH_HOST"));
    }
    use super::*;

    const PROFILE: &str = r#"{"kind":"isolated","key":"bot-1","reason":"bot"}"#;

    /// Test sink that records everything the process emits.
    #[derive(Default)]
    struct CollectorSink {
        stdout: StdMutex<Vec<String>>,
        stdout_raw: StdMutex<Vec<String>>,
        stderr: StdMutex<Vec<String>>,
        exited: StdMutex<Option<(Option<i32>, Option<String>)>>,
    }

    impl ExternalAgentEventSink for CollectorSink {
        fn stdout_line(&self, _agent_id: &str, line: &str) {
            self.stdout.lock().unwrap().push(line.to_string());
        }
        fn stdout_raw(&self, _agent_id: &str, base64: &str) {
            self.stdout_raw.lock().unwrap().push(base64.to_string());
        }
        fn stderr_line(&self, _agent_id: &str, line: &str) {
            self.stderr.lock().unwrap().push(line.to_string());
        }
        fn exited(&self, _agent_id: &str, code: Option<i32>, signal: Option<String>) {
            *self.exited.lock().unwrap() = Some((code, signal));
        }
    }

    #[cfg(unix)]
    fn noop_sink() -> Arc<dyn ExternalAgentEventSink> {
        Arc::new(CollectorSink::default())
    }

    #[test]
    fn spawn_config_defaults_args_and_env() {
        let cfg: ExternalAgentSpawnConfig =
            serde_json::from_str(r#"{"id":"a","command":"echo"}"#).expect("parse minimal config");
        assert_eq!(cfg.id, "a");
        assert_eq!(cfg.command, "echo");
        assert!(cfg.args.is_empty());
        assert!(cfg.env.is_empty());
        assert!(cfg.cwd.is_none());
    }

    #[tokio::test]
    async fn unknown_agent_ops_return_not_found() {
        let mgr = ExternalAgentProcessManager::new();
        assert!(mgr.send("ghost", "x").await.is_err());
        assert!(mgr.kill("ghost").await.is_err());
        assert!(mgr.is_running("ghost").await.is_err());
        assert!(mgr.get_info("ghost").await.is_err());
        assert!(mgr.set_running("ghost").await.is_err());
        assert!(mgr.set_failed("ghost").await.is_err());
        assert!(mgr.status("ghost").await.is_none());
        assert!(mgr.get("ghost").await.is_none());
        assert!(mgr.list().await.is_empty());
    }

    /// Tests that start it are gated to unix, which has `cat`.
    fn echo_config(id: &str) -> ExternalAgentSpawnConfig {
        ExternalAgentSpawnConfig {
            id: id.to_string(),
            command: "cat".to_string(), // reads stdin; stays alive until killed
            args: vec![],
            env: HashMap::new(),
            cwd: None,
            framing: Default::default(),
            sandbox_policy: Default::default(),
            sandbox: None,
        }
    }

    #[cfg(unix)]
    fn dsh_fixture_config(data_root: &Path, id: &str, script: &str) -> ExternalAgentSpawnConfig {
        let runtime = data_root.join("deepseek-harness");
        std::fs::create_dir_all(&runtime).unwrap();
        let launcher = runtime.join("launcher.mjs");
        let composition = runtime.join("host.sdk-readonly.yml");
        std::fs::write(&launcher, script).unwrap();
        std::fs::write(&composition, "fixture").unwrap();
        let mut config = echo_config(id);
        config.command = crate::command_resolver::resolve_command_path("node")
            .expect("managed DSH process tests require Node")
            .to_string_lossy()
            .into_owned();
        config.args = vec![
            launcher.to_string_lossy().into_owned(),
            composition.to_string_lossy().into_owned(),
        ];
        config
    }

    /// The process table refuses a state key it cannot honour instead of
    /// launching the agent on the user's own login. Both refusals happen
    /// before any directory is created or any child starts.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unresolvable_state_key_refuses_the_local_spawn() {
        let manager = ExternalAgentProcessManager::new();
        let mut unsupported = echo_config("isolated-cat");
        unsupported.env.insert(
            crate::state_isolation::AGENT_STATE_KEY_ENV.into(),
            "cfg".into(),
        );
        let error = manager
            .spawn(unsupported, Arc::new(CollectorSink::default()))
            .await
            .unwrap_err();
        assert_eq!(error, "state isolation unsupported for cat");

        let mut invalid = echo_config("isolated-bad-key");
        invalid.env.insert(
            crate::state_isolation::AGENT_STATE_KEY_ENV.into(),
            "../escape".into(),
        );
        let error = manager
            .spawn(invalid, Arc::new(CollectorSink::default()))
            .await
            .unwrap_err();
        assert!(error.contains("invalid"), "{error}");
        assert!(manager.list().await.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn lists_what_an_agent_left_running_after_it_lost_every_link() {
        let directory = tempfile::tempdir().unwrap();
        let sink = Arc::new(CollectorSink::default());
        let manager = ExternalAgentProcessManager::new();
        let mut config = echo_config("agent:session");
        config.command = "sh".into();
        // The subshell ends at once, so `sleep` loses its parent.
        config.args = vec![
            "-c".into(),
            "read go; (sleep 60 >/dev/null 2>&1 & echo $!); exec cat".into(),
        ];
        config.cwd = Some(directory.path().to_string_lossy().into_owned());
        manager.spawn(config, sink.clone()).await.unwrap();
        let list = |agent_id: &str, known: &[String]| {
            manager.left_running(crate::left_running::AgentProcessQuery {
                agent_id: agent_id.into(),
                workspace: Some(directory.path().to_owned()),
                known: known.to_vec(),
            })
        };
        assert_eq!(list("agent", &[]).await, Some(vec![]));

        manager.send("agent:session", "go").await.unwrap();
        let pid = loop {
            if let Some(pid) = sink.stdout.lock().unwrap().first().cloned() {
                break pid;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        let left = list("agent", &[]).await.unwrap();
        assert_eq!(left.len(), 1, "{left:?}");
        assert!(left[0].starts_with(&format!("{pid}@")), "{left:?}");

        // SAFETY: ends the process this test started.
        unsafe { libc::kill(pid.parse().unwrap(), libc::SIGKILL) };
        while !list("agent", &left).await.unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        manager.kill("agent:session").await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn process_origin_comes_from_server_context_not_launch_environment() {
        let manager = ExternalAgentProcessManager::new();
        let mut config = echo_config("origin-bound-agent");
        config
            .env
            .insert("originDeviceId".into(), "forged-device".into());
        crate::spawn_authority::with_remote_origin(
            "paired-device",
            manager.spawn(config, Arc::new(CollectorSink::default())),
        )
        .await
        .unwrap();
        let info = manager.get_info("origin-bound-agent").await.unwrap();
        manager.kill("origin-bound-agent").await.unwrap();
        assert_eq!(info["originDeviceId"], "paired-device");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn process_info_omits_hosted_agent_credentials() {
        let manager = ExternalAgentProcessManager::new();
        let mut config = echo_config("hosted-agent-secrets");
        config.env = HashMap::from([
            (
                "OPENCODE_SERVER_PASSWORD".into(),
                "private-server-password".into(),
            ),
            (
                "OPENCODE_CONFIG_CONTENT".into(),
                r#"{"mcp":{"token":"private-mcp-token"}}"#.into(),
            ),
            (
                "COGNIA_TOOLHOST_PI_MCP_SERVERS".into(),
                "private-pi-mcp-config".into(),
            ),
            (
                "COGNIA_TOOLHOST_TOKEN".into(),
                "private-broker-token".into(),
            ),
            ("OPENAI_API_KEY".into(), "private-provider-key".into()),
            ("RUNTIME_LABEL".into(), "visible-label".into()),
        ]);
        manager
            .spawn(config, Arc::new(CollectorSink::default()))
            .await
            .unwrap();
        let info = manager.get_info("hosted-agent-secrets").await.unwrap();
        manager.kill("hosted-agent-secrets").await.unwrap();
        assert!(
            !info.to_string().contains("private-"),
            "credentials exposed in process metadata"
        );
        assert_eq!(info["env"]["RUNTIME_LABEL"], "visible-label");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dsh_unwrapped_local_spawn_rejects_workspace_overlap_with_host_authority() {
        let root = tempfile::tempdir().unwrap();
        let sibling = root.path().join("workspaces/project");
        std::fs::create_dir_all(&sibling).unwrap();
        for (cwd, workspace) in [
            (root.path(), sibling.as_path()),
            (sibling.as_path(), root.path()),
        ] {
            let manager = ExternalAgentProcessManager::new();
            let mut config =
                dsh_fixture_config(root.path(), "dsh-unwrapped-scope", "process.stdin.resume()");
            config.cwd = Some(cwd.to_string_lossy().into_owned());
            config.env.insert(
                "COGNIA_DSH_RUNTIME_HOME".into(),
                root.path()
                    .join("deepseek-harness")
                    .to_string_lossy()
                    .into_owned(),
            );
            config.env.insert(
                "COGNIA_DSH_WORKSPACE".into(),
                workspace.to_string_lossy().into_owned(),
            );
            let result = manager.spawn(config, noop_sink()).await;
            if result.is_ok() {
                manager.kill("dsh-unwrapped-scope").await.unwrap();
            }
            assert!(
                result.is_err(),
                "unwrapped local launches cannot grant workspace writes over host authority"
            );
            assert!(manager.list().await.is_empty());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dsh_started_and_killed_spawns_keep_maintenance_blocked_until_next_boot() {
        let root = tempfile::tempdir().unwrap();
        let manager = ExternalAgentProcessManager::new();
        let config =
            dsh_fixture_config(root.path(), "dsh-lease-lifecycle", "process.stdin.resume()");
        assert!(
            config.env.is_empty(),
            "the real invocation must establish managed ownership without tags"
        );
        let registration = manager.processes.write().await;
        let mut spawning = Box::pin(manager.spawn(config.clone(), noop_sink()));
        std::future::poll_fn(|context| {
            assert!(std::future::Future::poll(spawning.as_mut(), context).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        assert!(
            crate::dsh_runtime::remove_runtime(root.path(), 0).is_err(),
            "pending preparation already owns a lease"
        );
        drop(registration);
        spawning.await.unwrap();
        let leases = root.path().join(".deepseek-harness-control/processes");
        let records = std::fs::read_dir(&leases)
            .unwrap()
            .map(|entry| {
                serde_json::from_slice::<serde_json::Value>(
                    &std::fs::read(entry.unwrap().path()).unwrap(),
                )
                .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["schemaVersion"], 2);
        assert!(uuid::Uuid::parse_str(records[0]["bootId"].as_str().unwrap()).is_ok());
        assert_eq!(records[0]["retirementRequired"], true);
        assert_eq!(records[0]["retired"], false);
        assert!(records[0]["childPid"].as_u64().is_some_and(|pid| pid > 0));
        assert!(crate::dsh_runtime::remove_runtime(root.path(), 0).is_err());
        manager.kill("dsh-lease-lifecycle").await.unwrap();
        assert_eq!(std::fs::read_dir(&leases).unwrap().count(), 1);
        assert!(crate::dsh_runtime::remove_runtime(root.path(), 0).is_err());
        manager.spawn(config, noop_sink()).await.unwrap();
        manager.kill("dsh-lease-lifecycle").await.unwrap();
        assert_eq!(std::fs::read_dir(leases).unwrap().count(), 2);
        assert!(crate::dsh_runtime::remove_runtime(root.path(), 0).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dsh_successful_primary_exit_keeps_quarantine_but_allows_a_new_session() {
        let root = tempfile::tempdir().unwrap();
        let manager = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let config = dsh_fixture_config(root.path(), "dsh-natural-exit", "process.exit(0)");
        manager.spawn(config, sink.clone()).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if sink.exited.lock().unwrap().is_some() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the local Node fixture must exit");
        assert_eq!(*sink.exited.lock().unwrap(), Some((Some(0), None)));
        let leases = root.path().join(".deepseek-harness-control/processes");
        assert_eq!(std::fs::read_dir(&leases).unwrap().count(), 1);
        assert!(crate::dsh_runtime::remove_runtime(root.path(), 0).is_err());
        let next = dsh_fixture_config(root.path(), "dsh-next-session", "process.stdin.resume()");
        manager.spawn(next, noop_sink()).await.unwrap();
        manager.kill("dsh-next-session").await.unwrap();
        assert_eq!(std::fs::read_dir(leases).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dsh_cancelled_pending_spawn_and_failed_spawn_release_only_their_lease() {
        let root = tempfile::tempdir().unwrap();
        let manager = ExternalAgentProcessManager::new();
        let mut config =
            dsh_fixture_config(root.path(), "dsh-cancel-pending", "process.stdin.resume()");
        config.env.insert(
            "COGNIA_DSH_RUNTIME_HOME".into(),
            root.path()
                .join("deepseek-harness")
                .to_string_lossy()
                .into_owned(),
        );
        let registration = manager.processes.write().await;
        let mut spawning = Box::pin(manager.spawn(config.clone(), noop_sink()));
        std::future::poll_fn(|context| {
            assert!(std::future::Future::poll(spawning.as_mut(), context).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        assert!(crate::dsh_runtime::remove_runtime(root.path(), 0).is_err());
        drop(spawning);
        assert!(crate::dsh_runtime::remove_runtime(root.path(), 0).is_ok());
        drop(registration);
        let mut failed =
            dsh_fixture_config(root.path(), "dsh-failed-spawn", "process.stdin.resume()");
        failed.command = root
            .path()
            .join("missing/node")
            .to_string_lossy()
            .into_owned();
        assert!(manager
            .spawn(failed, noop_sink())
            .await
            .unwrap_err()
            .contains("Command not found"));
        assert!(crate::dsh_runtime::remove_runtime(root.path(), 0).is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dsh_process_environment_is_isolated_from_host_and_other_providers() {
        let data_root = tempfile::tempdir().unwrap();
        let runtime_home = data_root.path().join("deepseek-harness");
        let mgr = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let mut cfg = dsh_fixture_config(
            data_root.path(),
            "dsh-env-isolation",
            "for (const [k,v] of Object.entries(process.env)) console.log(k+'='+v)",
        );
        cfg.env = HashMap::from([
            (
                "COGNIA_DSH_RUNTIME_HOME".into(),
                runtime_home.to_string_lossy().into_owned(),
            ),
            (
                "DSH_HOME".into(),
                runtime_home.join("dsh-home").to_string_lossy().into_owned(),
            ),
            ("DEEPSEEK_API_KEY".into(), "fixture-only".into()),
            (
                "COGNIA_DSH_GATEWAY_TOKEN".into(),
                "gateway-fixture-only".into(),
            ),
            (
                "COGNIA_DSH_MCP_SERVERS".into(),
                "broker-fixture-only".into(),
            ),
            ("ANTHROPIC_API_KEY".into(), "must-not-leak".into()),
            ("HOME".into(), "/unmanaged-home".into()),
            ("LC_CTYPE".into(), "UTF-8".into()),
            ("TERM".into(), "xterm-256color".into()),
            ("NO_COLOR".into(), "1".into()),
            ("FORCE_COLOR".into(), "0".into()),
            ("COGNIA_DSH_PROCESS_LEASE".into(), "caller-override".into()),
            (
                "COGNIA_DSH_PROCESS_LEASE_NONCE".into(),
                "caller-nonce".into(),
            ),
            ("NODE_OPTIONS".into(), "--require=injected.js".into()),
            (
                crate::left_running::PROCESS_ENV.into(),
                "caller-override".into(),
            ),
        ]);
        mgr.spawn(cfg, sink.clone()).await.unwrap();
        let metadata = mgr.get_info("dsh-env-isolation").await.unwrap();
        assert!(!metadata.to_string().contains("fixture-only"));
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if sink.exited.lock().unwrap().is_some()
                    && sink
                        .stdout
                        .lock()
                        .unwrap()
                        .iter()
                        .any(|line| line.starts_with("COGNIA_DSH_PROCESS_LEASE="))
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let lines = sink.stdout.lock().unwrap();
        let lease_id = lines
            .iter()
            .find_map(|line| line.strip_prefix("COGNIA_DSH_PROCESS_LEASE="))
            .unwrap_or_else(|| panic!("missing host lease token in child environment: {lines:?}"));
        assert!(uuid::Uuid::parse_str(lease_id).is_ok());
        assert_ne!(lease_id, "caller-override");
        let nonce = lines
            .iter()
            .find_map(|line| line.strip_prefix("COGNIA_DSH_PROCESS_LEASE_NONCE="))
            .unwrap();
        assert!(uuid::Uuid::parse_str(nonce).is_ok());
        assert_ne!(nonce, "caller-nonce");
        assert!(!metadata.to_string().contains(nonce));
        let mark = format!(
            "{}={}",
            crate::left_running::PROCESS_ENV,
            crate::left_running::process_mark("dsh-env-isolation")
        );
        assert!(lines.contains(&mark));
        assert!(lines.iter().any(
            |line| line == &format!("HOME={}", runtime_home.canonicalize().unwrap().display())
        ));
        assert!(lines
            .iter()
            .any(|line| line == "DEEPSEEK_API_KEY=fixture-only"));
        for expected in [
            "LC_CTYPE=UTF-8",
            "TERM=xterm-256color",
            "NO_COLOR=1",
            "FORCE_COLOR=0",
        ] {
            assert!(
                lines.iter().any(|line| line == expected),
                "missing {expected}"
            );
        }
        for line in lines.iter() {
            let key = line.split('=').next().unwrap();
            assert!(
                matches!(
                    key,
                    "HOME"
                        | "DSH_HOME"
                        | "COGNIA_DSH_RUNTIME_HOME"
                        | "COGNIA_DSH_PROCESS_LEASE"
                        | "COGNIA_DSH_PROCESS_LEASE_NONCE"
                        | "COGNIA_DSH_SESSION_ROOT"
                        | "DEEPSEEK_API_KEY"
                        | "COGNIA_DSH_GATEWAY_TOKEN"
                        | "COGNIA_DSH_MCP_SERVERS"
                        | "PATH"
                        | "LC_CTYPE"
                        | "TERM"
                        | "NO_COLOR"
                        | "FORCE_COLOR"
                        | crate::left_running::PROCESS_ENV
                ) || (cfg!(target_os = "macos") && key == "__CF_USER_TEXT_ENCODING"),
                "unexpected inherited key: {key}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn devin_overlay_is_private_and_removed_after_exit_or_kill() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        for stays_alive in [false, true] {
            let workspace = tempfile::tempdir().unwrap();
            let launcher = workspace.path().join("cognia-external-agent-launcher");
            // A fixture executable at the launcher boundary, not a real agent.
            // It reports only its generated root, never copied configuration.
            fs::write(
                &launcher,
                format!(
                    "#!/bin/sh\nprintf '%s\\n' \"$XDG_CONFIG_HOME\"\n{}\n",
                    if stays_alive {
                        "cat"
                    } else {
                        "sleep 30 &\nprintf '%s' \"$!\" > descendant.pid\nexit 0"
                    }
                ),
            )
            .unwrap();
            fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700)).unwrap();
            let manager = ExternalAgentProcessManager::new();
            let sink = Arc::new(CollectorSink::default());
            let config = ExternalAgentSpawnConfig {
                id: "devin-overlay".into(),
                command: launcher.to_string_lossy().into_owned(),
                args: vec!["--".into(), "devin".into(), "acp".into()],
                env: HashMap::from([
                    (crate::mcp_config_file::PAYLOAD_ENV.into(), "[]".into()),
                    (crate::mcp_config_file::WRAPPED_ENV.into(), "1".into()),
                ]),
                cwd: Some(workspace.path().to_string_lossy().into_owned()),
                framing: Default::default(),
                sandbox_policy: Default::default(),
                sandbox: None,
            };
            manager.spawn(config, sink.clone()).await.unwrap();
            let root = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                loop {
                    if let Some(root) = sink.stdout.lock().unwrap().first().cloned() {
                        break std::path::PathBuf::from(root);
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            if stays_alive {
                assert!(root.exists());
                assert_eq!(
                    fs::metadata(&root).unwrap().permissions().mode() & 0o777,
                    0o700
                );
                let info = manager.get_info("devin-overlay").await.unwrap();
                assert!(!info
                    .to_string()
                    .contains(crate::mcp_config_file::PAYLOAD_ENV));
                manager.kill("devin-overlay").await.unwrap();
            }
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                while root.exists() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            if !stays_alive {
                let pid: i32 = fs::read_to_string(workspace.path().join("descendant.pid"))
                    .unwrap()
                    .parse()
                    .unwrap();
                let reaped = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    loop {
                        // SAFETY: signal 0 only checks this fixture's recorded pid.
                        if unsafe { libc::kill(pid, 0) } != 0 {
                            break;
                        }
                        #[cfg(target_os = "linux")]
                        if fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
                            stat.split(") ")
                                .nth(1)
                                .is_some_and(|state| state.starts_with('Z'))
                        }) {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                })
                .await;
                if reaped.is_err() {
                    // SAFETY: only the fixture-owned descendant is cleaned up.
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
                assert!(reaped.is_ok(), "Devin MCP descendant survived its leader");
            }
        }
    }

    /// Line framing is the default and stays byte-for-byte what it always was:
    /// stripped lines on the line sink, nothing on the raw sink.
    #[cfg(unix)]
    #[tokio::test]
    async fn line_framing_delivers_stripped_lines_and_no_raw_chunks() {
        let mgr = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let mut cfg = echo_config("line-framed");
        cfg.command = "printf".to_string();
        cfg.args = vec!["one\\ntwo\\n".to_string()];

        mgr.spawn(cfg, sink.clone()).await.expect("spawn");
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;

        assert_eq!(
            *sink.stdout.lock().unwrap(),
            vec!["one".to_string(), "two".to_string()]
        );
        assert!(sink.stdout_raw.lock().unwrap().is_empty());
    }

    /// Raw framing is what makes the desktop usable for `pi-rpc`: the delimiter
    /// must survive to the renderer, because the adapter's LF codec — not the
    /// host — decides where a frame ends.
    #[cfg(unix)]
    #[tokio::test]
    async fn raw_framing_preserves_the_newline_delimiter_as_base64() {
        let mgr = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let mut cfg = echo_config("raw-framed");
        cfg.command = "printf".to_string();
        cfg.args = vec!["one\\ntwo\\n".to_string()];
        cfg.framing = ExternalAgentStdoutFraming::Raw;

        mgr.spawn(cfg, sink.clone()).await.expect("spawn");
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;

        assert!(sink.stdout.lock().unwrap().is_empty());
        let decoded: String = sink
            .stdout_raw
            .lock()
            .unwrap()
            .iter()
            .map(|chunk| {
                String::from_utf8(BASE64.decode(chunk).expect("valid base64")).expect("utf-8")
            })
            .collect();
        assert_eq!(decoded, "one\ntwo\n");
    }

    /// The frozen wire contract has no `framing` key. A payload written before
    /// this field existed must still deserialize, and must mean line framing.
    #[test]
    fn framing_defaults_to_line_for_payloads_that_omit_it() {
        let cfg: ExternalAgentSpawnConfig =
            serde_json::from_value(serde_json::json!({ "id": "a", "command": "pi" }))
                .expect("legacy payload still deserializes");
        assert_eq!(cfg.framing, ExternalAgentStdoutFraming::Line);

        let raw: ExternalAgentSpawnConfig = serde_json::from_value(
            serde_json::json!({ "id": "a", "command": "pi", "framing": "raw" }),
        )
        .expect("raw payload deserializes");
        assert_eq!(raw.framing, ExternalAgentStdoutFraming::Raw);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_reports_a_missing_command_instead_of_os_error_2() {
        let mgr = ExternalAgentProcessManager::new();
        let mut cfg = echo_config("missing-cmd");
        cfg.command = "definitely-not-a-real-binary-xyz-123".to_string();

        let error = mgr
            .spawn(cfg, noop_sink())
            .await
            .expect_err("unresolvable command must not spawn");
        assert!(error.contains("Command not found"), "{error}");
        assert!(
            error.contains("definitely-not-a-real-binary-xyz-123"),
            "{error}"
        );
        // The ambiguous OS text must not leak — it is what made this
        // unactionable in the UI.
        assert!(!error.contains("os error 2"), "{error}");
        // A failed preflight leaves nothing registered.
        assert!(mgr.get("missing-cmd").await.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_reports_a_missing_working_directory_separately() {
        let mgr = ExternalAgentProcessManager::new();
        let mut cfg = echo_config("missing-cwd");
        cfg.cwd = Some("/definitely/not/a/real/directory/xyz-123".to_string());

        let error = mgr
            .spawn(cfg, noop_sink())
            .await
            .expect_err("missing cwd must not spawn");
        assert!(
            error.contains("Working directory does not exist"),
            "{error}"
        );
        assert!(
            error.contains("/definitely/not/a/real/directory/xyz-123"),
            "{error}"
        );
        assert!(mgr.get("missing-cwd").await.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_registers_then_kill_removes_and_emits_exit() {
        let mgr = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let id = mgr
            .spawn(echo_config("agent-1"), sink.clone())
            .await
            .expect("spawn");
        assert!(mgr.list().await.contains(&id));
        assert_eq!(
            mgr.status(&id).await,
            Some(ExternalAgentProcessState::Starting)
        );

        mgr.set_running(&id).await.expect("set running");
        assert_eq!(
            mgr.status(&id).await,
            Some(ExternalAgentProcessState::Running)
        );
        assert!(mgr.is_running(&id).await.expect("is running"));

        // get_info reflects the spawn config.
        let info = mgr.get_info(&id).await.expect("info");
        assert_eq!(info["id"], serde_json::json!("agent-1"));
        assert_eq!(info["command"], serde_json::json!("cat"));

        // send writes a line to stdin; `cat` echoes it back on stdout.
        mgr.send(&id, "hello").await.expect("send");

        // The stdout reader pushes the echoed line to the sink.
        let mut echoed = false;
        for _ in 0..50 {
            if sink.stdout.lock().unwrap().iter().any(|l| l == "hello") {
                echoed = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(echoed, "expected stdout line to be forwarded to the sink");

        mgr.kill(&id).await.expect("kill");
        assert!(!mgr.list().await.contains(&id));
        assert!(mgr.get_info(&id).await.is_err());

        // A completed kill is a lifecycle barrier: callers may immediately
        // reuse the stable agent id without a late exit from this generation
        // being mistaken for the replacement process.
        assert!(
            sink.exited.lock().unwrap().is_some(),
            "kill returned before the supervisor emitted the exit event"
        );
        let exit = sink.exited.lock().unwrap().clone().unwrap();
        assert_eq!(exit.1.as_deref(), Some("killed"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn gateway_task_cleanup_precedes_exit_notification() {
        struct GatewayExitSink {
            home: std::path::PathBuf,
            root: std::path::PathBuf,
            environment: HashMap<String, String>,
            observation: StdMutex<Option<(bool, bool, Result<(), String>)>>,
        }
        impl ExternalAgentEventSink for GatewayExitSink {
            fn stdout_line(&self, _: &str, _: &str) {}
            fn stderr_line(&self, _: &str, _: &str) {}
            fn exited(&self, _: &str, _: Option<i32>, _: Option<String>) {
                let config_removed = !self.root.join("pi/models.json").exists();
                let history_retained = self.root.join("pi/session.jsonl").exists();
                let mut environment = self.environment.clone();
                let reprepare =
                    crate::gateway_task::prepare(&mut environment, &self.home).map(drop);
                *self.observation.lock().unwrap() =
                    Some((config_removed, history_retained, reprepare));
            }
        }

        let home = std::path::PathBuf::from(
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .unwrap(),
        );
        for kill in [false, true] {
            let task = format!(
                "process-cleanup-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            );
            let environment = HashMap::from([(
                crate::gateway_task::PAYLOAD_ENV.into(),
                serde_json::json!({
                    "taskId": task,
                    "binding": {"providerId": "gateway", "modelId": "fixture"},
                    "runtime": "pi",
                    "files": {"pi/models.json": "{}"}
                })
                .to_string(),
            )]);
            let root = crate::gateway_task::task_home(&environment, &home)
                .unwrap()
                .unwrap();
            let sink = Arc::new(GatewayExitSink {
                home: home.clone(),
                root: root.clone(),
                environment: environment.clone(),
                observation: StdMutex::new(None),
            });
            let manager = ExternalAgentProcessManager::new();
            let mut config = echo_config(&task);
            config.command = if kill { "/bin/cat" } else { "/bin/sh" }.into();
            if !kill {
                config.args = vec!["-c".into(), "read line".into()];
            }
            config.env = environment.clone();
            manager.spawn(config, sink.clone()).await.unwrap();
            assert!(root.join("pi/models.json").exists());
            std::fs::write(root.join("pi/session.jsonl"), "retained conversation").unwrap();
            assert!(crate::gateway_task::prepare(&mut environment.clone(), &home).is_err());
            if kill {
                manager.kill(&task).await.unwrap();
            } else {
                manager.send(&task, "finish").await.unwrap();
                tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    while sink.observation.lock().unwrap().is_none() {
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
            }
            let (config_removed, history_retained, reprepare) =
                sink.observation.lock().unwrap().take().unwrap();
            crate::gateway_task::delete_task(&task, &home).unwrap();
            std::fs::remove_file(root.parent().unwrap().join(".locks").join(&task)).unwrap();
            assert!(
                config_removed,
                "exit event preceded transient configuration cleanup"
            );
            assert!(
                history_retained,
                "exit cleanup removed retained task history"
            );
            assert!(
                reprepare.is_ok(),
                "exit event preceded task lock release: {reprepare:?}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn natural_exit_emits_exit_event() {
        let mgr = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let cfg = ExternalAgentSpawnConfig {
            id: "quick".to_string(),
            command: "true".to_string(), // exits 0 immediately
            args: vec![],
            env: HashMap::new(),
            cwd: None,
            framing: Default::default(),
            sandbox_policy: Default::default(),
            sandbox: None,
        };
        mgr.spawn(cfg, sink.clone()).await.expect("spawn");

        let mut got_exit = false;
        for _ in 0..50 {
            if sink.exited.lock().unwrap().is_some() {
                got_exit = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(got_exit, "expected natural exit to emit an exit event");
        let exit = sink.exited.lock().unwrap().clone().unwrap();
        assert_eq!(exit.0, Some(0));

        // Natural exits must release the stable process-manager key just like
        // explicit kills; otherwise every restart collides with a dead entry.
        assert!(mgr.get("quick").await.is_none());
        mgr.spawn(echo_config("quick"), noop_sink())
            .await
            .expect("natural exit should release the id for restart");
        mgr.kill("quick").await.expect("cleanup replacement");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_manager_stops_registered_processes() {
        let sink = Arc::new(CollectorSink::default());
        {
            let mgr = ExternalAgentProcessManager::new();
            mgr.spawn(echo_config("drop-manager"), sink.clone())
                .await
                .expect("spawn");
        }

        let mut got_exit = false;
        for _ in 0..50 {
            if sink.exited.lock().unwrap().is_some() {
                got_exit = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            got_exit,
            "dropping the manager must stop its child processes"
        );
        let exit = sink.exited.lock().unwrap().clone().unwrap();
        assert_eq!(exit.1.as_deref(), Some("killed"));
    }

    /// Poll `ready` until it holds; the fixtures below signal through real
    /// processes and files, so nothing can be awaited directly.
    #[cfg(unix)]
    async fn eventually(what: &str, mut ready: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !ready() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
    }

    #[cfg(unix)]
    fn shell_config(id: &str, script: &str, cwd: &Path) -> ExternalAgentSpawnConfig {
        let mut config = echo_config(id);
        config.command = "/bin/sh".into();
        config.args = vec!["-c".into(), script.into()];
        config.cwd = Some(cwd.to_string_lossy().into_owned());
        config
    }

    #[cfg(unix)]
    fn process_is_gone(pid: i32) -> bool {
        // SAFETY: signal 0 only checks a pid this test's fixture recorded.
        if unsafe { libc::kill(pid, 0) } != 0 {
            return true;
        }
        // An orphan's zombie waits for init, which a bare container lacks.
        std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| stat.contains(") Z "))
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_full_stdin_pipe_holds_up_neither_status_nor_kill() {
        let manager = Arc::new(ExternalAgentProcessManager::new());
        let mut config = echo_config("never-reads");
        config.command = "/bin/sleep".into();
        config.args = vec!["30".into()];
        manager.spawn(config, noop_sink()).await.unwrap();
        manager.set_running("never-reads").await.unwrap();
        // More messages than the queue holds: one in the pipe, the rest waiting.
        let sends: Vec<_> = (0..STDIN_QUEUE + 4)
            .map(|_| {
                let manager = Arc::clone(&manager);
                tokio::spawn(
                    async move { manager.send("never-reads", &"x".repeat(1024 * 1024)).await },
                )
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(sends.iter().all(|send| !send.is_finished()));

        tokio::time::timeout(Duration::from_secs(5), async {
            assert_eq!(
                manager.status("never-reads").await,
                Some(ExternalAgentProcessState::Running)
            );
            assert!(manager.is_running("never-reads").await.unwrap());
            manager.get_info("never-reads").await.unwrap();
            // What the desktop's process list samples (`process_registry`).
            let process = manager.get("never-reads").await.unwrap();
            assert_eq!(process.get_config().command, "/bin/sleep");
            assert!(process.get_pid().is_some());
            assert_eq!(process.get_state(), ExternalAgentProcessState::Running);
            manager.kill("never-reads").await.unwrap();
            for send in sends {
                send.await.unwrap().unwrap_err();
            }
        })
        .await
        .expect("a child that reads nothing must not delay the control plane");
        assert!(manager.list().await.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_send_that_is_given_up_still_writes_its_whole_line() {
        let cwd = tempfile::tempdir().unwrap();
        let manager = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let script = "while [ ! -e go ]; do sleep 0.02; done; exec cat";
        manager
            .spawn(
                shell_config("late-reader", script, cwd.path()),
                sink.clone(),
            )
            .await
            .unwrap();
        let long = "x".repeat(512 * 1024);
        assert!(tokio::time::timeout(
            Duration::from_millis(50),
            manager.send("late-reader", &long)
        )
        .await
        .is_err());
        std::fs::write(cwd.path().join("go"), "").unwrap();
        manager.send("late-reader", "next").await.unwrap();
        eventually("both lines", || sink.stdout.lock().unwrap().len() >= 2).await;
        manager.kill("late-reader").await.unwrap();
        assert!(*sink.stdout.lock().unwrap() == [long, "next".to_string()]);
    }

    /// Records every event under the generation that spawned the process, and
    /// is slow to take the line `first`.
    #[cfg(unix)]
    struct GenerationSink {
        generation: &'static str,
        delay: Duration,
        trace: Arc<StdMutex<Vec<String>>>,
    }

    #[cfg(unix)]
    impl GenerationSink {
        fn record(&self, event: &str) {
            if event == "first" {
                tokio::task::block_in_place(|| std::thread::sleep(self.delay));
            }
            self.trace
                .lock()
                .unwrap()
                .push(format!("{}:{event}", self.generation));
        }
    }

    #[cfg(unix)]
    impl ExternalAgentEventSink for GenerationSink {
        fn stdout_line(&self, _: &str, line: &str) {
            self.record(line);
        }
        fn stderr_line(&self, _: &str, line: &str) {
            self.record(line);
        }
        fn exited(&self, _: &str, _: Option<i32>, _: Option<String>) {
            self.record("exit");
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_reused_id_starts_only_after_the_old_process_delivered_everything() {
        let cwd = tempfile::tempdir().unwrap();
        for redirect in ["", " >&2"] {
            let manager = ExternalAgentProcessManager::new();
            let trace = Arc::new(StdMutex::new(Vec::new()));
            let sink = |generation, delay| {
                Arc::new(GenerationSink {
                    generation,
                    delay: Duration::from_millis(delay),
                    trace: Arc::clone(&trace),
                })
            };
            let old = format!("printf 'first\\nold-tail\\n'{redirect}");
            manager
                .spawn(shell_config("reused", &old, cwd.path()), sink("old", 300))
                .await
                .unwrap();
            let new = format!("printf 'new\\n'{redirect}");
            tokio::time::timeout(Duration::from_secs(10), async {
                while let Err(error) = manager
                    .spawn(shell_config("reused", &new, cwd.path()), sink("new", 0))
                    .await
                {
                    assert!(error.contains("already running"), "{error}");
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("the id is freed once its process is retired");
            eventually("the replacement's exit", || {
                trace
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|event| event == "new:exit")
            })
            .await;
            assert_eq!(
                *trace.lock().unwrap(),
                [
                    "old:first",
                    "old:old-tail",
                    "old:exit",
                    "new:new",
                    "new:exit"
                ],
                "stream redirect {redirect:?}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_descendant_that_keeps_the_pipes_delivers_nothing_after_the_exit() {
        let cwd = tempfile::tempdir().unwrap();
        let manager = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let script = "(while [ ! -e go ]; do sleep 0.02; done; \
             (echo late; echo late >&2) 2>/dev/null; (echo late >&2); : > done) & echo first";
        manager
            .spawn(
                shell_config("left-behind", script, cwd.path()),
                sink.clone(),
            )
            .await
            .unwrap();
        eventually("the exit event", || sink.exited.lock().unwrap().is_some()).await;
        assert!(manager.get("left-behind").await.is_none());
        std::fs::write(cwd.path().join("go"), "").unwrap();
        eventually("the descendant", || cwd.path().join("done").exists()).await;
        assert_eq!(*sink.stdout.lock().unwrap(), ["first"]);
        assert!(sink.stderr.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_during_the_drain_reaches_what_the_process_left_behind() {
        let cwd = tempfile::tempdir().unwrap();
        let manager = ExternalAgentProcessManager::new();
        let sink = Arc::new(CollectorSink::default());
        let script = "sleep 30 & printf '%s\\n' $!";
        manager
            .spawn(
                shell_config("leader-gone", script, cwd.path()),
                sink.clone(),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while manager.status("leader-gone").await != Some(ExternalAgentProcessState::Stopped) {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .unwrap();
        manager.set_running("leader-gone").await.unwrap();
        assert_eq!(
            manager.status("leader-gone").await,
            Some(ExternalAgentProcessState::Stopped),
            "a late Running must not revive a process that ended"
        );
        manager.kill("leader-gone").await.unwrap();
        let pid: i32 = sink.stdout.lock().unwrap()[0].parse().unwrap();
        eventually("the descendant's end", || process_is_gone(pid)).await;
        assert_eq!(*sink.exited.lock().unwrap(), Some((Some(0), None)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_while_the_launch_is_prepared_starts_nothing() {
        let cwd = tempfile::tempdir().unwrap();
        for stop_all in [false, true] {
            let manager = Arc::new(ExternalAgentProcessManager::new());
            let config = shell_config("preparing", ": > started; exec cat", cwd.path());
            // The launch waits here for the registry, as it does for any other
            // service it needs before it can create the process.
            let registry = manager.processes.write().await;
            let start = tokio::spawn({
                let (manager, config) = (Arc::clone(&manager), config.clone());
                async move { manager.spawn(config, noop_sink()).await }
            });
            eventually("the start", || {
                manager.starting.lock().contains_key("preparing")
            })
            .await;
            assert!(manager
                .spawn(config.clone(), noop_sink())
                .await
                .unwrap_err()
                .contains("already running"));
            let stop = tokio::spawn({
                let manager = Arc::clone(&manager);
                async move {
                    if stop_all {
                        manager.kill_all().await
                    } else {
                        manager.kill("preparing").await
                    }
                }
            });
            if !stop_all {
                // `kill_all` reads the registry first, so it waits for it too.
                let error = tokio::time::timeout(Duration::from_secs(5), start)
                    .await
                    .expect("a stop must not wait for the preparation")
                    .unwrap()
                    .unwrap_err();
                assert!(error.contains("stopped before it started"), "{error}");
            }
            drop(registry);
            stop.await.unwrap().unwrap();
            assert!(manager.list().await.is_empty());
            if !stop_all {
                assert!(!cwd.path().join("started").exists());
            }

            // The id is free as soon as the stop returns.
            manager.spawn(config, noop_sink()).await.unwrap();
            manager.kill("preparing").await.unwrap();
            let _ = std::fs::remove_file(cwd.path().join("started"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn duplicate_spawn_is_rejected() {
        let mgr = ExternalAgentProcessManager::new();
        mgr.spawn(echo_config("dup"), noop_sink())
            .await
            .expect("first spawn");
        let second = mgr.spawn(echo_config("dup"), noop_sink()).await;
        assert!(second.is_err());
        mgr.kill_all().await.expect("cleanup");
        assert!(mgr.list().await.is_empty());
    }
}

/// Final local spawn overlay shared with ACP terminal creation.
pub(crate) async fn apply_workspace_command_env(
    command: &mut tokio::process::Command,
    cwd: Option<&str>,
) -> Result<(), String> {
    let cwd = cwd
        .map(std::path::PathBuf::from)
        .map(Ok)
        .unwrap_or_else(std::env::current_dir)
        .map_err(|reason| format!("agent workspace cwd: {reason}"))?;
    let env = cognia_core::workspace_env::resolve_workspace_env_async(
        cognia_core::workspace_env::WorkspaceEnvQuery {
            cwd,
            workspace_id: None,
            namespace: cognia_core::workspace_env::HOST_LOOPBACK_NAMESPACE.into(),
        },
    )
    .await;
    apply_resolved_workspace_command_env(command, env)
}

fn apply_resolved_workspace_command_env(
    command: &mut tokio::process::Command,
    env: Result<Option<std::collections::BTreeMap<String, String>>, String>,
) -> Result<(), String> {
    if let Some(env) = env.map_err(|reason| format!("agent workspace environment: {reason}"))? {
        command.envs(env);
    }
    Ok(())
}

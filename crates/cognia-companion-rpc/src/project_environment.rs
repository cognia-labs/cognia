//! Project environment script execution and cancellation for local and cloud hosts.
//!
//! Gives each run one turn in its workspace directory (a setup keeps it from
//! `mise install` to the end of its script), resolves keyring secrets without
//! leaking them across RPC boundaries, runs commands under sandbox policies, and
//! keeps each run by its operation id, so a client can wait for it in several
//! short requests and stop it.

use crate::shell::{shell_exec_with_cancel, ShellResult};
use cognia_exec_sandbox::types::{NetworkPolicy, SandboxCommand, SandboxPolicy};
use once_cell::sync::Lazy;
use parking_lot::Mutex as SyncMutex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
    time::Duration,
};
use tokio::{
    sync::{watch, Mutex as AsyncMutex, Notify, OwnedMutexGuard},
    time::Instant,
};

const DEFAULT_TIMEOUT_SECS: u64 = 30;
// Bootstrap may use up to one hour plus five seconds for cleanup.
const MAX_TIMEOUT_SECS: u64 = 60 * 60 + 5;
const CANCEL_WAIT_BUDGET: Duration = Duration::from_secs(3);
/// How long one request waits for its run before it answers `pending`. Remote
/// transports give up on an ordinary request after 30 seconds.
const ANSWER_WITHIN: Duration = Duration::from_secs(20);
/// A run whose client has not asked for it this long does not start.
const CLIENT_LOST_AFTER: Duration = Duration::from_secs(2 * 60);
/// How long an ended run, or a stop that arrived first, is kept by its id.
const KEEP_ENDED: Duration = Duration::from_secs(10 * 60);

/// Server-side acknowledgement for cancelling an in-flight setup/action.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEnvironmentCancelOutcome {
    /// True when the named operation was found and signalled to stop.
    pub cancelled: bool,
    /// True when nothing of the operation runs any more and nothing of it will
    /// start: it tore down its process tree within the wait budget, had already
    /// ended, or is refused when it arrives.
    pub terminated: bool,
}

/// What a client learns about its run.
#[derive(Debug, Clone, Serialize)]
pub struct EnvironmentRun {
    /// The script, or `mise install` when the run ended there.
    #[serde(flatten)]
    pub result: ShellResult,
    /// Waiting for its turn or running. The client asks again with `resume`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
    /// `mise install` failed or was stopped, so the script never started.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ended_in_mise: bool,
    /// Why `mise install` installed nothing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mise_notice: Option<String>,
    /// Nothing ran: this equal setup of the directory had just succeeded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub same_setup: Option<String>,
}

impl From<ShellResult> for EnvironmentRun {
    fn from(result: ShellResult) -> Self {
        Self {
            result,
            pending: false,
            ended_in_mise: false,
            mise_notice: None,
            same_setup: None,
        }
    }
}

type RunOutcome = Result<EnvironmentRun, String>;

struct Operation {
    cancel: Arc<AtomicBool>,
    notify: Notify,
    arrived_at: Instant,
    asked_at: SyncMutex<Instant>,
    outcome: watch::Sender<Option<RunOutcome>>,
}

impl Operation {
    fn new(outcome: Option<RunOutcome>) -> Arc<Self> {
        let now = Instant::now();
        Arc::new(Self {
            cancel: Arc::new(AtomicBool::new(false)),
            notify: Notify::new(),
            arrived_at: now,
            asked_at: SyncMutex::new(now),
            outcome: watch::Sender::new(outcome),
        })
    }

    fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    fn has_ended(&self) -> bool {
        self.outcome.borrow().is_some()
    }

    /// The outcome, or `pending` when there is none yet.
    async fn answer(&self) -> RunOutcome {
        *self.asked_at.lock() = Instant::now();
        let mut outcome = self.outcome.subscribe();
        let ended = tokio::time::timeout(ANSWER_WITHIN, outcome.wait_for(Option::is_some)).await;
        if let Ok(Ok(outcome)) = ended {
            if let Some(outcome) = outcome.as_ref() {
                return outcome.clone();
            }
        }
        Ok(EnvironmentRun {
            pending: true,
            ..ShellResult::default().into()
        })
    }
}

/// Runs by operation id, with the ones that ended lately.
static OPERATIONS: Lazy<SyncMutex<HashMap<String, Arc<Operation>>>> =
    Lazy::new(|| SyncMutex::new(HashMap::new()));

/// Drops an ended run once no late request can still ask for it.
async fn forget_ended_operation(id: String) {
    tokio::time::sleep(KEEP_ENDED).await;
    OPERATIONS.lock().remove(&id);
}

fn operation_key(operation_id: &str) -> Result<String, String> {
    let id = operation_id.trim();
    if id.is_empty() || id.len() > 128 {
        return Err("invalid project environment operationId".into());
    }
    Ok(id.to_string())
}

/// What a setup says about itself, so an equal one can answer it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupTurn {
    /// Equal for setups that do the same with the same files. Absent when the
    /// client cannot tell.
    key: Option<String>,
    /// Which equal setup may answer this one. Absent: it always runs.
    join: Option<SetupJoin>,
    /// An equal setup whose result the client has checked and found lacking.
    seen: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum SetupJoin {
    /// One that ended while this one waited.
    Waited,
    /// The last one here, whenever it ended.
    Any,
}

struct FinishedSetup {
    id: String,
    key: String,
    at: Instant,
    mise_notice: Option<String>,
}

/// The last setup of each directory, while nothing contradicts its success.
static FINISHED_SETUPS: Lazy<SyncMutex<HashMap<PathBuf, FinishedSetup>>> =
    Lazy::new(|| SyncMutex::new(HashMap::new()));

impl SetupTurn {
    fn may_join(&self, last: &FinishedSetup, arrived_at: Instant) -> bool {
        self.key.as_deref() == Some(&last.key)
            && self.seen.as_deref() != Some(&last.id)
            && match self.join {
                Some(SetupJoin::Any) => true,
                Some(SetupJoin::Waited) => last.at >= arrived_at,
                None => false,
            }
    }
}

static WORKSPACE_LOCKS: Lazy<SyncMutex<HashMap<PathBuf, Weak<AsyncMutex<()>>>>> =
    Lazy::new(|| SyncMutex::new(HashMap::new()));

fn canonical_workspace_key(workspace_root: &Path) -> PathBuf {
    std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf())
}

fn workspace_mutex_for(workspace_root: &Path) -> Arc<AsyncMutex<()>> {
    let key = canonical_workspace_key(workspace_root);
    let mut table = WORKSPACE_LOCKS.lock();
    table.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = table.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    let created = Arc::new(AsyncMutex::new(()));
    table.insert(key, Arc::downgrade(&created));
    created
}

/// Waits for the directory's turn. `None` when the run was stopped first.
async fn take_turn(workspace_root: &Path, op: &Operation) -> Option<OwnedMutexGuard<()>> {
    let workspace_mutex = workspace_mutex_for(workspace_root);
    let cancelled = op.notify.notified();
    tokio::pin!(cancelled);
    if op.is_cancelled() {
        return None;
    }
    tokio::select! {
        biased;
        () = &mut cancelled => None,
        guard = workspace_mutex.lock_owned() => (!op.is_cancelled()).then_some(guard),
    }
}

fn cancelled_shell_result() -> ShellResult {
    ShellResult {
        cancelled: true,
        ..ShellResult::default()
    }
}

/// One run in a workspace directory: an action, or a setup.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentRunRequest {
    /// Empty for a setup that is only `mise`.
    pub script: EnvironmentScript,
    pub cwd: String,
    #[serde(default)]
    pub variables: BTreeMap<String, String>,
    #[serde(default)]
    pub keyring_references: Vec<EnvironmentKeyringReference>,
    pub policy: Option<EnvironmentPolicy>,
    /// How long the script may run. Waiting for the turn does not count.
    pub timeout_secs: Option<u64>,
    /// Names the run, so later requests can wait for it and stop it.
    pub operation_id: Option<String>,
    /// Wait for a run this Host already has, and start nothing.
    #[serde(default)]
    pub resume: bool,
    /// The approved `mise install` that goes before the script.
    pub mise: Option<MiseInstallSnapshot>,
    /// Present when this run is the directory's setup.
    pub setup: Option<SetupTurn>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentKeyringReference {
    pub variable: String,
    pub keyring_ref: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct EnvironmentScript {
    default: String,
    #[serde(default, rename = "byOs")]
    by_os: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiseInstallSnapshot {
    config: String,
    lockfile: Option<String>,
    timeout_secs: Option<u64>,
}

const MISE_NOTICE_MARKER: &str = "cognia-setup-notice:";
const MISE_INSTALL_POSIX: &str = r#"if ! command -v mise >/dev/null 2>&1; then echo "cognia-setup-notice:miseMissing"; exit 0; fi
if [ "$(mise settings get safe 2>/dev/null)" != "true" ]; then echo "cognia-setup-notice:miseNoSafeMode"; exit 0; fi
exec mise install"#;
const MISE_INSTALL_WINDOWS: &str = r#"(where mise >nul 2>nul || (echo cognia-setup-notice:miseMissing& exit /b 0)) && (for /f "delims=" %S in ('mise settings get safe 2^>nul') do @if /i "%S"=="true" (mise install & exit /b)) & echo cognia-setup-notice:miseNoSafeMode"#;

impl EnvironmentScript {
    fn is_empty(&self) -> bool {
        self.default.trim().is_empty() && self.by_os.values().all(|text| text.trim().is_empty())
    }

    fn resolve_for(&self, os: &str) -> Result<String, String> {
        let script = self
            .by_os
            .get(os)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(&self.default)
            .trim();
        if script.is_empty() {
            return Err(format!(
                "project environment has no script for host OS: {os}"
            ));
        }
        Ok(script.to_string())
    }
}

impl MiseInstallSnapshot {
    fn stage(&self) -> Result<tempfile::TempDir, String> {
        let mut builder = tempfile::Builder::new();
        builder.prefix("cognia-mise-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let staged = builder
            .tempdir()
            .map_err(|error| format!("create mise staging directory: {error}"))?;
        // Keep the snapshot in project scope. Global configs are exempt from
        // mise's project safe-mode restrictions.
        std::fs::write(staged.path().join("mise.toml"), &self.config)
            .map_err(|error| format!("stage approved mise config: {error}"))?;
        if let Some(lockfile) = &self.lockfile {
            std::fs::write(staged.path().join("mise.lock"), lockfile)
                .map_err(|error| format!("stage approved mise lockfile: {error}"))?;
        }
        Ok(staged)
    }
}

fn mise_install_environment(stage: &Path) -> Result<BTreeMap<String, String>, String> {
    // Preserve the Host's tool discovery, install location and download
    // plumbing. All other inherited settings and project variables stay out.
    let mut env: BTreeMap<_, _> = [
        "PATH",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "SystemRoot",
        "PATHEXT",
        "TMP",
        "TEMP",
        "TMPDIR",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "MISE_DATA_DIR",
        "MISE_CACHE_DIR",
        "MISE_STATE_DIR",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ]
    .into_iter()
    .filter_map(|name| {
        std::env::var(name)
            .ok()
            .map(|value| (name.to_owned(), value))
    })
    .collect();
    let parent = stage
        .parent()
        .ok_or("mise staging directory has no parent")?;
    let ceiling = std::env::join_paths([parent])
        .map_err(|error| format!("invalid mise configuration ceiling: {error}"))?;
    env.extend(
        [
            ("MISE_SAFE", "1"),
            ("MISE_NO_HOOKS", "1"),
            ("MISE_ENV", ""),
            ("MISE_AUTO_ENV", "0"),
            ("MISE_ENV_CONF_D", "0"),
        ]
        .map(|(name, value)| (name.to_owned(), value.to_owned())),
    );
    for (name, path) in [
        ("MISE_CONFIG_DIR", stage.join("global")),
        ("MISE_SYSTEM_CONFIG_DIR", stage.join("system")),
        ("MISE_GLOBAL_CONFIG_FILE", stage.join("global/config.toml")),
        ("MISE_SYSTEM_CONFIG_FILE", stage.join("system/config.toml")),
        ("MISE_CEILING_PATHS", PathBuf::from(ceiling)),
    ] {
        env.insert(
            name.into(),
            path.into_os_string()
                .into_string()
                .map_err(|_| "mise staging path is not UTF-8")?,
        );
    }
    Ok(env)
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EnvironmentNetworkMode {
    Off,
    Allowlist,
    #[default]
    On,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentPolicy {
    #[serde(default)]
    pub required_runtime_capabilities: Vec<String>,
    #[serde(default)]
    pub allowed_domains: Vec<String>,
    pub require_sandbox: Option<bool>,
    pub network: Option<EnvironmentNetworkMode>,
    #[serde(rename = "cacheKey")]
    pub _cache_key: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutionHost {
    Local,
    Cloud,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct EffectiveEnvironmentPolicy {
    require_sandbox: bool,
    network: EnvironmentNetworkPolicy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum EnvironmentNetworkPolicy {
    Off,
    Allowlist { hosts: Vec<String> },
    On,
}

fn effective_policy(
    policy: Option<EnvironmentPolicy>,
    host: ExecutionHost,
) -> EffectiveEnvironmentPolicy {
    let policy = policy.unwrap_or_default();
    let mode = policy.network.unwrap_or_else(|| {
        if !policy.allowed_domains.is_empty() {
            EnvironmentNetworkMode::Allowlist
        } else if host == ExecutionHost::Cloud {
            EnvironmentNetworkMode::Off
        } else {
            EnvironmentNetworkMode::On
        }
    });
    let require_sandbox = host == ExecutionHost::Cloud
        || policy.require_sandbox.unwrap_or(false)
        || mode != EnvironmentNetworkMode::On
        || !policy.allowed_domains.is_empty()
        || policy
            .required_runtime_capabilities
            .iter()
            .any(|capability| capability == "sandbox");
    let network = match mode {
        EnvironmentNetworkMode::Off => EnvironmentNetworkPolicy::Off,
        EnvironmentNetworkMode::Allowlist if policy.allowed_domains.is_empty() => {
            EnvironmentNetworkPolicy::Off
        }
        EnvironmentNetworkMode::Allowlist => EnvironmentNetworkPolicy::Allowlist {
            hosts: policy.allowed_domains,
        },
        EnvironmentNetworkMode::On => EnvironmentNetworkPolicy::On,
    };
    EffectiveEnvironmentPolicy {
        require_sandbox,
        network,
    }
}

fn valid_environment_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().enumerate().all(|(index, byte)| {
            byte == b'_' || byte.is_ascii_alphanumeric() && (index > 0 || !byte.is_ascii_digit())
        })
}

fn redact(mut value: String, secrets: &[String]) -> String {
    for secret in secrets.iter().filter(|secret| !secret.is_empty()) {
        value = value.replace(secret, "[REDACTED]");
    }
    value
}

fn shell_argv(script: String, inherit_environment: bool) -> Vec<String> {
    if cfg!(target_os = "windows") {
        let mut args = vec!["cmd".into()];
        if !inherit_environment {
            args.push("/D".into());
        }
        args.extend(["/C".into(), script]);
        args
    } else {
        vec!["sh".into(), "-c".into(), script]
    }
}

fn sandbox_network(policy: EnvironmentNetworkPolicy) -> NetworkPolicy {
    match policy {
        EnvironmentNetworkPolicy::Off => NetworkPolicy::Off,
        EnvironmentNetworkPolicy::Allowlist { hosts } => NetworkPolicy::Allowlist { hosts },
        EnvironmentNetworkPolicy::On => NetworkPolicy::On,
    }
}

/// Packaged sidecars are beside the host executable; development helpers
/// live in the same workspace target tree. Existing caller PATH comes last.
fn bootstrap_search_path(inherited: Option<std::ffi::OsString>) -> std::ffi::OsString {
    let mut paths = Vec::new();
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            paths.push(parent.to_path_buf());
        }
    }
    if cfg!(debug_assertions) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        paths.push(root.join("target/debug"));
        paths.push(root.join("target/release"));
    }
    if let Some(inherited) = inherited {
        paths.extend(std::env::split_paths(&inherited));
    }
    std::env::join_paths(paths).unwrap_or_default()
}

fn bootstrap_executable(
    cwd: &std::path::Path,
    variables: &BTreeMap<String, String>,
) -> Option<PathBuf> {
    if !variables.contains_key("COGNIA_BOOTSTRAP_CONFIG") {
        return None;
    }
    let binary = variables
        .get("COGNIA_BOOTSTRAP_BINARY")
        .map(String::as_str)
        .unwrap_or("cognia-bootstrap");
    let name = std::path::Path::new(binary);
    let candidates = if name.is_absolute() {
        vec![name.to_path_buf()]
    } else if name.components().count() > 1 {
        vec![cwd.join(name)]
    } else {
        std::env::split_paths(variables.get("PATH").map(String::as_str).unwrap_or(""))
            .map(|root| root.join(name))
            .collect()
    };
    candidates
        .into_iter()
        .find_map(|candidate| candidate.canonicalize().ok().filter(|path| path.is_file()))
}

/// One command of a run, ready to spawn.
struct Step {
    script: String,
    cwd: PathBuf,
    environment: BTreeMap<String, String>,
    inherit_environment: bool,
    timeout_secs: Option<u64>,
    writable: Vec<PathBuf>,
}

impl Step {
    /// `mise install` from the approved snapshot, staged outside the directory.
    /// It gets neither the project's variables nor its secrets.
    fn mise(
        snapshot: &MiseInstallSnapshot,
        workspace_root: &Path,
    ) -> Result<(tempfile::TempDir, Self), String> {
        if !workspace_root.is_dir() {
            return Err("mise setup requires a workspace directory".into());
        }
        let staged = snapshot.stage()?;
        let cwd = staged
            .path()
            .canonicalize()
            .map_err(|error| format!("resolve mise staging directory: {error}"))?;
        let script = if cfg!(target_os = "windows") {
            MISE_INSTALL_WINDOWS
        } else {
            MISE_INSTALL_POSIX
        };
        let step = Self {
            script: script.to_owned(),
            environment: mise_install_environment(&cwd)?,
            inherit_environment: false,
            timeout_secs: snapshot.timeout_secs,
            writable: vec![workspace_root.to_path_buf(), cwd.clone()],
            cwd,
        };
        Ok((staged, step))
    }

    async fn run<F>(
        self,
        policy: &EffectiveEnvironmentPolicy,
        op: &Operation,
        run_sandbox: &impl Fn(SandboxCommand, SandboxPolicy) -> F,
    ) -> Result<ShellResult, String>
    where
        F: std::future::Future<
            Output = Result<
                cognia_exec_sandbox::types::SandboxResult,
                cognia_exec_sandbox::types::SandboxError,
            >,
        >,
    {
        if !policy.require_sandbox {
            let cwd = self
                .cwd
                .into_os_string()
                .into_string()
                .map_err(|_| "project environment directory is not UTF-8")?;
            let cancel_flag = Arc::clone(&op.cancel);
            return tokio::task::spawn_blocking(move || {
                shell_exec_with_cancel(
                    self.script,
                    cwd,
                    self.timeout_secs,
                    self.environment,
                    MAX_TIMEOUT_SECS,
                    self.inherit_environment,
                    Some(cancel_flag),
                )
            })
            .await
            .map_err(|error| format!("project environment worker failed: {error}"))?;
        }
        let mut readable = self.writable.clone();
        if let Some(binary) = bootstrap_executable(&self.cwd, &self.environment) {
            readable.push(binary);
        }
        let timeout = self
            .timeout_secs
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .clamp(1, MAX_TIMEOUT_SECS);
        let command = SandboxCommand {
            argv: shell_argv(self.script, self.inherit_environment),
            cwd: self.cwd,
            env: self.environment,
            stdin: None,
            timeout: Duration::from_secs(timeout),
        };
        let sandbox_policy = SandboxPolicy::Bash {
            writable: self.writable,
            readable,
            network: sandbox_network(policy.network.clone()),
            max_cpu_seconds: timeout.min(u32::MAX as u64) as u32,
            max_memory_mb: 2048,
            max_processes: cognia_exec_sandbox::policy::BASH_DEFAULT_MAX_PROCESSES,
        };
        let cancelled = op.notify.notified();
        tokio::pin!(cancelled);
        if op.is_cancelled() {
            return Ok(cancelled_shell_result());
        }
        let outcome = tokio::select! {
            biased;
            () = &mut cancelled => return Ok(cancelled_shell_result()),
            outcome = run_sandbox(command, sandbox_policy) => outcome,
        };
        match outcome {
            Ok(result) => Ok(ShellResult {
                stdout: result.stdout,
                stderr: result.stderr,
                exit_code: Some(result.exit_code),
                timed_out: result.timed_out,
                cancelled: false,
                stdout_truncated: result.stdout_truncated,
                stderr_truncated: result.stderr_truncated,
            }),
            Err(cognia_exec_sandbox::types::SandboxError::Timeout { .. }) => Ok(ShellResult {
                timed_out: true,
                ..ShellResult::default()
            }),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// The script's variables with its secrets resolved, and those secrets' values.
fn script_environment(
    workspace_root: &Path,
    variables: BTreeMap<String, String>,
    keyring_references: Vec<EnvironmentKeyringReference>,
) -> Result<(BTreeMap<String, String>, Vec<String>), String> {
    let mut environment = BTreeMap::new();
    for (name, value) in variables {
        if !valid_environment_name(&name) {
            return Err(format!("invalid environment variable name: {name}"));
        }
        environment.insert(name, value);
    }
    let mut secrets = Vec::new();
    for reference in keyring_references {
        if !valid_environment_name(&reference.variable) {
            return Err(format!(
                "invalid environment variable name: {}",
                reference.variable
            ));
        }
        if environment.contains_key(&reference.variable) {
            return Err(format!(
                "environment variable cannot be plain and keyring-backed: {}",
                reference.variable
            ));
        }
        // Resolve strictly from the isolated project-secrets namespace with
        // explicit canonical-workspace authorization; never read connector keyring.
        let (secret, _revision) = cognia_secrets::project_secrets::resolve_for_workspace(
            workspace_root,
            &reference.keyring_ref,
        )
        .map_err(|error| error.to_string())?;
        environment.insert(reference.variable, secret.clone());
        secrets.push(secret);
    }
    if environment.contains_key("COGNIA_BOOTSTRAP_CONFIG") {
        let inherited = environment
            .remove("PATH")
            .map(std::ffi::OsString::from)
            .or_else(|| std::env::var_os("PATH"));
        environment.insert(
            "PATH".into(),
            bootstrap_search_path(inherited).to_string_lossy().into(),
        );
    }
    Ok((environment, secrets))
}

/// Waits for the directory's turn and runs the request in it.
async fn run_in_turn<F, R>(
    request: EnvironmentRunRequest,
    op: &Operation,
    host: ExecutionHost,
    resolve_workspace_env: impl FnOnce(cognia_core::workspace_env::WorkspaceEnvQuery) -> R,
    run_sandbox: impl Fn(SandboxCommand, SandboxPolicy) -> F,
) -> RunOutcome
where
    R: std::future::Future<Output = Result<Option<BTreeMap<String, String>>, String>>,
    F: std::future::Future<
        Output = Result<
            cognia_exec_sandbox::types::SandboxResult,
            cognia_exec_sandbox::types::SandboxError,
        >,
    >,
{
    let workspace_root = PathBuf::from(&request.cwd);
    // One run at a time in a directory, across profiles, windows, paired
    // clients and symlink aliases.
    let Some(_turn) = take_turn(&workspace_root, op).await else {
        return Ok(cancelled_shell_result().into());
    };
    if op.asked_at.lock().elapsed() > CLIENT_LOST_AFTER {
        return Err("nothing waited for this run any more when its turn came".into());
    }
    let setup_key = canonical_workspace_key(&workspace_root);
    if let Some(setup) = &request.setup {
        let mut finished = FINISHED_SETUPS.lock();
        if let Some(last) = finished
            .get(&setup_key)
            .filter(|last| setup.may_join(last, op.arrived_at))
        {
            return Ok(EnvironmentRun {
                mise_notice: last.mise_notice.clone(),
                same_setup: Some(last.id.clone()),
                ..ShellResult {
                    exit_code: Some(0),
                    ..ShellResult::default()
                }
                .into()
            });
        }
        finished.remove(&setup_key);
    }

    let script = if request.mise.is_some() && request.script.is_empty() {
        None
    } else {
        Some(request.script.resolve_for(std::env::consts::OS)?)
    };
    let (mut environment, secrets) = script_environment(
        &workspace_root,
        request.variables,
        request.keyring_references,
    )?;
    // Resolve after renderer variables and keyring values, before either spawn path.
    if let Some(trusted) = resolve_workspace_env(cognia_core::workspace_env::WorkspaceEnvQuery {
        cwd: workspace_root.clone(),
        workspace_id: None,
        namespace: cognia_core::workspace_env::HOST_LOOPBACK_NAMESPACE.into(),
    })
    .await
    .map_err(|error| format!("project environment workspace ports: {error}"))?
    {
        environment.extend(trusted);
    }
    let policy = effective_policy(request.policy, host);

    let mut run = EnvironmentRun::from(ShellResult {
        exit_code: Some(0),
        ..ShellResult::default()
    });
    if let Some(snapshot) = &request.mise {
        let (_staged, step) = Step::mise(snapshot, &workspace_root)?;
        let installed = step.run(&policy, op, &run_sandbox).await?;
        if !succeeded(&installed) {
            return Ok(EnvironmentRun {
                ended_in_mise: true,
                ..installed.into()
            });
        }
        run.mise_notice = installed
            .stdout
            .lines()
            .find_map(|line| line.trim().strip_prefix(MISE_NOTICE_MARKER))
            .map(str::to_owned);
        run.result = installed;
    }
    if let Some(script) = script {
        if op.is_cancelled() {
            return Ok(cancelled_shell_result().into());
        }
        let step = Step {
            script,
            cwd: workspace_root.clone(),
            environment,
            inherit_environment: true,
            timeout_secs: request.timeout_secs,
            writable: vec![workspace_root],
        };
        run.result = step.run(&policy, op, &run_sandbox).await?;
        run.result.stdout = redact(run.result.stdout, &secrets);
        run.result.stderr = redact(run.result.stderr, &secrets);
    }
    if let Some(key) = request.setup.and_then(|setup| setup.key) {
        if succeeded(&run.result) {
            FINISHED_SETUPS.lock().insert(
                setup_key,
                FinishedSetup {
                    id: uuid::Uuid::new_v4().to_string(),
                    key,
                    at: Instant::now(),
                    mise_notice: run.mise_notice.clone(),
                },
            );
        }
    }
    Ok(run)
}

fn succeeded(result: &ShellResult) -> bool {
    !result.cancelled && !result.timed_out && result.exit_code == Some(0)
}

/// Starts the request's run, or finds it again by its id, and waits a while.
///
/// The run belongs to the Host and not to the request: a long wait or a long
/// script spans many short requests, and no request limit can end it.
async fn execute_on_host<F, R>(
    request: EnvironmentRunRequest,
    host: ExecutionHost,
    resolve_workspace_env: impl FnOnce(cognia_core::workspace_env::WorkspaceEnvQuery) -> R
        + Send
        + 'static,
    run_sandbox: impl Fn(SandboxCommand, SandboxPolicy) -> F + Send + Sync + 'static,
) -> RunOutcome
where
    R: std::future::Future<Output = Result<Option<BTreeMap<String, String>>, String>> + Send,
    F: std::future::Future<
            Output = Result<
                cognia_exec_sandbox::types::SandboxResult,
                cognia_exec_sandbox::types::SandboxError,
            >,
        > + Send,
{
    let named = request.operation_id.is_some();
    let id = match &request.operation_id {
        Some(id) => operation_key(id)?,
        None => uuid::Uuid::new_v4().to_string(),
    };
    let op = {
        let mut operations = OPERATIONS.lock();
        match operations.get(&id) {
            Some(op) => Arc::clone(op),
            None if request.resume => {
                return Err("this Host no longer has the run; it may have restarted".into());
            }
            None => {
                let op = Operation::new(None);
                operations.insert(id.clone(), Arc::clone(&op));
                let running = Arc::clone(&op);
                let run = tokio::spawn(async move {
                    run_in_turn(request, &running, host, resolve_workspace_env, run_sandbox).await
                });
                let ending = Arc::clone(&op);
                tokio::spawn(async move {
                    let outcome = run.await.unwrap_or_else(|error| {
                        Err(format!("project environment worker failed: {error}"))
                    });
                    ending.outcome.send_replace(Some(outcome));
                    forget_ended_operation(id).await;
                });
                op
            }
        }
    };
    loop {
        let run = op.answer().await?;
        // Without an id the client has no way to ask again.
        if named || !run.pending {
            return Ok(run);
        }
    }
}

/// Executes a project environment on the local desktop host. The shared
/// implementation also backs Companion/headless RPC; secret values never
/// cross the renderer or remote transport boundary.
#[cfg_attr(feature = "tauri-host", tauri::command)]
#[allow(clippy::too_many_arguments)]
pub async fn project_environment_execute(
    script: EnvironmentScript,
    cwd: String,
    variables: BTreeMap<String, String>,
    keyring_references: Vec<EnvironmentKeyringReference>,
    policy: Option<EnvironmentPolicy>,
    timeout_secs: Option<u64>,
    operation_id: Option<String>,
    resume: Option<bool>,
    mise: Option<MiseInstallSnapshot>,
    setup: Option<SetupTurn>,
) -> Result<EnvironmentRun, String> {
    execute_on_host(
        EnvironmentRunRequest {
            script,
            cwd,
            variables,
            keyring_references,
            policy,
            timeout_secs,
            operation_id,
            resume: resume.unwrap_or(false),
            mise,
            setup,
        },
        ExecutionHost::Local,
        cognia_core::workspace_env::resolve_workspace_env_async,
        cognia_exec_sandbox::run_confined,
    )
    .await
}

pub async fn project_environment_execute_cloud(
    request: EnvironmentRunRequest,
) -> Result<EnvironmentRun, String> {
    execute_on_host(
        request,
        ExecutionHost::Cloud,
        cognia_core::workspace_env::resolve_workspace_env_async,
        cognia_exec_sandbox::run_confined,
    )
    .await
}

/// Cancel an in-flight `project_environment_execute` operation by its
/// client-assigned `operation_id`, waiting up to the cleanup budget for
/// server-side process-tree teardown.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn project_environment_cancel(
    operation_id: String,
) -> Result<ProjectEnvironmentCancelOutcome, String> {
    let id = operation_key(&operation_id)?;
    let op = {
        let mut operations = OPERATIONS.lock();
        match operations.get(&id) {
            Some(op) => Arc::clone(op),
            // Requests travel separately, so a stop can overtake the request it
            // is for. That request then finds a run that has already ended.
            None => {
                let stopped = Operation::new(Some(Ok(cancelled_shell_result().into())));
                operations.insert(id.clone(), Arc::clone(&stopped));
                tokio::spawn(forget_ended_operation(id));
                stopped
            }
        }
    };
    if op.has_ended() {
        return Ok(ProjectEnvironmentCancelOutcome {
            cancelled: false,
            terminated: true,
        });
    }
    op.cancel.store(true, Ordering::Release);
    op.notify.notify_waiters();
    let mut outcome = op.outcome.subscribe();
    let terminated = tokio::time::timeout(CANCEL_WAIT_BUDGET, outcome.wait_for(Option::is_some))
        .await
        .is_ok();
    Ok(ProjectEnvironmentCancelOutcome {
        cancelled: true,
        terminated,
    })
}

/// Value-free listing of project secrets stored on this Host.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn project_environment_secret_list(
) -> Result<Vec<cognia_secrets::project_secrets::ProjectSecretEntry>, String> {
    tokio::task::spawn_blocking(cognia_secrets::project_secrets::list)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

/// Value-free preflight status and revision check for a workspace's declared
/// project secret references. Never returns secret values.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn project_environment_secret_preflight(
    cwd: String,
    refs: Vec<String>,
) -> Result<Vec<cognia_secrets::project_secrets::ProjectSecretPreflightItem>, String> {
    tokio::task::spawn_blocking(move || {
        cognia_secrets::project_secrets::preflight_check(Path::new(&cwd), &refs)
    })
    .await
    .map_err(|error| error.to_string())
}

/// Create or rotate a project secret on this Host and bind it to `cwd` when provided.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn project_environment_secret_set(
    name: String,
    value: String,
    cwd: Option<String>,
) -> Result<cognia_secrets::project_secrets::ProjectSecretEntry, String> {
    project_environment_secret_set_with_writer(name, value, cwd, None).await
}

pub async fn project_environment_secret_set_with_writer(
    name: String,
    value: String,
    cwd: Option<String>,
    writer: Option<cognia_secrets::host_secrets::SecretWriter>,
) -> Result<cognia_secrets::project_secrets::ProjectSecretEntry, String> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0);
    tokio::task::spawn_blocking(move || {
        cognia_secrets::project_secrets::set(
            &name,
            &value,
            cwd.as_deref().map(Path::new),
            writer,
            now_ms,
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

/// Authorize `cwd` to read an existing Host project secret.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn project_environment_secret_grant(
    name: String,
    cwd: String,
) -> Result<cognia_secrets::project_secrets::ProjectSecretEntry, String> {
    tokio::task::spawn_blocking(move || {
        cognia_secrets::project_secrets::grant_workspace(&name, Path::new(&cwd))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

/// Delete a project secret and its workspace grants from this Host.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn project_environment_secret_delete(name: String) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || cognia_secrets::project_secrets::delete(&name))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn mise_executes_only_the_approved_snapshot_in_private_project_scope() {
        let workspace = tempfile::tempdir().unwrap();
        let config = "[tools]\nnode = \"24\"\n";
        let lockfile = "approved lockfile";
        std::fs::write(
            workspace.path().join("mise.toml"),
            "[tools]\nnode = \"22\"\n",
        )
        .unwrap();
        std::fs::write(
            workspace.path().join(".mise.toml"),
            "[tools]\nnode = \"20\"\n",
        )
        .unwrap();
        let request = serde_json::from_value(serde_json::json!({
            "script": { "default": "" },
            "cwd": workspace.path(),
            "variables": { "API_BASE": "https://example.com" },
            "timeoutSecs": 5,
            "mise": { "config": config, "lockfile": lockfile, "timeoutSecs": 5 }
        }))
        .unwrap();
        let staging_path = std::sync::Mutex::new(None);
        let run = run_in_turn(
            request,
            &Operation::new(None),
            ExecutionHost::Cloud,
            |query| {
                assert_eq!(query.cwd, workspace.path());
                async { Ok(Some(workspace_ports())) }
            },
            |command, policy| {
                let stage = &command.cwd;
                assert!(!stage.starts_with(workspace.path()));
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    assert_eq!(
                        std::fs::metadata(stage).unwrap().permissions().mode() & 0o077,
                        0
                    );
                }
                assert_eq!(
                    std::fs::read_to_string(stage.join("mise.toml")).unwrap(),
                    config
                );
                assert_eq!(
                    std::fs::read_to_string(stage.join("mise.lock")).unwrap(),
                    lockfile
                );
                assert!(!stage.join(".mise.toml").exists());
                assert_eq!(command.env["MISE_SAFE"], "1");
                assert_eq!(command.env["MISE_ENV"], "");
                assert_eq!(
                    std::env::split_paths(&command.env["MISE_CEILING_PATHS"]).collect::<Vec<_>>(),
                    vec![stage.parent().unwrap().to_path_buf()]
                );
                for key in [
                    "MISE_CONFIG_DIR",
                    "MISE_GLOBAL_CONFIG_FILE",
                    "MISE_SYSTEM_CONFIG_FILE",
                ] {
                    assert!(Path::new(&command.env[key]).starts_with(stage));
                }
                assert!(!command.env.contains_key("MISE_NODE_VERSION"));
                assert!(!command.env.contains_key("PORT"));
                assert!(!command.env.contains_key("API_BASE"));
                assert!(command
                    .argv
                    .last()
                    .unwrap()
                    .contains("mise settings get safe"));
                assert!(command.argv.last().unwrap().contains("mise install"));
                assert!(matches!(
                    policy, SandboxPolicy::Bash { writable, .. }
                    if writable == [workspace.path().to_path_buf(), stage.clone()]
                ));
                *staging_path.lock().unwrap() = Some(stage.clone());
                std::future::ready(Ok(cognia_exec_sandbox::types::SandboxResult {
                    network: Default::default(),
                    exit_code: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                    duration: Duration::ZERO,
                    timed_out: false,
                    stdout_truncated: false,
                    stderr_truncated: false,
                }))
            },
        )
        .await
        .unwrap();
        assert_eq!(run.result.exit_code, Some(0));
        assert!(!run.ended_in_mise);
        assert!(!staging_path.into_inner().unwrap().unwrap().exists());
    }

    fn script(source: String) -> EnvironmentScript {
        EnvironmentScript {
            default: source,
            by_os: BTreeMap::new(),
        }
    }

    fn request(source: &str, cwd: &Path) -> EnvironmentRunRequest {
        EnvironmentRunRequest {
            script: script(source.into()),
            cwd: cwd.to_string_lossy().into(),
            variables: BTreeMap::new(),
            keyring_references: vec![],
            policy: None,
            timeout_secs: Some(30),
            operation_id: None,
            resume: false,
            mise: None,
            setup: None,
        }
    }

    fn sandbox_result(stdout: &str) -> cognia_exec_sandbox::types::SandboxResult {
        cognia_exec_sandbox::types::SandboxResult {
            network: Default::default(),
            exit_code: 0,
            stdout: stdout.into(),
            stderr: String::new(),
            duration: Duration::ZERO,
            timed_out: false,
            stdout_truncated: false,
            stderr_truncated: false,
        }
    }

    /// One run without the request side: its turn, its environment, its command.
    #[allow(clippy::too_many_arguments)]
    async fn run_once<F, R>(
        script: EnvironmentScript,
        cwd: String,
        variables: BTreeMap<String, String>,
        keyring_references: Vec<EnvironmentKeyringReference>,
        policy: Option<EnvironmentPolicy>,
        timeout_secs: Option<u64>,
        host: ExecutionHost,
        resolve_workspace_env: impl FnOnce(cognia_core::workspace_env::WorkspaceEnvQuery) -> R,
        run_sandbox: impl Fn(SandboxCommand, SandboxPolicy) -> F,
    ) -> Result<ShellResult, String>
    where
        R: std::future::Future<Output = Result<Option<BTreeMap<String, String>>, String>>,
        F: std::future::Future<
            Output = Result<
                cognia_exec_sandbox::types::SandboxResult,
                cognia_exec_sandbox::types::SandboxError,
            >,
        >,
    {
        let request = EnvironmentRunRequest {
            script,
            variables,
            keyring_references,
            policy,
            timeout_secs,
            ..request("", Path::new(&cwd))
        };
        run_in_turn(
            request,
            &Operation::new(None),
            host,
            resolve_workspace_env,
            run_sandbox,
        )
        .await
        .map(|run| run.result)
    }

    fn workspace_ports() -> BTreeMap<String, String> {
        BTreeMap::from([
            ("PORT".into(), "41000".into()),
            ("COGNIA_PORT".into(), "41000".into()),
            ("COGNIA_PORT_COUNT".into(), "10".into()),
        ])
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn plain_setup_receives_trusted_ports_and_refuses_resolution_errors() {
        let dir = tempfile::tempdir().unwrap();
        let result = run_once(
            script("printf '%s:%s:%s' \"$PORT\" \"$COGNIA_PORT\" \"$COGNIA_PORT_COUNT\"".into()),
            dir.path().to_string_lossy().into(),
            BTreeMap::from([("PORT".into(), "3000".into())]),
            vec![],
            None,
            Some(5),
            ExecutionHost::Local,
            |query| {
                assert_eq!(query.cwd, dir.path());
                assert_eq!(
                    query.namespace,
                    cognia_core::workspace_env::HOST_LOOPBACK_NAMESPACE
                );
                async {
                    tokio::task::yield_now().await;
                    Ok(Some(workspace_ports()))
                }
            },
            cognia_exec_sandbox::run_confined,
        )
        .await
        .unwrap();
        assert_eq!(result.exit_code, Some(0));
        assert_eq!(result.stdout, "41000:41000:10");

        // No lease leaves the actual child environment unchanged, including
        // any explicitly requested PORT and the host's ambient values.
        for requested_port in [None, Some("3000")] {
            let variables = requested_port
                .map(|port| BTreeMap::from([("PORT".into(), port.into())]))
                .unwrap_or_default();
            let result = run_once(
                script(
                    "printf '%s:%s:%s' \"${PORT-unset}\" \"${COGNIA_PORT-unset}\" \"${COGNIA_PORT_COUNT-unset}\"".into(),
                ),
                dir.path().to_string_lossy().into(),
                variables,
                vec![],
                None,
                Some(5),
                ExecutionHost::Local,
                |_| async { Ok(None) },
                cognia_exec_sandbox::run_confined,
            )
            .await
            .unwrap();
            let ambient = |name| std::env::var(name).unwrap_or_else(|_| "unset".into());
            assert_eq!(result.exit_code, Some(0));
            assert_eq!(
                result.stdout,
                format!(
                    "{}:{}:{}",
                    requested_port
                        .map(str::to_string)
                        .unwrap_or_else(|| ambient("PORT")),
                    ambient("COGNIA_PORT"),
                    ambient("COGNIA_PORT_COUNT"),
                )
            );
        }

        let error = run_once(
            script("touch should-not-spawn".into()),
            dir.path().to_string_lossy().into(),
            BTreeMap::new(),
            vec![],
            None,
            Some(5),
            ExecutionHost::Local,
            |_| async { Err("port range exhausted".into()) },
            cognia_exec_sandbox::run_confined,
        )
        .await
        .unwrap_err();
        assert!(error.contains("port range exhausted"));
        assert!(!dir.path().join("should-not-spawn").exists());
    }

    #[tokio::test]
    async fn sandbox_setup_receives_trusted_ports_or_no_overlay_and_refuses_errors() {
        let dir = tempfile::tempdir().unwrap();
        for resolution in [
            Ok(Some(workspace_ports())),
            Ok(None),
            Err("store unavailable".into()),
        ] {
            let expected = resolution.clone();
            let captured = std::sync::Mutex::new(None);
            let result = run_once(
                script("env".into()),
                dir.path().to_string_lossy().into(),
                if matches!(resolution, Ok(Some(_))) {
                    BTreeMap::from([("PORT".into(), "3000".into())])
                } else {
                    BTreeMap::new()
                },
                vec![],
                None,
                Some(5),
                ExecutionHost::Cloud,
                |_| async { resolution },
                |command, _policy| {
                    *captured.lock().unwrap() = Some(command);
                    std::future::ready(Ok(cognia_exec_sandbox::types::SandboxResult {
                        network: Default::default(),
                        exit_code: 0,
                        stdout: String::new(),
                        stderr: String::new(),
                        duration: Duration::ZERO,
                        timed_out: false,
                        stdout_truncated: false,
                        stderr_truncated: false,
                    }))
                },
            )
            .await;
            let command = captured.into_inner().unwrap();
            match expected {
                Ok(Some(environment)) => {
                    result.unwrap();
                    let command = command.unwrap();
                    assert_eq!(command.cwd, dir.path());
                    assert_eq!(command.env, environment);
                }
                Ok(None) => {
                    result.unwrap();
                    assert!(command.unwrap().env.is_empty());
                }
                Err(reason) => {
                    assert!(result.unwrap_err().contains(&reason));
                    assert!(command.is_none());
                }
            }
        }
    }

    #[test]
    fn bootstrap_sandbox_resolves_only_the_selected_executable() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("bootstrap with spaces");
        std::fs::write(&binary, "binary").unwrap();
        let mut variables = BTreeMap::from([
            ("COGNIA_BOOTSTRAP_CONFIG".into(), "{}".into()),
            (
                "COGNIA_BOOTSTRAP_BINARY".into(),
                "bootstrap with spaces".into(),
            ),
            ("PATH".into(), dir.path().to_string_lossy().into()),
        ]);
        assert_eq!(
            bootstrap_executable(dir.path(), &variables),
            Some(binary.canonicalize().unwrap())
        );
        variables.remove("COGNIA_BOOTSTRAP_CONFIG");
        assert!(bootstrap_executable(dir.path(), &variables).is_none());
    }

    #[test]
    fn bootstrap_path_preserves_caller_search_path() {
        let inherited = PathBuf::from("/custom/bin");
        let path = bootstrap_search_path(Some(inherited.clone().into_os_string()));
        let parts: Vec<_> = std::env::split_paths(&path).collect();
        assert_eq!(parts.last(), Some(&inherited));
        assert!(MAX_TIMEOUT_SECS >= 600 + 5);
    }

    #[test]
    fn selects_script_for_the_execution_host() {
        let script = EnvironmentScript {
            default: "portable".into(),
            by_os: BTreeMap::from([
                ("macos".into(), "mac".into()),
                ("linux".into(), "linux".into()),
            ]),
        };
        assert_eq!(script.resolve_for("macos").unwrap(), "mac");
        assert_eq!(script.resolve_for("windows").unwrap(), "portable");
    }

    #[test]
    fn cloud_policy_is_sandboxed_and_network_off_by_default() {
        let policy = effective_policy(None, ExecutionHost::Cloud);
        assert!(policy.require_sandbox);
        assert_eq!(policy.network, EnvironmentNetworkPolicy::Off);
    }

    #[test]
    fn cloud_policy_reuses_the_existing_allowlist_shape() {
        let policy = effective_policy(
            Some(EnvironmentPolicy {
                allowed_domains: vec!["api.example.com".into()],
                ..EnvironmentPolicy::default()
            }),
            ExecutionHost::Cloud,
        );
        assert!(policy.require_sandbox);
        assert_eq!(
            policy.network,
            EnvironmentNetworkPolicy::Allowlist {
                hosts: vec!["api.example.com".into()]
            }
        );
    }

    #[test]
    fn local_network_restrictions_always_require_the_sandbox() {
        let network_off = effective_policy(
            Some(EnvironmentPolicy {
                network: Some(EnvironmentNetworkMode::Off),
                require_sandbox: Some(false),
                ..EnvironmentPolicy::default()
            }),
            ExecutionHost::Local,
        );
        assert!(network_off.require_sandbox);
        assert_eq!(network_off.network, EnvironmentNetworkPolicy::Off);

        let allowlist = effective_policy(
            Some(EnvironmentPolicy {
                allowed_domains: vec!["api.example.com".into()],
                require_sandbox: Some(false),
                ..EnvironmentPolicy::default()
            }),
            ExecutionHost::Local,
        );
        assert!(allowlist.require_sandbox);
        assert_eq!(
            allowlist.network,
            EnvironmentNetworkPolicy::Allowlist {
                hosts: vec!["api.example.com".into()]
            }
        );
    }

    #[test]
    fn validates_names_and_redacts_every_secret_occurrence() {
        assert!(valid_environment_name("API_TOKEN"));
        assert!(!valid_environment_name("1TOKEN"));
        assert!(!valid_environment_name("BAD-NAME"));
        assert_eq!(
            redact("token=secret and secret again".into(), &["secret".into()]),
            "token=[REDACTED] and [REDACTED] again"
        );
    }

    #[tokio::test]
    async fn refuses_connector_keyring_references_and_unauthorized_workspaces_f4() {
        let ws_a = tempfile::tempdir().unwrap();
        let ws_b = tempfile::tempdir().unwrap();

        // Store a connector secret in `com.cognia.platforms` and verify project execution refuses it.
        cognia_connectors::keyring::set("tg-f4", "botToken", "connector-secret").unwrap();
        let connector_err = run_once(
            script("echo $BOT_TOKEN".into()),
            ws_a.path().to_string_lossy().into(),
            BTreeMap::new(),
            vec![EnvironmentKeyringReference {
                variable: "BOT_TOKEN".into(),
                keyring_ref: "tg-f4:botToken".into(),
            }],
            None,
            None,
            ExecutionHost::Cloud,
            |_| async { Ok(None) },
            |_cmd, _policy| async {
                panic!("command must not spawn when keyring reference is refused")
            },
        )
        .await
        .unwrap_err();
        assert!(
            connector_err.contains("invalid project secret reference"),
            "{connector_err}"
        );
        let _ = cognia_connectors::keyring::delete("tg-f4", "botToken");

        // Store a project secret authorized ONLY for ws_a.
        let secret_name = format!("f4_exec_secret_{}", std::process::id());
        cognia_secrets::project_secrets::set(
            &secret_name,
            "super-secret-value",
            Some(ws_a.path()),
            None,
            100,
        )
        .unwrap();

        // ws_b must be refused before spawning.
        let unauth_err = run_once(
            script("echo $API_TOKEN".into()),
            ws_b.path().to_string_lossy().into(),
            BTreeMap::new(),
            vec![EnvironmentKeyringReference {
                variable: "API_TOKEN".into(),
                keyring_ref: secret_name.clone(),
            }],
            None,
            None,
            ExecutionHost::Cloud,
            |_| async { Ok(None) },
            |_cmd, _policy| async { panic!("unauthorized workspace must not spawn") },
        )
        .await
        .unwrap_err();
        assert!(
            unauth_err.contains("not authorized for this workspace"),
            "{unauth_err}"
        );

        // ws_a receives the secret and stdout redacts it.
        let ok = run_once(
            script("echo $API_TOKEN".into()),
            ws_a.path().to_string_lossy().into(),
            BTreeMap::new(),
            vec![EnvironmentKeyringReference {
                variable: "API_TOKEN".into(),
                keyring_ref: secret_name.clone(),
            }],
            None,
            None,
            ExecutionHost::Cloud,
            |_| async { Ok(None) },
            |command, _policy| async move {
                assert_eq!(
                    command.env.get("API_TOKEN").map(String::as_str),
                    Some("super-secret-value")
                );
                Ok(cognia_exec_sandbox::types::SandboxResult {
                    network: Default::default(),
                    exit_code: 0,
                    stdout: "got super-secret-value".into(),
                    stderr: String::new(),
                    duration: Duration::from_millis(1),
                    timed_out: false,
                    stdout_truncated: false,
                    stderr_truncated: false,
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(ok.stdout, "got [REDACTED]");
        let _ = cognia_secrets::project_secrets::delete(&secret_name);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_executions_serialize_across_symlink_aliases_of_same_workspace() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let parent = tempfile::tempdir().unwrap();
        let real_dir = parent.path().join("real");
        std::fs::create_dir(&real_dir).unwrap();
        let alias_dir = parent.path().join("alias");
        std::os::unix::fs::symlink(&real_dir, &alias_dir).unwrap();

        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));

        let run_one = |dir: PathBuf, active: Arc<AtomicUsize>, max_active: Arc<AtomicUsize>| async move {
            run_once(
                script("echo ok".into()),
                dir.to_string_lossy().into(),
                BTreeMap::new(),
                vec![],
                None,
                Some(5),
                ExecutionHost::Cloud,
                |_| async { Ok(None) },
                move |_cmd, _policy| {
                    let active = Arc::clone(&active);
                    let max_active = Arc::clone(&max_active);
                    async move {
                        let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                        max_active.fetch_max(current, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        active.fetch_sub(1, Ordering::SeqCst);
                        Ok(cognia_exec_sandbox::types::SandboxResult {
                            network: Default::default(),
                            exit_code: 0,
                            stdout: "ok".into(),
                            stderr: String::new(),
                            duration: Duration::from_millis(80),
                            timed_out: false,
                            stdout_truncated: false,
                            stderr_truncated: false,
                        })
                    }
                },
            )
            .await
            .unwrap()
        };

        let (first, second) = tokio::join!(
            run_one(real_dir, Arc::clone(&active), Arc::clone(&max_active)),
            run_one(alias_dir, Arc::clone(&active), Arc::clone(&max_active))
        );
        assert_eq!(first.exit_code, Some(0));
        assert_eq!(second.exit_code, Some(0));
        assert_eq!(
            max_active.load(Ordering::SeqCst),
            1,
            "same canonical workspace must never run two setups concurrently"
        );
    }

    #[tokio::test]
    async fn executions_in_distinct_workspaces_run_in_parallel() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let first_dir = tempfile::tempdir().unwrap();
        let second_dir = tempfile::tempdir().unwrap();
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(2));

        let run_one = |dir: PathBuf,
                       active: Arc<AtomicUsize>,
                       max_active: Arc<AtomicUsize>,
                       barrier: Arc<tokio::sync::Barrier>| async move {
            run_once(
                script("echo ok".into()),
                dir.to_string_lossy().into(),
                BTreeMap::new(),
                vec![],
                None,
                Some(5),
                ExecutionHost::Cloud,
                |_| async { Ok(None) },
                move |_cmd, _policy| {
                    let active = Arc::clone(&active);
                    let max_active = Arc::clone(&max_active);
                    let barrier = Arc::clone(&barrier);
                    async move {
                        let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                        max_active.fetch_max(current, Ordering::SeqCst);
                        barrier.wait().await;
                        active.fetch_sub(1, Ordering::SeqCst);
                        Ok(cognia_exec_sandbox::types::SandboxResult {
                            network: Default::default(),
                            exit_code: 0,
                            stdout: "ok".into(),
                            stderr: String::new(),
                            duration: Duration::ZERO,
                            timed_out: false,
                            stdout_truncated: false,
                            stderr_truncated: false,
                        })
                    }
                },
            )
            .await
            .unwrap()
        };

        let _ = tokio::join!(
            run_one(
                first_dir.path().to_path_buf(),
                Arc::clone(&active),
                Arc::clone(&max_active),
                Arc::clone(&barrier)
            ),
            run_one(
                second_dir.path().to_path_buf(),
                Arc::clone(&active),
                Arc::clone(&max_active),
                Arc::clone(&barrier)
            )
        );
        assert_eq!(max_active.load(Ordering::SeqCst), 2);
    }

    #[cfg(unix)]
    async fn execute(request: EnvironmentRunRequest) -> RunOutcome {
        execute_on_host(
            request,
            ExecutionHost::Local,
            |_| async { Ok(None) },
            cognia_exec_sandbox::run_confined,
        )
        .await
    }

    fn operation(name: &str) -> Option<String> {
        Some(format!("op-{name}-{}", uuid::Uuid::new_v4()))
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancel_stops_queued_and_active_operations_and_reports_termination() {
        let dir = tempfile::tempdir().unwrap();
        let active_id = operation("active");
        let queued_id = operation("queued");
        let active_task = tokio::spawn(execute(EnvironmentRunRequest {
            operation_id: active_id.clone(),
            ..request("echo running; sleep 30 & wait", dir.path())
        }));
        // Wait until the first operation registers and holds the workspace lock.
        tokio::time::sleep(Duration::from_millis(80)).await;
        let queued_task = tokio::spawn(execute(EnvironmentRunRequest {
            operation_id: queued_id.clone(),
            ..request("touch queued-should-not-run", dir.path())
        }));
        tokio::time::sleep(Duration::from_millis(40)).await;

        let stopped = ProjectEnvironmentCancelOutcome {
            cancelled: true,
            terminated: true,
        };
        let ack = project_environment_cancel(queued_id.unwrap()).await;
        assert_eq!(ack.unwrap(), stopped);
        assert!(queued_task.await.unwrap().unwrap().result.cancelled);
        assert!(!dir.path().join("queued-should-not-run").exists());

        let ack = project_environment_cancel(active_id.clone().unwrap()).await;
        assert_eq!(ack.unwrap(), stopped);
        let active = active_task.await.unwrap().unwrap().result;
        assert!(active.cancelled);
        assert!(!active.timed_out);
        assert_eq!(active.exit_code, None);

        // An operation that already ended has nothing left to stop.
        let ack = project_environment_cancel(active_id.unwrap()).await;
        assert_eq!(
            ack.unwrap(),
            ProjectEnvironmentCancelOutcome {
                cancelled: false,
                terminated: true,
            }
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_that_arrives_first_keeps_its_operation_from_starting() {
        let dir = tempfile::tempdir().unwrap();
        let id = operation("early");
        let ack = project_environment_cancel(id.clone().unwrap()).await;
        assert!(ack.unwrap().terminated);
        let run = execute(EnvironmentRunRequest {
            operation_id: id,
            ..request("touch ran", dir.path())
        });
        assert!(run.await.unwrap().result.cancelled);
        assert!(!dir.path().join("ran").exists());
    }

    type Sandboxed = std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<
                        cognia_exec_sandbox::types::SandboxResult,
                        cognia_exec_sandbox::types::SandboxError,
                    >,
                > + Send,
        >,
    >;

    /// A Host whose scripts each take `takes`, with the log of what they ran.
    #[derive(Clone)]
    struct SlowHost {
        takes: Duration,
        ran: Arc<SyncMutex<Vec<String>>>,
    }

    impl SlowHost {
        fn new(takes: Duration) -> Self {
            Self {
                takes,
                ran: Arc::default(),
            }
        }

        async fn execute(&self, request: EnvironmentRunRequest) -> RunOutcome {
            let host = self.clone();
            execute_on_host(
                request,
                ExecutionHost::Cloud,
                |_| async { Ok(None) },
                move |command, _policy| -> Sandboxed {
                    let host = host.clone();
                    Box::pin(async move {
                        let script = command.argv.last().unwrap().clone();
                        let name = if script.contains("mise install") {
                            "mise".to_string()
                        } else {
                            script
                        };
                        host.ran.lock().push(name.clone());
                        tokio::time::sleep(host.takes).await;
                        match name.strip_prefix("fail") {
                            Some(_) => Ok(cognia_exec_sandbox::types::SandboxResult {
                                exit_code: 1,
                                ..sandbox_result("")
                            }),
                            None => Ok(sandbox_result(&name)),
                        }
                    })
                },
            )
            .await
        }

        /// Ask, and keep asking the way a client does.
        async fn until_done(&self, mut request: EnvironmentRunRequest) -> RunOutcome {
            loop {
                let run = self.execute(request.clone()).await?;
                if !run.pending {
                    return Ok(run);
                }
                request.resume = true;
            }
        }

        fn ran(&self) -> Vec<String> {
            self.ran.lock().clone()
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_long_wait_and_a_long_script_span_short_requests() {
        let dir = tempfile::tempdir().unwrap();
        let host = SlowHost::new(Duration::from_secs(25 * 60));
        let started = tokio::time::Instant::now();
        let first = host.execute(EnvironmentRunRequest {
            operation_id: operation("first"),
            ..request("first", dir.path())
        });
        assert!(first.await.unwrap().pending);
        assert_eq!(started.elapsed(), ANSWER_WITHIN);

        let run = |name: &str| {
            host.until_done(EnvironmentRunRequest {
                operation_id: operation(name),
                ..request(name, dir.path())
            })
        };
        let (b, c) = tokio::join!(run("b"), run("c"));
        assert_eq!(b.unwrap().result.exit_code, Some(0));
        assert_eq!(c.unwrap().result.exit_code, Some(0));
        assert!(started.elapsed() >= Duration::from_secs(75 * 60));
        assert_eq!(host.ran(), ["first", "b", "c"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_waiting_run_nobody_asks_for_any_more_does_not_start() {
        let dir = tempfile::tempdir().unwrap();
        let host = SlowHost::new(Duration::from_secs(600));
        let first = EnvironmentRunRequest {
            operation_id: operation("first"),
            ..request("first", dir.path())
        };
        let left = EnvironmentRunRequest {
            operation_id: operation("left"),
            ..request("left", dir.path())
        };
        assert!(host.execute(first.clone()).await.unwrap().pending);
        assert!(host.execute(left.clone()).await.unwrap().pending);
        host.until_done(first).await.unwrap();
        let error = host.until_done(left).await.unwrap_err();
        assert!(error.contains("nothing waited"), "{error}");
        assert_eq!(host.ran(), ["first"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_run_without_an_id_is_answered_once_it_ended() {
        let dir = tempfile::tempdir().unwrap();
        let host = SlowHost::new(Duration::from_secs(300));
        let run = host.execute(request("only", dir.path())).await.unwrap();
        assert!(!run.pending);
        assert_eq!(run.result.stdout, "only");
    }

    #[tokio::test]
    async fn asking_again_finds_the_same_run_and_starts_none() {
        let dir = tempfile::tempdir().unwrap();
        let host = SlowHost::new(Duration::ZERO);
        let again = EnvironmentRunRequest {
            operation_id: operation("again"),
            ..request("once", dir.path())
        };
        for _ in 0..2 {
            let run = host.execute(again.clone()).await.unwrap();
            assert_eq!(run.result.stdout, "once");
        }
        assert_eq!(host.ran(), ["once"]);

        // A Host that restarted must not run the script a second time.
        let error = host
            .execute(EnvironmentRunRequest {
                operation_id: operation("lost"),
                resume: true,
                ..request("never", dir.path())
            })
            .await
            .unwrap_err();
        assert!(error.contains("no longer has the run"), "{error}");
        assert_eq!(host.ran(), ["once"]);
    }

    fn setup(key: &str, join: Option<SetupJoin>, seen: Option<String>) -> Option<SetupTurn> {
        Some(SetupTurn {
            key: Some(key.into()),
            join,
            seen,
        })
    }

    #[tokio::test]
    async fn a_setup_keeps_its_turn_from_mise_to_the_end_of_its_script() {
        let dir = tempfile::tempdir().unwrap();
        let host = SlowHost::new(Duration::from_millis(20));
        let run = |name: &str| {
            host.execute(EnvironmentRunRequest {
                mise: Some(MiseInstallSnapshot {
                    config: "[tools]\n".into(),
                    lockfile: None,
                    timeout_secs: None,
                }),
                setup: setup(name, Some(SetupJoin::Any), None),
                ..request(name, dir.path())
            })
        };
        let (a, b) = tokio::join!(run("a"), run("b"));
        assert_eq!(a.unwrap().result.stdout, "a");
        assert_eq!(b.unwrap().result.stdout, "b");
        let ran = host.ran();
        assert!(
            ran == ["mise", "a", "mise", "b"] || ran == ["mise", "b", "mise", "a"],
            "{ran:?}"
        );
    }

    #[tokio::test]
    async fn an_equal_setup_that_waited_is_answered_by_the_one_that_ran() {
        let dir = tempfile::tempdir().unwrap();
        let host = SlowHost::new(Duration::from_millis(20));
        let ask = |script: &str, join, seen| {
            host.execute(EnvironmentRunRequest {
                setup: setup(script, join, seen),
                ..request(script, dir.path())
            })
        };
        let waited = Some(SetupJoin::Waited);
        let (a, b) = tokio::join!(ask("install", waited, None), ask("install", waited, None));
        let same: Vec<_> = [a, b]
            .into_iter()
            .filter_map(|run| run.unwrap().same_setup)
            .collect();
        assert_eq!(same.len(), 1);
        assert_eq!(host.ran().len(), 1);

        // One that ended before this request answers it only when it may.
        let earlier = ask("install", Some(SetupJoin::Any), None).await.unwrap();
        assert_eq!(earlier.same_setup.as_ref(), Some(&same[0]));
        assert_eq!(host.ran().len(), 1);
        for join in [waited, None] {
            let before = host.ran().len();
            let run = ask("install", join, None).await.unwrap();
            assert!(run.same_setup.is_none());
            assert_eq!(host.ran().len(), before + 1);
        }

        // Nor when the client has checked its result and found it lacking.
        let any = Some(SetupJoin::Any);
        let checked = ask("install", any, None).await.unwrap().same_setup;
        assert!(checked.is_some());
        let before = host.ran().len();
        let run = ask("install", any, checked).await.unwrap();
        assert!(run.same_setup.is_none());
        assert_eq!(host.ran().len(), before + 1);
    }

    #[tokio::test]
    async fn a_setup_that_failed_or_differs_answers_no_other() {
        let dir = tempfile::tempdir().unwrap();
        let host = SlowHost::new(Duration::ZERO);
        let any = Some(SetupJoin::Any);
        for script in ["fail", "fail", "install", "other", "install"] {
            let run = host
                .execute(EnvironmentRunRequest {
                    setup: setup(script, any, None),
                    ..request(script, dir.path())
                })
                .await
                .unwrap();
            assert!(run.same_setup.is_none(), "{script}");
        }
        assert_eq!(host.ran().len(), 5);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_mise_install_ends_the_setup_and_names_the_step() {
        let dir = tempfile::tempdir().unwrap();
        let run = run_in_turn(
            EnvironmentRunRequest {
                mise: Some(MiseInstallSnapshot {
                    config: "[tools]\n".into(),
                    lockfile: None,
                    timeout_secs: None,
                }),
                ..request("install", dir.path())
            },
            &Operation::new(None),
            ExecutionHost::Cloud,
            |_| async { Ok(None) },
            |command, _policy| {
                assert!(command.argv.last().unwrap().contains("mise install"));
                std::future::ready(Ok(cognia_exec_sandbox::types::SandboxResult {
                    exit_code: 7,
                    stderr: "no such tool".into(),
                    ..sandbox_result("")
                }))
            },
        )
        .await
        .unwrap();
        assert!(run.ended_in_mise);
        assert_eq!(run.result.exit_code, Some(7));
        assert_eq!(run.result.stderr, "no such tool");
    }

    #[tokio::test]
    async fn a_host_without_mise_says_so_and_runs_the_script() {
        let dir = tempfile::tempdir().unwrap();
        let run = run_in_turn(
            EnvironmentRunRequest {
                mise: Some(MiseInstallSnapshot {
                    config: "[tools]\n".into(),
                    lockfile: None,
                    timeout_secs: None,
                }),
                ..request("install", dir.path())
            },
            &Operation::new(None),
            ExecutionHost::Cloud,
            |_| async { Ok(None) },
            |command, _policy| {
                let mise = command.argv.last().unwrap().contains("mise install");
                std::future::ready(Ok(sandbox_result(if mise {
                    "cognia-setup-notice:miseMissing\n"
                } else {
                    "installed"
                })))
            },
        )
        .await
        .unwrap();
        assert_eq!(run.mise_notice.as_deref(), Some("miseMissing"));
        assert_eq!(run.result.stdout, "installed");
    }

    #[test]
    fn answers_with_only_what_there_is_to_say() {
        let plain = serde_json::to_value(EnvironmentRun::from(ShellResult::default())).unwrap();
        assert_eq!(plain, serde_json::to_value(ShellResult::default()).unwrap());
    }
}

//! Python host subprocess management + NDJSON RPC.
//!
//! One [`PluginHost`] per loaded plugin: spawns
//! `<interpreter> -u <host.py>` with piped stdio (mirroring the Node
//! sidecar pattern in `src-tauri/src/claude/sidecar.rs`), correlates
//! requests/responses by numeric id through a pending-map of oneshot
//! senders, and forwards the child's stderr into the app log.
//!
//! Failure policy: a timeout or protocol corruption kills the process —
//! a host that stopped answering is unrecoverable by design (state lives
//! in the dead interpreter). Pending calls fail immediately when the
//! child exits.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex, OwnedSemaphorePermit, Semaphore};

const MAX_STDOUT_LINE_BYTES: usize = 16 * 1024 * 1024; // 16 MiB cap per NDJSON frame
const MAX_STDERR_LINE_BYTES: usize = 64 * 1024; // 64 KiB cap per log line
const OUTBOUND_PERMIT_TTL: Duration = Duration::from_secs(65);
/// One deadline for the whole graceful stop: sending `shutdown`, the plugin's
/// `on_shutdown` (including the host calls it makes) and reading the reply.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

/// Read a single `\n`-terminated line up to `max_bytes`, discarding any excess
/// bytes until `\n` or EOF so an unbounded line cannot OOM the host process.
async fn read_line_capped<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<Option<(String, bool)>> {
    let mut collected = Vec::new();
    let mut truncated = false;
    loop {
        let buf = reader.fill_buf().await?;
        if buf.is_empty() {
            if collected.is_empty() && !truncated {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let chunk = &buf[..pos];
            if !truncated {
                let remaining = max_bytes.saturating_sub(collected.len());
                if chunk.len() <= remaining {
                    collected.extend_from_slice(chunk);
                } else {
                    collected.extend_from_slice(&chunk[..remaining]);
                    truncated = true;
                }
            }
            reader.consume(pos + 1);
            break;
        } else {
            if !truncated {
                let remaining = max_bytes.saturating_sub(collected.len());
                if buf.len() <= remaining {
                    collected.extend_from_slice(buf);
                } else {
                    collected.extend_from_slice(&buf[..remaining]);
                    truncated = true;
                }
            }
            let len = buf.len();
            reader.consume(len);
        }
    }
    if collected.ends_with(b"\r") {
        collected.pop();
    }
    Ok(Some((
        String::from_utf8_lossy(&collected).into_owned(),
        truncated,
    )))
}

use super::discover::Interpreter;
use super::events::{EventSink, HostRequestSink, PythonEvent, PythonHostRequest};
use crate::{PluginError, Result};

/// Timeout for cheap control calls (ping, get_tools, get_info).
pub const CONTROL_TIMEOUT: Duration = Duration::from_secs(10);
/// Timeout for plugin code execution (call_tool, call, import_main —
/// imports can be slow on cold caches).
pub const CALL_TIMEOUT: Duration = Duration::from_secs(120);
/// Per-host in-flight request cap. Inbound requests are served concurrently
/// by the host's asyncio loop, so this bounds how much work the host app will
/// push at one plugin at a time.
pub const DEFAULT_MAX_CONCURRENT_CALLS: usize = 4;

/// Per-host cap on `host_request` frames being routed at once (ADR-0145).
///
/// This is a throughput gate, not a recursion guard: excess frames queue here
/// rather than failing. The recursion backstop lives in `host.py`
/// (`_MAX_INFLIGHT_HOST_CALLS`, default 16) and must stay *above* this number
/// — a plugin recursing without end keeps issuing frames, so it trips its own
/// counter while this gate only ever shapes the rate.
pub const DEFAULT_MAX_OUTBOUND_HOST_CALLS: usize = 8;

/// Spawn-time knobs for one host. Grows with host-level settings (env,
/// concurrency) without churning the `spawn` signature.
#[derive(Clone, Default)]
pub struct HostOptions {
    /// Renderer notification sink; `None` keeps log-only behavior.
    pub sink: Option<EventSink>,
    /// Where `host_request` frames go. `None` refuses every plugin -> host
    /// call with a clear error instead of leaving the plugin to time out.
    pub host_request_sink: Option<HostRequestSink>,
    /// Opaque lifecycle generation copied onto every renderer event.
    pub generation: String,
    /// In-flight request cap; `None` → [`DEFAULT_MAX_CONCURRENT_CALLS`].
    pub max_concurrent_calls: Option<usize>,
    /// Outbound host-call gate; `None` → [`DEFAULT_MAX_OUTBOUND_HOST_CALLS`].
    pub max_outbound_host_calls: Option<usize>,
    /// Extra environment variables forwarded to the host process.
    pub env: HashMap<String, String>,
    /// ADR-0028 — when true, the interpreter is launched under the OS
    /// sandbox (`bwrap` / `sandbox-exec`) on Linux/macOS. Off by default;
    /// Windows is not wrapped (its restricted-token runner captures output to
    /// a temp file and can't host a long-lived stdio JSON-RPC process — a
    /// live-pipe variant is a follow-up). Strict: a sandboxed spawn fails
    /// closed when no backend is available rather than running unsandboxed.
    pub sandboxed: bool,
    /// Plugin install directory bound read-only inside the OS sandbox so the
    /// interpreter can import the plugin's own `.py` source files.
    pub plugin_path: Option<PathBuf>,
    /// Whether the plugin has a `network:*` grant; sandbox defaults to `Off`.
    pub allow_network: bool,
    /// Where answers to this host's `host_request` frames are routed. The
    /// runtime shares one table across every host it spawns.
    pub reply_routes: Arc<HostReplyRoutes>,
}

/// Routes an answer to the exact host process that asked.
///
/// A `host_request` frame leaves Rust with a runtime-unique wire id instead of
/// the plugin's own id, and the answer finds its process through this table.
/// The plugin registry is not consulted: a host that is still running
/// `import_main` (not yet published) or already running `on_shutdown`
/// (already unpublished) must be answerable, and a lazily respawned process
/// that reuses its generation must never receive an answer meant for its
/// predecessor, whose plugin-assigned ids overlap with its own.
#[derive(Default)]
pub struct HostReplyRoutes {
    next_wire_id: AtomicU64,
    routes: parking_lot::Mutex<HashMap<u64, HostReplyRoute>>,
}

struct HostReplyRoute {
    plugin_id: String,
    generation: String,
    /// The id the plugin assigned, which its `host_response` must carry.
    local_id: u64,
    host: Weak<PluginHost>,
}

impl HostReplyRoutes {
    fn register(
        &self,
        plugin_id: &str,
        generation: &str,
        local_id: u64,
        host: Weak<PluginHost>,
    ) -> u64 {
        let wire_id = self.next_wire_id.fetch_add(1, Ordering::Relaxed) + 1;
        self.routes.lock().insert(
            wire_id,
            HostReplyRoute {
                plugin_id: plugin_id.to_string(),
                generation: generation.to_string(),
                local_id,
                host,
            },
        );
        wire_id
    }

    /// Drop every route of a host whose process ended: nothing can answer
    /// them any more.
    fn forget_host(&self, host: &Weak<PluginHost>) {
        self.routes
            .lock()
            .retain(|_, route| !Weak::ptr_eq(&route.host, host));
    }

    /// Number of requests still waiting for an answer (tests).
    #[cfg(test)]
    pub(crate) fn pending(&self) -> usize {
        self.routes.lock().len()
    }

    /// Deliver the answer to wire request `wire_id`. The route is consumed
    /// only when plugin id and generation match, so a forged or misrouted
    /// answer cannot cancel the real one.
    pub async fn answer(
        &self,
        plugin_id: &str,
        generation: &str,
        wire_id: u64,
        outcome: std::result::Result<Value, String>,
    ) -> Result<()> {
        let route = {
            let mut routes = self.routes.lock();
            match routes.get(&wire_id) {
                None => {
                    return Err(PluginError::NotFound(format!(
                        "no pending host request {wire_id} for python plugin {plugin_id}"
                    )))
                }
                Some(route) if route.plugin_id != plugin_id || route.generation != generation => {
                    return Err(PluginError::InvalidArgument(format!(
                        "stale python plugin generation for {plugin_id}"
                    )))
                }
                Some(_) => routes.remove(&wire_id).expect("route checked above"),
            }
        };
        let host = route
            .host
            .upgrade()
            .filter(|host| !host.is_exited())
            .ok_or_else(|| {
                PluginError::InvalidArgument(format!(
                    "python host for {plugin_id} is no longer running; \
                     host request {wire_id} cannot be answered"
                ))
            })?;
        host.respond_to_host_request(route.local_id, outcome).await
    }
}

/// How a host stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShutdownOutcome {
    /// `on_shutdown` finished and the host said goodbye.
    Graceful,
    /// The grace period ran out or the shutdown request failed; the process
    /// was terminated with the reason given.
    Forced(String),
}

/// Build the launcher scope for a sandboxed Python host. Pure (no I/O) so the
/// bind set is host-unit-testable on every platform.
///
/// Three binds matter beyond the launcher's standard system paths:
///   * the host-script's directory — re-exposed read-only *after* the
///     launcher's `--tmpfs /tmp`, so the embedded `host.py` (written to a temp
///     path by the loader) stays visible inside the sandbox;
///   * the plugin's install directory (read-only) so Python can import the
///     plugin's own modules;
///   * the interpreter's prefix — a venv root (covering its
///     `lib/.../site-packages`) or a no-op under `/usr` (already bound).
///
/// Writes are confined to a scratch tmp dir; network is Off unless granted.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn python_host_scope(
    host_script: &Path,
    interpreter_program: &str,
    plugin_path: Option<&Path>,
    allow_network: bool,
) -> cognia_exec_sandbox::launcher::LaunchScope {
    let canonical_or_raw = |p: &Path| {
        std::fs::canonicalize(p)
            .unwrap_or_else(|_| p.to_path_buf())
            .to_string_lossy()
            .into_owned()
    };
    let mut readable: Vec<String> = Vec::new();
    if let Some(dir) = host_script.parent() {
        readable.push(canonical_or_raw(dir));
    }
    if let Some(dir) = plugin_path {
        readable.push(canonical_or_raw(dir));
    }
    if let Some(prefix) = interpreter_prefix(interpreter_program) {
        readable.push(canonical_or_raw(Path::new(&prefix)));
    }
    let scratch_path = std::env::temp_dir();
    let scratch = canonical_or_raw(&scratch_path);
    cognia_exec_sandbox::launcher::LaunchScope {
        cwd: scratch.clone(),
        writable: vec![scratch],
        readable,
        denied_readable: Vec::new(),
        network: if allow_network {
            cognia_exec_sandbox::types::NetworkPolicy::On
        } else {
            cognia_exec_sandbox::types::NetworkPolicy::Off
        },
        ..Default::default()
    }
}

/// The read-only prefix a non-system interpreter needs so its standard library
/// + `site-packages` resolve. For `/home/u/.venv/bin/python` → `/home/u/.venv`
///
/// (`bin`'s parent); for a system `/usr/bin/python3` → `None` (the launcher
/// already binds `/usr`); for a bare PATH name → `None`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn interpreter_prefix(program: &str) -> Option<String> {
    let path = Path::new(program);
    if path.components().count() < 2 {
        return None; // bare name resolved on PATH
    }
    let prefix = path.parent()?.parent()?;
    let s = prefix.to_string_lossy();
    // System prefixes are already bound by the launcher baseline.
    if s == "/usr" || s == "/" || s.is_empty() {
        return None;
    }
    Some(s.into_owned())
}

/// True when an OS sandbox launcher (`bwrap` on Linux, `sandbox-exec` on macOS)
/// is available on this host.
pub(crate) fn sandbox_backend_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        Path::new("/usr/bin/sandbox-exec").exists()
    }
    #[cfg(target_os = "linux")]
    {
        which_on_path("bwrap").is_some()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        false
    }
}

/// Resolve the effective Python OS sandbox flag from an optional explicit user
/// override:
/// - `Some(true)` -> strict fail-closed sandbox;
/// - `Some(false)` -> explicitly disabled;
/// - `None` -> enabled automatically when an OS sandbox backend is available,
///   otherwise gracefully degrades to unsandboxed with a warning message.
pub(crate) fn resolve_sandboxed_mode(explicit: Option<bool>) -> (bool, Option<&'static str>) {
    match explicit {
        Some(flag) => (flag, None),
        None if sandbox_backend_available() => (true, None),
        None => (
            false,
            Some("OS sandbox backend unavailable on this host; running Python plugin unsandboxed"),
        ),
    }
}

/// Build the interpreter command, optionally wrapped in the OS sandbox
/// launcher (`bwrap` / `sandbox-exec`). Strict: a sandboxed request that can't
/// resolve a backend fails closed rather than running the host unsandboxed.
fn build_host_command(
    sandboxed: bool,
    program: &str,
    args: &[String],
    host_script: &Path,
    plugin_path: Option<&Path>,
    allow_network: bool,
) -> Result<Command> {
    if sandboxed {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let prefix = python_launch_prefix(host_script, program, plugin_path, allow_network)
                .ok_or_else(|| {
                    PluginError::PythonHost(
                        "sandboxed python host requested but no sandbox backend \
                         (bwrap / sandbox-exec) is available"
                            .into(),
                    )
                })?;
            let mut cmd = Command::new(&prefix[0]);
            for a in &prefix[1..] {
                cmd.arg(a);
            }
            cmd.arg(program).args(args).arg("-u").arg(host_script);
            return Ok(cmd);
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let _ = (plugin_path, allow_network);
            // The Windows restricted-token runner captures output to a temp
            // file and can't host a long-lived stdio JSON-RPC process; a
            // live-pipe variant is a follow-up.
            return Err(PluginError::PythonHost(
                "sandboxed python host is not yet supported on this platform".into(),
            ));
        }
    }
    let _ = (plugin_path, allow_network);
    let mut cmd = Command::new(program);
    cmd.args(args).arg("-u").arg(host_script);
    Ok(cmd)
}

#[cfg(target_os = "linux")]
fn python_launch_prefix(
    host_script: &Path,
    program: &str,
    plugin_path: Option<&Path>,
    allow_network: bool,
) -> Option<Vec<String>> {
    let bwrap = which_on_path("bwrap")?;
    // Shared empty read-only dir bound over secret stores so the confined host
    // can't read `~/.ssh` / `~/.aws` / cognia's credential store (mirrors the
    // one-shot Linux backend).
    let empty_dir = std::env::temp_dir().join("cognia-sandbox-empty");
    let _ = std::fs::create_dir_all(&empty_dir);
    Some(cognia_exec_sandbox::launcher::bwrap_prefix(
        &bwrap,
        &python_host_scope(host_script, program, plugin_path, allow_network),
        &empty_dir,
    ))
}

fn set_host_env(cmd: &mut Command, sandboxed: bool, env: HashMap<String, String>) {
    cmd.env_clear();
    for key in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd.envs(scrub_host_env(sandboxed, env));
}

/// Drop code-injection env vars (`LD_PRELOAD`, `NODE_OPTIONS`, `GIT_SSH_COMMAND`,
/// …) from a sandboxed Python host's forwarded env — mirrors the one-shot
/// backend's `filter_env` so a confined plugin host can't inject code into the
/// child processes it spawns. Unsandboxed hosts are unchanged.
fn scrub_host_env(sandboxed: bool, env: HashMap<String, String>) -> Vec<(String, String)> {
    env.into_iter()
        .filter(|(k, _)| !(sandboxed && cognia_exec_sandbox::env::is_dangerous_env_key(k)))
        .collect()
}

#[cfg(target_os = "macos")]
fn python_launch_prefix(
    host_script: &Path,
    program: &str,
    plugin_path: Option<&Path>,
    allow_network: bool,
) -> Option<Vec<String>> {
    if !Path::new("/usr/bin/sandbox-exec").exists() {
        return None;
    }
    Some(cognia_exec_sandbox::launcher::sandbox_exec_prefix(
        &python_host_scope(host_script, program, plugin_path, allow_network),
    ))
}

#[cfg(target_os = "linux")]
fn which_on_path(name: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join(name))
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned())
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

type PendingMap = Arc<parking_lot::Mutex<HashMap<u64, oneshot::Sender<HostReply>>>>;

/// Raw host response: `Ok(result)` for `ok: true`, `Err(message)` for
/// `ok: false` or transport-level failures.
type HostReply = std::result::Result<Value, String>;

/// One parsed stdout line, classified. Extracted as a pure function so the
/// frame grammar is unit-testable without a live subprocess or `AppHandle`.
#[derive(Debug)]
pub enum Frame {
    /// Correlated reply — has a numeric `id`.
    Reply(Value),
    /// Un-correlated notification — `{"type":"event","event":...}`.
    Event {
        event: String,
        call_id: Option<u64>,
        data: Value,
    },
    /// Plugin -> host RPC request — `{"type":"host_request","id":...}`.
    HostRequest {
        id: u64,
        method: String,
        params: Value,
    },
    /// Neither a reply nor a well-formed event.
    Malformed(Value),
}

/// Classify one protocol frame.
///
/// `host_request` is matched **first**, on its explicit `type` tag: it also
/// carries a numeric `id`, so the "replies win" rule below would otherwise
/// swallow it into the pending map and hang the plugin. After that, replies
/// win — a frame carrying a numeric `id` is always a reply, so event frames
/// can never collide with the request-id namespace.
pub fn classify_frame(value: Value) -> Frame {
    if value.get("type").and_then(Value::as_str) == Some("host_request") {
        let id = value.get("id").and_then(Value::as_u64);
        let method = value
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_string);
        return match (id, method) {
            (Some(id), Some(method)) => Frame::HostRequest {
                id,
                method,
                params: value.get("params").cloned().unwrap_or(Value::Null),
            },
            _ => Frame::Malformed(value),
        };
    }
    if value.get("id").and_then(Value::as_u64).is_some() {
        return Frame::Reply(value);
    }
    if value.get("type").and_then(Value::as_str) == Some("event") {
        if let Some(event) = value.get("event").and_then(Value::as_str) {
            return Frame::Event {
                event: event.to_string(),
                call_id: value.get("call_id").and_then(Value::as_u64),
                data: value.get("data").cloned().unwrap_or(Value::Null),
            };
        }
    }
    Frame::Malformed(value)
}

/// A live Python host subprocess for one plugin.
pub struct PluginHost {
    plugin_id: String,
    generation: String,
    pid: Option<u32>,
    /// The process handle has its own lock so `kill` never queues behind a
    /// writer blocked on a full stdin pipe.
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    sink: Option<EventSink>,
    next_id: AtomicU64,
    pending: PendingMap,
    /// Back-pressure: bounds in-flight requests per host.
    semaphore: Semaphore,
    /// Bounds `host_request` frames being routed at once. A permit is taken
    /// when the frame arrives and released when the response is written, so
    /// the gate measures real in-flight host work rather than dispatch rate.
    outbound_gate: Arc<Semaphore>,
    /// request_id -> its held gate permit. Dropping the entry releases it.
    outbound_permits: Arc<parking_lot::Mutex<HashMap<u64, OwnedSemaphorePermit>>>,
    /// Epoch ms of the most recent request activity (for idle shutdown).
    pub last_activity: AtomicU64,
    active_requests: AtomicU64,
    /// Set once stdout reaches EOF or `kill()` runs so callers can auto-demote
    /// and respawn a crashed/timed-out subprocess.
    exited: Arc<AtomicBool>,
}

// Includes requests waiting for the semaphore. Publish the completion timestamp
// before the final decrement, including on failed writes and cancelled futures.
struct RequestActivity<'a>(&'a PluginHost);

impl Drop for RequestActivity<'_> {
    fn drop(&mut self) {
        self.0
            .last_activity
            .store(now_epoch_ms(), Ordering::Relaxed);
        self.0.active_requests.fetch_sub(1, Ordering::Release);
    }
}

impl PluginHost {
    /// OS process id captured when the host subprocess was spawned.
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// True once the host subprocess has exited or been killed.
    pub fn is_exited(&self) -> bool {
        self.exited.load(Ordering::Acquire)
    }

    /// Spawn `<interpreter argv> -u <host_script>` and wire the stdio tasks.
    pub async fn spawn(
        plugin_id: &str,
        interpreter: &Interpreter,
        host_script: &Path,
        options: HostOptions,
    ) -> Result<Arc<Self>> {
        let HostOptions {
            sink,
            host_request_sink,
            generation,
            max_concurrent_calls,
            max_outbound_host_calls,
            env,
            sandboxed,
            plugin_path,
            allow_network,
            reply_routes,
        } = options;
        let (program, args) = interpreter
            .argv_prefix
            .split_first()
            .ok_or_else(|| PluginError::PythonHost("empty interpreter argv".into()))?;

        let mut cmd = build_host_command(
            sandboxed,
            program,
            args,
            host_script,
            plugin_path.as_deref(),
            allow_network,
        )?;
        set_host_env(&mut cmd, sandboxed, env);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        // Mirrors sidecar.rs:272-276 — no console flash in release builds.
        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            PluginError::PythonHost(format!(
                "failed to spawn python host ({}): {e}",
                interpreter.argv_prefix.join(" ")
            ))
        })?;

        let pid = child.id();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| PluginError::PythonHost("child has no stdout".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| PluginError::PythonHost("child has no stderr".into()))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| PluginError::PythonHost("child has no stdin".into()))?;

        let host = Arc::new(Self {
            plugin_id: plugin_id.to_string(),
            generation: generation.clone(),
            pid,
            child: Mutex::new(Some(child)),
            stdin: Mutex::new(Some(stdin)),
            sink: sink.clone(),
            next_id: AtomicU64::new(1),
            pending: Arc::new(parking_lot::Mutex::new(HashMap::new())),
            semaphore: Semaphore::new(
                max_concurrent_calls
                    .unwrap_or(DEFAULT_MAX_CONCURRENT_CALLS)
                    .max(1),
            ),
            outbound_gate: Arc::new(Semaphore::new(
                max_outbound_host_calls
                    .unwrap_or(DEFAULT_MAX_OUTBOUND_HOST_CALLS)
                    .max(1),
            )),
            outbound_permits: Arc::new(parking_lot::Mutex::new(HashMap::new())),
            last_activity: AtomicU64::new(now_epoch_ms()),
            active_requests: AtomicU64::new(0),
            exited: Arc::new(AtomicBool::new(false)),
        });

        // stdout reader: resolve pending requests by id; route notification
        // frames to the renderer sink.
        {
            let pending = Arc::clone(&host.pending);
            let plugin_id = host.plugin_id.clone();
            let generation = generation.clone();
            let sink = sink.clone();
            let host_request_sink = host_request_sink.clone();
            let outbound_gate = Arc::clone(&host.outbound_gate);
            let outbound_permits = Arc::clone(&host.outbound_permits);
            let exited = Arc::clone(&host.exited);
            let weak_host = Arc::downgrade(&host);
            let reply_routes = Arc::clone(&reply_routes);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout);
                loop {
                    match read_line_capped(&mut reader, MAX_STDOUT_LINE_BYTES).await {
                        Ok(Some((line, truncated))) => {
                            if truncated {
                                log::warn!(
                                    "[python.{plugin_id}] stdout protocol line exceeded {} bytes; dropping",
                                    MAX_STDOUT_LINE_BYTES
                                );
                                continue;
                            }
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            match serde_json::from_str::<Value>(trimmed) {
                                Ok(value) => match classify_frame(value) {
                                    Frame::Reply(reply) => {
                                        dispatch_reply(&pending, &plugin_id, &reply)
                                    }
                                    Frame::Event {
                                        event,
                                        call_id,
                                        data,
                                    } => {
                                        if let Some(sink) = &sink {
                                            sink(PythonEvent {
                                                plugin_id: plugin_id.clone(),
                                                generation: generation.clone(),
                                                kind: event,
                                                call_id,
                                                data,
                                            });
                                        }
                                    }
                                    Frame::HostRequest { id, method, params } => {
                                        route_host_request(
                                            RouteHostRequest {
                                                host: weak_host.clone(),
                                                sink: host_request_sink.clone(),
                                                gate: Arc::clone(&outbound_gate),
                                                permits: Arc::clone(&outbound_permits),
                                                routes: Arc::clone(&reply_routes),
                                                plugin_id: plugin_id.clone(),
                                                generation: generation.clone(),
                                            },
                                            id,
                                            method,
                                            params,
                                        );
                                    }
                                    Frame::Malformed(value) => log::warn!(
                                        "[python.{plugin_id}] malformed protocol frame: {value}"
                                    ),
                                },
                                Err(e) => log::warn!(
                                    "[python.{plugin_id}] non-JSON protocol line ({e}): {}",
                                    &trimmed[..trimmed.len().min(200)]
                                ),
                            }
                        }
                        Ok(None) => break, // EOF — child exited
                        Err(e) => {
                            log::warn!("[python.{plugin_id}] stdout read error: {e}");
                            break;
                        }
                    }
                }
                // Child is gone: mark exited so callers auto-demote/respawn,
                // tell the renderer, then fail everything still in flight.
                exited.store(true, Ordering::Release);
                if let Some(sink) = &sink {
                    sink(PythonEvent {
                        plugin_id: plugin_id.clone(),
                        generation: generation.clone(),
                        kind: "exit".into(),
                        call_id: None,
                        data: Value::Null,
                    });
                }
                let mut map = pending.lock();
                for (_, tx) in map.drain() {
                    let _ = tx.send(Err("python host exited".into()));
                }
                drop(map);
                // Nothing will ever answer these now; releasing the permits
                // keeps the gate from staying closed on a dead host.
                outbound_permits.lock().clear();
                reply_routes.forget_host(&weak_host);
            });
        }

        // stderr reader: plugin prints + host diagnostics → app log AND the
        // renderer log surface.
        {
            let plugin_id = host.plugin_id.clone();
            let generation = generation.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                while let Ok(Some((line, truncated))) =
                    read_line_capped(&mut reader, MAX_STDERR_LINE_BYTES).await
                {
                    let display_line = if truncated {
                        format!("{line} [truncated]")
                    } else {
                        line
                    };
                    log::info!("[python.{plugin_id}] {display_line}");
                    if let Some(sink) = &sink {
                        sink(PythonEvent {
                            plugin_id: plugin_id.clone(),
                            generation: generation.clone(),
                            kind: "log".into(),
                            call_id: None,
                            data: serde_json::json!({ "line": display_line }),
                        });
                    }
                }
            });
        }

        Ok(host)
    }

    /// Write one NDJSON frame to the child's stdin.
    async fn write_line(&self, line: &str) -> Result<()> {
        let mut guard = self.stdin.lock().await;
        let stdin = guard
            .as_mut()
            .ok_or_else(|| PluginError::PythonHost("python host is not running".into()))?;
        let write = async {
            stdin.write_all(line.as_bytes()).await?;
            stdin.write_all(b"\n").await?;
            stdin.flush().await?;
            std::io::Result::Ok(())
        };
        write
            .await
            .map_err(|e| PluginError::PythonHost(format!("stdin write failed: {e}")))
    }

    /// Answer one plugin -> host RPC request. Releases the outbound gate
    /// permit whether or not the write succeeds — a permit held by a frame
    /// nobody can deliver would close the gate permanently.
    pub async fn respond_to_host_request(
        &self,
        request_id: u64,
        outcome: std::result::Result<Value, String>,
    ) -> Result<()> {
        self.outbound_permits.lock().remove(&request_id);
        let frame = match outcome {
            Ok(result) => json!({
                "type": "host_response", "id": request_id, "ok": true, "result": result
            }),
            Err(error) => json!({
                "type": "host_response", "id": request_id, "ok": false, "error": error
            }),
        };
        self.write_line(&serde_json::to_string(&frame)?).await
    }

    /// Send one request and await its correlated reply.
    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        self.active_requests.fetch_add(1, Ordering::AcqRel);
        let _activity = RequestActivity(self);
        // Back-pressure: never closed, so acquire only fails on overflow —
        // treat that as a host error rather than panicking.
        let _permit = self
            .semaphore
            .acquire()
            .await
            .map_err(|_| PluginError::PythonHost("host request gate closed".into()))?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(id, tx);

        let line = serde_json::to_string(&json!({
            "id": id,
            "method": method,
            "params": params,
        }))?;

        if let Err(e) = self.write_line(&line).await {
            self.pending.lock().remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(message))) => Err(PluginError::PythonHost(message)),
            // Sender dropped without a reply — reader task ended abnormally.
            Ok(Err(_)) => Err(PluginError::PythonHost("python host exited".into())),
            Err(_) => {
                self.pending.lock().remove(&id);
                self.kill().await;
                Err(PluginError::PythonHost(format!(
                    "request '{method}' timed out after {}s; host killed",
                    timeout.as_secs()
                )))
            }
        }
    }

    /// Milliseconds since the last request activity on this host.
    pub fn idle_ms(&self) -> u64 {
        if self.active_requests.load(Ordering::Acquire) > 0 {
            return 0;
        }
        now_epoch_ms().saturating_sub(self.last_activity.load(Ordering::Relaxed))
    }

    /// Graceful termination, then a hard kill. [`SHUTDOWN_GRACE`] bounds the
    /// whole exchange: writing the `shutdown` frame, the plugin's
    /// `on_shutdown` and its reply. The frame skips the call gate, so a busy
    /// tool cannot use up the grace period before `on_shutdown` starts. A
    /// forced stop is logged and reported on the plugin's log surface.
    pub async fn shutdown(&self) -> ShutdownOutcome {
        let outcome = match tokio::time::timeout(
            SHUTDOWN_GRACE,
            self.exchange("shutdown", json!({})),
        )
        .await
        {
            Ok(Ok(_)) => ShutdownOutcome::Graceful,
            Ok(Err(error)) => ShutdownOutcome::Forced(error.to_string()),
            Err(_) => ShutdownOutcome::Forced(format!(
                "on_shutdown did not finish within {}s",
                SHUTDOWN_GRACE.as_secs()
            )),
        };
        self.kill().await;
        if let ShutdownOutcome::Forced(reason) = &outcome {
            let line = format!("python host terminated without a clean shutdown: {reason}");
            log::warn!("[python.{}] {line}", self.plugin_id);
            if let Some(sink) = &self.sink {
                sink(PythonEvent {
                    plugin_id: self.plugin_id.clone(),
                    generation: self.generation.clone(),
                    kind: "log".into(),
                    call_id: None,
                    data: json!({ "line": line }),
                });
            }
        }
        outcome
    }

    /// Write one control request and await its reply, outside the call gate
    /// and without a deadline of its own: the caller bounds it.
    async fn exchange(&self, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(id, tx);
        let line = serde_json::to_string(&json!({
            "id": id,
            "method": method,
            "params": params,
        }))?;
        if let Err(error) = self.write_line(&line).await {
            self.pending.lock().remove(&id);
            return Err(error);
        }
        match rx.await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(message)) => Err(PluginError::PythonHost(message)),
            Err(_) => Err(PluginError::PythonHost("python host exited".into())),
        }
    }

    /// Terminate the subprocess and reap it cleanly. Idempotent. Takes the
    /// process handle first: a writer blocked on a full pipe holds the stdin
    /// lock until the dead child turns its write into an error.
    pub async fn kill(&self) {
        self.exited.store(true, Ordering::Release);
        let child = self.child.lock().await.take();
        if let Some(mut child) = child {
            if let Err(e) = child.kill().await {
                log::warn!("[python.{}] kill failed: {e}", self.plugin_id);
            }
            let _ = child.wait().await;
        }
        self.stdin.lock().await.take();
    }

    /// Liveness probe: protocol-level ping with the control timeout.
    pub async fn ping(&self) -> bool {
        matches!(
            self.request("ping", json!({}), CONTROL_TIMEOUT).await,
            Ok(Value::String(s)) if s == "pong"
        )
    }
}

/// Everything one routed `host_request` needs. A struct rather than six
/// positional args so the reader's clone site stays readable.
struct RouteHostRequest {
    host: Weak<PluginHost>,
    sink: Option<HostRequestSink>,
    gate: Arc<Semaphore>,
    permits: Arc<parking_lot::Mutex<HashMap<u64, OwnedSemaphorePermit>>>,
    routes: Arc<HostReplyRoutes>,
    plugin_id: String,
    generation: String,
}

/// Answer a `host_request` we cannot route. Refusing beats silence: the
/// plugin gets a real error now instead of stalling until its own timeout.
async fn refuse_host_request(host: &Weak<PluginHost>, request_id: u64, message: String) {
    if let Some(host) = host.upgrade() {
        if let Err(e) = host.respond_to_host_request(request_id, Err(message)).await {
            log::warn!(
                "[python.{}] could not refuse host request {request_id}: {e}",
                host.plugin_id
            );
        }
    }
}

/// Hand one plugin -> host RPC frame to the registered sink, under the
/// outbound gate. Spawns because acquiring the gate may block and the stdout
/// reader must keep draining — the very responses that release these permits
/// arrive on the host app side, but `chunk`/`progress` frames from other
/// in-flight calls still come through this loop.
fn route_host_request(route: RouteHostRequest, id: u64, method: String, params: Value) {
    tokio::spawn(async move {
        let RouteHostRequest {
            host,
            sink,
            gate,
            permits,
            routes,
            plugin_id,
            generation,
        } = route;
        let Some(sink) = sink else {
            refuse_host_request(
                &host,
                id,
                format!("plugin->host RPC is unavailable in this runtime (method '{method}')"),
            )
            .await;
            return;
        };
        let permit = match Arc::clone(&gate).acquire_owned().await {
            Ok(permit) => permit,
            Err(_) => {
                refuse_host_request(&host, id, "host request gate closed".into()).await;
                return;
            }
        };
        permits.lock().insert(id, permit);
        // Watchdog: if the renderer dies/reloads without answering `request_id`,
        // evict the held permit after OUTBOUND_PERMIT_TTL so the 8-slot gate
        // cannot permanently deadlock.
        let permits_for_ttl = Arc::clone(&permits);
        let plugin_for_ttl = plugin_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(OUTBOUND_PERMIT_TTL).await;
            if permits_for_ttl.lock().remove(&id).is_some() {
                log::warn!(
                    "[python.{plugin_for_ttl}] evicted unanswered outbound host_request permit {id} after {}s",
                    OUTBOUND_PERMIT_TTL.as_secs()
                );
            }
        });
        let wire_id = routes.register(&plugin_id, &generation, id, host);
        log::debug!("[python.{plugin_id}] host request {id} (wire {wire_id}): {method}");
        sink(PythonHostRequest {
            plugin_id,
            generation,
            request_id: wire_id,
            method,
            params,
        });
    });
}

fn dispatch_reply(pending: &PendingMap, plugin_id: &str, reply: &Value) {
    let Some(id) = reply.get("id").and_then(Value::as_u64) else {
        log::warn!("[python.{plugin_id}] protocol reply without id: {reply}");
        return;
    };
    let Some(tx) = pending.lock().remove(&id) else {
        log::warn!("[python.{plugin_id}] reply for unknown request id {id}");
        return;
    };
    let outcome = if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(reply.get("result").cloned().unwrap_or(Value::Null))
    } else {
        Err(reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown host error")
            .to_string())
    };
    let _ = tx.send(outcome);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::python::discover::discover_interpreter;
    use std::path::PathBuf;

    /// A rendered host script that lives as long as the value: the child reads
    /// it at startup, after `spawn` has already returned.
    struct HostScript {
        _dir: tempfile::TempDir,
        path: PathBuf,
    }

    /// The host script exactly as `apply_initialize` writes it. The source
    /// `host.py` is a template (its embedded `cognia.bot` is a placeholder), so
    /// spawning it directly would test a script that never ships.
    fn host_script() -> HostScript {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("host.py");
        std::fs::write(&path, super::super::commands::rendered_host_script()).unwrap();
        HostScript { _dir: dir, path }
    }

    #[test]
    fn classify_frame_matches_host_request_before_the_reply_rule() {
        // A host_request also carries a numeric id. If the "replies win" rule
        // ran first it would be swallowed into the pending map and the
        // plugin's ctx.* call would hang until its own timeout.
        let frame = classify_frame(json!({
            "type": "host_request", "id": 4, "method": "agent.run",
            "params": {"prompt": "hi"},
        }));
        match frame {
            Frame::HostRequest { id, method, params } => {
                assert_eq!(id, 4);
                assert_eq!(method, "agent.run");
                assert_eq!(params["prompt"], "hi");
            }
            other => panic!("expected HostRequest, got {other:?}"),
        }

        // Ordinary replies and events are unaffected.
        assert!(matches!(
            classify_frame(json!({"id": 1, "ok": true, "result": "pong"})),
            Frame::Reply(_)
        ));
        assert!(matches!(
            classify_frame(json!({"type": "event", "event": "progress", "data": {}})),
            Frame::Event { .. }
        ));
        // A host_request missing its method is malformed, not a reply.
        assert!(matches!(
            classify_frame(json!({"type": "host_request", "id": 9})),
            Frame::Malformed(_)
        ));
    }

    #[test]
    fn build_host_command_unsandboxed_always_ok() {
        assert!(
            build_host_command(false, "python3", &[], Path::new("/tmp/h.py"), None, false).is_ok()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn python_host_receives_only_explicit_and_launch_environment() {
        for sandboxed in [true, false] {
            let mut cmd = Command::new("/usr/bin/env");
            cmd.env("NON_PLUGIN_HOST_CONFIGURATION", "unrelated");
            set_host_env(
                &mut cmd,
                sandboxed,
                HashMap::from([("PLUGIN_SETTING".into(), "on".into())]),
            );
            let output = cmd.output().await.unwrap();
            assert!(output.status.success());
            let text = String::from_utf8(output.stdout).unwrap();
            assert!(text.lines().any(|line| line == "PLUGIN_SETTING=on"));
            assert!(!text.contains("NON_PLUGIN_HOST_CONFIGURATION="));
            assert!(!text.contains("CARGO_MANIFEST_DIR="));
        }
    }

    #[cfg(unix)]
    #[test]
    fn host_stream_preserves_the_first_rpc_error() {
        let host = host_script();
        let script = r#"
import asyncio, runpy, sys
pull = runpy.run_path(sys.argv[1])['_pull_stream']
async def check(failure):
    calls = []
    async def request(method, params):
        action = params['$stream']['action']
        calls.append(action)
        if action in (failure, 'close'):
            raise RuntimeError(action)
    pull.__globals__['_host_call'] = request
    try:
        await pull('ai.chat', []).__anext__()
    except RuntimeError as exc:
        assert str(exc) == failure
    else:
        raise AssertionError('expected RPC error')
    assert calls == (['open'] if failure == 'open' else ['open', 'next', 'close'])
asyncio.run(check('open'))
asyncio.run(check('next'))
"#;
        let Some(interpreter) = interpreter_or_skip("stream error propagation") else {
            return;
        };
        let mut argv = interpreter.argv_prefix.iter();
        let output = std::process::Command::new(argv.next().unwrap())
            .args(argv)
            .args(["-c", script])
            .arg(&host.path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn scrub_host_env_drops_injection_vars_only_when_sandboxed() {
        let mut env = HashMap::new();
        env.insert("PATH".to_string(), "/usr/bin".to_string());
        env.insert("LD_PRELOAD".to_string(), "/tmp/evil.so".to_string());
        env.insert(
            "NODE_OPTIONS".to_string(),
            "--require /tmp/x.js".to_string(),
        );

        // Sandboxed: injection vectors stripped, ordinary vars kept.
        let scrubbed: HashMap<_, _> = scrub_host_env(true, env.clone()).into_iter().collect();
        assert!(scrubbed.contains_key("PATH"));
        assert!(!scrubbed.contains_key("LD_PRELOAD"));
        assert!(!scrubbed.contains_key("NODE_OPTIONS"));

        // Unsandboxed: nothing is dropped.
        let untouched: HashMap<_, _> = scrub_host_env(false, env).into_iter().collect();
        assert_eq!(untouched.len(), 3);
    }

    #[test]
    fn resolve_sandboxed_mode_respects_explicit_and_defaults_to_backend_availability() {
        assert_eq!(resolve_sandboxed_mode(Some(true)), (true, None));
        assert_eq!(resolve_sandboxed_mode(Some(false)), (false, None));
        let (effective, warning) = resolve_sandboxed_mode(None);
        assert_eq!(effective, sandbox_backend_available());
        assert_eq!(warning.is_some(), !sandbox_backend_available());
    }

    #[test]
    fn build_host_command_sandboxed_is_platform_appropriate() {
        let res = build_host_command(true, "python3", &[], Path::new("/tmp/cognia/host.py"), None, false);
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        assert!(res.is_err(), "windows python sandbox must fail closed");
        // On Linux/macOS: Ok when bwrap/sandbox-exec resolves, strict Err
        // otherwise — never an unsandboxed silent fallback.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let _ = res;
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn interpreter_prefix_handles_venv_system_and_bare() {
        assert_eq!(
            interpreter_prefix("/home/u/.venv/bin/python3"),
            Some("/home/u/.venv".to_string())
        );
        assert_eq!(interpreter_prefix("/usr/bin/python3"), None);
        assert_eq!(interpreter_prefix("python3"), None);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn python_host_scope_rebinds_host_script_dir_and_keeps_network() {
        let scope = python_host_scope(
            Path::new("/tmp/cognia-xyz/host.py"),
            "/home/u/.venv/bin/python3",
            Some(Path::new("/plugins/demo")),
            false,
        );
        // host-script dir re-exposed (so the tmpfs /tmp can't hide host.py).
        assert!(scope.readable.iter().any(|r| r == "/tmp/cognia-xyz"));
        // plugin source directory mounted read-only inside sandbox.
        assert!(scope.readable.iter().any(|r| r == "/plugins/demo"));
        // venv prefix bound so site-packages resolves.
        assert!(scope.readable.iter().any(|r| r == "/home/u/.venv"));
        assert_eq!(scope.network, cognia_exec_sandbox::types::NetworkPolicy::Off);
        assert!(!scope.writable.is_empty());

        let net_scope = python_host_scope(
            Path::new("/tmp/cognia-xyz/host.py"),
            "/home/u/.venv/bin/python3",
            Some(Path::new("/plugins/demo")),
            true,
        );
        assert_eq!(
            net_scope.network,
            cognia_exec_sandbox::types::NetworkPolicy::On
        );
    }

    /// Resolve a real interpreter or skip (mirrors the repo's gated-test
    /// convention — GitHub runners ship Python, so CI exercises these).
    fn interpreter_or_skip(test: &str) -> Option<Interpreter> {
        match discover_interpreter(None) {
            Some(interp) => Some(interp),
            None => {
                eprintln!("skipping {test}: no python >= 3.9 interpreter found");
                None
            }
        }
    }

    /// Collecting sink for event assertions.
    fn collector() -> (EventSink, Arc<parking_lot::Mutex<Vec<PythonEvent>>>) {
        let collected: Arc<parking_lot::Mutex<Vec<PythonEvent>>> =
            Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink_target = Arc::clone(&collected);
        let sink: EventSink = Arc::new(move |event| sink_target.lock().push(event));
        (sink, collected)
    }

    /// Poll the collector until `pred` matches or the deadline passes.
    async fn wait_for_event(
        collected: &Arc<parking_lot::Mutex<Vec<PythonEvent>>>,
        pred: impl Fn(&PythonEvent) -> bool,
    ) -> bool {
        for _ in 0..100 {
            if collected.lock().iter().any(&pred) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    #[test]
    fn classify_reply_frames_by_numeric_id() {
        match classify_frame(json!({"id": 3, "ok": true, "result": 1})) {
            Frame::Reply(value) => assert_eq!(value["id"], 3),
            other => panic!("expected Reply, got {other:?}"),
        }
        // A frame with an id is ALWAYS a reply, even if it claims type=event.
        match classify_frame(json!({"id": 4, "type": "event", "event": "log"})) {
            Frame::Reply(_) => {}
            other => panic!("id wins over type=event, got {other:?}"),
        }
    }

    #[test]
    fn classify_event_frames_with_and_without_call_id() {
        match classify_frame(json!({"type": "event", "event": "log", "data": {"line": "x"}})) {
            Frame::Event {
                event,
                call_id,
                data,
            } => {
                assert_eq!(event, "log");
                assert_eq!(call_id, None);
                assert_eq!(data["line"], "x");
            }
            other => panic!("expected Event, got {other:?}"),
        }
        match classify_frame(json!({"type": "event", "event": "chunk", "call_id": 9})) {
            Frame::Event {
                event,
                call_id,
                data,
            } => {
                assert_eq!(event, "chunk");
                assert_eq!(call_id, Some(9));
                assert_eq!(data, Value::Null);
            }
            other => panic!("expected Event, got {other:?}"),
        }
    }

    #[test]
    fn classify_malformed_frames() {
        // No id, no type.
        assert!(matches!(
            classify_frame(json!({"ok": true})),
            Frame::Malformed(_)
        ));
        // type=event but no event name.
        assert!(matches!(
            classify_frame(json!({"type": "event", "data": 1})),
            Frame::Malformed(_)
        ));
        // Non-numeric id is not a reply id.
        assert!(matches!(
            classify_frame(json!({"id": "seven"})),
            Frame::Malformed(_)
        ));
    }

    #[tokio::test]
    async fn spawn_and_ping_roundtrips() {
        let Some(interp) = interpreter_or_skip("spawn_and_ping_roundtrips") else {
            return;
        };
        let script = host_script();
        let host = PluginHost::spawn("t-ping", &interp, &script.path, HostOptions::default())
            .await
            .unwrap();
        assert!(host.ping().await);
        host.kill().await;
    }

    #[tokio::test]
    async fn unknown_method_returns_python_host_error() {
        let Some(interp) = interpreter_or_skip("unknown_method_returns_python_host_error") else {
            return;
        };
        let script = host_script();
        let host = PluginHost::spawn("t-unknown", &interp, &script.path, HostOptions::default())
            .await
            .unwrap();
        let err = host
            .request("definitely_not_a_method", json!({}), CONTROL_TIMEOUT)
            .await
            .unwrap_err();
        assert!(matches!(err, PluginError::PythonHost(_)));
        assert!(err.to_string().contains("unknown method"));
        host.kill().await;
    }

    #[tokio::test]
    async fn concurrent_requests_correlate() {
        let Some(interp) = interpreter_or_skip("concurrent_requests_correlate") else {
            return;
        };
        let script = host_script();
        let host = PluginHost::spawn(
            "t-concurrent",
            &interp,
            &script.path,
            HostOptions::default(),
        )
        .await
        .unwrap();
        let pings = (0..8).map(|_| host.request("ping", json!({}), CONTROL_TIMEOUT));
        for result in futures_util::future::join_all(pings).await {
            assert_eq!(result.unwrap(), Value::String("pong".into()));
        }
        host.kill().await;
    }

    #[tokio::test]
    async fn timeout_kills_host_and_errors() {
        let Some(interp) = interpreter_or_skip("timeout_kills_host_and_errors") else {
            return;
        };
        // A "host" that reads requests but never answers.
        let tmp = tempfile::TempDir::new().unwrap();
        let silent = tmp.path().join("silent.py");
        std::fs::write(&silent, "import sys\nfor line in sys.stdin:\n    pass\n").unwrap();

        let host = PluginHost::spawn("t-timeout", &interp, &silent, HostOptions::default())
            .await
            .unwrap();
        let err = host
            .request("ping", json!({}), Duration::from_millis(300))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("timed out"));
        // Killed: a follow-up request fails fast on the missing stdin.
        let err = host
            .request("ping", json!({}), CONTROL_TIMEOUT)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("not running") || err.to_string().contains("exited"));
    }

    #[tokio::test]
    async fn spawn_failure_is_python_host_error() {
        let interp = Interpreter {
            argv_prefix: vec!["cognia-no-such-python".into()],
            version: Some("3.99.0".into()),
        };
        let script = host_script();
        match PluginHost::spawn(
            "t-spawn-fail",
            &interp,
            &script.path,
            HostOptions::default(),
        )
        .await
        {
            Ok(_) => panic!("spawn with a bogus interpreter must fail"),
            Err(err) => assert!(matches!(err, PluginError::PythonHost(_))),
        }
    }

    /// max_concurrent_calls=1 forces serial queuing: two overlapping slow
    /// requests must take at least 2× the per-request delay.
    #[tokio::test]
    async fn semaphore_serializes_when_capped_to_one() {
        let Some(interp) = interpreter_or_skip("semaphore_serializes_when_capped_to_one") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        let slow = tmp.path().join("slow.py");
        std::fs::write(
            &slow,
            r#"
import json, sys, time
for line in sys.stdin:
    req = json.loads(line)
    time.sleep(0.2)
    sys.stdout.write(json.dumps({"id": req["id"], "ok": True, "result": "pong"}) + "\n")
    sys.stdout.flush()
"#,
        )
        .unwrap();

        let host = PluginHost::spawn(
            "t-capped",
            &interp,
            &slow,
            HostOptions {
                max_concurrent_calls: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let started = std::time::Instant::now();
        let requests = futures_util::future::join_all(
            (0..2).map(|_| host.request("ping", json!({}), CONTROL_TIMEOUT)),
        );
        let (both, ()) = tokio::join!(biased; requests, async {
            // Simulate a request lasting longer than the idle budget.
            assert!(!host.pending.lock().is_empty());
            host.last_activity.store(0, Ordering::Relaxed);
            assert_eq!(host.idle_ms(), 0);
        });
        assert!(host.idle_ms() < 10_000);
        for result in both {
            assert_eq!(result.unwrap(), Value::String("pong".into()));
        }
        assert!(
            started.elapsed() >= Duration::from_millis(380),
            "requests overlapped despite a 1-permit cap: {:?}",
            started.elapsed()
        );
        host.kill().await;
    }

    /// HostOptions.env is forwarded into the child process.
    #[tokio::test]
    async fn env_vars_reach_the_host_process() {
        let Some(interp) = interpreter_or_skip("env_vars_reach_the_host_process") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        let echo_env = tmp.path().join("echo_env.py");
        std::fs::write(
            &echo_env,
            r#"
import json, os, sys
for line in sys.stdin:
    req = json.loads(line)
    sys.stdout.write(json.dumps({
        "id": req["id"], "ok": True, "result": os.environ.get("COGNIA_PLUGIN_FLAVOR", ""),
    }) + "\n")
    sys.stdout.flush()
"#,
        )
        .unwrap();

        let mut env = HashMap::new();
        env.insert("COGNIA_PLUGIN_FLAVOR".to_string(), "spicy".to_string());
        let host = PluginHost::spawn(
            "t-env",
            &interp,
            &echo_env,
            HostOptions {
                env,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let result = host
            .request("ping", json!({}), CONTROL_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(result, Value::String("spicy".into()));
        host.kill().await;
    }

    /// idle_ms grows from last_activity and resets on request completion.
    #[tokio::test]
    async fn idle_ms_tracks_request_activity() {
        let Some(interp) = interpreter_or_skip("idle_ms_tracks_request_activity") else {
            return;
        };
        let script = host_script();
        let host = PluginHost::spawn("t-idle", &interp, &script.path, HostOptions::default())
            .await
            .unwrap();
        // Backdate activity, confirm idle_ms sees it, then a request resets it.
        host.last_activity
            .store(now_epoch_ms() - 60_000, Ordering::Relaxed);
        assert!(host.idle_ms() >= 60_000);
        assert!(host.ping().await);
        assert!(host.idle_ms() < 10_000);
        host.kill().await;
    }

    /// Event frames must reach the sink WITHOUT disturbing reply correlation:
    /// a fake host emits an event before answering each request.
    #[tokio::test]
    async fn event_frames_route_to_sink_and_replies_still_correlate() {
        let Some(interp) = interpreter_or_skip("event_frames_route_to_sink") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        let chatty = tmp.path().join("chatty.py");
        std::fs::write(
            &chatty,
            r#"
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    sys.stdout.write(json.dumps({
        "type": "event", "event": "progress",
        "call_id": req["id"], "data": {"pct": 50},
    }) + "\n")
    sys.stdout.write(json.dumps({"id": req["id"], "ok": True, "result": "pong"}) + "\n")
    sys.stdout.flush()
"#,
        )
        .unwrap();

        let (sink, collected) = collector();
        let host = PluginHost::spawn(
            "t-events",
            &interp,
            &chatty,
            HostOptions {
                sink: Some(sink),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let result = host
            .request("ping", json!({}), CONTROL_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(result, Value::String("pong".into()));

        assert!(
            wait_for_event(&collected, |e| {
                e.kind == "progress" && e.plugin_id == "t-events" && e.data["pct"] == 50
            })
            .await,
            "progress event never reached the sink"
        );
        // The event's call_id mirrors the request id and must NOT have been
        // consumed as a reply (the reply above resolved normally).
        {
            let events = collected.lock();
            let progress = events.iter().find(|e| e.kind == "progress").unwrap();
            assert_eq!(progress.call_id, Some(1));
        }
        host.kill().await;
    }

    /// stderr lines surface as `log` events; child exit emits `exit`.
    #[tokio::test]
    async fn stderr_logs_and_exit_reach_sink() {
        let Some(interp) = interpreter_or_skip("stderr_logs_and_exit_reach_sink") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        let noisy = tmp.path().join("noisy.py");
        std::fs::write(
            &noisy,
            "import sys\nprint('hello from stderr', file=sys.stderr)\nsys.stderr.flush()\nfor line in sys.stdin:\n    pass\n",
        )
        .unwrap();

        let (sink, collected) = collector();
        let host = PluginHost::spawn(
            "t-stderr",
            &interp,
            &noisy,
            HostOptions {
                sink: Some(sink),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(
            wait_for_event(&collected, |e| {
                e.kind == "log" && e.data["line"] == "hello from stderr"
            })
            .await,
            "stderr line never surfaced as a log event"
        );
        host.kill().await;
        assert!(
            wait_for_event(&collected, |e| e.kind == "exit").await,
            "exit event never reached the sink"
        );
    }

    /// A plugin's `ctx.*` call reaches the sink and its answer comes back.
    #[tokio::test]
    async fn host_requests_round_trip_through_the_sink() {
        let Some(interp) = interpreter_or_skip("host_requests_round_trip_through_the_sink") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        std::fs::write(
            tmp.path().join("main.py"),
            "import cognia\n\
             \n\
             @cognia.tool\n\
             async def ask(word: str) -> str:\n\
             \x20   return 'got:' + str(await cognia.ctx.demo.echo(word=word))\n",
        )
        .unwrap();

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink: HostRequestSink = Arc::new(move |request| {
            let _ = tx.send(request);
        });
        let script = host_script();
        let host = PluginHost::spawn(
            "t-hostcall",
            &interp,
            &script.path,
            HostOptions {
                host_request_sink: Some(sink),
                generation: "gen-1".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // Stands in for the renderer's host-request router.
        {
            let host = Arc::clone(&host);
            tokio::spawn(async move {
                while let Some(request) = rx.recv().await {
                    assert_eq!(request.generation, "gen-1");
                    assert_eq!(request.plugin_id, "t-hostcall");
                    let echo = json!({
                        "method": request.method,
                        "word": request.params.get("word").cloned(),
                    });
                    let _ = host
                        .respond_to_host_request(request.request_id, Ok(echo))
                        .await;
                }
            });
        }

        host.request(
            "import_main",
            json!({
                "plugin_path": tmp.path().to_string_lossy(),
                "main_module": "main.py",
                "config": {},
            }),
            CALL_TIMEOUT,
        )
        .await
        .unwrap();

        let out = host
            .request(
                "call_tool",
                json!({"name": "ask", "args": {"word": "hi"}}),
                CALL_TIMEOUT,
            )
            .await
            .unwrap();
        let text = out.as_str().expect("tool returns a string");
        assert!(text.starts_with("got:"), "{text}");
        assert!(
            text.contains("demo.echo"),
            "routed method must reach the sink: {text}"
        );
        assert!(
            text.contains("hi"),
            "params must survive the round trip: {text}"
        );
        host.kill().await;
    }

    /// With no sink the call is refused immediately — the plugin gets a real
    /// error rather than stalling until its own timeout.
    #[tokio::test]
    async fn host_calls_are_refused_when_no_sink_is_registered() {
        let Some(interp) = interpreter_or_skip("host_calls_are_refused_when_no_sink_is_registered")
        else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        std::fs::write(
            tmp.path().join("main.py"),
            "import cognia\n\
             \n\
             @cognia.tool\n\
             async def ask() -> str:\n\
             \x20   return str(await cognia.ctx.demo.echo())\n",
        )
        .unwrap();

        let script = host_script();
        let host = PluginHost::spawn("t-nosink", &interp, &script.path, HostOptions::default())
            .await
            .unwrap();
        host.request(
            "import_main",
            json!({
                "plugin_path": tmp.path().to_string_lossy(),
                "main_module": "main.py",
                "config": {},
            }),
            CALL_TIMEOUT,
        )
        .await
        .unwrap();

        let started = std::time::Instant::now();
        let err = host
            .request("call_tool", json!({"name": "ask"}), CALL_TIMEOUT)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("unavailable in this runtime"), "{err}");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "refusal must be immediate, took {:?}",
            started.elapsed()
        );
        // The host survived and still answers.
        assert!(host.ping().await);
        host.kill().await;
    }

    /// R03: `kill` must not queue behind a writer blocked on a full stdin
    /// pipe (the child stopped reading).
    #[tokio::test]
    async fn kill_does_not_wait_for_a_blocked_writer() {
        let Some(interp) = interpreter_or_skip("kill_does_not_wait_for_a_blocked_writer") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        let deaf = tmp.path().join("deaf.py");
        std::fs::write(&deaf, "import time\ntime.sleep(120)\n").unwrap();
        let host = PluginHost::spawn("t-deaf", &interp, &deaf, HostOptions::default())
            .await
            .unwrap();
        let writer = {
            let host = Arc::clone(&host);
            tokio::spawn(async move {
                let pad = "x".repeat(4 * 1024 * 1024);
                host.request("ping", json!({ "pad": pad }), CALL_TIMEOUT)
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(300)).await;
        tokio::time::timeout(Duration::from_secs(5), host.kill())
            .await
            .expect("kill waited for the blocked writer");
        let written = tokio::time::timeout(Duration::from_secs(5), writer)
            .await
            .expect("the blocked writer is released once the child is gone")
            .unwrap();
        assert!(written.is_err());
    }

    /// A forced stop is reported, and reaches the plugin's log surface.
    #[tokio::test]
    async fn shutdown_reports_a_forced_stop() {
        let Some(interp) = interpreter_or_skip("shutdown_reports_a_forced_stop") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        let silent = tmp.path().join("silent.py");
        std::fs::write(&silent, "import sys\nfor line in sys.stdin:\n    pass\n").unwrap();
        let (sink, events) = collector();
        let host = PluginHost::spawn(
            "t-forced",
            &interp,
            &silent,
            HostOptions {
                sink: Some(sink),
                generation: "gen-forced".into(),
                ..HostOptions::default()
            },
        )
        .await
        .unwrap();
        let started = std::time::Instant::now();
        let outcome = host.shutdown().await;
        assert!(started.elapsed() < SHUTDOWN_GRACE + Duration::from_millis(700));
        assert!(matches!(outcome, ShutdownOutcome::Forced(_)), "{outcome:?}");
        assert!(host.is_exited());
        assert!(events.lock().iter().any(|event| event.kind == "log"
            && event.generation == "gen-forced"
            && event.data["line"]
                .as_str()
                .is_some_and(|line| line.contains("without a clean shutdown"))));
    }

    /// Answers are routed per request: a wrong generation or plugin cannot
    /// consume the route, and an exited host is reported, not hung on.
    #[tokio::test]
    async fn reply_routes_bind_answers_to_the_asking_process() {
        let Some(interp) = interpreter_or_skip("reply_routes_bind_answers_to_the_asking_process")
        else {
            return;
        };
        let script = host_script();
        let routes = Arc::new(HostReplyRoutes::default());
        let host = PluginHost::spawn(
            "t-routes",
            &interp,
            &script.path,
            HostOptions {
                generation: "gen-a".into(),
                reply_routes: Arc::clone(&routes),
                ..HostOptions::default()
            },
        )
        .await
        .unwrap();
        let wire = routes.register("t-routes", "gen-a", 7, Arc::downgrade(&host));
        let wrong_generation = routes
            .answer("t-routes", "gen-b", wire, Ok(Value::Null))
            .await
            .unwrap_err();
        assert!(matches!(wrong_generation, PluginError::InvalidArgument(_)));
        let wrong_plugin = routes
            .answer("other", "gen-a", wire, Ok(Value::Null))
            .await
            .unwrap_err();
        assert!(matches!(wrong_plugin, PluginError::InvalidArgument(_)));
        assert_eq!(
            routes.pending(),
            1,
            "a mismatched answer must not consume the route"
        );
        host.kill().await;
        let gone = routes
            .answer("t-routes", "gen-a", wire, Ok(Value::Null))
            .await
            .unwrap_err();
        assert!(gone.to_string().contains("no longer running"), "{gone}");
        let unknown = routes
            .answer("t-routes", "gen-a", wire, Ok(Value::Null))
            .await
            .unwrap_err();
        assert!(matches!(unknown, PluginError::NotFound(_)));
    }
}

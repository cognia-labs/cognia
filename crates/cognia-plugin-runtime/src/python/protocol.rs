//! Python host subprocess management + NDJSON RPC.
//!
//! One [`PluginHost`] per loaded plugin: spawns
//! `<interpreter> -u <host.py>` with piped stdio (mirroring the Node
//! sidecar pattern in `src-tauri/src/claude/sidecar.rs`), correlates
//! requests/responses by numeric id through a map of oneshot senders, and
//! forwards the child's stderr into the app log.
//!
//! Each request, in either direction, is one task that owns its concurrency
//! slot, its place in the reply table and its deadline, and releases them
//! together: [`HostCall`] for host -> plugin, [`route_host_request`] for
//! plugin -> host.
//!
//! Failure policy: a call that misses its deadline kills the process — a host
//! that stopped answering is unrecoverable by design (state lives in the dead
//! interpreter). [`PluginHost::settle`] is the one place where the end of the
//! process reaches everything waiting on it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, watch, Semaphore};
use tokio::task::AbortHandle;
use tokio::time::{timeout_at, Instant};

const MAX_STDOUT_LINE_BYTES: usize = 16 * 1024 * 1024; // 16 MiB cap per NDJSON frame
const MAX_STDERR_LINE_BYTES: usize = 64 * 1024; // 64 KiB cap per log line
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

/// Timeout for cheap control calls ([`PluginHost::control`]).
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
    /// How long one plugin -> host call may take, waiting for the gate
    /// included; `None` → [`CALL_TIMEOUT`]. Must match the
    /// `host_call_timeout_ms` handed to `host.py`, so both ends give a call
    /// up together.
    pub host_call_timeout: Option<Duration>,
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
///
/// A route lives exactly as long as its request: answered, out of time, or
/// its process ended. An answer that finds no route is [`PluginError::NotFound`]
/// and reaches nobody.
#[derive(Default)]
pub struct HostReplyRoutes {
    next_id: AtomicU64,
    routes: parking_lot::Mutex<HashMap<u64, HostReplyRoute>>,
}

struct HostReplyRoute {
    plugin_id: String,
    generation: String,
    /// [`PluginHost::instance`] of the asking process.
    instance: u64,
    answer: oneshot::Sender<HostReply>,
}

/// One registered route; dropping it withdraws the route.
struct RouteRegistration {
    routes: Arc<HostReplyRoutes>,
    wire_id: u64,
}

impl Drop for RouteRegistration {
    fn drop(&mut self) {
        self.routes.routes.lock().remove(&self.wire_id);
    }
}

impl HostReplyRoutes {
    fn allocate_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// `None` when the process already ended. Checked under the table's lock:
    /// [`PluginHost::settle`] marks the end before it sweeps the table, so a
    /// route is either swept or never added.
    fn register(
        self: &Arc<Self>,
        host: &PluginHost,
    ) -> Option<(RouteRegistration, oneshot::Receiver<HostReply>)> {
        let wire_id = self.allocate_id();
        let (answer, answered) = oneshot::channel();
        let mut routes = self.routes.lock();
        if host.is_exited() {
            return None;
        }
        routes.insert(
            wire_id,
            HostReplyRoute {
                plugin_id: host.plugin_id.clone(),
                generation: host.generation.clone(),
                instance: host.instance,
                answer,
            },
        );
        let registration = RouteRegistration {
            routes: Arc::clone(self),
            wire_id,
        };
        Some((registration, answered))
    }

    /// Withdraw every route of a process that ended.
    fn forget_host(&self, instance: u64) {
        self.routes
            .lock()
            .retain(|_, route| route.instance != instance);
    }

    /// Number of requests still waiting for an answer (tests).
    #[cfg(test)]
    pub(crate) fn pending(&self) -> usize {
        self.routes.lock().len()
    }

    /// Deliver the answer to wire request `wire_id`. The route is consumed
    /// only when plugin id and generation match, so a forged or misrouted
    /// answer cannot cancel the real one.
    pub fn answer(
        &self,
        plugin_id: &str,
        generation: &str,
        wire_id: u64,
        outcome: std::result::Result<Value, String>,
    ) -> Result<()> {
        let not_pending = || {
            PluginError::NotFound(format!(
                "no pending host request {wire_id} for python plugin {plugin_id}"
            ))
        };
        let route = {
            let mut routes = self.routes.lock();
            let route = routes.get(&wire_id).ok_or_else(not_pending)?;
            if route.plugin_id != plugin_id || route.generation != generation {
                return Err(PluginError::InvalidArgument(format!(
                    "stale python plugin generation for {plugin_id}"
                )));
            }
            routes.remove(&wire_id).ok_or_else(not_pending)?
        };
        // The receiver is gone when the request's deadline passed just now.
        route.answer.send(outcome).map_err(|_| not_pending())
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
            cmd.arg(program)
                .args(args)
                .args(["-B", "-u"])
                .arg(host_script);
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
    cmd.args(args).args(["-B", "-u"]).arg(host_script);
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
    HostRequest { id: u64, call: PluginCall },
    /// Neither a reply nor a well-formed event.
    Malformed(Value),
}

/// What a plugin asks of the Host.
#[derive(Debug, Clone, PartialEq)]
pub struct PluginCall {
    pub method: String,
    pub params: Value,
    /// The Host's id of the tool call during which it asks.
    pub invocation_id: Option<String>,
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
                call: PluginCall {
                    method,
                    params: value.get("params").cloned().unwrap_or(Value::Null),
                    invocation_id: value
                        .get("invocation_id")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                },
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
    /// Tells this process apart from the others sharing its reply table. A
    /// lazily respawned process has the generation of its predecessor.
    instance: u64,
    pid: Option<u32>,
    child: parking_lot::Mutex<Option<Child>>,
    /// Frames for the child's stdin. One task writes them whole and in order,
    /// so a caller that gives up cannot leave half a frame in the pipe, and a
    /// cancel cannot overtake the request it names.
    outbox: mpsc::UnboundedSender<String>,
    writer: AbortHandle,
    sink: Option<EventSink>,
    next_id: AtomicU64,
    /// Requests waiting for their reply, by id. `None` once the process ended.
    calls: parking_lot::Mutex<Option<HashMap<u64, oneshot::Sender<HostReply>>>>,
    /// Back-pressure: bounds in-flight requests per host.
    call_gate: Arc<Semaphore>,
    /// Bounds plugin -> host calls the host app is working on.
    host_call_gate: Arc<Semaphore>,
    host_call_timeout: Duration,
    reply_routes: Arc<HostReplyRoutes>,
    /// Epoch ms of the most recent request activity (for idle shutdown).
    pub last_activity: Arc<AtomicU64>,
    active_requests: Arc<AtomicU64>,
    /// Set by [`Self::settle`], so callers can auto-demote and respawn a
    /// crashed/timed-out subprocess.
    exited: AtomicBool,
    /// True once the OS has reaped the process. Whoever ends it first takes
    /// `child`, so [`Self::kill`] waits on this rather than on the child.
    reaped: watch::Sender<bool>,
}

// Includes requests waiting for a call slot. Publish the completion timestamp
// before the final decrement, including on failed writes and cancelled calls.
struct RequestActivity {
    last_activity: Arc<AtomicU64>,
    active_requests: Arc<AtomicU64>,
}

impl RequestActivity {
    fn begin(host: &PluginHost) -> Self {
        host.active_requests.fetch_add(1, Ordering::AcqRel);
        Self {
            last_activity: Arc::clone(&host.last_activity),
            active_requests: Arc::clone(&host.active_requests),
        }
    }
}

impl Drop for RequestActivity {
    fn drop(&mut self) {
        self.last_activity.store(now_epoch_ms(), Ordering::Relaxed);
        self.active_requests.fetch_sub(1, Ordering::Release);
    }
}

/// One host -> plugin request. Its task owns the call slot, the activity mark
/// and the deadline from the moment of asking until the handler has stopped,
/// which can be after the caller left.
struct HostCall {
    host: Weak<PluginHost>,
    /// `None` for control calls, which the interpreter answers itself.
    gate: Option<Arc<Semaphore>>,
    activity: RequestActivity,
    id: u64,
    method: String,
    params: Value,
    timeout: Duration,
    deadline: Instant,
}

impl HostCall {
    /// `caller` closing its end is the cancel.
    async fn run(self, mut caller: oneshot::Sender<Result<Value>>) {
        let timed_out = |what: &str| {
            PluginError::PythonHost(format!(
                "request '{}' timed out after {}s{what}",
                self.method,
                self.timeout.as_secs()
            ))
        };
        let slot = async {
            match &self.gate {
                Some(gate) => Arc::clone(gate).acquire_owned().await.map(Some),
                None => Ok(None),
            }
        };
        let slot = tokio::select! {
            biased;
            // Never sent, so there is nothing to stop.
            _ = caller.closed() => return,
            slot = timeout_at(self.deadline, slot) => slot,
        };
        let result = match slot {
            // The calls holding the slots have deadlines of their own; missing
            // this one says nothing about the health of the process.
            Err(_) => Err(timed_out(" waiting for a free call slot")),
            Ok(Err(_)) => Err(host_not_running()),
            Ok(Ok(_slot)) => {
                let reply = self
                    .host
                    .upgrade()
                    .ok_or_else(host_not_running)
                    .and_then(|host| host.open_call(self.id, &self.method, &self.params));
                match reply {
                    Err(error) => Err(error),
                    Ok(reply) => {
                        let mut reply = std::pin::pin!(timeout_at(self.deadline, reply));
                        let reply = tokio::select! {
                            reply = &mut reply => reply,
                            _ = caller.closed() => {
                                if let Some(host) = self.host.upgrade() {
                                    host.send_frame(&json!({ "type": "cancel", "id": self.id }));
                                }
                                reply.await
                            }
                        };
                        match reply {
                            Ok(reply) => settled_reply(reply),
                            Err(_) => {
                                if let Some(host) = self.host.upgrade() {
                                    host.terminate();
                                }
                                Err(timed_out("; host killed"))
                            }
                        }
                    }
                }
            }
        };
        drop(self.activity);
        let _ = caller.send(result);
    }
}

fn host_not_running() -> PluginError {
    PluginError::PythonHost("python host is not running".into())
}

const HOST_EXITED: &str = "python host exited";

/// The caller-facing form of a raw reply. A dropped sender means the host
/// went away with the call still open.
fn settled_reply(
    reply: std::result::Result<HostReply, oneshot::error::RecvError>,
) -> Result<Value> {
    reply
        .unwrap_or_else(|_| Err(HOST_EXITED.into()))
        .map_err(PluginError::PythonHost)
}

/// Write the host's outgoing frames until the process ends.
async fn write_frames(
    host: Weak<PluginHost>,
    mut stdin: ChildStdin,
    mut frames: mpsc::UnboundedReceiver<String>,
) {
    while let Some(mut frame) = frames.recv().await {
        frame.push('\n');
        let written = async {
            stdin.write_all(frame.as_bytes()).await?;
            stdin.flush().await
        };
        if let Err(error) = written.await {
            if let Some(host) = host.upgrade() {
                log::warn!("[python.{}] stdin write failed: {error}", host.plugin_id);
                host.terminate();
            }
            return;
        }
    }
}

impl Drop for PluginHost {
    fn drop(&mut self) {
        self.settle();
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
            host_call_timeout,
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

        let (outbox, frames) = mpsc::unbounded_channel();
        let host = Arc::new_cyclic(|host| Self {
            plugin_id: plugin_id.to_string(),
            generation: generation.clone(),
            instance: reply_routes.allocate_id(),
            pid,
            child: parking_lot::Mutex::new(Some(child)),
            outbox,
            writer: tokio::spawn(write_frames(Weak::clone(host), stdin, frames)).abort_handle(),
            sink: sink.clone(),
            next_id: AtomicU64::new(1),
            calls: parking_lot::Mutex::new(Some(HashMap::new())),
            call_gate: Arc::new(Semaphore::new(
                max_concurrent_calls
                    .unwrap_or(DEFAULT_MAX_CONCURRENT_CALLS)
                    .max(1),
            )),
            host_call_gate: Arc::new(Semaphore::new(
                max_outbound_host_calls
                    .unwrap_or(DEFAULT_MAX_OUTBOUND_HOST_CALLS)
                    .max(1),
            )),
            host_call_timeout: host_call_timeout.unwrap_or(CALL_TIMEOUT),
            reply_routes,
            last_activity: Arc::new(AtomicU64::new(now_epoch_ms())),
            active_requests: Arc::new(AtomicU64::new(0)),
            exited: AtomicBool::new(false),
            reaped: watch::Sender::new(false),
        });

        // stdout reader: resolve pending requests by id; route notification
        // frames to the renderer sink.
        {
            let plugin_id = host.plugin_id.clone();
            let generation = generation.clone();
            let sink = sink.clone();
            let ended_sink = sink.clone();
            let ended = PythonEvent {
                plugin_id: plugin_id.clone(),
                generation: generation.clone(),
                kind: "exit".into(),
                call_id: None,
                data: Value::Null,
            };
            let ended_host = Arc::downgrade(&host);
            let host = Weak::clone(&ended_host);
            let reader = tokio::spawn(async move {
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
                                        if let Some(host) = host.upgrade() {
                                            host.dispatch_reply(&reply);
                                        }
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
                                    Frame::HostRequest { id, call } => {
                                        if let Some(host) = host.upgrade() {
                                            route_host_request(
                                                &host,
                                                host_request_sink.clone(),
                                                id,
                                                call,
                                            );
                                        }
                                    }
                                    Frame::Malformed(value) => log::warn!(
                                        "[python.{plugin_id}] malformed protocol frame: {value}"
                                    ),
                                },
                                Err(e) => log::warn!(
                                    "[python.{plugin_id}] non-JSON protocol line ({e}): {trimmed:.200}"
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
            });
            // Nobody can reach a process whose stdout is no longer read,
            // whether it closed the pipe or the reader (or a sink it called)
            // panicked. Settle before reporting: whoever sees `exit` finds no
            // request of this process left behind.
            tokio::spawn(async move {
                if let Err(error) = reader.await {
                    log::error!("[python.{}] stdout reader failed: {error}", ended.plugin_id);
                }
                if let Some(host) = ended_host.upgrade() {
                    host.terminate();
                }
                if let Some(sink) = ended_sink {
                    sink(ended);
                }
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

    /// Queue one frame for the child. A frame for a process that ended goes
    /// nowhere; `settle` has already failed whatever waits on it.
    fn send_frame(&self, frame: &Value) {
        let _ = self.outbox.send(frame.to_string());
    }

    /// Answer one plugin -> host call, by the id the plugin gave it.
    fn respond(&self, local_id: u64, outcome: HostReply) {
        self.send_frame(&match outcome {
            Ok(result) => json!({
                "type": "host_response", "id": local_id, "ok": true, "result": result
            }),
            Err(error) => json!({
                "type": "host_response", "id": local_id, "ok": false, "error": error
            }),
        });
    }

    /// Register a call and queue its frame. The receiver always settles: with
    /// the reply, or when the process ends.
    fn open_call(
        &self,
        id: u64,
        method: &str,
        params: &Value,
    ) -> Result<oneshot::Receiver<HostReply>> {
        let (settle, reply) = oneshot::channel();
        self.calls
            .lock()
            .as_mut()
            .ok_or_else(host_not_running)?
            .insert(id, settle);
        self.send_frame(&json!({ "id": id, "method": method, "params": params }));
        Ok(reply)
    }

    fn dispatch_reply(&self, reply: &Value) {
        let plugin_id = &self.plugin_id;
        let Some(id) = reply.get("id").and_then(Value::as_u64) else {
            log::warn!("[python.{plugin_id}] protocol reply without id: {reply}");
            return;
        };
        let settle = match self.calls.lock().as_mut() {
            Some(calls) => calls.remove(&id),
            None => return,
        };
        let Some(settle) = settle else {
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
        let _ = settle.send(outcome);
    }

    /// Send one request and await its correlated reply. `timeout` is one
    /// deadline for the whole request: waiting for a call slot, writing the
    /// frame, the reply, and ending a host that misses it.
    ///
    /// Dropping the future cancels this call and no other. A call still
    /// waiting for its slot is never sent. A running one gets a `cancel`
    /// frame; it keeps its slot and its deadline until `host.py` reports that
    /// the handler stopped, which a sync handler does only at its own end.
    pub async fn request(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value> {
        let gate = Some(Arc::clone(&self.call_gate));
        self.call(gate, method, params, timeout).await
    }

    /// Ask something `host.py` answers without running plugin code. Takes no
    /// call slot: busy tools say nothing about whether the host is alive.
    pub async fn control(self: &Arc<Self>, method: &str) -> Result<Value> {
        self.call(None, method, json!({}), CONTROL_TIMEOUT).await
    }

    async fn call(
        self: &Arc<Self>,
        gate: Option<Arc<Semaphore>>,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value> {
        let (caller, settled) = oneshot::channel();
        let call = HostCall {
            host: Arc::downgrade(self),
            gate,
            activity: RequestActivity::begin(self),
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            method: method.to_string(),
            params,
            timeout,
            deadline: Instant::now() + timeout,
        };
        tokio::spawn(call.run(caller));
        settled.await.unwrap_or_else(|_| Err(host_not_running()))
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
        let exchange = async {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            settled_reply(self.open_call(id, "shutdown", &json!({}))?.await)
        };
        let outcome = match tokio::time::timeout(SHUTDOWN_GRACE, exchange).await {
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

    /// The end of the process, for everything that waits on it. Runs whether
    /// it was killed or died by itself, and is idempotent. New work is refused
    /// before the work in flight fails, so nothing registers behind the sweep.
    fn settle(&self) {
        self.exited.store(true, Ordering::Release);
        self.call_gate.close();
        self.host_call_gate.close();
        let calls = self.calls.lock().take();
        self.reply_routes.forget_host(self.instance);
        self.writer.abort();
        for settle in calls.into_iter().flat_map(HashMap::into_values) {
            let _ = settle.send(Err(HOST_EXITED.into()));
        }
    }

    /// Kill the process and settle everything waiting on it, now. `reaped`
    /// turns true once the OS has reaped the process.
    fn terminate(&self) {
        self.settle();
        let Some(mut child) = self.child.lock().take() else {
            return;
        };
        if let Err(e) = child.start_kill() {
            log::warn!("[python.{}] kill failed: {e}", self.plugin_id);
        }
        let reaped = self.reaped.clone();
        tokio::spawn(async move {
            let _ = child.wait().await;
            reaped.send_replace(true);
        });
    }

    /// Terminate the subprocess and return once it is reaped, whoever ended
    /// it. Idempotent.
    pub async fn kill(&self) {
        self.terminate();
        let mut reaped = self.reaped.subscribe();
        let _ = reaped.wait_for(|reaped| *reaped).await;
    }

    /// Liveness probe: protocol-level ping with the control timeout.
    pub async fn ping(self: &Arc<Self>) -> bool {
        matches!(
            self.control("ping").await,
            Ok(Value::String(s)) if s == "pong"
        )
    }
}

/// Hand one plugin -> host call to the registered sink and its answer back to
/// the plugin. The task is the call: gate slot, reply route and deadline are
/// its locals, so they end together when it is answered, runs out of time or
/// its process ends. The deadline counts from the frame's arrival, as the
/// plugin's own does.
fn route_host_request(
    host: &Arc<PluginHost>,
    sink: Option<HostRequestSink>,
    id: u64,
    call: PluginCall,
) {
    let PluginCall {
        method,
        params,
        invocation_id,
    } = call;
    let Some(sink) = sink else {
        // Refusing beats silence: the plugin gets a real error now instead of
        // stalling until its own timeout.
        host.respond(
            id,
            Err(format!(
                "plugin->host RPC is unavailable in this runtime (method '{method}')"
            )),
        );
        return;
    };
    let timeout = host.host_call_timeout;
    let deadline = Instant::now() + timeout;
    let gate = Arc::clone(&host.host_call_gate);
    let host = Arc::downgrade(host);
    // Its own task because the gate may block, and the stdout reader must keep
    // draining: other calls' frames come through the same loop.
    tokio::spawn(async move {
        let timed_out = format!(
            "host call '{method}' was not answered within {}s",
            timeout.as_secs()
        );
        let answered = timeout_at(deadline, async {
            let _slot = gate.acquire_owned().await.ok()?;
            let (route, answer) = {
                let host = host.upgrade()?;
                let (route, answer) = host.reply_routes.register(&host)?;
                log::debug!(
                    "[python.{}] host request {id} (wire {}): {method}",
                    host.plugin_id,
                    route.wire_id
                );
                sink(PythonHostRequest {
                    plugin_id: host.plugin_id.clone(),
                    generation: host.generation.clone(),
                    request_id: route.wire_id,
                    method,
                    params,
                    invocation_id,
                });
                (route, answer)
            };
            let answer = answer.await.ok();
            drop(route);
            answer
        })
        .await;
        let outcome = match answered {
            Ok(Some(outcome)) => outcome,
            Ok(None) => return, // the process ended
            Err(_) => Err(timed_out),
        };
        if let Some(host) = host.upgrade() {
            host.respond(id, outcome);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::python::discover::discover_interpreter;
    use std::path::PathBuf;
    use tokio::task::JoinHandle;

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
            Frame::HostRequest { id, call } => {
                assert_eq!(id, 4);
                assert_eq!(call.method, "agent.run");
                assert_eq!(call.params["prompt"], "hi");
                assert_eq!(call.invocation_id, None);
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
    fn python_imports_leave_installed_files_unchanged() {
        let command =
            build_host_command(false, "python3", &[], Path::new("/tmp/h.py"), None, false).unwrap();
        assert!(command.as_std().get_args().any(|arg| arg == "-B"));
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
        let res = build_host_command(
            true,
            "python3",
            &[],
            Path::new("/tmp/cognia/host.py"),
            None,
            false,
        );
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
        assert_eq!(
            scope.network,
            cognia_exec_sandbox::types::NetworkPolicy::Off
        );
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
            while open_calls(&host) == 0 {
                tokio::task::yield_now().await;
            }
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
            let routes = Arc::clone(&host.reply_routes);
            tokio::spawn(async move {
                while let Some(request) = rx.recv().await {
                    assert_eq!(request.generation, "gen-1");
                    assert_eq!(request.plugin_id, "t-hostcall");
                    let echo = json!({
                        "method": request.method,
                        "word": request.params.get("word").cloned(),
                    });
                    let _ = routes.answer(
                        &request.plugin_id,
                        &request.generation,
                        request.request_id,
                        Ok(echo),
                    );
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

    /// The first to end the process takes the child. A `kill` behind it still
    /// returns only once the process is gone.
    #[cfg(unix)]
    #[tokio::test]
    async fn kill_waits_for_a_reap_somebody_else_started() {
        let Some(interp) = interpreter_or_skip("kill_waits_for_a_reap") else {
            return;
        };
        let script = host_script();
        let host = PluginHost::spawn("t-reap", &interp, &script.path, HostOptions::default())
            .await
            .unwrap();
        assert!(host.ping().await);
        // Signal 0 finds a killed process until it is reaped.
        let pid = host.pid().unwrap().to_string();
        let exists = || {
            let probe = std::process::Command::new("/bin/kill")
                .args(["-0", &pid])
                .stderr(Stdio::null())
                .status();
            probe.unwrap().success()
        };
        host.terminate();
        assert!(exists(), "nothing has reaped it yet");
        host.kill().await;
        assert!(!exists(), "kill returned before the process was reaped");
    }

    /// The log line for a non-JSON frame is cut without splitting a character.
    #[tokio::test]
    async fn a_long_multibyte_stdout_line_does_not_end_the_reader() {
        let Some(interp) = interpreter_or_skip("a_long_multibyte_stdout_line") else {
            return;
        };
        // Below the level nothing is formatted, so nothing would be cut.
        log::set_max_level(log::LevelFilter::Warn);
        let tmp = tempfile::TempDir::new().unwrap();
        let chatty = tmp.path().join("chatty.py");
        std::fs::write(
            &chatty,
            r#"import json, sys
sys.stdout.buffer.write(b"x" * 199 + b"\xc3\xa9" * 40 + b"\n")
for line in sys.stdin:
    print(json.dumps({"id": json.loads(line)["id"], "ok": True, "result": "pong"}), flush=True)
"#,
        )
        .unwrap();
        let host = PluginHost::spawn("t-multibyte", &interp, &chatty, HostOptions::default())
            .await
            .unwrap();
        assert!(host.ping().await);
        host.kill().await;
    }

    /// A panic on the reader task ends the host like a crash does.
    #[tokio::test]
    async fn a_panicking_reader_settles_and_reports_exit() {
        let Some(interp) = interpreter_or_skip("a_panicking_reader") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        let script = tmp.path().join("boom.py");
        std::fs::write(
            &script,
            "import sys\nfor line in sys.stdin:\n    print('{\"type\": \"event\", \"event\": \"boom\"}', flush=True)\n",
        )
        .unwrap();
        let (collect, events) = collector();
        let options = HostOptions {
            sink: Some(Arc::new(move |event: PythonEvent| {
                assert_ne!(event.kind, "boom", "the test's sink fails on purpose");
                collect(event);
            })),
            ..HostOptions::default()
        };
        let host = PluginHost::spawn("t-panic", &interp, &script, options)
            .await
            .unwrap();
        let request = host.request("ping", json!({}), CALL_TIMEOUT);
        let error = tokio::time::timeout(Duration::from_secs(10), request)
            .await
            .expect("the open request must settle")
            .unwrap_err();
        assert!(error.to_string().contains("exited"), "{error}");
        assert!(wait_for_event(&events, |event| event.kind == "exit").await);
        assert!(host.is_exited());
        host.kill().await;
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

    fn open_calls(host: &PluginHost) -> usize {
        host.calls.lock().as_ref().map_or(0, HashMap::len)
    }

    async fn eventually(what: &str, mut check: impl FnMut() -> bool) {
        for _ in 0..500 {
            if check() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("never happened: {what}");
    }

    type HostRequests = tokio::sync::mpsc::UnboundedReceiver<PythonHostRequest>;

    /// Spawn the real host script, import `source`, and collect the plugin's
    /// host calls instead of answering them.
    async fn plugin(
        interp: &Interpreter,
        source: &str,
        options: HostOptions,
    ) -> (Arc<PluginHost>, HostRequests, HostScript, tempfile::TempDir) {
        let dir = tempfile::TempDir::new().unwrap();
        std::fs::write(dir.path().join("main.py"), source).unwrap();
        let (tx, requests) = tokio::sync::mpsc::unbounded_channel();
        let script = host_script();
        let host = PluginHost::spawn(
            "t-plugin",
            interp,
            &script.path,
            HostOptions {
                host_request_sink: Some(Arc::new(move |request| {
                    let _ = tx.send(request);
                })),
                generation: "gen-a".into(),
                ..options
            },
        )
        .await
        .unwrap();
        host.request(
            "import_main",
            json!({
                "plugin_path": dir.path().to_string_lossy(),
                "main_module": "main.py",
                "config": {},
            }),
            CALL_TIMEOUT,
        )
        .await
        .unwrap();
        (host, requests, script, dir)
    }

    fn call_tool(
        host: &Arc<PluginHost>,
        name: &str,
        timeout: Duration,
    ) -> JoinHandle<Result<Value>> {
        let host = Arc::clone(host);
        let params = json!({ "name": name });
        tokio::spawn(async move { host.request("call_tool", params, timeout).await })
    }

    const SLOW_TOOLS: &str = "import cognia, asyncio, time\n\
         @cognia.tool\nasync def sleep():\n    await asyncio.sleep(60)\n\
         @cognia.tool\ndef block():\n    time.sleep(1.5)\n    return 'blocked'\n\
         @cognia.tool\nasync def quick():\n    return 'quick'\n";

    /// Waiting for a call slot counts against the request's deadline, and
    /// running out there does not take down the calls holding the slots.
    #[tokio::test]
    async fn the_deadline_covers_waiting_for_a_call_slot() {
        let Some(interp) = interpreter_or_skip("the_deadline_covers_waiting_for_a_call_slot")
        else {
            return;
        };
        let options = HostOptions {
            max_concurrent_calls: Some(1),
            ..HostOptions::default()
        };
        let (host, _requests, _script, _dir) = plugin(&interp, SLOW_TOOLS, options).await;
        let busy = call_tool(&host, "block", CALL_TIMEOUT);
        eventually("the slot is taken", || open_calls(&host) == 1).await;

        let started = std::time::Instant::now();
        let error = call_tool(&host, "quick", Duration::from_millis(300))
            .await
            .unwrap()
            .unwrap_err();
        assert!(error.to_string().contains("timed out"), "{error}");
        assert!(started.elapsed() < Duration::from_millis(1_200));
        assert!(!host.is_exited(), "a full queue is not a dead host");
        assert_eq!(busy.await.unwrap().unwrap(), json!("blocked"));
        host.kill().await;
    }

    /// A child that stops reading its stdin blocks the write, not the caller.
    #[tokio::test]
    async fn the_deadline_covers_writing_to_a_child_that_stopped_reading() {
        let Some(interp) = interpreter_or_skip("the_deadline_covers_writing") else {
            return;
        };
        let tmp = tempfile::TempDir::new().unwrap();
        let deaf = tmp.path().join("deaf.py");
        std::fs::write(&deaf, "import time\ntime.sleep(120)\n").unwrap();
        let host = PluginHost::spawn("t-deaf-write", &interp, &deaf, HostOptions::default())
            .await
            .unwrap();
        let pad = "x".repeat(4 * 1024 * 1024);
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            host.request("ping", json!({ "pad": pad }), Duration::from_millis(500)),
        )
        .await
        .expect("the request outlived its deadline")
        .unwrap_err();
        assert!(error.to_string().contains("host killed"), "{error}");
        assert!(host.is_exited());
    }

    /// Abandoning a call stops its async handler and frees its slot; the
    /// interpreter keeps serving.
    #[tokio::test]
    async fn an_abandoned_async_call_is_stopped_and_frees_its_slot() {
        let Some(interp) = interpreter_or_skip("an_abandoned_async_call_is_stopped") else {
            return;
        };
        let options = HostOptions {
            max_concurrent_calls: Some(1),
            ..HostOptions::default()
        };
        let (host, _requests, _script, _dir) = plugin(&interp, SLOW_TOOLS, options).await;
        let abandoned = call_tool(&host, "sleep", CALL_TIMEOUT);
        eventually("the call is running", || open_calls(&host) == 1).await;
        abandoned.abort();
        let quick = call_tool(&host, "quick", Duration::from_secs(10));
        assert_eq!(quick.await.unwrap().unwrap(), json!("quick"));
        assert!(!host.is_exited());
        host.kill().await;
    }

    /// A sync handler runs on a thread nobody can stop. Its caller is free at
    /// once, but the call keeps its slot until the thread is really done.
    #[tokio::test]
    async fn an_abandoned_sync_call_keeps_its_slot_until_the_thread_ends() {
        let Some(interp) = interpreter_or_skip("an_abandoned_sync_call_keeps_its_slot") else {
            return;
        };
        let options = HostOptions {
            max_concurrent_calls: Some(1),
            ..HostOptions::default()
        };
        let (host, _requests, _script, _dir) = plugin(&interp, SLOW_TOOLS, options).await;
        let started = std::time::Instant::now();
        let abandoned = call_tool(&host, "block", CALL_TIMEOUT);
        eventually("the call is running", || open_calls(&host) == 1).await;
        abandoned.abort();
        let quick = call_tool(&host, "quick", Duration::from_secs(10));
        assert_eq!(quick.await.unwrap().unwrap(), json!("quick"));
        assert!(
            started.elapsed() >= Duration::from_millis(1_400),
            "the slot was handed on while the handler was still running: {:?}",
            started.elapsed()
        );
        assert!(!host.is_exited());
        host.kill().await;
    }

    /// A cancel can reach the interpreter before the call has taken its first
    /// step. The call still gets its one reply; without it the slot would stay
    /// taken until the deadline killed the host.
    #[tokio::test]
    async fn a_cancel_right_behind_its_request_still_gets_a_reply() {
        let Some(interp) = interpreter_or_skip("a_cancel_right_behind_its_request") else {
            return;
        };
        let script = r#"
import asyncio, runpy, sys
host = runpy.run_path(sys.argv[1])
replies = []
host['_start'].__globals__['_respond'] = replies.append
async def main():
    task = host['_start']({'id': 5, 'method': 'ping'})
    task.cancel()
    await asyncio.wait({task})
    await asyncio.sleep(0)
    assert host['_SERVING'] == {}
asyncio.run(main())
assert replies == [{'id': 5, 'ok': False, 'error': 'CancelledError: '}], replies
"#;
        let host = host_script();
        let mut argv = interp.argv_prefix.iter();
        let output = Command::new(argv.next().unwrap())
            .args(argv)
            .args(["-c", script])
            .arg(&host.path)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// A plugin -> host call holds its gate slot for exactly as long as it can
    /// still be answered. The ninth waits until one of the first eight is over.
    #[tokio::test]
    async fn a_host_call_holds_its_slot_until_it_is_answered_or_out_of_time() {
        let Some(interp) = interpreter_or_skip("a_host_call_holds_its_slot") else {
            return;
        };
        let source = "import cognia, asyncio\n\
             @cognia.tool\nasync def fan_out():\n\
             \x20   calls = [cognia.ctx.demo.slow(n=n) for n in range(9)]\n\
             \x20   done = await asyncio.gather(*calls, return_exceptions=True)\n\
             \x20   return [str(value) for value in done]\n";
        let options = HostOptions {
            host_call_timeout: Some(Duration::from_secs(3)),
            ..HostOptions::default()
        };
        let (host, mut requests, _script, _dir) = plugin(&interp, source, options).await;
        let taken = || DEFAULT_MAX_OUTBOUND_HOST_CALLS - host.host_call_gate.available_permits();
        let tool = call_tool(&host, "fan_out", CALL_TIMEOUT);
        let mut running = Vec::new();
        for _ in 0..DEFAULT_MAX_OUTBOUND_HOST_CALLS {
            running.push(requests.recv().await.unwrap());
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(400), requests.recv())
                .await
                .is_err(),
            "the ninth call ran beside eight unfinished ones"
        );
        assert_eq!((taken(), host.reply_routes.pending()), (8, 8));

        let first = running.remove(0);
        let answer = |request: &PythonHostRequest| {
            host.reply_routes.answer(
                &request.plugin_id,
                &request.generation,
                request.request_id,
                Ok(json!("answered")),
            )
        };
        answer(&first).unwrap();
        let ninth = requests.recv().await.unwrap();
        assert_eq!((taken(), host.reply_routes.pending()), (8, 8));

        // Nobody answers the rest: slot and route go together at the deadline,
        // and the plugin is told.
        let results = tool.await.unwrap().unwrap();
        let count = |text: &str| {
            let results = results.as_array().unwrap().iter();
            results
                .filter(|value| value.as_str().unwrap().contains(text))
                .count()
        };
        assert_eq!((count("answered"), count("not answered within")), (9, 8));
        eventually("the slots are free again", || taken() == 0).await;
        assert_eq!(host.reply_routes.pending(), 0);
        assert!(matches!(answer(&ninth), Err(PluginError::NotFound(_))));
        host.kill().await;
    }

    const ASKING_TOOL: &str = "import cognia, os\n\
         @cognia.tool\nasync def ask():\n    return await cognia.ctx.demo.ask()\n\
         @cognia.tool\ndef crash():\n    os._exit(3)\n";

    /// Answers are routed per request: a wrong generation or plugin cannot
    /// consume the route, and an answer for a process that ended reaches
    /// nobody, not even a replacement with the same generation whose plugin is
    /// waiting under the same local id.
    #[tokio::test]
    async fn reply_routes_bind_answers_to_the_asking_process() {
        let Some(interp) = interpreter_or_skip("reply_routes_bind_answers_to_the_asking_process")
        else {
            return;
        };
        let routes = Arc::new(HostReplyRoutes::default());
        let options = || HostOptions {
            reply_routes: Arc::clone(&routes),
            ..HostOptions::default()
        };
        let (old, mut old_requests, _s1, _d1) = plugin(&interp, ASKING_TOOL, options()).await;
        let old_tool = call_tool(&old, "ask", CALL_TIMEOUT);
        let asked = old_requests.recv().await.unwrap();
        for (plugin_id, generation) in [("t-plugin", "gen-b"), ("other", "gen-a")] {
            let refused = routes.answer(plugin_id, generation, asked.request_id, Ok(json!("x")));
            assert!(matches!(refused, Err(PluginError::InvalidArgument(_))));
        }
        assert_eq!(
            routes.pending(),
            1,
            "a mismatched answer must not consume the route"
        );

        let (new, mut new_requests, _s2, _d2) = plugin(&interp, ASKING_TOOL, options()).await;
        let new_tool = call_tool(&new, "ask", CALL_TIMEOUT);
        let asked_again = new_requests.recv().await.unwrap();

        // `kill` settles before it returns: no polling, no grace period.
        old.kill().await;
        assert_eq!(routes.pending(), 1, "only the live process keeps its route");
        let late = routes.answer("t-plugin", "gen-a", asked.request_id, Ok(json!("late")));
        assert!(matches!(late, Err(PluginError::NotFound(_))), "{late:?}");
        assert!(old_tool.await.unwrap().is_err());

        routes
            .answer(
                "t-plugin",
                "gen-a",
                asked_again.request_id,
                Ok(json!("mine")),
            )
            .unwrap();
        assert_eq!(new_tool.await.unwrap().unwrap(), json!("mine"));
        new.kill().await;
    }

    /// A process that dies by itself: its work is settled before `exit` is
    /// reported, so whoever reacts to `exit` finds nothing left behind.
    #[tokio::test]
    async fn a_crash_settles_everything_before_exit_is_reported() {
        let Some(interp) = interpreter_or_skip("a_crash_settles_everything") else {
            return;
        };
        let routes = Arc::new(HostReplyRoutes::default());
        let at_exit = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let (seen, observed) = (Arc::clone(&at_exit), Arc::clone(&routes));
        let options = HostOptions {
            reply_routes: Arc::clone(&routes),
            sink: Some(Arc::new(move |event: PythonEvent| {
                if event.kind == "exit" {
                    seen.lock().push(observed.pending());
                }
            })),
            ..HostOptions::default()
        };
        let (host, mut requests, _script, _dir) = plugin(&interp, ASKING_TOOL, options).await;
        let asking = call_tool(&host, "ask", CALL_TIMEOUT);
        let asked = requests.recv().await.unwrap();
        let crashing = call_tool(&host, "crash", CALL_TIMEOUT);
        for call in [asking, crashing] {
            let error = call.await.unwrap().unwrap_err();
            assert!(error.to_string().contains("exited"), "{error}");
        }
        eventually("exit is reported", || !at_exit.lock().is_empty()).await;
        assert_eq!(*at_exit.lock(), [0], "exit reported once, after the sweep");
        assert!(host.is_exited());
        let late = routes.answer("t-plugin", "gen-a", asked.request_id, Ok(Value::Null));
        assert!(matches!(late, Err(PluginError::NotFound(_))), "{late:?}");
        assert!(!host.ping().await, "no new work after the end");
    }
}

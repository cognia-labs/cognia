//! Sidecar process lifecycle and JSON-RPC frame router.
//!
//! Each extension runs in its own Node sidecar so a crash isolates to one
//! extension. The sidecar binary is bundled by Tauri via
//! `tauri.conf.json:bundle.externalBin`.
//!
//! The renderer drives lifecycle through the Tauri commands in
//! [`super::commands`]. This module wraps `tokio::process::Command` into a
//! typed handle and classifies every stdout line:
//!
//! - **Response** (`{ id, result|error }`): completes the [`PendingRequest`]
//!   with that id.
//! - **Request** (`{ id, method, params }`) / **Notification**
//!   (`{ method, params }`): forwarded to the renderer via `notify_tx`
//!   so the renderer's RPC dispatcher (`lib/plugin/vscode-shim/rpc-dispatcher.ts`)
//!   can handle it.
//!
//! A host starts processes of its own. [`super::processes`] ends those that are
//! left when the host is gone.
//!
//! `dead_code` is silenced module-wide: the `Sidecar` struct's fields are
//! mutated through methods rather than read directly, and the
//! `SidecarError::AlreadyExited` variant is reserved for the keep-alive
//! reconciliation path. Methods like `send`/`kill` are called from
//! `commands.rs`, which is itself marked dead by the macro-hiding effect
//! described in that module.
#![allow(dead_code)]

use std::collections::HashMap;
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Weak};
use std::time::Duration;

use cognia_core::bounded_lines::{BoundedLines, MAX_LOG_LINE_BYTES};
use cognia_core::process_group::ProcessGroup;
use cognia_core::process_probe::background_command;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::timeout;

use super::memento::MementoSession;
use super::outbox::Outbox;
use super::processes::{LeftProcess, LeftProcesses, StartedProcesses, END_LIMIT};

#[derive(Debug, thiserror::Error)]
pub enum SidecarError {
    #[error("sidecar spawn failed: {0}")]
    SpawnFailed(String),
    #[error("sidecar pid unavailable")]
    PidUnavailable,
    #[error("sidecar stdout/stdin not piped")]
    StdioNotPiped,
    #[error("sidecar already exited")]
    AlreadyExited,
    #[error("the extension host does not read its input; too many messages are waiting")]
    QueueFull,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpawnRequest {
    pub extension_id: String,
    pub extension_path: String,
    pub generation: String,
    pub node_binary: Option<String>,
    pub sidecar_script: Option<String>,
}

/// A frame coming from the sidecar that is NOT a response to a pending
/// renderer-initiated request. The renderer's RPC dispatcher consumes
/// these and either fires a notification handler (no id) or builds a
/// response back through `plugin_vscode_send_response` (has id).
#[derive(Debug, Clone)]
pub struct InboundFrame {
    pub extension_id: String,
    pub raw_frame: String,
}

/// Owned reference to one running sidecar. Drop kills the child.
pub struct Sidecar {
    pub extension_id: String,
    pub extension_path: String,
    pub generation: String,
    pub pid: u32,
    /// Frames on their way to the sidecar's stdin.
    outbox: Arc<Outbox>,
    /// Pending oneshot map: `id -> sender`. When a response frame with
    /// matching `id` lands on stdout, the value is popped and fired.
    pending: PendingReplies,
    /// Inbound frame sink for sidecar-initiated requests/notifications.
    /// `commands::plugin_load_vscode` wires this to a Tauri event emitter.
    pub notify_tx: Arc<Mutex<Option<mpsc::UnboundedSender<InboundFrame>>>>,
    /// The extension's persisted `globalState` / `workspaceState`, opened at
    /// activation and closed when the process ends. `memento:write`
    /// notifications are applied here and never reach the renderer.
    pub mementos: Arc<Mutex<Option<MementoSession>>>,
    /// Held by an activation from replacing `mementos` to its reply, so
    /// activations of one host take turns.
    pub activation: tokio::sync::Mutex<()>,
    /// Asks the waiter task (which owns the child) to kill it.
    kill_tx: Mutex<Option<oneshot::Sender<()>>>,
    /// How the process ended, once it has.
    exit_rx: ExitWatch,
    /// The process itself, to recognise it by more than its pid.
    process: Option<ProcessGroup>,
}

type PendingReplies = Arc<Mutex<HashMap<i64, oneshot::Sender<String>>>>;

/// A request to the host. Dropped, it is forgotten here and, when the host has
/// not read it yet, never sent.
pub struct PendingRequest<'a> {
    sidecar: &'a Sidecar,
    id: i64,
    reply: oneshot::Receiver<String>,
}

impl PendingRequest<'_> {
    /// The response frame.
    pub async fn reply(&mut self) -> Result<String, oneshot::error::RecvError> {
        (&mut self.reply).await
    }

    /// Give the request up. Returns whether it was never sent, so that asking
    /// again cannot do the work twice.
    pub fn withdraw(self) -> bool {
        self.sidecar.outbox.withdraw(self.id)
    }
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        self.sidecar.pending.lock().remove(&self.id);
        self.sidecar.outbox.withdraw(self.id);
    }
}

/// How a sidecar process ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarExit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    /// Killed by the host (unload, replacement), not a crash.
    pub intentional: bool,
    /// Something of it could not be stopped; see [`LeftProcesses`].
    #[serde(skip)]
    pub left_running: bool,
}

/// Longest frame that is read from a host. It never writes a longer one
/// (`MAX_FRAME_BYTES` in `rpc.ts`).
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// How long the stdout reader may drain after the process ended. Only a
/// descendant that kept the pipe open uses it up.
const STDOUT_DRAIN: Duration = Duration::from_secs(1);

/// Longest stderr line forwarded to the renderer; the rest is cut.
pub const MAX_STDERR_LINE: usize = 4096;

/// A JSON-RPC notification the host itself originates on the renderer channel.
fn host_notification(method: &str, params: serde_json::Value) -> String {
    serde_json::json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string()
}

fn forward(
    notify: &Arc<Mutex<Option<mpsc::UnboundedSender<InboundFrame>>>>,
    extension_id: &str,
    raw_frame: String,
) {
    if let Some(tx) = notify.lock().as_ref() {
        let _ = tx.send(InboundFrame {
            extension_id: extension_id.to_string(),
            raw_frame,
        });
    }
}

/// How long a host may take to end its extensions and language servers. It
/// allows itself three seconds (`shutdown` in `host.ts`).
const STOP_GRACE: Duration = Duration::from_secs(4);

/// How long to wait for the end of a host that was killed.
const KILL_CONFIRM: Duration = Duration::from_secs(1);

/// The longest a stop takes: all the waits above and what the host has left.
const STOP_LIMIT: Duration = STOP_GRACE
    .saturating_add(KILL_CONFIRM)
    .saturating_add(STDOUT_DRAIN)
    .saturating_add(END_LIMIT)
    .saturating_add(Duration::from_secs(1));

/// Let the host end what it started, then end it. `None` when it did not end.
async fn stop_host(child: &mut tokio::process::Child, pid: u32) -> Option<ExitStatus> {
    #[cfg(unix)]
    // SAFETY: `child` has not been waited for, so the pid is still its own.
    unsafe {
        libc::kill(pid as i32, libc::SIGTERM);
    }
    if let Ok(status) = timeout(STOP_GRACE, child.wait()).await {
        return status.ok();
    }
    log::warn!("VS Code extension host {pid} did not stop in time");
    #[cfg(windows)]
    let _ = tokio::task::spawn_blocking(move || {
        cognia_core::process_probe::terminate_windows_process_tree(pid);
    })
    .await;
    let _ = child.start_kill();
    let status = timeout(KILL_CONFIRM, child.wait()).await.ok()?;
    status.ok()
}

/// Reject every request that still waits, so that no caller waits for a dead
/// host.
fn reject_pending(pending: &PendingReplies) {
    let waiting = std::mem::take(&mut *pending.lock());
    for (id, sender) in waiting {
        let _ = sender.send(
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32099, "message": "sidecar terminated" },
            })
            .to_string(),
        );
    }
}

/// Shorten a stderr line for the renderer.
fn cut_stderr_line(mut line: String) -> String {
    if line.len() > MAX_STDERR_LINE {
        let mut cut = MAX_STDERR_LINE;
        while !line.is_char_boundary(cut) {
            cut -= 1;
        }
        line.truncate(cut);
        line.push('…');
    }
    line
}

#[cfg(unix)]
fn exit_signal(status: &ExitStatus) -> Option<i32> {
    use std::os::unix::process::ExitStatusExt;
    status.signal()
}

#[cfg(not(unix))]
fn exit_signal(_status: &ExitStatus) -> Option<i32> {
    None
}

impl Sidecar {
    /// Spawn the Node sidecar. `node_binary` defaults to `node` from the
    /// `PATH`; `sidecar_script` must be supplied by the caller (the
    /// production binary path is resolved by Tauri's sidecar bundling). What
    /// cannot be stopped at its end goes to `left`.
    pub(super) async fn spawn(
        req: SpawnRequest,
        left: Arc<LeftProcesses>,
    ) -> Result<Self, SidecarError> {
        let node = req.node_binary.as_deref().unwrap_or("node");
        let script = req
            .sidecar_script
            .as_deref()
            .ok_or_else(|| SidecarError::SpawnFailed("sidecar_script is required".to_string()))?;
        let mut command = Command::from(background_command(node));
        command
            .arg(script)
            .arg("--cognia-extension")
            .arg(&req.extension_id)
            .env("COGNIA_VSCODE_EXTENSION_ID", &req.extension_id)
            .env("COGNIA_VSCODE_EXTENSION_PATH", &req.extension_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = command
            .spawn()
            .map_err(|e| SidecarError::SpawnFailed(format!("{e}")))?;
        let pid = child.id().ok_or(SidecarError::PidUnavailable)?;
        let process = ProcessGroup::led_by(pid);
        let mut stdin = child.stdin.take().ok_or(SidecarError::StdioNotPiped)?;
        let stdout = child.stdout.take().ok_or(SidecarError::StdioNotPiped)?;
        let stderr = child.stderr.take().ok_or(SidecarError::StdioNotPiped)?;
        let mementos: Arc<Mutex<Option<MementoSession>>> = Arc::new(Mutex::new(None));

        let outbox = Arc::new(Outbox::default());
        let pending = PendingReplies::default();
        let started = Arc::new(Mutex::new(StartedProcesses::new(pid)));
        let notify_tx: Arc<Mutex<Option<mpsc::UnboundedSender<InboundFrame>>>> =
            Arc::new(Mutex::new(None));

        // Stdin writer task.
        let outbox_for_writer = Arc::clone(&outbox);
        let stdin_writer = tokio::spawn(async move {
            while let Some(mut payload) = outbox_for_writer.next().await {
                if !payload.ends_with('\n') {
                    payload.push('\n');
                }
                if stdin.write_all(payload.as_bytes()).await.is_err()
                    || stdin.flush().await.is_err()
                {
                    break;
                }
            }
            outbox_for_writer.close();
        });

        // Stdout reader task — classify each line:
        //   * Has `id` and (`result` xor `error`) but no `method` → response
        //     → fire the matching pending oneshot.
        //   * A report about a process of the host, or a memento → handled here.
        //   * Has `method` (with or without `id`) → forward to notify_tx so
        //     the renderer can handle/reply.
        //   * Anything else → discarded with a debug log (banner lines etc).
        let pending_for_reader = pending.clone();
        let notify_for_reader = notify_tx.clone();
        let extension_id_for_reader = req.extension_id.clone();
        let mementos_for_reader = mementos.clone();
        let started_for_reader = Arc::clone(&started);
        let mut stdout_reader = tokio::spawn(async move {
            let mut lines = BoundedLines::new(stdout, MAX_FRAME_BYTES);
            while let Ok(Some(line)) = lines.next_line().await {
                if line.cut {
                    log::warn!(
                        "VS Code extension {extension_id_for_reader} wrote a frame that is too long; dropped"
                    );
                    continue;
                }
                let line = line.text;
                let parsed: serde_json::Value = match serde_json::from_str(&line) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let method = parsed.get("method").and_then(|value| value.as_str());
                let has_method = parsed.get("method").is_some();
                let id_value = parsed.get("id").and_then(|v| v.as_i64());
                let has_result_or_error =
                    parsed.get("result").is_some() || parsed.get("error").is_some();

                if !has_method && has_result_or_error {
                    if let Some(id) = id_value {
                        if let Some(sender) = pending_for_reader.lock().remove(&id) {
                            let _ = sender.send(line);
                        }
                    }
                    continue;
                }

                if let (Some(method), None) = (method, id_value) {
                    if started_for_reader.lock().note(method, parsed.get("params")) {
                        continue;
                    }
                }

                if method == Some("memento:write") && id_value.is_none() {
                    // Persisted here, never forwarded: the renderer has no
                    // part in an extension's own state.
                    let params = parsed.get("params").cloned().unwrap_or_default();
                    match mementos_for_reader.lock().as_mut() {
                        Some(session) => {
                            if let Err(error) = session.write(&params) {
                                log::warn!(
                                    "VS Code extension {extension_id_for_reader} memento write refused: {error}"
                                );
                            }
                        }
                        None => log::warn!(
                            "VS Code extension {extension_id_for_reader} wrote a memento while not activated"
                        ),
                    }
                    continue;
                }

                if has_method {
                    forward(&notify_for_reader, &extension_id_for_reader, line);
                }
            }
        });

        // Stderr reader: drained so a chatty extension cannot fill the pipe and
        // stall, logged, and forwarded line by line (bounded) for the
        // plugin's log stream.
        let notify_for_stderr = notify_tx.clone();
        let extension_id_for_stderr = req.extension_id.clone();
        tokio::spawn(async move {
            let mut lines = BoundedLines::new(stderr, MAX_LOG_LINE_BYTES);
            while let Ok(Some(piece)) = lines.next_piece().await {
                let line = cut_stderr_line(piece.text);
                log::debug!("[vscode-ext {extension_id_for_stderr}] {line}");
                forward(
                    &notify_for_stderr,
                    &extension_id_for_stderr,
                    host_notification("host:stderr", serde_json::json!({ "line": line })),
                );
            }
        });

        // Waiter: owns the child, kills it on request, and reports how it
        // ended, so a crash is visible instead of a silent dead entry. The
        // end is published only once the host's processes are stopped and the
        // extension's state is on disk: whoever sees it may restart the
        // extension or exit the app.
        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
        let (exit_tx, exit_rx) = watch::channel::<Option<SidecarExit>>(None);
        let notify_for_waiter = notify_tx.clone();
        let extension_id_for_waiter = req.extension_id.clone();
        let mementos_for_waiter = mementos.clone();
        let outbox_for_waiter = Arc::clone(&outbox);
        let pending_for_waiter = Arc::clone(&pending);
        tokio::spawn(async move {
            let mut drained = false;
            let (status, intentional) = tokio::select! {
                status = child.wait() => (status.ok(), false),
                _ = &mut kill_rx => (stop_host(&mut child, pid).await, true),
                // A host that closed its output can answer nobody.
                _ = &mut stdout_reader => {
                    drained = true;
                    let status = match timeout(STDOUT_DRAIN, child.wait()).await {
                        Ok(status) => status.ok(),
                        Err(_) => stop_host(&mut child, pid).await,
                    };
                    (status, kill_rx.try_recv().is_ok())
                }
            };
            let mut processes = started.lock().take();
            outbox_for_waiter.close();
            stdin_writer.abort();
            if !drained && timeout(STDOUT_DRAIN, &mut stdout_reader).await.is_err() {
                stdout_reader.abort();
            }
            reject_pending(&pending_for_waiter);
            processes.extend(started.lock().take());
            if status.is_none() {
                processes.extend(process);
            }
            let session = mementos_for_waiter.lock().take();
            let (all_gone, ()) = tokio::join!(
                left.end(
                    processes
                        .into_iter()
                        .map(|group| LeftProcess {
                            extension_id: extension_id_for_waiter.clone(),
                            group,
                        })
                        .collect(),
                ),
                async {
                    if let Some(session) = session {
                        session.close().await;
                    }
                }
            );
            let exit = SidecarExit {
                code: status.and_then(|status| status.code()),
                signal: status.as_ref().and_then(exit_signal),
                intentional,
                left_running: !all_gone,
            };
            if !intentional {
                log::warn!(
                    "VS Code extension host for {extension_id_for_waiter} exited: code {:?}, signal {:?}",
                    exit.code,
                    exit.signal
                );
            }
            forward(
                &notify_for_waiter,
                &extension_id_for_waiter,
                host_notification(
                    "host:exited",
                    serde_json::to_value(&exit).unwrap_or_default(),
                ),
            );
            let _ = exit_tx.send(Some(exit));
        });

        Ok(Self {
            extension_id: req.extension_id,
            extension_path: req.extension_path,
            generation: req.generation,
            pid,
            outbox,
            pending,
            notify_tx,
            mementos,
            activation: tokio::sync::Mutex::new(()),
            kill_tx: Mutex::new(Some(kill_tx)),
            exit_rx,
            process,
        })
    }

    /// Send a single JSON-RPC frame to the sidecar's stdin.
    pub fn send(&self, frame: &str) -> Result<(), SidecarError> {
        self.outbox.push(None, frame.to_string())
    }

    /// Send the request `frame`, which carries `id`. Caller is responsible for
    /// picking unique ids.
    pub fn request(&self, id: i64, frame: String) -> Result<PendingRequest<'_>, SidecarError> {
        let (tx, reply) = oneshot::channel::<String>();
        self.pending.lock().insert(id, tx);
        let request = PendingRequest {
            sidecar: self,
            id,
            reply,
        };
        self.outbox.push(Some(id), frame)?;
        Ok(request)
    }

    /// Wire the sidecar's inbound (notify/request) frames to a renderer-
    /// facing channel. The previous sender is replaced; only one consumer
    /// at a time.
    pub fn set_notify_sink(&self, tx: mpsc::UnboundedSender<InboundFrame>) {
        *self.notify_tx.lock() = Some(tx);
    }

    /// End the process with everything it started, and wait (briefly) for it
    /// to be gone. Returns whether it is; what is not stays noted to be stopped
    /// again.
    pub async fn kill(&self) -> bool {
        if let Some(kill) = self.kill_tx.lock().take() {
            // Windows has no signal a process can answer.
            #[cfg(windows)]
            self.outbox
                .push_first(r#"{"jsonrpc":"2.0","method":"host:shutdown"}"#.to_string());
            let _ = kill.send(());
        }
        wait_for_stop(self.exit_rx.clone(), self.process).await
    }

    /// How the process ended, or `None` while it runs.
    pub fn exit(&self) -> Option<SidecarExit> {
        self.exit_rx.borrow().clone()
    }

    /// Resolves when the process ends, however it ends. Does not keep it alive.
    pub fn exited(&self) -> impl std::future::Future<Output = SidecarExit> + Send + 'static {
        let mut exit = self.exit_rx.clone();
        async move {
            let ended = exit
                .wait_for(|exit| exit.is_some())
                .await
                .ok()
                .and_then(|exit| exit.clone());
            ended.unwrap_or(SidecarExit {
                code: None,
                signal: None,
                intentional: false,
                left_running: false,
            })
        }
    }
}

type ExitWatch = watch::Receiver<Option<SidecarExit>>;

/// Wait for the end of a host that was told to stop. Returns whether nothing of
/// it runs any more.
async fn wait_for_stop(mut exit: ExitWatch, process: Option<ProcessGroup>) -> bool {
    let ended = timeout(STOP_LIMIT, exit.wait_for(|exit| exit.is_some())).await;
    match ended {
        Ok(Ok(exit)) => exit.as_ref().is_some_and(|exit| !exit.left_running),
        // The state is still being written, or the waiter is gone.
        _ => process.is_none_or(|process| process.is_gone()),
    }
}

/// A host until its process has ended, which is later than the drop of its last
/// handle.
#[derive(Clone)]
pub(super) struct RunningHost {
    sidecar: Weak<Sidecar>,
    exit: ExitWatch,
    process: Option<ProcessGroup>,
}

impl RunningHost {
    pub fn of(sidecar: &Arc<Sidecar>) -> Self {
        Self {
            sidecar: Arc::downgrade(sidecar),
            exit: sidecar.exit_rx.clone(),
            process: sidecar.process,
        }
    }

    pub fn has_ended(&self) -> bool {
        self.exit.borrow().is_some() || self.exit.has_changed().is_err()
    }

    /// See [`Sidecar::kill`].
    pub async fn stop(self) -> bool {
        match self.sidecar.upgrade() {
            Some(sidecar) => sidecar.kill().await,
            None => wait_for_stop(self.exit, self.process).await,
        }
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        // Dropping the handle (e.g. during shutdown) kills the child: the
        // waiter does it on this signal, and `kill_on_drop` covers a waiter
        // that is itself gone with its runtime.
        if let Some(kill) = self.kill_tx.lock().take() {
            let _ = kill.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn spawn_rejects_when_script_is_missing() {
        let result = Sidecar::spawn(
            SpawnRequest {
                extension_id: "x".to_string(),
                extension_path: "/tmp/x".to_string(),
                generation: "test-generation".to_string(),
                node_binary: Some("node".to_string()),
                sidecar_script: None,
            },
            Arc::default(),
        )
        .await;
        assert!(matches!(result, Err(SidecarError::SpawnFailed(_))));
    }

    /// A host that runs `script`, and the frames it passes on.
    #[cfg(unix)]
    struct FakeHost {
        sidecar: Sidecar,
        frames: mpsc::UnboundedReceiver<InboundFrame>,
        left: Arc<LeftProcesses>,
        _dir: tempfile::TempDir,
    }

    #[cfg(unix)]
    impl FakeHost {
        /// The script waits for the first request before it prints anything.
        async fn start(script: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("host.cjs");
            let body = format!(
                r#"
const {{ spawn }} = require("node:child_process");
const {{ closeSync }} = require("node:fs");
const send = (frame) => process.stdout.write(JSON.stringify({{ jsonrpc: "2.0", ...frame }}) + "\n");
setInterval(() => {{}}, 1000);
process.stdin.once("data", () => {{
  process.stdin.pause();
  {script}
}});
"#
            );
            std::fs::write(&path, body).unwrap();
            let left = Arc::new(LeftProcesses::default());
            let request = SpawnRequest {
                extension_id: "acme.tools".to_string(),
                extension_path: "/".to_string(),
                generation: "test-generation".to_string(),
                node_binary: None,
                sidecar_script: Some(path.to_string_lossy().into_owned()),
            };
            let sidecar = Sidecar::spawn(request, Arc::clone(&left)).await.unwrap();
            let (tx, frames) = mpsc::unbounded_channel();
            sidecar.set_notify_sink(tx);
            sidecar.send("{}").unwrap();
            Self {
                sidecar,
                frames,
                left,
                _dir: dir,
            }
        }

        async fn frame(&mut self) -> serde_json::Value {
            let frame = timeout(Duration::from_secs(10), self.frames.recv()).await;
            serde_json::from_str(&frame.unwrap().unwrap().raw_frame).unwrap()
        }

        async fn end_by_force(&self) -> SidecarExit {
            // SAFETY: the host has not been waited for, so the pid is its own.
            unsafe {
                libc::kill(self.sidecar.pid as i32, libc::SIGKILL);
            }
            timeout(Duration::from_secs(10), self.sidecar.exited())
                .await
                .unwrap()
        }
    }

    #[cfg(unix)]
    fn is_running(pid: u64) -> bool {
        cognia_core::process_group::ProcessIdentity::of(pid as u32).is_some()
    }

    /// The process ignores the request to end, as a stuck language server does.
    #[cfg(unix)]
    #[tokio::test]
    async fn what_a_killed_host_has_started_ends_with_it() {
        let mut host = FakeHost::start(
            r#"
const server = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')"], { detached: true });
send({ method: "host:processStarted", params: { pid: server.pid } });
server.stdout.once("data", () => send({ method: "test:up", params: { pid: server.pid } }));
"#,
        )
        .await;
        let up = host.frame().await;
        assert_eq!(up["method"], "test:up", "reports of processes stay here");
        let pid = up["params"]["pid"].as_u64().unwrap();
        assert!(is_running(pid));
        let exit = host.end_by_force().await;
        assert!(!exit.intentional && !exit.left_running, "{exit:?}");
        assert!(!is_running(pid));
        assert!(host.left.list().is_empty());
        assert_eq!(host.frame().await["method"], "host:exited");
    }

    /// An extension can write to the output of its host too.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_that_is_not_of_the_host_is_never_ended() {
        let mut other = std::process::Command::new("/bin/sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let mut host = FakeHost::start(&format!(
            r#"send({{ method: "host:processStarted", params: {{ pid: {} }} }}); send({{ method: "test:up" }});"#,
            other.id()
        ))
        .await;
        assert_eq!(host.frame().await["method"], "test:up");
        host.end_by_force().await;
        let still_running = other.try_wait().unwrap().is_none();
        other.kill().unwrap();
        other.wait().unwrap();
        assert!(still_running);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_host_that_does_not_read_gets_no_more_than_it_can_hold() {
        let host = FakeHost::start("").await;
        // More than the pipe takes, so the writer is stuck with it.
        let sent = host.sidecar.request(1, "x".repeat(1 << 20)).unwrap();
        while host.sidecar.outbox.len() > 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let mut given_up = host.sidecar.request(2, "{}".into()).unwrap();
        assert!(timeout(Duration::from_millis(50), given_up.reply())
            .await
            .is_err());
        assert!(given_up.withdraw(), "it was never sent");
        assert!(!sent.withdraw(), "part of it was");
        assert!(host.sidecar.pending.lock().is_empty());

        let mut waiting = Vec::new();
        let refused = loop {
            match host
                .sidecar
                .request(100 + waiting.len() as i64, "{}".into())
            {
                Ok(request) => waiting.push(request),
                Err(error) => break error,
            }
        };
        assert!(matches!(refused, SidecarError::QueueFull), "{refused:?}");
        assert_eq!(waiting.len(), host.sidecar.pending.lock().len());

        // The end of the host reaches everyone who waits, and new callers.
        assert!(host.sidecar.kill().await);
        let mut last = waiting.pop().unwrap();
        assert!(last.reply().await.unwrap().contains("sidecar terminated"));
        let late = host.sidecar.request(3, "{}".into());
        assert!(matches!(late, Err(SidecarError::AlreadyExited)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn output_without_line_ends_or_text_does_not_stop_the_readers() {
        let mut host = FakeHost::start(
            r#"
process.stdout.write(Buffer.from([0x7b, 0xff, 0x0a]));
process.stderr.write("x".repeat(3 * 1024 * 1024), () => {
  process.stderr.write("\nlast\n", () => send({ method: "test:done" }));
});
"#,
        )
        .await;
        let mut lines = Vec::new();
        let mut done = false;
        while !done || lines.last().is_none_or(|line| line != "last") {
            let frame = host.frame().await;
            match frame["method"].as_str() {
                Some("host:stderr") => {
                    lines.push(frame["params"]["line"].as_str().unwrap().to_owned())
                }
                Some("test:done") => done = true,
                other => panic!("{other:?}"),
            }
        }
        // Three pieces, and the last line.
        assert_eq!(lines.len(), 4);
        assert!(lines.iter().all(|line| line.len() <= MAX_STDERR_LINE + 3));
        assert!(host.sidecar.kill().await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_host_that_closes_its_output_is_ended_as_crashed() {
        let host = FakeHost::start("closeSync(1);").await;
        let exit = timeout(Duration::from_secs(10), host.sidecar.exited()).await;
        assert!(!exit.unwrap().intentional);
    }

    #[test]
    fn classify_inbound_frame_shape() {
        // Response: has id + result, no method
        let response: serde_json::Value =
            serde_json::from_str(r#"{"jsonrpc":"2.0","id":7,"result":"ok"}"#).unwrap();
        assert!(response.get("method").is_none());
        assert_eq!(response.get("id").and_then(|v| v.as_i64()), Some(7));
        assert!(response.get("result").is_some());

        // Notification: has method, no id
        let notification: serde_json::Value = serde_json::from_str(
            r#"{"jsonrpc":"2.0","method":"languages:setDiagnostics","params":{}}"#,
        )
        .unwrap();
        assert!(notification.get("method").is_some());
        assert!(notification.get("id").is_none());

        // Request: has method AND id
        let request: serde_json::Value = serde_json::from_str(
            r#"{"jsonrpc":"2.0","id":11,"method":"lm:selectChatModels","params":{}}"#,
        )
        .unwrap();
        assert!(request.get("method").is_some());
        assert_eq!(request.get("id").and_then(|v| v.as_i64()), Some(11));
    }
}

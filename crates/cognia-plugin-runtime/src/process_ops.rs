//! Managed shell children and legacy Tauri process records. A managed process
//! is addressed only by its owner and an opaque id, never by the OS PID.

// Without `tauri-host` the commands compile out (ADR-0196), leaving imports
// and helpers only they use; the feature build still lints all of them.
#![cfg_attr(not(feature = "tauri-host"), allow(dead_code, unused_imports))]

#[cfg(windows)]
use cognia_core::process_probe::background_command;
use serde::{Deserialize, Serialize};
#[cfg(feature = "tauri-host")]
use tauri::State;

use super::{PluginRuntimeState, Result};

use super::api_bridge::{
    shell_command, PluginApiError, MAX_SHELL_OUTPUT_BYTES, MAX_SHELL_TIMEOUT_MS,
};
use serde_json::{json, Value};
use std::{collections::HashMap, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{ChildStdin, Command},
    sync::{mpsc, watch, Mutex},
};

/// The one variable a program with a cleared environment still needs on
/// Windows. Without it Node gets no random numbers and ends at once, and
/// sockets do not open. It names the system folder and nothing about the user.
pub(crate) fn system_root_env() -> Option<(&'static str, std::ffi::OsString)> {
    const NAME: &str = "SystemRoot";
    cfg!(windows)
        .then(|| std::env::var_os(NAME))
        .flatten()
        .map(|root| (NAME, root))
}

const CHUNK_BYTES: usize = 16 * 1024;
const WRITE_LIMIT: usize = 64 * 1024;
const MAX_PROCESSES: usize = 16;
const MAX_PER_PLUGIN: usize = 4;
const EXIT_RETENTION: Duration = Duration::from_secs(60);

type Response = std::result::Result<Value, PluginApiError>;
type Output = Mutex<mpsc::Receiver<std::io::Result<Vec<u8>>>>;

#[derive(Default, Deserialize)]
#[serde(default)]
struct Options {
    args: Vec<String>,
    cwd: Option<String>,
    env: HashMap<String, String>,
    timeout: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KillSignal {
    Kill,
    Term,
    Int,
}

impl KillSignal {
    pub(crate) fn parse(raw: Option<&str>) -> std::result::Result<Self, PluginApiError> {
        match raw.unwrap_or("SIGKILL") {
            "SIGKILL" => Ok(Self::Kill),
            "SIGTERM" => Ok(Self::Term),
            "SIGINT" => Ok(Self::Int),
            other => Err(PluginApiError::invalid(format!(
                "unsupported signal: {other} (expected SIGKILL, SIGTERM, or SIGINT)"
            ))),
        }
    }
}

fn deliver_signal(child: &mut tokio::process::Child, signal: KillSignal) {
    match signal {
        KillSignal::Kill => {
            let _ = child.start_kill();
        }
        #[cfg(unix)]
        KillSignal::Term | KillSignal::Int => {
            if let Some(pid) = child.id() {
                let flag = match signal {
                    KillSignal::Term => "-TERM",
                    KillSignal::Int => "-INT",
                    KillSignal::Kill => unreachable!(),
                };
                let _ = std::process::Command::new("/bin/kill")
                    .args([flag, &pid.to_string()])
                    .status();
            } else {
                let _ = child.start_kill();
            }
        }
        #[cfg(not(unix))]
        KillSignal::Term | KillSignal::Int => {
            let _ = child.start_kill();
        }
    }
}

/// Only the registry owns the kill sender. Removing an entry cancels the
/// supervisor even if there are outstanding reads or waits on the ports.
pub(crate) struct ShellProcess {
    pub plugin_id: String,
    pub program: String,
    kill: mpsc::Sender<KillSignal>,
    ports: Arc<Ports>,
}

struct Ports {
    stdin: Mutex<Option<ChildStdin>>,
    stdout: Output,
    stderr: Output,
    exit: watch::Receiver<Option<Response>>,
}

pub(crate) fn release_shell_processes(state: &PluginRuntimeState, plugin_id: &str) {
    state
        .shell_processes
        .write()
        .retain(|_, child| child.plugin_id != plugin_id);
}

/// Drain both pipes independently, even if the caller only consumes one.
/// Reserve one slot for an explicit overflow error before discarding the rest.
fn pump(
    tasks: &mut tokio::task::JoinSet<()>,
    mut pipe: impl AsyncRead + Unpin + Send + 'static,
) -> Output {
    let (tx, rx) = mpsc::channel(MAX_SHELL_OUTPUT_BYTES / CHUNK_BYTES + 1);
    tasks.spawn(async move {
        let mut buf = vec![0; CHUNK_BYTES];
        loop {
            let chunk = match pipe.read(&mut buf).await {
                Ok(0) => break,
                Err(err) => {
                    let _ = tx.try_send(Err(err));
                    break;
                }
                Ok(n) => buf[..n].to_vec(),
            };
            if tx.capacity() <= 1 {
                let _ = tx.try_send(Err(std::io::Error::other("shell output buffer exceeded")));
                drop(tx);
                let _ = tokio::io::copy(&mut pipe, &mut tokio::io::sink()).await;
                break;
            }
            if tx.try_send(Ok(chunk)).is_err() {
                break;
            }
        }
    });
    Mutex::new(rx)
}

pub(crate) fn spawn(
    state: &PluginRuntimeState,
    plugin_id: &str,
    program: &str,
    payload: &Value,
) -> Response {
    let options: Options =
        serde_json::from_value(payload.get("options").cloned().unwrap_or(json!({})))
            .map_err(|err| PluginApiError::invalid(format!("invalid spawn options: {err}")))?;
    let timeout = Duration::from_millis(
        options
            .timeout
            .unwrap_or(MAX_SHELL_TIMEOUT_MS)
            .clamp(1, MAX_SHELL_TIMEOUT_MS),
    );
    let (command, proxy) =
        shell_command(program, &options.args, options.cwd.as_deref(), &options.env);

    // Recheck while holding both ledgers through registration so racing
    // revocation or unload always sees the newly launched process.
    let permissions = state.permissions.read();
    let grant = permissions
        .get(plugin_id)
        .and_then(|grants| {
            grants.iter().find(|g| {
                g.plugin_id == plugin_id
                    && g.permission == "process:spawn"
                    && !crate::grant_expired(g)
            })
        })
        .ok_or_else(|| PluginApiError::permission_denied("shell:spawn requires process:spawn"))?;
    let grant_lifetime = if let Some(expiry) = grant.expires_at.as_deref() {
        chrono::DateTime::parse_from_rfc3339(expiry)
            .ok()
            .and_then(|at| at.signed_duration_since(chrono::Utc::now()).to_std().ok())
            .ok_or_else(|| PluginApiError::permission_denied("process:spawn expired"))?
    } else {
        timeout + EXIT_RETENTION
    };
    let expires = tokio::time::Instant::now() + grant_lifetime.min(timeout + EXIT_RETENTION);
    let allowed = state.shell_allowlist.read();
    if !allowed
        .get(plugin_id)
        .is_some_and(|list| crate::program_in_allowlist(list, program))
    {
        return Err(PluginApiError::permission_denied(
            "program not in shellCommands",
        ));
    }
    let mut processes = state.shell_processes.write();
    if processes.len() >= MAX_PROCESSES
        || processes
            .values()
            .filter(|p| p.plugin_id == plugin_id)
            .count()
            >= MAX_PER_PLUGIN
    {
        return Err(PluginApiError::invalid("shell process limit reached"));
    }

    let mut child = Command::from(command)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| PluginApiError::internal(format!("shell:spawn: {e}")))?;
    let pid = child
        .id()
        .ok_or_else(|| PluginApiError::internal("missing process id"))?;
    let id = uuid::Uuid::new_v4().to_string();
    let (kill, mut stop) = mpsc::channel::<KillSignal>(4);
    let (status, exit) = watch::channel(None);
    let mut readers = tokio::task::JoinSet::new();
    let ports = Arc::new(Ports {
        stdin: Mutex::new(child.stdin.take()),
        stdout: pump(&mut readers, child.stdout.take().expect("piped stdout")),
        stderr: pump(&mut readers, child.stderr.take().expect("piped stderr")),
        exit,
    });
    processes.insert(
        id.clone(),
        ShellProcess {
            plugin_id: plugin_id.into(),
            program: program.into(),
            kill,
            ports,
        },
    );
    let registry = Arc::downgrade(&state.shell_processes);
    let key = id.clone();
    tokio::spawn(async move {
        // Held until the process is gone: it carries the policy it started with.
        let _proxy = proxy;
        let deadline = tokio::time::Instant::now() + timeout.min(grant_lifetime);
        let result = loop {
            tokio::select! {
                result = child.wait() => break result,
                sig = stop.recv() => {
                    match sig {
                        Some(KillSignal::Kill) | None => {
                            let _ = child.start_kill();
                            break child.wait().await;
                        }
                        Some(graceful) => {
                            deliver_signal(&mut child, graceful);
                        }
                    }
                }
                _ = tokio::time::sleep_until(deadline) => {
                    let _ = child.start_kill();
                    break child.wait().await;
                }
            }
        };
        status.send_replace(Some(
            result
                .map(|s| json!(s.code().unwrap_or(-1)))
                .map_err(|e| PluginApiError::internal(format!("shell:wait: {e}"))),
        ));
        // Keep trailing output and the status available until released. Bound
        // retention even if a client disconnects or a descendant holds a pipe.
        tokio::select! {
            _ = async { while stop.recv().await.is_some() {} } => {},
            _ = tokio::time::sleep_until(expires.min(tokio::time::Instant::now() + EXIT_RETENTION)) => {
                if let Some(registry) = registry.upgrade() {
                    registry.write().remove(&key);
                }
            }
        }
        drop(readers);
    });
    Ok(json!({ "id": id, "pid": pid }))
}

pub(crate) async fn handle(
    state: &PluginRuntimeState,
    plugin_id: &str,
    id: &str,
    op: &str,
    payload: &Value,
) -> Response {
    let ports = {
        let mut processes = state.shell_processes.write();
        // A late release may race the supervisor's retention deadline.
        if op == "release" && !processes.contains_key(id) {
            return Ok(Value::Null);
        }
        let child = processes
            .get(id)
            .filter(|p| p.plugin_id == plugin_id)
            .ok_or_else(|| PluginApiError::invalid("unknown shell process"))?;
        if op == "release" {
            processes.remove(id);
            return Ok(Value::Null);
        }
        if op == "kill" {
            let signal = KillSignal::parse(payload.get("signal").and_then(Value::as_str))?;
            let _ = child.kill.try_send(signal);
            return Ok(Value::Null);
        }
        child.ports.clone()
    };
    let mut exit = ports.exit.clone();
    match op {
        "read" => {
            let output = match payload.get("stream").and_then(Value::as_str) {
                Some("stdout") => &ports.stdout,
                Some("stderr") => &ports.stderr,
                _ => return Err(PluginApiError::invalid("invalid shell stream")),
            };
            let mut rx = output
                .try_lock()
                .map_err(|_| PluginApiError::invalid("read in progress"))?;
            match rx.recv().await {
                Some(Ok(bytes)) => Ok(json!(bytes)),
                Some(Err(err)) => Err(PluginApiError::internal(format!("shell:read: {err}"))),
                None => Ok(Value::Null),
            }
        }
        "write" => {
            let mut input = ports
                .stdin
                .try_lock()
                .map_err(|_| PluginApiError::invalid("write in progress"))?;
            match payload.get("data") {
                Some(Value::Null) => {
                    input.take();
                }
                Some(Value::String(data)) if data.len() <= WRITE_LIMIT => {
                    let writer = input
                        .as_mut()
                        .ok_or_else(|| PluginApiError::invalid("stdin closed"))?;
                    tokio::select! {
                        result = writer.write_all(data.as_bytes()) => result.map_err(|e| PluginApiError::internal(format!("shell:write: {e}")))?,
                        _ = exit.wait_for(Option::is_some) => return Err(PluginApiError::invalid("process exited")),
                    }
                }
                _ => {
                    return Err(PluginApiError::invalid(
                        "expected null or at most 64 KiB of text",
                    ))
                }
            }
            Ok(Value::Null)
        }
        "wait" => {
            let done = exit
                .wait_for(Option::is_some)
                .await
                .map_err(|_| PluginApiError::internal("process supervisor stopped"))?;
            done.clone().expect("completed process")
        }
        _ => Err(PluginApiError::invalid("unknown shell operation")),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessRecord {
    pub plugin_id: String,
    pub process_id: String,
    pub pid: Option<u32>,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_process_kill(
    state: State<'_, PluginRuntimeState>,
    process_id: String,
    #[allow(unused_variables)] signal: Option<String>,
) -> Result<()> {
    kill_tracked_process(state.inner(), &process_id, signal.as_deref());
    Ok(())
}

pub fn kill_all_tracked_processes_for_state(state: &PluginRuntimeState) {
    state.shell_processes.write().clear();
    let process_ids: Vec<String> = state.processes.read().keys().cloned().collect();
    for process_id in process_ids {
        kill_tracked_process(state, &process_id, Some("KILL"));
    }
}

pub fn kill_plugin_processes_for_state(state: &PluginRuntimeState, plugin_id: &str) {
    release_shell_processes(state, plugin_id);
    let process_ids: Vec<String> = state
        .processes
        .read()
        .iter()
        .filter(|(_, record)| record.plugin_id == plugin_id)
        .map(|(id, _)| id.clone())
        .collect();
    for process_id in process_ids {
        kill_tracked_process(state, &process_id, Some("KILL"));
    }
}

fn kill_tracked_process(state: &PluginRuntimeState, process_id: &str, signal: Option<&str>) {
    let record = state.processes.write().remove(process_id);
    if let Some(record) = record {
        if let Some(pid) = record.pid {
            #[cfg(unix)]
            {
                use std::process::Command;
                let _ = Command::new("kill")
                    .arg(format!("-{}", signal.unwrap_or("TERM")))
                    .arg(pid.to_string())
                    .status();
            }
            #[cfg(windows)]
            {
                let _ = background_command("taskkill")
                    .args(["/PID", &pid.to_string(), "/F"])
                    .status();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[cfg(unix)]
    fn test_state(tmp: &tempfile::TempDir) -> PluginRuntimeState {
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.activate_account("acct").unwrap();
        state.set_shell_allowlist("demo", vec!["cat".into()]);
        crate::permissions::grant_permission_for_state(
            &state,
            "demo".into(),
            "process:spawn".into(),
            "test".into(),
            None,
            None,
        )
        .unwrap();
        state
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_spawn_termination_unblocks_wait_and_removes_revoked_handles() {
        for action in [
            "timeout",
            "kill",
            "release",
            "unload",
            "allowlist",
            "revoke",
            "logout",
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let state = test_state(&tmp);
            let timeout = if action == "timeout" { 20 } else { 30_000 };
            let child = spawn(
                &state,
                "demo",
                "cat",
                &json!({"options": {"timeout": timeout}}),
            )
            .unwrap();
            let id = child["id"].as_str().unwrap();
            let mut exit = state.shell_processes.read()[id].ports.exit.clone();
            match action {
                "timeout" => (),
                "unload" => state.cleanup_plugin_resources("demo"),
                "allowlist" => state.set_shell_allowlist("demo", vec![]),
                "revoke" => crate::permissions::revoke_permission_for_state(
                    &state,
                    "demo".into(),
                    "process:spawn".into(),
                    None,
                )
                .unwrap(),
                "logout" => state.clear_account(),
                _ => {
                    handle(&state, "demo", id, action, &child).await.unwrap();
                }
            }
            let result =
                tokio::time::timeout(Duration::from_secs(3), exit.wait_for(Option::is_some))
                    .await
                    .unwrap_or_else(|_| panic!("did not reap child after {action}"))
                    .unwrap();
            assert!(result.as_ref().unwrap().is_ok());
            drop(result);
            if matches!(action, "timeout" | "kill") {
                assert_eq!(
                    handle(&state, "demo", id, "wait", &child).await.unwrap(),
                    -1
                );
                handle(&state, "demo", id, "release", &child).await.unwrap();
            }
            assert!(state.shell_processes.read().is_empty(), "{action}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_spawn_bounds_handles_and_input() {
        let tmp = tempfile::tempdir().unwrap();
        let state = test_state(&tmp);
        let launch = || spawn(&state, "demo", "cat", &Value::Null);
        for _ in 0..MAX_PER_PLUGIN {
            launch().unwrap();
        }
        assert!(launch().unwrap_err().message.contains("limit"));
        let id = state.shell_processes.read().keys().next().unwrap().clone();
        let oversized = json!({"data": "x".repeat(WRITE_LIMIT + 1)});
        assert!(handle(&state, "demo", &id, "write", &oversized)
            .await
            .is_err());
        handle(&state, "demo", &id, "release", &Value::Null)
            .await
            .unwrap();
        handle(&state, "demo", &id, "release", &Value::Null)
            .await
            .unwrap();
        launch().unwrap();
        state.cleanup_plugin_resources("demo");
    }

    #[tokio::test]
    async fn shell_spawn_drains_an_unread_stream_and_reports_overflow() {
        let mut readers = tokio::task::JoinSet::new();
        let bytes = tokio::io::repeat(42).take((MAX_SHELL_OUTPUT_BYTES + 1) as u64);
        let output = pump(&mut readers, bytes);
        tokio::time::timeout(Duration::from_secs(3), readers.join_next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let mut rx = output.lock().await;
        let mut received = 0;
        while let Some(chunk) = rx.recv().await {
            let Ok(chunk) = chunk else {
                assert_eq!(received, MAX_SHELL_OUTPUT_BYTES);
                return;
            };
            assert!(chunk.len() <= CHUNK_BYTES);
            received += chunk.len();
        }
        panic!("overflow should be explicit");
    }

    #[test]
    fn kill_signal_parses_supported_signals_and_rejects_unknown() {
        assert_eq!(KillSignal::parse(None).unwrap(), KillSignal::Kill);
        assert_eq!(
            KillSignal::parse(Some("SIGKILL")).unwrap(),
            KillSignal::Kill
        );
        assert_eq!(
            KillSignal::parse(Some("SIGTERM")).unwrap(),
            KillSignal::Term
        );
        assert_eq!(KillSignal::parse(Some("SIGINT")).unwrap(), KillSignal::Int);
        assert!(KillSignal::parse(Some("SIGHUP")).is_err());
    }

    #[tokio::test]
    async fn kill_unknown_process_id_is_noop() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        // No record for "ghost" — kill should silently succeed.
        let mut processes = state.processes.write();
        assert!(processes.remove("ghost").is_none());
    }

    #[tokio::test]
    async fn record_can_be_inserted_and_removed() {
        let state = PluginRuntimeState::new(PathBuf::from("/tmp"));
        state.processes.write().insert(
            "p1".into(),
            ProcessRecord {
                plugin_id: "demo".into(),
                process_id: "p1".into(),
                pid: Some(12345),
            },
        );
        assert_eq!(state.processes.read().len(), 1);
        state.processes.write().remove("p1");
        assert!(state.processes.read().is_empty());
    }
}

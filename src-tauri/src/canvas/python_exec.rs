//! Sandboxed Python execution for the Canvas code-execution panel.
//!
//! Spawns the system `python` (or `python3`) interpreter as a child
//! process, pipes the user code through stdin, and collects
//! capped stdout/stderr. Stop and timeout cover stdin delivery and wait.
//!
//! A run is addressable. `canvas_run_python` takes a `run_id` and registers
//! a cancellation signal before either backend starts or writes stdin.
//!
//! ADR-0028 (coverage extension): when the caller passes
//! `sandboxed = true` (driven by the renderer's Canvas sandbox toggle,
//! `AppSettings.canvasCodeSandboxEnabled`), the interpreter is executed
//! through the same confinement gates as `sandbox_bash`. Writes are
//! confined to a scratch tmp dir and the network is denied. Unavailable
//! backends fail closed.

use cognia_core::process_probe::background_command;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::oneshot;

use crate::sandbox::types::{NetworkPolicy, SandboxCommand, SandboxPolicy};

const DEFAULT_TIMEOUT_MS: u64 = 30_000;

/// Keep the id reserved through teardown. The first Stop takes the sender,
/// and the owner removes the entry even on errors or task cancellation.
type LiveRuns = Mutex<HashMap<String, Option<oneshot::Sender<()>>>>;

fn live_runs() -> &'static LiveRuns {
    static RUNS: OnceLock<LiveRuns> = OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct RegisteredRun<'a>(&'a str);

impl Drop for RegisteredRun<'_> {
    fn drop(&mut self) {
        if let Ok(mut runs) = live_runs().lock() {
            runs.remove(self.0);
        }
    }
}

fn register_run(id: &str, cancel: oneshot::Sender<()>) -> Result<RegisteredRun<'_>, String> {
    let mut runs = live_runs()
        .lock()
        .map_err(|_| "Python run registry unavailable")?;
    let std::collections::hash_map::Entry::Vacant(entry) = runs.entry(id.to_owned()) else {
        return Err("Python run id already active".into());
    };
    entry.insert(Some(cancel));
    Ok(RegisteredRun(id))
}

#[derive(Debug, Serialize, Clone)]
pub struct PythonExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
}

fn pick_python_binary() -> &'static str {
    if cfg!(target_os = "windows") {
        // On Windows the default install adds `python.exe`; `python3` is
        // typically only present when the launcher is missing.
        "python"
    } else {
        // macOS ships `python3` only; many Linux distros do too.
        "python3"
    }
}

/// Build the `(SandboxCommand, SandboxPolicy)` pair for a sandboxed Python
/// run. The owned code buffer becomes the interpreter's input.
///
/// The interpreter reads the user code from stdin (`python -`); writes are
/// confined to `scratch` (the OS temp dir, which the Linux backend further
/// overlays with a private tmpfs); the network is denied.
fn build_python_sandbox(
    bin: &str,
    code: String,
    scratch: PathBuf,
    timeout: Duration,
) -> (SandboxCommand, SandboxPolicy) {
    let command = SandboxCommand {
        argv: vec![bin.to_string(), "-".to_string()],
        cwd: scratch.clone(),
        env: BTreeMap::new(),
        stdin: Some(code.into_bytes()),
        timeout,
    };
    let policy = SandboxPolicy::Bash {
        writable: vec![scratch],
        readable: vec![],
        network: NetworkPolicy::Off,
        max_cpu_seconds: 0,
        max_memory_mb: 0,
        max_processes: crate::sandbox::policy::BASH_DEFAULT_MAX_PROCESSES,
    };
    (command, policy)
}

/// The renderer may retry an early Stop until registration. A second Stop
/// after a successful send, or a Stop after completion, returns false.
#[tauri::command]
pub async fn canvas_cancel_python(run_id: String) -> Result<bool, String> {
    // Signalling rather than killing here: the task that spawned the child owns
    // it, kills it and reaps it, so there is exactly one owner of the handle.
    // A send failure means the receiver is already gone, which is the same
    // answer as an unknown id.
    let sender = live_runs()
        .lock()
        .map_err(|_| "Python run registry unavailable")?
        .get_mut(&run_id)
        .and_then(Option::take);
    match sender {
        Some(cancel) => Ok(cancel.send(()).is_ok()),
        None => Ok(false),
    }
}

#[tauri::command]
pub async fn canvas_run_python(
    code: String,
    timeout_ms: Option<u64>,
    sandboxed: Option<bool>,
    run_id: Option<String>,
) -> Result<PythonExecResult, String> {
    if code.trim().is_empty() {
        return Err("code is empty".to_string());
    }
    let limit_ms = timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);

    let (sender, receiver) = oneshot::channel();
    let _registration = run_id
        .as_deref()
        .map(|id| register_run(id, sender))
        .transpose()?;
    let cancel = run_id.is_some().then_some(receiver);
    let start = Instant::now();
    let limit = Duration::from_millis(limit_ms);
    let bin = pick_python_binary();

    // Both branches return only after the child has been reaped. The
    // confined path always uses the full dispatcher and fails closed.
    let mut result = if sandboxed.unwrap_or(false) {
        let (command, policy) = build_python_sandbox(bin, code, std::env::temp_dir(), limit);
        crate::sandbox::run_confined_cancellable(command, policy, cancel).await
    } else {
        let mut command = Command::from(background_command(bin));
        command.arg("-");
        crate::sandbox::proc_group::apply_process_group(&mut command);
        // The bare interpreter historically treats zero as an immediate
        // deadline. The sandbox API reserves zero for an unlimited run.
        crate::sandbox::capture_process_group(
            &mut command,
            Some(code.as_bytes()),
            limit.max(Duration::from_nanos(1)),
            cancel,
        )
        .await
    }
    .map_err(|err| err.to_string())?;
    if result.timed_out {
        if !result.stderr.is_empty() {
            result.stderr.push('\n');
        }
        result
            .stderr
            .push_str(&format!("timeout: execution exceeded {limit_ms}ms"));
    }
    Ok(PythonExecResult {
        stdout: result.stdout,
        stderr: result.stderr,
        exit_code: if result.timed_out {
            124
        } else {
            result.exit_code
        },
        duration_ms: start.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn python_available() -> bool {
        Command::new(pick_python_binary())
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[tokio::test]
    async fn rejects_empty_input() {
        let res = canvas_run_python("   ".into(), Some(5_000), None, None).await;
        assert!(res.is_err());
    }

    #[test]
    fn build_python_sandbox_pipes_code_via_stdin_and_denies_network() {
        let (cmd, policy) = build_python_sandbox(
            "python3",
            "print('hi')".into(),
            PathBuf::from("/scratch"),
            Duration::from_secs(30),
        );
        assert_eq!(cmd.argv, vec!["python3".to_string(), "-".to_string()]);
        assert_eq!(cmd.cwd, PathBuf::from("/scratch"));
        assert_eq!(cmd.stdin.as_deref(), Some(b"print('hi')".as_slice()));
        match policy {
            SandboxPolicy::Bash {
                writable, network, ..
            } => {
                assert_eq!(writable, vec![PathBuf::from("/scratch")]);
                assert_eq!(network, NetworkPolicy::Off);
            }
            _ => panic!("expected Bash policy"),
        }
    }

    #[tokio::test]
    async fn sandboxed_request_rejects_empty_input_too() {
        let res = canvas_run_python("   ".into(), Some(5_000), Some(true), None).await;
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn timeout_returns_124() {
        if !python_available().await {
            eprintln!("python not available; skipping");
            return;
        }
        let res = canvas_run_python("import time\ntime.sleep(5)".into(), Some(150), None, None)
            .await
            .expect("python ran");
        assert_eq!(res.exit_code, 124);
    }

    #[tokio::test]
    async fn cancelling_an_unknown_run_is_not_an_error() {
        // "Already finished" and "never existed" are the same answer to the
        // question Stop is asking, so neither is a failure.
        assert!(!canvas_cancel_python("no-such-run".into()).await.unwrap());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn confined_stop_reaps_python_and_its_writer_before_returning() {
        if !python_available().await {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let code = format!(
            "import os,time\nprint('started',flush=True)\nif os.fork()==0:\n with open({ready:?},'w') as f: print(os.getppid(),os.getpid(),file=f)\ntime.sleep(4)"
        );
        let id = "confined-writer".to_string();
        let running = tokio::spawn(canvas_run_python(
            code,
            Some(10_000),
            Some(true),
            Some(id.clone()),
        ));
        let pids = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Ok(value) = std::fs::read_to_string(&ready) {
                    if value.ends_with('\n') {
                        break value;
                    }
                }
                assert!(!running.is_finished(), "writer did not start");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("writer started");
        let accepted = canvas_cancel_python(id.clone()).await.unwrap();
        assert!(!canvas_cancel_python(id.clone()).await.unwrap());
        let result = running.await.unwrap().unwrap();
        assert!(accepted);
        assert_eq!(result.exit_code, 130);
        assert!(result.stdout.contains("started"));
        assert!(!live_runs().lock().unwrap().contains_key(&id));
        for pid in pids.split_whitespace() {
            // SAFETY: signal zero only probes the PIDs written by this test.
            assert_eq!(unsafe { libc::kill(pid.parse().unwrap(), 0) }, -1);
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn confined_timeout_returns_124_and_unregisters() {
        if !python_available().await {
            return;
        }
        let id = "confined-timeout".to_string();
        let result = canvas_run_python(
            "import time; time.sleep(5)".into(),
            Some(150),
            Some(true),
            Some(id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(result.exit_code, 124);
        assert!(result.stderr.contains("150ms"));
        assert!(!live_runs().lock().unwrap().contains_key(&id));
    }

    #[tokio::test]
    async fn duplicate_id_cannot_replace_an_active_run() {
        if !python_available().await {
            return;
        }
        let id = "duplicate-id".to_string();
        let first = tokio::spawn(canvas_run_python(
            "import time; time.sleep(2)".into(),
            Some(5000),
            None,
            Some(id.clone()),
        ));
        while !live_runs().lock().unwrap().contains_key(&id) {
            assert!(!first.is_finished());
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let second = canvas_run_python("pass".into(), None, None, Some(id.clone())).await;
        let cancelled = canvas_cancel_python(id).await.unwrap();
        assert_eq!(first.await.unwrap().unwrap().exit_code, 130);
        assert!(second.is_err());
        assert!(cancelled);
    }

    #[tokio::test]
    async fn cancel_kills_the_interpreter_instead_of_detaching_the_ui() {
        if !python_available().await {
            eprintln!("python not available; skipping");
            return;
        }
        let run_id = "cancel-test-1".to_string();
        let handle = tokio::spawn(canvas_run_python(
            "import time\ntime.sleep(30)".into(),
            // A timeout far past the cancel, so a pass cannot come from the
            // deadline expiring instead of the kill landing.
            Some(30_000),
            None,
            Some(run_id.clone()),
        ));

        // Wait for the run to register rather than sleeping a fixed amount.
        for _ in 0..200 {
            if live_runs()
                .lock()
                .map(|r| r.contains_key(&run_id))
                .unwrap_or(false)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(canvas_cancel_python(run_id.clone()).await.unwrap());

        let result = tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("the run returned promptly rather than waiting out its timeout")
            .expect("task joined")
            .expect("python ran");
        assert_eq!(result.exit_code, 130);
        assert!(result.duration_ms < 25_000);
        // The id is not cancellable twice.
        assert!(!canvas_cancel_python(run_id).await.unwrap());
    }

    #[tokio::test]
    async fn a_completed_run_stops_being_cancellable() {
        if !python_available().await {
            eprintln!("python not available; skipping");
            return;
        }
        let run_id = "cancel-test-2".to_string();
        let result = canvas_run_python(
            "print('done')".into(),
            Some(10_000),
            None,
            Some(run_id.clone()),
        )
        .await
        .expect("python ran");
        assert_eq!(result.exit_code, 0);
        assert!(result.stdout.contains("done"));
        // Leaving the entry would leak a sender per run and let a later Stop
        // answer `true` for a run that is long gone.
        assert!(!canvas_cancel_python(run_id).await.unwrap());
    }

    #[tokio::test]
    async fn collects_output_larger_than_the_pipe_buffer() {
        if !python_available().await {
            eprintln!("python not available; skipping");
            return;
        }
        // Waiting on exit before draining the pipes deadlocks here, which is
        // exactly the case cancellation exists for.
        let result = canvas_run_python(
            "print('x' * 300000)".into(),
            Some(20_000),
            None,
            Some("big-output".into()),
        )
        .await
        .expect("python ran");
        assert_eq!(result.exit_code, 0);
        assert!(result.stdout.len() >= 300_000);
    }
}

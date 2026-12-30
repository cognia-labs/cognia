//! One-shot command execution for the Companion API (`terminal_exec`).
//!
//! Distinct from the streaming PTY in [`super::commands`]: the live terminal
//! stays on `/ws/terminal`, while this runs a single command to completion
//! and returns the captured output as one request/response RPC. This is the
//! shape a remote client needs for "run X and show me the result" without
//! managing a long-lived session.
//!
//! The child inherits the desktop process environment (so the user's `PATH`
//! and shell tooling are available) and applies any caller-supplied `env`
//! overrides on top. Execution is bounded by `timeout_ms`; on timeout the
//! child is killed (`kill_on_drop`) and `timed_out` is set.

use std::collections::HashMap;
use std::process::Stdio;
use std::time::Duration;

use cognia_exec_sandbox::proc_group::{apply_process_group, kill_process_group};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::oneshot;
use tokio::time::Instant;

/// Default wall-clock budget for a one-shot exec when the caller omits one.
const DEFAULT_TIMEOUT_MS: u64 = 120_000;
/// Hard ceiling so a remote caller cannot pin a worker indefinitely.
const MAX_TIMEOUT_MS: u64 = 600_000;
/// The renderer displays at most 64 KiB from each stream. Capture one extra
/// byte so older clients can detect truncation without changing the wire
/// response shape.
const CAPTURE_OUTPUT_BYTES: usize = 64 * 1024 + 1;

/// Result of a one-shot command execution.
#[derive(Debug, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct TerminalExecResult {
    pub stdout: String,
    pub stderr: String,
    /// Process exit code, or `None` when the process was terminated by a signal
    /// or killed on timeout.
    pub exit_code: Option<i32>,
    pub timed_out: bool,
}

pub enum CaptureScope {
    Terminal,
    Isolated {
        capture_bytes: usize,
        cancel: Option<oneshot::Receiver<()>>,
    },
}

struct CaptureGroup(Option<u32>);

impl Drop for CaptureGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            kill_process_group(Some(pid));
        }
    }
}

enum CaptureProcess {
    Native(Box<tokio::process::Child>, CaptureGroup),
    #[cfg(windows)]
    Windows(cognia_exec_sandbox::proc_group::windows_job::WindowsJobChild),
}

struct CaptureChild {
    process: CaptureProcess,
    stdin: Option<ChildStdin>,
    stdout: ChildStdout,
    stderr: ChildStderr,
}

impl CaptureChild {
    fn spawn(mut cmd: Command, isolated: bool, _pipe_stdin: bool) -> Result<Self, String> {
        #[cfg(windows)]
        if isolated {
            return Self::spawn_job(cmd.as_std(), _pipe_stdin);
        }
        let mut child = cmd.spawn().map_err(|error| error.to_string())?;
        let group = CaptureGroup(if isolated { child.id() } else { None });
        Ok(Self {
            stdin: child.stdin.take(),
            stdout: child.stdout.take().ok_or("stdout pipe unavailable")?,
            stderr: child.stderr.take().ok_or("stderr pipe unavailable")?,
            process: CaptureProcess::Native(Box::new(child), group),
        })
    }

    #[cfg(windows)]
    fn spawn_job(cmd: &std::process::Command, pipe_stdin: bool) -> Result<Self, String> {
        use cognia_exec_sandbox::proc_group::windows_job::WindowsJobChild;
        use std::os::windows::io::OwnedHandle;

        let mut job = WindowsJobChild::spawn_program(
            &cmd.get_program().to_string_lossy(),
            &cmd.get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            cmd.get_current_dir(),
            &cmd.get_envs()
                .filter_map(|(key, value)| {
                    Some((
                        key.to_string_lossy().into_owned(),
                        value?.to_string_lossy().into_owned(),
                    ))
                })
                .collect(),
            pipe_stdin,
        )?;
        let stdin = job
            .stdin
            .take()
            .map(|file| ChildStdin::from_std(OwnedHandle::from(file).into()))
            .transpose()
            .map_err(|err| err.to_string())?;
        let stdout = job.stdout.take().ok_or("stdout pipe unavailable")?;
        let stderr = job.stderr.take().ok_or("stderr pipe unavailable")?;
        Ok(Self {
            process: CaptureProcess::Windows(job),
            stdin,
            stdout: ChildStdout::from_std(OwnedHandle::from(stdout).into())
                .map_err(|err| err.to_string())?,
            stderr: ChildStderr::from_std(OwnedHandle::from(stderr).into())
                .map_err(|err| err.to_string())?,
        })
    }
}

impl CaptureProcess {
    async fn wait(&mut self) -> Result<Option<i32>, String> {
        match self {
            Self::Native(child, _) => child
                .wait()
                .await
                .map(|status| status.code())
                .map_err(|err| err.to_string()),
            #[cfg(windows)]
            Self::Windows(job) => loop {
                if let Some(code) = job.wait_slice(Duration::ZERO)? {
                    return Ok(Some(code));
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            },
        }
    }

    async fn finish(self, stopped: bool) -> Result<Option<i32>, String> {
        match self {
            Self::Native(mut child, mut group) => {
                let code = if stopped {
                    if let Some(pid) = group.0 {
                        kill_process_group(Some(pid));
                    }
                    let _ = child.start_kill();
                    child.wait().await.map_err(|err| err.to_string())?.code()
                } else {
                    None
                };
                #[cfg(unix)]
                cognia_exec_sandbox::proc_group::kill_process_group_and_wait(
                    group.0,
                    Duration::from_secs(2),
                )
                .await?;
                group.0 = None;
                Ok(code)
            }
            #[cfg(windows)]
            Self::Windows(job) => {
                if !job
                    .terminate_tree_and_wait_async(Duration::from_secs(2))
                    .await?
                {
                    return Err("Windows job stop is unproven".into());
                }
                Ok(None)
            }
        }
    }
}

enum CaptureStop {
    Cancelled,
    Deadline,
    OutputLimit,
    Io(String),
}

async fn write_stdin(
    mut writer: impl tokio::io::AsyncWrite + Unpin,
    data: &[u8],
) -> std::io::Result<()> {
    writer.write_all(data).await?;
    writer.flush().await
}

async fn read_capped<R: AsyncRead + Unpin>(
    mut reader: R,
    stream: &'static str,
    output: &mut Vec<u8>,
    capture_bytes: usize,
) -> Result<(), CaptureStop> {
    let mut chunk = [0_u8; 8 * 1024];
    loop {
        let read = reader
            .read(&mut chunk)
            .await
            .map_err(|error| CaptureStop::Io(format!("read {stream}: {error}")))?;
        if read == 0 {
            return Ok(());
        }
        let remaining = capture_bytes - output.len();
        output.extend_from_slice(&chunk[..read.min(remaining)]);
        if output.len() == capture_bytes {
            return Err(CaptureStop::OutputLimit);
        }
    }
}

/// Wrap a full shell command line in the platform shell so `terminal_exec`
/// can run history-style lines (pipes, `&&`, redirects) that a direct exec
/// can't. `cmd.exe /C` on Windows, `/bin/sh -c` elsewhere — the lowest common
/// denominator that exists on every host, deliberately NOT the user's
/// configured default shell (a one-shot capture has no PTY/profile needs).
pub fn shell_wrap(line: &str) -> (String, Vec<String>) {
    #[cfg(target_os = "windows")]
    {
        (
            "cmd.exe".to_string(),
            vec!["/C".to_string(), line.to_string()],
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        (
            "/bin/sh".to_string(),
            vec!["-c".to_string(), line.to_string()],
        )
    }
}

/// Run `command` with `args` to completion, capturing stdout/stderr.
///
/// `cwd` sets the working directory; `env` entries are layered onto the
/// inherited environment; `timeout_ms` bounds the run (clamped to
/// [`MAX_TIMEOUT_MS`]); `stdin_data`, when set, is piped into the child's
/// stdin and closed on completion. Spawn and I/O errors fail the request.
/// A non-zero exit returns the captured streams and `exit_code`.
pub async fn terminal_exec_inner(
    cwd: Option<String>,
    command: String,
    args: Vec<String>,
    env: Option<HashMap<String, String>>,
    timeout_ms: Option<u64>,
    stdin_data: Option<String>,
) -> Result<TerminalExecResult, String> {
    terminal_exec_with_capture_limit(
        cwd,
        command,
        args,
        env,
        timeout_ms,
        stdin_data,
        CaptureScope::Terminal,
    )
    .await
    .map(|capture| capture.result)
}

pub struct CommandCapture {
    pub result: TerminalExecResult,
    pub stopped_for_output_limit: bool,
}

impl CommandCapture {
    fn timed_out(budget: Duration) -> Self {
        Self {
            result: TerminalExecResult {
                stdout: String::new(),
                stderr: format!("command timed out after {}ms", budget.as_millis()),
                exit_code: None,
                timed_out: true,
            },
            stopped_for_output_limit: false,
        }
    }
}

/// Capture up to `capture_bytes` per stream, including any overflow sentinel.
pub async fn terminal_exec_with_capture_limit(
    cwd: Option<String>,
    command: String,
    args: Vec<String>,
    env: Option<HashMap<String, String>>,
    timeout_ms: Option<u64>,
    stdin_data: Option<String>,
    scope: CaptureScope,
) -> Result<CommandCapture, String> {
    if command.trim().is_empty() {
        return Err("terminal_exec.command must not be empty".to_string());
    }

    let _perf = cognia_instrument::guard("terminal.exec");
    let budget =
        Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).min(MAX_TIMEOUT_MS));
    let deadline = Instant::now() + budget;

    let mut cmd = Command::new(&command);
    let (capture_bytes, isolated, cancel) = match scope {
        CaptureScope::Terminal => (CAPTURE_OUTPUT_BYTES, false, None),
        CaptureScope::Isolated {
            capture_bytes,
            cancel,
        } => {
            apply_process_group(&mut cmd);
            (capture_bytes, true, cancel)
        }
    };
    let cancelled = async {
        match cancel {
            Some(stop) => {
                let _ = stop.await;
            }
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(cancelled);
    cmd.args(&args)
        .stdin(if stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    // No console flash in release builds (same flag every other spawn in the
    // codebase applies — sidecar, python host, hooks).
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    if let Some(dir) = cwd.as_ref() {
        cmd.current_dir(dir);
    }
    if let Some(overrides) = env {
        for (k, v) in overrides {
            cmd.env(k, v);
        }
    }

    let workspace_cwd = cwd
        .as_deref()
        .map(std::path::PathBuf::from)
        .map(Ok)
        .unwrap_or_else(std::env::current_dir)
        .map_err(|reason| format!("terminal workspace cwd: {reason}"))?;
    let workspace_env = cognia_core::workspace_env::resolve_workspace_env_async(
        cognia_core::workspace_env::WorkspaceEnvQuery {
            cwd: workspace_cwd,
            workspace_id: None,
            namespace: cognia_core::workspace_env::HOST_LOOPBACK_NAMESPACE.into(),
        },
    );
    let env = tokio::select! {
        biased;
        _ = &mut cancelled => return Err("command cancelled".into()),
        _ = tokio::time::sleep_until(deadline), if isolated => return Ok(CommandCapture::timed_out(budget)),
        env = workspace_env => env.map_err(|reason| format!("terminal workspace environment: {reason}"))?,
    };
    if let Some(env) = env {
        cmd.envs(env);
    }
    if isolated && Instant::now() >= deadline {
        return Ok(CommandCapture::timed_out(budget));
    }

    let CaptureChild {
        process: mut child,
        stdin,
        stdout,
        stderr,
    } = CaptureChild::spawn(cmd, isolated, stdin_data.is_some())
        .map_err(|e| format!("spawn '{command}': {e}"))?;
    let mut output = Vec::with_capacity(capture_bytes.min(8 * 1024));
    let mut errors = Vec::with_capacity(capture_bytes.min(8 * 1024));
    let input = async {
        if let (Some(writer), Some(data)) = (stdin, stdin_data) {
            write_stdin(writer, data.as_bytes())
                .await
                .map_err(|e| CaptureStop::Io(format!("stdin write '{command}': {e}")))?;
        }
        Ok(())
    };
    let exchange = async {
        tokio::try_join!(
            async {
                child
                    .wait()
                    .await
                    .map_err(|e| CaptureStop::Io(format!("exec '{command}': {e}")))
            },
            input,
            read_capped(stdout, "stdout", &mut output, capture_bytes),
            read_capped(stderr, "stderr", &mut errors, capture_bytes),
        )
    };

    let deadline = if isolated {
        deadline
    } else {
        Instant::now() + budget
    };
    let outcome = tokio::select! {
        biased;
        _ = &mut cancelled => Err(CaptureStop::Cancelled),
        _ = tokio::time::sleep_until(deadline) => Err(CaptureStop::Deadline),
        result = exchange => result,
    };
    let (code, stop) = match outcome {
        Ok((code, (), (), ())) => (code, None),
        Err(reason) => (None, Some(reason)),
    };
    let stopped_code = child
        .finish(stop.is_some())
        .await
        .map_err(|e| format!("stop '{command}': {e}"))?;
    let stopped_for_output_limit = match stop {
        None => false,
        Some(CaptureStop::OutputLimit) => true,
        Some(CaptureStop::Io(error)) => return Err(error),
        Some(CaptureStop::Cancelled) => return Err("command cancelled".into()),
        Some(CaptureStop::Deadline) => return Ok(CommandCapture::timed_out(budget)),
    };
    Ok(CommandCapture {
        result: TerminalExecResult {
            stdout: String::from_utf8_lossy(&output).into_owned(),
            stderr: String::from_utf8_lossy(&errors).into_owned(),
            exit_code: code.or(stopped_code),
            timed_out: false,
        },
        stopped_for_output_limit,
    })
}

/// Tauri command wrapper so the desktop shell can drive one-shot exec through
/// the same `transport.call("terminal_exec", …)` client path the mobile client
/// uses (the Companion dispatch arm calls [`terminal_exec_inner`] directly).
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn terminal_exec(
    cwd: Option<String>,
    command: String,
    args: Option<Vec<String>>,
    env: Option<HashMap<String, String>>,
    timeout_ms: Option<u64>,
    shell: Option<bool>,
) -> Result<TerminalExecResult, String> {
    let args = args.unwrap_or_default();
    let (command, args) = resolve_shell_mode(command, args, shell.unwrap_or(false))?;
    terminal_exec_inner(cwd, command, args, env, timeout_ms, None).await
}

/// Apply the optional `shell` mode shared by the Tauri command and the
/// Companion RPC arm: when set, `command` is a complete shell line and `args`
/// must be empty (rejecting, rather than silently dropping or naively
/// re-quoting, whatever the caller passed).
pub fn resolve_shell_mode(
    command: String,
    args: Vec<String>,
    shell: bool,
) -> Result<(String, Vec<String>), String> {
    if !shell {
        return Ok((command, args));
    }
    if !args.is_empty() {
        return Err("terminal_exec.args must be empty when shell=true".to_string());
    }
    Ok(shell_wrap(&command))
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[tokio::test]
    async fn workspace_env_is_final_and_failure_refuses_exec() {
        for kind in ["some", "none", "error"] {
            let cwd = crate::workspace_env_fixture(kind);
            let result = terminal_exec_inner(
                Some(cwd.path().to_string_lossy().into_owned()),
                "/usr/bin/env".into(),
                vec![],
                Some(HashMap::from([("PORT".into(), "user-port".into())])),
                None,
                None,
            )
            .await;
            if kind == "error" {
                assert!(result.unwrap_err().contains("fixture port range exhausted"));
            } else {
                let result = result.unwrap();
                assert_eq!(result.exit_code, Some(0));
                if kind == "some" {
                    for line in ["PORT=41000", "COGNIA_PORT=41000", "COGNIA_PORT_COUNT=10"] {
                        assert!(
                            result.stdout.lines().any(|actual| actual == line),
                            "missing trusted port entry {line}"
                        );
                    }
                    assert!(!result.stdout.contains("user-port"));
                } else {
                    assert!(result.stdout.contains("PORT=user-port"));
                    assert!(!result.stdout.contains("COGNIA_PORT="));
                }
            }
        }
    }

    use super::*;

    fn echo() -> (String, Vec<String>) {
        if cfg!(windows) {
            ("cmd".to_string(), vec!["/C".into(), "echo hello".into()])
        } else {
            ("echo".to_string(), vec!["hello".into()])
        }
    }

    #[tokio::test]
    async fn scoped_deadline_covers_a_blocked_workspace_provider_without_late_spawn() {
        const CHILD: &str = "COGNIA_TEST_SCOPED_WORKSPACE_CHILD";
        const TEST: &str =
            "exec::tests::scoped_deadline_covers_a_blocked_workspace_provider_without_late_spawn";
        if std::env::var_os(CHILD).is_some() {
            std::fs::write("spawned", b"yes").unwrap();
            return;
        }
        let cwd = crate::workspace_env_fixture("blocked");
        let (entered, started) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let (finished, resolved) = oneshot::channel();
        *crate::BLOCK_WORKSPACE_ENV.lock().unwrap() = Some(Box::new(move || {
            entered.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(4)).unwrap();
            finished.send(()).unwrap();
        }));
        let mut task = tokio::spawn(terminal_exec_with_capture_limit(
            Some(cwd.path().to_string_lossy().into_owned()),
            std::env::current_exe()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            vec!["--exact".into(), TEST.into()],
            Some(HashMap::from([(CHILD.into(), "1".into())])),
            Some(100),
            None,
            CaptureScope::Isolated {
                capture_bytes: 1024,
                cancel: None,
            },
        ));
        tokio::time::timeout(Duration::from_secs(2), started)
            .await
            .unwrap()
            .unwrap();
        let result = tokio::time::timeout(Duration::from_millis(750), &mut task).await;
        release.send(()).unwrap();
        resolved.await.unwrap();
        let capture = match result {
            Ok(completed) => completed.unwrap().unwrap(),
            Err(_) => {
                task.await.unwrap().unwrap();
                assert!(!cwd.path().join("spawned").exists(), "spawn after deadline");
                panic!("the workspace provider outlived the caller's budget");
            }
        };
        assert!(capture.result.timed_out);
        assert_eq!(capture.result.exit_code, None);
        assert!(!capture.stopped_for_output_limit);
        assert!(!cwd.path().join("spawned").exists());
    }

    #[tokio::test]
    async fn runs_a_command_and_captures_stdout() {
        let (cmd, args) = echo();
        let res = terminal_exec_inner(None, cmd, args, None, None, None)
            .await
            .expect("exec ok");
        assert!(res.stdout.contains("hello"));
        assert_eq!(res.exit_code, Some(0));
        assert!(!res.timed_out);
    }

    #[tokio::test]
    async fn empty_command_is_rejected() {
        let err = terminal_exec_inner(None, "  ".to_string(), vec![], None, None, None)
            .await
            .unwrap_err();
        assert!(err.contains("must not be empty"));
    }

    #[tokio::test]
    async fn missing_binary_surfaces_a_spawn_error() {
        let err = terminal_exec_inner(
            None,
            "definitely_not_a_real_binary_xyz".to_string(),
            vec![],
            None,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert!(err.contains("spawn"));
    }

    #[tokio::test]
    async fn applies_env_overrides() {
        // `env` prints the environment on unix; on windows use `cmd /C set`.
        let (cmd, args) = if cfg!(windows) {
            (
                "cmd".to_string(),
                vec!["/C".into(), "echo %COGNIA_EXEC_TEST%".into()],
            )
        } else {
            ("printenv".to_string(), vec!["COGNIA_EXEC_TEST".into()])
        };
        let mut env = HashMap::new();
        env.insert("COGNIA_EXEC_TEST".to_string(), "marker42".to_string());
        let res = terminal_exec_inner(None, cmd, args, Some(env), None, None)
            .await
            .expect("exec ok");
        assert!(res.stdout.contains("marker42"));
    }

    #[test]
    fn shell_wrap_targets_the_platform_shell() {
        let (cmd, args) = shell_wrap("echo hi && echo bye");
        if cfg!(windows) {
            assert_eq!(cmd, "cmd.exe");
            assert_eq!(
                args,
                vec!["/C".to_string(), "echo hi && echo bye".to_string()]
            );
        } else {
            assert_eq!(cmd, "/bin/sh");
            assert_eq!(
                args,
                vec!["-c".to_string(), "echo hi && echo bye".to_string()]
            );
        }
    }

    #[test]
    fn resolve_shell_mode_passes_through_and_rejects_args_with_shell() {
        let (cmd, args) =
            resolve_shell_mode("git".to_string(), vec!["status".to_string()], false).unwrap();
        assert_eq!(cmd, "git");
        assert_eq!(args, vec!["status".to_string()]);

        let err =
            resolve_shell_mode("git status".to_string(), vec!["-v".to_string()], true).unwrap_err();
        assert!(err.contains("args must be empty"));

        let (cmd, args) = resolve_shell_mode("git status".to_string(), vec![], true).unwrap();
        assert!(args.iter().any(|a| a == "git status"));
        assert!(cmd == "cmd.exe" || cmd == "/bin/sh");
    }

    #[tokio::test]
    async fn shell_mode_runs_a_full_command_line() {
        let (cmd, args) =
            resolve_shell_mode("echo shell-mode-ok".to_string(), vec![], true).expect("resolve");
        let res = terminal_exec_inner(None, cmd, args, None, None, None)
            .await
            .expect("exec ok");
        assert!(res.stdout.contains("shell-mode-ok"));
        assert_eq!(res.exit_code, Some(0));
    }

    #[tokio::test]
    async fn pipes_stdin_data_into_the_child() {
        // `more` (Windows) / `cat` (Unix) echo stdin to stdout.
        let (cmd, args) = if cfg!(windows) {
            ("cmd".to_string(), vec!["/C".into(), "more".into()])
        } else {
            ("cat".to_string(), vec![])
        };
        let res = terminal_exec_inner(None, cmd, args, None, None, Some("ping-pong\n".into()))
            .await
            .expect("exec ok");
        assert!(res.stdout.contains("ping-pong"));
        assert_eq!(res.exit_code, Some(0));
    }

    #[tokio::test]
    async fn buffered_stdin_reports_a_closed_pipe_on_the_last_write() {
        let (writer, reader) = tokio::io::duplex(32);
        drop(reader);
        let error = write_stdin(tokio::io::BufWriter::new(writer), b"one write")
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe);
    }

    #[tokio::test]
    async fn isolated_capture_rejects_an_early_stdin_close_even_on_exit_zero() {
        let result = terminal_exec_with_capture_limit(
            None,
            std::env::current_exe()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            vec![
                "--list".into(),
                "--exact".into(),
                "exec::tests::runs_a_command_and_captures_stdout".into(),
            ],
            None,
            Some(5_000),
            Some("x".repeat(1024 * 1024)),
            CaptureScope::Isolated {
                capture_bytes: 1024,
                cancel: None,
            },
        )
        .await;
        assert!(matches!(result, Err(error) if error.contains("stdin write")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pipe_exchange_reads_while_writing_large_input() {
        let input = "abc".repeat(200_000);
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            terminal_exec_with_capture_limit(
                None,
                "cat".into(),
                vec![],
                None,
                Some(2_000),
                Some(input.clone()),
                CaptureScope::Isolated {
                    capture_bytes: input.len() + 1,
                    cancel: None,
                },
            ),
        )
        .await
        .expect("both pipes must make progress")
        .expect("capture");
        assert!(!result.result.timed_out);
        assert!(!result.stopped_for_output_limit);
        assert_eq!(result.result.stdout.len(), input.len());
        assert!(result.result.stdout == input);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pipe_exchange_deadline_covers_blocked_input_and_inherited_output() {
        for (line, input) in [
            ("exec sleep 1", Some("a".repeat(1_000_000))),
            ("sleep 1 & exit 0", None),
        ] {
            let (cmd, args) = shell_wrap(line);
            let result = tokio::time::timeout(
                Duration::from_millis(750),
                terminal_exec_inner(None, cmd, args, None, Some(100), input),
            )
            .await
            .expect("the command deadline must include all pipe I/O")
            .expect("deadline result");
            assert!(result.timed_out);
            assert_eq!(result.exit_code, None);
        }
    }

    #[test]
    fn scoped_capture_releases_descendants_after_timeout_or_cancellation() {
        const SOCKET: &str = "COGNIA_CLI_TEST_SOCKET";
        const DESCENDANT: &str = "COGNIA_CLI_TEST_DESCENDANT";
        const TEST: &str =
            "exec::tests::scoped_capture_releases_descendants_after_timeout_or_cancellation";
        let executable = std::env::current_exe().unwrap();
        if let Ok(socket) = std::env::var(SOCKET) {
            if std::env::var_os(DESCENDANT).is_some() {
                let _peer = std::net::TcpStream::connect(socket).unwrap();
                std::thread::sleep(Duration::from_secs(6));
            } else {
                let mut child = std::process::Command::new(executable)
                    .args(["--exact", TEST])
                    .env(DESCENDANT, "1")
                    .spawn()
                    .unwrap();
                assert!(child.try_wait().unwrap().is_none());
            }
            return;
        }

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(2)
            .build()
            .unwrap();
        runtime.block_on(async {
            for stop in ["deadline", "abort", "cancel"] {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let (cancel, cancelled) = oneshot::channel();
                let job = tokio::spawn(terminal_exec_with_capture_limit(
                    None,
                    executable.to_string_lossy().into_owned(),
                    vec!["--exact".into(), TEST.into()],
                    Some(HashMap::from([(
                        SOCKET.into(),
                        listener.local_addr().unwrap().to_string(),
                    )])),
                    Some(if stop == "deadline" { 800 } else { 5_000 }),
                    None,
                    CaptureScope::Isolated {
                        capture_bytes: 1024,
                        cancel: Some(cancelled),
                    },
                ));
                let (mut peer, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
                    .await
                    .expect("fixture descendant must connect")
                    .unwrap();
                tokio::time::timeout(Duration::from_secs(3), async {
                    match stop {
                        "abort" => {
                            job.abort();
                            assert!(job.await.is_err_and(|err| err.is_cancelled()));
                        }
                        "cancel" => {
                            cancel.send(()).unwrap();
                            assert_eq!(
                                job.await.unwrap().err().as_deref(),
                                Some("command cancelled")
                            );
                        }
                        _ => assert!(job.await.unwrap().unwrap().result.timed_out),
                    }
                })
                .await
                .expect("pipe readers must not block process termination");
                assert_descendant_stopped(&mut peer).await;
            }
        });
    }

    async fn assert_descendant_stopped(peer: &mut tokio::net::TcpStream) {
        let eof = tokio::time::timeout(Duration::from_millis(750), peer.read(&mut [0]))
            .await
            .expect("descendant survived the end of the capture");
        #[cfg(windows)]
        if matches!(&eof, Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset) {
            return;
        }
        assert_eq!(eof.unwrap(), 0);
    }

    #[tokio::test]
    async fn isolated_argv_capture_owns_detached_stdio_children_after_the_leader_exits() {
        use std::io::{Read, Write};
        const FIXTURE: &str = "COGNIA_CLI_JOB_TEST";
        const TEST: &str = "exec::tests::isolated_argv_capture_owns_detached_stdio_children_after_the_leader_exits";
        let exe = std::env::current_exe().unwrap();
        let args = ["", "🌻 a b", "x&y|z", "%PATH%", r#"a\"b"#, r"C:\space dir\"];
        if let Ok(socket) = std::env::var(FIXTURE) {
            if let Some(address) = socket.strip_prefix("child:") {
                let mut socket = std::net::TcpStream::connect(address).unwrap();
                socket.read_exact(&mut [0]).unwrap();
                std::io::stdout().write_all(b"ready").unwrap();
                std::io::stdout().flush().unwrap();
                std::thread::sleep(Duration::from_secs(8));
                return;
            }
            let actual: Vec<_> = std::env::args().collect();
            assert!(actual.ends_with(&args.map(String::from)));
            let mut input = String::new();
            std::io::stdin().read_to_string(&mut input).unwrap();
            assert_eq!(input, "hello ✨");
            let mut child = std::process::Command::new(exe)
                .args(["--exact", TEST, "--nocapture"])
                .env(FIXTURE, format!("child:{socket}"))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let mut signal = Vec::new();
            let mut pipe = child.stdout.take().unwrap();
            while !signal.ends_with(b"ready") {
                let mut byte = [0];
                pipe.read_exact(&mut byte).unwrap();
                signal.push(byte[0]);
            }
            assert!(child.try_wait().unwrap().is_none());
            println!("argv and input received");
            return;
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let execution = terminal_exec_with_capture_limit(
            None,
            exe.to_string_lossy().into_owned(),
            ["--exact", TEST, "--nocapture"]
                .into_iter()
                .chain(args)
                .map(str::to_owned)
                .collect(),
            Some(HashMap::from([(
                FIXTURE.into(),
                listener.local_addr().unwrap().to_string(),
            )])),
            Some(5_000),
            Some("hello ✨".to_string()),
            CaptureScope::Isolated {
                capture_bytes: 8_192,
                cancel: None,
            },
        );
        let acknowledge = async {
            let (mut peer, _) = listener.accept().await.unwrap();
            peer.write_all(b"!").await.unwrap();
            peer
        };
        let (result, peer) = tokio::join!(
            execution,
            tokio::time::timeout(Duration::from_secs(5), acknowledge)
        );
        let result = result.unwrap().result;
        assert_eq!(result.exit_code, Some(0), "{}", result.stderr);
        assert!(result.stdout.contains("argv and input received"));
        assert_descendant_stopped(&mut peer.unwrap()).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn custom_capture_detects_a_stop_without_discarding_the_prefix() {
        let captured = terminal_exec_with_capture_limit(
            None,
            "yes".into(),
            vec!["x".into()],
            None,
            Some(5_000),
            None,
            CaptureScope::Isolated {
                capture_bytes: 70_130,
                cancel: None,
            },
        )
        .await
        .unwrap();
        assert!(captured.stopped_for_output_limit);
        assert_eq!(captured.result.stdout.len(), 70_130);
        assert!(!captured.result.timed_out);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn caps_output_while_the_child_is_running() {
        let res = terminal_exec_inner(
            None,
            "/bin/sh".to_string(),
            vec!["-c".into(), "yes x | head -c 70000; sleep 10".into()],
            None,
            Some(500),
            None,
        )
        .await
        .expect("exec ok");

        assert!(!res.timed_out);
        assert_eq!(res.stdout.len(), 64 * 1024 + 1);
    }
}

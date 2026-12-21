// Spawn a shell command with the JSON event payload piped to its stdin.
//
// Exit code semantics (per Claude Code docs), shared with the TypeScript
// kernel through `hooks/failure-contract-conformance.json`:
//   0  → success; stdout *may* be JSON with `permissionDecision`,
//        `additionalContext`, etc.
//   2  → blocking error; stderr is shown to the user as the block reason
//   *  → a failure naming the code and the first line of stderr
//
// We honour a default 5s timeout, configurable per-hook via `timeout` in
// settings.json and capped at 30s; an `async: true` command gets 600s, its own
// timeout capped there (`hooks/runner-conformance.json`). On a deadline the
// command and everything it started end — its POSIX process group, its Windows
// process tree — and the outcome is a timeout failure; whether a failure
// blocks is the entry's policy (`apply_failure_contract`), never this
// function's.

use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::time::timeout;

use super::types::HookOutcome;

const DEFAULT_TIMEOUT_SECS: u64 = 5;
const HARD_TIMEOUT_CAP_SECS: u64 = 30;
/// An `async: true` command's deadline, default and cap: Claude Code's command
/// default. Claude Code never times a background hook out; this runner ends one
/// here rather than letting it run forever.
const ASYNC_TIMEOUT_SECS: u64 = 600;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A synchronous command's deadline in seconds: its own `timeout`, capped. A
/// zero timeout reads as unset.
pub fn sync_timeout_secs(configured: Option<u64>) -> u64 {
    configured
        .filter(|secs| *secs > 0)
        .unwrap_or(DEFAULT_TIMEOUT_SECS)
        .min(HARD_TIMEOUT_CAP_SECS)
}

/// An `async: true` command's deadline in seconds: its own `timeout`, capped at
/// [`ASYNC_TIMEOUT_SECS`].
pub fn async_timeout_secs(configured: Option<u64>) -> u64 {
    configured
        .filter(|secs| *secs > 0)
        .unwrap_or(ASYNC_TIMEOUT_SECS)
        .min(ASYNC_TIMEOUT_SECS)
}

/// End a command and everything it started. Killing only the child ends
/// the shell, and the hook's own processes would go on to finish their side
/// effects after the deadline. On POSIX the command leads its own process
/// group (`process_group(0)` below), so the whole group is stopped and then
/// gets SIGKILL; on Windows `taskkill /T` ends the tree.
///
/// Stopped first because a group signal reaches its members one at a time: a
/// subshell whose `sleep` the SIGKILL reached first wakes from its wait and
/// can write a file before the signal reaches it (reproduced on macOS with
/// piped output, 4 runs in 12). A stopped process does not wake when its
/// child dies, and SIGKILL ends it stopped.
fn kill_tree(pid: Option<u32>) {
    let Some(pid) = pid else {
        return;
    };
    #[cfg(unix)]
    {
        if let Ok(pgid) = libc::pid_t::try_from(pid) {
            // SAFETY: `killpg` only sends a signal. The group is the one this
            // runner created for the hook, so no other process is signalled.
            unsafe {
                libc::killpg(pgid, libc::SIGSTOP);
                libc::killpg(pgid, libc::SIGKILL);
            }
        }
    }
    #[cfg(windows)]
    {
        let mut killer = std::process::Command::new("taskkill");
        killer
            .args(["/pid", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        std::os::windows::process::CommandExt::creation_flags(&mut killer, CREATE_NO_WINDOW);
        // Not awaited: the tree ends on its own, and a failure to start
        // taskkill leaves `kill_on_drop` / `kill` to end the direct child.
        let _ = killer.spawn();
    }
}

/// Run one `command` handler. `payload_json` is the serialized event payload;
/// it is written verbatim to the child's stdin.
///
/// `is_async` (`"async": true` in settings.json) makes the handler
/// fire-and-forget: the child is spawned detached, never awaited, and its
/// output is discarded, so it can neither block nor inject context. The
/// outcome is `Allow` as soon as the spawn succeeds, or a not-started failure.
/// It may not outlive its own deadline: past it the command and everything it
/// started end, and the end is logged as a timeout.
///
/// `cwd` is the directory the command runs in (the caller decides it: the
/// session's folder while the Host trusts it). One that no longer exists means
/// the command does not start.
pub async fn run_command_handler(
    command: &str,
    configured_timeout: Option<u64>,
    is_async: bool,
    cwd: Option<&str>,
    payload_json: &str,
) -> HookOutcome {
    let timeout_secs = sync_timeout_secs(configured_timeout);
    let timeout_dur = Duration::from_secs(timeout_secs);

    // Use the platform shell so users can write `bash -c`-style inline commands
    // without re-quoting (`builtin::HookShell`). On Windows that's what Node's
    // `shell: true` runs for the TypeScript runner, `cmd.exe /d /s /c
    // "<command>"`, with the text passed as written: `arg` would quote it for
    // the C runtime, escaping its quotes as `\"`, which cmd does not read.
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd.exe");
        c.args(["/d", "/s", "/c"]).raw_arg(format!("\"{command}\""));
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.arg("-c").arg(command);
        c
    };

    cmd.stdin(Stdio::piped());
    // Mark child processes spawned by Cognia's own hook runner so Fleet
    // forwarder scripts (claude-hook.sh / codex-hook.sh) exit immediately
    // instead of reporting Cognia's own sessions as external agents.
    cmd.env("COGNIA_HOOK_RUNNER", "1");
    if let Some(dir) = cwd.filter(|dir| !dir.is_empty()) {
        cmd.current_dir(dir);
    }
    // Its own process group on POSIX, so a deadline ends what it started.
    #[cfg(unix)]
    cmd.process_group(0);
    if is_async {
        // Detached: stdout/stderr dropped so a chatty child cannot stall on a
        // full pipe, and dropping the handle must NOT kill the process — it is
        // meant to outlive the turn. A reaper task below still wait()s on it so
        // the child never zombifies.
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::null());
        cmd.kill_on_drop(false);
    } else {
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        cmd.kill_on_drop(true);
    }

    // Suppress Windows console flash for hook execution. tokio::process::Command
    // exposes `creation_flags` directly on Windows, no trait import required.
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return HookOutcome::not_started(e),
    };

    // Pipe the payload to stdin in the background.
    if let Some(mut stdin) = child.stdin.take() {
        let payload = payload_json.to_string();
        tokio::spawn(async move {
            // Best-effort write; ignore errors (the child may have exited early).
            let _ = stdin.write_all(payload.as_bytes()).await;
            let _ = stdin.shutdown().await;
        });
    }

    let pid = child.id();
    if is_async {
        // Fire-and-forget: hand the child to a background reaper so it never
        // zombifies (kill_on_drop is off — the reaper owns the handle now) and
        // resolve immediately. The reaper ends it at its deadline; how it
        // ended is only ever logged, never a decision.
        let deadline_secs = async_timeout_secs(configured_timeout);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(deadline_secs);
        tokio::spawn(async move {
            let waited = tokio::time::timeout_at(deadline, async {
                let status = child.wait().await?;
                // A shell can exit before its background jobs. Only poll when
                // something in the command's process group is still running.
                #[cfg(unix)]
                if let Some(group) = pid.and_then(|id| libc::pid_t::try_from(id).ok()) {
                    // SAFETY: signal zero checks group existence without sending a signal.
                    while unsafe { libc::killpg(group, 0) } == 0 {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
                Ok::<_, std::io::Error>(status)
            })
            .await;
            match waited {
                Ok(Ok(status)) if !status.success() => {
                    if let Some(code) = status.code() {
                        log::warn!("async hook exited with code {code}");
                    }
                }
                Ok(Ok(_)) => {}
                Ok(Err(e)) => log::warn!("async hook could not be awaited: {e}"),
                Err(_) => {
                    kill_tree(pid);
                    let _ = child.kill().await;
                    log::warn!(
                        "async hook did not finish within {} ms",
                        deadline_secs * 1000
                    );
                }
            }
        });
        return HookOutcome::Allow;
    }

    // Wait with timeout, reading both pipes meanwhile so a chatty child never
    // stalls on a full one. The child stays ours past the deadline: its tree
    // must end while its root is still alive, since `taskkill /T` finds the
    // tree through it.
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let waited = timeout(timeout_dur, async {
        let read_stdout = async {
            let mut buf = Vec::new();
            if let Some(pipe) = stdout_pipe.as_mut() {
                let _ = pipe.read_to_end(&mut buf).await;
            }
            buf
        };
        let read_stderr = async {
            let mut buf = Vec::new();
            if let Some(pipe) = stderr_pipe.as_mut() {
                let _ = pipe.read_to_end(&mut buf).await;
            }
            buf
        };
        tokio::join!(child.wait(), read_stdout, read_stderr)
    })
    .await;

    let (status, stdout, stderr) = match waited {
        Ok((Ok(status), stdout, stderr)) => (status, stdout, stderr),
        Ok((Err(e), _, _)) => return HookOutcome::crash(format!("wait failed: {e}")),
        Err(_) => {
            kill_tree(pid);
            // The root itself, should the group or tree kill not reach it;
            // dropping the child afterwards reaps it (`kill_on_drop`).
            let _ = child.start_kill();
            return HookOutcome::timeout(timeout_secs * 1000);
        }
    };

    let stdout = String::from_utf8_lossy(&stdout).to_string();
    let stderr = String::from_utf8_lossy(&stderr).to_string();
    outcome_from_exit(
        status.code(),
        exit_signal_name(&status).as_deref(),
        &stdout,
        &stderr,
    )
}

/// The signal that ended a process, as `SIGKILL`-style text, when one did.
#[cfg(unix)]
fn exit_signal_name(status: &std::process::ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    status.signal().map(|signal| {
        let name = match signal {
            1 => "SIGHUP",
            2 => "SIGINT",
            3 => "SIGQUIT",
            6 => "SIGABRT",
            9 => "SIGKILL",
            11 => "SIGSEGV",
            13 => "SIGPIPE",
            15 => "SIGTERM",
            _ => return format!("signal {signal}"),
        };
        name.to_string()
    })
}

#[cfg(not(unix))]
fn exit_signal_name(_status: &std::process::ExitStatus) -> Option<String> {
    None
}

/// Map how a command process ended to its outcome:
///   0 → parse stdout (JSON decision, or plain text as context)
///   2 → block, the first line of stderr (then stdout) as the reason
///   other → a failure naming the code and the first line of stderr
///   no code (killed by a signal) → a crash naming the signal
pub fn outcome_from_exit(
    code: Option<i32>,
    signal: Option<&str>,
    stdout: &str,
    stderr: &str,
) -> HookOutcome {
    match code {
        Some(2) => HookOutcome::Block {
            reason: first_nonempty_line(stderr)
                .or_else(|| first_nonempty_line(stdout))
                .unwrap_or_else(|| "hook denied (no message)".to_string()),
        },
        Some(0) => parse_zero_exit_output(stdout),
        Some(code) => HookOutcome::exit(code, first_nonempty_line(stderr).as_deref()),
        None => HookOutcome::crash(format!("killed by {}", signal.unwrap_or("a signal"))),
    }
}

/// Parse the stdout of a zero-exit handler. JSON output overrides default
/// behaviour; plain stdout is treated as additional context. Shared with the
/// webhook handler so command + webhook honour the identical decision protocol.
pub(super) fn parse_zero_exit_output(stdout: &str) -> HookOutcome {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return HookOutcome::Allow;
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(json) => extract_decision(&json),
        Err(_) => HookOutcome::AllowWithContext {
            additional_context: trimmed.to_string(),
        },
    }
}

fn extract_decision(json: &Value) -> HookOutcome {
    // Format documented in Claude Code hooks: an object with an optional
    // `permissionDecision` (deny|allow|ask), `additionalContext`, etc. These
    // fields may live at the top level (legacy / simple form) OR nested under
    // `hookSpecificOutput` — the schema Claude Code documents for
    // UserPromptSubmit / SessionStart / PreToolUse hooks
    // (`{ hookSpecificOutput: { additionalContext } }`). Resolve each field from
    // the nested object first, then fall back to the top level, so BOTH shapes
    // are honoured — otherwise a user hook's nested context is silently dropped.
    let hso = json.get("hookSpecificOutput");
    if let Some(decision) = hso.and_then(|output| output.get("decision")) {
        if decision.get("behavior").and_then(Value::as_str) == Some("deny") {
            let reason = decision
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("hook denied permission");
            return HookOutcome::Block {
                reason: reason.into(),
            };
        }
    }
    let field = |key: &str| -> Option<String> {
        hso.and_then(|h| h.get(key))
            .or_else(|| json.get(key))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
    };

    if let Some(decision) = field("permissionDecision") {
        if decision.eq_ignore_ascii_case("deny") || decision.eq_ignore_ascii_case("block") {
            let reason = field("permissionDecisionReason")
                .or_else(|| field("decisionReason"))
                .or_else(|| field("reason"))
                .unwrap_or_else(|| "hook returned permissionDecision=deny".to_string());
            return HookOutcome::Block { reason };
        }
    }
    if let Some(decision) = field("decision") {
        if decision.eq_ignore_ascii_case("block") {
            let reason =
                field("reason").unwrap_or_else(|| "hook returned decision=block".to_string());
            return HookOutcome::Block { reason };
        }
    }
    if let Some(ctx) = field("additionalContext") {
        return HookOutcome::AllowWithContext {
            additional_context: ctx,
        };
    }
    HookOutcome::Allow
}

fn first_nonempty_line(s: &str) -> Option<String> {
    for line in s.lines() {
        let t = line.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extract_decision_deny() {
        let v = json!({"permissionDecision": "deny", "decisionReason": "nope"});
        let outcome = extract_decision(&v);
        matches!(outcome, HookOutcome::Block { .. });
    }

    #[test]
    fn extract_decision_additional_context() {
        let v = json!({"additionalContext": "extra info"});
        match extract_decision(&v) {
            HookOutcome::AllowWithContext { additional_context } => {
                assert_eq!(additional_context, "extra info");
            }
            _ => panic!("expected AllowWithContext"),
        }
    }

    #[test]
    fn extract_decision_allow_default() {
        let v = json!({"foo": 1});
        matches!(extract_decision(&v), HookOutcome::Allow);
    }

    #[test]
    fn extract_decision_hook_specific_output_context() {
        // SessionStart / UserPromptSubmit hooks emit context nested under
        // `hookSpecificOutput`; it must NOT be dropped.
        let v = json!({
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": "project standing instructions"
            }
        });
        match extract_decision(&v) {
            HookOutcome::AllowWithContext { additional_context } => {
                assert_eq!(additional_context, "project standing instructions");
            }
            _ => panic!("expected AllowWithContext from hookSpecificOutput"),
        }
    }

    #[test]
    fn extract_decision_hook_specific_output_deny() {
        let v = json!({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": "blocked by policy"
            }
        });
        match extract_decision(&v) {
            HookOutcome::Block { reason } => assert_eq!(reason, "blocked by policy"),
            _ => panic!("expected Block from hookSpecificOutput permissionDecision"),
        }
    }

    #[test]
    fn extract_decision_top_level_still_wins_when_present() {
        // Back-compat: a top-level additionalContext (no hookSpecificOutput)
        // continues to resolve.
        let v = json!({"additionalContext": "legacy shape"});
        match extract_decision(&v) {
            HookOutcome::AllowWithContext { additional_context } => {
                assert_eq!(additional_context, "legacy shape");
            }
            _ => panic!("expected AllowWithContext"),
        }
    }

    #[test]
    fn parse_plain_stdout_becomes_context() {
        match parse_zero_exit_output("hello world") {
            HookOutcome::AllowWithContext { additional_context } => {
                assert_eq!(additional_context, "hello world");
            }
            _ => panic!("expected context"),
        }
    }

    #[tokio::test]
    async fn sync_handler_still_blocks_on_exit_2() {
        // The new `is_async` parameter must not disturb the blocking contract:
        // exit 2 on a synchronous handler still denies.
        let outcome = run_command_handler("exit 2", None, false, None, "{}").await;
        match outcome {
            HookOutcome::Block { reason } => assert_eq!(reason, "hook denied (no message)"),
            _ => panic!("expected Block"),
        }
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn async_handler_returns_allow_without_waiting() {
        // `sleep 3; exit 2` would both stall a synchronous runner AND report a
        // block; the detached path resolves immediately as Allow and never
        // observes the exit code.
        let started = std::time::Instant::now();
        let outcome = run_command_handler("sleep 3; exit 2", None, true, None, "{}").await;
        assert!(matches!(outcome, HookOutcome::Allow));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "async handler must not be awaited"
        );
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn async_handler_still_pipes_stdin() {
        // Fire-and-forget does not mean fire-without-payload: the child still
        // receives the serialized event on stdin.
        let out = std::env::temp_dir().join(format!("cognia-async-hook-{}", std::process::id()));
        let cmd = format!("cat > {}", out.display());
        let outcome = run_command_handler(&cmd, None, true, None, "{\"probe\":1}").await;
        assert!(matches!(outcome, HookOutcome::Allow));
        // The detached child may still be writing — and `cat >` creates the
        // file before stdin lands, so poll for CONTENT, not existence.
        let mut content = String::new();
        for _ in 0..100 {
            if let Ok(read) = std::fs::read_to_string(&out) {
                content = read;
                if content.contains("\"probe\":1") {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(content.contains("\"probe\":1"));
        let _ = std::fs::remove_file(&out);
    }

    // --- `hooks/failure-contract-conformance.json` -------------------------
    //
    // The same table the TypeScript kernel's suite reads
    // (`packages/hooks-kernel/src/conformance.test.ts`), so the two runners
    // cannot drift on what an exit, a failure or a merge turns into.

    const FAILURE_CONTRACT: &str = include_str!("../../../hooks/failure-contract-conformance.json");

    use crate::types::{
        apply_failure_contract, HookDecision, HookFailureKind, HookPolicy, PolicyClass,
    };

    fn policy(name: &str) -> HookPolicy {
        match name {
            "managed" => HookPolicy {
                policy_class: PolicyClass::Managed,
                fail_closed: false,
            },
            "failClosed" => HookPolicy {
                policy_class: PolicyClass::User,
                fail_closed: true,
            },
            _ => HookPolicy::default(),
        }
    }

    fn summary(outcome: &HookOutcome) -> Value {
        let mut out = serde_json::Map::new();
        match outcome {
            HookOutcome::Allow => {}
            HookOutcome::AllowWithContext { additional_context } => {
                out.insert("context".into(), json!(additional_context));
            }
            HookOutcome::Block { reason } => {
                out.insert("block".into(), json!(reason));
            }
            HookOutcome::Failed { warning, .. } => {
                out.insert("warning".into(), json!(warning));
            }
            HookOutcome::FailedClosed { warning, reason } => {
                out.insert("warning".into(), json!(warning));
                out.insert("block".into(), json!(reason));
            }
        }
        Value::Object(out)
    }

    fn failure_outcome(failure: &Value) -> HookOutcome {
        match failure["kind"].as_str().unwrap() {
            "timeout" => HookOutcome::timeout(failure["ms"].as_u64().unwrap()),
            "spawn" => HookOutcome::not_started(failure["detail"].as_str().unwrap()),
            "http-status" => HookOutcome::http_status(failure["status"].as_u64().unwrap() as u16),
            "network" => HookOutcome::network(failure["detail"].as_str().unwrap()),
            "unavailable" => HookOutcome::unavailable(failure["handlerType"].as_str().unwrap()),
            other => panic!("conformance table names an unknown failure kind: {other}"),
        }
    }

    #[test]
    fn exits_follow_the_shared_failure_contract() {
        let table: Value = serde_json::from_str(FAILURE_CONTRACT).unwrap();
        let cases = table["exits"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let exit = &case["exit"];
            let outcome = outcome_from_exit(
                exit["code"].as_i64().map(|code| code as i32),
                exit["signal"].as_str(),
                exit["stdout"].as_str().unwrap(),
                exit["stderr"].as_str().unwrap(),
            );
            let got = summary(&apply_failure_contract(
                policy(case["policy"].as_str().unwrap()),
                outcome,
            ));
            assert_eq!(got, case["expected"], "exit case: {}", case["name"]);
        }
    }

    #[test]
    fn failures_follow_the_shared_failure_contract() {
        let table: Value = serde_json::from_str(FAILURE_CONTRACT).unwrap();
        let cases = table["failures"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let got = summary(&apply_failure_contract(
                policy(case["policy"].as_str().unwrap()),
                failure_outcome(&case["failure"]),
            ));
            assert_eq!(got, case["expected"], "failure case: {}", case["name"]);
        }
    }

    #[test]
    fn merges_follow_the_shared_failure_contract() {
        let table: Value = serde_json::from_str(FAILURE_CONTRACT).unwrap();
        let mut ran = 0;
        for case in table["merge"].as_array().unwrap() {
            // This runner has no allow/ask decision; those cases are the
            // TypeScript kernel's alone.
            if let Some(rails) = case["rails"].as_array() {
                if !rails.iter().any(|rail| rail == "rust") {
                    continue;
                }
            }
            ran += 1;
            let outcomes = case["outcomes"].as_array().unwrap().iter().map(|o| {
                if let Some(reason) = o["block"].as_str() {
                    HookOutcome::Block {
                        reason: reason.into(),
                    }
                } else if let Some(context) = o["context"].as_str() {
                    HookOutcome::AllowWithContext {
                        additional_context: context.into(),
                    }
                } else if let Some(warning) = o["warning"].as_str() {
                    HookOutcome::Failed {
                        kind: HookFailureKind::Crash,
                        warning: warning.into(),
                    }
                } else {
                    HookOutcome::Allow
                }
            });
            let decision = HookDecision::fold(outcomes);
            let mut got = serde_json::Map::new();
            if let Some(block) = decision.block {
                got.insert("block".into(), json!(block));
            }
            if let Some(context) = decision.additional_context {
                got.insert("context".into(), json!(context));
            }
            got.insert("warnings".into(), json!(decision.warnings));
            assert_eq!(
                Value::Object(got),
                case["expected"],
                "merge case: {}",
                case["name"]
            );
        }
        assert!(ran > 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failing_command_names_its_code_and_stderr() {
        let outcome = run_command_handler("echo broken >&2; exit 3", None, false, None, "{}").await;
        assert_eq!(outcome, HookOutcome::exit(3, Some("broken")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_timed_out_command_names_its_timeout() {
        let outcome = run_command_handler("sleep 5", Some(1), false, None, "{}").await;
        assert_eq!(outcome, HookOutcome::timeout(1000));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_killed_by_a_signal_is_a_crash_naming_it() {
        let outcome = run_command_handler("kill -9 $$", None, false, None, "{}").await;
        assert_eq!(outcome, HookOutcome::crash("killed by SIGKILL"));
    }

    // --- `hooks/runner-conformance.json` -----------------------------------
    // Read by this suite and by the TypeScript kernel's, so where a hook runs,
    // for how long, and what a deadline ends cannot drift.

    const RUNNER_CONFORMANCE: &str = include_str!("../../../hooks/runner-conformance.json");

    fn runner_table() -> Value {
        serde_json::from_str(RUNNER_CONFORMANCE).expect("runner conformance table")
    }

    fn platform_command(entry: &Value) -> String {
        let key = if cfg!(windows) { "windows" } else { "posix" };
        entry[key].as_str().expect("platform command").to_string()
    }

    #[test]
    fn permission_outputs_follow_the_runner_conformance_table() {
        for case in runner_table()["permissionOutputs"].as_array().unwrap() {
            let expected = match case["block"].as_str() {
                Some(reason) => HookOutcome::Block {
                    reason: reason.into(),
                },
                None => HookOutcome::Allow,
            };
            assert_eq!(
                parse_zero_exit_output(&case["output"].to_string()),
                expected
            );
        }
    }

    #[test]
    fn timeouts_follow_the_runner_conformance_table() {
        let table = runner_table();
        for case in table["timeouts"].as_array().expect("timeouts") {
            let configured = case["configured"].as_u64();
            let secs = if case["async"].as_bool().unwrap() {
                async_timeout_secs(configured)
            } else {
                sync_timeout_secs(configured)
            };
            assert_eq!(
                secs * 1000,
                case["ms"].as_u64().unwrap(),
                "{}",
                case["name"]
            );
        }
    }

    #[tokio::test]
    async fn a_command_runs_in_its_directory_spaces_and_all() {
        let table = runner_table();
        let root = tempfile::tempdir().unwrap();
        let dir = root
            .path()
            .join(table["cwd"]["dirWithSpaces"].as_str().unwrap());
        std::fs::create_dir(&dir).unwrap();
        let command = platform_command(&table["cwd"]["command"]);
        let outcome = run_command_handler(&command, None, false, dir.to_str(), "{}").await;
        let expected = std::fs::canonicalize(&dir).unwrap();
        match outcome {
            // Canonicalized on both sides: macOS temp dirs resolve through
            // `/private`, Windows paths gain a verbatim prefix.
            HookOutcome::AllowWithContext { additional_context } => {
                assert_eq!(
                    std::fs::canonicalize(additional_context.trim()).unwrap(),
                    expected
                );
            }
            other => panic!("expected the directory as context, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_command_whose_directory_is_gone_does_not_start() {
        let table = runner_table();
        assert_eq!(table["cwd"]["missingFails"], "spawn");
        let root = tempfile::tempdir().unwrap();
        let gone = root.path().join("gone");
        let outcome = run_command_handler("echo hi", None, false, gone.to_str(), "{}").await;
        assert!(
            matches!(
                outcome,
                HookOutcome::Failed {
                    kind: HookFailureKind::NotStarted,
                    ..
                }
            ),
            "{outcome:?}"
        );
    }

    async fn deadline_case(is_async: bool) -> (HookOutcome, bool) {
        let table = runner_table();
        let deadline = &table["deadline"];
        let root = tempfile::tempdir().unwrap();
        let marker = root.path().join("late.txt");
        let command =
            platform_command(&deadline["command"]).replace("{marker}", marker.to_str().unwrap());
        let outcome = run_command_handler(
            &command,
            deadline["timeoutSecs"].as_u64(),
            is_async,
            None,
            "{}",
        )
        .await;
        tokio::time::sleep(Duration::from_millis(
            deadline["settleMs"].as_u64().unwrap(),
        ))
        .await;
        (outcome, marker.exists())
    }

    #[tokio::test]
    async fn a_timeout_ends_what_the_command_started() {
        let (outcome, wrote) = deadline_case(false).await;
        assert_eq!(outcome, HookOutcome::timeout(1000));
        assert!(
            !wrote,
            "the command's background child outlived its deadline"
        );
    }

    #[tokio::test]
    async fn an_async_command_ends_at_its_own_deadline() {
        let (outcome, wrote) = deadline_case(true).await;
        assert_eq!(outcome, HookOutcome::Allow);
        assert!(!wrote, "the async command's child outlived its deadline");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn async_deadline_survives_an_early_shell_exit() {
        let root = tempfile::tempdir().unwrap();
        let outcome = run_command_handler(
            "echo started > started; (sleep 2; echo late > late) & exit 0",
            Some(1),
            true,
            root.path().to_str(),
            "{}",
        )
        .await;
        assert_eq!(outcome, HookOutcome::Allow);
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert!(root.path().join("started").exists());
        assert!(!root.path().join("late").exists());
    }

    #[tokio::test]
    async fn command_handler_stamps_cognia_hook_runner_env() {
        let cmd = if cfg!(windows) {
            "echo runner=%COGNIA_HOOK_RUNNER%"
        } else {
            "printf 'runner=%s' \"$COGNIA_HOOK_RUNNER\""
        };
        let outcome = run_command_handler(cmd, Some(5), false, None, "{}").await;
        match outcome {
            HookOutcome::AllowWithContext { additional_context } => {
                assert_eq!(additional_context.trim(), "runner=1");
            }
            other => panic!("expected AllowWithContext(runner=1), got {other:?}"),
        }
    }
}

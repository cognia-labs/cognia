//! `plugin_cli_exec` — one-shot execution backend for declarative CLI
//! wrapper tools (`manifest.cliTools`).
//!
//! The renderer is the policy authority (permission consent, binary trust,
//! argv template substitution, cwd policy); this command is defense in
//! depth plus the actual spawn, delegating to
//! [`cognia_terminal::exec::terminal_exec_with_capture_limit`] (no shell, kill_on_drop,
//! CREATE_NO_WINDOW, 600s hard ceiling). Backstops here:
//!
//!   * `program` must be a plain executable path — no shell metacharacters
//!     and no option-looking values, so a compromised renderer payload
//!     cannot smuggle `sh -c`-style indirection
//!   * stdout/stderr are truncated to `max_output_bytes` (`truncated` flag)
//!     so a chatty binary cannot blow up the IPC channel

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::{endpoints, PluginRuntimeState};
use cognia_terminal::exec::{terminal_exec_with_capture_limit, CaptureScope};

/// Default per-stream output cap (1 MB).
const DEFAULT_MAX_OUTPUT_BYTES: usize = 1_000_000;

/// Characters that have meaning to shells — none belongs in a program path.
const PROGRAM_FORBIDDEN: &[char] = &[';', '|', '&', '<', '>', '$', '`', '"', '\'', '\n', '\r'];

#[derive(Debug, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum PluginCliOperation {
    Cancel { cancel: PluginCliCancel },
    Run(PluginCliExecRequest),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginCliCancel {
    plugin_id: String,
    call_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginCliExecRequest {
    pub call_id: Option<String>,
    pub plugin_id: String,
    pub tool_name: String,
    /// Absolute program path resolved renderer-side (detect_binary or
    /// plugin-dir policy). Never a template.
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    pub stdin: Option<String>,
    pub timeout_ms: Option<u64>,
    pub max_output_bytes: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCliExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    /// True when either stream exceeded `max_output_bytes` and was cut.
    pub truncated: bool,
    pub stdout_truncated: bool,
    pub stopped_for_output_limit: bool,
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_cli_exec(
    state: tauri::State<'_, PluginRuntimeState>,
    request: PluginCliOperation,
) -> Result<Option<PluginCliExecResult>, String> {
    plugin_cli_exec_for_state(state.inner(), request).await
}

pub async fn plugin_cli_exec_for_state(
    state: &PluginRuntimeState,
    operation: PluginCliOperation,
) -> Result<Option<PluginCliExecResult>, String> {
    let request = match operation {
        PluginCliOperation::Cancel { cancel } => {
            endpoints::stop_call(state, &cancel.plugin_id, "cli", &cancel.call_id);
            return Ok(None);
        }
        PluginCliOperation::Run(request) => request,
    };
    validate_program(&request.program)?;
    let (cancelled, _call) = endpoints::register_call(
        state,
        &request.plugin_id,
        "cli",
        &serde_json::json!({"callId": request.call_id}),
    )
    .ok_or("command cancelled")?;

    log::info!(
        "[plugin-cli.{}] exec {} ({} args)",
        request.plugin_id,
        request.tool_name,
        request.args.len()
    );

    let cap = request
        .max_output_bytes
        .unwrap_or(DEFAULT_MAX_OUTPUT_BYTES)
        .clamp(1, crate::api_bridge::MAX_SHELL_OUTPUT_BYTES);
    let capture = terminal_exec_with_capture_limit(
        request.cwd,
        request.program,
        request.args,
        if request.env.is_empty() {
            None
        } else {
            Some(request.env)
        },
        request.timeout_ms,
        request.stdin,
        CaptureScope::Isolated {
            capture_bytes: cap + 1,
            cancel: Some(cancelled),
        },
    )
    .await?;

    let result = capture.result;
    let (stdout, stdout_cut) = truncate_utf8(result.stdout, cap);
    let (stderr, stderr_cut) = truncate_utf8(result.stderr, cap);

    Ok(Some(PluginCliExecResult {
        stdout,
        stderr,
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        truncated: stdout_cut || stderr_cut,
        stdout_truncated: stdout_cut,
        stopped_for_output_limit: capture.stopped_for_output_limit,
    }))
}

/// Backstop sanity on the program path (the renderer already resolved it).
fn validate_program(program: &str) -> Result<(), String> {
    let trimmed = program.trim();
    if trimmed.is_empty() {
        return Err("plugin_cli_exec.program must not be empty".into());
    }
    if trimmed.starts_with('-') {
        return Err("plugin_cli_exec.program must not look like an option".into());
    }
    if let Some(bad) = trimmed.chars().find(|c| PROGRAM_FORBIDDEN.contains(c)) {
        return Err(format!(
            "plugin_cli_exec.program contains a forbidden character: {bad:?}"
        ));
    }
    Ok(())
}

/// Cut a string at `cap` bytes on a char boundary; returns (text, was_cut).
fn truncate_utf8(text: String, cap: usize) -> (String, bool) {
    if text.len() <= cap {
        return (text, false);
    }
    let mut end = cap;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(program: &str, args: Vec<String>) -> PluginCliExecRequest {
        PluginCliExecRequest {
            call_id: None,
            plugin_id: "demo".into(),
            tool_name: "t".into(),
            program: program.into(),
            args,
            cwd: None,
            env: HashMap::new(),
            stdin: None,
            timeout_ms: None,
            max_output_bytes: None,
        }
    }

    async fn run(request: PluginCliExecRequest) -> Result<PluginCliExecResult, String> {
        let dir = tempfile::tempdir().unwrap();
        let state = PluginRuntimeState::new(dir.path().to_path_buf());
        plugin_cli_exec_for_state(&state, PluginCliOperation::Run(request))
            .await
            .map(|result| result.expect("completed command"))
    }

    fn echo(text: &str) -> PluginCliExecRequest {
        if cfg!(windows) {
            request("cmd", vec!["/C".into(), format!("echo {text}")])
        } else {
            request("echo", vec![text.into()])
        }
    }

    fn cancel(plugin_id: &str, call_id: &str) -> PluginCliOperation {
        serde_json::from_value(serde_json::json!({
            "cancel": { "pluginId": plugin_id, "callId": call_id }
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn cli_preserves_legacy_callers_and_consumes_early_cancel_before_spawn() {
        let dir = tempfile::tempdir().unwrap();
        let state = PluginRuntimeState::new(dir.path().to_path_buf());
        let mut payload = serde_json::json!({
            "pluginId": "demo",
            "toolName": "prepare",
            "program": "/nonexistent/cli-fixture",
        });
        let legacy = serde_json::from_value::<PluginCliOperation>(payload.clone()).unwrap();
        assert!(matches!(legacy, PluginCliOperation::Run(req) if req.call_id.is_none()));
        payload["callId"] = "first".into();
        let op = serde_json::from_value::<PluginCliOperation>(payload.clone()).unwrap();
        payload["cancel"] = serde_json::json!({ "pluginId": "demo", "callId": "first" });
        assert!(serde_json::from_value::<PluginCliOperation>(payload).is_err());
        assert!(plugin_cli_exec_for_state(&state, cancel("demo", "first"))
            .await
            .unwrap()
            .is_none());
        let error = plugin_cli_exec_for_state(&state, op).await.unwrap_err();
        assert_eq!(error, "command cancelled");
        assert!(state.cancellable_calls.lock().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cli_stops_native_process_on_cancel_or_plugin_disable() {
        use std::time::Duration;
        use tokio::io::AsyncReadExt;

        const SOCKET: &str = "COGNIA_CLI_COMMAND_TEST_SOCKET";
        const TEST: &str = "cli_exec::tests::cli_stops_native_process_on_cancel_or_plugin_disable";
        if let Some(socket) = std::env::var_os(SOCKET) {
            let _peer = tokio::net::UnixStream::connect(socket).await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
            return;
        }
        for disable in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let state = PluginRuntimeState::new(dir.path().to_path_buf());
            let socket = dir.path().join("peer");
            let listener = tokio::net::UnixListener::bind(&socket).unwrap();
            let request = serde_json::from_value::<PluginCliOperation>(serde_json::json!({
                "pluginId": "demo", "toolName": "reader", "callId": "running",
                "program": std::env::current_exe().unwrap(),
                "args": ["--exact", TEST], "env": { (SOCKET): socket }
            }))
            .unwrap();
            let running = plugin_cli_exec_for_state(&state, request);
            tokio::pin!(running);
            let (mut peer, _) = tokio::select! {
                socket = tokio::time::timeout(Duration::from_secs(3), listener.accept()) =>
                    socket.expect("fixture must start").unwrap(),
                result = &mut running => panic!("CLI returned before stop: {result:?}"),
            };
            if disable {
                crate::lifecycle::plugin_set_status_for_state(
                    &state,
                    "demo".into(),
                    "disabled".into(),
                )
                .unwrap();
            } else {
                plugin_cli_exec_for_state(&state, cancel("demo", "running"))
                    .await
                    .unwrap();
            }
            let result = tokio::time::timeout(Duration::from_secs(2), running)
                .await
                .unwrap();
            assert_eq!(result.unwrap_err(), "command cancelled");
            assert!(state.cancellable_calls.lock().is_empty());
            let eof = tokio::time::timeout(Duration::from_millis(750), peer.read(&mut [0]))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(eof, 0);
        }
    }

    #[test]
    fn program_backstop_rejects_metacharacters_and_options() {
        assert!(validate_program("").is_err());
        assert!(validate_program("  ").is_err());
        assert!(validate_program("-rf").is_err());
        for bad in [
            "sh;reboot",
            "a|b",
            "a&b",
            "a>b",
            "a<b",
            "a$b",
            "a`b",
            "a\"b",
            "a'b",
        ] {
            assert!(validate_program(bad).is_err(), "{bad} must be rejected");
        }
        // Spaces are legitimate (C:\Program Files\…), as are plain paths.
        assert!(validate_program(r"C:\Program Files\ripgrep\rg.exe").is_ok());
        assert!(validate_program("/usr/local/bin/rg").is_ok());
    }

    #[test]
    fn truncate_respects_char_boundaries() {
        let (text, cut) = truncate_utf8("héllo wörld".to_string(), 6);
        assert!(cut);
        assert!(text.len() <= 6);
        assert!(text.is_char_boundary(text.len()));
        let (text, cut) = truncate_utf8("short".to_string(), 100);
        assert_eq!(text, "short");
        assert!(!cut);
    }

    #[tokio::test]
    async fn exec_success_and_nonzero_exit() {
        let result = run(echo("hello-cli")).await.expect("exec ok");
        assert!(result.stdout.contains("hello-cli"));
        assert_eq!(result.exit_code, Some(0));
        assert!(!result.timed_out);
        assert!(!result.truncated);

        let exit3 = if cfg!(windows) {
            request("cmd", vec!["/C".into(), "exit 3".into()])
        } else {
            request("sh", vec!["-c".into(), "exit 3".into()])
        };
        let result = run(exit3).await.expect("exec ok");
        assert_eq!(result.exit_code, Some(3));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cli_budget_is_independent_of_the_terminal_display_size() {
        for size in [65_536usize, 65_537, 70_129, 499_999, 500_000, 500_001] {
            let mut req = request(
                "head",
                vec!["-c".into(), size.to_string(), "/dev/zero".into()],
            );
            req.max_output_bytes = Some(500_000);
            let result = run(req).await.expect("exec ok");
            assert_eq!(result.stdout.len(), size.min(500_000), "size {size}");
            assert_eq!(result.truncated, size > 500_000, "size {size}");
            assert_eq!(result.stdout_truncated, size > 500_000);
            if !result.truncated {
                assert_eq!(result.exit_code, Some(0));
            }
        }
    }

    #[tokio::test]
    async fn exec_truncates_long_output() {
        let mut req = echo("0123456789-0123456789-0123456789");
        req.max_output_bytes = Some(10);
        let result = run(req).await.expect("exec ok");
        assert!(result.truncated);
        assert!(result.stdout.len() <= 10);
    }

    #[tokio::test]
    async fn exec_rejects_bad_program_without_spawning() {
        let err = run(request("rg; rm -rf /", vec![])).await.unwrap_err();
        assert!(err.contains("forbidden character"));
    }
}

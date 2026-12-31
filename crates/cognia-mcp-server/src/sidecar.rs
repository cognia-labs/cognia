//! Node sidecar processes for the MCP HTTP server.
//!
//! The server keeps no long-lived root sidecar: every streamable-HTTP session
//! spawns its own `node <sidecar_path>` child on demand (see
//! `streamable_http.rs`, ADR-0110 D9). [`preflight_sidecar`] checks, before
//! the listener binds, that such a child can be started at all, so a missing
//! bundle or an unresolved Node runtime fails `start()` instead of surfacing
//! only when the first client connects.
//!
//! Each child inherits a minimal env:
//!   `COGNIA_BRIDGED=1` — tells `standalone-entry.ts` to use bridge mode
//!   `COGNIA_BRIDGE_SETTINGS=<JSON>` — full `ExternalBridgeSettings` object
//!
//! `tokio::process::Command` with `.kill_on_drop(true)` terminates a child
//! when its session drops it.

use cognia_core::process_probe::background_command;
use std::path::PathBuf;

use tokio::io::BufReader;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use super::types::McpServerError;

/// Buffered read side of a sidecar's stdout (newline-framed JSON-RPC lines).
pub(crate) type SidecarLines = BufReader<ChildStdout>;

/// Check that a session sidecar can be launched: the bundle is a file and the
/// Node runtime resolved. Returns the Node executable to launch it with.
pub(crate) fn preflight_sidecar(sidecar_path: &str) -> Result<PathBuf, McpServerError> {
    let metadata = std::fs::metadata(sidecar_path).map_err(|error| {
        McpServerError::SidecarSpawn(format!(
            "MCP sidecar is unavailable at '{sidecar_path}': {error}"
        ))
    })?;
    if !metadata.is_file() {
        return Err(McpServerError::SidecarSpawn(format!(
            "MCP sidecar path is not a file: '{sidecar_path}'"
        )));
    }
    cognia_core::node_runtime::node_executable()
        .map_err(|error| McpServerError::SidecarSpawn(error.to_string()))
}

// ---------------------------------------------------------------------------
// Streaming-session spawn helpers (one dedicated child per streamable-HTTP
// session — see `streamable_http.rs`). They hand the raw stdin / stdout back
// so the session owns an independent reader task for server→client messages.
// ---------------------------------------------------------------------------

/// Spawn `node <sidecar_path>` in bridge mode and return its child + raw pipes.
pub(crate) async fn spawn_streaming_node(
    sidecar_path: &str,
    settings_json: &str,
    extra_env: &[(String, String)],
) -> Result<(Child, ChildStdin, BufReader<ChildStdout>), McpServerError> {
    let mut cmd = Command::from(background_command(preflight_sidecar(sidecar_path)?));
    cmd.arg(sidecar_path)
        .env("COGNIA_BRIDGED", "1")
        .env("COGNIA_BRIDGE_SETTINGS", settings_json)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit())
        .kill_on_drop(true);
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
    let started = cognia_core::process_starts::check().and_then(|()| cmd.spawn());
    let mut child = started.map_err(|e| {
        McpServerError::SidecarSpawn(format!("failed to spawn streaming sidecar: {e}"))
    })?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| McpServerError::SidecarSpawn("stdin not available".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| McpServerError::SidecarSpawn("stdout not available".into()))?;
    Ok((child, stdin, BufReader::new(stdout)))
}

/// Spawn an inline Node responder for streaming tests (same framing as the
/// real sidecar). Notifications are echoed back as-is; a request with an `id`
/// is answered with `{"result":{"method","protocolVersion","params"}}`,
/// preceded by a `notifications/progress` when it carried
/// `params._meta.progressToken`. Returns `Err(())` when `node` is not on `PATH`.
#[allow(dead_code)] // used only in #[cfg(test)] blocks across the crate
pub(crate) async fn spawn_streaming_echo() -> Result<(Child, ChildStdin, BufReader<ChildStdout>), ()>
{
    let echo_script = r#"
process.stdin.setEncoding('utf8');
let b = '';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
process.stdin.on('data', (d) => {
  b += d;
  let i;
  while ((i = b.indexOf('\n')) >= 0) {
    const line = b.slice(0, i);
    b = b.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined || m.id === null) { out(m); continue; }
    if (!m.method) continue;
    const params = m.params || {};
    const token = params._meta && params._meta.progressToken;
    if (token !== undefined) {
      out({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 1 } });
    }
    out({ jsonrpc: '2.0', id: m.id, result: { method: m.method, protocolVersion: params.protocolVersion, params } });
  }
});
"#;
    let mut child = Command::new("node")
        .args(["-e", echo_script])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| ())?;
    let stdin = child.stdin.take().ok_or(())?;
    let stdout = child.stdout.take().ok_or(())?;
    Ok((child, stdin, BufReader::new(stdout)))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    const SETTINGS: &str = r#"{"enabled":true,"enabledScopes":[]}"#;

    #[test]
    fn preflight_rejects_a_missing_or_non_file_sidecar() {
        let missing = preflight_sidecar("/definitely/missing/cognia-mcp.mjs").unwrap_err();
        assert!(matches!(missing, McpServerError::SidecarSpawn(_)));
        let dir = std::env::temp_dir();
        let not_file = preflight_sidecar(dir.to_str().unwrap()).unwrap_err();
        assert!(
            matches!(&not_file, McpServerError::SidecarSpawn(message) if message.contains("not a file")),
            "{not_file:?}"
        );
    }

    #[test]
    fn preflight_accepts_a_bundle_file_and_names_the_node_runtime() {
        let bundle =
            std::env::temp_dir().join(format!("cognia-mcp-preflight-{}.mjs", std::process::id()));
        std::fs::write(&bundle, "").unwrap();
        let node = preflight_sidecar(bundle.to_str().unwrap());
        std::fs::remove_file(&bundle).unwrap();
        assert_eq!(
            node.unwrap(),
            cognia_core::node_runtime::node_executable().unwrap()
        );
    }

    #[tokio::test]
    async fn streaming_spawn_refuses_a_missing_sidecar_before_starting_node() {
        let error = spawn_streaming_node("/definitely/missing/cognia-mcp.mjs", SETTINGS, &[])
            .await
            .map(|_| ())
            .unwrap_err();
        assert!(matches!(error, McpServerError::SidecarSpawn(_)));
    }
}

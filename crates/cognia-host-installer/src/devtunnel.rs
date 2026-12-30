//! Session-scoped Microsoft Dev Tunnels helper bridge (ADR-0235 §2 & §4).
//!
//! Drives `services/devtunnel-helper/index.mjs` over a closed NDJSON stdio
//! protocol for one operation (discover, connect, forward, unforward, close).
//! Credentials are sent strictly inside stdin JSON payloads — never on argv or
//! in environment variables — and the helper process is killed on drop.

use cognia_core::process_probe::background_command;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

/// Public metadata describing a Host's Microsoft Dev Tunnel route binding
/// (ADR-0235 §5). Holds no secret material.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevTunnelBinding {
    /// `"github" | "microsoft"`
    pub provider: String,
    pub account_ref: String,
    pub cluster_id: String,
    pub tunnel_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub ingress_port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredDevTunnel {
    pub tunnel_id: String,
    pub cluster_id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub status: String,
    #[serde(default)]
    pub ports: Vec<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardedPortResult {
    pub port: u16,
    pub public_url: String,
}

#[derive(Debug, Deserialize)]
struct HelperResponse {
    id: Option<u64>,
    ok: bool,
    result: Option<serde_json::Value>,
    error: Option<String>,
}

/// Canonical `https://<tunnelId>-<port>.<cluster>.devtunnels.ms` URL builder.
pub fn build_devtunnel_port_url(
    tunnel_id: &str,
    cluster_id: &str,
    port: u16,
) -> Result<String, String> {
    let tid = tunnel_id.trim();
    let cid = cluster_id.trim().to_ascii_lowercase();
    if tid.is_empty()
        || tid.len() > 63
        || !tid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || tid.starts_with('-')
    {
        return Err("invalid Dev Tunnel id".into());
    }
    if cid.is_empty()
        || cid.len() > 32
        || !cid
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || cid.starts_with('-')
    {
        return Err("invalid Dev Tunnel cluster id".into());
    }
    if port == 0 {
        return Err("port must be in 1..=65535".into());
    }
    Ok(format!("https://{tid}-{port}.{cid}.devtunnels.ms"))
}

/// Resolve `services/devtunnel-helper/index.mjs` from development workspace or
/// packaged app resources.
pub fn resolve_helper_script(resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = resource_dir {
        let candidate = dir.join("devtunnel-helper").join("index.mjs");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let workspace_script = manifest
        .ancestors()
        .nth(2)
        .map(|root| root.join("services").join("devtunnel-helper").join("index.mjs"))?;
    workspace_script.is_file().then_some(workspace_script)
}

/// One session-scoped NDJSON client connected to `services/devtunnel-helper`.
pub struct DevTunnelHelperClient {
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    stdout: Mutex<BufReader<ChildStdout>>,
    next_id: AtomicU64,
}

impl DevTunnelHelperClient {
    pub fn spawn(node_binary: &Path, helper_script: &Path) -> Result<Self, String> {
        let mut cmd = Command::from(background_command(node_binary));
        cmd.arg(helper_script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|error| format!("failed to spawn devtunnel-helper: {error}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "devtunnel-helper stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "devtunnel-helper stdout unavailable".to_string())?;
        Ok(Self {
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            stdout: Mutex::new(BufReader::new(stdout)),
            next_id: AtomicU64::new(1),
        })
    }

    pub async fn request(
        &self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
    ) -> Result<serde_json::Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = serde_json::json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&payload)
            .map_err(|error| format!("encode devtunnel-helper request: {error}"))?;
        line.push('\n');

        let fut = async {
            {
                let mut stdin = self.stdin.lock().await;
                stdin
                    .write_all(line.as_bytes())
                    .await
                    .map_err(|error| format!("write to devtunnel-helper failed: {error}"))?;
                stdin
                    .flush()
                    .await
                    .map_err(|error| format!("flush devtunnel-helper stdin failed: {error}"))?;
            }
            let mut resp_line = String::new();
            let read = {
                let mut stdout = self.stdout.lock().await;
                stdout
                    .read_line(&mut resp_line)
                    .await
                    .map_err(|error| format!("read from devtunnel-helper failed: {error}"))?
            };
            if read == 0 {
                return Err("devtunnel-helper exited unexpectedly".into());
            }
            let resp: HelperResponse = serde_json::from_str(&resp_line)
                .map_err(|error| format!("invalid devtunnel-helper JSON response: {error}"))?;
            if resp.id != Some(id) {
                return Err("devtunnel-helper response id mismatch".into());
            }
            if !resp.ok {
                return Err(resp
                    .error
                    .unwrap_or_else(|| "devtunnel-helper error".to_string()));
            }
            Ok(resp.result.unwrap_or(serde_json::Value::Null))
        };

        tokio::time::timeout(timeout, fut)
            .await
            .map_err(|_| format!("devtunnel-helper '{method}' timed out"))?
    }

    pub async fn connect(
        &self,
        provider: &str,
        token: &str,
        tunnel_id: &str,
        cluster_id: &str,
    ) -> Result<(), String> {
        let _ = self
            .request(
                "connect",
                serde_json::json!({
                    "provider": provider,
                    "token": token,
                    "tunnelId": tunnel_id,
                    "clusterId": cluster_id,
                }),
                Duration::from_secs(15),
            )
            .await?;
        Ok(())
    }

    pub async fn forward_ingress_port(&self, port: u16) -> Result<ForwardedPortResult, String> {
        let val = self
            .request("forward", serde_json::json!({ "port": port }), Duration::from_secs(20))
            .await?;
        serde_json::from_value(val)
            .map_err(|error| format!("invalid devtunnel forward response: {error}"))
    }

    pub async fn unforward_port(&self, port: u16) -> Result<(), String> {
        let _ = self
            .request(
                "unforward",
                serde_json::json!({ "port": port }),
                Duration::from_secs(20),
            )
            .await?;
        Ok(())
    }

    pub async fn close(&self) {
        let _ = self
            .request("close", serde_json::json!({}), Duration::from_secs(5))
            .await;
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constructs_and_validates_devtunnel_port_urls() {
        assert_eq!(
            build_devtunnel_port_url("abc-123", "USW2", 27896).unwrap(),
            "https://abc-123-27896.usw2.devtunnels.ms"
        );
        assert!(build_devtunnel_port_url("../bad", "usw2", 27896).is_err());
        assert!(build_devtunnel_port_url("abc", "usw2", 0).is_err());
    }

    #[test]
    fn resolves_workspace_devtunnel_helper_script() {
        let script = resolve_helper_script(None).expect("services/devtunnel-helper/index.mjs");
        assert!(script.ends_with("services/devtunnel-helper/index.mjs"));
    }

    #[tokio::test]
    async fn helper_round_trips_connect_and_rejects_unknown_method() {
        let script = resolve_helper_script(None).expect("helper script");
        let client = DevTunnelHelperClient::spawn(Path::new("node"), &script).expect("spawn node");
        client
            .connect("github", "fake-token", "box1", "usw2")
            .await
            .expect("connect");
        let err = client
            .request("spawn_cli", serde_json::json!({}), Duration::from_secs(5))
            .await
            .expect_err("must reject unknown method");
        assert!(err.contains("unsupported devtunnel-helper method"));
        client.close().await;
    }
}

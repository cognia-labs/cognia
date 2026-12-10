//! Pooled remote command execution for Zero-Deployment Lightweight SSH
//! Workspaces (D1.2).
//!
//! Runs bounded one-shot commands over a saved SSH profile without deploying
//! any binary onto the remote host:
//! - For `russh` profiles: pools authenticated [`HostedSshExec`] connections
//!   keyed by [`pool_fingerprint`] (TTL 300s) so consecutive agent commands
//!   reuse one handshake without re-authenticating.
//! - For desktop `openssh` profiles: delegates to [`crate::ssh_openssh::exec_via_openssh`]
//!   reusing the system OpenSSH `ControlMaster` socket.
//!
//! Security contract (D1.2):
//! - Zero sandbox isolation on the remote host: explicitly shell-equivalent,
//!   bound to the active session, and gated by Workspace Trust on the caller.
//! - Stdout and stderr are each bounded to at most 1 MiB; timeout is bounded
//!   to 1..=300 seconds.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;

use crate::sftp::{pool_fingerprint, IDLE_TTL};
use crate::ssh::{
    open_hosted_exec, HostedSshExec, SshExecError, SshSpawnRequest, SshTransportKind,
};
use crate::ssh_openssh::exec_via_openssh;

pub const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 60;
pub const MAX_EXEC_TIMEOUT_SECS: u64 = 300;
pub const DEFAULT_EXEC_MAX_OUTPUT_BYTES: usize = 256 * 1024;
pub const MAX_EXEC_OUTPUT_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecCommandRequest {
    pub profile: SshSpawnRequest,
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub stdin: Option<String>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
    #[serde(default)]
    pub max_output_bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecCommandResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub duration_ms: u64,
    pub host_key_fingerprint: String,
    pub transport: String,
}

/// Quote an argument safely for a remote POSIX shell using single quotes.
pub fn posix_single_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\"'\"'");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Prefix `command` with `cd -- <quoted_cwd> &&` when a remote working
/// directory is specified.
pub fn wrap_command_with_cwd(cwd: Option<&str>, command: &str) -> Result<String, String> {
    if command.trim().is_empty() {
        return Err("SSH command must not be empty".into());
    }
    if command.contains('\0') {
        return Err("SSH command must not contain NUL bytes".into());
    }
    let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(command.to_string());
    };
    if dir.contains('\0') || dir.contains('\n') || dir.contains('\r') {
        return Err("SSH working directory contains invalid control characters".into());
    }
    Ok(format!("cd -- {} && ({command})", posix_single_quote(dir)))
}

struct PooledExec {
    conn: Arc<HostedSshExec>,
    last_used: Instant,
}

/// Idle-reaped pool of authenticated [`HostedSshExec`] handles for lightweight
/// SSH workspace commands.
#[derive(Default)]
pub struct SshExecPool {
    entries: Mutex<HashMap<String, PooledExec>>,
    connect_lock: AsyncMutex<()>,
}

impl SshExecPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reap_idle(&self) {
        let now = Instant::now();
        self.entries.lock().retain(|_, entry| {
            entry.conn.is_connected() && now.duration_since(entry.last_used) < IDLE_TTL
        });
    }

    async fn acquire(
        &self,
        profile: &SshSpawnRequest,
        known_hosts_path: PathBuf,
    ) -> Result<Arc<HostedSshExec>, String> {
        let key = pool_fingerprint(profile);
        {
            let mut map = self.entries.lock();
            if let Some(entry) = map.get_mut(&key) {
                if entry.conn.is_connected() && entry.last_used.elapsed() < IDLE_TTL {
                    entry.last_used = Instant::now();
                    return Ok(Arc::clone(&entry.conn));
                }
                map.remove(&key);
            }
        }
        let _guard = self.connect_lock.lock().await;
        // Double-check after acquiring connect lock.
        {
            let mut map = self.entries.lock();
            if let Some(entry) = map.get_mut(&key) {
                if entry.conn.is_connected() && entry.last_used.elapsed() < IDLE_TTL {
                    entry.last_used = Instant::now();
                    return Ok(Arc::clone(&entry.conn));
                }
                map.remove(&key);
            }
        }
        let mut clean_req = profile.clone();
        clean_req.local_forwards.clear();
        clean_req.remote_forwards.clear();
        clean_req.dynamic_forwards.clear();
        let conn = Arc::new(open_hosted_exec(clean_req, known_hosts_path).await?);
        self.entries.lock().insert(
            key,
            PooledExec {
                conn: Arc::clone(&conn),
                last_used: Instant::now(),
            },
        );
        Ok(conn)
    }

    pub async fn execute(
        &self,
        request: SshExecCommandRequest,
        known_hosts_path: PathBuf,
    ) -> Result<SshExecCommandResult, String> {
        request.profile.validate()?;
        let full_command = wrap_command_with_cwd(request.cwd.as_deref(), &request.command)?;
        let timeout_secs = request
            .timeout_secs
            .unwrap_or(DEFAULT_EXEC_TIMEOUT_SECS)
            .clamp(1, MAX_EXEC_TIMEOUT_SECS);
        let max_bytes = request
            .max_output_bytes
            .unwrap_or(DEFAULT_EXEC_MAX_OUTPUT_BYTES)
            .clamp(1024, MAX_EXEC_OUTPUT_BYTES);
        let stdin_bytes = request.stdin.as_deref().unwrap_or("").as_bytes();
        let started = Instant::now();

        match request.profile.transport {
            SshTransportKind::OpenSsh => {
                let out = exec_via_openssh(
                    &request.profile,
                    &known_hosts_path,
                    &full_command,
                    stdin_bytes,
                    Duration::from_secs(timeout_secs),
                    max_bytes,
                )
                .await
                .map_err(map_exec_error)?;
                Ok(SshExecCommandResult {
                    exit_code: out.exit_code,
                    stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
                    truncated: out.truncated,
                    duration_ms: started.elapsed().as_millis() as u64,
                    host_key_fingerprint: "system-openssh".into(),
                    transport: "openssh".into(),
                })
            }
            SshTransportKind::Russh => {
                let conn = self.acquire(&request.profile, known_hosts_path).await?;
                let out = conn
                    .exec(
                        &full_command,
                        stdin_bytes,
                        Duration::from_secs(timeout_secs),
                        max_bytes,
                    )
                    .await
                    .map_err(map_exec_error)?;
                Ok(SshExecCommandResult {
                    exit_code: out.exit_code,
                    stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                    stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
                    truncated: out.truncated,
                    duration_ms: started.elapsed().as_millis() as u64,
                    host_key_fingerprint: conn.host_key_fingerprint.clone(),
                    transport: "russh".into(),
                })
            }
        }
    }
}

fn map_exec_error(error: SshExecError) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_cwd_with_posix_single_quoting_and_rejects_bad_inputs() {
        assert_eq!(wrap_command_with_cwd(None, "uname -a").unwrap(), "uname -a");
        assert_eq!(
            wrap_command_with_cwd(Some("/srv/my 'app'/-dir"), "ls -la").unwrap(),
            "cd -- '/srv/my '\"'\"'app'\"'\"'/-dir' && (ls -la)"
        );
        assert!(wrap_command_with_cwd(None, "   ").is_err());
        assert!(wrap_command_with_cwd(Some("/tmp\nrm -rf /"), "ls").is_err());
        assert!(wrap_command_with_cwd(None, "echo\0hi").is_err());
    }
}

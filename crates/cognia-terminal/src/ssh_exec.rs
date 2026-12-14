//! Pooled remote command execution for Zero-Deployment Lightweight SSH
//! Workspaces (D1.2).
//!
//! Runs commands over a saved SSH profile without deploying any binary onto
//! the remote host:
//! - For `russh` profiles: pools authenticated [`HostedSshExec`] connections
//!   keyed by [`pool_fingerprint`] (TTL 300s) so consecutive commands reuse
//!   one handshake without re-authenticating.
//! - For desktop `openssh` profiles: runs the system `ssh` client
//!   ([`crate::ssh_openssh::spawn_openssh_exec`]), reusing its
//!   `ControlMaster` socket.
//!
//! Every command, the one-shot [`SshExecPool::execute`] here and a `!` job
//! (`crate::ssh_exec_job`), streams through the same engine
//! ([`crate::ssh_exec_job::drive_exec`]) and is stopped the same way; that
//! module's docs say what a stop does to the remote process.
//!
//! Security contract (D1.2):
//! - Zero sandbox isolation on the remote host: explicitly shell-equivalent,
//!   bound to the active session, and gated by Workspace Trust on the caller.
//! - A one-shot command's stdout and stderr are each bounded to at most
//!   1 MiB, and its timeout to 1..=600 seconds (the agent tool's ceiling);
//!   past it the command is stopped, not merely abandoned.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio::sync::Mutex as AsyncMutex;

use crate::sftp::{pool_fingerprint, IDLE_TTL};
use crate::ssh::{
    open_hosted_exec, HostedSshExec, SshExecError, SshSpawnRequest, SshTransportKind,
};
use crate::ssh_exec_job::{
    cancelled, drive_exec, never_cancelled, ChannelTransport, CollectedOutput, ExecEnd,
    ExecLauncher, ExecTransport, OpenedExec, ProcessTransport, StopCause, StopPolicy,
};
use crate::ssh_openssh::spawn_openssh_exec;

pub const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 60;
pub const MAX_EXEC_TIMEOUT_SECS: u64 = 600;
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
    /// An id `ssh_exec_cancel` can stop the command by while it runs.
    #[serde(default)]
    pub exec_id: Option<String>,
}

/// How a cancelled one-shot command ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshExecStop {
    /// False when the cancel landed while the host was still being dialled:
    /// the command never reached it.
    pub sent: bool,
    /// The host reported the command's end after the stop request (always
    /// true for a command that was never sent).
    pub confirmed: bool,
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
    /// Set when `ssh_exec_cancel` stopped it.
    #[serde(default)]
    pub stopped: Option<SshExecStop>,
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

    /// A connection that can start a command on `profile`: a pooled
    /// `russh` connection, or the system `ssh` client. Dialling happens here,
    /// so a stop before it returns sends nothing.
    pub(crate) async fn connect(
        &self,
        profile: &SshSpawnRequest,
        known_hosts_path: PathBuf,
    ) -> Result<ExecConnection, String> {
        profile.validate()?;
        match profile.transport {
            SshTransportKind::OpenSsh => Ok(ExecConnection::OpenSsh {
                profile: Box::new(profile.clone()),
                known_hosts_path,
            }),
            SshTransportKind::Russh => Ok(ExecConnection::Russh(
                self.acquire(profile, known_hosts_path).await?,
            )),
        }
    }

    /// Run one bounded command and answer with its collected output.
    pub async fn execute(
        &self,
        request: SshExecCommandRequest,
        known_hosts_path: PathBuf,
        cancel: Option<watch::Receiver<bool>>,
    ) -> Result<SshExecCommandResult, String> {
        self.execute_with(request, known_hosts_path, cancel, StopPolicy::STANDARD)
            .await
    }

    pub(crate) async fn execute_with(
        &self,
        request: SshExecCommandRequest,
        known_hosts_path: PathBuf,
        cancel: Option<watch::Receiver<bool>>,
        policy: StopPolicy,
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
        let mut cancel = cancel.unwrap_or_else(never_cancelled);

        let connection = tokio::select! {
            biased;
            _ = cancelled(&mut cancel) => {
                return Ok(SshExecCommandResult {
                    exit_code: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    truncated: false,
                    duration_ms: started.elapsed().as_millis() as u64,
                    host_key_fingerprint: String::new(),
                    transport: String::new(),
                    stopped: Some(SshExecStop {
                        sent: false,
                        confirmed: true,
                    }),
                });
            }
            connection = self.connect(&request.profile, known_hosts_path) => connection?,
        };
        let mut opened = connection.launch(full_command).await?;
        let mut output = CollectedOutput::new(max_bytes);
        let end = drive_exec(
            &mut opened.transport,
            stdin_bytes,
            &mut |stream, data: &[u8]| output.push(stream, data),
            &mut cancel,
            Some(Duration::from_secs(timeout_secs)),
            policy,
        )
        .await;
        let (exit_code, stopped) = match end {
            ExecEnd::Exited(code) => (Some(code), None),
            // No exit status: the command was ended by a signal.
            ExecEnd::Signalled(_) => (None, None),
            ExecEnd::Stopped(report) if report.cause == StopCause::Requested => (
                report.exit_code,
                Some(SshExecStop {
                    sent: true,
                    confirmed: report.confirmed,
                }),
            ),
            ExecEnd::Stopped(report) => {
                return Err(map_exec_error(SshExecError::Interrupted(format!(
                    "no exit within {timeout_secs}s; {}",
                    if report.confirmed {
                        "the command was stopped"
                    } else {
                        "it was sent TERM and KILL, but the host did not confirm that it ended"
                    }
                ))));
            }
            ExecEnd::Refused => {
                return Err(map_exec_error(SshExecError::Rejected(
                    "the server would not start the command".into(),
                )));
            }
            ExecEnd::Lost(detail) => {
                return Err(map_exec_error(SshExecError::Interrupted(detail)));
            }
        };
        Ok(SshExecCommandResult {
            exit_code,
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            truncated: output.truncated,
            duration_ms: started.elapsed().as_millis() as u64,
            host_key_fingerprint: opened.host_key_fingerprint,
            transport: opened.transport_kind.into(),
            stopped,
        })
    }
}

/// A dialled connection, ready to start one command.
pub(crate) enum ExecConnection {
    Russh(Arc<HostedSshExec>),
    OpenSsh {
        profile: Box<SshSpawnRequest>,
        known_hosts_path: PathBuf,
    },
}

impl ExecLauncher for ExecConnection {
    async fn launch(self, command: String) -> Result<OpenedExec, String> {
        match self {
            ExecConnection::Russh(connection) => {
                let channel = connection
                    .open_exec_channel(&command)
                    .await
                    .map_err(map_exec_error)?;
                let host_key_fingerprint = connection.host_key_fingerprint.clone();
                Ok(OpenedExec {
                    transport: ExecTransport::Channel(Box::new(ChannelTransport::new(
                        connection, channel,
                    ))),
                    host_key_fingerprint,
                    transport_kind: "russh",
                })
            }
            ExecConnection::OpenSsh {
                profile,
                known_hosts_path,
            } => {
                let child = spawn_openssh_exec(&profile, &known_hosts_path, &command)
                    .map_err(map_exec_error)?;
                Ok(OpenedExec {
                    transport: ExecTransport::Process(Box::new(ProcessTransport::new(child))),
                    host_key_fingerprint: "system-openssh".into(),
                    transport_kind: "openssh",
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
